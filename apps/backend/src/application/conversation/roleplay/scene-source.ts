import { createHash } from "node:crypto";
import type { ClaimedMessage } from "../../../domain/conversation.js";
import type { ExecutionRecord } from "../../../domain/conversation-records.js";

/** 只比较本次执行领取的原话，正文、附件和引用内容都不另存进策略检查点。 */
export function sceneSourceKey(execution: ExecutionRecord, lines: readonly ClaimedMessage[]): string {
  return createHash("sha256").update(JSON.stringify([
    execution.roleId, execution.windowId, execution.executionId, execution.dialoguePresetVersion,
    lines.map(m => [m.windowId, m.messageId, m.sequence, m.channel, m.content]),
  ])).digest("hex");
}

export function sceneReplyKey(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
