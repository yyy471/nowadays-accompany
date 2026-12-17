import type Database from "better-sqlite3";
import { recordStreamBoundary } from "./stream-notification.js";

export interface StoredStreamCursor {
  windowId: string;
  streamEpoch: number;
  highWatermark: number;
  retainedAfter: number;
  updatedAt: string;
}

/** 高水位只描述窗口内已提交的位置，不能替代对保留区内事件的逐条校验。 */
export class ConversationStreamCursorStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  get(windowId: string): StoredStreamCursor | null {
    const row = this.db.prepare(`SELECT window_id AS windowId, stream_epoch AS streamEpoch,
      high_watermark AS highWatermark, retained_after AS retainedAfter, updated_at AS updatedAt
      FROM conversation_stream_cursors WHERE role_id=? AND window_id=?`).get(this.roleId, windowId) as StoredStreamCursor | undefined;
    return row ?? null;
  }

  /** 与事件同行提交。首次读旧库时也使用此入口补齐窗口，不覆盖已有代际或保留边界。 */
  recordEvent(windowId: string, eventId: number, now: string): void {
    this.db.prepare(`INSERT INTO conversation_stream_cursors
        (role_id, window_id, stream_epoch, high_watermark, retained_after, updated_at)
      SELECT role_id, window_id, 1, ?, 0, ? FROM windows WHERE role_id=? AND window_id=?
      ON CONFLICT(role_id, window_id) DO UPDATE SET
        high_watermark=excluded.high_watermark, updated_at=excluded.updated_at
      WHERE excluded.high_watermark>high_watermark`).run(eventId, now, this.roleId, windowId);
  }

  /** 仅按窗口有界推进逻辑保留线，保留边界行和全部 V1/恢复所需原始事件。无自动调用方。 */
  advanceRetention(windowId: string, target: number, limit = 200): StoredStreamCursor {
    return this.db.transaction(() => {
      const current = this.get(windowId);
      if (!current || !Number.isSafeInteger(target) || target < current.retainedAfter || target > current.highWatermark ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("STREAM_POSITION_INVALID");
      const boundary = this.db.prepare(`SELECT max(stream_event_id) FROM (
        SELECT stream_event_id FROM execution_stream_events WHERE role_id=? AND window_id=?
          AND stream_event_id>? AND stream_event_id<=? ORDER BY stream_event_id LIMIT ?)`)
        .pluck().get(this.roleId, windowId, current.retainedAfter, target, limit) as number | null;
      if (boundary === null) return current;
      const next = { ...current, retainedAfter: boundary, updatedAt: new Date().toISOString() };
      if (!this.advance(next)) throw new Error("STREAM_POSITION_INVALID");
      return next;
    })();
  }

  advance(input: StoredStreamCursor): boolean {
    if (![input.streamEpoch, input.highWatermark, input.retainedAfter].every(Number.isSafeInteger) ||
        input.streamEpoch < 1 || input.retainedAfter < 0 || input.retainedAfter > input.highWatermark) {
      throw new Error("STREAM_POSITION_INVALID");
    }
    const changed = this.db.prepare(`INSERT INTO conversation_stream_cursors
        (role_id, window_id, stream_epoch, high_watermark, retained_after, updated_at)
      SELECT role_id, window_id, @streamEpoch, @highWatermark, @retainedAfter, @updatedAt
      FROM windows WHERE role_id=@roleId AND window_id=@windowId
      ON CONFLICT(role_id, window_id) DO UPDATE SET stream_epoch=excluded.stream_epoch,
        high_watermark=excluded.high_watermark, retained_after=excluded.retained_after, updated_at=excluded.updated_at
      WHERE excluded.stream_epoch>stream_epoch OR
        (excluded.stream_epoch=stream_epoch AND excluded.high_watermark>=high_watermark AND excluded.retained_after>=retained_after)`)
      .run({ ...input, roleId: this.roleId }).changes === 1;
    if (changed) recordStreamBoundary(this.db, { roleId: this.roleId, windowId: input.windowId }, input.streamEpoch, input.retainedAfter);
    return changed;
  }
}
