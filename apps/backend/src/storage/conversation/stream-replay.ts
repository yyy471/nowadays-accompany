import type Database from "better-sqlite3";
import type { ConversationStreamEvent, ConversationStreamType } from "../../domain/conversation.js";
import { SseCursorInvalidError } from "../../domain/errors.js";
import { isStreamCursor, type StreamCursor, type StreamResetRequired } from "../../domain/conversation-stream.js";
import { ConversationStreamCursorStore } from "./conversation-stream-cursor-store.js";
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
  private readonly cursors: ConversationStreamCursorStore;

  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.cursors = new ConversationStreamCursorStore(db, roleId);
  }

  /** V61 升级前已存在的窗口没有水位行。只在首次读取时从该窗口的历史补齐。 */
  private position(windowId: string) {
    const saved = this.cursors.get(windowId);
    if (saved) return saved;
    this.cursors.recordEvent(windowId, this.latestEventId(windowId), new Date().toISOString());
    const initial = this.cursors.get(windowId);
    if (!initial) throw new SseCursorInvalidError(windowId);
    return initial;
  }

  snapshotCursor(windowId: string): StreamCursor {
    const { streamEpoch, highWatermark } = this.position(windowId);
    return { streamEpoch, eventId: highWatermark };
  }

  /** 在发出 HTTP 头之前逐个验证候选，不能让较新的真游标掩盖另一个伪造游标。 */
  resumeV2(windowId: string, candidates: readonly StreamCursor[]): StreamCursor | StreamResetRequired {
    return this.db.transaction((): StreamCursor | StreamResetRequired => {
      const { streamEpoch, highWatermark, retainedAfter } = this.position(windowId);
      let expired = false;
      for (const cursor of candidates) {
        if (!isStreamCursor(cursor) || cursor.eventId > highWatermark) throw new SseCursorInvalidError(cursor);
        if (cursor.eventId > 0 && cursor.eventId < retainedAfter) expired = true;
        else this.validateCursor(windowId, cursor.eventId);
      }
      if (candidates.some(cursor => cursor.streamEpoch !== streamEpoch)) {
        return { type: "reset_required", reason: "EPOCH_CHANGED", streamEpoch };
      }
      if (expired) return { type: "reset_required", reason: "CURSOR_EXPIRED", streamEpoch };
      // 0 表示从可补读历史的起点订阅；无游标则只订阅此刻之后的事件。
      const eventId = candidates.length ? Math.max(retainedAfter, ...candidates.map(cursor => cursor.eventId)) : highWatermark;
      return { streamEpoch, eventId };
    })();
  }

  /** 每批与保留边界共用读快照，绝不在等待网络可写期间持有事务。 */
  readV2(windowId: string, cursor: StreamCursor): ConversationStreamEvent[] | StreamResetRequired {
    return this.db.transaction(() =>
      this.checkBoundary(windowId, cursor) ?? this.listStreamEventsAfter(windowId, cursor.eventId),
    )();
  }

  checkBoundary(windowId: string, cursor: StreamCursor): StreamResetRequired | null {
    const { streamEpoch, retainedAfter } = this.position(windowId);
    if (cursor.streamEpoch !== streamEpoch) return { type: "reset_required", reason: "EPOCH_CHANGED", streamEpoch };
    if (cursor.eventId < retainedAfter) return { type: "reset_required", reason: "CURSOR_EXPIRED", streamEpoch };
    return null;
  }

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
