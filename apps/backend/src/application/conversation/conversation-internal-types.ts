import type http from "node:http";
import type { OutboundNetwork } from "../../model/outbound-network.js";
import type { StreamCursor } from "../../domain/conversation-stream.js";
import type { RoleAccess, RoleStorageLease } from "../role/role-access.js";
import type { AdminToolServices } from "../role/admin-services.js";
import type { AutonomyService } from "./autonomy-service.js";
import type {
  ModelBindingResolver,
  ResolvedModelBinding,
} from "../resources/model-binding-resolver.js";
import type { RoleActivityGate } from "../../domain/role-activity.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import type {
  ConversationStore,
} from "../../storage/conversation/conversation-store.js";
import type { ExecutionRecord } from "../../storage/role/role-store.js";
import type {
  AgentSegmentStopKind,
  BackgroundToolSettlement,
  ClaimedMessage,
} from "../../domain/conversation.js";
import type { AgentToolCatalog } from "./tool-catalog-types.js";
import type { ChatModelPortFactory } from "./turn-model.js";
import type { TaskResourceGrants } from "./task-lifecycle.js";
import type { ConversationPromptBuilder } from "./conversation-prompt-builder.js";
import type { DialogueBatchDelivery } from "./dialogue-batch-delivery.js";
import type { FeedTopic } from "./feed-events.js";
import type { InputStateRegistry } from "./input-state.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { MemoryRuntime } from "../memory/memory-runtime.js";
import type { RoleExchangeService } from "./role-exchanges.js";
import type { SegmentAnnotationService } from "./segment-annotation-service.js";
import type { SceneExtractionService } from "./scene-extraction-service.js";
import type { SceneImageService } from "../media/scene-image-service.js";
import type { MessageAttachmentService } from "./message-attachment-service.js";
import type { AutonomyReflectionCoordinator } from "./autonomy-reflection.js";
import type { StageProgressionVerifier } from "./stage-progression-verifier.js";
import type { StaticTokenCountCache } from "./context-budget.js";
import type {
  ProposedWindowCompaction,
  WindowCyclePolicy,
  WindowSummaryCompactor,
} from "./window-context-cycle.js";

export interface RunningExecution {
  roleId: string;
  windowId: string;
  executionId: string;
  controller: AbortController;
  outputEpoch?: number;
  /** 仅手机短信执行携带。派发和提交前重新核对原提交的设备及窗口授权。 */
  readonly mobileAuthorized?: () => boolean;
  /** 单次派发中的来信另排一轮，不用新消息中断、合并后重派。 */
  singleAttempt?: boolean;
  superseded: boolean;
  autonomous: boolean;
  promise: Promise<void>;
}

export interface PendingTaskContinuation {
  sourceExecutionId?: string;
  engineering?: boolean;
  taskId: string;
  windowId: string;
}

export interface AutonomyExecutionContext {
  activityId: string | null;
  wakeId: string | null;
  intent: string;
  resumed: boolean;
}

export interface ResumableExecution {
  execution: ExecutionRecord;
  taskId: string | null;
  taskStatus: string | null;
  taskOrigin: string | null;
  windowId: string;
}

export interface TaskCatalogEntry {
  roleId: string;
  catalog: AgentToolCatalog;
  modelBinding: ResolvedModelBinding;
}

export interface QueueSegmentAnnotationInput {
  roleId: string;
  windowId: string;
  messageId: string;
  executionId: string;
  outfitId?: string | null;
}

export interface RunExecutionInput {
  storage: RoleStorage;
  store: ConversationStore;
  running: RunningExecution;
  execution: ExecutionRecord;
  pendingMessages: ClaimedMessage[];
  withoutContinuityRecord?: boolean;
  replyChannel?: "scene" | "phone" | undefined;
  taskId?: string | null;
  autonomy?: AutonomyExecutionContext | null;
  resume?: boolean;
}

export type TurnInput = Omit<RunExecutionInput, "storage" | "store" | "running">;

export type StreamEventsInput = {
  roleId: string;
  windowId: string;
  clientId: string | null;
  request: http.IncomingMessage;
  response: http.ServerResponse;
} & (
  | { protocol?: 1; after: number | null }
  | { protocol: 2; cursors: readonly StreamCursor[] }
);

export interface ConversationState {
  readonly running: Map<string, RunningExecution>;
  /** 正在使用某个模型服务的执行：维护等待按目标服务直接查询（283 §7 R01）。 */
  readonly inflightResources: Map<
    string,
    { roleId: string; resourceId: string }
  >;
  readonly detached: Set<RunningExecution>;
  readonly segmentAnnotations: Map<string, Set<Promise<void>>>;
  readonly annotationControllers: Set<AbortController>;
  /** 等待维护结束的标注：删除角色时可取消，不影响已经发出的调用（283 §13 R03）。 */
  readonly annotationWaitControllers: Map<string, Set<AbortController>>;
  readonly backgroundToolSettles: Set<Promise<void>>;
  readonly backgroundToolsByRole: Map<string, number>;
  /** 按任务计数的在途后台工具：任务终结后要等它们结算再释放资源（283 R03）。 */
  readonly backgroundToolsByTask: Map<string, number>;
  readonly wakeTimers: Map<string, NodeJS.Timeout>;
  readonly firstActivationCredentialTimers: Map<string, NodeJS.Timeout>;
  readonly dueWakeChecks: Map<string, string>;
  readonly pendingContinuations: Map<string, PendingTaskContinuation[]>;
  readonly taskCatalogs: Map<string, TaskCatalogEntry>;
  /** 正在关闭连接的任务目录：释放资源占用要等它们真正收尾（283 R03）。 */
  readonly closingTaskCatalogs: Set<string>;
  /** 任务已终结但仍有在途后台工具：结算后再关闭工具目录（283 R03）。 */
  readonly catalogClosePending: Set<string>;
  readonly activeStreams: Map<() => void, string>;
  readonly blockedWindows: Set<string>;
  /** 按窗口去重的 30+n 滚动摘要后台整理任务（DL-202）。 */
  readonly windowCompactions: Map<
    string,
    { roleId: string; controller: AbortController; promise: Promise<void> }
  >;
  closed: boolean;
}

export interface ExecutionRunnerPort {
  runExecution(input: RunExecutionInput): Promise<void>;
  releaseTaskResources(roleId: string, taskId: string): void;
  afterTaskFinished(roleId: string, taskId: string): void;
  handleBackgroundToolSettled(settlement: BackgroundToolSettlement): void;
}

export interface ConversationSchedulerPort extends TaskResourceGrants {
  runTurn(lease: RoleStorageLease, store: ConversationStore, windowId: string, input: TurnInput): void;
  closeTaskCatalog(taskId: string): Promise<void>;
  closeTaskCatalogAfterSettled(taskId: string): void;
  confirmStopIfIdle(roleId: string, boundaryExecutionId: string | null): void;
  notifyExternalIdle(roleId: string, executionId?: string | null): void;
  queueTaskContinuation(roleId: string, continuation: PendingTaskContinuation): void;
  removePendingContinuation(roleId: string, taskId: string): void;
  registerFirstActivation(roleId: string): void;
  armWakeTimer(roleId: string, options?: { allowReflection?: boolean }): void;
}

export type OutfitPreparationState = "idle" | "queued" | "running" | "yielding";

export interface OutfitPreparationPort {
  state(roleId: string): OutfitPreparationState;
  /** 排队时同步让路。已经发出的请求只等待本次尝试剩余的前台预算。 */
  yieldToForeground(roleId: string): Promise<void> | void;
  isBusy(roleId: string): boolean;
  cancel(roleId: string): Promise<void>;
}

export interface ForegroundGuards {
  autonomyQueue?: import("./autonomy-queue.js").AutonomyQueue;
  isRoomBusy(roleId: string): boolean;
  isRoleDeleting?(roleId: string): boolean;
  outfitPreparation: OutfitPreparationPort;
}

export interface ConversationContext {
  readonly streamWake: import("./conversation-stream-wake.js").StreamWakePort;
  readonly createTurnEngine: import("./turn-engine.js").TurnEngineFactory;
  readonly state: ConversationState;
  readonly appStore: AppStore;
  readonly roleAccess: RoleAccess;
  readonly bindings: ModelBindingResolver;
  readonly memory: MemoryQueryService;
  readonly appRoot: string;
  readonly now: () => Date;
  readonly timeZone: string | undefined;
  readonly batchDelayMs: number | undefined;
  readonly maxToolRounds: number;
  readonly toolForegroundWaitMs: number;
  readonly modelFactory: ChatModelPortFactory;
  readonly usesHttpModel: boolean;
  readonly segmentAnnotation: SegmentAnnotationService;
  readonly sceneExtraction?: SceneExtractionService | null;
  readonly memoryRuntime: MemoryRuntime | null;
  readonly autonomy: AutonomyService | null;
  readonly activity: RoleActivityGate | null;
  readonly isResourceUnderMaintenance: ((resourceId: string) => boolean) | null;
  readonly hasExternalWork: (roleId: string) => boolean;
  readonly adminServices: AdminToolServices | null;
  readonly outbound?: OutboundNetwork;
  readonly onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;
  readonly onFeedChange?: ((topic: FeedTopic, roleId: string) => void) | undefined;
  readonly foregroundGuards: ForegroundGuards;
  readonly inputStates: InputStateRegistry;
  readonly exchanges: RoleExchangeService;
  readonly batchDelivery: DialogueBatchDelivery;
  readonly reflection: AutonomyReflectionCoordinator;
  readonly resolveModelCredential: (
    binding: ResolvedModelBinding,
  ) => string | undefined;
  readonly tokenCountCache: StaticTokenCountCache;
  readonly stageVerifier?: StageProgressionVerifier | null;
  readonly windowCycle: WindowCyclePolicy | undefined;
  readonly windowSummaryCompactor: WindowSummaryCompactor | undefined;
  autoScenes: SceneImageService | null;
  mobileAuthorization: ((roleId: string, windowId: string, internalSubmissionId: string) => boolean) | null;
  mobileCognition?: import("../mobile/mobile-cognition-authority.js").MobileCognitionAuthority;
  mobileCallContext?: (owner: string) => string;
  /** DL-232：本轮用户消息附件的图片读取；未接入时只按文字事实处理。 */
  attachments: MessageAttachmentService | null;
  readonly prompt: ConversationPromptBuilder;
  readonly runner: ExecutionRunnerPort;
  readonly scheduler: ConversationSchedulerPort;
  schedule(roleId: string): boolean;
  withConversationStore<T>(
    roleId: string,
    action: (store: ConversationStore) => T,
  ): T;
  queueSegmentAnnotation(input: QueueSegmentAnnotationInput): void;
  scheduleWindowCompaction(plan: ProposedWindowCompaction): void;
}

/** 该类收尾轮的系统指令所需的分段停止原因；供执行驱动与提示词共用。 */
export type SegmentHaltKind = AgentSegmentStopKind;
