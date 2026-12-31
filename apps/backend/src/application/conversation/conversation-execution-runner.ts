import { LearnedPreferenceService } from "../memory/learned-preference-service.js";
import { RelationshipEvolutionService } from "../memory/relationship-evolution-service.js";
import { LifeProjectService } from "../memory/life-project-service.js";
import { ThreadFeedbackService } from "../memory/thread-feedback-service.js";
import { projectEmotionalInertia, settlesConflict } from "../../domain/scene-field-overlay.js";
import { concernOpening, ConcernCaptureService } from "../memory/concern-capture-service.js";
import { AutonomyRecordStore, selectAutonomyContext } from "../../storage/conversation/autonomy-record-store.js";
import type { AutonomyFinish } from "../../domain/autonomy-record.js";
import { webReadingCandidates, webReadingRequest } from "../../domain/web-reading.js";
import { personalScenes } from "./recent-personal-entry.js";
import { AutonomyScheduleService } from "./autonomy-schedule-service.js";
import { rebuildStoryProgress } from "./story-progress.js";
import { nearbySceneTime } from "./roleplay/time-scope.js";
import { statedRoomArrival } from "../../domain/player-input.js";
import { BehaviorContextFactory } from "../memory/behavior-context-factory.js";
import { concernWakeSignalId, isReflectionWakeId, logReflectionFailure } from "./autonomy-reflection.js";
import { isContactWake, peerPrompt } from "./peer-contact.js";
import { directAudience, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { ConversationOutputDelivery } from "./conversation-output-delivery.js";
import { hasCognitionDelivery, isMobileExecution } from "../../storage/role/mobile-history.js";
import { indexCompletedSms } from "../../storage/role/mobile-recall.js";
import { advanceReply } from "../mobile/mobile-reply-delivery.js";
import { cleanupMobileImages } from "../mobile/mobile-images.js";
import { prepareMobileReply } from "./mobile-reply.js";
import { setTimeout as waitForRetry } from "node:timers/promises";
import { settleToolCall } from "./tool-dispatcher.js";
import { turnCheckpoints, turnHost } from "./turn-host.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { mentionsReplyChannelLabel } from "../../domain/reply-channel-header.js";
import { EngineeringJobs, engineeringWait } from "../../storage/conversation/engineering-jobs.js";
import { exchangeWake } from "./role-exchanges.js";
import {
  AppError,
  AutonomyBudgetExhaustedError,
  ExecutionSupersededError,
  ModelRequestFailedError,
  RoleStopRequestedError,
  TaskEndedError,
  TaskStateConflictError,
} from "../../domain/errors.js";
import type {
  AgentSegmentStopKind,
  BackgroundToolSettlement,
} from "../../domain/conversation.js";
import type { ModelImageAttachment, ModelMessage, ModelToolCall } from "../../domain/model.js";
import type { VoiceSettingsRecord } from "../../domain/voice.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import {
  ConversationStore,
  type InlinePerformanceDirectiveInput,
} from "../../storage/conversation/conversation-store.js";
import { VoiceStore } from "../../storage/media/voice-store.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import {
  AutonomyStore,
  isFirstActivationWake,
} from "../../storage/conversation/autonomy-store.js";
import { hasExecutionVisibleAction } from "../../storage/conversation/feed-actions.js";
import { TaskLifecycle } from "./task-lifecycle.js";
import type { ExecutionRecord, TaskRecord } from "../../storage/role/role-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { prepareModelWebReadings, readWebHistoryProjection, recordAcceptedWebReadings } from "../../storage/conversation/web-reading.js";
import { matchableWorldbookEntries, WORLDBOOK_LOOKUP_TOOL } from "../../domain/worldbook.js";
import { turnWorldbook } from "./turn-worldbook.js";
import { resolveSceneBackground, type SceneBackground } from "../../domain/scene-background.js";
import { acquireTurnModel } from "./turn-model.js";
import { breaksPerformance, type PerformanceSeed } from "../../domain/performance-seed.js";
import { performanceCatalog } from "../../domain/segment-performance.js";
import { readWorldbookRuntime } from "../../storage/role/worldbook-store.js";
import { TURN_PREPARATION_TIMEOUT_MS, TurnPreparation } from "./turn-preparation.js";
import { taskToolResources } from "../resources/task-tool-resources.js";
import { prepareRoleplayTurn, type PreparedRoleplayTurn } from "./conversation-roleplay-turn.js";
import { sceneSourceKey } from "./roleplay/scene-source.js";
import { planSceneOutput, SceneOutputDraft } from "./roleplay/scene-output.js";
import { commitTurnScene, extractTurnScene, locationPatch } from "./conversation-scene-delivery.js";
import { appendTurnBlock } from "./roleplay/context/context-assembler.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import {
  extractWorldbookCluesFromScene,
  mergeSceneLedgerPatch,
  prepareSceneForNextTurn,
} from "../../domain/scene-ledger.js";
import {
  type AgentRoundPrompt,
} from "./turn-engine.js";
import { dialogueFactHistory, earlierExchange, findAgentEvidence } from "./conversation-history.js";
import { prepareDialogueExperience } from "./roleplay/experience.js";
import { familiarExchange } from "./roleplay/familiar-exchange.js";
import { bindDialogueRecallTools, projectDialogueRecall, refreshDialogueRecallMessages } from "./dialogue-recall-projection.js";
import {
  formatModelFailureReason,
  formatModelFailureSummary,
  modelFailureDiagnostics,
} from "./conversation-failure-diagnostics.js";
import { attachToolImages } from "./tool-image-projection.js";
import { recentDecisions, sceneHandoff } from "./roleplay/continuity.js";
import { bindAutonomyFinish, loadAgentTools, rebindTaskTools, worldbookLookupTool } from "./agent-tools.js";
import type { AgentToolCatalog } from "./tool-catalog-types.js";
import {
  hasRecentBoundary, keepsReturningToTopic, storyContextQuery, worldbookFollowUpSources,
} from "./dialogue-continuity.js";
import type {
  ConversationContext,
  ExecutionRunnerPort,
  RunExecutionInput,
  RunningExecution,
} from "./conversation-internal-types.js";
import {
  errorCodeOf,
  isMemoryDetailCall,
  recallStepTopic,
  segmentNotice,
  STORY_CONTINUE_INPUT,
  truncate,
  windowKey,
} from "./conversation-prompt-builder.js";
import {
  DEFAULT_CYCLE_TOKEN_PRESSURE_RATIO,
  projectCycleHistory,
  selectCycleHistory,
  visibleReferences,
} from "./window-context-cycle.js";

interface ExecutionDeps extends Pick<ConversationContext,
  | "mobileCallContext" | "mobileCognition" | "state" | "roleAccess" | "appStore" | "appRoot" | "now" | "timeZone"
  | "activity" | "autonomy" | "exchanges" | "memory" | "memoryRuntime" | "stageVerifier" | "sceneExtraction"
  | "bindings" | "modelFactory" | "createTurnEngine" | "prompt" | "tokenCountCache" | "windowCycle"
  | "adminServices" | "outbound" | "attachments" | "autoScenes" | "segmentAnnotation" | "batchDelivery" | "batchDelayMs"
  | "maxToolRounds" | "toolForegroundWaitMs" | "onFeedChange" | "onModelCallFinished"
  | "schedule" | "queueSegmentAnnotation" | "scheduleWindowCompaction"> {
  readonly scheduler: Pick<ConversationContext["scheduler"],
    | "grantTaskResources" | "closeTaskCatalog" | "closeTaskCatalogAfterSettled"
    | "confirmStopIfIdle" | "notifyExternalIdle" | "queueTaskContinuation" | "removePendingContinuation">;
}

/**
 * 单轮执行驱动：图运行、后台工具结算、分段追踪、任务完成与资源释放。
 */
export class ConversationExecutionRunner implements ExecutionRunnerPort {
  constructor(private readonly ctx: ExecutionDeps) {}

  private get state() {
    return this.ctx.state;
  }

  async runExecution(input: RunExecutionInput): Promise<void> {
    const { storage, store, running, execution, pendingMessages } = input;
    const roleId = execution.roleId;
    const lifecycle = new TaskLifecycle(storage, roleId);
    const engineering = new EngineeringJobs(storage.business.db);
    const windowId = execution.windowId ?? running.windowId;
    // 手机与桌面都使用 phone。恢复时重新以持久化的触发消息和领取关系判定权限。
    const mobile = isMobileExecution(storage.business.db, execution.executionId) || running.mobileAuthorized !== undefined;
    const autonomy = mobile ? null : input.autonomy ?? null;
    // DL-203：执行开始时固化的对话模式与故事续写意图；恢复执行同样据此重建。
    const storyContext = store.getExecutionStoryContext(execution.executionId);
    const replyChannel = input.replyChannel ?? store.getExecutionChannel(execution.executionId);
    const dialogueMode = replyChannel === "phone" ? "chat" : storyContext.dialogueMode;
    const storyContinue = storyContext.storyIntentId !== null;
    const hasExecutionDelivery = () => store.hasAssistantAttachment(execution.executionId);
    // 每日穿搭与提示词时间快照按本轮开始决策时冻结，跨零点或工具续轮不改变本轮本地日期（B-08）。
    const startedAt = this.ctx.now().toISOString();
    // 续行计量按原任务来源（DL-110）：唤醒接回的用户任务仍是用户任务，
    // 不消耗自主点数；只有自主任务继续受自主额度控制。
    const taskOrigin =
      mobile || input.taskId === null || input.taskId === undefined
        ? null
        : storage.business.getTask(roleId, input.taskId).origin;
    const purpose: "user_chat" | "autonomous" =
      taskOrigin === "user"
        ? "user_chat"
        : taskOrigin === "autonomous"
          ? "autonomous"
          : autonomy === null
            ? "user_chat"
            : "autonomous";
    const meter =
      purpose !== "autonomous" || this.ctx.autonomy === null
        ? null
        : {
            consume: (): boolean => {
              const budget = this.ctx.autonomy!.consumePoint(roleId);
              if (budget.exhausted) {
                throw new AutonomyBudgetExhaustedError(
                  roleId,
                  budget.budget.dailyLimit,
                  budget.budget.usedPoints,
                );
              }
              return budget.counted;
            },
            reserveTool: (toolCallId: string) => {
              const autonomyService = this.ctx.autonomy!;
              const reserved = autonomyService.reserveToolPoint(
                roleId,
                toolCallId,
              );
              let settled = false;
              const reservation = {
                counted: reserved.counted,
                committed: false,
                commit: (): void => {
                  if (settled) {
                    return;
                  }
                  const committed = autonomyService.commitToolReservation(
                    roleId,
                    toolCallId,
                  );
                  reservation.counted = committed.found
                    ? committed.counted
                    : false;
                  settled = true;
                  reservation.committed = true;
                },
                cancel: (): void => {
                  if (settled) {
                    return;
                  }
                  settled = true;
                  autonomyService.releaseToolReservation(roleId, toolCallId);
                },
              };
              return reservation;
            },
          };
    let catalog: AgentToolCatalog | null = null;
    let pausedForBudget = false;
    let pausedByDecision = false;
    let pausedByStop = false;
    let backgroundedTool = false;
    let continuationQueued = false;
    /** 本段已决定收尾的原因；收尾轮据此追加「禁止再调用工具」的指令。 */
    let haltKind: AgentSegmentStopKind | null = null;
    let taskId: string | null = mobile ? null : input.taskId ?? null;
    const checkRunning = (): void => {
      if (running.superseded || running.controller.signal.aborted) {
        throw new ExecutionSupersededError(execution.executionId);
      }
      const current = store.getExecution(execution.executionId);
      if (current.status !== "running") {
        throw new ExecutionSupersededError(execution.executionId);
      }
    };
    // 停止边界要保存进度：这一轮可能还没派发过外部工具、任务链尚未建立，
    // 此时先把任务建起来，恢复后才能由同一任务续行接手已领取的消息。
    let ensureTaskForStop: (() => string) | null = null;
    // 停止只在图节点入口生效，不在流式吐字中途打断，保证停在可保存进度处。
    const checkStopBoundary = (): void => {
      if (this.ctx.activity?.isStopRequested(roleId) === true) {
        try {
          ensureTaskForStop?.();
        } catch {
          // 建任务失败不阻止停止：执行仍按 paused 收尾，消息保持领取。
        }
        throw new RoleStopRequestedError(roleId);
      }
    };
    const checkDispatch = (toolCallId?: string): void => {
      if (
        !backgroundedTool ||
        running.superseded ||
        running.controller.signal.aborted
      ) {
        checkRunning();
        const currentTaskId = taskId;
        if (currentTaskId !== null) {
          let status: string;
          try {
            status = storage.business.getTask(roleId, currentTaskId).status;
          } catch {
            status = "missing";
          }
          if (status !== "active") {
            throw new TaskEndedError(currentTaskId, status);
          }
        }
        if (toolCallId !== undefined && !storage.business.isDialogueActionCurrent(roleId, toolCallId)) {
          throw new ExecutionSupersededError(execution.executionId);
        }
        return;
      }
      const backgroundTaskId = taskId;
      if (backgroundTaskId === null) {
        throw new ExecutionSupersededError(execution.executionId);
      }
      // 工具已转后台时原存储句柄随执行收尾关闭；派发前用新句柄核对
      // 任务是否仍活跃，避免在已释放的连接上判定而丢弃可执行的调用。
      this.ctx.roleAccess.withStore(roleId, (fresh) => {
        let status: string;
        try {
          status = fresh.business.getTask(roleId, backgroundTaskId).status;
        } catch {
          status = "missing";
        }
        if (status !== "active") {
          throw new TaskEndedError(backgroundTaskId, status);
        }
        if (toolCallId !== undefined && !fresh.business.isDialogueActionCurrent(roleId, toolCallId)) {
          throw new ExecutionSupersededError(execution.executionId);
        }
      });
    };
    // DL-206：主对话按每次模型调用生效的服饰差分／语音开关启用内联演出；
    // 指令偏移由 agent-graph 的净正文累计偏移换算为最终正文绝对偏移。
    let inlinePerformance:
      | { outfitId: string | null; directives: InlinePerformanceDirectiveInput[]; scope?: string; seed?: PerformanceSeed }
      | null = null;
    const sceneBackgrounds: { offset: number; background: SceneBackground }[] = [];
    let output: ConversationOutputDelivery | undefined;
    const epoch = () => running.outputEpoch === undefined ? {} : { outputEpoch: running.outputEpoch };
    let modelLease: ReturnType<typeof acquireTurnModel> | undefined;
    running.singleAttempt = mobile;
    let releaseCognition: (() => void) | undefined;
    let stageReplyHeld = false;
    let disposePreparation: ((keepCatalog: boolean) => Promise<void>) | undefined;
    try {
      // 仅直接对话冻结本轮角色预设版本并准备场景账本；执行过程不受并发配置修改干扰。
      const directDialogue = purpose === "user_chat" && autonomy === null;
      const checkpoints = turnCheckpoints(storage.checkpoint, () => output?.checkpoint(), store.outputs);
      if (input.resume && hasCognitionDelivery(storage.business.db, execution.executionId)) {
        throw new AppError(409, "MOBILE_COGNITION_CHANGED", "共享回复已中断，请重新确认上下文");
      }
      const saved = input.resume ? checkpoints.loadLatestCheckpoint(execution.executionId) : null;
      // desktop_privileged 不接收任何手机文本。只有干净的主窗单条角色对话可整体切到无工具通道。
      const request = pendingMessages.length === 1 && pendingMessages[0];
      const candidate = !mobile && directDialogue && !input.resume && !storyContinue && !input.taskId &&
        execution.triggerType === "user_message" && replyChannel === "scene" && request &&
        request.sourcePlatform === "nowadays" && !request.attachments?.length && !request.references?.length &&
        !store.getPrimaryExecutionTask(execution.executionId) &&
        !/工具|文件|任务|命令|提醒|电脑|浏览器|搜索|打开|查询|帮我|替我|执行|运行|设置|下载|委托|代码|脚本|https?:|\b(?:tool|file|search|run|task)\b/iu.test(request.content);
      const projection = candidate ? this.ctx.mobileCognition?.prepare(storage.business.db, roleId, windowId, "desktopRp") : undefined;
      const desktop = projection?.text ? projection : undefined;
      if (mobile || desktop) {
        running.singleAttempt = true;
        // 在任何桌面目录、任务续行、私有记忆和工具回执的读取之前分流。
        if (mobile) advanceReply(storage.business.db, execution.executionId, "generating");
        const turn = prepareMobileReply(this.ctx, input, checkRunning, checkStopBoundary, desktop);
        releaseCognition = turn.shared?.watch(running.controller);
        modelLease = acquireTurnModel(this.ctx, this.state.inflightResources, execution.executionId,
          roleId, this.ctx.bindings.resolveChat(roleId));
        const delivery = new ConversationOutputDelivery(store, {
          executionId: execution.executionId, windowId, channel: desktop ? "scene" : "phone", dialogueMode: desktop ? dialogueMode : "chat",
          roleName: turn.displayName, resume: input.resume === true, now: this.ctx.now,
          ...(saved?.nextNode === "done" && { completedText: saved.state.text }),
        });
        output = delivery;
        if (delivery.outputEpoch !== undefined) running.outputEpoch = delivery.outputEpoch;
        const runner = this.ctx.createTurnEngine({
          ...turn.deps, dispatchPolicy: "singleAttempt", resolveModel: modelLease.resolveModel,
          emitDelta: text => { checkRunning(); turn.shared?.check(); if (!turn.shared?.text) delivery.append(text, {}); },
        }, checkpoints);
        const result = await runner.run({
          executionId: execution.executionId, roleId, windowId,
          messages: turn.messages, taskId: null, resume: input.resume === true,
        });
        const content = turn.accept(result);
        if (mobile) advanceReply(storage.business.db, execution.executionId, "publishing");
        // 手机只发布一个完整气泡。发布和结算同事务，避免重启时遗留孤立气泡。
        storage.business.db.transaction(() => {
          turn.shared?.publish(execution.executionId);
          if (mobile) advanceReply(storage.business.db, execution.executionId, "replied");
          delivery.finish(content, {});
          const committed = store.commitConversation({
            ...epoch(), executionId: execution.executionId, content, statePatch: {},
            ...(desktop && { readonlyStoryTime: turn.readonlyStoryTime }),
            ...(this.ctx.batchDelayMs === undefined ? {} : { batchDelayMs: this.ctx.batchDelayMs }),
            now: this.ctx.now().toISOString(),
          });
          // 必须在 commitConversation 标记全部输入已处理之后、同一事务提交之前结算。
          if (mobile) indexCompletedSms(storage.business.db, execution.executionId);
          return committed;
        })();
        return;
      }
      const resumedState = saved?.state;
      const roundNowIso = resumedState?.sceneOutput?.nowIso ?? startedAt;
      const roundLocalDate = localDateFromIso(roundNowIso, this.ctx.timeZone);
      const resumedStage = resumedState?.replyStage;
      // 新绑定可能与旧目录同名。补充本轮授权前先冻结旧检查点原有的资源范围。
      const legacyResourceIds = input.taskId &&
        resumedState?.pendingCalls.some(call => call.name.startsWith("mcp_") && !call.mcpIdentity)
        ? storage.business.listResourceContinuations(roleId, input.taskId)
            .filter(record => record.endedAt === null).map(record => record.resourceId)
        : undefined;
      const continuationResourceIds =
        input.taskId !== null &&
        input.taskId !== undefined
          ? this.ctx.scheduler.grantTaskResources(storage, roleId, input.taskId)
          : [];
      const cachedCatalog =
        input.taskId === null || input.taskId === undefined
          ? undefined
          : this.state.taskCatalogs.get(input.taskId);
      if (cachedCatalog && cachedCatalog.roleId !== roleId) {
        throw new AppError(409, "TURN_CATALOG_ROLE_MISMATCH", "任务工具目录不属于当前角色");
      }
      // 续行仍属原任务链，沿用已取得的模型；开关仅限制新任务。
      const initialBinding =
        cachedCatalog
          ? cachedCatalog.modelBinding
          : input.taskId !== null &&
              input.taskId !== undefined
            ? (this.ctx.bindings.resolveChatForTask(roleId, input.taskId) ??
              this.ctx.bindings.resolveChat(roleId))
            : this.ctx.bindings.resolveChat(roleId);
      // 本轮执行固定在初始模型服务上；维护等待据此判断目标服务的实际在途调用。
      modelLease = acquireTurnModel(this.ctx, this.state.inflightResources, execution.executionId, roleId, initialBinding);
      const { resolveModel } = modelLease;
      const pendingIds = new Set(pendingMessages.map((message) => message.messageId));
      // 互聊不消费独处窗口的历史，也不为这次发言推进该窗口的摘要边界。
      const exchangeTurn = exchangeWake(autonomy?.wakeId);
      const openingWake = autonomy?.wakeId && isContactWake(autonomy.wakeId) ? autonomy.wakeId : null;
      const opening = openingWake ? this.ctx.exchanges.contacts.opening(roleId, openingWake, execution.executionId) : null;
      const cycle = autonomy || exchangeTurn || opening ? null : selectCycleHistory(
        storage.business.db,
        roleId,
        windowId,
        pendingIds,
        this.ctx.now().toISOString(),
        this.ctx.windowCycle,
      );
      let contextPressureTriggered = false;
      // 补答遇到已派发的工具时只读取回执；即便模型再次要求执行，也没有工具可派发。
      const replyToolSource = store.savedReplyToolSource(execution.executionId);
      const sceneInputs = directDialogue && replyChannel === "scene"
        ? pendingMessages.map(m => ({ ...m, sender: "user" as const })) : [];
      const statedTime = nearbySceneTime(sceneInputs);
      const replyToolTask = replyToolSource ? store.getPrimaryExecutionTask(replyToolSource)?.taskId ?? null : null;
      const replyToolKeys = replyToolSource ? store.recoveryToolKeys(replyToolSource) : [];
      const continuationTask =
        input.taskId === null ||
        input.taskId === undefined ||
        (autonomy !== null && !autonomy.resumed)
          ? null
          : storage.business.getTask(roleId, input.taskId);
      const exchangeContext = exchangeTurn ? this.ctx.exchanges.recallContext(roleId, exchangeTurn.sessionId,
        { after: exchangeTurn.after, executionId: execution.executionId }) : null;
      const peer = opening?.context ?? exchangeContext?.peer;
      // 自主唤醒也有主动分享能力，出站按实际接收者裁选。
      const audience: ExperienceAudience = opening && openingWake
        ? { actorId: roleId, scope: {kind: "exchange", sessionId: openingWake},
            presentIds: [roleId, opening.peerId], recipientIds: [opening.peerId] }
        : exchangeTurn && exchangeContext
        ? { actorId: roleId, scope: {kind: "exchange", sessionId: exchangeTurn.sessionId},
            presentIds: [roleId, exchangeContext.peerId], recipientIds: [exchangeContext.peerId] }
        : directAudience(roleId, windowId, replyChannel);
      const reflection = !!autonomy?.wakeId && isReflectionWakeId(autonomy.wakeId);
      // 现场召回要等时钟冻结。世界书、接话和工具续轮共用同一份可见原件。
      let projected: ReturnType<typeof projectCycleHistory> | undefined;
      const historyForTurn = () => projected ??= projectCycleHistory(storage.business.db, cycle, audience.storyTime);
      const continuationQuery = () => storyContinue ? storyContextQuery(historyForTurn().messages) : "";
      // 互聊意图带有内部 UTC 时间戳，只取对方、话题和发言原文作检索。
      const extraQuery = () => exchangeContext?.query ?? [autonomy?.intent, continuationTask?.goal, continuationQuery()]
        .filter((part): part is string => typeof part === "string" && part.length > 0).join(" ");
      const userLine = pendingMessages.map(message => message.content).join("\n");
      const behavior = new BehaviorContextFactory(storage.business.db, roleId, audience,
        exchangeTurn || opening ? { mode: "passive" } :
        autonomy ? { mode: "autonomy", query: extraQuery(), reflection } :
        directDialogue ? { mode: "direct", get query() { return userLine || continuationQuery() || extraQuery(); }, userLine } : { mode: "passive" },
        directDialogue && !mobile && !continuationTask && !replyToolSource && dialogueMode === "chat" && pendingMessages.length
          ? { executionId: execution.executionId, timeZone: this.ctx.timeZone, recent: () => historyForTurn().messages } : undefined,
        storage.paths.workspaceDir);
      const signalStore = new ConcernCaptureService(storage.business.db, roleId);
      const selectConcern = (id: string, opening?: ReturnType<typeof concernOpening>) => signalStore.forTurn(this.ctx.now().toISOString(), id, reflection,
        this.ctx.timeZone, signals => this.ctx.autonomy?.answeredConcerns(roleId, signals),
        autonomy?.wakeId ? concernWakeSignalId(autonomy.wakeId) : undefined, opening);
      const concern = reflection && !peer ? selectConcern(storage.business.getDefaultWindow(roleId).windowId) : undefined;
      const scheduleService = new AutonomyScheduleService(storage.business.db, roleId, this.ctx.timeZone);
      const turnTools = {
        roleId, memory: this.ctx.memory, audience, exchangeTurn, autonomy: this.ctx.autonomy,
        roleAccess: this.ctx.roleAccess, readWebToolProjection: readWebHistoryProjection,
        allowSchedules: !scheduleService.store.storyClock(execution.executionId),
        freshPcTurn: !!this.ctx.adminServices?.pcTools && directDialogue && !input.resume && !store.wasReplyRetry(execution.executionId),
        desktopRequest: directDialogue && this.ctx.adminServices?.desktopRequest?.({
          roleId, windowId, executionId: execution.executionId,
        }) === true,
        allowAutonomyShare: autonomy !== null && !peer, soloActivity: autonomy !== null && !exchangeTurn && !peer, reflection,
        ...(concern && {concern}),
        shareThread: (topic: string | undefined, body: string) => behavior.shareThread(topic, body),
      };
      const recallFor = (signal: AbortSignal, storyClock = false) => peer
        ? Promise.resolve({ briefs: [], warning: null }) : this.ctx.prompt.autoRecall(
        roleId, execution.executionId, pendingMessages, historyForTurn().messages, behavior.recallQuery(extraQuery(), roundNowIso),
        storyClock, signal, new Date(roundNowIso), audience);
      if (directDialogue) this.ctx.sceneExtraction?.beforeTurn(roleId, windowId);
      const verifier = directDialogue && replyChannel === "scene" ? this.ctx.stageVerifier : null;
      const borrowed = replyToolSource || peer ? undefined : cachedCatalog?.catalog;
      catalog = borrowed ?? null;
      const prepared = await new TurnPreparation().prepare<PreparedRoleplayTurn>({
        roleId, windowId, executionId: execution.executionId, signal: running.controller.signal,
        deadline: globalThis.performance.now() + TURN_PREPARATION_TIMEOUT_MS,
        inputRevision: inputKey(execution, pendingMessages),
      }, {
        waitForStage: async signal => {
          if (verifier && !resumedStage) await verifier.awaitWindowVerification(roleId, windowId, signal);
        },
        freeze: () => {
          checkRunning();
          // 复核等待一结束就占住本轮卡，不能等图片或目录返回才冻结。迟到裁决在 endReply 后重审。
          if (verifier) {
            verifier.beginReply(roleId, windowId, execution.executionId);
            stageReplyHeld = true;
          }
          return prepareRoleplayTurn({
            db: storage.business.db, store, execution, windowId, directDialogue, dialogueMode, replyChannel,
            cards: this.ctx.prompt.runtime.cards, resumedStage, statedTime,
          });
        },
        attachments: async signal => {
          if (!this.ctx.attachments) {
            if (pendingMessages.some(m => m.attachments?.some(a => a.kind === "image"))) {
              throw new AppError(503, "ATTACHMENT_SERVICE_UNAVAILABLE", "本轮图片服务不可用");
            }
            return new Map();
          }
          const images = await this.ctx.attachments.turnImagesForMessages(storage, roleId, [...pendingIds], signal, windowId);
          for (const message of pendingMessages) {
            const required = message.attachments?.filter(a => a.kind === "image").length ?? 0;
            if ((images.get(message.messageId)?.length ?? 0) !== required) {
              throw new AppError(409, "TURN_IMAGES_MISMATCH", "本轮图片与已领取的附件不符");
            }
          }
          return images;
        },
        ...(borrowed && { borrowed }),
        tools: async (signal, registerCleanup) => {
          if (replyToolSource) return { tools: [], skillBriefs: [], warnings: [], close: async () => {} };
          if (borrowed) {
            if (input.taskId) await borrowed.refreshEngineering?.(input.taskId, { signal, registerCleanup });
            return borrowed;
          }
          return loadAgentTools({
            signal, registerCleanup, ...turnTools,
            taskId: input.taskId ?? null,
            appStore: this.ctx.appStore,
            exchanges: this.ctx.exchanges,
            peerExchange: peer ? { shown: peer, openingWake } : undefined,
            continuationResourceIds,
            ...(legacyResourceIds && { legacyResourceIds }),
            appRoot: this.ctx.appRoot,
            workspaceDir: storage.paths.workspaceDir,
            attachments: this.ctx.attachments,
            ...(this.ctx.adminServices === null
              ? {}
              : { admin: this.ctx.adminServices }),
            ...(this.ctx.outbound ? { outbound: this.ctx.outbound } : {}),
          });
        },
        // 没写相对日期的现场邀约也可能命中私人经历。先冻结当前时钟，再按这次对话的受众检索。
        recall: directDialogue && replyChannel === "scene"
          ? { kind: "afterFreeze", run: (turn, signal) => {
              if (turn.storyTime !== undefined) audience.storyTime = turn.storyTime;
              return recallFor(signal, audience.storyTime !== undefined);
            } }
          : { kind: "independent", run: recallFor },
        authorize: (_, directory, context) => {
          checkDispatch();
          if (pendingMessages.length && inputKey(execution, store.listClaimedMessages(context.executionId)) !== context.inputRevision) {
            throw new AppError(409, "TURN_INPUT_CHANGED", "本轮领取的消息或附件已变更");
          }
          if (borrowed && this.state.taskCatalogs.get(input.taskId!)?.catalog !== borrowed) {
            throw new AppError(409, "TURN_TOOL_AUTHORIZATION_CHANGED", "原任务工具目录已释放");
          }
          if (!directory.resourceIds?.length) return;
          const retained = input.taskId ? storage.business.listResourceContinuations(roleId, input.taskId)
            .filter(r => !r.endedAt).map(r => r.resourceId) : [];
          const allowed = taskToolResources(this.ctx.appStore, storage.business.listRoleBindings(roleId), retained);
          const ids = new Set(allowed.map(resource => resource.resourceId));
          if (directory.resourceIds.some(id => !ids.has(id))) {
            throw new AppError(409, "TURN_TOOL_AUTHORIZATION_CHANGED", "本轮工具授权已变更");
          }
        },
      });
      disposePreparation = prepared.dispose;
      catalog = prepared.catalog;
      checkRunning();
      if (input.taskId && !borrowed && !replyToolSource) {
        this.state.taskCatalogs.set(input.taskId, { roleId, catalog, modelBinding: initialBinding });
      }
      const { snapshot: roleplayTurn, recall, attachments: attachmentImages } = prepared;
      const { messages: recent, state: windowContextState, hidden } = historyForTurn();
      const coveredUntil = windowContextState?.coveredUntilSequence ?? 0;
      const storyQuery = continuationQuery();
      const completedReplies = recent.filter(message => message.sender === "assistant" && message.status === "completed");
      const sameChannel = (message: typeof completedReplies[number]) => (message.channel ?? "scene") === replyChannel;
      const recentReplies = completedReplies.filter(sameChannel).slice(-6).map(message => message.content);
      const recentBoundary = hasRecentBoundary(recent);
      const previousUserAt = recent.filter(message => message.sender === "user").at(-1)?.createdAt;
      const {
        resolvedPreset, initialRoleMeta, sceneStateRecord, promptScene: frozenSceneState,
        cardRuntime, cardRevision, stageHistory, stageVerificationStore,
        frozenReplyStage, transitionAnchor, stageJustChanged,
      } = roleplayTurn;
      const replyStageSnapshot = roleplayTurn.replyStageSnapshot;
      const outputDelivery = new ConversationOutputDelivery(store, {
        executionId: execution.executionId, windowId, channel: replyChannel, dialogueMode,
        roleName: initialRoleMeta.displayName, resume: input.resume === true, now: this.ctx.now,
        ...(saved?.nextNode === "done" && {
          completedText: saved.state.text,
          privateSettlement: !!autonomy && new AutonomyRecordStore(storage.business.db, roleId).canSettlePrivate(saved.state),
        }),
      });
      output = outputDelivery;
      if (outputDelivery.outputEpoch !== undefined) running.outputEpoch = outputDelivery.outputEpoch;
      const performance = () => ({
        sceneBackgrounds, sceneOutfitId: initialOutfitBrief?.current?.outfitId ?? null,
        ...(inlinePerformance && { inlinePerformance }),
        ...(replyStageSnapshot && { replyStage: replyStageSnapshot }),
      });
      const sceneOutput = new SceneOutputDraft(planSceneOutput({
        execution, replyChannel, adminSeat: isAdminSeat(initialRoleMeta.builtinKey), preset: resolvedPreset,
        scene: sceneStateRecord, definitionRevision: initialRoleMeta.definitionRevision,
        pendingMessages, nowIso: roundNowIso, resume: input.resume === true, saved: resumedState?.sceneOutput,
        resolve: () => this.ctx.sceneExtraction?.forRole(roleId) ?? null,
      }));
      // 场景和短信共享经历。只在判断话题惯性时跨渠道比较，绝不把现场台词或动作抄到手机提示。
      const repeatedTopic = directDialogue && !isAdminSeat(initialRoleMeta.builtinKey) &&
        resolvedPreset?.guardrailsEnabled && resolvedPreset.guardrailRules.antiRepetition &&
        keepsReturningToTopic(completedReplies.slice(-2).map(m => m.content), pendingMessages.map(m => m.content));
      const initialOutfitBrief = this.ctx.prompt.buildOutfitBrief(
        storage,
        roleId,
        {
          // 沿用领取时的服饰快照，异步召回或选衣收尾都不能改写本轮初始着装。
          ...initialRoleMeta.state,
          ...(frozenSceneState?.roleAttire?.baseOutfitId
            ? { outfitId: frozenSceneState.roleAttire.baseOutfitId } : {}),
        },
      );
      // DL-206：仅直接对话启用内联演出；主动分享与自主执行保持既有独立标注。
      const inlineVoice = readInlineVoice(storage, roleId, (settings) =>
        this.ctx.segmentAnnotation.resolveEffectiveVoice(settings),
      );
      const inlineVoiceEmotion = inlineVoice.enabled;
      if (replyChannel === "scene" && purpose === "user_chat" &&
          ((initialOutfitBrief?.items.length ?? 0) >= 1 ||
            (initialOutfitBrief?.current?.sprites.length ?? 0) > 0 || inlineVoiceEmotion)) {
        inlinePerformance = {
          outfitId: initialOutfitBrief?.current?.outfitId ?? null,
          directives: [],
        };
      }
      // 普通互聊只读双方可知的经历，不读取、匹配或结算个人世界书。
      const worldbookSnapshot = peer ? null : readWorldbookRuntime(storage.business.db, roleId);
      const locationTracking = replyChannel === "scene" && resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") === true;
      const interruptedBackground = locationTracking
        ? store.getInterruptedSceneBackground(windowId, dialogueMode, sceneStateRecord?.updatedAt ?? null)
        : undefined;
      const interruptedPlace = interruptedBackground && locationPatch(interruptedBackground);
      // 中断时已呈现的地点也是续聊与世界书共用的起点。只投影本轮，不改上条完整消息的回放快照。
      const arrivedState = frozenSceneState && interruptedPlace
        ? mergeSceneLedgerPatch(frozenSceneState, interruptedPlace).state
        : frozenSceneState;
      const sceneGroups = resolvedPreset?.enabledBuiltinGroups;
      const dialogueRecallEnabled = directDialogue && !replyToolSource;
      // 预设只控制可选的事实提示。直聊目标既然要写入，仍须按原消息核对依据。
      const verifyGoals = dialogueRecallEnabled && !isAdminSeat(initialRoleMeta.builtinKey) && !continuationTask;
      const checkFacts = verifyGoals && resolvedPreset?.guardrailsEnabled && resolvedPreset.guardrailRules.antiOmniscience;
      const storyClock = audience.storyTime !== undefined;
      const localDate = (iso: string) => Number.isFinite(Date.parse(iso))
        ? localDateFromIso(iso, this.ctx.timeZone) : undefined;
      const previousDate = !storyClock && previousUserAt ? localDate(previousUserAt) : undefined;
      // 跨午夜排队不能改变两次用户发言之间的时间。处理中使用的当地日期仍供工具和当前时钟使用。
      const firstDate = !storyClock && pendingMessages.length ? localDate(pendingMessages[0]!.createdAt) : undefined;
      // 合并领取也会跨午夜。区间从首条逐条划分，表情和神态则以最后一条实际来句为准。
      const lastDate = !storyClock && pendingMessages.length ? localDate(pendingMessages.at(-1)!.createdAt) : undefined;
      const pendingLines = pendingMessages.map(m => m.content);
      const gap = !!lastDate && ((!!previousDate && previousDate < lastDate) || (!!firstDate && firstDate < lastDate));
      // 今天可能先发过短信，仍须核对最近一次现场。剧情窗口不按设备日历换幕。
      const sceneDate = sceneStateRecord?.updatedAt && lastDate ? localDate(sceneStateRecord.updatedAt) : undefined;
      const emotionGap = gap || !!sceneDate && !!lastDate && sceneDate < lastDate;
      const realtimeSceneGap = directDialogue && replyChannel === "scene" && !storyClock && emotionGap;
      // 已过期的现场不能从近期消息再次补回。只在当天缺少现场时刻时回看同日场记。
      const previousSceneTime = locationTracking && arrivedState?.timeAndScene.storyTime;
      const sceneHistory = !previousSceneTime && previousDate && previousDate === lastDate && !realtimeSceneGap
        ? recent.filter(m => localDate(m.createdAt) === lastDate) : [];
      const playerTime = dialogueRecallEnabled && pendingMessages.length
        ? sceneHistory.length ? nearbySceneTime([...sceneHistory, ...sceneInputs]) : statedTime
        : undefined;
      const { adjacent, laterScene, checkProgress, context: experience, priorExchange } = prepareDialogueExperience({
        recent, pending: pendingMessages, channel: replyChannel, direct: directDialogue, checkFacts: !!checkFacts,
        dateChanged: !!previousDate && !!firstDate && previousDate < firstDate, ...(!storyClock && { localDate }),
        ...(previousSceneTime && { previousSceneTime }),
        stageEntry: !!stageJustChanged, coveredUntil,
        readHistory: () => dialogueFactHistory(storage.business.db, roleId, windowId, execution.executionId, pendingMessages, audience.storyTime),
        earlierExchange: (query, project) => earlierExchange(storage.business.db, roleId, windowId, execution.executionId,
          coveredUntil, query, recent, project, audience.storyTime),
      });
      // 换日也影响没有启用场景账本的普通角色。只有开启对应分组才读写账本。
      const resetScene = (laterScene || realtimeSceneGap) && sceneGroups &&
        (sceneGroups.has("present_and_spatial") || sceneGroups.has("time_and_scene"));
      // 工具回执、续写和重试不构成新机会。隔日当面重逢时，身体近况也可能只影响一个动作。
      const freshDirect = directDialogue && !storyClock && frozenSceneState?.timeAndScene.clockMode !== "story" &&
        !peer && !mobile && !input.resume && !storyContinue && !continuationTask && !replyToolSource &&
        dialogueMode === "chat" && execution.triggerType === "user_message" && !store.wasReplyRetry(execution.executionId);
      const reunion = replyChannel === "scene" && !stageJustChanged && !!previousDate && !!firstDate && previousDate < firstDate;
      const careOpening = freshDirect && concernOpening(pendingMessages, reunion);
      const background = careOpening ? selectConcern(windowId, careOpening) : concern;
      if (inlinePerformance && directDialogue) {
        const scope = JSON.stringify([roleId, windowId, replyChannel, dialogueMode, initialRoleMeta.definitionRevision,
          frozenReplyStage?.stageId, frozenReplyStage?.stageEntryId, inlineVoice.revision, inlineVoice.ttsEngine, inlineVoice.enabled]);
        inlinePerformance.scope = scope;
        if (!stageJustChanged && !laterScene && !gap && !input.resume && !pendingLines.some(breaksPerformance)) {
          const seed = store.outputs.performanceSeed(windowId, replyChannel, scope);
          if (seed) inlinePerformance.seed = seed;
        }
      }
      // 先从旧幕提取角色自己的短暂感受，再撤下位置、动作等当场信息。余韵没有写回权。
      const inertia = arrivedState && projectEmotionalInertia(arrivedState, roleplayTurn.emotionAges,
        { gap: emotionGap, laterScene: !!laterScene, playerSettled: !!arrivedState.present.some(
          p => p.kind === "protagonist" && p.mood) && settlesConflict(pendingLines, replyChannel) });
      const promptSceneState = resetScene && inertia && sceneGroups
        ? prepareSceneForNextTurn(inertia.state, { allowedBuiltinGroups: sceneGroups, decayEmotion: true }, true) : inertia?.state ?? null;
      const uncertainKeys = roleplayTurn.uncertainKeys.filter(key =>
        !(interruptedPlace && key === "place") && !(resetScene && /^(time$|spatial$|position:|action:|holding:|mood:|subtext:|relationship:tone)/u.test(key)));
      // 玩家在新幕开场就写明的地点，首镜即可使用。模型后来实际走到别处仍以发表的分镜为准。
      const arrival = locationTracking && resetScene && playerTime
        ? pendingLines.map(statedRoomArrival).reverse().find(place => place?.storyTime === playerTime) : undefined;
      const entry = arrival && resolveSceneBackground(worldbookSnapshot?.books ?? [], {
        location: arrival.location, subLocation: arrival.subLocation ?? "",
      });
      if (entry) {
        sceneBackgrounds.push({ offset: 0, background: entry });
      } else if (locationTracking && worldbookSnapshot && !resetScene) {
        const ledger = frozenSceneState?.timeAndScene;
        if (interruptedBackground !== undefined) {
          sceneBackgrounds.push({ offset: 0, background: resolveSceneBackground(worldbookSnapshot.books, interruptedBackground) });
        } else if (ledger && (ledger.location || ledger.subLocation)) {
          sceneBackgrounds.push({ offset: 0, background: resolveSceneBackground(worldbookSnapshot.books, {
            location: ledger.location || ledger.subLocation,
            subLocation: ledger.location ? ledger.subLocation : "",
            ...(ledger.backgroundCategory === undefined ? {} : { category: ledger.backgroundCategory }),
          }) });
        }
      }
      const inheritedBackgroundCount = sceneBackgrounds.length;
      if (!autonomy && frozenSceneState?.timeAndScene.clockMode === "story") turnTools.allowSchedules = false;
      const baseCatalog = borrowed || !turnTools.allowSchedules ? rebindTaskTools(catalog, turnTools) : catalog;
      const hasKnownWorldbook = worldbookSnapshot && !matchableWorldbookEntries(worldbookSnapshot).next().done;
      const stageHandoff = replyChannel === "scene" && stageJustChanged && stageHistory && transitionAnchor && cardRevision !== null
        ? sceneHandoff(recent, pendingMessages,
            stageHistory.appliedSceneSources(windowId, transitionAnchor, cardRevision), transitionAnchor)
        : roleplayTurn.roomHandoff;
      const worldbookLookup = dialogueRecallEnabled && hasKnownWorldbook
        ? worldbookLookupTool({ roleId, executionId: execution.executionId, revision: worldbookSnapshot.revision })
        : null;
      const records = turnTools.soloActivity ? new AutonomyRecordStore(storage.business.db, roleId) : null;
      // 工具节点恢复时不先构造模型请求。按当前活动重建目录，让原步骤先查已存回执。
      let finishAccess = input.resume ? records?.finishAccess(execution.executionId) : undefined;
      const toolsCatalog = records ? {
        ...baseCatalog,
        get tools() { return bindAutonomyFinish(baseCatalog.tools, finishAccess); },
      } : baseCatalog && dialogueRecallEnabled && worldbookSnapshot ? {
        ...baseCatalog,
        get tools() {
          const tools = bindDialogueRecallTools(baseCatalog.tools, { roleId, executionId: execution.executionId, revision: worldbookSnapshot.revision });
          return worldbookLookup ? [...tools, worldbookLookup] : tools;
        },
      } : baseCatalog;
      const dialogueRecall = dialogueRecallEnabled ? {
        executionId: execution.executionId,
        project: (call: ModelToolCall, result: Record<string, unknown>) => projectDialogueRecall({
          access: this.ctx.roleAccess, executionId: execution.executionId, roleId, windowId, audience, call, result,
        }),
      } : undefined;
      if (taskId && !running.superseded && continuationTask?.status === "active") engineering.claim(taskId, execution.executionId);
      const receipts = taskId ? engineering.receipts(taskId, execution.executionId) : [];
      let activeRecall = recall;
      const worldbookSources = [
        // 按来源相关性分级：当前玩家原话 > 续接任务/自主意图 > 故事推进焦点 > 回指追问的上一轮同渠道原话(historical) > 场景背景线索，避免长背景词挤掉玩家当前提问。
        ...pendingMessages.map(message => ({ id: message.messageId, text: message.content, priority: 40 })),
        { text: continuationTask?.goal ?? "", priority: 30 },
        { text: autonomy?.intent ?? "", priority: 30 },
        { text: storyQuery, priority: 20 },
        ...(!laterScene && !realtimeSceneGap ? worldbookFollowUpSources(pendingMessages, recent, replyChannel) : []),
        // 新幕地点已由本轮原话提供，旧地点不再触发世界书。
        ...(replyChannel === "phone" || promptSceneState === null ||
        resolvedPreset === null ||
        !resolvedPreset.hasAnyEnabledBuiltinGroup
          ? []
          : extractWorldbookCluesFromScene(
              promptSceneState,
              resetScene ? new Set([...resolvedPreset.enabledBuiltinGroups].filter(key => key !== "time_and_scene"))
                : resolvedPreset.enabledBuiltinGroups,
            ).map((text) => ({
              text,
              priority: 10,
            }))),
      ];
      const booksForTurn = worldbookSnapshot && turnWorldbook(storage.business.db, roleId, execution.executionId, worldbookSnapshot, input.resume, {
        ...(directDialogue ? {scope:{kind:"direct" as const,id:windowId}} : autonomy && !peer ? {
          scope:{kind:"autonomy" as const,id:"solo",logicalTurnId:autonomy.activityId ?? autonomy.wakeId ?? execution.executionId},
        } : {}), channel:replyChannel, sources:worldbookSources,
      });
      const worldbookEnabled = hasKnownWorldbook && booksForTurn?.enabled;
      const includeReflection = autonomy !== null && exchangeContext === null &&
        (autonomy.wakeId === null || !isFirstActivationWake(autonomy.wakeId));
      const roleplay = peer ? null : this.ctx.prompt.runtime.forExecution({
        ...this.ctx.roleAccess.userProfile(roleId, initialRoleMeta.definitionPayload.userCallName),
        roleContext: initialRoleMeta, cardRuntime, nowIso: roundNowIso, stageJustChanged, pendingMessages,
        dialogueMode, storyContinue, dialoguePreset: resolvedPreset, replyChannel, sceneOutputMode: sceneOutput.mode,
        sceneLedger: promptSceneState && resolvedPreset
          ? { enabled: resolvedPreset.hasAnySceneFeatureForGuardrails, state: promptSceneState,
              incomplete: uncertainKeys.length > 0, uncertainKeys } : null,
      });
      let previousStep = "";
      let holdOutput = false;
      let heldOutput = false;
      let lastRoundText = "";
      const systemPrompt = async (
        messages: readonly ModelMessage[],
        round: number,
        statePatch: Readonly<Record<string, unknown>>,
      ): Promise<AgentRoundPrompt> => {
        // 私聊使用显式白名单。通用提示还包含玩家档案、个人状态、任务、世界书和日记等独处材料。
        if (peer) {
          // 一次唤醒只做一次发言决定。被拒绝、过期或投递状态不明的开场不能再由模型重试。
          if (round > 0) throw new AppError(409, "ROLE_CONTACT_UNAVAILABLE", "本次私聊机会已经结束");
          const {displayName} = initialRoleMeta;
          const card = cardRuntime.project({displayName, channel: "exchange", userMessages: [], personaOnly: true});
          return peerPrompt(displayName, card.coreText, peer, roundNowIso, this.ctx.timeZone);
        }
        // 熔断说明和续行收尾可能被宿主裁决替换，裁决前不发布该轮的候选正文。
        holdOutput = haltKind === "circuit_breaker" ||
          (execution.triggerType === "tool_result" && (haltKind === "continue_requested" || haltKind === "round_limit")) ||
          lifecycle.holdsOutput(taskId);
        lastRoundText = "";
        const latest = round > 0 ? [...messages].reverse().find((message) => message.role === "assistant" && message.toolCalls?.length) : undefined;
        const calls = latest?.role === "assistant" ? latest.toolCalls ?? [] : [];
        const toolReceipts = messages.filter((m): m is Extract<ModelMessage, { role: "tool" }> => m.role === "tool" && calls.some(c => c.callId === m.toolCallId));
        // 工具调用成功不代表异步事务已完成，仍在执行的回执不能作为交付凭证。
        const outcomes = toolReceipts.map(m => {
          try {
            const body = JSON.parse(m.content) as { status?: string; result?: { state?: string; status?: string } };
            const state = body.result?.state ?? body.result?.status;
            if (state && ["pending", "running", "scheduled", "queued"].includes(state)) return "pending";
            if (state && ["failed", "cancelled", "interrupted_unknown", "timed_out"].includes(state)) return "failed";
            return body.status;
          } catch { return undefined; }
        });
        const settledJobs = receipts as { status: string; verification: string }[];
        const jobOutcome = settledJobs.length === 0 ? undefined :
          settledJobs.some(r => r.status !== "completed" || r.verification === "failed") ? "failed" : "success";
        const step = recallStepTopic(calls);
        // 从已命中的事件下钻到原文或非主题检索类工具均保留既有 activeRecall，不误清空或重算（B-02）。
        const readingEvidence = calls.length > 0 && calls.every(isMemoryDetailCall);
        if (latest && !readingEvidence && step.length > 0 && step !== previousStep) {
          activeRecall = await this.ctx.prompt.autoRecall(roleId, execution.executionId, [], [], step, false, running.controller.signal, this.ctx.now(), audience);
          checkRunning();
          previousStep = step;
        }
        const currentRoleContext = store.getRoleContext();
        // 工具节点只合入已接受的状态补丁，形成同轮只读投影，避免同轮续行仍读到旧状态；持久化仍随正式提交落库。
        const effectiveRoleContext = Object.keys(statePatch).length > 0
          ? { ...currentRoleContext, state: { ...currentRoleContext.state, ...statePatch } }
          : currentRoleContext;
        const inlineTarget = inlinePerformance?.directives.reduce<string | undefined>((id, directive) => directive.outfit ?? id, undefined);
        const outfitPending = purpose === "user_chat" && (typeof statePatch.outfitId === "string" || inlineTarget !== undefined);
        const outfitBrief = outfitPending
          ? this.ctx.prompt.buildOutfitBrief(storage, roleId, {
              ...effectiveRoleContext.state, ...(inlineTarget ? { outfitId: inlineTarget } : {}),
            })
          : initialOutfitBrief;
        const inlineSprites = outfitBrief?.current?.sprites ?? [];
        const inlineSettings = replyChannel === "scene" && purpose === "user_chat" &&
          (inlinePerformance !== null || inlineSprites.length > 0 || inlineVoiceEmotion)
          ? { sprites: inlineSprites, voiceEmotion: inlineVoiceEmotion, ttsEngine: inlineVoice.ttsEngine }
          : null;
        const privateTurn = freshDirect && turnTools.desktopRequest && !stageJustChanged && !laterScene && !haltKind &&
          !isAdminSeat(initialRoleMeta.builtinKey);
        const personalRecall = !round && privateTurn && !background && !priorExchange && !experience.agreement
          ? this.ctx.prompt.withPersonalEntry(activeRecall, storage, roleId, pendingMessages, this.ctx.now().toISOString())
          : activeRecall;
        const scenes = privateTurn && pendingMessages[0]
          ? personalScenes(storage, roleId, roundNowIso, this.ctx.timeZone, { first: pendingMessages[0], query: userLine })
          : includeReflection && !peer && !exchangeTurn && !isAdminSeat(initialRoleMeta.builtinKey)
            ? personalScenes(storage, roleId, roundNowIso, this.ctx.timeZone) : undefined;
        // 描述与本次发送的工具使用同一份权限。每轮重读，实际派发和提交还会核验。
        finishAccess = records?.finishAccess(execution.executionId);
        // 本轮随工具结果首次递交的正文要到提供方接收才计为已读。提前省去届时不可用的收尾选项，
        // 目录裁选本身不写阅读回执，只有标题或空页时仍能留白。
        if (finishAccess && (finishAccess.quiet || finishAccess.lived) &&
            messages.some(m => m.role === "tool" && webReadingRequest(m.content))) {
          const pages = prepareModelWebReadings(storage.business.db, roleId, messages);
          if (pages.some(m => m.role === "tool" && !m.source?.historical && webReadingCandidates(m.content)?.fragments.length)) {
            finishAccess = { ...finishAccess, quiet: false, lived: false };
          }
        }
        const prompt: AgentRoundPrompt = roleplay!.assembleRound({
          roleState: effectiveRoleContext,
          hasActualToolCalls: calls.length > 0, hasToolReceipts: toolReceipts.length > 0 || receipts.length > 0,
          hasUnsettledAction: calls.length > toolReceipts.length || outcomes.some(s => s === "pending" || s === "running"),
          hasWorldbookQuestion: calls.some(c => c.name === WORLDBOOK_LOOKUP_TOOL),
          ...(calls.length ? { toolOutcome: outcomes.includes("failed") ? "failed" as const :
            outcomes.length === calls.length && outcomes.every(s => s === "success") ? "success" as const : "pending" as const } : jobOutcome ? { toolOutcome: jobOutcome } : {}),
          ...behavior.create(personalRecall, this.ctx.now().toISOString(), round),
          ...(scenes && { personalScenes: scenes }),
          ...(!round && background && signalStore.background(background, this.ctx.now().toISOString(),
            this.ctx.timeZone, careOpening === "reunion")),
          // 日记写入在工具轮间已提交，按同一受众重读，失败仍投影原件。
          ...(includeReflection && { reflectionContext:
            this.ctx.prompt.buildReflectionBrief(storage, roleId, initialRoleMeta.displayName, roundNowIso) }),
          ...(storyContinue && {storyProgress: rebuildStoryProgress(storage.business.db, roleId, windowId,
            this.ctx.now().toISOString(), promptSceneState && replyChannel === "scene" ? sceneGroups : undefined, uncertainKeys, replyChannel, hidden)}),
          recallWarning: activeRecall.warning,
          skillBriefs: toolsCatalog?.skillBriefs ?? [],
          warnings: toolsCatalog?.warnings ?? [],
          tools: toolsCatalog?.tools ?? [],
          recentReplies,
          decisionReplies: pendingMessages.length && !adjacent ? [] : recentDecisions(recent, replyChannel),
          repeatedTopic: !!repeatedTopic,
          ...experience,
          ...(input.withoutContinuityRecord && { allowContinuityRecord: false }),
          ...(stageHandoff ? { stageHandoff } : {}),
          ...(priorExchange && round === 0 ? { priorExchange } : {}),
          ...(!round && verifyGoals && !mobile && !stageJustChanged &&
            !priorExchange && !experience.agreement && !experience.interval && !experience.facts && {
              familiarExchange: familiarExchange(storage.business.db, audience, windowContextState, recent, pendingMessages, this.ctx.timeZone),
            }),
          recentBoundary,
          laterScene: !!laterScene,
          realtimeSceneGap,
          ...(inertia?.emotionalResidue && sceneGroups?.has("present_and_spatial") &&
            { emotionalResidue: inertia.emotionalResidue }),
          returningFromPhone: directDialogue && adjacent && replyChannel === "scene" && recent.at(-1)?.channel === "phone",
          ...(previousUserAt ? { previousUserAt } : {}),
          ...(playerTime ? { playerTime } : {}),
          dialogueRecallEnabled,
          taskBrief: this.ctx.prompt.buildTaskBrief(storage, roleId, taskId,
            purpose === "user_chat" && !input.resume && continuationTask === null && replyToolSource === null
              ? execution.executionId : null),
          continuation:
            continuationTask === null
              ? null
              : {
                  taskId: continuationTask.taskId,
                  goal: continuationTask.goal,
                },
          autonomy:
            autonomy === null
              ? null
              : {
                  intent: autonomy.intent,
                  resumed: autonomy.resumed,
                  ...(finishAccess?.lived && baseCatalog.tools.some(t => t.name === "autonomy_finish") && { canLive: true }),
                },
          outfitBrief: replyChannel === "phone" ? null : outfitBrief,
          segmentHalt: haltKind,
          windowContextState,
          inlinePerformance: inlineSettings,
          ...(exchangeContext?.spoken.length ? { exchangeSpoken: exchangeContext.spoken } : {}),
        });
        if (turnTools.soloActivity) {
          appendTurnBlock(prompt, "autonomy.history", "独处摘记", selectAutonomyContext(storage.business.db, roleId, roundNowIso));
        }
        if (turnTools.allowSchedules && !peer && !exchangeTurn && !mobile && (autonomy || directDialogue)) {
          const schedules = scheduleService.projection(roundNowIso, autonomy ? "autonomy" : "direct",
            userLine, autonomy?.wakeId, autonomy?.intent);
          if (schedules.length) appendTurnBlock(prompt,"autonomy.schedules","私人日程",
            "仅作日程资料，不能当作已发生的经历。当前用户委托到时请用 autonomy_share 实际投递。\n"+JSON.stringify(schedules));
        }
        if (input.withoutContinuityRecord) prompt.stripContinuityTags = true;
        if (inlineSettings !== null) {
          const outfitId = outfitBrief?.current?.outfitId ?? null;
          const performance = inlinePerformance ??= { outfitId, directives: [] };
          if (inlineTarget === undefined) performance.outfitId = outfitId;
          prompt.inlinePerformanceTags = {
            ...performanceCatalog(inlineSprites, outfitBrief?.items ?? []),
            initialOutfitId: outfitId,
            onDirectives: (directives, baseOffset) => {
              for (const directive of directives) {
                const offset = baseOffset + directive.offset - (resumedState?.text.length ?? 0);
                if (offset >= 0) performance.directives.push({ ...directive, offset });
              }
            },
          };
        } else if (purpose === "user_chat") {
          prompt.inlinePerformanceTags = { spriteWhitelist: new Set() };
        }
        if (locationTracking) {
          const performanceTags = prompt.inlinePerformanceTags;
          prompt.inlinePerformanceTags = {
            ...performanceTags,
            scenePlaces: true,
            onDirectives: (directives, baseOffset) => {
              performanceTags?.onDirectives?.(directives, baseOffset);
              for (const directive of directives) {
                if (directive.place === undefined) continue;
                const offset = baseOffset + directive.offset - (resumedState?.text.length ?? 0);
                if (offset < 0) continue;
                sceneBackgrounds.push({ offset, background: resolveSceneBackground(worldbookSnapshot?.books ?? [], directive.place) });
              }
            },
          };
          const background = sceneBackgrounds.at(-1)?.background;
          if (!resetScene && interruptedBackground && background) appendTurnBlock(prompt, "scene.arrival", "中断地点恢复",
            `上次中断时已到${background.location}${background.subLocation ? `·${background.subLocation}` : ""}。`);
        }
        if (outfitPending && outfitBrief?.current) {
          appendTurnBlock(prompt, "performance.confirmed", "穿搭确认", "本轮穿搭已确认。对话演出以本轮穿搭和可用差分为准，已保存的角色状态随回复提交后更新。");
        }
        if (receipts.length) appendTurnBlock(prompt, "task.receipts", "后台工程回执", "原任务的后台工程回执如下。依据实际结果完成原交办，发布对应草稿时同时传入 extId 和 jobId。interrupted_unknown 表示结果待核查，不得自动重跑工程。\n" + JSON.stringify(receipts));
        if (replyToolSource) appendTurnBlock(prompt, "task.retry", "原消息重新回答", "接着原消息重新回答。已派发操作以保存的回执为据；仍在处理、失败和结果未知都按实际状态说。未提交的角色状态以当前状态为准。");
        const worldbook = worldbookEnabled ? booksForTurn.automatic : [];
        const worldbookAccess = worldbookEnabled ? booksForTurn.access : undefined;
        const worldbookContext = { worldbook, ...(worldbookAccess ? { worldbookAccess } : {}), ...(dialogueRecall ? { dialogueRecall } : {}) };
        return { ...prompt, ...worldbookContext };
      };
      const ensureTask = (): string => {
        if (taskId !== null) {
          return taskId;
        }
        const goal = pendingMessages
          .map((message) => message.content)
          .join("\n")
          .slice(0, 500);
        taskId = lifecycle.initiate(this.ctx.scheduler, execution.executionId, goal || "本轮对话");
        if (catalog !== null) {
          this.state.taskCatalogs.set(taskId, {
            roleId,
            catalog,
            modelBinding: initialBinding,
          });
        }
        return taskId;
      };
      ensureTaskForStop = ensureTask;
      const messages = this.ctx.prompt.buildMessages(recent, pendingMessages.map(m => visibleReferences(m, hidden)));
      if (storyContinue) {
        // 无用户消息时补足协议所需的输入轮；只在本次模型请求使用，不落库为消息。
        messages.push({ role: "user", content: STORY_CONTINUE_INPUT, source: { currentAppRequest: true } });
      }
      const runner = this.ctx.createTurnEngine(
        {
          ...turnHost(store, storage.business, storage.paths),
          executionChannel: "desktop_privileged",
          resolveModel,
          replyOnly: replyToolSource !== null,
          get tools() { return toolsCatalog!.tools; },
          systemPrompt,
          prepareModelMessages: async (messages, options) => {
            if (peer) return [...messages];
            const refreshed = dialogueRecallEnabled && baseCatalog ? await refreshDialogueRecallMessages(messages, baseCatalog.tools, {
              roleId, windowId, executionId: execution.executionId, taskId, signal: running.controller.signal,
            }) : messages;
            const withTurn = attachTurnImages(
              prepareModelWebReadings(storage.business.db, roleId, behavior.visibility.projectMessages(refreshed, this.ctx.now().toISOString())),
              attachmentImages,
            );
            return attachToolImages(
              storage,
              execution.executionId,
              withTurn,
              options?.visionSupported !== false,
              this.ctx.attachments,
            );
          },
          onModelAccepted: (accepted) => {
            signalStore.accepted(accepted.retainedBlocks);
            behavior.accepted(accepted.retainedBlocks, this.ctx.now().toISOString());
            new MemoryStore(storage.business.db).recordDeliveries(roleId, accepted.executionId, accepted.memoryReads, this.ctx.now().toISOString());
            recordAcceptedWebReadings(storage.business.db, {
              ...accepted,
              now: this.ctx.now().toISOString(),
              ...(this.ctx.timeZone ? { timeZone: this.ctx.timeZone } : {}),
            });
          },
          ...(booksForTurn && { onWorldbookConsumed: booksForTurn.accept }),
          evidenceQuery: () => [
            ...pendingMessages.flatMap((message) => [
              message.content,
              ...(message.attachments?.map((attachment) => attachment.fileName) ?? []),
            ]),
            ...replyToolKeys,
            continuationTask?.goal ?? "",
            autonomy?.intent ?? "",
            storyQuery,
          ].join("\n"),
          selectEvidence: (context) => exchangeTurn || peer ? [] : findAgentEvidence(
            storage.business.db,
            { roleId, windowId, taskId: replyToolTask ?? context.taskId, scope: "window",
              ...(audience.storyTime !== undefined && { storyTime: audience.storyTime }) },
            context.query,
            context.messages,
            context.initialRound && (continuationTask !== null || replyToolTask !== null),
            readWebHistoryProjection,
            !directDialogue || continuationTask !== null || replyToolSource !== null || context.taskId !== null,
          ),
          signal: running.controller.signal,
          checkRunning,
          checkStopBoundary,
          checkDispatch,
          markToolDispatched: toolCallId => {
            if (backgroundedTool) {
              this.ctx.roleAccess.withStore(roleId, fresh => fresh.business.markToolCallRunning(roleId, toolCallId));
            } else {
              storage.business.markToolCallRunning(roleId, toolCallId);
            }
          },
          emitDelta: (text) => {
            if (peer || autonomy) return;
            if (holdOutput) heldOutput = true;
            lastRoundText += text;
            checkRunning();
            if (!holdOutput) outputDelivery.append(text, performance());
          },
          onTrailingControlBlock: () => {
            checkRunning();
            if (!holdOutput) outputDelivery.settleBeforeControlBlock(performance());
            return directDialogue && !holdOutput && !saved && !continuationTask && !replyToolSource &&
              replyChannel === "scene" && !!outputDelivery.outputEpoch && !!outputDelivery.cleanText.trim() &&
              !outputDelivery.unpublishedTail.trim();
          },
          stripReplyChannelHeader: directDialogue &&
            !pendingMessages.some(({ content }) => mentionsReplyChannelLabel(content)),
          ensureTask,
          now: this.ctx.now,
          localDate: roundLocalDate,
          maxToolRounds: this.ctx.maxToolRounds,
          purpose,
          ...(resolvedPreset?.sampling === undefined ? {} : { sampling: resolvedPreset.sampling }),
          meter,
          ...(this.ctx.onModelCallFinished === undefined
            ? {}
            : { onModelCallFinished: this.ctx.onModelCallFinished }),
          tokenCountCache: this.ctx.tokenCountCache,
          onContextBudgetPressure: ({ used, limit, mode }) => {
            if (mode === "tokens" && limit > 0 && used / limit >= DEFAULT_CYCLE_TOKEN_PRESSURE_RATIO) {
              contextPressureTriggered = true;
            }
          },
          toolForegroundWaitMs: this.ctx.toolForegroundWaitMs,
          onBackgroundToolSettled: (settlement) =>
            this.handleBackgroundToolSettled(settlement),
          onToolBackgrounded: () => {
            backgroundedTool = true;
          },
          onSegmentHalt: (kind) => {
            haltKind = kind;
          },
          ...sceneOutput.handlers(replyChannel, resolvedPreset, cardRuntime.kind === "staged", initialOutfitBrief),
          registerBackgroundTool: (settlement, backgroundRoleId) => {
            // 按任务记在途工具：任务终结后要等它们结算再释放资源（283 R03）。
            const backgroundTaskId = taskId;
            if (backgroundTaskId !== null) {
              this.state.backgroundToolsByTask.set(
                backgroundTaskId,
                (this.state.backgroundToolsByTask.get(backgroundTaskId) ?? 0) + 1,
              );
            }
            this.state.backgroundToolSettles.add(settlement);
            this.state.backgroundToolsByRole.set(
              backgroundRoleId,
              (this.state.backgroundToolsByRole.get(backgroundRoleId) ?? 0) + 1,
            );
            void settlement.then(() => {
              this.state.backgroundToolSettles.delete(settlement);
              const remaining = (this.state.backgroundToolsByRole.get(backgroundRoleId) ?? 1) - 1;
              if (remaining <= 0) {
                this.state.backgroundToolsByRole.delete(backgroundRoleId);
              } else {
                this.state.backgroundToolsByRole.set(backgroundRoleId, remaining);
              }
              if (backgroundTaskId !== null) {
                const taskRemaining =
                  (this.state.backgroundToolsByTask.get(backgroundTaskId) ?? 1) - 1;
                if (taskRemaining <= 0) {
                  this.state.backgroundToolsByTask.delete(backgroundTaskId);
                } else {
                  this.state.backgroundToolsByTask.set(backgroundTaskId, taskRemaining);
                }
                if (taskRemaining <= 0 && this.state.catalogClosePending.has(backgroundTaskId)) {
                  // 最后一个在途工具已结算：关闭目录，收尾后释放资源占用（283 R03）。
                  void this.ctx.scheduler.closeTaskCatalog(backgroundTaskId);
                }
                this.releaseTaskResources(backgroundRoleId, backgroundTaskId);
              }
              if (remaining <= 0) {
                // 最后一个后台工具结算：前台执行可能早已退出，停止确认不能只等
                // 前台收尾。结算回调先于计数递减执行，这里确认不会丢原调用记录。
                this.ctx.scheduler.confirmStopIfIdle(backgroundRoleId, execution.executionId);
                // 前台执行恰好还在收尾时同步确认会跳过，再延后一次兜底收敛。
                const deferredRoleId = backgroundRoleId;
                const deferredExecutionId = execution.executionId;
                const timer = setTimeout(() => {
                  this.ctx.scheduler.notifyExternalIdle(deferredRoleId, deferredExecutionId);
                }, 0);
                timer.unref?.();
              }
            });
          },
        },
        checkpoints,
      );
      const result = await runner.run({
        executionId: execution.executionId,
        roleId,
        windowId,
        messages,
        taskId,
        resume: input.resume === true,
        ...(frozenReplyStage ? { replyStage: frozenReplyStage } : {}),
        ...(sceneOutput.plan.checkpoint ? { sceneOutput: sceneOutput.plan.checkpoint } : {}),
      });
      checkRunning();
      if (peer && autonomy?.wakeId) {
        this.ctx.exchanges.finishUnanswered(roleId, autonomy.wakeId, "ROLE_EXCHANGE_DECLINED");
      } else if (autonomy?.wakeId && this.ctx.exchanges.finishUnanswered(roleId, autonomy.wakeId, "ROLE_EXCHANGE_NO_REPLY")) {
        throw new AppError(409, "ROLE_EXCHANGE_NO_REPLY", "本次自主活动结束时未发送会话回复");
      }
      const stopKind = result.segment.stopKind;
      const resolution = lifecycle.resolve(result, execution.triggerType === "tool_result");
      const taskDecision = resolution?.decision ?? null;
      const terminal=result.rounds.at(-1)?.toolCalls.at(-1);
      const finish=terminal?.name==="autonomy_finish" && terminal.result.status==="success" ?
        terminal.arguments as {outcome:AutonomyFinish;digest?:string}:undefined;
      if (autonomy && (peer || finish) && taskDecision?.action.kind==="finish" && !resolution?.notice) {
        const now=this.ctx.now().toISOString();
        const digest=peer ? (result.taskAction?.kind==="finish" && result.taskAction.endReason==="ROLE_EXCHANGE_DELIVERED"
          ?"本轮角色间发言已送达。":"暂不联系。") : typeof finish?.digest==="string"?finish.digest:"";
        const record=storage.business.db.transaction(()=>{
          const savedRecord=store.commitAutonomyOutcome({executionId:execution.executionId,outcome:peer?"peer":finish!.outcome,
            digest,now,taskDecision,statePatch:this.ctx.prompt.validateOutfitStatePatch(storage,roleId,result.statePatch)});
          lifecycle.apply(taskDecision,execution.executionId,now,autonomy.activityId);
          if (!peer) {
            booksForTurn?.commit(now);
            new LifeProjectService(storage.business.db,roleId).record(execution.executionId,now);
          }
          signalStore.completed();
          return savedRecord;
        }).immediate();
        this.ctx.onFeedChange?.("activity",roleId);
        if (record?.meaningful) this.ctx.memoryRuntime?.notifyEvidence(roleId);
        if (reflection && autonomy.wakeId) {
          try {this.ctx.exchanges.contacts.offer(roleId,autonomy.wakeId);}
          catch (error) {logReflectionFailure("ROLE_CONTACT_PLAN_FAILED",roleId,error);}
        }
        return;
      }
      // 切段／暂停／熔断时模型可能没有给出正文：按已保存的真实进度补一段说明，
      // 不把「本段已推进」误判成空回复失败（DL-154 / DL-158）。
      // checkpoint 保留整条执行的工具和正文；已经独立交付的中断回复有自己的消息边界。
      const resumedAfterDelivery = input.resume && (outputDelivery.outputEpoch !== undefined || store.hasInterruptedOutput(execution.executionId));
      const reviewed = resolution?.notice ?? (holdOutput ? lastRoundText : undefined);
      // 互聊仅通过上面的内部结算路径完成。意外中断不补写占位句。
      if (peer) throw new AppError(409,"ROLE_EXCHANGE_NOT_FINISHED","本轮互聊未正常结算");
      const rawReplyText = reviewed === undefined
        ? (resumedAfterDelivery || heldOutput ? outputDelivery.cleanText : result.text)
        : outputDelivery.replaceUnpublishedTail(reviewed);
      const replyText = replyChannel === "phone" && !resolution?.reviewedText
        ? phoneSpeech(rawReplyText, { preserveChannelLabels: directDialogue }) : rawReplyText;
      if (resolution?.notice) {
        // 替换正文时舍弃未交付文本的表演、地点和标签，避免把草稿旁路写进场景账本。
        if (inlinePerformance) inlinePerformance.directives.length = 0;
        sceneBackgrounds.length = inheritedBackgroundCount;
        sceneOutput.reset();
      }
      // 此轮已成功结束，所有字在中断前均已交付。只保存完成回执，保留原中断消息及其证据。
      const completionOnly = resumedAfterDelivery && result.lastRoundEchoOnly && replyText.length === 0;
      const content =
        replyText.trim().length > 0
          ? replyText
          : stopKind === null || completionOnly
            ? ""
            : segmentNotice(stopKind);
      if (content.length === 0 && !completionOnly && !hasExecutionDelivery()) {
        throw new ModelRequestFailedError("模型没有产生可保存的回复文字", {
          reason: "EMPTY_RESPONSE",
        });
      }
      if (autonomy && content) outputDelivery.append(content,performance());
      outputDelivery.finish(content, performance());
      const delivery = { turn: roleplayTurn, sceneOutput, execution, windowId, dialogueMode, store, db: storage.business.db };
      if (sceneOutput.plan.checkpoint && promptSceneState && !completionOnly &&
          !resolution?.notice && !heldOutput && !stopKind && replyText.trim()) {
        // 同步提取可能在崩溃前就已派发。持久任务只和正文同事务建立，恢复提交时仍需入队。
        await extractTurnScene({
          ...delivery, scene: promptSceneState, reply: content, userLines: pendingLines, signal: running.controller.signal,
          mayDispatch: (sceneOutput.mode === "deferred" || saved?.nextNode !== "done") &&
            !this.ctx.activity?.isStopRequested(roleId), checkRunning,
        });
        checkRunning();
      }
      const automaticScene = replyChannel === "scene" && !completionOnly && autonomy === null && content.trim()
        ? this.ctx.autoScenes?.captureAutomaticConfig(roleId, storage.business.db) ?? null : null;
      const waiting = taskDecision?.action.kind === "pause" && taskDecision.action.waitReason === engineeringWait;
      // 直接对话漏标时只消费已发布的短时预算，用尽即回默认立绘，
      // 不再提交后调用独立标注模型；未启用内联的特殊通道保留既有标注（含自主额度语义）。
      const inlineApplied = inlinePerformance !== null;
      const appearance = new AppearanceStore(storage.business.db, roleId);
      const inlineOutfitId = inlinePerformance?.directives.reduce<string | undefined>((latest, directive) =>
        directive.outfit && appearance.getOutfit(directive.outfit) !== null ? directive.outfit : latest, undefined);
      const replyStatePatch = { ...result.statePatch };
      if (replyChannel === "phone") {
        delete replyStatePatch.outfitId;
        delete replyStatePatch.outfitReviewedOn;
      }
      const commitReply = () => store.commitConversation({
        ...epoch(),
        automaticScene,
        executionId: execution.executionId,
        content,
        statePatch: this.ctx.prompt.validateOutfitStatePatch(
          storage,
          roleId,
          inlineOutfitId === undefined ? replyStatePatch : {
            ...replyStatePatch, outfitId: inlineOutfitId, outfitReviewedOn: roundLocalDate,
          },
        ),
        countsAsConversationRound: autonomy === null,
        ...(this.ctx.batchDelayMs === undefined ? {} : { batchDelayMs: this.ctx.batchDelayMs }),
        ...(inlinePerformance === null ? {} : { inlinePerformance }),
        ...(sceneBackgrounds.length === 0 ? {} : { sceneBackgrounds }),
        ...(initialOutfitBrief?.current ? { sceneOutfitId: initialOutfitBrief.current.outfitId } : {}),
        onBeforeComplete: context => {
          booksForTurn?.commit(context.now);
          signalStore.completed();
          behavior.mentioned(context.replyMessage.messageId,context.replyMessage.content,context.now);
          if (directDialogue && !storyClock && dialogueMode === "chat" && !peer && !mobile && !continuationTask &&
              !replyToolSource && frozenSceneState?.timeAndScene.clockMode !== "story")
            signalStore.asked(windowId, context.replyMessage.content, context.now);
          return commitTurnScene({
            ...delivery, ...epoch(), replyChannel, completionOnly: !!completionOnly,
            initialOutfitBrief, inlineOutfitId, stateOutfitId: result.statePatch.outfitId,
            sceneBackgrounds, inheritedBackgroundCount, resetScene: !!resetScene,
            initialPlace: entry ? locationPatch(entry) : resetScene ? undefined : interruptedPlace,
            verifyGoals, checkProgress, pendingMessages, gap: emotionGap,
          })(context);
        },
        taskDecision,
        now: this.ctx.now().toISOString(),
      });
      // 与前台回复一起提交工程等待态。崩溃或先到的回执都不能把任务遗留在 active。
      const committed = waiting && taskDecision ? storage.business.db.transaction(() => {
        const reply = commitReply();
        lifecycle.apply(taskDecision, execution.executionId, this.ctx.now().toISOString(), autonomy?.activityId);
        if (autonomy?.activityId) new AutonomyStore(storage.business.db, roleId, this.ctx.timeZone).updateActivity({
          activityId: autonomy.activityId, status: "paused", summary: truncate(content, 2000),
        });
        return reply;
      })() : commitReply();
      // 这里只处理已提交原件。投影异常不能把已经送达的前台回复重新判成失败。
      const at=this.ctx.now().toISOString();
      const project=(code:string,run:()=>void)=>{
        try { run(); } catch (error) { logReflectionFailure(code,roleId,error); }
      };
      if (autonomy && !peer) project("LIFE_PROJECT_CAPTURE_FAILED",()=>
        new LifeProjectService(storage.business.db,roleId).record(execution.executionId,at));
      if (directDialogue && !mobile) {
        project("RELATIONSHIP_CAPTURE_FAILED",()=>new RelationshipEvolutionService(storage.business.db,roleId)
          .capture(windowId,execution.executionId,at,audience.storyTime));
        if (!storyClock) {
          project("PREFERENCE_RELEARN_FAILED",()=>new LearnedPreferenceService(storage.business.db,roleId)
            .capture(windowId,execution.executionId,at));
          project("THREAD_FEEDBACK_FAILED",()=>{
            const feedback=new ThreadFeedbackService(storage.business.db,roleId);
            feedback.reconcile(at);
            feedback.resume(windowId,execution.executionId,at);
          });
        }
      }
      if (sceneOutput.deferReady) this.ctx.sceneExtraction?.schedule(roleId);
      const stageCandidate = stageVerificationStore?.get(committed.replyMessage.messageId);
      if (stageCandidate?.status === "pending") {
        this.ctx.stageVerifier?.scheduleVerification({
          roleId,
          windowId,
          dialogueMode,
          anchorMessageId: stageCandidate.anchorMessageId,
          executionId: stageCandidate.executionId,
          fromStageId: stageCandidate.fromStageId,
          ...(stageCandidate.proposal === null ? {} : { proposal: stageCandidate.proposal }),
        });
      }
      if (inlineOutfitId !== undefined || typeof result.statePatch.outfitId === "string") {
        this.ctx.onFeedChange?.("role_state", roleId);
      }
      if (committed.observedBatch && this.ctx.batchDelayMs !== undefined) {
        this.ctx.batchDelivery.notify(roleId);
      }
      if (automaticScene) this.ctx.autoScenes?.dispatchAutomatic(roleId, windowId);
      // 30+n 周期评估：本轮消息与回复提交后检查是否达到整理阈值或 token 压力；
      // 整理在后台异步执行，完成并核对覆盖范围后才原子切换下一周期左边界。
      const postCommitCycle = autonomy ? null : selectCycleHistory(
        storage.business.db,
        roleId,
        windowId,
        new Set(),
        this.ctx.now().toISOString(),
        this.ctx.windowCycle,
        contextPressureTriggered,
      );
      if (postCommitCycle?.compaction) {
        this.ctx.scheduleWindowCompaction(postCommitCycle.compaction);
      }
      if (replyChannel === "scene" && !completionOnly && !inlineApplied) this.ctx.queueSegmentAnnotation({
        roleId,
        windowId,
        executionId: execution.executionId,
        messageId: committed.replyMessage.messageId,
        outfitId:
          typeof committed.state.outfitId === "string"
            ? committed.state.outfitId
            : null,
      });
      if (taskDecision) {
        taskId = taskDecision.taskId;
        pausedByDecision = taskDecision.action.kind === "pause";
        if (!waiting) {
          let finished: string | undefined;
          try {
            finished = lifecycle.apply(taskDecision, execution.executionId, this.ctx.now().toISOString(), autonomy?.activityId);
          } catch {
            // 回复与决定已同事务保存，重启时从同一决定补齐。
          }
          if (finished) this.afterTaskFinished(roleId, finished);
        }
      }
      if (taskDecision !== null && taskDecision.action.kind === "continue") {
        this.ctx.scheduler.queueTaskContinuation(roleId, {
          taskId: taskDecision.taskId,
          windowId,
          sourceExecutionId: execution.executionId,
        });
        continuationQueued = true;
      }
      if (taskDecision !== null && taskDecision.action.kind === "pause") {
        store.appendStreamEvent({
          windowId,
          executionId: execution.executionId,
          type: "execution_paused",
          payload: {
            executionId: execution.executionId,
            taskId: taskDecision.taskId,
            reason: taskDecision.action.reason,
            ...(taskDecision.action.waitReason === undefined
              ? {}
              : { waitReason: taskDecision.action.waitReason }),
          },
          now: this.ctx.now().toISOString(),
        });
      }
      // 续行只结束本段执行。保留原活动与已领取的反思机会，等最后一段再结算。
      if (autonomy !== null && !waiting && !continuationQueued) {
        // 真实任务已暂停时，活动也要标记为暂停（Feed 只展示等待中的暂停活动）；
        // 当前唤醒仍按完成结算，工程等待已在上面的提交事务里单独暂停活动。
        let taskPaused = false;
        if (taskId !== null) {
          try {
            taskPaused =
              storage.business.getTask(roleId, taskId).status === "paused";
          } catch {
            taskPaused = false;
          }
        }
        try {
          if (autonomy.activityId !== null) {
            this.ctx.autonomy?.updateActivity(roleId, {
              activityId: autonomy.activityId,
              status: taskPaused ? "paused" : "completed",
              summary: truncate(content, 2000),
            });
          }
          if (autonomy.wakeId !== null) {
            this.ctx.autonomy?.completeWake(roleId, autonomy.wakeId, reflection && taskPaused ? "REFLECTION_INCOMPLETE" : null);
            if (reflection && !taskPaused) {
              try { this.ctx.exchanges.contacts.offer(roleId, autonomy.wakeId); }
              catch (error) { logReflectionFailure("ROLE_CONTACT_PLAN_FAILED", roleId, error); }
            }
          }
        } catch {
          // 活动记录失败不覆盖已提交的回复。
        }
      } else if (
        autonomy === null &&
        hasExecutionVisibleAction(storage.business.db, roleId, execution.executionId)
      ) {
        this.ctx.onFeedChange?.("activity", roleId);
      }
      this.ctx.memoryRuntime?.notifyEvidence(roleId);
    } catch (error) {
      if (mobile) {
        const rejected = error instanceof AppError && error.code === "MOBILE_IMAGE_REJECTED";
        advanceReply(storage.business.db, execution.executionId, running.controller.signal.aborted ? "interrupted" : "failed",
          rejected ? "MOBILE_IMAGE_REJECTED" : "MOBILE_REPLY_FAILED");
      }
      let status: ExecutionRecord["status"] | null = null;
      try {
        status = store.getExecution(execution.executionId).status;
      } catch {
        status = null;
      }
      if (status === "running" && !running.superseded) {
        const code = errorCodeOf(error);
        if (autonomy?.wakeId && code !== "TOOL_BACKGROUNDED") this.ctx.exchanges.finishUnanswered(roleId, autonomy.wakeId, code);
        if (!mobile && code === "TOOL_BACKGROUNDED") {
          // 慢工具转后台：释放决策位置，工具继续在后台执行；
          // 不结束任务、不拉黑窗口、不动活动与唤醒；
          // 用户消息保持领取状态，由原任务续行接手。
          try {
            store.interruptExecution({
              executionId: execution.executionId,
              ...epoch(),
              ...(sceneBackgrounds.length === 0 ? {} : { sceneBackgrounds }),
              status: "superseded",
              reason: code,
              errorCode: code,
              keepClaimedMessages: true,
              ...(inlinePerformance !== null && inlinePerformance.directives.length > 0
                ? { inlinePerformance }
                : {}),
              now: this.ctx.now().toISOString(),
            });
          } catch {
            // 状态已由其他路径改变，保留已有事件。
          }
          backgroundedTool = true;
          if (hasExecutionVisibleAction(storage.business.db, roleId, execution.executionId)) {
            this.ctx.onFeedChange?.("activity", roleId);
          }
        } else if (code === "ROLE_STOP_REQUESTED") {
          // 执行、任务和原活动同时停下，保留已领取的唤醒。手机恢复需重新鉴权。
          pausedByStop = true;
          try {
            const now = this.ctx.now().toISOString();
            storage.business.db.transaction(() => {
              store.interruptExecution({
                executionId: execution.executionId, ...epoch(), status: "paused",
                reason: code, errorCode: code, keepClaimedMessages: !mobile, now,
                ...(sceneBackgrounds.length && { sceneBackgrounds }),
                ...(inlinePerformance?.directives.length && { inlinePerformance }),
              });
              if (!taskId) return;
              storage.business.pauseTask({ roleId, taskId, endReason: code });
              if (autonomy) new AutonomyStore(storage.business.db, roleId, this.ctx.timeZone)
                .pauseActivity(execution.executionId, taskId, now);
            })();
          } catch {
            // 状态已由其他路径改变，保留已有事件。
          }
          if (
            autonomy === null &&
            hasExecutionVisibleAction(storage.business.db, roleId, execution.executionId)
          ) {
            this.ctx.onFeedChange?.("activity", roleId);
          }
          this.ctx.memoryRuntime?.notifyEvidence(roleId);
        } else if (code === "AUTONOMY_BUDGET_EXHAUSTED" && autonomy !== null && !exchangeWake(autonomy.wakeId) &&
            !isContactWake(autonomy.wakeId) && !autonomy.wakeId?.startsWith("coplay/")) {
          pausedForBudget = true;
          try {
            store.interruptExecution({
              executionId: execution.executionId,
              ...epoch(),
              ...(sceneBackgrounds.length === 0 ? {} : { sceneBackgrounds }),
              status: "paused",
              reason: code,
              errorCode: code,
              ...(inlinePerformance !== null && inlinePerformance.directives.length > 0
                ? { inlinePerformance }
                : {}),
              now: this.ctx.now().toISOString(),
            });
          } catch {
            // 状态已由其他路径改变，保留已有事件。
          }
          try {
            if (taskId !== null) {
              this.ctx.autonomy?.pauseForBudget(roleId, {
                taskId,
                activityId: autonomy.activityId,
                wakeId: autonomy.wakeId,
              });
            }
          } catch {
            // 暂停安排失败时保留已保存的执行暂停状态，可人工处理。
          }
          this.ctx.memoryRuntime?.notifyEvidence(roleId);
        } else {
          // DL-207：把 sse-reader / protocols 已产出的安全诊断（阶段、HTTP 状态、
          // 白名单 cause code）补进 execution_failed 可观察字段；沿用 runner 原有
          // modelErrorReason / modelHttpStatus，不写入凭据、正文、URL 或原始异常文本。
          const diagnostics =
            code === "MODEL_REQUEST_FAILED" || code === "MODEL_REQUEST_TIMEOUT"
              ? modelFailureDiagnostics(error, output?.cleanText ?? "")
              : null;
          try {
            const upstreamStatus = diagnostics?.httpStatus;
            const modelErrorReason =
              diagnostics === null
                ? undefined
                : formatModelFailureReason(diagnostics);
            const transientFailure = code === "MODEL_REQUEST_TIMEOUT" ||
              (code === "MODEL_REQUEST_FAILED" &&
                (upstreamStatus === 408 || upstreamStatus === 429 || (upstreamStatus ?? 0) >= 500 ||
                  diagnostics?.stage === "fetch" && diagnostics.reason !== "ABORTED" ||
                  diagnostics?.reason === "STREAM_INTERRUPTED" || diagnostics?.reason === "STREAM_TRUNCATED"));
            const retryAfter = (error as { details?: { retryAfterMs?: number } } | null)?.details?.retryAfterMs;
            const cooldown = upstreamStatus === 429 ? retryAfter ?? 1000 : 0;
            // 场记损坏只允许空白、无副作用的原轮补答一次。已派发但未返回的工具同样不可重放。
            const continuityRetry = !running.singleAttempt && diagnostics?.reason?.startsWith("CONTINUITY_") &&
              !input.resume && !hasExecutionDelivery() && !store.replyToolSource(execution.executionId);
            const mayRetry = !running.singleAttempt && !hasCognitionDelivery(storage.business.db, execution.executionId) &&
               execution.triggerType === "user_message" && pendingMessages.length > 0 && !output?.cleanText &&
              !running.controller.signal.aborted && (transientFailure || !!continuityRetry) && !store.wasReplyRetry(execution.executionId);
            if (mayRetry && cooldown > 0 && cooldown <= 30_000) {
              await waitForRetry(cooldown, undefined, { signal: running.controller.signal }).catch(() => {});
              if (running.superseded || running.controller.signal.aborted) return;
            }
            const autoRetryPending = mayRetry && cooldown <= 30_000;
            store.interruptExecution({
              executionId: execution.executionId,
              ...epoch(),
              ...(sceneBackgrounds.length === 0 ? {} : { sceneBackgrounds }),
              status: "failed",
              autoRetryPending,
              reason: code,
              errorCode: code,
              ...(inlinePerformance !== null && inlinePerformance.directives.length > 0
                ? { inlinePerformance }
                : {}),
              ...(modelErrorReason === undefined ? {} : { modelErrorReason }),
              ...(upstreamStatus !== undefined && upstreamStatus >= 400 && upstreamStatus <= 599
                ? { modelHttpStatus: upstreamStatus } : {}),
              now: this.ctx.now().toISOString(),
            });
          } catch {
            // 状态已由其他路径改变，保留已有事件。
          }
          // 仅阻塞仍需手工重试的失败批次。已交付系统回执时，下一批应照常领取。
          const pendingReply = mobile ? null : store.getFailedReply(windowId);
          if (pendingReply && !pendingReply.autoRetryPending && code !== "AUTONOMY_BUDGET_EXHAUSTED" &&
              !exchangeWake(autonomy?.wakeId) && !isContactWake(autonomy?.wakeId)) {
            this.state.blockedWindows.add(windowKey(roleId, windowId));
          }
          if (taskId !== null && code !== "TASK_ENDED") {
            const saved = store.savedTaskFinish(execution.executionId);
            const finish = saved?.taskId === taskId ? saved : undefined;
            const { decision } = lifecycle.recover(taskId, execution.executionId,
              finish || !engineering.awaiting(taskId)
                ? { kind: "finish", status: finish?.status ?? "failed", endReason: finish?.reason ?? code }
                : null);
            const finished = lifecycle.apply(decision, execution.executionId, this.ctx.now().toISOString(), autonomy?.activityId);
            if (finished) {
              this.afterTaskFinished(roleId, finished);
            } else if (decision.action.kind === "continue") {
              this.ctx.scheduler.queueTaskContinuation(roleId, { taskId, windowId, sourceExecutionId: execution.executionId });
              continuationQueued = true;
            } else {
              pausedByDecision = true;
            }
          }
          if (autonomy !== null && !continuationQueued) {
            try {
              if (autonomy.activityId !== null) {
                const failureSummary =
                  diagnostics === null || diagnostics.stage === "unknown"
                    ? undefined
                    : formatModelFailureSummary(diagnostics);
                this.ctx.autonomy?.updateActivity(roleId, {
                  activityId: autonomy.activityId,
                  status: "failed",
                  ...(failureSummary === undefined
                    ? {}
                    : { summary: failureSummary }),
                });
              }
              if (autonomy.wakeId !== null) {
                this.ctx.autonomy?.completeWake(roleId, autonomy.wakeId, code);
              }
            } catch {
              // 活动记录失败不覆盖执行失败状态。
            }
          } else if (autonomy === null && hasExecutionVisibleAction(storage.business.db, roleId, execution.executionId)) {
            this.ctx.onFeedChange?.("activity", roleId);
          }
          this.ctx.memoryRuntime?.notifyEvidence(roleId);
        }
      }
    } finally {
      releaseCognition?.();
      if (mobile) cleanupMobileImages(storage, execution.executionId);
      output?.discardUnpublished();
      if (stageReplyHeld) this.ctx.stageVerifier?.endReply(roleId, windowId, execution.executionId);
      let keepCatalog = false;
      if (continuationQueued) {
        // 本段已排队续行：任务目录与资源延续要留给下一执行段复用。
        keepCatalog = true;
      }
      if (!keepCatalog && running.superseded && taskId !== null) {
        try {
          if (storage.business.getTask(roleId, taskId).status === "active") {
            this.ctx.scheduler.queueTaskContinuation(roleId, {
              taskId,
              windowId,
              sourceExecutionId: execution.executionId,
            });
            keepCatalog = true;
          }
        } catch {
          // 任务已结束或不可读时不再安排继续执行。
        }
      }
      if (!keepCatalog && pausedForBudget && taskId !== null) {
        try {
          keepCatalog =
            storage.business.getTask(roleId, taskId).status === "paused";
        } catch {
          keepCatalog = false;
        }
      }
      if (!keepCatalog && pausedByStop && taskId !== null) {
        try {
          keepCatalog =
            storage.business.getTask(roleId, taskId).status === "paused";
        } catch {
          keepCatalog = false;
        }
      }
      if (!keepCatalog && pausedByDecision && taskId !== null) {
        try {
          keepCatalog =
            storage.business.getTask(roleId, taskId).status === "paused";
        } catch {
          keepCatalog = false;
        }
      }
      if (!keepCatalog && backgroundedTool && taskId !== null) {
        // 转后台后任务仍活跃时保住任务目录，供结果结算后的续行复用。
        try {
          keepCatalog =
            storage.business.getTask(roleId, taskId).status === "active";
        } catch {
          keepCatalog = false;
        }
      }
      if (
        !keepCatalog &&
        taskId !== null &&
        (this.state.backgroundToolsByTask.get(taskId) ?? 0) > 0
      ) {
        // 任务已终结但仍有已发出的后台工具：先不关连接，
        // 等结果结算后再关闭目录并释放资源占用（283 R03）。
        this.state.catalogClosePending.add(taskId);
        keepCatalog = true;
      }
      try {
        if (disposePreparation) await disposePreparation(keepCatalog);
        else if (!keepCatalog) await catalog?.close();
        if (!keepCatalog) {
          if (taskId !== null) {
            if (this.state.taskCatalogs.get(taskId)?.catalog === catalog) this.state.taskCatalogs.delete(taskId);
            // 目录直接在此关闭时也要补上资源释放（283 R03）。
            this.releaseTaskResources(roleId, taskId);
          }
        }
      } finally {
        modelLease?.release();
      }
    }
  }

  /**
   * 转后台的工具在后台结算（真实结果产生）后的入口：
   * 用独立存储句柄保存结果、结算计量并追加流事件，
   * 任务仍活跃时把真实结果交回原任务续行。
   */
  handleBackgroundToolSettled(settlement: BackgroundToolSettlement): void {
    let shouldNotifyFeed = false;
    let inserted = false;
    try {
      this.ctx.roleAccess.withStore(settlement.roleId, (storage) => {
        inserted = settleToolCall(storage.business, new ConversationStore(storage.business.db, settlement.roleId, this.ctx.timeZone),
          settlement, this.ctx.now().toISOString(), true);
        if (!inserted) return;
        shouldNotifyFeed = hasExecutionVisibleAction(
          storage.business.db,
          settlement.roleId,
          settlement.executionId,
        );
      });
    } catch {
      // 后台结算失败时保留执行侧的恢复路径：重启后按中断调用补录 unknown。
      return;
    }
    if (!inserted) return;
    if (shouldNotifyFeed) {
      this.ctx.onFeedChange?.("activity", settlement.roleId);
    }
    if (this.state.closed || settlement.taskId === null || settlement.windowId === null) {
      return;
    }
    try {
      const task = this.ctx.roleAccess.withStore(settlement.roleId, (storage) =>
        storage.business.getTask(settlement.roleId, settlement.taskId!),
      );
      if (task.status !== "active") {
        // 任务已终结：结果已记在原任务上，结算后即可释放资源占用（283 R03）。
        this.releaseTaskResources(settlement.roleId, settlement.taskId!);
        return;
      }
    } catch {
      this.releaseTaskResources(settlement.roleId, settlement.taskId!);
      return;
    }
    this.ctx.scheduler.queueTaskContinuation(settlement.roleId, {
      taskId: settlement.taskId,
      windowId: settlement.windowId,
      sourceExecutionId: settlement.executionId,
    });
    const deferred = setTimeout(() => { void this.ctx.schedule(settlement.roleId); }, 0);
    deferred.unref?.();
  }

  /**
   * 任务已终结时释放资源续用记录（283 R03）。
   *
   * 仍有在途后台工具、未结算的工具调用或尚未关闭的任务目录时保留占用，
   * 由结算回调与目录关闭后的收尾再次调用。任务仍在进行时不做任何处理。
   */
  releaseTaskResources(roleId: string, taskId: string): void {
    if (this.state.closed) {
      return;
    }
    if ((this.state.backgroundToolsByTask.get(taskId) ?? 0) > 0) {
      return;
    }
    if (this.state.taskCatalogs.has(taskId)) {
      // 目录关闭完成后 closeTaskCatalog 会再次调用。
      return;
    }
    if (this.state.closingTaskCatalogs.has(taskId)) {
      return;
    }
    try {
      this.ctx.roleAccess.withStore(roleId, (storage) => {
        const task = storage.business.getTask(roleId, taskId);
        if (task.status !== "completed" && task.status !== "failed") {
          return;
        }
        if (storage.business.hasUnsettledToolCalls(roleId, taskId)) {
          return;
        }
        for (const continuation of storage.business.listResourceContinuations(
          roleId,
          taskId,
        )) {
          if (continuation.endedAt === null) {
            storage.business.endResourceContinuation({
              roleId,
              taskId,
              resourceId: continuation.resourceId,
            });
          }
        }
      });
    } catch {
      // 存储暂不可用时保留续用记录；重启或下次收尾继续释放。
    }
  }

  /** 仅在父任务终态提交后调用。子工程立即停发，普通工具仍按已派发结果结算。 */
  afterTaskFinished(roleId: string, taskId: string): void {
    this.ctx.adminServices?.managedEngineering?.cancelTask(roleId, taskId);
    this.ctx.scheduler.removePendingContinuation(roleId, taskId);
    this.releaseTaskResources(roleId, taskId);
    this.ctx.memoryRuntime?.notifyTaskFinished(roleId, taskId);
  }

  finishTask(input: {
    roleId: string;
    taskId: string;
    status: "completed" | "failed";
    endReason: string;
  }): TaskRecord {
    const task = this.ctx.roleAccess.withStore(input.roleId, (storage) => {
      if (input.status === "completed" &&
          new TaskLifecycle(storage, input.roleId).holdsOutput(input.taskId) &&
          storage.business.getTask(input.roleId, input.taskId).status !== "completed") {
        throw new AppError(409, "TASK_RESULT_PENDING", "工程回执、任务验收或正文交付尚未完成");
      }
      return storage.business.finishTask(input);
    });
    try {
      this.ctx.autonomy?.cancelPendingBudgetResumes(
        input.roleId,
        input.taskId,
        "TASK_ENDED",
      );
    } catch {
      // 任务已经结束；取消失败时由恢复领取时的终态检查兜底。
    }
    // 资源续用记录要等在途工具结算与连接收尾后释放（283 R03）。
    this.ctx.scheduler.closeTaskCatalogAfterSettled(input.taskId);
    this.afterTaskFinished(input.roleId, input.taskId);
    return task;
  }

  /**
   * 显式取消未完成的任务（进行中或已暂停）（DL-154 / DL-158）。
   * 若任务正运行，先中止当前执行并中断待继续队列；保留已发出工具调用的后台结算责任（DL-103）。
   */
  cancelTask(input: {
    roleId: string;
    taskId: string;
    reason?: string;
  }): TaskRecord {
    const reason = input.reason?.trim() || "USER_CANCELLED";
    const now = this.ctx.now().toISOString();
    const runningSnapshot = this.state.running.get(input.roleId);
    const { task: finished, matchedRunning } = this.ctx.roleAccess.withStore(
      input.roleId,
      (storage) =>
        storage.business.db.transaction(() => {
          const current = storage.business.getTask(input.roleId, input.taskId);
          if (current.status === "completed") {
            throw new TaskStateConflictError(
              current.taskId,
              current.status,
              "failed",
            );
          }
          if (current.status === "failed") {
            if (current.endReason === reason) {
              return {
                task: current,
                matchedRunning: null as RunningExecution | null,
              };
            }
            throw new TaskStateConflictError(
              current.taskId,
              current.status,
              "failed",
            );
          }
          const store = new ConversationStore(
            storage.business.db,
            input.roleId,
            this.ctx.timeZone,
          );
          let matched: RunningExecution | null = null;
          let eventExecutionId: string | null = null;
          let eventWindowId: string | null = null;
          if (runningSnapshot !== undefined && !runningSnapshot.superseded) {
            const activeTask = store.getPrimaryExecutionTask(
              runningSnapshot.executionId,
            );
            if (activeTask?.taskId === input.taskId && activeTask.relation !== "references") {
              store.interruptExecution({
                executionId: runningSnapshot.executionId,
                ...(runningSnapshot.outputEpoch !== undefined && { outputEpoch: runningSnapshot.outputEpoch }),
                status: "failed",
                reason,
                errorCode: reason,
                keepClaimedMessages: true,
                now,
              });
              matched = runningSnapshot;
              eventExecutionId = runningSnapshot.executionId;
              eventWindowId = runningSnapshot.windowId;
            }
          }
          const task = storage.business.finishTask({
            roleId: input.roleId,
            taskId: input.taskId,
            status: "failed",
            endReason: reason,
          });
          store.settleCancelledInputs(input.taskId, now);
          if (eventExecutionId === null) {
            const latest = storage.business.findLatestTaskExecutionWindow(
              input.roleId,
              input.taskId,
            );
            if (latest !== null) {
              eventExecutionId = latest.executionId;
              eventWindowId = latest.windowId;
            }
          }
          if (eventExecutionId !== null && eventWindowId !== null) {
            store.appendStreamEvent({
              windowId: eventWindowId,
              executionId: eventExecutionId,
              type: "task_cancelled",
              payload: {
                taskId: input.taskId,
                executionId: eventExecutionId,
                windowId: eventWindowId,
                endReason: reason,
              },
              now,
            });
          }
          return { task, matchedRunning: matched };
        })(),
    );
    // 只有持久化事务成功提交后，才中止在途执行，避免写入失败导致状态分裂。
    if (matchedRunning !== null && !matchedRunning.superseded) {
      matchedRunning.superseded = true;
      matchedRunning.controller.abort();
      if (this.state.running.get(input.roleId) === matchedRunning) {
        this.state.running.delete(input.roleId);
      }
      this.state.detached.add(matchedRunning);
    }
    try {
      this.ctx.autonomy?.cancelPendingBudgetResumes(
        input.roleId,
        input.taskId,
        "TASK_ENDED",
      );
      const activity = this.ctx.autonomy?.getLatestActivityByTask(
        input.roleId,
        input.taskId,
      );
      if (
        activity !== undefined &&
        activity !== null &&
        (activity.status === "running" || activity.status === "paused")
      ) {
        this.ctx.autonomy?.updateActivity(input.roleId, {
          activityId: activity.activityId,
          status: "failed",
          summary: `任务已取消：${reason}`,
        });
      }
    } catch {
      // 取消辅助记录失败不影响主任务已取消状态。
    }
    this.ctx.scheduler.closeTaskCatalogAfterSettled(input.taskId);
    this.afterTaskFinished(input.roleId, input.taskId);
    // 等待回执的群聊任务不占运行位置，取消后也要清理原房间的等待。
    void this.ctx.schedule(input.roleId);
    return finished;
  }
}

/** 消息与有序附件只在本次准备中比较，不输出到日志或模型。 */
function inputKey(execution: ExecutionRecord, messages: RunExecutionInput["pendingMessages"]) {
  return JSON.stringify([sceneSourceKey(execution, messages), messages.map(m => m.attachments?.map(a => a.attachmentId))]);
}

function attachTurnImages(
  messages: ModelMessage[],
  attachmentImages: ReadonlyMap<string, readonly ModelImageAttachment[]> | undefined,
): ModelMessage[] {
  if (attachmentImages === undefined || attachmentImages.size === 0) {
    return messages;
  }
  return messages.map((message) => {
    if (message.source?.currentUserRequest !== true || !message.source.messageId) {
      return message;
    }
    const images = attachmentImages.get(message.source.messageId);
    return images === undefined || images.length === 0 ? message : { ...message, images };
  });
}

/**
 * DL-206：内联语音情绪与后台标注共用同一生效引擎解析。
 * 读取失败或未启用时按不注入处理，不影响正文生成。
 */
function readInlineVoice(
  storage: RoleStorage,
  roleId: string,
  resolve: (
    settings: VoiceSettingsRecord,
  ) => { enabled: boolean; ttsEngine: string | null },
): { enabled: boolean; ttsEngine: string | null; revision?: string } {
  try {
    const settings = new VoiceStore(storage.business.db, roleId).getSettings();
    return settings === null
      ? { enabled: false, ttsEngine: null }
      : { ...resolve(settings), revision: JSON.stringify([settings.updatedAt, settings.serviceId, settings.engine,
        settings.voiceSource.kind === "preset" ? settings.voiceSource.voiceId : settings.voiceSource.referenceAssetId]) };
  } catch {
    return { enabled: false, ttsEngine: null };
  }
}
