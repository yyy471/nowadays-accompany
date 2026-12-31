import type { OutputCheckpoint } from "./execution-output.js";
import type { MemoryDelivery, ModelMessage, ModelToolSpec } from "./model.js";
import type { MessageAttachmentView } from "./message-attachment.js";
import type { MessageReferenceView } from "./message-reference.js";
import type { SceneBackground } from "./scene-background.js";
import type { WindowSceneState } from "./scene-ledger.js";
import type {
  ExecutionRecord,
  MessageRecord,
  ToolCallRecord,
  ToolResultRecord,
} from "./conversation-records.js";

import type { ConversationStreamType } from "./conversation-stream.js";
export type { ConversationStreamType } from "./conversation-stream.js";

/**
 * DL-204：最后一轮文字操作类型。
 * - `edit`：仅保存用户消息修改后的文字，不自动触发重新生成；
 * - `delete`：逻辑删除目标消息，不连带删除同轮的其他消息；
 * - `regenerate`：以已保存的助手回复编号原地重新生成。
 */
export type TurnMutationOperation = "edit" | "delete" | "regenerate";

/**
 * `turn_mutated` 流事件载荷 v1 契约（DL-204）。
 *
 * 只以已保存消息编号定位目标，不携带正文或工具/状态证据；`seq` 为可选的最小游标，
 * 供前端判断变更是否早于本地状态并据此清理失效草稿、音频与预览。事件本身只是
 * 同步通知，不是任何执行的终态，不替代 `message_completed` 等既有终态事件。
 */
export const TURN_MUTATED_PAYLOAD_VERSION = 1;

export interface TurnMutatedPayload {
  messageId: string;
  operation: TurnMutationOperation;
  seq?: number;
}

export interface ConversationStreamEvent {
  streamEventId: number;
  roleId: string;
  windowId: string | null;
  executionId: string;
  type: ConversationStreamType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface PendingWindow {
  windowId: string;
  firstSequence: number;
  lastCreatedAt: string;
  messageCount: number;
}

export interface ClaimedMessage {
  /** 仅随原件投影，不从本轮渠道推测早先消息的来源。 */
  sourcePlatform?: string;
  channel?: "scene" | "phone";
  messageId: string;
  windowId: string;
  content: string;
  sequence: number;
  createdAt: string;
  /** DL-232：随消息保存的有序附件；纯文本旧消息为空。 */
  attachments?: MessageAttachmentView[];
  /** DL-232：用户附带的消息、附件或页码/行号引用。 */
  references?: MessageReferenceView[];
}

export interface ConversationMessageView extends ClaimedMessage {
  sender: "user" | "assistant";
  status: string;
}

/** 已接收但暂未安排回复的原因；用于桌面端区分排队、停止与缺少模型。 */
export type ConversationWaitReason =
  | "ROLE_STOPPED"
  | "MODEL_MISSING"
  | "BUSY"
  | "WINDOW_BLOCKED"
  | "QUEUE_PENDING";

export interface MessageSegmentRecord {
  performancePublished?: true;
  segmentId: string;
  messageId: string;
  windowId: string;
  ordinal: number;
  kind: "speech" | "narration";
  otherSpeaker?: string;
  dialogueMode?: "chat" | "story";
  text: string;
  startOffset: number;
  endOffset: number;
  outfitId: string | null;
  spriteAssetId: string | null;
  spriteMotion?: import("./appearance.js").SpriteMotion | null;
  /** 回复落库时确定的服饰主页立绘（standee）素材；历史按素材标识读取。 */
  homeAssetId: string | null;
  voiceEmotion: string | null;
  background?: SceneBackground;
  annotatedAt: string | null;
  createdAt: string;
}

export interface MessageDetail {
  message: MessageRecord;
  segments: MessageSegmentRecord[];
}

/** 打开窗口时读取的未完成回复快照；正文文字仍以流事件为增量。 */
export interface ConversationActiveReply {
  outputEpoch?: number;
  channel?: "scene" | "phone";
  messageId: string;
  executionId: string;
  text: string;
  segments?: MessageSegmentRecord[];
}

/** 原消息仍待处理，指向最近一次失败尝试。 */
export interface FailedReply {
  messageId: string;
  executionId: string;
  errorCode: string;
  receiptSummary?: string;
  modelErrorReason?: string;
  autoRetryPending?: boolean;
}

export interface ConversationExecutionDetail {
  execution: ExecutionRecord;
  triggerMessages: MessageRecord[];
  toolCalls: ToolCallRecord[];
  toolResults: ToolResultRecord[];
  latestEvents: ConversationStreamEvent[];
}

export interface ConversationInputState {
  roleId: string;
  windowId: string;
  clientId: string;
  expiresAt: string;
}

export interface ConversationContext {
  roleId: string;
  windowId: string;
  executionId: string;
  displayName: string;
  definitionText: string;
  definitionPayload: Record<string, unknown>;
  state: Record<string, unknown>;
  stateVersion: number;
  pendingMessages: ClaimedMessage[];
  recentMessages: ConversationMessageView[];
  recallBriefs: RecallBrief[];
  skillBriefs: SkillBrief[];
  taskId: string | null;
}

export interface RecallBrief extends MemoryDelivery {
  /** 本人独处时新写的原文，只代表当时的想法，不代表对方读过。 */
  soloEntry?: true;
  /** 经过本次听众权限复核的来源，仅供本地提示去重。 */
  evidenceIds?: readonly string[];
  /** 依据的渠道与原话说话人。摘要即使只有一个来源也不一定是引文。 */
  origin?: { label: string; speaker?: "user" | "assistant" };
  experienceDate?: string;
  title: string;
  snippet: string;
}

export interface SkillBrief {
  resourceId?: string;
  official?: boolean;
  name: string;
  description: string;
  directory: string;
}

export type ConversationToolSource =
  | "memory"
  | "skill"
  | "mcp"
  | "state"
  | "autonomy"
  | "task"
  | "extension"
  | "admin";

export interface ConversationToolContext {
  /** 派发前已落库的主机调用号。工程代理同样传给外部 MCP 用于关联。 */
  toolCallId?: string;
  /** 由宿主注入，仅 task_control 和 memory_write 可获得，第三方工具不可访问。 */
  internalStepKey?: string;
  reviewRound?: (request: { kind: "scene" | "verdict"; system: string; input: string }) => Promise<string>;
  /** 仅官方制卡工具可申请独立模型轮。不能访问会话历史、记忆或工具。 */
  materialRound?: (request: {
    kind: "outline" | "stage" | "collection" | "scene" | "cases" | "transition" | "verdict";
    system: string;
    input: string;
  }) => Promise<string>;
  roleId: string;
  windowId: string;
  executionId: string;
  taskId: string | null;
  autonomous?: boolean;
  /** 本轮模型是否仍支持接收图片载荷；明确不支持或本轮降级为纯文本时为 false。 */
  visionSupported?: boolean;
  /** 本轮开始决策时的业务本地日期，用于每日穿搭登记。 */
  localDate?: string;
  signal: AbortSignal;
  checkDispatch?: () => void;
  onDispatch?: () => void;
}

export type ToolOutcomeStatus = "success" | "failed" | "unknown";

export interface ConversationToolOutcome {
  /** 由受信的内部工具签发。较小范围的通过不能解除整体退修。 */
  verification?: { subject: string; level: number; passed: boolean };
  memoryReads?: MemoryDelivery[];
  /** 只保存主动查证时的世界书版本。补充原话与设定按实际出站重新读取。 */
  dialogueRecallRevision?: number;
  status: ToolOutcomeStatus;
  rawResponse?: unknown;
  adaptedResult?: unknown;
  diagnosticCode?: string;
  error?: unknown;
  /** 状态工具校验后实际并入本轮提交的补丁。 */
  statePatch?: Record<string, unknown>;
  /** 仅用于内部事件凭据向动态投影安全标识（不发给模型）。 */
  feedMeta?: Record<string, string | number | boolean | null>;
}

export type ToolCheckKind = "readback" | "probe" | "result";

export interface ConversationTool extends ModelToolSpec {
  source: ConversationToolSource;
  /** 只交付桌面直聊，任务改由自主活动接回时剔除。 */
  directOnly?: boolean;
  /** 仅由宿主构造的工具可申请，不从第三方的输入描述中取得。 */
  isolatedRounds?: "review" | "authoring";
  delivers?: boolean | ((args: Record<string, unknown>) => boolean);
  /** 仅供旧检查点解析，不向模型提供别名。 */
  legacyMcpName?: string;
  /** 只读与写入可以共用一个入口，派发前按实际动作判断。 */
  requiresTask?: boolean | ((args: Record<string, unknown>) => boolean);
  countsAsProgress?: boolean | ((args: Record<string, unknown>) => boolean);
  checkKinds?: readonly ToolCheckKind[] | ((args: Record<string, unknown>) => readonly ToolCheckKind[]);
  /** 外部服务声明或本地实现确认的副作用；缺省时不假定只读。 */
  effect?: "read" | "action";
  /** 混合入口按本次参数细分副作用。目录的静态声明仍覆盖可能发生的写操作。 */
  effectFor?: (args: Record<string, unknown>) => "read" | "action";
  /**
   * 为 true 或本次参数匹配时按工具记录管道落库（tool_calls／tool_results／计量），
   * 但执行体仍由运行时提供，例如 skill_run。
   */
  recorded?: boolean | ((args: Record<string, unknown>) => boolean);
  execute(
    args: Record<string, unknown>,
    context: ConversationToolContext,
  ): Promise<ConversationToolOutcome>;
}

export interface AgentToolCallRecord {
  wireCallId: string;
  toolCallId: string | null;
  name: string;
  arguments: unknown;
  result: ConversationToolOutcome;
}

export interface PendingToolCall {
  wireCallId: string;
  name: string;
  arguments: unknown;
  mcpIdentity?: "resource-v1";
}

export interface AgentReplyStageContext {
  stageId: string;
  cardRevision: number;
  stageEntryId: string | null;
  sceneState: WindowSceneState | null;
}

export type RpOutputMode = "inline" | "shadow" | "assisted" | "assisted_once" | "deferred" | "prose_experiment";

/** 仅显式启用的双模型执行写入。旧检查点缺省使用原内联协议，恢复时不得改投新目标。 */
export interface AgentSceneOutputContext {
  readonly mode: Extract<RpOutputMode, "shadow" | "assisted" | "assisted_once" | "deferred">;
  readonly bindingKey: string;
  readonly sourceKey: string;
  readonly version: number;
  readonly stageEntryId: string;
  readonly definitionRevision: number;
  readonly presetVersion: number;
  readonly nowIso: string;
}

export type ExecutionNode = "model" | "tools" | "closing" | "done";

export interface AgentExecutionState {
  outputCheckpoint?: OutputCheckpoint;
  executionId: string;
  roleId: string;
  windowId: string;
  round: number;
  messages: ModelMessage[];
  text: string;
  lastRoundEchoOnly: boolean;
  pendingCalls: PendingToolCall[];
  statePatch: Record<string, unknown>;
  rounds: AgentRound[];
  taskAction: AgentTaskAction | null;
  taskId: string | null;
  modelCallId: string | null;
  wireMapping: Record<string, string>;
  stopKind: AgentSegmentStopKind | null;
  successfulToolCalls: number;
  progressNotes: number;
  replyStage?: AgentReplyStageContext;
  sceneOutput?: AgentSceneOutputContext;
}

export interface AgentRound {
  round: number;
  text: string;
  toolCalls: AgentToolCallRecord[];
}

/** 角色通过 task_pause／task_finish 表达的任务决策，提交回复后生效。 */
export type AgentTaskAction =
  | { kind: "pause"; reason: string; note?: string }
  | {
      kind: "finish";
      status: "completed" | "failed";
      endReason: string;
      note?: string;
    };

export interface BackgroundToolSettlement {
  roleId: string;
  taskId: string | null;
  windowId: string | null;
  executionId: string;
  toolCallId: string;
  toolName: string;
  purpose: "user_chat" | "autonomous";
  outcome: ConversationToolOutcome;
  counted: boolean;
  committed: boolean;
}

/**
 * 单段执行的结束原因（DL-154 / DL-158）：
 * - `round_limit`：达到单段模型／工具轮次上限，任务继续保持 active 并自动续行；
 * - `continue_requested`：模型显式调用 task_continue 声明分段落续行；
 * - `pause_requested`：模型调用 task_pause，本段停止派发并转为等待用户澄清；
 * - `circuit_breaker`：同一工具／错误码连续失败或连续多段无进展，强制熔断暂停。
 */
export type AgentSegmentStopKind =
  | "round_limit"
  | "continue_requested"
  | "pause_requested"
  | "circuit_breaker";

export interface AgentSegmentSummary {
  /** 本段结束原因；正常回复为 null。 */
  stopKind: AgentSegmentStopKind | null;
  /** 本段成功结算的外部／记录型工具调用数（用于续行无进展熔断）。 */
  successfulToolCalls: number;
  /** 本段保存的进度笔记数（含 task_pause／task_finish 附带的笔记）。 */
  progressNotes: number;
}

export interface AgentRunResult {
  text: string;
  lastRoundEchoOnly: boolean;
  statePatch: Record<string, unknown>;
  rounds: AgentRound[];
  taskId: string | null;
  taskAction: AgentTaskAction | null;
  segment: AgentSegmentSummary;
}

export interface AgentGraphState {
  executionId: string;
  roleId: string;
  windowId: string;
  round: number;
  messages: ModelMessage[];
  text: string;
  statePatch: Record<string, unknown>;
  rounds: AgentRound[];
  taskId: string | null;
  finalText: string;
}
