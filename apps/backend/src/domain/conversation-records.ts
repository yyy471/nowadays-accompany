import type { MessageAttachmentView } from "./message-attachment.js";
import type { MessageReferenceView } from "./message-reference.js";

// 会话与工具回执在业务层之间传递，持久化实现只负责映射这些记录。
export type MessageChannel = "scene" | "phone";

export interface MessageRecord {
  channel: MessageChannel;
  deliveredReceipt?: string;
  messageId: string;
  windowId: string;
  sender: "user" | "assistant";
  content: string;
  sourcePlatform: string;
  status: string;
  sequence: number;
  submissionId: string | null;
  /** V45：是否为角色卡首聊开场白种子消息。 */
  isOpening?: boolean;
  /** DL-232：随消息保存的附件摘要；由消息服务在读取时补充。 */
  attachments?: MessageAttachmentView[];
  /** DL-232：普通引用（消息、附件与文档定位），与 replyToMessageId 解耦。 */
  references?: MessageReferenceView[];
  createdAt: string;
  updatedAt: string;
}

export type ExecutionTriggerType =
  | "user_message"
  | "autonomous"
  | "tool_result"
  | "recovery";

export type ExecutionStatus =
  | "running"
  | "paused"
  | "completed"
  | "superseded"
  | "failed";

export interface ExecutionRecord {
  executionId: string;
  roleId: string;
  windowId: string | null;
  triggerType: ExecutionTriggerType;
  triggerMessageId: string | null;
  status: ExecutionStatus;
  stateVersionLoaded: number | null;
  stateVersionCommitted: number | null;
  decisionRound: number | null;
  dialoguePresetVersion?: number | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskStatus = "active" | "paused" | "completed" | "failed";

export type ExecutionTaskRelation = "initiates" | "continues" | "references";

export interface ExecutionTaskRecord {
  executionId: string;
  taskId: string;
  relation: ExecutionTaskRelation;
  createdAt: string;
}

export type ToolCallStatus =
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "unknown";

export type ToolCallMode = "foreground" | "background";

export interface ToolCallRecord {
  toolCallId: string;
  taskId: string;
  executionId: string;
  stepKey: string;
  toolName: string;
  args: Record<string, unknown>;
  status: ToolCallStatus;
  mode: ToolCallMode;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ToolCallModeEventRecord {
  eventId: string;
  toolCallId: string;
  mode: ToolCallMode;
  changedAt: string;
}

export type ToolResultStatus = "success" | "failed" | "unknown";

export interface ToolResultRecord {
  toolCallId: string;
  status: ToolResultStatus;
  rawResponse: unknown;
  adaptedResult: unknown;
  diagnosticCode: string | null;
  error: unknown;
  savedAt: string;
  previousStatus: ToolResultStatus | null;
  previousDiagnosticCode: string | null;
  previousRawResponse: unknown;
  previousAdaptedResult: unknown;
  previousError: unknown;
  reconciledAt: string | null;
  /** 核查补录时提供证据关联的原调用编号。 */
  reconciledByCallId: string | null;
}
