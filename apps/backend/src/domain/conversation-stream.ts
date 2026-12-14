/** SSE execution 帧共用的判别字段，独立于数据库与渲染器依赖。 */
export const conversationStreamTypes = [
  "model_call_status", "execution_started", "message_delta", "tool_started",
  "tool_backgrounded", "tool_result_saved", "message_segments", "segment_annotations",
  "scene_image_task", "scene_state_updated", "message_completed", "message_interrupted",
  "execution_superseded", "execution_paused", "execution_failed", "task_cancelled", "turn_mutated",
] as const;

export type ConversationStreamType = typeof conversationStreamTypes[number];
export type ConversationStreamFrame = {
  [K in ConversationStreamType]: { type: K; streamEventId: number; [key: string]: unknown };
}[ConversationStreamType];

export function isConversationStreamFrame(value: unknown): value is ConversationStreamFrame {
  if (!value || typeof value !== "object") return false;
  const frame = value as Record<string, unknown>;
  return Number.isSafeInteger(frame.streamEventId) && (frame.streamEventId as number) > 0 &&
    conversationStreamTypes.some(type => type === frame.type);
}
