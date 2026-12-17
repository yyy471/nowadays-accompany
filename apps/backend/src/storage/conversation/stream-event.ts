import type Database from "better-sqlite3";
import { recordStreamInsert } from "./stream-notification.js";
import { ConversationStreamCursorStore } from "./conversation-stream-cursor-store.js";
import type { ConversationStreamEvent, ConversationStreamType } from "../../domain/conversation.js";

/** 复用调用方连接。回复、演出或图片更新与流事件同一事务提交和回滚。 */
export function appendStreamEvent(db: Database.Database, roleId: string, input: {
  windowId: string | null;
  executionId: string;
  type: ConversationStreamType;
  payload: Record<string, unknown>;
  now: string;
}): ConversationStreamEvent {
  const payload: Record<string, unknown> = {
    ...input.payload,
    executionId: input.executionId,
    ...(input.windowId === null ? {} : { windowId: input.windowId }),
    createdAt: input.now,
  };
  const insert = () => {
    const result = db.prepare(
      `INSERT INTO execution_stream_events
         (role_id, window_id, execution_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(roleId, input.windowId, input.executionId, input.type, JSON.stringify(payload), input.now);
    const id = Number(result.lastInsertRowid);
    if (input.windowId !== null) {
      new ConversationStreamCursorStore(db, roleId).recordEvent(input.windowId, id, input.now);
      recordStreamInsert(db, { roleId, windowId: input.windowId }, id);
    }
    return id;
  };
  const streamEventId = db.inTransaction || input.windowId === null ? insert() : db.transaction(insert)();
  return {
    streamEventId,
    roleId,
    windowId: input.windowId,
    executionId: input.executionId,
    type: input.type,
    payload,
    createdAt: input.now,
  };
}
