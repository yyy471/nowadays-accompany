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
  AgentReplyStageContext,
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
import { matchableWorldbookEntries, matchWorldbooks } from "../../domain/worldbook.js";
import { turnWorldbook } from "./turn-worldbook.js";
import { resolveSceneBackground, type SceneBackground } from "../../domain/scene-background.js";
import { acquireTurnModel } from "./turn-model.js";
import { performanceCatalog } from "../../domain/segment-performance.js";
import { readWorldbookRuntime } from "../../storage/role/worldbook-store.js";
import {
  resolveEffectiveRolePreset,
  type ResolvedDialoguePreset,
} from "../../domain/dialogue-preset.js";
import type { CapturedTagBlock } from "../../domain/inline-capture-tags.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { appendTurnBlock } from "./roleplay/context/context-assembler.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { StageVerificationStore, type StageProposalCandidate } from "../../storage/conversation/stage-verification-store.js";
import {
  createEmptyWindowSceneState,
  extractWorldbookCluesFromScene,
  mergeSceneLedgerPatch,
  prepareSceneForNextTurn,
  type SceneLedgerPatch,
  type WindowSceneState,
} from "../../domain/scene-ledger.js";
import {
  SceneLedgerStore,
  type WindowSceneStateRecord,
} from "../../storage/conversation/scene-ledger-store.js";
import {
  type AgentRoundPrompt,
} from "./turn-engine.js";
import { dialogueFactHistory, earlierExchange, findAgentEvidence } from "./conversation-history.js";
import { dialogueFactState, hasFactUpdate } from "./roleplay/fact-state.js";
import { bindDialogueRecallTools, projectDialogueRecall, refreshDialogueRecallMessages } from "./dialogue-recall-projection.js";
import {
  formatModelFailureReason,
  formatModelFailureSummary,
  modelFailureDiagnostics,
} from "./conversation-failure-diagnostics.js";
import { attachToolImages } from "./tool-image-projection.js";
import { adjacentInput, dialogueContinuity, recentDecisions, stageEntryLines } from "./roleplay/continuity.js";
import { loadAgentTools, worldbookLookupTool } from "./agent-tools.js";
import type { AgentToolCatalog } from "./tool-catalog-types.js";
import {
  agreementHint, asksAboutOutcome, hasRecentBoundary, keepsReturningToTopic, lastReplyProposed, mentionsAgreement, possibleRevision,
  recentPlayerEvidence, startsLaterScene, storyContextQuery,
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
  selectCycleHistory,
} from "./window-context-cycle.js";

interface ExecutionDeps extends Pick<ConversationContext,
  | "state" | "roleAccess" | "appStore" | "appRoot" | "now" | "timeZone"
  | "activity" | "autonomy" | "exchanges" | "memory" | "memoryRuntime" | "stageVerifier"
  | "bindings" | "modelFactory" | "createTurnEngine" | "prompt" | "tokenCountCache" | "windowCycle"
  | "adminServices" | "attachments" | "autoScenes" | "segmentAnnotation" | "batchDelivery" | "batchDelayMs"
  | "maxToolRounds" | "toolForegroundWaitMs" | "hasExternalWork" | "onFeedChange" | "onModelCallFinished"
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
    const autonomy = input.autonomy ?? null;
    // DL-203：执行开始时固化的对话模式与故事续写意图；恢复执行同样据此重建。
    const storyContext = store.getExecutionStoryContext(execution.executionId);
    const replyChannel = input.replyChannel ?? store.getExecutionChannel(execution.executionId);
    const dialogueMode = replyChannel === "phone" ? "chat" : storyContext.dialogueMode;
    const storyContinue = storyContext.storyIntentId !== null;
    // 每日穿搭与提示词时间快照按本轮开始决策时冻结，跨零点或工具续轮不改变本轮本地日期（B-08）。
    const roundNowIso = this.ctx.now().toISOString();
    const roundLocalDate = localDateFromIso(roundNowIso, this.ctx.timeZone);
    // 续行计量按原任务来源（DL-110）：唤醒接回的用户任务仍是用户任务，
    // 不消耗自主点数；只有自主任务继续受自主额度控制。
    const taskOrigin =
      input.taskId === null || input.taskId === undefined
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
    // 复用的任务目录可能来自自主执行、带有 autonomy_share；本轮是用户直接执行
    // （autonomy === null，与新建目录的 allowAutonomyShare 同判据）时只在派发合同
    // 里过滤该工具，不改写缓存目录本身，也不提前关闭其资源。purpose 只用于计量。
    const perRunCatalog = (base: AgentToolCatalog): AgentToolCatalog => {
      if (autonomy !== null) return base;
      const refreshEngineering = base.refreshEngineering;
      return {
        get tools() {
          return base.tools.filter((tool) => tool.name !== "autonomy_share");
        },
        skillBriefs: base.skillBriefs,
        warnings: base.warnings,
        ...(refreshEngineering === undefined
          ? {}
          : { refreshEngineering: (id: string) => refreshEngineering(id) }),
        close: () => base.close(),
      };
    };
    let catalog: AgentToolCatalog | null = null;
    let pausedForBudget = false;
    let pausedByDecision = false;
    let pausedByStop = false;
    let backgroundedTool = false;
    let continuationQueued = false;
    /** 本段已决定收尾的原因；收尾轮据此追加「禁止再调用工具」的指令。 */
    let haltKind: AgentSegmentStopKind | null = null;
    let taskId: string | null = input.taskId ?? null;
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
      | { outfitId: string | null; directives: InlinePerformanceDirectiveInput[] }
      | null = null;
    const sceneBackgrounds: { offset: number; background: SceneBackground }[] = [];
    let publishedBackgrounds = 0;
    let replyStageSnapshot: { stageId: string; snapshot: WindowSceneState } | undefined;
    const emitDelta = (text: string): void => {
      checkRunning();
      running.partialText += text;
      store.appendMessageDelta({
        windowId,
        executionId: execution.executionId,
        text,
        fullText: running.partialText,
        ...(sceneBackgrounds.length === 0 ? {} : {
          sceneBackgrounds,
          newSceneBackgrounds: sceneBackgrounds.slice(publishedBackgrounds),
        }),
        ...(inlinePerformance === null ? {} : { inlinePerformance }),
        ...(replyStageSnapshot === undefined ? {} : { replyStage: replyStageSnapshot }),
        now: this.ctx.now().toISOString(),
      });
      publishedBackgrounds = sceneBackgrounds.length;
    };
    let modelLease: ReturnType<typeof acquireTurnModel> | undefined;
    try {
      // 仅直接对话冻结本轮角色预设版本并准备场景账本；执行过程不受并发配置修改干扰。
      const directDialogue = purpose === "user_chat" && autonomy === null;
      const resumedState = input.resume
        ? storage.checkpoint.loadLatestCheckpoint(execution.executionId)?.state : undefined;
      const resumedStage = resumedState?.replyStage;
      if (directDialogue && replyChannel === "scene" && this.ctx.stageVerifier && resumedStage === undefined) {
        await this.ctx.stageVerifier.awaitWindowVerification(
          roleId,
          windowId,
          running.controller.signal,
        );
        checkRunning();
      }
      const resolvedPreset: ResolvedDialoguePreset | null = directDialogue
        ? resolveEffectiveRolePreset(
            new RoleDialoguePresetStore(storage.business.db, roleId).getVersionConfig(
              execution.dialoguePresetVersion ?? null,
            ),
          )
        : null;
      const initialRoleMeta = store.getRoleContext();
      const sceneLedgerStore = directDialogue
        ? new SceneLedgerStore(storage.business.db, roleId)
        : null;
      const sceneStateRecord: WindowSceneStateRecord | null =
        sceneLedgerStore === null
          ? null
          : sceneLedgerStore.getWindowState(windowId, dialogueMode);
      // 自主活动/角色互聊在 nowadays-autonomy 窗口运行（sceneStateRecord === null），从主直接窗口读取真实阶段（DL-235 §3.3.3）。
      const autonomyStageId =
        !directDialogue && !isAdminSeat(initialRoleMeta.builtinKey) && initialRoleMeta.definitionPayload.stageCardSet
          ? (() => {
              const mainWin = storage.business.db
                .prepare(
                  `SELECT window_id, dialogue_mode FROM windows
                    WHERE role_id = ? AND kind = 'main' AND source = 'nowadays'
                    LIMIT 1`,
                )
                .get(roleId) as { window_id: string; dialogue_mode: "chat" | "story" } | undefined;
              if (!mainWin) return null;
              return (
                new SceneLedgerStore(storage.business.db, roleId).getWindowState(
                  mainWin.window_id,
                  mainWin.dialogue_mode,
                ).state.progression?.currentStageId ?? null
              );
            })()
          : null;
      const frozenSceneState = resumedStage ? resumedStage.sceneState : sceneStateRecord?.state ?? null;
      const cardRuntime = this.ctx.prompt.runtime.cards.create(initialRoleMeta,
        resumedStage?.stageId ?? frozenSceneState?.progression?.currentStageId ?? autonomyStageId,
        { roleId, definitionRevision: initialRoleMeta.definitionRevision });
      const replyStageId = cardRuntime.activeStageId;
      const cardRevision = replyStageId === null ? null : initialRoleMeta.definitionRevision;
      if (resumedStage && (resumedStage.cardRevision !== cardRevision || resumedStage.stageId !== replyStageId)) {
        throw new AppError(409, "STAGE_CARD_REVISION_CHANGED", "已中断回复所用的阶段卡版本已更换");
      }
      const hasMultiStageCard = cardRuntime.kind === "staged";
      const stageHistory = directDialogue && hasMultiStageCard
        ? new StageVerificationStore(storage.business.db, roleId) : null;
      const stageVerificationStore = cardRuntime.transition.canReview(
        replyChannel, frozenSceneState?.progression?.stageLocked === true) ? stageHistory : null;
      const frozenReplyStage: AgentReplyStageContext | undefined = resumedStage ??
        (replyStageId !== null && cardRevision !== null ? {
          stageId: replyStageId,
          cardRevision,
          stageEntryId: sceneStateRecord?.stageEntryId ?? null,
          sceneState: frozenSceneState,
        } : undefined);
      const transitionAnchor = frozenSceneState?.progression?.lastTransitionMessageId;
      const stageJustChanged = cardRuntime.kind === "staged" && replyStageId !== null &&
        frozenSceneState?.progression?.currentStageId === replyStageId &&
        !!transitionAnchor && transitionAnchor === sceneStateRecord?.lastMessageId &&
        sceneLedgerStore?.awaitingStageReply(windowId, transitionAnchor, replyStageId) === true;
      if (replyStageId !== null) {
        replyStageSnapshot = {
          stageId: replyStageId,
          snapshot: frozenSceneState ?? createEmptyWindowSceneState(dialogueMode),
        };
      }
      /** 本轮流式入口剥离并收集的场景补丁与标签抓取区块；正式提交前只留在内存。 */
      const collectedScenePatches: SceneLedgerPatch[] = [];
      const collectedCapturedBlocks: CapturedTagBlock[] = [];
      let latestStageProposal: StageProposalCandidate | null = null;
      let invalidScenePatch = false;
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
      // 续行仍属原任务链，沿用已取得的模型；开关仅限制新任务。
      const initialBinding =
        cachedCatalog?.roleId === roleId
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
      const cycle = selectCycleHistory(
        storage.business.db,
        roleId,
        windowId,
        pendingIds,
        this.ctx.now().toISOString(),
        this.ctx.windowCycle,
      );
      const recent = cycle.messages;
      // 无用户消息的续写从最近已提交消息提取检索／世界书上下文，不伪造用户 ID。
      const storyQuery = storyContinue ? storyContextQuery(recent) : "";
      const completedReplies = recent.filter(message => message.sender === "assistant" && message.status === "completed");
      const sameChannel = (message: typeof completedReplies[number]) => (message.channel ?? "scene") === replyChannel;
      const recentReplies = completedReplies.filter(sameChannel).slice(-4).map(message => message.content);
      // 场景和短信共享经历。只在判断话题惯性时跨渠道比较，绝不把现场台词或动作抄到手机提示。
      const repeatedTopic = directDialogue && !isAdminSeat(initialRoleMeta.builtinKey) &&
        resolvedPreset?.guardrailsEnabled && resolvedPreset.guardrailRules.antiRepetition &&
        keepsReturningToTopic(completedReplies.slice(-2).map(m => m.content), pendingMessages.map(m => m.content));
      const recentBoundary = hasRecentBoundary(recent);
      const previousUserAt = recent.filter(message => message.sender === "user").at(-1)?.createdAt;
      let contextPressureTriggered = false;
      // 补答遇到已派发的工具时只读取回执；即便模型再次要求执行，也没有工具可派发。
      const replyToolSource = store.savedReplyToolSource(execution.executionId);
      const replyToolTask = replyToolSource ? store.getPrimaryExecutionTask(replyToolSource)?.taskId ?? null : null;
      const replyToolKeys = replyToolSource ? store.recoveryToolKeys(replyToolSource) : [];
      const continuationTask =
        input.taskId === null ||
        input.taskId === undefined ||
        (autonomy !== null && !autonomy.resumed)
          ? null
          : storage.business.getTask(roleId, input.taskId);
      const exchangeTurn = exchangeWake(autonomy?.wakeId);
      const exchangeContext = exchangeTurn ? this.ctx.exchanges.recallContext(roleId, exchangeTurn.sessionId) : null;
      const recall = await this.ctx.prompt.autoRecall(
        roleId,
        execution.executionId,
        pendingMessages,
        recent,
        // 互聊意图含带 UTC 时间戳的逐轮 JSON，只用对方、话题与发言文本做记忆检索。
        // 这样内部时间戳不会被识别成角色提到的日期，误筛跨本地午夜的经历。
        exchangeContext?.query ?? [autonomy?.intent, continuationTask?.goal, storyQuery]
          .filter((part): part is string => typeof part === "string" && part.length > 0)
          .join(" "),
        replyChannel === "scene" && frozenSceneState?.timeAndScene.clockMode === "story" &&
          resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") === true,
      );
      const initialOutfitBrief = this.ctx.prompt.buildOutfitBrief(
        storage,
        roleId,
        {
          ...store.getRoleContext().state,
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
      if (replyToolSource) {
        catalog = { tools: [], skillBriefs: [], warnings: [], close: async () => {} };
      } else if (
        cachedCatalog !== undefined &&
        cachedCatalog.roleId === roleId
      ) {
        catalog = cachedCatalog.catalog;
        // 工程权来自该链实际登记的 job；复用对话目录时重新读取工程池与该链证据。
        if (input.taskId) await catalog.refreshEngineering?.(input.taskId);
      } else {
        catalog = await loadAgentTools({
          roleId,
          taskId: input.taskId ?? null,
          readWebToolProjection: readWebHistoryProjection,
          appStore: this.ctx.appStore,
          roleAccess: this.ctx.roleAccess,
          memory: this.ctx.memory,
          autonomy: this.ctx.autonomy,
          exchanges: this.ctx.exchanges,
          exchangeTurn,
          allowAutonomyShare: autonomy !== null,
          continuationResourceIds,
          ...(legacyResourceIds && { legacyResourceIds }),
          appRoot: this.ctx.appRoot,
          workspaceDir: storage.paths.workspaceDir,
          attachments: this.ctx.attachments,
          ...(this.ctx.adminServices === null
            ? {}
            : { admin: this.ctx.adminServices }),
        });
        if (input.taskId !== null && input.taskId !== undefined) {
          this.state.taskCatalogs.set(input.taskId, {
            roleId,
            catalog,
            modelBinding: initialBinding,
          });
        }
      }
      // 本轮所有阶段的工具合同（系统提示与图派发）统一读取同一投影；
      // 非自主执行时过滤缓存目录里的 autonomy_share，但不改写缓存本身。
      const worldbookSnapshot = readWorldbookRuntime(storage.business.db, roleId);
      const locationTracking = replyChannel === "scene" && resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") === true;
      const interruptedBackground = locationTracking
        ? store.getInterruptedSceneBackground(windowId, dialogueMode, sceneStateRecord?.updatedAt ?? null)
        : undefined;
      const locationPatch = (background: SceneBackground): SceneLedgerPatch => ({
        timeAndScene: {
          location: background.location,
          subLocation: background.subLocation,
          backgroundCategory: background.fallbackCategory ?? "neutral",
        },
      });
      const interruptedPlace = interruptedBackground && locationPatch(interruptedBackground);
      // 中断时已呈现的地点也是续聊与世界书共用的起点。只投影本轮，不改上条完整消息的回放快照。
      const arrivedState = frozenSceneState && interruptedPlace
        ? mergeSceneLedgerPatch(frozenSceneState, interruptedPlace).state
        : frozenSceneState;
      const sceneGroups = resolvedPreset?.enabledBuiltinGroups;
      // 换日也影响没有启用场景账本的普通角色。只有开启对应分组才读写账本。
      const laterScene = directDialogue && replyChannel === "scene" && startsLaterScene(pendingMessages);
      const resetScene = laterScene && sceneGroups &&
        (sceneGroups.has("present_and_spatial") || sceneGroups.has("time_and_scene"));
      const promptSceneState = resetScene && arrivedState && sceneGroups
        ? prepareSceneForNextTurn(arrivedState, { allowedBuiltinGroups: sceneGroups }, true) : arrivedState;
      if (locationTracking) {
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
      const baseCatalog = catalog === null ? null : perRunCatalog(catalog);
      const hasKnownWorldbook = !matchableWorldbookEntries(worldbookSnapshot).next().done;
      const dialogueRecallEnabled = directDialogue && !replyToolSource;
      const adjacent = adjacentInput(recent, pendingMessages);
      const previousProposal = directDialogue && adjacent && lastReplyProposed(recent);
      const checkFacts = dialogueRecallEnabled && !isAdminSeat(initialRoleMeta.builtinKey) && !continuationTask &&
        resolvedPreset?.guardrailsEnabled && resolvedPreset.guardrailRules.antiOmniscience;
      const dateChanged = previousUserAt && Number.isFinite(Date.parse(previousUserAt)) &&
        !(locationTracking && frozenSceneState?.timeAndScene.clockMode === "story") &&
        localDateFromIso(previousUserAt, this.ctx.timeZone) !== roundLocalDate;
      const checkProgress = laterScene || pendingMessages.some(m => asksAboutOutcome(m.content)) ||
        !!(checkFacts && dateChanged);
      const pendingLines = pendingMessages.map(m => m.content);
      const agreement = checkFacts && adjacent ? agreementHint(recent, pendingLines) : "";
      const priorExchange = checkFacts && !agreement && pendingMessages.length &&
        (adjacent || (!recent.length && pendingMessages[0]?.sequence === cycle.state.coveredUntilSequence + 1))
        ? earlierExchange(storage.business.db, roleId, windowId, execution.executionId,
            cycle.state.coveredUntilSequence, pendingLines.join(" "), recent)
        : undefined;
      // 每次执行只重建一次。专门的约定核对已定位到原对话时，不并排投递另一份状态。
      const factState = checkFacts && !agreement && !priorExchange && pendingLines.length &&
        (checkProgress || stageJustChanged || previousProposal || recent.at(-1)?.channel !== replyChannel ||
          pendingLines.some(line => /[？?]/u.test(line) || mentionsAgreement(line) || possibleRevision(line)))
        ? dialogueFactState(dialogueFactHistory(storage.business.db, roleId, windowId, execution.executionId, pendingMessages),
            pendingMessages, { progress: checkProgress, stageEntry: !!stageJustChanged, previousProposal,
              gap: !!laterScene || !!dateChanged || !!stageJustChanged })
        : undefined;
      const facts = factState && hasFactUpdate(factState) ? factState : undefined;
      const continuity = checkFacts && pendingLines.length
        ? dialogueContinuity(recent, pendingMessages, {
            checkingProgress: checkProgress, previousProposal, hasAgreement: !!(agreement || priorExchange),
          }) : undefined;
      const stageSources = stageJustChanged && stageHistory && transitionAnchor && cardRevision !== null
        ? stageEntryLines(recent, stageHistory.appliedSceneSources(windowId, transitionAnchor, cardRevision)) : [];
      const playerEvidence = checkFacts && adjacent && checkProgress && !agreement && !priorExchange && !continuity && !facts
        ? recentPlayerEvidence(recent, pendingLines.join(" ")) : "";
      const worldbookLookup = dialogueRecallEnabled && hasKnownWorldbook
        ? worldbookLookupTool({ roleId, executionId: execution.executionId, revision: worldbookSnapshot.revision })
        : null;
      const toolsCatalog = baseCatalog && dialogueRecallEnabled ? {
        ...baseCatalog,
        get tools() {
          const tools = bindDialogueRecallTools(baseCatalog.tools, { roleId, executionId: execution.executionId, revision: worldbookSnapshot.revision });
          return worldbookLookup ? [...tools, worldbookLookup] : tools;
        },
      } : baseCatalog;
      const dialogueRecall = dialogueRecallEnabled ? {
        executionId: execution.executionId,
        project: (call: ModelToolCall, result: Record<string, unknown>) => projectDialogueRecall({
          access: this.ctx.roleAccess, executionId: execution.executionId, roleId, windowId, call, result,
        }),
      } : undefined;
      if (taskId && !running.superseded && continuationTask?.status === "active") engineering.claim(taskId, execution.executionId);
      const receipts = taskId ? engineering.receipts(taskId, execution.executionId) : [];
      let activeRecall = recall;
      const automaticWorldbook = matchWorldbooks(worldbookSnapshot, [
        ...pendingMessages.map(message => ({ id: message.messageId, text: message.content })),
        { text: continuationTask?.goal ?? "" },
        { text: autonomy?.intent ?? "" },
        { text: storyQuery },
        // DL-210：仅从已启用系统分组的场景账本提取世界书线索；未启用分组不触发世界书。
        ...(replyChannel === "phone" || promptSceneState === null ||
        resolvedPreset === null ||
        !resolvedPreset.hasAnyEnabledBuiltinGroup
          ? []
          : extractWorldbookCluesFromScene(
              promptSceneState,
              resolvedPreset.enabledBuiltinGroups,
            ).map((text) => ({
              text,
            }))),
      ]);
      const booksForTurn = turnWorldbook(storage.business.db, roleId, execution.executionId, worldbookSnapshot, input.resume);
      const worldbookEnabled = hasKnownWorldbook && booksForTurn.enabled;
      const reflectionContext =
        autonomy !== null &&
        exchangeContext === null &&
        (autonomy.wakeId === null || !isFirstActivationWake(autonomy.wakeId))
          ? this.ctx.prompt.buildReflectionBrief(
              storage,
              roleId,
              store.getRoleContext().displayName,
            )
          : null;
      let previousStep = "";
      let holdOutput = false;
      let heldOutput = false;
      let lastRoundText = "";
      const systemPrompt = async (
        messages: readonly ModelMessage[],
        round: number,
        statePatch: Readonly<Record<string, unknown>>,
      ): Promise<AgentRoundPrompt> => {
        holdOutput = lifecycle.holdsOutput(taskId);
        lastRoundText = "";
        const latest = round > 0 ? [...messages].reverse().find((message) => message.role === "assistant" && message.toolCalls?.length) : undefined;
        const calls = latest?.role === "assistant" ? latest.toolCalls ?? [] : [];
        const step = recallStepTopic(calls);
        // 从已命中的事件下钻到原文或非主题检索类工具均保留既有 activeRecall，不误清空或重算（B-02）。
        const readingEvidence = calls.length > 0 && calls.every(isMemoryDetailCall);
        if (latest && !readingEvidence && step.length > 0 && step !== previousStep) {
          activeRecall = await this.ctx.prompt.autoRecall(roleId, execution.executionId, [], [], step);
          previousStep = step;
        }
        const currentRoleContext = store.getRoleContext();
        const roleContext = { ...initialRoleMeta, state: currentRoleContext.state, stateVersion: currentRoleContext.stateVersion };
        // 工具节点只合入已接受的状态补丁。先用于本轮演出，穿着仍与正式回复一同提交。
        const inlineTarget = inlinePerformance?.directives.reduce<string | undefined>((id, directive) => directive.outfit ?? id, undefined);
        const outfitPending = purpose === "user_chat" && (typeof statePatch.outfitId === "string" || inlineTarget !== undefined);
        const outfitBrief = outfitPending
          ? this.ctx.prompt.buildOutfitBrief(storage, roleId, {
              ...roleContext.state, ...statePatch, ...(inlineTarget ? { outfitId: inlineTarget } : {}),
            })
          : initialOutfitBrief;
        const inlineSprites = outfitBrief?.current?.sprites ?? [];
        const inlineSettings = replyChannel === "scene" && purpose === "user_chat" &&
          (inlinePerformance !== null || inlineSprites.length > 0 || inlineVoiceEmotion)
          ? { sprites: inlineSprites, voiceEmotion: inlineVoiceEmotion, ttsEngine: inlineVoice.ttsEngine }
          : null;
        const prompt: AgentRoundPrompt = this.ctx.prompt.buildSystemPrompt({
          roleContext,
          recallBriefs: activeRecall.briefs,
          recallWarning: activeRecall.warning,
          skillBriefs: toolsCatalog?.skillBriefs ?? [],
          warnings: toolsCatalog?.warnings ?? [],
          tools: toolsCatalog?.tools ?? [],
          pendingMessages,
          recentReplies,
          decisionReplies: pendingMessages.length && !adjacent ? [] : recentDecisions(recent, replyChannel),
          repeatedTopic: !!repeatedTopic,
          previousProposal,
          allowContinuityRecord: !!checkFacts && adjacent,
          ...(continuity ? { continuity } : {}),
          ...(facts ? { facts } : {}),
          ...(stageSources.length ? { stageSources } : {}),
          ...((agreement || playerEvidence) ? { agreement: agreement || playerEvidence } : {}),
          ...(priorExchange && round === 0 ? { priorExchange } : {}),
          recentBoundary,
          laterScene: !!laterScene,
          ...(previousUserAt ? { previousUserAt } : {}),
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
                },
          ...(reflectionContext === null ? {} : { reflectionContext }),
          outfitBrief: replyChannel === "phone" ? null : outfitBrief,
          segmentHalt: haltKind,
          windowContextState: cycle.state,
          dialogueMode,
          storyContinue,
          dialoguePreset: resolvedPreset,
          replyChannel,
          inlinePerformance: inlineSettings,
          nowIso: roundNowIso,
          cardRuntime,
          stageJustChanged,
          ...(exchangeContext?.spoken.length ? { exchangeSpoken: exchangeContext.spoken } : {}),
          // 同一执行内工具续轮沿用本轮起始快照，保证可见状态一致；仅在预设启用场景特性时注入。
          sceneLedger:
            promptSceneState !== null &&
            resolvedPreset !== null
              ? { enabled: resolvedPreset.hasAnySceneFeatureForGuardrails, state: promptSceneState }
              : null,
        });
        if (inlineSettings !== null) {
          const outfitId = outfitBrief?.current?.outfitId ?? null;
          const performance = inlinePerformance ??= { outfitId, directives: [] };
          if (inlineTarget === undefined) performance.outfitId = outfitId;
          prompt.inlinePerformanceTags = {
            ...performanceCatalog(inlineSprites, outfitBrief?.items ?? []),
            initialOutfitId: outfitId,
            onDirectives: (directives, baseOffset) => {
              for (const directive of directives) {
                performance.directives.push({ ...directive, offset: baseOffset + directive.offset });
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
                sceneBackgrounds.push({ offset, background: resolveSceneBackground(worldbookSnapshot.books, directive.place) });
              }
            },
          };
          const background = sceneBackgrounds.at(-1)?.background;
          appendTurnBlock(prompt, "scene.arrival", "地点标记及中断恢复", [
            "每次实际抵达时，在该句前写 [[nd:place=标准地点名;area=细部;category=cafe]]。初始地点已知也可标记。仅提及或在路上不标记。area 可省；category 取 indoor/street/outdoor/cafe/neutral。",
            ...(interruptedBackground && background ? [`上次中断时已到${background.location}${background.subLocation ? `·${background.subLocation}` : ""}。`] : []),
          ].join("\n"));
        }
        if (outfitPending && outfitBrief?.current) {
          appendTurnBlock(prompt, "performance.confirmed", "穿搭确认", "本轮穿搭已确认。对话演出以本轮穿搭和可用差分为准，已保存的角色状态随回复提交后更新。");
        }
        if (receipts.length) appendTurnBlock(prompt, "task.receipts", "后台工程回执", "原任务的后台工程回执如下。依据实际结果完成原交办，发布对应草稿时同时传入 extId 和 jobId。interrupted_unknown 表示结果待核查，不得自动重跑工程。\n" + JSON.stringify(receipts));
        if (replyToolSource) appendTurnBlock(prompt, "task.retry", "原消息重新回答", "接着原消息重新回答。已派发操作以保存的回执为据；仍在处理、失败和结果未知都按实际状态说。未提交的角色状态以当前状态为准。");
        const worldbook = worldbookEnabled ? automaticWorldbook : [];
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
      const attachmentImages = this.ctx.attachments === null
        ? undefined
        : await this.ctx.attachments.turnImagesForMessages(
            storage,
            roleId,
            pendingMessages.map((message) => message.messageId),
          );
      const messages = this.ctx.prompt.buildMessages(recent, pendingMessages);
      if (storyContinue) {
        // 无用户消息时补足协议所需的输入轮；只在本次模型请求使用，不落库为消息。
        messages.push({ role: "user", content: STORY_CONTINUE_INPUT, source: { currentAppRequest: true } });
      }
      const runner = this.ctx.createTurnEngine(
        {
          ...turnHost(store, storage.business, storage.paths),
          resolveModel,
          replyOnly: replyToolSource !== null,
          get tools() { return toolsCatalog!.tools; },
          systemPrompt,
          prepareModelMessages: async (messages, options) => {
            const refreshed = dialogueRecallEnabled && baseCatalog ? await refreshDialogueRecallMessages(messages, baseCatalog.tools, {
              roleId, windowId, executionId: execution.executionId, taskId, signal: running.controller.signal,
            }) : messages;
            const withTurn = attachTurnImages(
              prepareModelWebReadings(storage.business.db, roleId, refreshed),
              options?.visionSupported === false ? undefined : attachmentImages,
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
            new MemoryStore(storage.business.db).recordDeliveries(roleId, accepted.executionId, accepted.memoryReads, this.ctx.now().toISOString());
            recordAcceptedWebReadings(storage.business.db, {
              ...accepted,
              now: this.ctx.now().toISOString(),
              ...(this.ctx.timeZone ? { timeZone: this.ctx.timeZone } : {}),
            });
          },
          onWorldbookConsumed: booksForTurn.accept,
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
          selectEvidence: (context) => findAgentEvidence(
            storage.business.db,
            { roleId, windowId, taskId: replyToolTask ?? context.taskId, scope: "window" },
            context.query,
            context.messages,
            context.initialRound && (continuationTask !== null || replyToolTask !== null),
            readWebHistoryProjection,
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
            if (holdOutput) heldOutput = true;
            lastRoundText += text;
            if (replyChannel === "phone" || holdOutput) checkRunning();
            else emitDelta(text);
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
          // DL-210 / B3 / DL-235：场景标签与抓标签先于演出标签剥离；多阶段卡即使关闭视觉分组也放行 stageProposal 提名。
          ...((replyChannel !== "phone" && (resolvedPreset === null || (!resolvedPreset.hasAnyWritableSceneOutput && !hasMultiStageCard)))
            ? {}
            : {
                inlineSceneTags: {
                  onPatches: (patches: readonly SceneLedgerPatch[]) => {
                    if (replyChannel === "phone" || resolvedPreset === null) return;
                    for (const patch of patches) {
                      if (patch.stageProposal !== undefined) {
                        latestStageProposal = patch.stageProposal;
                      }
                      if (!resolvedPreset.hasAnyWritableSceneOutput) {
                        continue;
                      }
                      const base = patch.roleAttire?.baseOutfitId;
                      if (base && !initialOutfitBrief?.items.some(item => item.outfitId === base)) {
                        const { baseOutfitId: _invalidOutfit, ...roleAttire } = patch.roleAttire!;
                        collectedScenePatches.push({ ...patch, roleAttire });
                      } else collectedScenePatches.push(patch);
                    }
                  },
                  onInvalidPatch: () => { if (replyChannel === "scene") invalidScenePatch = true; },
                },
              }),
          ...(resolvedPreset === null || resolvedPreset.captureSpecs.length === 0
            ? {}
            : {
                inlineCaptureTags: {
                  specs: resolvedPreset.captureSpecs,
                  onCaptures: (captures: readonly CapturedTagBlock[]) => {
                    if (replyChannel === "scene") collectedCapturedBlocks.push(...captures);
                  },
                },
              }),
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
        turnCheckpoints(storage.checkpoint),
      );
      const result = await runner.run({
        executionId: execution.executionId,
        roleId,
        windowId,
        messages,
        taskId,
        resume: input.resume === true,
        ...(frozenReplyStage ? { replyStage: frozenReplyStage } : {}),
      });
      checkRunning();
      if (autonomy?.wakeId && this.ctx.exchanges.finishUnanswered(roleId, autonomy.wakeId, "ROLE_EXCHANGE_NO_REPLY")) {
        throw new AppError(409, "ROLE_EXCHANGE_NO_REPLY", "本次自主活动结束时未发送会话回复");
      }
      const stopKind = result.segment.stopKind;
      const resolution = lifecycle.resolve(result, execution.triggerType === "tool_result");
      const taskDecision = resolution?.decision ?? null;
      // 切段／暂停／熔断时模型可能没有给出正文：按已保存的真实进度补一段说明，
      // 不把「本段已推进」误判成空回复失败（DL-154 / DL-158）。
      // checkpoint 保留整条执行的工具和正文；已经独立交付的中断回复有自己的消息边界。
      const resumedAfterDelivery = input.resume && store.hasInterruptedOutput(execution.executionId);
      const rawReplyText = resolution?.notice ?? (heldOutput ? lastRoundText : resumedAfterDelivery ? running.partialText : result.text);
      const replyText = replyChannel === "phone" && !resolution?.reviewedText
        ? phoneSpeech(rawReplyText, { preserveChannelLabels: directDialogue }) : rawReplyText;
      if (resolution?.notice) {
        // 替换正文时舍弃未交付文本的表演、地点和标签，避免把草稿旁路写进场景账本。
        if (inlinePerformance) inlinePerformance.directives.length = 0;
        sceneBackgrounds.length = inheritedBackgroundCount;
        collectedScenePatches.length = 0;
        collectedCapturedBlocks.length = 0;
        latestStageProposal = null;
      }
      // 此轮已成功结束，所有字在中断前均已交付。只保存完成回执，保留原中断消息及其证据。
      const completionOnly = resumedAfterDelivery && result.lastRoundEchoOnly && replyText.length === 0;
      const content =
        replyText.trim().length > 0
          ? replyText
          : stopKind === null || completionOnly
            ? ""
            : segmentNotice(stopKind);
      const hasExecutionDelivery =
        storage.business.db
          .prepare(
            `SELECT 1 FROM message_attachments
              WHERE role_id = ? AND execution_id = ? AND sender = 'assistant'
                AND status IN ('staged', 'committed')
              LIMIT 1`,
          )
          .get(roleId, execution.executionId) !== undefined;
      if (content.length === 0 && !completionOnly && !hasExecutionDelivery) {
        throw new ModelRequestFailedError("模型没有产生可保存的回复文字", {
          reason: "EMPTY_RESPONSE",
        });
      }
      if (content && (replyChannel === "phone" || (holdOutput && !running.partialText))) emitDelta(content);
      const automaticScene = replyChannel === "scene" && !completionOnly && autonomy === null && content.trim()
        ? this.ctx.autoScenes?.captureAutomaticConfig(roleId, storage.business.db) ?? null : null;
      const waiting = taskDecision?.action.kind === "pause" && taskDecision.action.waitReason === engineeringWait;
      // DL-206：直接对话启用内联演出后，即使模型漏标或只有无效标记也走默认立绘链，
      // 不再提交后调用独立标注模型；未启用内联的特殊通道保留既有标注（含自主额度语义）。
      const inlineApplied = inlinePerformance !== null;
      const inlineBinding =
        inlinePerformance !== null && inlinePerformance.directives.length > 0
          ? inlinePerformance
          : null;
      const appearance = new AppearanceStore(storage.business.db, roleId);
      const inlineOutfitId = inlineBinding?.directives.reduce<string | undefined>((latest, directive) =>
        directive.outfit && appearance.getOutfit(directive.outfit) !== null ? directive.outfit : latest, undefined);
      const replyStatePatch = { ...result.statePatch };
      if (replyChannel === "phone") {
        delete replyStatePatch.outfitId;
        delete replyStatePatch.outfitReviewedOn;
      }
      const commitReply = () => store.commitConversation({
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
        ...(inlineBinding === null ? {} : { inlinePerformance: inlineBinding }),
        ...(sceneBackgrounds.length === 0 ? {} : { sceneBackgrounds }),
        ...(initialOutfitBrief?.current ? { sceneOutfitId: initialOutfitBrief.current.outfitId } : {}),
        onBeforeComplete: ({ replyMessage, now }) => {
          if (completionOnly) {
            return;
          }
          // 手机和后台回复保留实际用卡；它们不推进现场账本的锚点。
          if (replyChannel === "phone" || sceneLedgerStore === null || resolvedPreset === null) {
            if (replyStageSnapshot !== undefined) {
              (sceneLedgerStore ?? new SceneLedgerStore(storage.business.db, roleId)).saveMessageSnapshot({
                messageId: replyMessage.messageId,
                windowId,
                sequence: replyMessage.sequence,
                snapshot: replyStageSnapshot.snapshot,
                replyStageId: replyStageSnapshot.stageId,
                replyStageOnly: true,
                now,
              });
            }
            return;
          }
          const hasStoredLedger = (sceneStateRecord?.version ?? 0) > 0;
          if (
            !resolvedPreset.hasAnyWritableSceneOutput &&
            replyStageId === null &&
            resolvedPreset.captureSpecs.length === 0 &&
            collectedScenePatches.length === 0 &&
            collectedCapturedBlocks.length === 0 &&
            !hasStoredLedger && inlineOutfitId === undefined && initialOutfitBrief?.current == null
          ) {
            return;
          }
          const enabledSectionKeys = new Set<string>();
          for (const key of resolvedPreset.enabledBuiltinGroups) {
            enabledSectionKeys.add(`builtin:${key}`);
          }
          if (replyStageId !== null) {
            enabledSectionKeys.add("builtin:progression");
          }
          for (const item of resolvedPreset.customSceneItems) {
            enabledSectionKeys.add(`custom:${item.customSchema.key}`);
          }
          for (const item of resolvedPreset.tagCaptureItems) {
            enabledSectionKeys.add(`capture:${item.id}`);
          }
          const lastSegment = sceneBackgrounds.length > inheritedBackgroundCount
            ? store.listMessageSegments(replyMessage.messageId).at(-1) : undefined;
          const lastArrival = lastSegment === undefined ? undefined : sceneBackgrounds
            .slice(inheritedBackgroundCount).reverse().find(point => point.offset <= lastSegment.startOffset)?.background;
          // 本轮没有新地点时才补写中断处。否则中断地点会被误当成本轮新站位、陈设的归属地。
          const hasPlace = lastArrival !== undefined || collectedScenePatches.some(patch => patch.timeAndScene?.location !== undefined);
          const patches = [
            ...(interruptedPlace && !hasPlace ? [interruptedPlace] : []),
            ...collectedScenePatches,
            ...(lastArrival === undefined ? [] : [locationPatch(lastArrival)]),
          ];
          const updated = sceneLedgerStore.commitTurnSceneState({
            outfitId: inlineOutfitId ?? (typeof result.statePatch.outfitId === "string" ? result.statePatch.outfitId : initialOutfitBrief?.current?.outfitId),
            previousOutfitId: initialOutfitBrief?.current?.outfitId,
            outfitChanged: inlineOutfitId !== undefined || typeof result.statePatch.outfitId === "string",
            windowId,
            dialogueMode,
            messageId: replyMessage.messageId,
            sequence: replyMessage.sequence,
            replyStageId,
            ...(resetScene && sceneStateRecord ? { laterSceneFromVersion: sceneStateRecord.version } : {}),
            ...(checkFacts && resolvedPreset.enabledBuiltinGroups.has("goals") ? {
              goalEvidence: {
                checkProgress,
                lines: [
                  ...pendingMessages.map(m => ({ source: "user" as const, sequence: m.sequence, text: m.content })),
                  { source: "self" as const, sequence: replyMessage.sequence, text: content },
                ],
              },
            } : {}),
            patches,
            capturedBlocks: collectedCapturedBlocks,
            allowedBuiltinGroups: resolvedPreset.enabledBuiltinGroups,
            allowedCustomSchemas: resolvedPreset.allowedCustomSchemas,
            allowedCaptureIds: new Set(
              resolvedPreset.tagCaptureItems.map((item) => item.id),
            ),
            enabledSectionKeys,
            invalidScenePatch,
            now,
          });
          if (stageVerificationStore !== null && cardRevision !== null && replyStageId !== null &&
            frozenReplyStage?.stageEntryId === updated.stageEntryId &&
            cardRuntime.transition.canReview(replyChannel, updated.state.progression?.stageLocked === true)
          ) {
            const proposal = latestStageProposal;
            stageVerificationStore.enqueue({
              windowId,
              dialogueMode,
              anchorMessageId: replyMessage.messageId,
              executionId: execution.executionId,
              fromStageId: replyStageId,
              cardRevision,
              stageEntryId: updated.stageEntryId,
              proposal: proposal !== null && cardRuntime.transition.accepts(proposal.to) ? proposal : null,
              now,
            });
          }
          return {
            sceneStateUpdated: {
              windowId,
              version: updated.version,
              updatedKeys: updated.sectionMeta.updatedKeys,
            },
          };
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
      const postCommitCycle = selectCycleHistory(
        storage.business.db,
        roleId,
        windowId,
        new Set(),
        this.ctx.now().toISOString(),
        this.ctx.windowCycle,
        contextPressureTriggered,
      );
      if (postCommitCycle.compaction !== null) {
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
      if (autonomy !== null && !waiting) {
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
            this.ctx.autonomy?.completeWake(roleId, autonomy.wakeId);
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
      let status: ExecutionRecord["status"] | null = null;
      try {
        status = store.getExecution(execution.executionId).status;
      } catch {
        status = null;
      }
      if (status === "running" && !running.superseded) {
        const code = errorCodeOf(error);
        if (autonomy?.wakeId && code !== "TOOL_BACKGROUNDED") this.ctx.exchanges.finishUnanswered(roleId, autonomy.wakeId, code);
        if (code === "TOOL_BACKGROUNDED") {
          // 慢工具转后台：释放决策位置，工具继续在后台执行；
          // 不结束任务、不拉黑窗口、不动活动与唤醒；
          // 用户消息保持领取状态，由原任务续行接手。
          try {
            store.interruptExecution({
              executionId: execution.executionId,
              partialText: running.partialText,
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
          // 停在可保存节点：执行与任务链都记为 paused，不判失败、不拉黑窗口。
          // 用户消息保持领取状态，恢复后由原任务续行接手。
          pausedByStop = true;
          try {
            store.interruptExecution({
              executionId: execution.executionId,
              partialText: running.partialText,
              ...(sceneBackgrounds.length === 0 ? {} : { sceneBackgrounds }),
              status: "paused",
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
          try {
            if (taskId !== null) {
              storage.business.pauseTask({ roleId, taskId, endReason: code });
            }
          } catch {
            // 任务已结束时不强改状态；停止确认照常进行。
          }
          try {
            // 对话已到可保存节点，但后台记忆仍在途时不能先确认停止；
            // 记忆收尾后的空闲通知会再走统一收敛（283 §5 R01）。
            if (!this.ctx.hasExternalWork(roleId)) {
              this.ctx.activity?.confirmStop(roleId, execution.executionId);
            }
          } catch {
            // 确认失败时保持 stopping，避免误放行配置写入。
          }
          if (
            autonomy === null &&
            hasExecutionVisibleAction(storage.business.db, roleId, execution.executionId)
          ) {
            this.ctx.onFeedChange?.("activity", roleId);
          }
          this.ctx.memoryRuntime?.notifyEvidence(roleId);
        } else if (code === "AUTONOMY_BUDGET_EXHAUSTED" && autonomy !== null && !exchangeWake(autonomy.wakeId) && !autonomy.wakeId?.startsWith("coplay/")) {
          pausedForBudget = true;
          try {
            store.interruptExecution({
              executionId: execution.executionId,
              partialText: running.partialText,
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
              ? modelFailureDiagnostics(error, running.partialText)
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
            const mayRetry = execution.triggerType === "user_message" && pendingMessages.length > 0 && !running.partialText &&
              transientFailure && !store.wasReplyRetry(execution.executionId);
            if (mayRetry && cooldown > 0 && cooldown <= 30_000) {
              await waitForRetry(cooldown, undefined, { signal: running.controller.signal }).catch(() => {});
              if (running.superseded || running.controller.signal.aborted) return;
            }
            const autoRetryPending = mayRetry && cooldown <= 30_000;
            store.interruptExecution({
              executionId: execution.executionId,
              partialText: running.partialText,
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
          // 原消息仍有已确认结果时，交给现有窗口调度自动补答。补答再失败会在事务内交付系统回执。
          const pendingReply = store.getFailedReply(windowId);
          if (code !== "AUTONOMY_BUDGET_EXHAUSTED" && !exchangeWake(autonomy?.wakeId) && !pendingReply?.autoRetryPending) this.state.blockedWindows.add(windowKey(roleId, windowId));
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
              this.ctx.scheduler.queueTaskContinuation(roleId, { taskId, windowId });
              continuationQueued = true;
            } else {
              pausedByDecision = true;
            }
          }
          if (autonomy !== null) {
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
          } else if (hasExecutionVisibleAction(storage.business.db, roleId, execution.executionId)) {
            this.ctx.onFeedChange?.("activity", roleId);
          }
          this.ctx.memoryRuntime?.notifyEvidence(roleId);
        }
      }
    } finally {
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
        if (!keepCatalog) {
          await catalog?.close();
          if (taskId !== null) {
            this.state.taskCatalogs.delete(taskId);
            // 目录直接在此关闭时也要补上资源释放（283 R03）。
            this.releaseTaskResources(roleId, taskId);
          }
        }
      } finally {
        modelLease?.release();
      }
      // 执行已收尾：正常完成或失败时若停止请求没在节点边界命中，这里兜底确认，
      // 避免角色永久卡在 stopping。重复确认由存储的 WHERE state='stopping' 幂等处理。
      // 仍有后台工具在途时不在这里确认：它们还属于本轮活动，由最后一个工具
      // 结算后的收敛路径确认（RA-R01）。
      const activity = this.ctx.activity;
      if (
        (this.state.backgroundToolsByRole.get(roleId) ?? 0) === 0 &&
        !this.ctx.hasExternalWork(roleId) &&
        activity?.isStopRequested(roleId) === true
      ) {
        try {
          activity.confirmStop(roleId, execution.executionId);
        } catch {
          // 确认失败时保留 stopping，不放行配置写入。
        }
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
                partialText: runningSnapshot.partialText,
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
): { enabled: boolean; ttsEngine: string | null } {
  try {
    const settings = new VoiceStore(storage.business.db, roleId).getSettings();
    return settings === null
      ? { enabled: false, ttsEngine: null }
      : resolve(settings);
  } catch {
    return { enabled: false, ttsEngine: null };
  }
}
