import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { MessageChannel } from "../../domain/conversation-records.js";

export interface AssistantMessageInput {
  channel?: MessageChannel;
  windowId: string;
  content: string;
  status: "generating" | "completed" | "interrupted";
  executionId: string;
  sequence?: number;
  now?: string;
}

/** 统一分配助手消息序号，使用发起发布或结算的同一事务。 */
export function insertAssistantRow(db: Database.Database, input: AssistantMessageInput & { channel: MessageChannel; now: string }) {
  const now = input.now;
  const sequence =
    input.sequence ??
    (
      db
        .prepare(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM messages WHERE window_id = ?",
        )
        .get(input.windowId) as { next_sequence: number }
    ).next_sequence;
  const messageId = randomUUID();
  db
    .prepare(
      `INSERT INTO messages
         (message_id, window_id, sender, content, source_platform, status,
          sequence, submission_id, submission_hash, created_at, updated_at,
          execution_id, channel)
       VALUES (?, ?, 'assistant', ?, 'nowadays', ?, ?, NULL, NULL, ?, ?, ?, ?)`,
    )
    .run(
      messageId,
      input.windowId,
      input.content,
      input.status,
      sequence,
      now,
      now,
      input.executionId,
      input.channel,
    );
  return { messageId, sequence, createdAt: now };
}
