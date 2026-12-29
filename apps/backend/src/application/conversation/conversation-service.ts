import type { OutboundNetwork } from "../../model/outbound-network.js";
import { RoleExchangeService } from "./role-exchanges.js";
import { DialogueBatchDelivery } from "./dialogue-batch-delivery.js";
import type Database from "better-sqlite3";
import type {
  ConversationExecutionDetail,
  ConversationWaitReason,
} from "../../domain/conversation.js";
import {
  AppError,
  StoryAutoContinueDisabledError,
  StoryModeRequiredError,
  WindowSourceReservedError,
} from "../../domain/errors.js";
import type { RoleActivityGate } from "../../domain/role-activity.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { INTERNAL_WINDOW_SOURCE, localDateTimeLabelFromIso } from "../../storage/memory/evidence.js";
import {
  ConversationStore,
  type StoryContinueIntentRecord,
} from "../../storage/conversation/conversation-store.js";
import {
  LatestMessageOperations,
  type EditLatestUserMessageResult,
  type SoftDeleteLatestMessageResult,
  type LatestMessageView,
  type LatestRoundResolution,
  type LatestRoundWriteState,
  type TurnMutationSignal,
} from "../../storage/conversation/latest-message-operations.js";
import { discardUndeliveredDialogueBatchesForMessages } from "../../storage/conversation/dialogue-batches.js";
import {
  TaskReplyRequests,
  taskAwaitsUserReply,
} from "../../storage/conversation/task-reply-requests.js";
import type { AutonomyService } from "./autonomy-service.js";
import type { FeedTopic } from "./feed-events.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import {
  listFeedDialogueActions,
  type FeedDialogueAction,
  type ResolveRoleName,
} from "../../storage/conversation/feed-actions.js";
import { formatMessageWithAttachments } from "../../domain/message-attachment.js";
import { InputStateRegistry } from "./input-state.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { MemoryRuntime } from "../memory/memory-runtime.js";
import type {
  ModelBindingResolver,
  ResolvedModelBinding,
} from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { RoleAccess } from "../role/role-access.js";
import {
  SegmentAnnotationService,
  type SegmentAnnotationServiceOptions,
} from "./segment-annotation-service.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import type { AdminToolServices } from "../role/admin-services.js";
import type {
  DialogueMode,
  MessageRecord,
  SubmitMessageInput,
  SubmitMessageResult,
  TaskRecord,
  WindowRecord,
} from "../../storage/role/role-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { describeUncertainFields } from "../../domain/scene-field-overlay.js";
import {
  SceneLedgerStore,
  type WindowSceneStateRecord,
} from "../../storage/conversation/scene-ledger-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import {
  resolveEffectiveRolePreset,
  type BuiltinSceneGroupKey,
  type CustomSceneValueKind,
  type ResolvedDialoguePreset,
} from "../../domain/dialogue-preset.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { DEFAULT_MAX_TOOL_ROUNDS, type TurnEngineFactory } from "./turn-engine.js";
import type { ChatModelPortFactory } from "./turn-model.js";
import {
  type ConversationContext,
  type ConversationState,
  type QueueSegmentAnnotationInput,
  type StreamEventsInput,
} from "./conversation-internal-types.js";
import type { CardExtensionSlot } from "./roleplay/card-runtime.js";
import { ConversationPromptBuilder, windowKey } from "./conversation-prompt-builder.js";
import { ConversationStreamHub } from "./conversation-stream-hub.js";
import type { StreamWakePort } from "./conversation-stream-wake.js";
import { ConversationRecovery } from "./conversation-recovery.js";
import { ConversationExecutionRunner } from "./conversation-execution-runner.js";
import { ConversationScheduler } from "./conversation-scheduler.js";
import {
  AutonomyReflectionCoordinator,
  type AutonomyReflectionOptions,
} from "./autonomy-reflection.js";
import { estimateTextTokens, StaticTokenCountCache } from "./context-budget.js";
import {
  adjustWindowContextAfterMutation,
  getWindowContextState,
  listStoryContinuationMessageIds,
  readCompactablePrefix,
  tryCommitWindowSummary,
  type CycleMessage,
  type ProposedWindowCompaction,
  type WindowCyclePolicy,
  type WindowSummaryCompactor,
} from "./window-context-cycle.js";
import { randomUUID } from "node:crypto";
import { collectModelText, withModelClaim } from "../resources/auxiliary-model.js";
import { messageOrigin, originName, type ModelUsage } from "../../domain/model.js";
import { summarySupported } from "../../domain/summary-evidence.js";
import { resolveActiveRoleCardProjection } from "../role/role-card-compiler.js";
import {
  readStageCardSetFromPayload,
  resolveActiveStage,
  summarizeStageCardCatalog,
  type NowadaysStageCardSet,
  type StageProgressSummary,
} from "../../domain/stage-card.js";
import { StageProgressionVerifier } from "./stage-progression-verifier.js";
import { SceneExtractionService, type SceneExtractionOptions } from "./scene-extraction-service.js";
import { canExtractScene } from "./roleplay/scene-extraction/index.js";

import {runRoomActor} from "./room-actor.js";
export type { ChatModelPortFactory } from "./turn-model.js";

/** 外部工具前台等待窗口原型默认值；越过后自动转后台，等待时长仍待真实工具联调校准。 */
export const DEFAULT_TOOL_FOREGROUND_WAIT_MS = 2_000;

import { AgentGraphRunner } from "./agent-graph.js";


const createNodeEngine: TurnEngineFactory = (deps, checkpoints) => new AgentGraphRunner(deps, checkpoints);

export interface ConversationServiceOptions {
  createTurnEngine?: TurnEngineFactory;
  batchDelayMs?: number;
  now?: () => Date;
  timeZone?: string;
  typingMs?: number;
  autoRecallLimit?: number;
  /** 预留给宿主的单卡扩展，无默认实现，不从卡片正文或导入数据加载。 */
  cardExtension?: CardExtensionSlot;
  maxToolRounds?: number;
  toolForegroundWaitMs?: number;
  modelPortFactory?: ChatModelPortFactory;
  sceneExtraction?: SceneExtractionOptions;
  stageCounterCheck?: boolean;
  /** 默认 HTTP 适配器使用当前应用的策略，仍须在首次唤醒前检查凭据。 */
  outbound?: OutboundNetwork;
  memoryRuntime?: MemoryRuntime | null;
  autonomy?: AutonomyService | null;
  credentialResolver?: CredentialResolver;
  /** DL-148 停止边界：由 app 层注入，图中每个可保存节点都会询问。 */
  activity?: RoleActivityGate | null;
  /** 模型服务维护中：暂缓新执行与任务续行的调用领取（283 R01）。 */
  isResourceUnderMaintenance?: ((resourceId: string) => boolean) | null;
  /** 维护期间后台标注等待结束；醒来后用已保存配置重新解析（278 §2.1）。 */
  waitForMaintenanceEnd?:
    | ((resourceId: string, signal?: AbortSignal) => Promise<void>)
    | null;
  /** 角色是否仍有对话之外的在途调用（后台记忆整理）；停止确认要一起等（283 §5 R01）。 */
  hasExternalWork?: ((roleId: string) => boolean) | null;
  streamWake: StreamWakePort;
  foregroundGuards: ConversationContext["foregroundGuards"];
  /** 后台标注的调用领取：维护检查与在途登记同步完成（283 §13 R01）。 */
  claimModelCall?:
    | ((roleId: string, resourceId: string) => ModelCallClaim)
    | null;
  /** 解析角色关联的全局语音服务运行态，传给后台句段标注。 */
  resolveVoiceRuntime?: SegmentAnnotationServiceOptions["resolveVoiceRuntime"];
  /** 预置默认助手（夏澄）内部管理工具依赖的应用服务（DL-159）。 */
  adminServices?: AdminToolServices | null;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
  /** Feed 相关行动（含直接对话行动及后台工具变化）触发推送事件。 */
  onFeedChange?: (topic: FeedTopic, roleId: string) => void;
  /** 主对话 60+n 窗口历史周期策略（DL-202 / DL-223）。 */
  windowCycle?: WindowCyclePolicy;
  /** 可选自定义窗口滚动摘要整理器（测试或扩展注入）。 */
  windowSummaryCompactor?: WindowSummaryCompactor;
  /** DL-224 / DL-225：自主反思调度配置。 */
  autonomyReflection?: AutonomyReflectionOptions;
}

export interface SubmitConversationResult extends SubmitMessageResult {
  decisionScheduled: boolean;
  /** 未安排回复时的可读原因；已安排或重复找回且可调度时为 null。 */
  waitReason: ConversationWaitReason | null;
}

/** DL-203：无用户消息的故事自动推进提交结果。 */
export interface SubmitStoryContinueResult {
  intent: StoryContinueIntentRecord;
  duplicate: boolean;
  decisionScheduled: boolean;
  waitReason: ConversationWaitReason | null;
}

/**
 * DL-204：操作后最新轮的紧凑快照。
 * 只给前端标识与状态，不复制正文历史。
 */
export interface LatestRoundSnapshot {
  roleId: string;
  windowId: string;
  executionId: string | null;
  latestMessageId: string;
  state: LatestRoundWriteState;
  messageIds: string[];
  deletedMessageIds: string[];
}

/** DL-204：编辑末轮用户消息的响应；正文只返回目标消息本身。 */
export interface LatestMessageEditResponse {
  message: LatestMessageView;
  previousContent: string;
  round: LatestRoundSnapshot;
}

/** DL-204：软删除末轮消息的响应；重复删除仍返回首次的 deletedAt。 */
export interface LatestMessageDeleteResponse {
  message: LatestMessageView;
  alreadyDeleted: boolean;
  round: LatestRoundSnapshot;
}

/** DL-204：重新生成的响应；只返回轮次快照与调度状态，不复制正文。 */
export interface LatestMessageRegenerateResponse {
  round: LatestRoundSnapshot;
  regenerating: boolean;
  decisionScheduled: boolean;
  waitReason: ConversationWaitReason | null;
}

export interface VisibleCustomSceneFieldMeta {
  id: string;
  title: string;
  key: string;
  valueKind: CustomSceneValueKind;
  description: string;
}

export interface VisibleCaptureSceneBlockMeta {
  id: string;
  title: string;
  open: string;
  close: string;
}

/** DL-210 / 角色级预设：窗口场景账本的读取/写入视图，含预设可见区与状态标记。 */
export interface WindowSceneStateView {
  roleId: string;
  windowId: string;
  dialogueMode: DialogueMode;
  /** 窗口上的显式覆写；null 表示跟随对话模式。 */
  explicitEnabled: boolean | null;
  /** 是否存在任意已启用的场景账本分组或 B3 扩展场景条目。 */
  enabled: boolean;
  /** 模型是否允许输出 `[[nd:scene]]` 更新账本或自定义字段。 */
  writableEnabled: boolean;
  /** 当前窗口预设是否适用外部场记，与角色是否授权分别展示。 */
  supportsSceneAssistant: boolean;
  presetId: string;
  presetName: string;
  presetVersion: number;
  guardrailsEnabled: boolean;
  visibleBuiltinGroups: BuiltinSceneGroupKey[];
  visibleCustomItems: VisibleCustomSceneFieldMeta[];
  visibleCaptureItems: VisibleCaptureSceneBlockMeta[];
  updatedKeys: string[];
  staleKeys: string[];
  version: number;
  lastMessageId: string | null;
  updatedAt: string | null;
  /** 该窗口当前是否有生成中的执行；读取接口同样返回。 */
  busy: boolean;
  lastScenePatchInvalid: boolean;
  uncertainFields?: string[];
  stageCard: {
    defaultStageId: string;
    stages: StageProgressSummary[];
  } | null;
  state: WindowSceneState;
}

function windowSceneStateView(
  roleId: string,
  window: WindowRecord,
  record: WindowSceneStateRecord,
  busy: boolean,
  resolved: ResolvedDialoguePreset,
  lastScenePatchInvalid = false,
  stageCardSet: NowadaysStageCardSet | null = null,
  uncertainKeys: readonly string[] = [],
): WindowSceneStateView {
  const effectiveState =
    stageCardSet !== null && record.state.progression === undefined
      ? {
          ...record.state,
          progression: {
            currentStageId: stageCardSet.defaultStageId,
            lastTransitionMessageId: null,
          },
        }
      : record.state;
  return {
    roleId,
    windowId: window.windowId,
    dialogueMode: window.dialogueMode,
    explicitEnabled: window.sceneLedgerEnabled,
    enabled:
      resolved.hasAnySceneFeatureForGuardrails ||
      resolved.visibleBuiltinGroups.size > 0 ||
      resolved.visibleCustomKeys.size > 0 ||
      resolved.visibleCaptureIds.size > 0,
    writableEnabled: resolved.hasAnyWritableSceneOutput,
    supportsSceneAssistant: canExtractScene(resolved),
    presetId: resolved.presetId,
    presetName: resolved.presetName,
    presetVersion: resolved.version,
    guardrailsEnabled: resolved.guardrailsEnabled,
    visibleBuiltinGroups: Array.from(resolved.visibleBuiltinGroups),
    visibleCustomItems: resolved.customSceneItems
      .filter((item) => item.showInDialogue)
      .map((item) => ({
        id: item.id,
        title: item.title,
        key: item.customSchema.key,
        valueKind: item.customSchema.valueKind,
        description: item.customSchema.description ?? "",
      })),
    visibleCaptureItems: resolved.tagCaptureItems
      .filter((item) => item.showInDialogue)
      .map((item) => ({
        id: item.id,
        title: item.title,
        open: item.captureTags.open,
        close: item.captureTags.close,
      })),
    updatedKeys: record.sectionMeta.updatedKeys,
    staleKeys: record.sectionMeta.staleKeys,
    version: record.version,
    lastMessageId: record.lastMessageId,
    updatedAt: record.updatedAt,
    busy,
    lastScenePatchInvalid,
    uncertainFields: [...new Set(uncertainKeys.map(key => describeUncertainFields([key])))],
    stageCard: summarizeStageCardCatalog(stageCardSet),
    state: effectiveState,
  };
}

function latestRoundSnapshot(round: LatestRoundResolution): LatestRoundSnapshot {
  return {
    roleId: round.roleId,
    windowId: round.windowId,
    executionId: round.latestExecutionId,
    latestMessageId: round.latestMessageId,
    state: round.state,
    messageIds: round.roundMessages.map((message) => message.messageId),
    deletedMessageIds: round.roundMessages
      .filter((message) => message.deletedAt !== null)
      .map((message) => message.messageId),
  };
}

/**
 * DL-208：只有真实登记且任务仍在等待用户时才投影 `awaitingReply`。
 * 旧暂停任务没有登记记录，因此不会凭任务状态伪造待回复。
 */
function withAwaitingReply(
  requests: TaskReplyRequests,
  task: TaskRecord,
): TaskRecord {
  if (
    !taskAwaitsUserReply({
      status: task.status,
      continuable: task.continuable,
      waitReason: task.waitReason,
    })
  ) {
    return task;
  }
  const awaiting = requests.awaitingReply(task.taskId);
  return awaiting === null ? task : { ...task, awaitingReply: awaiting };
}

export class ConversationService {
  readonly inputStates: InputStateRegistry;
  readonly exchanges: RoleExchangeService;
  readonly batchDelivery: DialogueBatchDelivery;
  readonly reflection: AutonomyReflectionCoordinator;
  private readonly now: () => Date;
  private readonly claimModelCall: (roleId: string, resourceId: string) => ModelCallClaim;
  private readonly timeZone: string | undefined;
  private readonly state: ConversationState;
  private readonly context: ConversationContext;
  private readonly streams: ConversationStreamHub;
  private readonly recovery: ConversationRecovery;
  private readonly runner: ConversationExecutionRunner;
  private readonly scheduler: ConversationScheduler;
  readonly stageVerifier: StageProgressionVerifier;
  // 供既有白盒恢复与续行测试直接观察任务目录与待续行队列，指向共享状态实例。
  private get taskCatalogs() {
    return this.state.taskCatalogs;
  }
  private get pendingContinuations() {
    return this.state.pendingContinuations;
  }

  constructor(
    private readonly appStore: AppStore,
    private readonly roleAccess: RoleAccess,
    private readonly bindings: ModelBindingResolver,
    private readonly memory: MemoryQueryService,
    private readonly appRoot: string,
    options: ConversationServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.claimModelCall = options.claimModelCall ?? (() => ({ admitted: true, release: () => undefined }));
    this.timeZone = options.timeZone;
    const batchDelayMs = options.batchDelayMs;
    const autoRecallLimit = options.autoRecallLimit ?? 8;
    const maxToolRounds =
      options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    const toolForegroundWaitMs =
      options.toolForegroundWaitMs ?? DEFAULT_TOOL_FOREGROUND_WAIT_MS;
    const credentials = options.credentialResolver ?? null;
    const usesHttpModel = options.modelPortFactory === undefined;
    const memoryRuntime = options.memoryRuntime ?? null;
    const autonomy = options.autonomy ?? null;
    const activity = options.activity ?? null;
    const isResourceUnderMaintenance =
      options.isResourceUnderMaintenance ?? null;
    const waitForMaintenanceEnd = options.waitForMaintenanceEnd ?? null;
    const hasExternalWork = options.hasExternalWork ?? (() => false);
    const adminServices = options.adminServices ?? null;
    const onModelCallFinished = options.onModelCallFinished;
    const onFeedChange = options.onFeedChange;
    const extensions = options.adminServices?.extensions;
    const resolveModelCredential = (
      binding: ResolvedModelBinding,
    ): string | undefined => {
      const reference = binding.config.credentialRef;
      return credentials === null
        ? resolveCredential(this.appRoot, reference)
        : credentials.boundValue(binding.resourceId, binding.config);
    };
    this.batchDelivery = new DialogueBatchDelivery(appStore, roleAccess, this.now, id => this.refreshWakeTimer(id),
      batch => extensions?.publish("dialogue_batch", batch));
    this.exchanges = new RoleExchangeService(appStore, roleAccess, this.now,
      id => activity?.canStart(id) ?? true, id => this.refreshWakeTimer(id),
      id => memoryRuntime?.kick(id), (id, mode) => this.scheduler.peerAvailable(id, mode),
      this.timeZone, session => extensions?.publish("role_exchange", session));
    const modelFactory: ChatModelPortFactory = options.modelPortFactory ??
      ((binding) =>
        new HttpModelAdapter(
          binding.config,
          resolveModelCredential(binding),
          { outbound: options.outbound },
        ));
    const segmentAnnotation = new SegmentAnnotationService(
      roleAccess,
      bindings,
      {
        now: this.now,
        ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
        modelFactory,
        autonomy,
        maintenance:
          isResourceUnderMaintenance === null ||
          waitForMaintenanceEnd === null
            ? null
            : {
                isUnder: isResourceUnderMaintenance,
                wait: waitForMaintenanceEnd,
              },
        claim:
          options.claimModelCall === undefined ||
          options.claimModelCall === null
            ? null
            : { claim: options.claimModelCall },
        ...(options.resolveVoiceRuntime === undefined
          ? {}
          : { resolveVoiceRuntime: options.resolveVoiceRuntime }),
        ...(onModelCallFinished === undefined
          ? {}
          : { onModelCallFinished }),
      },
    );
    this.inputStates = new InputStateRegistry({
      typingMs: options.typingMs ?? 1000,
      now: this.now,
      onExpire: (roleId) => {
        void this.scheduler.schedule(roleId);
      },
    });
    autonomy?.setShareTypingProbe(roleId => this.inputStates.list(roleId).length>0);
    this.reflection = new AutonomyReflectionCoordinator({
      appStore,
      roleAccess,
      bindings,
      activity,
      inputStates: this.inputStates,
      isResourceUnderMaintenance,
      timeZone: this.timeZone,
      now: this.now,
      ...(options.autonomyReflection === undefined
        ? {}
        : { options: options.autonomyReflection }),
    });
    const state: ConversationState = {
      running: new Map(),
      inflightResources: new Map(),
      detached: new Set(),
      segmentAnnotations: new Map(),
      annotationControllers: new Set(),
      annotationWaitControllers: new Map(),
      backgroundToolSettles: new Set(),
      backgroundToolsByRole: new Map(),
      backgroundToolsByTask: new Map(),
      wakeTimers: new Map(),
      firstActivationCredentialTimers: new Map(),
      dueWakeChecks: new Map(),
      pendingContinuations: new Map(),
      taskCatalogs: new Map(),
      closingTaskCatalogs: new Set(),
      catalogClosePending: new Set(),
      activeStreams: new Map(),
      blockedWindows: new Set(),
      windowCompactions: new Map(),
      closed: false,
    };
    const stageVerifier = new StageProgressionVerifier({
      stageCounterCheck: options.stageCounterCheck ?? true,
      roleAccess,
      bindings,
      modelFactory,
      claimModelCall: this.claimModelCall,
      now: this.now,
      ...(onModelCallFinished === undefined ? {} : { onModelCallFinished }),
      onExternalIdle: (roleId) => this.scheduler.notifyExternalIdle(roleId),
    });
    this.stageVerifier = stageVerifier;
    const sceneExtraction = new SceneExtractionService(options.sceneExtraction ?? null, {
      savedBinding: roleId => bindings.roleSceneAssistant(roleId),
      roleAccess,
      bindings,
      modelFactory,
      now: this.now,
      canStart: roleId => !state.closed && (activity?.canStart(roleId) ?? true),
      isUnderMaintenance: isResourceUnderMaintenance,
      claimModelCall: this.claimModelCall,
      checkCredential: binding => { if (usesHttpModel) resolveModelCredential(binding); },
      onModelCallFinished,
      onIdle: (roleId, executionId) => this.scheduler.confirmStopIfIdle(roleId, executionId),
      onSettled: (roleId, windowId) => {
        if (state.closed || activity?.canStart(roleId) === false) return;
        try {
          stageVerifier.resumeWindow(roleId, windowId);
        } finally {
          this.context.autoScenes?.dispatchAutomatic(roleId, windowId);
        }
      },
    });
    const promptDeps = {
      now: this.now,
      timeZone: this.timeZone,
      memory: this.memory,
      maxToolRounds,
    };
    const context: ConversationContext = {
      streamWake: options.streamWake,
      state,
      ...promptDeps,
      prompt: new ConversationPromptBuilder({ ...promptDeps, autoRecallLimit, cardExtension: options.cardExtension }),
      appStore,
      roleAccess,
      bindings,
      appRoot: this.appRoot,
      batchDelayMs,
      createTurnEngine: options.createTurnEngine ?? createNodeEngine,
      toolForegroundWaitMs,
      modelFactory,
      usesHttpModel,
      segmentAnnotation,
      sceneExtraction,
      memoryRuntime,
      autonomy,
      activity,
      isResourceUnderMaintenance,
      hasExternalWork: roleId => sceneExtraction?.isBusy(roleId) === true || hasExternalWork(roleId),
      foregroundGuards: options.foregroundGuards,
      adminServices,
      ...(options.outbound ? { outbound: options.outbound } : {}),
      onModelCallFinished,
      onFeedChange,
      inputStates: this.inputStates,
      exchanges: this.exchanges,
      batchDelivery: this.batchDelivery,
      reflection: this.reflection,
      resolveModelCredential,
      tokenCountCache: new StaticTokenCountCache(),
      windowCycle: options.windowCycle,
      windowSummaryCompactor: options.windowSummaryCompactor,
      autoScenes: null,
      mobileAuthorization: null,
      attachments: null,
      stageVerifier,
      // 执行与调度相互调用。构造时只登记回调，开始工作后再访问同一组实例。
      runner: {
        runExecution: input => this.runner.runExecution(input),
        releaseTaskResources: (roleId, taskId) => this.runner.releaseTaskResources(roleId, taskId),
        afterTaskFinished: (roleId, taskId) => this.runner.afterTaskFinished(roleId, taskId),
        handleBackgroundToolSettled: settlement => this.runner.handleBackgroundToolSettled(settlement),
      },
      scheduler: {
        runTurn: (...args) => this.scheduler.runTurn(...args),
        grantTaskResources: (storage, roleId, taskId) => this.scheduler.grantTaskResources(storage, roleId, taskId),
        closeTaskCatalog: taskId => this.scheduler.closeTaskCatalog(taskId),
        closeTaskCatalogAfterSettled: taskId => this.scheduler.closeTaskCatalogAfterSettled(taskId),
        confirmStopIfIdle: (roleId, executionId) => this.scheduler.confirmStopIfIdle(roleId, executionId),
        notifyExternalIdle: (roleId, executionId) => this.scheduler.notifyExternalIdle(roleId, executionId),
        queueTaskContinuation: (roleId, continuation) => this.scheduler.queueTaskContinuation(roleId, continuation),
        removePendingContinuation: (roleId, taskId) => this.scheduler.removePendingContinuation(roleId, taskId),
        registerFirstActivation: roleId => this.scheduler.registerFirstActivation(roleId),
        armWakeTimer: (roleId, options) => this.scheduler.armWakeTimer(roleId, options),
      },
      schedule: roleId => this.scheduler.schedule(roleId),
      withConversationStore: (roleId, action) => {
        const lease = this.roleAccess.borrow(roleId);
        try {
          return action(new ConversationStore(lease.storage.business.db, roleId, this.timeZone));
        } finally {
          lease.release();
        }
      },
      queueSegmentAnnotation: input => this.queueSegmentAnnotation(input),
      scheduleWindowCompaction: plan => this.scheduleWindowCompaction(plan),
    };
    this.state = state;
    this.context = context;
    this.streams = new ConversationStreamHub(context);
    this.runner = new ConversationExecutionRunner(context);
    this.scheduler = new ConversationScheduler(context);
    this.recovery = new ConversationRecovery(context);
  }

  runRoomActor(input: import("./room-actor.js").RoomActorInput) { return runRoomActor(this.context,input); }

  setRoomTaskScheduler(resume: NonNullable<ConversationScheduler["resumeRoomTask"]>): void {
    this.scheduler.resumeRoomTask = resume;
  }

  setMobileAuthorization(check: NonNullable<ConversationContext["mobileAuthorization"]>): void {
    this.context.mobileAuthorization = check;
  }

  setMobileCognition(authority: NonNullable<ConversationContext["mobileCognition"]>) {
    this.context.mobileCognition = authority;
  }

  setMobileCallContext(read: (owner: string) => string): void {
    this.context.mobileCallContext = read;
  }

  reviewAfterCall(roleId: string) { this.scheduler.reviewAfterCall(roleId); }

  /** 手机不能借用桌面暂停任务保留的模型。此检查只在首次写入前执行。 */
  assertMobileModel(roleId: string) {
    if (!this.context.bindings.hasChatBinding(roleId)) {
      throw new AppError(409, "MOBILE_MODEL_UNAVAILABLE", "请先在电脑上为角色启用对话模型");
    }
    return true;
  }

  /** 手机提交已在角色库落盘。只唤醒调度，不中断在途执行，也不解除桌面失败阻塞。 */
  notifyMobileMessage(roleId: string, windowId: string): void {
    if (this.state.closed || this.state.running.has(roleId)) return;
    if (this.context.withConversationStore(roleId, store => store.pendingBatch(windowId, true))) {
      this.scheduler.schedule(roleId);
    }
  }

  setSceneImageService(service: import("../media/scene-image-service.js").SceneImageService): void {
    this.context.autoScenes = service;
  }

  /** DL-232：在装配用户消息时读取本轮图片附件；未注入时只保留附件文字事实。 */
  setAttachmentService(
    service: import("./message-attachment-service.js").MessageAttachmentService,
  ): void {
    this.context.attachments = service;
  }

  submitMessage(
    roleId: string,
    windowId: string,
    input: SubmitMessageInput,
  ): SubmitConversationResult {
    if (input.submissionId.startsWith(MOBILE_SUBMISSION_PREFIX)) {
      throw new AppError(400, "SUBMISSION_ID_RESERVED", "消息提交编号使用了保留前缀");
    }
    // DL-208：带提问消息编号时，答复写入与本次等待结算在同一事务内完成；
    // 校验失败整体回滚，普通发送路径（无 replyToMessageId）保持原行为。
    const replyToMessageId = input.replyToMessageId;
    const result = this.roleAccess.withStore(roleId, (storage) => {
      const now = this.now().toISOString();
      // 消息存储在写入新原话的同一事务中取消未领取续写，覆盖所有提交入口。
      if (replyToMessageId === undefined) return storage.business.submitMessage(roleId,windowId,input,now);
      const db = storage.business.db;
      return db.transaction(() => {
        const submitted = storage.business.submitMessage(
          roleId,
          windowId,
          input,
          now,
        );
        const settled = new TaskReplyRequests(db, roleId).settleByMessage({
          anchorMessageId: replyToMessageId,
          replyMessageId: submitted.message.messageId,
          windowId,
          now,
        });
        if (settled === null) {
          throw new AppError(
            409,
            "TASK_REPLY_NOT_PENDING",
            "这条提问已处理或对应任务已不再等待，本次答复未保存",
            { replyToMessageId },
          );
        }
        return submitted;
      })();
    });
    if (result.duplicate) {
      // 只有队首批次的重投可解除阻塞，避免旧提交或后续批次误触发重试。
      const key = windowKey(roleId, windowId);
      if (this.state.blockedWindows.has(key) && this.context.withConversationStore(roleId, store =>
        store.isInFirstPendingBatch(windowId, result.message.messageId))) {
        this.state.blockedWindows.delete(key);
      }
      const reason = this.scheduler.roleWaitReason(roleId, windowId);
      const decisionScheduled =
        reason === null ? this.scheduler.schedule(roleId) : false;
      return {
        ...result,
        decisionScheduled,
        waitReason: decisionScheduled ? null : (reason ?? "QUEUE_PENDING"),
      };
    }
    this.state.blockedWindows.delete(windowKey(roleId, windowId));
    this.reflection.noteDirectChatActivity(roleId);
    this.scheduler.supersedeWindow(roleId, windowId);
    const decisionScheduled = this.scheduler.schedule(roleId);
    return {
      ...result,
      decisionScheduled,
      waitReason: decisionScheduled
        ? null
        : (this.scheduler.roleWaitReason(roleId, windowId) ?? "QUEUE_PENDING"),
    };
  }

  /**
   * DL-204：按消息编号编辑当前直接窗口最新轮的用户消息。
   *
   * 只改文字与更新时间，不触发重新生成；轮次身份、提交标识与哈希保持不变。
   */
  editLatestUserMessage(
    roleId: string,
    windowId: string,
    messageId: string,
    content: string,
  ): LatestMessageEditResponse {
    const now = this.now().toISOString();
    this.prepareEditCleanup(roleId, windowId, messageId, content);
    const result: EditLatestUserMessageResult = this.roleAccess.withStore(
      roleId,
      (storage) => {
        const db = storage.business.db;
        const store = new ConversationStore(db, roleId, this.timeZone);
        return new LatestMessageOperations(
          db,
          roleId,this.timeZone,
        ).editLatestUserMessage({
          messageId,
          content,
          windowId,
          now,
          onMutated: (signal) =>
            this.applyTurnMutation(db, store, windowId, signal, now),
        });
      },
    );
    this.context.memoryRuntime?.kick(roleId);
    return {
      message: result.message,
      previousContent: result.previousContent,
      round: latestRoundSnapshot(result.round),
    };
  }

  /**
   * DL-204：按消息编号软删除当前直接窗口最新轮的消息。
   *
   * 用户消息与助手回复各自独立，不连带删除另一侧；不物理清理、不复用 sequence。
   */
  softDeleteLatestMessage(
    roleId: string,
    windowId: string,
    messageId: string,
  ): LatestMessageDeleteResponse {
    const now = this.now().toISOString();
    this.prepareDeleteCleanup(roleId, windowId, messageId);
    const result: SoftDeleteLatestMessageResult = this.roleAccess.withStore(
      roleId,
      (storage) => {
        const db = storage.business.db;
        const window = storage.business.getWindow(roleId, windowId);
        const store = new ConversationStore(db, roleId, this.timeZone);
        return new LatestMessageOperations(
          db,
          roleId,
        ).softDeleteLatestMessage({
          messageId,
          windowId,
          now,
          onMutated: (signal) => {
            this.applyTurnMutation(db, store, windowId, signal, now);
            // DL-210/DL-204：助手回复真正被软删除时，账本回退到上一条有效快照，
            // 并保留当前用户锁定区。用户消息删除不影响场景账本。
            if (signal.operation !== "delete") {
              return;
            }
            const target = db
              .prepare(
                "SELECT sender FROM messages WHERE message_id = ? AND window_id = ?",
              )
              .get(signal.messageId, windowId) as
              | { sender: string }
              | undefined;
            if (target?.sender === "assistant") {
              const role = storage.business.getRole(roleId);
              const stageCardSet = readStageCardSetFromPayload(role.definition.payload);
              new SceneLedgerStore(db, roleId).rollbackToLatestActiveMessage(
                windowId,
                window.dialogueMode,
                now,
                stageCardSet?.defaultStageId,
              );
            }
          },
        });
      },
    );
    this.context.memoryRuntime?.kick(roleId);
    return {
      message: result.message,
      alreadyDeleted: result.alreadyDeleted,
      round: latestRoundSnapshot(result.round),
    };
  }

  /**
   * DL-204：按消息编号重新生成当前直接窗口的最后一轮回复。
   *
   * 复用本轮已保存（可能已编辑）的真实用户消息，不写入新用户气泡；
   * 校验与入队由 {@link LatestMessageOperations.prepareRegenerateLatestRound}
   * 在同一短事务内完成，随后沿用既有调度领取。原回复在失败时恢复，
   * 成功时由执行终态结算为软删除。
   */
  regenerateLatestReply(
    roleId: string,
    windowId: string,
    messageId: string,
  ): LatestMessageRegenerateResponse {
    const now = this.now().toISOString();
    this.prepareRegenerateCleanup(roleId, windowId, messageId);
    const prepared = this.roleAccess.withStore(roleId, (storage) => {
      const db = storage.business.db;
      const window = storage.business.getWindow(roleId, windowId);
      const store = new ConversationStore(db, roleId, this.timeZone);
      return new LatestMessageOperations(
        db,
        roleId,
      ).prepareRegenerateLatestRound({
        messageId,
        windowId,
        now,
        onMutated: (signal) => {
          this.applyTurnMutation(db, store, windowId, signal, now);
          // DL-210/DL-204：原回复进入重新生成后，账本先回退到上一轮有效快照，
          // 保证重新生成时模型看到的是被作废回复之前的状态；userLocked 保留。
          if (signal.operation === "regenerate") {
            const role = storage.business.getRole(roleId);
            const stageCardSet = readStageCardSetFromPayload(role.definition.payload);
            new SceneLedgerStore(db, roleId).rollbackToLatestActiveMessage(
              windowId,
              window.dialogueMode,
              now,
              stageCardSet?.defaultStageId,
            );
          }
        },
      });
    });
    this.context.memoryRuntime?.kick(roleId);
    this.state.blockedWindows.delete(windowKey(roleId, windowId));
    const reason = this.scheduler.roleWaitReason(roleId, windowId);
    const decisionScheduled =
      reason === null ? this.scheduler.schedule(roleId) : false;
    return {
      round: latestRoundSnapshot(prepared.round),
      regenerating: true,
      decisionScheduled,
      waitReason: decisionScheduled ? null : (reason ?? "QUEUE_PENDING"),
    };
  }

  /**
   * DL-204：按消息编号重派当前失败目标。
   *
   * 直接重调度已保存的消息，不再次提交，因此不会被编辑后的正文与原
   * submission hash 比较拦住；旧客户端仍可携带 executionId 防止过期点击。
   */
  retryFailedReply(
    roleId: string,
    windowId: string,
    messageId: string,
    executionId?: string,
  ): SubmitConversationResult {
    const message = this.roleAccess.withStore(roleId, (storage) => {
      const store = new ConversationStore(
        storage.business.db,
        roleId,
        this.timeZone,
      );
      // 先按窗口归属读取目标，跨窗口点击继续返回 MESSAGE_NOT_FOUND。
      const { message } = store.getMessageDetail(windowId, messageId);
      const failed = store.getFailedReply(windowId, true);
      if (
        failed === null ||
        failed.messageId !== messageId ||
        (executionId !== undefined && failed.executionId !== executionId)
      ) {
        throw new AppError(
          409,
          "REPLY_RETRY_STALE",
          "这条消息的处理状态已更新，请查看最新回复。",
        );
      }
      // 已软删除的末轮消息不再具备重试目标；读取过滤留给后续批次，
      // 这里只阻止把 tombstone 重新唤醒成一条新回复。
      const round = new LatestMessageOperations(
        storage.business.db,
        roleId,
      ).resolveLatestRound(messageId, windowId);
      if (round.target.deletedAt !== null) {
        throw new AppError(
          409,
          "REPLY_RETRY_STALE",
          "这条消息的处理状态已更新，请查看最新回复。",
        );
      }
      store.reopenDeliveredReply(failed.executionId, windowId);
      return message;
    });
    // 与已接收消息的重试一致：解除窗口阻塞后按当前角色与模型状态重新调度。
    this.state.blockedWindows.delete(windowKey(roleId, windowId));
    const reason = this.scheduler.roleWaitReason(roleId, windowId);
    const decisionScheduled =
      reason === null ? this.scheduler.schedule(roleId) : false;
    return {
      message,
      duplicate: true,
      decisionScheduled,
      waitReason: decisionScheduled
        ? null
        : (reason ?? "QUEUE_PENDING"),
    };
  }

  /** 角色已停止时仍能确认原提交是否入库。 */
  findSubmittedMessage(
    roleId: string,
    windowId: string,
    submissionId: string,
  ): MessageRecord | null {
    return this.roleAccess.withStore(roleId, (storage) =>
      storage.business.findMessageBySubmission(windowId, submissionId),
    );
  }

  /** 按提交标识找回已接收的故事续写意图（活动停止后仍可确认）。 */
  findSubmittedStoryIntent(
    roleId: string,
    windowId: string,
    submissionId: string,
  ): StoryContinueIntentRecord | null {
    return this.context.withConversationStore(roleId, (store) =>
      store.findStoryContinueIntent(windowId, submissionId),
    );
  }

  /**
   * 故事自动推进入口守卫：窗口须属于该角色、处于故事模式且已开启自动推进。
   * 角色活动门禁由 HTTP 路由在真正新建意图前调用，已存在意图的重试可跳过。
   */
  assertCanStoryContinue(roleId: string, windowId: string): void {
    const window = this.roleAccess.withStore(roleId, (storage) =>
      storage.business.getWindow(roleId, windowId),
    );
    // 内部自主窗口不属于用户直接对话，即使历史数据里带着故事标记也不允许手动推进。
    if (window.source.trim() === INTERNAL_WINDOW_SOURCE) {
      throw new WindowSourceReservedError(window.source);
    }
    if (window.dialogueMode !== "story") {
      throw new StoryModeRequiredError(windowId);
    }
    if (!window.storyAutoContinue) {
      throw new StoryAutoContinueDisabledError(windowId);
    }
  }

  /**
   * DL-210：该窗口是否仍在生成回复。
   *
   * 同时检查内存中的前台执行与业务库 `executions.status = 'running'`，
   * 覆盖进程刚重启、内存状态尚未重建但数据库仍有在途执行的场景。
   */
  isWindowBusy(
    roleId: string,
    windowId: string,
    storage?: RoleStorage,
  ): boolean {
    const running = this.state.running.get(roleId);
    if (
      running !== undefined &&
      !running.superseded &&
      running.windowId === windowId
    ) {
      return true;
    }
    const query = (target: RoleStorage): boolean =>
      target.business.db
        .prepare(
          "SELECT 1 AS found FROM executions WHERE role_id = ? AND window_id = ? AND status = 'running' LIMIT 1",
        )
        .get(roleId, windowId) !== undefined;
    return storage === undefined
      ? this.roleAccess.withStore(roleId, query)
      : query(storage);
  }

  /** 读取窗口场景账本与预设可见配置；内部自主窗口不属于直接对话，拒绝访问。 */
  getWindowSceneState(
    roleId: string,
    windowId: string,
  ): WindowSceneStateView {
    return this.roleAccess.withStore(roleId, (storage) => {
      const window = storage.business.getWindow(roleId, windowId);
      this.assertDirectWindow(window);
      const ledger = new SceneLedgerStore(storage.business.db, roleId);
      const record = ledger.getWindowState(windowId, window.dialogueMode);
      const resolved = resolveEffectiveRolePreset(
        new RoleDialoguePresetStore(storage.business.db, roleId).getConfig(),
      );
      const stageCardSet = readStageCardSetFromPayload(
        storage.business.getRole(roleId).definition.payload,
      );
      return windowSceneStateView(
        roleId,
        window,
        record,
        this.isWindowBusy(roleId, windowId, storage),
        resolved,
        ledger.hasInvalidPatch(windowId, record.lastMessageId),
        stageCardSet,
        ledger.projectCurrent(windowId, record).uncertainKeys,
      );
    });
  }

  /**
   * 整体保存窗口场景账本（含用户锁定区），支持乐观锁版本。
   * 生成中拒绝修改，避免与流式回复的补丁合并互相覆盖。
   */
  updateWindowSceneState(
    roleId: string,
    windowId: string,
    input: { state: WindowSceneState; expectedVersion?: number },
  ): WindowSceneStateView {
    return this.roleAccess.withStore(roleId, (storage) => {
      const window = storage.business.getWindow(roleId, windowId);
      this.assertDirectWindow(window);
      if (this.isWindowBusy(roleId, windowId, storage)) {
        throw new AppError(
          409,
          "WINDOW_GENERATING",
          "当前窗口正在生成回复，请稍后再修改场景账本",
          { roleId, windowId },
        );
      }
      const ledger = new SceneLedgerStore(storage.business.db, roleId);
      const record = ledger.saveWindowState({
        windowId,
        state: input.state,
        userEdit: true,
        ...(input.expectedVersion === undefined
          ? {}
          : { expectedVersion: input.expectedVersion }),
        now: this.now().toISOString(),
      });
      this.stageVerifier.abortWindowReview(roleId, windowId);
      const resolved = resolveEffectiveRolePreset(
        new RoleDialoguePresetStore(storage.business.db, roleId).getConfig(),
      );
      const stageCardSet = readStageCardSetFromPayload(
        storage.business.getRole(roleId).definition.payload,
      );
      return windowSceneStateView(
        roleId,
        window,
        record,
        false,
        resolved,
        ledger.hasInvalidPatch(windowId, record.lastMessageId),
        stageCardSet,
        ledger.projectCurrent(windowId, record).uncertainKeys,
      );
    });
  }

  /** 重置窗口场景账本；默认保留用户锁定区，生成中同样拒绝。 */
  resetWindowSceneState(
    roleId: string,
    windowId: string,
    input?: { preserveUserLocked?: boolean },
  ): WindowSceneStateView {
    return this.roleAccess.withStore(roleId, (storage) => {
      const window = storage.business.getWindow(roleId, windowId);
      this.assertDirectWindow(window);
      if (this.isWindowBusy(roleId, windowId, storage)) {
        throw new AppError(
          409,
          "WINDOW_GENERATING",
          "当前窗口正在生成回复，请稍后再重置场景账本",
          { roleId, windowId },
        );
      }
      const stageCardSet = readStageCardSetFromPayload(
        storage.business.getRole(roleId).definition.payload,
      );
      const record = new SceneLedgerStore(
        storage.business.db,
        roleId,
      ).resetWindowState({
        windowId,
        dialogueMode: window.dialogueMode,
        preserveUserLocked: input?.preserveUserLocked ?? true,
        defaultStageId: stageCardSet?.defaultStageId ?? null,
        now: this.now().toISOString(),
      });
      this.stageVerifier.abortWindowReview(roleId, windowId);
      const resolved = resolveEffectiveRolePreset(
        new RoleDialoguePresetStore(storage.business.db, roleId).getConfig(),
      );
      return windowSceneStateView(
        roleId,
        window,
        record,
        false,
        resolved,
        false,
        stageCardSet,
      );
    });
  }

  /**
   * 账本事务校验版本并使旧候选失效，成功后再中止在途请求。过期的手动操作不会取消有效复核。
   */
  setWindowStage(
    roleId: string,
    windowId: string,
    input: { stageId: string; stageLocked?: boolean; expectedVersion?: number },
  ): WindowSceneStateView {
    return this.roleAccess.withStore(roleId, (storage) => {
      const window = storage.business.getWindow(roleId, windowId);
      this.assertDirectWindow(window);
      if (this.isWindowBusy(roleId, windowId, storage)) {
        throw new AppError(
          409,
          "WINDOW_GENERATING",
          "当前窗口正在生成回复，请稍后再切换阶段",
          { roleId, windowId },
        );
      }
      const role = storage.business.getRole(roleId);
      const stageCardSet = readStageCardSetFromPayload(role.definition.payload);
      if (stageCardSet === null) {
        throw new AppError(
          400,
          "STAGE_CARD_NOT_CONFIGURED",
          "当前角色未配置多阶段角色卡",
          { roleId, windowId },
        );
      }
      if (!stageCardSet.stages.some((stage) => stage.stageId === input.stageId)) {
        throw new AppError(
          400,
          "INVALID_STAGE_ID",
          `阶段不存在：${input.stageId}`,
          { roleId, windowId, stageId: input.stageId },
        );
      }
      const ledger = new SceneLedgerStore(storage.business.db, roleId);
      const record = ledger.setWindowStage({
        windowId,
        dialogueMode: window.dialogueMode,
        currentStageId: input.stageId,
        ...(input.stageLocked === undefined ? {} : { stageLocked: input.stageLocked }),
        lastTransitionMessageId: null,
        ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
        now: this.now().toISOString(),
      });
      this.stageVerifier.abortWindowReview(roleId, windowId);
      const resolved = resolveEffectiveRolePreset(
        new RoleDialoguePresetStore(storage.business.db, roleId).getConfig(),
      );
      return windowSceneStateView(
        roleId,
        window,
        record,
        false,
        resolved,
        ledger.hasInvalidPatch(windowId, record.lastMessageId),
        stageCardSet,
        ledger.projectCurrent(windowId, record).uncertainKeys,
      );
    });
  }

  /**
   * 在首条真实用户消息或故事自动推进前，设置/切换当前直接窗口的开场白；
   * 写入 `is_opening=1` 助手消息与句段，但不登记 `evidence_records`。
   */
  putWindowOpeningGreeting(
    roleId: string,
    windowId: string,
    input: { greetingId?: string; content?: string; stageId?: string },
  ): {
    message: MessageRecord;
    segments: ReturnType<ConversationStore["replaceOpeningGreeting"]>["segments"];
    sceneState: WindowSceneStateView;
  } {
    const out = this.roleAccess.withStore(roleId, (storage) => {
      const window = storage.business.getWindow(roleId, windowId);
      this.assertDirectWindow(window);
      const role = storage.business.getRole(roleId);
      const stageCardSet = readStageCardSetFromPayload(role.definition.payload);
      let rawContent: string | undefined;
      let targetStageId: string | undefined = input.stageId;
      const db = storage.business.db;
      const now = this.now().toISOString();
      const activeProgression = new SceneLedgerStore(db, roleId).getWindowState(windowId, window.dialogueMode).state.progression;
      if (input.greetingId !== undefined) {
        const matched = stageCardSet?.greetings.find((g) => g.id === input.greetingId);
        if (!matched) {
          throw new AppError(
            404,
            "OPENING_GREETING_NOT_FOUND",
            `未找到开场白：${input.greetingId}`,
            { roleId, windowId, greetingId: input.greetingId },
          );
        }
        rawContent = input.content ?? matched.content;
        targetStageId ??= matched.stageId ?? stageCardSet?.defaultStageId;
        if (matched.stageId !== undefined && targetStageId !== matched.stageId) {
          throw new AppError(400, "OPENING_GREETING_STAGE_MISMATCH", "所选开场白属于其他阶段，请选择对应的阶段。");
        }
      } else if (input.content !== undefined && input.content.trim().length > 0) {
        rawContent = input.content;
        targetStageId ??= stageCardSet ? resolveActiveStage(stageCardSet, activeProgression).stageId : undefined;
      } else {
        throw new AppError(
          400,
          "OPENING_CONTENT_REQUIRED",
          "请提供开场白内容或选择预设开场白",
          { roleId, windowId },
        );
      }

      if (targetStageId !== undefined) {
        if (
          stageCardSet === null ||
          !stageCardSet.stages.some((stage) => stage.stageId === targetStageId)
        ) {
          throw new AppError(
            400,
            "INVALID_STAGE_ID",
            `阶段不存在：${targetStageId}`,
            { roleId, windowId, stageId: targetStageId },
          );
        }
      }

      const renderedContent = resolveActiveRoleCardProjection({
        userCallName: this.roleAccess.userProfile(roleId, role.definition.payload.userCallName).userCallName,
        definition: role.definition,
        displayName: role.displayName,
        ...localDateTimeLabelFromIso(now, this.timeZone),
      }).renderText(rawContent);
      if (renderedContent.trim().length === 0) {
        throw new AppError(
          400,
          "OPENING_CONTENT_REQUIRED",
          "开场白渲染后内容不能为空",
          { roleId, windowId },
        );
      }

      const store = new ConversationStore(db, roleId, this.timeZone);
      const replaced = store.replaceOpeningGreeting({
        windowId,
        content: renderedContent,
        dialogueMode: window.dialogueMode,
        ...(targetStageId === undefined ? {} : { stageId: targetStageId }),
        now,
        onDeletedOpening: (signal) => {
          this.applyTurnMutation(
            db,
            store,
            windowId,
            {
              operation: "delete",
              messageId: signal.messageId,
              executionId: signal.executionId,
              sequence: signal.sequence,
            },
            now,
          );
        },
      });
      const resolved = resolveEffectiveRolePreset(
        new RoleDialoguePresetStore(db, roleId).getConfig(),
      );
      const sceneState = windowSceneStateView(
        roleId,
        window,
        replaced.sceneRecord,
        false,
        resolved,
        false,
        stageCardSet,
      );
      return {
        message: replaced.message,
        segments: replaced.segments,
        sceneState,
        deletedOpeningIds: replaced.deletedOpeningIds,
      };
    });

    this.stageVerifier.cancelWindow(roleId, windowId);
    this.stopWindowCompaction(roleId, windowId);
    const scenes = this.context.autoScenes;
    if (scenes !== null && out.deletedOpeningIds.length > 0) {
      for (const messageId of out.deletedOpeningIds) {
        void scenes.cancelForMessage(roleId, windowId, messageId).catch(() => undefined);
      }
    }
    return { message: out.message, segments: out.segments, sceneState: out.sceneState };
  }

  isStageVerificationBusy(roleId: string): boolean {
    return this.stageVerifier.isBusy(roleId);
  }

  cancelRoleStageVerifications(roleId: string): void {
    this.stageVerifier.cancelRole(roleId);
  }

  cancelRoleSceneExtraction(roleId: string): void {
    this.context.sceneExtraction?.cancelRole(roleId);
  }

  async disposeRoleStageVerifications(roleId: string): Promise<void> {
    await this.stageVerifier.disposeRole(roleId);
  }

  private assertDirectWindow(window: WindowRecord): void {
    if (window.source.trim() === INTERNAL_WINDOW_SOURCE) {
      throw new WindowSourceReservedError(window.source);
    }
  }

  /**
   * 提交一次无用户消息的故事自动推进（DL-203）。
   * 以 `submissionId` 幂等；不写入用户消息行，只持久化播放意图并交给统一调度领取。
   */
  submitStoryContinue(
    roleId: string,
    windowId: string,
    input: { submissionId: string },
  ): SubmitStoryContinueResult {
    const existing = this.findSubmittedStoryIntent(
      roleId,
      windowId,
      input.submissionId,
    );
    if (existing === null) {
      this.assertCanStoryContinue(roleId, windowId);
    }
    const created = this.context.withConversationStore(roleId, (store) =>
      store.createStoryContinueIntent({
        windowId,
        submissionId: input.submissionId,
        now: this.now().toISOString(),
      }),
    );
    let decisionScheduled = false;
    if (created.intent.status === "pending") {
      this.state.blockedWindows.delete(windowKey(roleId, windowId));
      decisionScheduled = this.scheduler.schedule(roleId);
    }
    const intent =
      this.findSubmittedStoryIntent(roleId, windowId, input.submissionId) ??
      created.intent;
    const waitReason =
      intent.status !== "pending" || decisionScheduled
        ? null
        : (this.scheduler.storyWaitReason(roleId, windowId) ?? "QUEUE_PENDING");
    return {
      intent,
      duplicate: created.duplicate,
      decisionScheduled,
      waitReason,
    };
  }

  /** 回复落库后异步标注句段表情；正文与句段事件不等待标注完成。 */
  queueSegmentAnnotation(input: QueueSegmentAnnotationInput): void {
    if (this.state.closed) {
      return;
    }
    const controller = new AbortController();
    const waitController = new AbortController();
    this.state.annotationControllers.add(controller);
    const waits =
      this.state.annotationWaitControllers.get(input.roleId) ??
      new Set<AbortController>();
    waits.add(waitController);
    this.state.annotationWaitControllers.set(input.roleId, waits);
    let task: Promise<void>;
    task = this.context.segmentAnnotation
      .annotate({
        roleId: input.roleId,
        windowId: input.windowId,
        messageId: input.messageId,
        executionId: input.executionId,
        ...(input.outfitId === undefined ? {} : { outfitId: input.outfitId }),
        signal: controller.signal,
        waitSignal: waitController.signal,
      })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.state.annotationControllers.delete(controller);
        const remainingWaits = this.state.annotationWaitControllers.get(input.roleId);
        if (remainingWaits !== undefined) {
          remainingWaits.delete(waitController);
          if (remainingWaits.size === 0) {
            this.state.annotationWaitControllers.delete(input.roleId);
          }
        }
        const tasks = this.state.segmentAnnotations.get(input.roleId);
        if (tasks !== undefined) {
          tasks.delete(task);
          if (tasks.size === 0) {
            this.state.segmentAnnotations.delete(input.roleId);
          }
        }
        void this.context.schedule(input.roleId);
      });
    const tasks =
      this.state.segmentAnnotations.get(input.roleId) ?? new Set<Promise<void>>();
    tasks.add(task);
    this.state.segmentAnnotations.set(input.roleId, tasks);
  }

  /**
   * 删除角色前取消尚未领取的标注等待；已经发出的标注继续按原调用结算
   * （283 §13 R03）。
   */
  /** 语音首句触发合成时若对应回复正在进行后台句段标注，短暂等待其落库后读取情绪指令。 */
  awaitMessageAnnotation(
    messageId: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.context.segmentAnnotation.awaitMessage(messageId, timeoutMs, signal);
  }

  cancelQueuedAnnotations(roleId: string): void {
    const waits = this.state.annotationWaitControllers.get(roleId);
    if (waits === undefined) {
      return;
    }
    for (const controller of waits) {
      controller.abort();
    }
  }

  updateInputState(input: {
    roleId: string;
    windowId: string;
    clientId: string;
    typing: boolean;
  }): { state: Record<string, unknown> | null } {
    this.roleAccess.withStore(input.roleId, (storage) =>
      storage.business.getWindow(input.roleId, input.windowId),
    );
    const state = this.inputStates.update(input);
    if (input.typing) {
      this.reflection.noteDirectChatActivity(input.roleId);
      this.scheduler.armWakeTimer(input.roleId);
    } else {
      this.context.schedule(input.roleId);
    }
    return { state: state === null ? null : { ...state } };
  }

  /** DL-224：记忆整理批次消化新证据后，通知自主反思调度并在需要时重挂计时器。 */
  notifyMemoryFormed(roleId: string, input: { immediate: boolean; formationKey?:string; sourceIds?:string[] }): void {
    if (this.state.closed) {
      return;
    }
    this.reflection.notifyMemoryFormed(roleId, input);
    if (input.immediate) {
      this.scheduler.schedule(roleId);
    } else {
      this.scheduler.armWakeTimer(roleId);
    }
  }

  clearInputState(input: {
    roleId: string;
    windowId: string;
    clientId: string;
  }): { cleared: boolean } {
    this.roleAccess.withStore(input.roleId, (storage) =>
      storage.business.getWindow(input.roleId, input.windowId),
    );
    this.inputStates.clearClient(input.roleId, input.windowId, input.clientId);
    this.context.schedule(input.roleId);
    return { cleared: true };
  }

  getExecution(
    roleId: string,
    executionId: string,
  ): ConversationExecutionDetail {
    return this.context.withConversationStore(roleId, (store) =>
      store.getExecutionDetail(executionId),
    );
  }

  runMemoryPending(roleId: string): Promise<void> {
    if (this.context.memoryRuntime === null) {
      return Promise.resolve();
    }
    return this.context.memoryRuntime.runPending(roleId);
  }

  listTasks(roleId: string): TaskRecord[] {
    return this.roleAccess.withStore(roleId, (storage) => {
      const requests = new TaskReplyRequests(storage.business.db, roleId);
      return storage.business
        .listTasks(roleId)
        .map((task) => withAwaitingReply(requests, task));
    });
  }

  getTask(roleId: string, taskId: string): TaskRecord {
    return this.roleAccess.withStore(roleId, (storage) => {
      const requests = new TaskReplyRequests(storage.business.db, roleId);
      return withAwaitingReply(
        requests,
        storage.business.getTask(roleId, taskId),
      );
    });
  }

  finishTask(input: {
    roleId: string;
    taskId: string;
    status: "completed" | "failed";
    endReason: string;
  }): TaskRecord {
    return this.runner.finishTask(input);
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
    return this.runner.cancelTask(input);
  }

  waitForIdle(roleId: string, timeoutMs = 15_000): Promise<void> {
    return this.scheduler.waitForIdle(roleId, timeoutMs);
  }

  /**
   * 删除角色前确认没有前台执行、后台工具、差分标注或待续行。
   * 与 isIdle 不同，不把「已领取但被停止搁置的待处理窗口」算作在途。
   */
  waitForQuiescent(roleId: string, timeoutMs = 15_000): Promise<void> {
    return this.scheduler.waitForQuiescent(roleId, timeoutMs);
  }

  /** 关闭该角色的事件流：删除角色目录前释放角色库句柄。 */
  closeStreams(roleId: string): void {
    this.streams.closeStreams(roleId);
  }

  /** 清掉该角色的定时器、待续行、输入状态与工具目录；角色索引移除前调用。 */
  async disposeRole(roleId: string): Promise<void> {
    this.streams.closeStreams(roleId);
    const timer = this.state.wakeTimers.get(roleId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.state.wakeTimers.delete(roleId);
    }
    this.state.dueWakeChecks.delete(roleId);
    this.scheduler.clearFirstActivationCredentialRetry(roleId);
    this.state.pendingContinuations.delete(roleId);
    this.state.backgroundToolsByRole.delete(roleId);
    this.state.segmentAnnotations.delete(roleId);
    const waits = this.state.annotationWaitControllers.get(roleId);
    if (waits !== undefined) {
      for (const controller of waits) controller.abort();
      this.state.annotationWaitControllers.delete(roleId);
    }
    for (const key of [...this.state.blockedWindows]) {
      if (key.startsWith(`${roleId}\u0000`)) {
        this.state.blockedWindows.delete(key);
      }
    }
    this.inputStates.clearRole(roleId);
    this.reflection.clearRole(roleId);
    await this.stageVerifier.disposeRole(roleId);
    const compactions = [...this.state.windowCompactions.entries()].filter(
      ([, entry]) => entry.roleId === roleId,
    );
    for (const [key, entry] of compactions) {
      entry.controller.abort();
      await entry.promise.catch(() => undefined);
      if (this.state.windowCompactions.get(key) === entry) {
        this.state.windowCompactions.delete(key);
      }
    }
    const catalogs = [...this.state.taskCatalogs.entries()].filter(
      ([, entry]) => entry.roleId === roleId,
    );
    for (const [taskId, entry] of catalogs) {
      this.state.taskCatalogs.delete(taskId);
      this.state.catalogClosePending.delete(taskId);
      await entry.catalog.close();
    }
  }

  /** 等待指定角色（或全部角色）当前在途的窗口滚动摘要整理收尾；供测试与关闭收口使用。 */
  async waitForWindowCompactions(roleId?: string): Promise<void> {
    const tasks = [...this.state.windowCompactions.values()]
      .filter((entry) => roleId === undefined || entry.roleId === roleId)
      .map((entry) => entry.promise);
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /** 按窗口去重调度 30+n 滚动历史摘要整理；失败或未覆盖全部待移出历史时保留旧周期。 */
  private scheduleWindowCompaction(plan: ProposedWindowCompaction): void {
    if (this.state.closed) return;
    if (this.context.activity !== null && !this.context.activity.canStart(plan.roleId)) {
      return;
    }
    const key = windowKey(plan.roleId, plan.windowId);
    if (this.state.windowCompactions.has(key)) return;
    const controller = new AbortController();
    const promise = this.runWindowCompaction(plan, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.state.windowCompactions.get(key)?.controller === controller) {
          this.state.windowCompactions.delete(key);
        }
      });
    this.state.windowCompactions.set(key, {
      roleId: plan.roleId,
      controller,
      promise,
    });
  }

  private formatWindowCompactionEntry(
    msg: CycleMessage,
    maxBodyChars?: number,
  ): { line: string; truncated: boolean } {
    const { localDate, localTime } = localDateTimeLabelFromIso(msg.createdAt, this.timeZone);
    const speaker = msg.sender === "user" ? "用户" : "角色";
    const channel = msg.autonomous ? "自主记录" : originName(messageOrigin(msg));
    const trailer = msg.status === "interrupted" ? "[以上回复中断，未完成]" : null;
    const rawBody = formatMessageWithAttachments(msg.content, msg.attachments, trailer, msg.references);
    let body = rawBody;
    let truncated = false;
    // 单条极端超长消息超过单批安全上限时按句界保留首尾与中段关键表态/金额句，防止误丢否定或陷入零推进。
    if (maxBodyChars !== undefined && maxBodyChars >= 120 && rawBody.length > maxBodyChars) {
      truncated = true;
      const marker = "\n[超长原话中段省略，如需核对请用 history_lookup 回查]\n";
      const room = Math.max(60, maxBodyChars - marker.length);
      const snapHead = (target: number): number => {
        const hi = Math.min(rawBody.length, target + 24);
        const lo = Math.max(24, target - 48);
        const slice = rawBody.slice(lo, hi);
        const boundary = [...slice.matchAll(/[。！？!?\n；;]/gu)].at(-1);
        if (boundary?.index !== undefined) return lo + boundary.index + 1;
        const clause = [...slice.matchAll(/[，,、]/gu)].at(-1);
        if (clause?.index !== undefined) return lo + clause.index + 1;
        return target;
      };
      const snapTail = (target: number): number => {
        const lo = Math.max(0, target - 24);
        const hi = Math.min(rawBody.length - 24, target + 48);
        if (hi <= lo) return target;
        const slice = rawBody.slice(lo, hi);
        const boundary = /[。！？!?\n；;]/u.exec(slice);
        if (boundary?.index !== undefined) return lo + boundary.index + 1;
        const clause = /[，,、]/u.exec(slice);
        if (clause?.index !== undefined) return lo + clause.index + 1;
        return target;
      };
      const baseHeadLen = Math.floor(room * 0.48);
      const baseTailLen = Math.floor(room * 0.36);
      const headEnd = Math.min(Math.floor(rawBody.length * 0.6), snapHead(baseHeadLen));
      const tailStart = Math.max(headEnd, snapTail(rawBody.length - baseTailLen));
      const middle = rawBody.slice(headEnd, tailStart);
      const keyMiddleBudget = Math.max(0, room - headEnd - (rawBody.length - tailStart) - marker.length);
      const keyFactCue = /(?:不同意|没同意|没有同意|未同意|不答应|没答应|没有答应|未答应|拒绝|反对|取消|撤回|改口|不再|不要|金额|转账|付款|收款|退款|约定|说定|\d+\s*(?:元|块|万|千|百))/u;
      const keySentences: string[] = [];
      let keyChars = 0;
      if (keyMiddleBudget >= 30 && middle.length > 0) {
        for (const sent of middle.split(/(?<=[。！？!?\n；;])/u)) {
          const trimmed = sent.trim();
          if (!trimmed || !keyFactCue.test(trimmed)) continue;
          let piece = trimmed;
          if (piece.length > keyMiddleBudget) {
            // 超长关键句保留句首与关键否定/金额所在的局部窗口，避免切掉句末表态或数字。
            const hit = keyFactCue.exec(piece);
            const focusCenter = hit ? hit.index + Math.floor(hit[0].length / 2) : Math.floor(piece.length / 2);
            const windowStart = Math.max(0, Math.min(piece.length - keyMiddleBudget, focusCenter - Math.floor(keyMiddleBudget / 2)));
            piece = piece.slice(windowStart, windowStart + keyMiddleBudget)
              .replace(/^[\uDC00-\uDFFF]/u, "")
              .replace(/[\uD800-\uDBFF]$/u, "");
          }
          if (keyChars + piece.length + (keySentences.length ? 1 : 0) > keyMiddleBudget) break;
          keySentences.push(piece);
          keyChars += piece.length + (keySentences.length > 1 ? 1 : 0);
        }
      }
      const headPart = rawBody.slice(0, headEnd).replace(/[\uD800-\uDBFF]$/u, "");
      const tailPart = rawBody.slice(tailStart).replace(/^[\uDC00-\uDFFF]/u, "");
      body = keySentences.length
        ? `${headPart}${marker}[中段关键原文摘录] ${keySentences.join(" ")}${marker}${tailPart}`
        : `${headPart}${marker}${tailPart}`;
    }
    return {
      line: `#${msg.sequence} [发送时间 ${localDate} ${localTime}] [${speaker}·${channel}]: ${body}`,
      truncated,
    };
  }

  private formatWindowCompactionLine(msg: CycleMessage, maxBodyChars?: number): string {
    return this.formatWindowCompactionEntry(msg, maxBodyChars).line;
  }

  private formatWindowCompactionArchiveLine(msg: CycleMessage): string {
    const { localDate, localTime } = localDateTimeLabelFromIso(msg.createdAt, this.timeZone);
    const speaker = msg.sender === "user" ? "用户" : "角色";
    const channel = msg.autonomous ? "自主记录" : originName(messageOrigin(msg));
    return `#${msg.sequence} [发送时间 ${localDate} ${localTime}] [${speaker}·${channel}]: [超长原话留档未展开，核对具体表态/条件/数字请用 history_lookup 回查原件]`;
  }

  private singleMessageCharCap(maxTokens: number, maxChars: number): number {
    // 单条消息最多占单批预算的 50%，保证即使粘贴超长文本也能完整进批推进。
    return Math.max(240, Math.min(Math.floor(maxTokens * 0.5), Math.floor(maxChars * 0.5)));
  }

  private compactionTranscriptBudget(binding: ReturnType<ModelBindingResolver["resolveChat"]>): {
    maxTokens: number;
    maxChars: number;
  } {
    const effectiveOut = Math.min(2_048, binding.config.maxOutputTokens ?? 2_048);
    const windowInput = binding.config.contextWindowTokens !== undefined
      ? Math.max(0, binding.config.contextWindowTokens - effectiveOut)
      : Infinity;
    const tokenLimit = Math.min(binding.config.maxInputTokens ?? Infinity, windowInput);
    const maxTokens = Number.isFinite(tokenLimit)
      ? Math.max(512, Math.floor(tokenLimit * 0.65) - 600)
      : 4_500;
    const maxChars = binding.config.maxInputChars !== undefined
      ? Math.max(1_000, Math.floor(binding.config.maxInputChars * 0.65) - 1_200)
      : Infinity;
    return { maxTokens, maxChars };
  }

  private sliceCompactionPlanToBudget(plan: ProposedWindowCompaction): ProposedWindowCompaction {
    const binding =
      this.bindings.resolveMemory(plan.roleId) ??
      this.bindings.resolveChat(plan.roleId);
    const { maxTokens, maxChars } = this.compactionTranscriptBudget(binding);
    const msgCap = this.singleMessageCharCap(maxTokens, maxChars);
    const lines = plan.evictedMessages.map(msg => this.formatWindowCompactionLine(msg, msgCap));
    const totalChars = lines.reduce((sum, line, i) => sum + line.length + (i > 0 ? 1 : 0), 0);
    const totalTokens = estimateTextTokens(
      lines.join("\n"),
      binding.config.protocol,
      binding.modelName,
      binding.config.provider,
    );
    if (totalTokens <= maxTokens && totalChars <= maxChars) return plan;

    const { historyLeftSequence, continuationIds } = this.roleAccess.withStore(plan.roleId, storage => ({
      historyLeftSequence: getWindowContextState(storage.business.db, plan.windowId)?.historyLeftSequence ?? 1,
      continuationIds: listStoryContinuationMessageIds(storage.business.db, plan.windowId),
    }));
    const isTurnStart = (msg: CycleMessage) =>
      msg.sender === "user" || continuationIds.has(msg.messageId);

    let usedTokens = 0;
    let usedChars = 0;
    let bestCut = -1;
    let earliestCommitCut = -1;
    for (let i = 0; i < plan.evictedMessages.length; i++) {
      const line = lines[i]!;
      const lineTokens = estimateTextTokens(
        line,
        binding.config.protocol,
        binding.modelName,
        binding.config.provider,
      ) + 1;
      const lineChars = line.length + (i > 0 ? 1 : 0);
      const nextMsg = plan.evictedMessages[i + 1];
      const canCutAfter =
        nextMsg !== undefined &&
        nextMsg.sequence > historyLeftSequence &&
        isTurnStart(nextMsg);

      if (usedTokens + lineTokens <= maxTokens && usedChars + lineChars <= maxChars) {
        usedTokens += lineTokens;
        usedChars += lineChars;
        if (canCutAfter) bestCut = i + 1;
      } else {
        if (bestCut > 0) break;
        if (canCutAfter && earliestCommitCut < 0) {
          earliestCommitCut = i + 1;
          break;
        }
      }
    }
    const cut = bestCut > 0 ? bestCut : earliestCommitCut;
    if (cut > 0 && cut < plan.evictedMessages.length) {
      const batch = plan.evictedMessages.slice(0, cut);
      const proposedLeftSequence = plan.evictedMessages[cut]!.sequence;
      return {
        ...plan,
        evictedMessages: batch,
        targetCoveredUntilSequence: batch.at(-1)!.sequence,
        proposedLeftSequence,
        // 分批冷启动推进时仅把周期起点推进到新左边界，后续轮次可继续平滑消化剩余积压。
        latestCommittedSequence: proposedLeftSequence,
      };
    }
    return plan;
  }

  private async runWindowCompaction(
    plan: ProposedWindowCompaction,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.state.closed || signal.aborted) return;
    const effectivePlan = this.context.windowSummaryCompactor
      ? plan
      : this.sliceCompactionPlanToBudget(plan);
    const compactor: WindowSummaryCompactor =
      this.context.windowSummaryCompactor ??
      ((input) => this.defaultWindowSummaryCompactor(input));
    const aborted = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("WINDOW_COMPACTION_ABORTED"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => reject(new Error("WINDOW_COMPACTION_ABORTED")),
        { once: true },
      );
    });
    const result = await Promise.race([
      compactor({
        roleId: effectivePlan.roleId,
        windowId: effectivePlan.windowId,
        previousSummary: effectivePlan.previousSummaryText,
        previousCoveredUntilSequence: effectivePlan.previousCoveredUntilSequence,
        evictedMessages: effectivePlan.evictedMessages,
        targetCoveredUntilSequence: effectivePlan.targetCoveredUntilSequence,
        signal,
      }),
      aborted,
    ]);
    if (this.state.closed || signal.aborted) return;
    this.roleAccess.withStore(effectivePlan.roleId, (storage) => {
      tryCommitWindowSummary(storage.business.db, {
        windowId: effectivePlan.windowId,
        roleId: effectivePlan.roleId,
        expectedSummaryVersion: effectivePlan.previousSummaryVersion,
        summaryText: result.summaryText,
        coveredUntilSequence: result.coveredUntilSequence,
        proposedLeftSequence: effectivePlan.proposedLeftSequence,
        latestCommittedSequence: effectivePlan.latestCommittedSequence,
        now: this.now().toISOString(),
      });
    });
  }

  private async defaultWindowSummaryCompactor(
    input: Parameters<WindowSummaryCompactor>[0],
  ): Promise<{ summaryText: string; coveredUntilSequence: number }> {
    const binding =
      this.bindings.resolveMemory(input.roleId) ??
      this.bindings.resolveChat(input.roleId);
    if (this.context.isResourceUnderMaintenance?.(binding.resourceId) === true) {
      throw new Error("WINDOW_COMPACTION_RESOURCE_MAINTENANCE");
    }
    const { maxTokens, maxChars } = this.compactionTranscriptBudget(binding);
    const msgCap = this.singleMessageCharCap(maxTokens, maxChars);
    const format = (msg: CycleMessage) => this.formatWindowCompactionLine(msg, msgCap);
    const countTokens = (text: string) =>
      estimateTextTokens(text, binding.config.protocol, binding.modelName, binding.config.provider);

    // 若单批仍超限（如兼容旧行补齐超长未覆盖前缀），按完整交互边界分批滚动压缩，绝不直接截尾。
    const allLines = input.evictedMessages.map(format);
    const totalTokens = countTokens(allLines.join("\n"));
    const totalChars = allLines.reduce((sum, l, i) => sum + l.length + (i > 0 ? 1 : 0), 0);
    if (input.evictedMessages.length > 1 && (totalTokens > maxTokens || totalChars > maxChars)) {
      const continuationIds = this.roleAccess.withStore(input.roleId, storage =>
        listStoryContinuationMessageIds(storage.business.db, input.windowId),
      );
      const isTurnStart = (msg: CycleMessage) =>
        msg.sender === "user" || continuationIds.has(msg.messageId);
      let cursor = 0;
      let rollingSummary = input.previousSummary;
      let rollingCovered = input.previousCoveredUntilSequence;
      const maxInternalRolls = 6;
      for (let roll = 0; roll < maxInternalRolls && cursor < input.evictedMessages.length; roll++) {
        let usedT = 0;
        let usedC = 0;
        let end = cursor;
        let lastTurnBoundary = cursor;
        for (let i = cursor; i < input.evictedMessages.length; i++) {
          const lt = countTokens(allLines[i]!) + 1;
          const lc = allLines[i]!.length + (i > cursor ? 1 : 0);
          if (i > cursor && (usedT + lt > maxTokens || usedC + lc > maxChars)) break;
          usedT += lt;
          usedC += lc;
          end = i + 1;
          const nextMsg = input.evictedMessages[end];
          if (!nextMsg || isTurnStart(nextMsg)) lastTurnBoundary = end;
        }
        const chunkEnd = lastTurnBoundary > cursor ? lastTurnBoundary : end;
        if (chunkEnd <= cursor) break;
        const chunk = input.evictedMessages.slice(cursor, chunkEnd);
        const stepResult = await this.compactSingleWindowBatch(binding, {
          ...input,
          previousSummary: rollingSummary,
          previousCoveredUntilSequence: rollingCovered,
          evictedMessages: chunk,
          targetCoveredUntilSequence: chunk.at(-1)!.sequence,
        }, maxTokens, maxChars);
        rollingSummary = stepResult.summaryText;
        rollingCovered = stepResult.coveredUntilSequence;
        cursor = chunkEnd;
      }
      if (cursor >= input.evictedMessages.length) {
        return { summaryText: rollingSummary, coveredUntilSequence: rollingCovered };
      }
      throw new Error("WINDOW_COMPACTION_BATCH_LIMIT");
    }

    return this.compactSingleWindowBatch(binding, input, maxTokens, maxChars);
  }

  private async compactSingleWindowBatch(
    binding: ReturnType<ModelBindingResolver["resolveChat"]>,
    input: Parameters<WindowSummaryCompactor>[0],
    maxTokens: number,
    maxChars: number,
  ): Promise<{ summaryText: string; coveredUntilSequence: number }> {
    const msgCap = this.singleMessageCharCap(maxTokens, maxChars);
    const formatEntry = (msg: CycleMessage) => this.formatWindowCompactionEntry(msg, msgCap);
    const countTokens = (text: string) =>
      estimateTextTokens(text, binding.config.protocol, binding.modelName, binding.config.provider);
    const evictedEntries = input.evictedMessages.map(formatEntry);
    const transcript = evictedEntries.map(e => e.line).join("\n");
    const transcriptTokens = countTokens(transcript);
    // 优先用完整原件替代旧摘要。长窗口只带得下部分原件时，保留旧摘要，附上能放下的最近完整问答。
    const prefixTokenBudget = Math.min(3_500, maxTokens);
    const prefixCharBudget = Math.min(6_000, maxChars);
    const { prior, continuationIds } = input.previousSummary &&
      transcriptTokens < prefixTokenBudget &&
      transcript.length < prefixCharBudget
      ? this.roleAccess.withStore(input.roleId, storage => ({
          prior: readCompactablePrefix(storage.business.db, input),
          continuationIds: listStoryContinuationMessageIds(storage.business.db, input.windowId),
        }))
      : { prior: [], continuationIds: new Set<string>() };
    const priorEntries: Array<{ msg: CycleMessage; line: string; truncated: boolean }> = [];
    let remainingTokens = prefixTokenBudget - transcriptTokens;
    let remainingChars = prefixCharBudget - transcript.length;
    for (let i = prior.length - 1; i >= 0; i--) {
      const entry = formatEntry(prior[i]!);
      const lineTokens = countTokens(entry.line) + 1;
      remainingTokens -= lineTokens;
      remainingChars -= entry.line.length + 1;
      if (remainingTokens < 0 || remainingChars < 0) break;
      priorEntries.unshift({ msg: prior[i]!, ...entry });
    }
    const anyTruncated =
      evictedEntries.some(e => e.truncated) || priorEntries.some(e => e.truncated);
    // 任意消息正文被截断时严禁重建覆盖旧摘要，防止丢失早先完整事实。
    const rebuild = !anyTruncated && prior[0]?.sequence === 1 && priorEntries.length === prior.length;
    if (!rebuild) {
      while (priorEntries.length) {
        const head = priorEntries[0]!.msg;
        if (head.sender === "user" || continuationIds.has(head.messageId)) break;
        priorEntries.shift();
      }
    }
    const lines = priorEntries.map(e => e.line);
    const material = [...lines, transcript].join("\n");
    const previous = rebuild ? "" : input.previousSummary.trim();
    // 事实核验始终基于未裁剪的完整原件，防止中段否定或金额被省略后放行错误摘要或误杀正确数字。
    const fullMaterial = [
      ...priorEntries.map(e => this.formatWindowCompactionLine(e.msg)),
      ...input.evictedMessages.map(msg => this.formatWindowCompactionLine(msg)),
    ].join("\n");
    const promptLines = [
      "你是窗口历史滚动摘要整理器。请将对话压缩成 800 字以内的客观中文摘要，保留仍需接续的关键事实和决定，删去无关枝节。",
      "按序号理清谁说了什么、做了什么。发送时间只用于核对先后，剧情时间以原文为准。保留各条原话的渠道，区分亲历和转述。",
      "保留角色自己的打算、已有动机和未决事项。记录重要选择时连同当时在意的得失和后来改主意的缘由，不把一次选择写成固定性格。分清提议、约定和实际进展，勿将计划写成已完成。对方只同意一部分时留下范围和条件，未回应的请求仍是单方提议。中断的回复只记已说出的部分，勿补写后文。",
      "保留信号与约定的原意、适用条件和后来的修订。若相处方式有变化，记下具体回应、转折、修复及仍有效的边界和顾虑。猜测、假设与排练不当作事实，勿推断用户内心。",
      ...(input.evictedMessages.some(m => m.autonomous) || prior.slice(prior.length - lines.length).some(m => m.autonomous)
        ? ["本窗口是独处时的内部记录。包括旧摘要在内，自己的想法和收尾说明不代表向用户说过，任务结束也不能证明计划已履行。"]
        : []),
      ...(previous
        ? [`已有历史摘要（覆盖至 #${input.previousCoveredUntilSequence}）：\n${previous}`]
        : []),
      `${previous && lines.length ? "按原话复核重叠部分并合并" : "新增待并入的"}早期消息（截止序号 #${input.targetCoveredUntilSequence}）：\n${material}`,
    ];
    // 只对明确的输出触顶重试一次。原件、资源和取消信号不变，半份输出不进入下一次输入。
    const content = promptLines.join("\n\n");
    const ceiling = binding.config.maxOutputTokens ?? Infinity;
    const firstLimit = Math.min(2_048, ceiling);
    const truncated = new Error("WINDOW_COMPACTION_TRUNCATED");
    const buildArchiveFallback = (): string => {
      const archiveLines = input.evictedMessages.map((msg, idx) =>
        evictedEntries[idx]!.truncated
          ? this.formatWindowCompactionArchiveLine(msg)
          : this.formatWindowCompactionLine(msg),
      );
      const candidate = previous
        ? `${previous}\n${archiveLines.join("\n")}`
        : archiveLines.join("\n");
      if (candidate.length <= Math.min(1200, prefixCharBudget) &&
          summarySupported(candidate, () => previous + "\n" + fullMaterial)) {
        return candidate;
      }
      const compactArchive = input.evictedMessages
        .map(msg => this.formatWindowCompactionArchiveLine(msg))
        .join("\n");
      return previous ? `${previous}\n${compactArchive}` : compactArchive;
    };
    const attempt = (maxOutputTokens: number) => withModelClaim(
      this.claimModelCall(input.roleId, binding.resourceId),
      () => new Error("WINDOW_COMPACTION_RESOURCE_MAINTENANCE"),
      async () => {
        const port = this.context.modelFactory(binding);
        const sourceCallId = `window-compact:${input.windowId}:${input.targetCoveredUntilSequence}:${randomUUID()}`;
        let usage: ModelUsage | null = null;
        let succeeded = false;
        try {
          let summaryText = await collectModelText(port, {
            modelName: binding.modelName,
            resourceId: binding.resourceId,
            system: "输出纯文本中文滚动摘要，不附额外寒暄。",
            messages: [{ role: "user", content }],
            tools: [],
            maxOutputTokens,
            signal: input.signal,
          }, {
            incomplete: reason => /^(?:length|max_tokens|max_output_tokens)$/i.test(reason ?? "")
              ? truncated : new Error("WINDOW_COMPACTION_INCOMPLETE"),
            onUsage: value => { usage = value; },
          });
          // 事实核验基于完整原件；小段未裁剪原件可原样保留。若单条超长消息经裁剪后仍无法安全生成摘要，使用确定性的可回查留档占位推进，避免永久零推进。
          if (!summarySupported(summaryText, () => previous + "\n" + fullMaterial)) {
            if (!anyTruncated) {
              const exact = previous ? previous + "\n" + transcript : material;
              if (exact.length > Math.min(1200, prefixCharBudget)) throw new Error("WINDOW_COMPACTION_UNSUPPORTED");
              summaryText = exact;
            } else {
              summaryText = buildArchiveFallback();
            }
          }
          succeeded = true;
          return { summaryText, coveredUntilSequence: input.targetCoveredUntilSequence };
        } finally {
          this.context.onModelCallFinished?.({
            sourceCallId, occurredAt: this.now().toISOString(), category: "memory",
            roleId: input.roleId, resourceId: binding.resourceId,
            ...(binding.config.provider === undefined ? {} : { provider: binding.config.provider }),
            modelName: binding.modelName, protocol: binding.config.protocol,
            status: succeeded ? "succeeded" : "failed", usage,
          });
        }
      },
    );
    try {
      return await attempt(firstLimit);
    } catch (error) {
      if (error !== truncated || input.signal.aborted || this.state.closed ||
          this.context.activity?.canStart(input.roleId) === false ||
          this.context.isResourceUnderMaintenance?.(binding.resourceId)) throw error;
      // 仅在上下文有余量时增加恢复请求的输出额度。按字节保守预留输入和消息封装。
      // 独立领取和结算，再失败时若含超长裁剪原话则走确定性留档兜底推进，避免永久卡死。
      const room = (binding.config.contextWindowTokens ?? Infinity) - Buffer.byteLength(content) - 256;
      try {
        return await attempt(Math.max(firstLimit, Math.min(3_072, ceiling, room)));
      } catch (retryError) {
        if (retryError === truncated && anyTruncated) {
          return { summaryText: buildArchiveFallback(), coveredUntilSequence: input.targetCoveredUntilSequence };
        }
        throw retryError;
      }
    }
  }

  /**
   * DL-204：写前同步清理三条关联链路（在途滚动摘要、未投递观察批次、目标过场图）。
   * 仅在只读校验确认为真实变更时调用，避免被拒绝的陈旧操作误伤其他任务。
   */
  private cleanupBeforeTurnMutation(input: {
    roleId: string;
    windowId: string;
    messageIds: readonly string[];
    sceneMessageIds: readonly string[];
  }): void {
    this.stageVerifier.cancelWindow(input.roleId, input.windowId);
    this.stopWindowCompaction(input.roleId, input.windowId);
    this.roleAccess.withStore(input.roleId, (storage) => {
      discardUndeliveredDialogueBatchesForMessages(
        storage.business.db,
        input.roleId,
        input.messageIds,
      );
    });
    const scenes = this.context.autoScenes;
    if (scenes === null) {
      return;
    }
    // cancelForMessage 的同步前缀先中止并墓碑化任务，随后才异步等待收尾；
    // fire-and-forget 也能保证晚到生成结果因状态已非 generating 而不落盘。
    for (const messageId of new Set(input.sceneMessageIds)) {
      void scenes
        .cancelForMessage(input.roleId, input.windowId, messageId)
        .catch(() => undefined);
    }
  }

  private prepareEditCleanup(
    roleId: string,
    windowId: string,
    messageId: string,
    content: string,
  ): void {
    const round = this.roleAccess.withStore(roleId, (storage) =>
      new LatestMessageOperations(
        storage.business.db,
        roleId,
      ).resolveLatestRound(messageId, windowId),
    );
    if (
      round.state === "writable" &&
      round.target.sender === "user" &&
      round.target.deletedAt === null &&
      round.target.content !== content &&
      content.trim().length > 0
    ) {
      this.cleanupBeforeTurnMutation({
        roleId,
        windowId,
        messageIds: [messageId],
        sceneMessageIds: [],
      });
    }
  }

  private prepareDeleteCleanup(
    roleId: string,
    windowId: string,
    messageId: string,
  ): void {
    const round = this.roleAccess.withStore(roleId, (storage) =>
      new LatestMessageOperations(
        storage.business.db,
        roleId,
      ).resolveLatestRound(messageId, windowId),
    );
    if (round.state === "writable" && round.target.deletedAt === null) {
      this.cleanupBeforeTurnMutation({
        roleId,
        windowId,
        messageIds: [messageId],
        sceneMessageIds: [messageId],
      });
    }
  }

  private prepareRegenerateCleanup(
    roleId: string,
    windowId: string,
    messageId: string,
  ): void {
    const round = this.roleAccess.withStore(roleId, storage => {
      const operations = new LatestMessageOperations(storage.business.db, roleId);
      const latest = operations.resolveLatestRound(messageId, windowId);
      if (latest.latestExecutionId && operations.regenerationBlock(latest.latestExecutionId)) return null;
      return latest;
    });
    if (round?.state !== "writable") {
      return;
    }
    // 重新生成会以新回复替换本轮最后一条助手回复，撤回其过场图。
    const reply = [...round.roundMessages]
      .reverse()
      .find((message) => message.sender === "assistant");
    this.cleanupBeforeTurnMutation({
      roleId,
      windowId,
      messageIds: round.roundMessages.map((message) => message.messageId),
      sceneMessageIds: reply === undefined ? [] : [reply.messageId],
    });
  }

  /**
   * DL-204：在写入事务内同步校正窗口摘要派生状态并追加 `turn_mutated` 事件。
   * 事件与消息写入同事务，只有真实变更才会到这里。
   */
  private applyTurnMutation(
    db: Database.Database,
    store: ConversationStore,
    windowId: string,
    signal: TurnMutationSignal,
    now: string,
  ): void {
    adjustWindowContextAfterMutation(db, windowId, signal.sequence, now);
    if (signal.executionId === null) {
      return;
    }
    store.appendStreamEvent({
      windowId,
      executionId: signal.executionId,
      type: "turn_mutated",
      payload: { messageId: signal.messageId, operation: signal.operation },
      now,
    });
  }

  /** 同步中止并移除该窗口的在途滚动摘要整理，防止其提交已失效的覆盖区间。 */
  private stopWindowCompaction(roleId: string, windowId: string): void {
    const key = windowKey(roleId, windowId);
    const entry = this.state.windowCompactions.get(key);
    if (entry === undefined) {
      return;
    }
    entry.controller.abort();
    if (this.state.windowCompactions.get(key) === entry) {
      this.state.windowCompactions.delete(key);
    }
  }

  streamEvents(input: StreamEventsInput): Promise<void> {
    return this.streams.streamEvents(input);
  }

  recoverOnStartup(): number {
    return this.recovery.recoverOnStartup();
  }

  async close(): Promise<void> {
    this.state.closed = true;
    this.batchDelivery.close();
    this.reflection.close();
    for (const entry of this.state.windowCompactions.values()) {
      entry.controller.abort();
    }
    if (this.state.windowCompactions.size > 0) {
      await Promise.allSettled(
        [...this.state.windowCompactions.values()].map((entry) => entry.promise),
      );
      this.state.windowCompactions.clear();
    }
    for (const timer of this.state.wakeTimers.values()) {
      clearTimeout(timer);
    }
    this.state.wakeTimers.clear();
    for (const timer of this.state.firstActivationCredentialTimers.values()) {
      clearTimeout(timer);
    }
    this.state.firstActivationCredentialTimers.clear();
    this.state.dueWakeChecks.clear();
    for (const cleanup of [...this.state.activeStreams.keys()]) {
      cleanup();
    }
    this.context.streamWake.close();
    this.inputStates.close();
    const active = [...this.state.running.values(), ...this.state.detached];
    for (const running of active) {
      running.superseded = true;
      running.controller.abort();
      // 停机不提前释放工具和来信领取。先封住输出，重启仍由原节点恢复执行。
      if (running.outputEpoch !== undefined) {
        const { executionId, outputEpoch, roleId } = running;
        try {
          this.context.withConversationStore(roleId, store => {
            if (store.outputs.readPublished(executionId, outputEpoch)?.state === "open") {
              store.outputs.interrupt({ executionId, outputEpoch, reason: "PROCESS_INTERRUPTED", now: this.context.now().toISOString() });
            }
          });
        } catch (error) {
          // 保留未提交的执行，启动对账再处理。
          console.error("OUTPUT_SHUTDOWN_RECONCILE_FAILED", roleId, error);
        }
      }
    }
    const stageVerifierClosing = this.stageVerifier.close();
    await Promise.allSettled([
      ...active.map((running) => running.promise),
      stageVerifierClosing,
    ]);
    await this.context.sceneExtraction?.close();
    const backgroundSettles = [...this.state.backgroundToolSettles];
    if (backgroundSettles.length > 0) {
      await Promise.allSettled(backgroundSettles);
    }
    for (const controller of this.state.annotationControllers) {
      controller.abort();
    }
    for (const waits of this.state.annotationWaitControllers.values()) {
      for (const controller of waits) controller.abort();
    }
    const annotations = [...this.state.segmentAnnotations.values()].flatMap(
      (tasks) => [...tasks],
    );
    if (annotations.length > 0) {
      await Promise.allSettled(annotations);
    }
    const catalogs = [...this.state.taskCatalogs.values()];
    this.state.taskCatalogs.clear();
    await Promise.allSettled(catalogs.map((entry) => entry.catalog.close()));
    await this.context.memoryRuntime?.close();
  }

  /** 是否还有属于该角色的执行或后台工具在跑；停止确认据此判断是否要等边界。 */
  hasPendingUserMessage(roleId: string): boolean {
    return this.context.withConversationStore(roleId, store => store.listPendingWindows()
      .some(window => window.mobileCount > 0 || !this.state.blockedWindows.has(windowKey(roleId, window.windowId))));
  }

  isRunning(roleId: string): boolean {
    return this.scheduler.isRunning(roleId) || this.context.sceneExtraction?.isBusy(roleId) === true;
  }

  /**
   * 列出该角色在非自主窗口中发生过具体可见行动的执行记录，供 Feed「对话行动」卡片展示。
   */
  listFeedActions(
    roleId: string,
    limit = 100,
    offset = 0,
    resolveRoleName?: ResolveRoleName,
  ): FeedDialogueAction[] {
    return this.context.roleAccess.withStore(roleId, (storage) =>
      listFeedDialogueActions(storage.business.db, roleId, {
        limit,
        offset,
        ...(resolveRoleName ? { resolveRoleName } : {}),
      }),
    );
  }

  /** 正在使用目标模型服务的执行角色；不受当前绑定变化影响（283 §7 R01）。 */
  inflightRoleIds(resourceId: string): string[] {
    return this.scheduler.inflightRoleIds(resourceId);
  }

  runDueAutonomy(roleId: string): boolean {
    return this.scheduler.runDueAutonomy(roleId);
  }

  refreshWakeTimer(roleId: string): void {
    this.scheduler.refreshWakeTimer(roleId);
  }

  /**
   * 后台记忆整理等外部工作收尾后的空闲通知（283 §4 R01）。
   * 停止请求可能只等这些调用；这里在它们真正结束后确认停止。
   */
  notifyExternalIdle(roleId: string, executionId: string | null = null): void {
    this.scheduler.notifyExternalIdle(roleId, executionId);
  }

  /**
   * 模型恢复、绑定修复或维护结束后重新检查已有待处理工作（283 R02）。
   * 不传角色时覆盖所有已初始化角色；停止中的角色由统一调度跳过。
   */
  wakePendingWork(roleId?: string): void {
    this.scheduler.wakePendingWork(roleId);
  }

  /**
   * 恢复活动后的重新调度（RA-R02）：把因停止而暂停的任务链改回 active 并排队
   * 续行，再交给统一调度接上到期待办与后台工具留下的续行。待办、任务链与
   * 自主额度原样保留，不新建任务、不清空排队、不重置额度。
   */
  rescheduleAfterStop(roleId: string): void {
    this.scheduler.rescheduleAfterStop(roleId);
    if (this.state.closed || this.context.activity?.canStart(roleId) === false) return;
    // 各种提取模式都可能有已交付但在复核期间被停止的候选。
    this.stageVerifier.recoverRole(roleId);
    if (this.context.sceneExtraction?.hostExperiment || this.context.appStore.sceneAssistant(roleId).enabled) {
      this.context.autoScenes?.resumeAutomatic(roleId);
    }
  }

  /**
   * 任务已终结时释放资源续用记录（283 R03）。
   *
   * 仍有在途后台工具、未结算的工具调用或尚未关闭的任务目录时保留占用，
   * 由结算回调与目录关闭后的收尾再次调用。任务仍在进行时不做任何处理。
   */
  releaseTaskResources(roleId: string, taskId: string): void {
    this.runner.releaseTaskResources(roleId, taskId);
  }
}
