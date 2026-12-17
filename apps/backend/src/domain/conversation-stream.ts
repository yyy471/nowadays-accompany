/** 窗口流代际与一次回复的 outputEpoch 相互独立。 */
export interface StreamCursor {
  streamEpoch: number;
  eventId: number;
}

/** 客户端确认的发布单元序号，不改变宿主的发布事实。 */
export interface PresentationAck {
  windowId: string;
  clientId: string;
  executionId: string;
  outputEpoch: number;
  throughOrdinal: number;
  lastAudioOrdinal?: number;
  updatedAt: string;
}

export type StreamResetReason = "CURSOR_EXPIRED" | "EPOCH_CHANGED" | "SNAPSHOT_REQUIRED";
export interface StreamResetRequired {
  type: "reset_required";
  reason: StreamResetReason;
  streamEpoch: number;
}

export function isStreamCursor(value: unknown): value is StreamCursor {
  if (!value || typeof value !== "object") return false;
  const { streamEpoch, eventId } = value as StreamCursor;
  return Number.isSafeInteger(streamEpoch) && streamEpoch > 0 && Number.isSafeInteger(eventId) && eventId >= 0;
}

export function isStreamResetRequired(value: unknown): value is StreamResetRequired {
  if (!value || typeof value !== "object") return false;
  const { type, streamEpoch, reason } = value as StreamResetRequired;
  return type === "reset_required" && Number.isSafeInteger(streamEpoch) && streamEpoch > 0 &&
    (reason === "CURSOR_EXPIRED" || reason === "EPOCH_CHANGED" || reason === "SNAPSHOT_REQUIRED");
}

/** SSE execution 帧共用的判别字段，独立于数据库与渲染器依赖。 */
export const conversationStreamTypes = [
  "model_call_status", "execution_started", "message_delta", "tool_started",
  "tool_backgrounded", "tool_result_saved", "message_segments", "segment_annotations",
  "scene_image_task", "scene_state_updated", "message_completed", "message_interrupted",
  "execution_superseded", "execution_paused", "execution_failed", "task_cancelled", "turn_mutated",
] as const;

export type ConversationStreamType = typeof conversationStreamTypes[number];
export type ConversationStreamFrame = {
  [K in ConversationStreamType]: { type: K; streamEventId: number; streamEpoch?: number; [key: string]: unknown };
}[ConversationStreamType];

export function isConversationStreamFrame(value: unknown): value is ConversationStreamFrame {
  if (!value || typeof value !== "object") return false;
  const frame = value as Record<string, unknown>;
  return Number.isSafeInteger(frame.streamEventId) && (frame.streamEventId as number) > 0 &&
    (frame.streamEpoch === undefined || Number.isSafeInteger(frame.streamEpoch) && (frame.streamEpoch as number) > 0) &&
    conversationStreamTypes.some(type => type === frame.type);
}
