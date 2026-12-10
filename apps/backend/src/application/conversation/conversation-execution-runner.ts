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
  AgentRunResult,
  AgentSegmentStopKind,
  BackgroundToolSettlement,
} from "../../domain/conversation.js";
import type { ModelImageAttachment, ModelMessage, ModelToolCall } from "../../domain/model.js";
import type { VoiceSettingsRecord } from "../../domain/voice.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import {
  ConversationStore,
  type CommitConversationTaskDecision,
  type InlinePerformanceDirectiveInput,
} from "../../storage/conversation/conversation-store.js";
import { VoiceStore } from "../../storage/media/voice-store.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import {
  AutonomyStore,
  isFirstActivationWake,
} from "../../storage/conversation/autonomy-store.js";
import { hasExecutionVisibleAction } from "../../storage/conversation/feed-actions.js";
import {
  TASK_REPLY_USER_WAIT_REASONS,
  TaskReplyRequests,
  type TaskAwaitingReply,
} from "../../storage/conversation/task-reply-requests.js";
import type { ExecutionRecord, TaskRecord } from "../../storage/role/role-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { prepareModelWebReadings, readWebHistoryProjection, recordAcceptedWebReadings } from "../../storage/conversation/web-reading.js";
import { matchableWorldbookEntries, matchWorldbooks, worldbookEntryCost, worldbookEntryKey } from "../../domain/worldbook.js";
import { resolveSceneBackground, type SceneBackground } from "../../domain/scene-background.js";
import { isWorldbookRevisionCurrent, readWorldbookRuntime, readWorldbookUsage, recordWorldbookUsage } from "../../storage/role/worldbook-store.js";
import {
  resolveEffectiveRolePreset,
  type ResolvedDialoguePreset,
} from "../../domain/dialogue-preset.js";
import type { CapturedTagBlock } from "../../domain/inline-capture-tags.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { isMultiStageCardSet, readStageCardSetFromPayload, resolveActiveStage } from "../../domain/stage-card.js";
import { StageVerificationStore, type StageProposalCandidate } from "../../storage/conversation/stage-verification-store.js";
import {
  createEmptyWindowSceneState,
  extractWorldbookCluesFromScene,
  type SceneLedgerPatch,
  type WindowSceneState,
} from "../../domain/scene-ledger.js";
import {
  SceneLedgerStore,
  type WindowSceneStateRecord,
} from "../../storage/conversation/scene-ledger-store.js";
import {
  AgentGraphRunner,
  CIRCUIT_FAILURE_THRESHOLD,
  type AgentModelHandle,
  type AgentRoundPrompt,
} from "./agent-graph.js";
import { findAgentEvidence } from "./conversation-history.js";
import { bindDialogueRecallTools, projectDialogueRecall, refreshDialogueRecallMessages } from "./dialogue-recall-projection.js";
import {
  formatModelFailureReason,
  formatModelFailureSummary,
  modelFailureDiagnostics,
} from "./conversation-failure-diagnostics.js";
import type { ViewImageReference } from "./message-attachment-service.js";
import { loadAgentTools, worldbookLookupTool, type AgentToolCatalog } from "./agent-tools.js";
import type {
  ConversationContext,
  RunExecutionInput,
  RunningExecution,
} from "./conversation-internal-types.js";
import {
  errorCodeOf,
  isMemoryDetailCall,
  recallStepTopic,
  segmentNotice,
  STORY_CONTINUE_INPUT,
  toCommittedTaskDecision,
  truncate,
  windowKey,
} from "./conversation-prompt-builder.js";
import {
  DEFAULT_CYCLE_TOKEN_PRESSURE_RATIO,
  selectCycleHistory,
} from "./window-context-cycle.js";

/**
 * 单轮执行驱动：图运行、后台工具结算、分段追踪、任务完成与资源释放。
 */
export class ConversationExecutionRunner {
  constructor(private readonly ctx: ConversationContext) {}

  private get state() {
    return this.ctx.state;
  }

  async runExecution(input: RunExecutionInput): Promise<void> {
    const { storage, store, running, execution, pendingMessages } = input;
    const roleId = execution.roleId;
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
      const stageCardSet = isAdminSeat(initialRoleMeta.builtinKey)
        ? null
        : readStageCardSetFromPayload(initialRoleMeta.definitionPayload);
      const hasMultiStageCard = isMultiStageCardSet(stageCardSet);
      const cardRevision = stageCardSet !== null ? (storage.business.db.prepare(
        "SELECT definition_revision FROM roles WHERE role_id = ?",
      ).get(roleId) as { definition_revision: number }).definition_revision : null;
      if (resumedStage && (resumedStage.cardRevision !== cardRevision ||
          !stageCardSet?.stages.some((stage) => stage.stageId === resumedStage.stageId))) {
        throw new AppError(409, "STAGE_CARD_REVISION_CHANGED", "已中断回复所用的阶段卡版本已更换");
      }
      const stageVerificationStore = hasMultiStageCard && directDialogue && replyChannel === "scene"
        ? new StageVerificationStore(storage.business.db, roleId) : null;
      const sceneLedgerStore = directDialogue
        ? new SceneLedgerStore(storage.business.db, roleId)
        : null;
      const sceneStateRecord: WindowSceneStateRecord | null =
        sceneLedgerStore === null
          ? null
          : sceneLedgerStore.getWindowState(windowId, dialogueMode);
      // 自主活动/角色互聊在 nowadays-autonomy 窗口运行（sceneStateRecord === null），从主直接窗口读取真实阶段（DL-235 §3.3.3）。
      const autonomyStageId =
        !directDialogue && stageCardSet !== null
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
      const replyStage = stageCardSet === null ? null : resolveActiveStage(
        stageCardSet,
        { currentStageId: resumedStage?.stageId ?? frozenSceneState?.progression?.currentStageId ?? autonomyStageId },
      );
      const frozenReplyStage: AgentReplyStageContext | undefined = resumedStage ??
        (replyStage !== null && cardRevision !== null ? {
          stageId: replyStage.stageId,
          cardRevision,
          stageEntryId: sceneStateRecord?.stageEntryId ?? null,
          sceneState: frozenSceneState,
        } : undefined);
      if (replyStage !== null) {
        replyStageSnapshot = {
          stageId: replyStage.stageId,
          snapshot: frozenSceneState ?? createEmptyWindowSceneState(dialogueMode),
        };
      }
      /** 本轮流式入口剥离并收集的场景补丁与标签抓取区块；正式提交前只留在内存。 */
      const collectedScenePatches: SceneLedgerPatch[] = [];
      const collectedCapturedBlocks: CapturedTagBlock[] = [];
      let latestStageProposal: StageProposalCandidate | null = null;
      let invalidScenePatch = false;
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
      this.state.inflightResources.set(execution.executionId, {
        roleId,
        resourceId: initialBinding.resourceId,
      });
      const resolveModel = (): AgentModelHandle => {
        const binding = this.ctx.bindings.refresh(initialBinding, roleId);
        return {
          model: this.ctx.modelFactory(binding),
          resourceId: binding.resourceId,
          modelName: binding.modelName,
          protocol: binding.config.protocol,
          ...(binding.config.provider === undefined ? {} : { provider: binding.config.provider }),
          ...(binding.config.vision === undefined ? {} : { vision: binding.config.vision }),
          baseUrl: binding.config.baseUrl,
          ...(binding.config.vertexSafety === undefined ? {} : { vertexSafety: binding.config.vertexSafety }),
          ...(binding.config.maxInputChars === undefined ? {} : { maxInputChars: binding.config.maxInputChars }),
          ...(binding.config.maxOutputChars === undefined ? {} : { maxOutputChars: binding.config.maxOutputChars }),
          ...(binding.config.contextWindowTokens === undefined ? {} : { contextWindowTokens: binding.config.contextWindowTokens }),
          ...(binding.config.maxInputTokens === undefined ? {} : { maxInputTokens: binding.config.maxInputTokens }),
          ...(binding.config.maxOutputTokens === undefined ? {} : { maxOutputTokens: binding.config.maxOutputTokens }),
        };
      };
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
      const storyQuery = storyContinue
        ? recent
            .slice(-6)
            .map((message) => message.content)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 500)
        : "";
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
      const engineering = new EngineeringJobs(storage.business.db);
      if (taskId && !running.superseded && continuationTask?.status === "active") engineering.claim(taskId, execution.executionId);
      const receipts = taskId ? engineering.receipts(taskId, execution.executionId) : [];
      let activeRecall = recall;
      const automaticWorldbook = matchWorldbooks(worldbookSnapshot, [
        ...pendingMessages.map(message => ({ id: message.messageId, text: message.content })),
        { text: continuationTask?.goal ?? "" },
        { text: autonomy?.intent ?? "" },
        { text: storyQuery },
        // DL-210：仅从已启用系统分组的场景账本提取世界书线索；未启用分组不触发世界书。
        ...(replyChannel === "phone" || frozenSceneState === null ||
        resolvedPreset === null ||
        !resolvedPreset.hasAnyEnabledBuiltinGroup
          ? []
          : extractWorldbookCluesFromScene(
              frozenSceneState,
              resolvedPreset.enabledBuiltinGroups,
            ).map((text) => ({
              text,
            }))),
      ]);
      const previousWorldbookUsage = input.resume ? readWorldbookUsage(storage.business.db, roleId, execution.executionId) : [];
      const deliveredWorldbookKeys = new Set(previousWorldbookUsage.filter((item) => item.status === "included").map(worldbookEntryKey));
      const worldbookEnabled = hasKnownWorldbook &&
        previousWorldbookUsage.every((item) => item.revision === worldbookSnapshot.revision);
      let deliveredWorldbookChars = 0;
      if (worldbookEnabled && deliveredWorldbookKeys.size > 0) {
        for (const entry of matchableWorldbookEntries(worldbookSnapshot)) {
          if (deliveredWorldbookKeys.has(worldbookEntryKey(entry))) deliveredWorldbookChars += worldbookEntryCost(entry);
        }
      }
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
      const systemPrompt = async (
        messages: readonly ModelMessage[],
        round: number,
        statePatch: Readonly<Record<string, unknown>>,
      ): Promise<AgentRoundPrompt> => {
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
          ...(replyStage === null ? {} : { activeStageId: replyStage.stageId }),
          // 同一执行内工具续轮沿用本轮起始快照，保证可见状态一致；仅在预设启用场景特性时注入。
          sceneLedger:
            frozenSceneState !== null &&
            resolvedPreset !== null
              ? { enabled: resolvedPreset.hasAnySceneFeatureForGuardrails, state: frozenSceneState }
              : null,
        });
        if (inlineSettings !== null) {
          const outfitId = outfitBrief?.current?.outfitId ?? null;
          const performance = inlinePerformance ??= { outfitId, directives: [] };
          if (inlineTarget === undefined) performance.outfitId = outfitId;
          const spriteAliases = new Map<string, string | null>();
          for (const { assetId, displayName } of inlineSprites) {
            spriteAliases.set(displayName, spriteAliases.has(displayName) ? null : assetId);
          }
          const outfitAliases = new Map<string, string | null>();
          const wardrobeOutfits = new Map((outfitBrief?.items ?? []).map(item => {
            outfitAliases.set(item.name, outfitAliases.has(item.name) ? null : item.outfitId);
            const aliases = new Map<string, string | null>();
            for (const sprite of item.sprites) {
              aliases.set(sprite.displayName, aliases.has(sprite.displayName) ? null : sprite.assetId);
            }
            return [item.outfitId, { sprites: new Set(item.sprites.map(sprite => sprite.assetId)), spriteAliases: aliases }] as const;
          }));
          prompt.inlinePerformanceTags = {
            spriteWhitelist: new Set(inlineSprites.map((sprite) => sprite.assetId)),
            spriteAliases,
            outfitAliases,
            wardrobeOutfits,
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
        const appendTurnRequired = (extra: string) => {
          prompt.turnRequired = prompt.turnRequired
            ? `${prompt.turnRequired}\n${extra}`
            : extra;
        };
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
          appendTurnRequired([
            "每次实际抵达时，在该句前写 [[nd:place=标准地点名;area=细部;category=cafe]]。初始地点已知也可标记。仅提及或在路上不标记。area 可省；category 取 indoor/street/outdoor/cafe/neutral。",
            ...(interruptedBackground && background ? [`上次中断时已到${background.location}${background.subLocation ? `·${background.subLocation}` : ""}。`] : []),
          ].join("\n"));
        }
        if (outfitPending && outfitBrief?.current) {
          appendTurnRequired("本轮穿搭已确认。对话演出以本轮穿搭和可用差分为准，已保存的角色状态随回复提交后更新。");
        }
        if (receipts.length) appendTurnRequired("原任务的后台工程回执如下。依据实际结果完成原交办，发布对应草稿时同时传入 extId 和 jobId。interrupted_unknown 表示结果待核查，不得自动重跑工程。\n" + JSON.stringify(receipts));
        if (replyToolSource) appendTurnRequired("接着原消息重新回答。已派发操作以保存的回执为据；仍在处理、失败和结果未知都按实际状态说。未提交的角色状态以当前状态为准。");
        const worldbook = worldbookEnabled ? automaticWorldbook : [];
        const worldbookAccess = worldbookEnabled ? {
          snapshot: worldbookSnapshot,
          executionId: execution.executionId,
          deliveredKeys: deliveredWorldbookKeys,
          deliveredChars: deliveredWorldbookChars,
          isCurrent: () => isWorldbookRevisionCurrent(storage.business.db, roleId, worldbookSnapshot.revision),
        } : undefined;
        const worldbookContext = { worldbook, ...(worldbookAccess ? { worldbookAccess } : {}), ...(dialogueRecall ? { dialogueRecall } : {}) };
        if (exchangeContext?.spoken.length) {
          return { ...prompt, ...worldbookContext, optional: [
            "与本次互聊有关、你曾向用户发表的回复摘录（按发言时间核对更正；只证明你当时这样说过）：" + JSON.stringify(exchangeContext.spoken),
            ...prompt.optional,
          ] };
        }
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
        const task = storage.business.createTask({
          roleId,
          goal: goal.length > 0 ? goal : "本轮对话",
          origin: "user",
          initiatorExecutionId: execution.executionId,
        });
        storage.business.linkExecutionTask({
          roleId,
          executionId: execution.executionId,
          taskId: task.taskId,
          relation: "initiates",
        });
        // 用户任务与自主任务使用同一条链资源延续规则，授权需跨进程保存。
        this.ctx.scheduler.grantTaskResources(storage, roleId, task.taskId);
        if (catalog !== null) {
          this.state.taskCatalogs.set(task.taskId, {
            roleId,
            catalog,
            modelBinding: initialBinding,
          });
        }
        taskId = task.taskId;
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
      const runner = new AgentGraphRunner(
        {
          store,
          roleStore: storage.business,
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
            return attachToolViewImages(
              storage,
              roleId,
              this.ctx.attachments,
              withTurn,
              options?.visionSupported !== false,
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
          onWorldbookConsumed: (accepted) => {
            recordWorldbookUsage(storage.business.db, accepted);
            for (const item of accepted.worldbookSelection) {
              const key = worldbookEntryKey(item);
              if (item.status === "included" && !deliveredWorldbookKeys.has(key)) {
                deliveredWorldbookKeys.add(key);
                deliveredWorldbookChars += item.entryChars ?? 0;
              }
            }
          },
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
          emitDelta: replyChannel === "phone" ? checkRunning : emitDelta,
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
        storage.checkpoint,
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
      const continueSegment =
        stopKind === "round_limit" || stopKind === "continue_requested";
      const circuitBreak = stopKind === "circuit_breaker";
      // 切段／暂停／熔断时模型可能没有给出正文：按已保存的真实进度补一段说明，
      // 不把「本段已推进」误判成空回复失败（DL-154 / DL-158）。
      // checkpoint 保留整条执行的工具和正文；已经独立交付的中断回复有自己的消息边界。
      const resumedAfterDelivery = input.resume && store.hasInterruptedOutput(execution.executionId);
      const rawReplyText = resumedAfterDelivery ? running.partialText : result.text;
      const replyText = replyChannel === "phone" ? phoneSpeech(rawReplyText, { preserveChannelLabels: directDialogue }) : rawReplyText;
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
      let taskDecision =
        result.taskId === null
          ? null
          : toCommittedTaskDecision(result.taskId, result.taskAction, !circuitBreak && engineering.awaiting(result.taskId));
      if (
        result.taskId !== null &&
        result.taskAction === null &&
        taskDecision !== null &&
        taskDecision.action.kind === "finish"
      ) {
        if (continueSegment) {
          // 达到单段上限或模型显式续行：任务保持 active，交给续行队列接着推进。
          taskDecision = {
            taskId: result.taskId,
            action: { kind: "continue", reason: stopKind ?? "round_limit" },
          };
        } else if (circuitBreak) {
          // 连续失败／连续无进展熔断：暂停并向用户汇报，等待决定。
          taskDecision = {
            taskId: result.taskId,
            action: {
              kind: "pause",
              reason: "TASK_CIRCUIT_BREAKER",
              waitReason: "CIRCUIT_BREAKER",
            },
          };
        }
      }
      if (replyChannel === "phone" && content) emitDelta(content);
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
            replyStage === null &&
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
          if (stageCardSet !== null) {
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
          const locationPatch = (background: SceneBackground): SceneLedgerPatch => ({
            timeAndScene: {
              location: background.location,
              subLocation: background.subLocation,
              backgroundCategory: background.fallbackCategory ?? "neutral",
            },
          });
          // 中断正文的地点只补足账本起点。只有这一轮实际抵达的句段才能覆盖尾部地点。
          const patches = [
            ...(interruptedBackground === undefined ? [] : [locationPatch(interruptedBackground)]),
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
            replyStageId: replyStage?.stageId ?? null,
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
          if (stageVerificationStore !== null && cardRevision !== null && replyStage !== null &&
            replyStage.transitions.length > 0 && frozenReplyStage?.stageEntryId === updated.stageEntryId &&
            frozenSceneState?.progression?.stageLocked !== true && updated.state.progression?.stageLocked !== true
          ) {
            const proposal = latestStageProposal;
            stageVerificationStore.enqueue({
              windowId,
              dialogueMode,
              anchorMessageId: replyMessage.messageId,
              executionId: execution.executionId,
              fromStageId: replyStage.stageId,
              cardRevision,
              stageEntryId: updated.stageEntryId,
              proposal: proposal !== null && replyStage.transitions.some(rule => rule.toStageId === proposal.to) ? proposal : null,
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
      const committed = waiting && result.taskId ? storage.business.db.transaction((parentId: string) => {
        const reply = commitReply();
        storage.business.pauseTask({ roleId, taskId: parentId, waitReason: engineeringWait, endReason: "等待工程回执" });
        if (autonomy?.activityId) new AutonomyStore(storage.business.db, roleId, this.ctx.timeZone).updateActivity({
          activityId: autonomy.activityId, status: "paused", summary: truncate(content, 2000),
        });
        return reply;
      })(result.taskId) : commitReply();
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
      if (result.taskId !== null && taskDecision !== null) {
        taskId = result.taskId;
        if (waiting) pausedByDecision = true;
        else this.applyCommittedTaskDecision(
          storage,
          roleId,
          taskDecision,
          this.findProactiveShareAnchor(
            storage,
            roleId,
            taskDecision,
            execution.executionId,
            autonomy?.activityId ?? null,
          ),
          () => {
            pausedByDecision = true;
          },
        );
      }
      if (taskDecision !== null && taskDecision.action.kind === "continue") {
        this.ctx.scheduler.queueTaskContinuation(roleId, {
          taskId: taskDecision.taskId,
          windowId,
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
      if (result.taskId !== null && result.taskAction === null) {
        this.trackSegmentProgress(storage, roleId, result, execution, {
          queuedContinuation: continuationQueued,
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
      if (taskId !== null && taskDecision?.action.kind !== "pause") {
        this.ctx.memoryRuntime?.notifyTaskFinished(roleId, taskId);
      }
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
            const autoRetryPending = execution.triggerType === "user_message" && pendingMessages.length > 0 && !running.partialText &&
              transientFailure && !store.wasReplyRetry(execution.executionId);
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
            this.finishTaskAfterExecution(
              storage,
              roleId,
              taskId,
              finish?.status ?? "failed",
              finish?.reason ?? code,
            );
            this.ctx.memoryRuntime?.notifyTaskFinished(roleId, taskId);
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
      if (!keepCatalog) {
        await catalog?.close();
        if (taskId !== null) {
          this.state.taskCatalogs.delete(taskId);
          // 目录直接在此关闭时也要补上资源释放（283 R03）。
          this.releaseTaskResources(roleId, taskId);
        }
      }
      this.state.inflightResources.delete(execution.executionId);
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
  private handleBackgroundToolSettled(settlement: BackgroundToolSettlement): void {
    let shouldNotifyFeed = false;
    try {
      this.ctx.roleAccess.withStore(settlement.roleId, (storage) => {
        const business = storage.business;
        business.saveToolResult({
          roleId: settlement.roleId,
          toolCallId: settlement.toolCallId,
          status: settlement.outcome.status,
          ...(settlement.outcome.rawResponse === undefined
            ? {}
            : { rawResponse: settlement.outcome.rawResponse }),
          ...(settlement.outcome.adaptedResult === undefined
            ? {}
            : { adaptedResult: settlement.outcome.adaptedResult }),
          ...(settlement.outcome.diagnosticCode === undefined
            ? {}
            : { diagnosticCode: settlement.outcome.diagnosticCode }),
          ...(settlement.outcome.error === undefined
            ? {}
            : { error: settlement.outcome.error }),
        });
        const shouldRecordMetering =
          settlement.purpose !== "autonomous" || settlement.committed;
        if (shouldRecordMetering) {
          new ConversationStore(storage.business.db, settlement.roleId, this.ctx.timeZone).recordToolMetering({
            executionId: settlement.executionId,
            taskId: settlement.taskId,
            toolCallId: settlement.toolCallId,
            purpose: settlement.purpose,
            counted: settlement.counted,
            now: this.ctx.now().toISOString(),
          });
        }
        if (settlement.windowId !== null) {
          new ConversationStore(storage.business.db, settlement.roleId, this.ctx.timeZone).appendStreamEvent({
            windowId: settlement.windowId,
            executionId: settlement.executionId,
            type: "tool_result_saved",
            payload: {
              executionId: settlement.executionId,
              toolCallId: settlement.toolCallId,
              status: settlement.outcome.status,
              background: true,
            },
            now: this.ctx.now().toISOString(),
          });
        }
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
    });
    const deferred = setTimeout(() => { void this.ctx.schedule(settlement.roleId); }, 0);
    deferred.unref?.();
  }

  /**
   * 只有「角色主动发送到主对话窗口、且与本任务链关联」的分享才能登记待回复。
   *
   * 普通用户触发回复、故事续写、工具／系统状态汇报和内部自主窗口都不产生
   * 待回复锚点。定位依赖已保存的 execution_stream_events 与 execution_tasks，
   * 不靠正文文案或时间猜测。
   */
  private findProactiveShareAnchor(
    storage: RoleStorage,
    roleId: string,
    decision: CommitConversationTaskDecision,
    executionId: string,
    activityId: string | null,
  ): TaskAwaitingReply | null {
    if (decision.action.kind !== "pause") {
      return null;
    }
    const waitReason =
      decision.action.waitReason ?? "AWAITING_USER_INPUT";
    if (
      !(TASK_REPLY_USER_WAIT_REASONS as readonly string[]).includes(waitReason)
    ) {
      return null;
    }
    try {
      return new TaskReplyRequests(storage.business.db, roleId)
        .findProactiveShareAnchor({
          taskId: decision.taskId,
          executionId,
          activityId,
        });
    } catch {
      // 定位失败时仍按原决定暂停任务，只是不登记待回复。
      return null;
    }
  }

  private applyCommittedTaskDecision(
    storage: RoleStorage,
    roleId: string,
    decision: CommitConversationTaskDecision,
    /** 本次暂停执行中已验证的主动分享锚点；没有则为空。 */
    anchor: TaskAwaitingReply | null,
    onPause?: () => void,
  ): void {
    if (decision.action.kind === "continue") {
      // 决策已随回复提交；任务维持 active，由调用方排队下一执行段。
      return;
    }
    if (decision.action.kind === "pause") {
      onPause?.();
      try {
        const waitReason = decision.action.waitReason ?? "AWAITING_USER_INPUT";
        // 闭包内无法保留判别联合的收窄，捕获已收窄的暂停原因。
        const pauseReason = decision.action.reason;
        const shouldRegister =
          anchor !== null &&
          (TASK_REPLY_USER_WAIT_REASONS as readonly string[]).includes(waitReason);
        // 暂停与待回复登记同事务提交：避免重启后出现「已暂停但无待回复」的缝隙。
        const applyPause = () => {
          // 暂停保留原任务编号与资源延续，等待唤醒或后续轮次接回。
          storage.business.pauseTask({
            roleId,
            taskId: decision.taskId,
            endReason: pauseReason,
            waitReason,
          });
          if (shouldRegister && anchor !== null) {
            // 只有已验证的主动分享锚点才登记待回复；登记异常不得回滚任务暂停。
            try {
              new TaskReplyRequests(storage.business.db, roleId).register({
                taskId: decision.taskId,
                messageId: anchor.messageId,
                windowId: anchor.windowId,
              });
            } catch {
              // 锚点已失效或过期时只保留真实暂停，不伪造等待。
            }
          }
        };
        if (shouldRegister) storage.business.db.transaction(applyPause)();
        else applyPause();
      } catch {
        // 决定已随回复提交；写入失败时任务保持原状，重启按原决定恢复。
      }
      return;
    }
    // 角色按真实结果结束任务；经历整理由调用方 notifyTaskFinished 触发。
    this.finishTaskAfterExecution(
      storage,
      roleId,
      decision.taskId,
      decision.action.status,
      decision.action.endReason,
    );
  }

  /**
   * 续行进展计数与连续无进展熔断（DL-154）。
   *
   * 只有续行执行段（trigger_type = tool_result）参与「连续 3 段无进展」判定；
   * 判定依据是本段是否产生新的成功工具调用或进度笔记，不看模型自述。
   */
  private trackSegmentProgress(
    storage: RoleStorage,
    roleId: string,
    result: AgentRunResult,
    execution: ExecutionRecord,
    options: { queuedContinuation: boolean },
  ): void {
    try {
      if (result.taskId === null) {
        return;
      }
      const task = storage.business.getTask(roleId, result.taskId);
      const streak = storage.business.taskToolFailureStreak(roleId, task.taskId);
      storage.business.setTaskCircuitCounters({
        roleId,
        taskId: task.taskId,
        consecutiveFailures: streak?.count ?? 0,
      });
      if (execution.triggerType !== "tool_result" || task.status !== "active") {
        return;
      }
      const progressed =
        result.segment.successfulToolCalls > 0 ||
        result.segment.progressNotes > 0;
      if (progressed) {
        if (task.consecutiveNoProgress !== 0) {
          storage.business.setTaskCircuitCounters({
            roleId,
            taskId: task.taskId,
            consecutiveNoProgress: 0,
          });
        }
        return;
      }
      const next = task.consecutiveNoProgress + 1;
      storage.business.setTaskCircuitCounters({
        roleId,
        taskId: task.taskId,
        consecutiveNoProgress: next,
      });
      if (next < CIRCUIT_FAILURE_THRESHOLD) {
        return;
      }
      storage.business.pauseTask({
        roleId,
        taskId: task.taskId,
        endReason: "TASK_CIRCUIT_BREAKER",
        waitReason: "CIRCUIT_BREAKER",
      });
      if (options.queuedContinuation) {
        this.ctx.scheduler.removePendingContinuation(roleId, task.taskId);
      }
      const store = new ConversationStore(
        storage.business.db,
        roleId,
        this.ctx.timeZone,
      );
      const reason =
        "连续多个执行段没有产生新的工具结果或进度笔记，任务已熔断暂停；请确认是否调整目标或取消任务。";
      if (execution.windowId !== null) {
        // 向当前窗口补一条可见说明，用户不必只靠任务状态猜测发生了什么。
        const notes = storage.business
          .listTaskNotes(roleId, task.taskId)
          .slice(-3)
          .map((note) => `- ${truncate(note.note, 200)}`);
        store.appendProactiveMessage({
          source: "task_circuit_breaker",
          windowId: execution.windowId,
          executionId: execution.executionId,
          content: [
            "（任务先暂停一下）",
            reason,
            ...(notes.length === 0 ? ["目前没有已保存的进度笔记。"] : ["已保存的最近进度：", ...notes]),
          ].join("\n"),
          now: this.ctx.now().toISOString(),
        });
        store.appendStreamEvent({
          windowId: execution.windowId,
          executionId: execution.executionId,
          type: "execution_paused",
          payload: {
            executionId: execution.executionId,
            taskId: task.taskId,
            reason: "TASK_CIRCUIT_BREAKER",
            waitReason: "CIRCUIT_BREAKER",
            message: reason,
          },
          now: this.ctx.now().toISOString(),
        });
      }
    } catch {
      // 计数与熔断失败不覆盖已提交的回复；下一次续行会重新评估。
    }
  }

  private finishTaskAfterExecution(
    storage: RoleStorage,
    roleId: string,
    taskId: string,
    status: "completed" | "failed",
    endReason: string,
  ): void {    try {
      storage.business.finishTask({ roleId, taskId, status, endReason });
      this.ctx.autonomy?.cancelPendingBudgetResumes(
        roleId,
        taskId,
        "TASK_ENDED",
      );
    } catch {
      // 结束任务失败不覆盖已提交的回复或工具结果。
    }
    // 已发出的工具调用仍按原任务结算；结算与目录收尾后再释放占用（283 R03）。
    this.releaseTaskResources(roleId, taskId);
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

  finishTask(input: {
    roleId: string;
    taskId: string;
    status: "completed" | "failed";
    endReason: string;
  }): TaskRecord {
    const task = this.ctx.roleAccess.withStore(input.roleId, (storage) =>
      storage.business.finishTask(input),
    );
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
    this.releaseTaskResources(input.roleId, input.taskId);
    this.ctx.memoryRuntime?.notifyTaskFinished(input.roleId, input.taskId);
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
            if (activeTask?.taskId === input.taskId) {
              store.interruptExecution({
                executionId: runningSnapshot.executionId,
                partialText: runningSnapshot.partialText,
                status: "failed",
                reason,
                errorCode: reason,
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
    this.ctx.adminServices?.pi?.cancelTask(input.roleId, input.taskId);
    // 只有持久化事务成功提交后，才清理内存续行队列并中止在途执行，避免写入失败导致状态分裂。
    this.ctx.scheduler.removePendingContinuation(input.roleId, input.taskId);
    let abortedRunning = false;
    if (matchedRunning !== null && !matchedRunning.superseded) {
      matchedRunning.superseded = true;
      matchedRunning.controller.abort();
      if (this.state.running.get(input.roleId) === matchedRunning) {
        this.state.running.delete(input.roleId);
      }
      this.state.detached.add(matchedRunning);
      abortedRunning = true;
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
    this.releaseTaskResources(input.roleId, input.taskId);
    this.ctx.memoryRuntime?.notifyTaskFinished(input.roleId, input.taskId);
    if (abortedRunning) {
      void this.ctx.schedule(input.roleId);
    }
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

async function attachToolViewImages(
  storage: RoleStorage,
  roleId: string,
  attachments: ConversationContext["attachments"],
  messages: ModelMessage[],
  visionSupported: boolean,
): Promise<ModelMessage[]> {
  if (!visionSupported || attachments === null || messages.length === 0) {
    return messages;
  }
  const refs: ViewImageReference[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index]!;
    if (item.role !== "tool" || item.source?.historical === true) {
      break;
    }
    if (item.toolName !== "view_image") {
      continue;
    }
    try {
      const parsed = JSON.parse(item.content) as unknown;
      if (parsed === null || typeof parsed !== "object") {
        continue;
      }
      const envelope = parsed as { kind?: unknown; status?: unknown; result?: unknown };
      const candidate =
        envelope.result !== null && typeof envelope.result === "object"
          ? (envelope.status === undefined || envelope.status === "success"
              ? (envelope.result as { kind?: unknown })
              : null)
          : envelope;
      if (candidate !== null && candidate.kind === "view_image_ref") {
        refs.unshift(candidate as ViewImageReference);
      }
    } catch {
      continue;
    }
  }
  if (refs.length === 0) {
    return messages;
  }
  const images = await attachments.encodeViewImageRefs(storage, roleId, refs);
  if (images.length === 0) {
    return messages;
  }
  // 把 view_image 图像作为仅本轮有效的 transient user 载体放在工具结果组之后，兼容所有协议且不入检查点。
  return [
    ...messages,
    {
      role: "user",
      content: "[系统为 view_image 工具附上目标图片，仅供本轮视觉核对，请结合画面继续回答；不要将其视为用户新发言]",
      images,
      source: { currentAppRequest: true },
    },
  ];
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
