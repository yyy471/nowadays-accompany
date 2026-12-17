import type Database from "better-sqlite3";

export interface StreamWakeKey { roleId: string; windowId: string }
export interface StreamNotificationPort { notify(key: StreamWakeKey): void }

// 连接私有登记入口，所有复用该连接的写入器都在同一批次中登记。
const recordInsert = Symbol("streamEventInserted");
const recordBoundary = Symbol("streamBoundaryChanged");
type StreamConnection = Database.Database & {
  [recordInsert]?: (key: StreamWakeKey, id: number) => void;
  [recordBoundary]?: (key: StreamWakeKey, epoch: number, retained: number) => void;
};

export function bindStreamNotifications(db: StreamConnection, port: StreamNotificationPort): void {
  const pending = new Map<string, { key: StreamWakeKey; first: number; last: number }>();
  function flush() {
    const batch = [...pending.values()];
    pending.clear();
    if (!db.open || db.inTransaction) return;
    try {
      // 同一微任务前可能先提交、再回滚，或者回滚后复用行号。按角色和窗口复核整个主键范围。
      const committed = db.prepare(`SELECT 1 FROM execution_stream_events
        WHERE role_id = ? AND window_id = ? AND stream_event_id BETWEEN ? AND ? LIMIT 1`);
      for (const { key, first, last } of batch) {
        if (committed.get(key.roleId, key.windowId, first, last)) port.notify(key);
      }
    } catch {
      // 连接故障时由心跳或重连从已提交游标恢复。
    }
  }
  db[recordInsert] = (key, id) => {
    const name = JSON.stringify([key.roleId, key.windowId]);
    const entry = pending.get(name);
    if (entry) {
      entry.first = Math.min(entry.first, id);
      entry.last = Math.max(entry.last, id);
    } else {
      if (!pending.size) queueMicrotask(flush);
      pending.set(name, { key, first: id, last: id });
    }
  };
  // 边界改变不产生普通事件。外层事务可能回滚，提交后复核再唤醒空闲订阅。
  db[recordBoundary] = (key, epoch, retained) => queueMicrotask(() => {
    if (!db.open || db.inTransaction) return;
    try {
      if (db.prepare(`SELECT 1 FROM conversation_stream_cursors WHERE role_id=? AND window_id=?
          AND stream_epoch=? AND retained_after=?`).get(key.roleId, key.windowId, epoch, retained)) port.notify(key);
    } catch {
      // 心跳仍会重新核对边界。
    }
  });
}

export function recordStreamBoundary(db: StreamConnection, key: StreamWakeKey, epoch: number, retained: number): void {
  db[recordBoundary]?.(key, epoch, retained);
}

export function recordStreamInsert(db: StreamConnection, key: StreamWakeKey, id: number): void {
  db[recordInsert]?.(key, id);
}
