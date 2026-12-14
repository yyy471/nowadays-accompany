import type Database from "better-sqlite3";
import type { ConversationStreamEvent, ConversationStreamType } from "../../domain/conversation.js";
import { SseCursorInvalidError } from "../../domain/errors.js";
import { parseJsonObject } from "./conversation-json.js";

interface StreamRow {
  stream_event_id: number;
  role_id: string;
  window_id: string | null;
  execution_id: string;
  event_type: ConversationStreamType;
  payload_json: string;
  created_at: string;
}

function mapStreamEvent(row: StreamRow): ConversationStreamEvent {
  return {
    streamEventId: row.stream_event_id,
    roleId: row.role_id,
    windowId: row.window_id,
    executionId: row.execution_id,
    type: row.event_type,
    payload: parseJsonObject(row.payload_json),
    createdAt: row.created_at,
  };
}

export class StreamReplay {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  listStreamEventsAfter(
    windowId: string,
    after: number,
    limit = 200,
  ): ConversationStreamEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM execution_stream_events
          WHERE role_id = ? AND window_id = ? AND stream_event_id > ?
          ORDER BY stream_event_id ASC LIMIT ?`,
      )
      .all(this.roleId, windowId, after, limit) as StreamRow[];
    return rows.map(mapStreamEvent);
  }

  listLatestEvents(
    executionId: string,
    limit = 50,
  ): ConversationStreamEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM execution_stream_events
          WHERE role_id = ? AND execution_id = ?
          ORDER BY stream_event_id DESC LIMIT ?`,
      )
      .all(this.roleId, executionId, limit) as StreamRow[];
    return rows.reverse().map(mapStreamEvent);
  }

  latestEventId(windowId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(stream_event_id), 0) AS latest FROM execution_stream_events WHERE role_id = ? AND window_id = ?",
      )
      .get(this.roleId, windowId) as { latest: number };
    return row.latest;
  }

  validateCursor(windowId: string, after: number): void {
    if (after === 0) {
      return;
    }
    const row = this.db
      .prepare(
        "SELECT stream_event_id FROM execution_stream_events WHERE role_id = ? AND window_id = ? AND stream_event_id = ?",
      )
      .get(this.roleId, windowId, after) as
      | { stream_event_id: number }
      | undefined;
    if (!row) {
      throw new SseCursorInvalidError(after);
    }
  }
}
