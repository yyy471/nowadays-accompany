import type Database from "better-sqlite3";
import { isAdminSeat } from "../../domain/admin-seat.js";
import type { MobileCognitionAuthority } from "../mobile/mobile-cognition-authority.js";
import { sharesDetail } from "../../domain/dialogue-fact-classifier.js";

export interface ContactProjection {
  lastContactAt: number | null;
  talking: boolean;
  recent: boolean;
  answered: boolean;
}

export function mobileContactProjection(db: Database.Database, roleId: string, windowId: string,
    builtinKey: string | null, now: number, talking: boolean, topic: string,
    authority?: MobileCognitionAuthority, lastCall?: number): ContactProjection {
  const stamp = db.prepare(`SELECT max(m.created_at) FROM messages m JOIN mobile_submissions s USING(message_id)
    WHERE m.window_id=? AND m.channel='phone' AND m.sender='user' AND m.deleted_at IS NULL`).pluck().get(windowId);
  const at = Math.max(typeof stamp === "string" ? Date.parse(stamp) : 0, lastCall ?? 0);
  const recent = at > 0 && now >= at && now - at < 300000;
  // 普通角色只观察接触时间，不读取对方的正文、话题或情绪。
  const shared = isAdminSeat(builtinKey) && topic ? authority?.prepare(db, roleId, windowId, "concernTracking") : undefined;
  const answered = !!shared?.items.some(item => item.speaker === "user" && /好了|解决|没事|放心|已经|不用担心/u.test(item.summary) &&
    sharesDetail(item.summary, topic));
  return { lastContactAt: at || null, talking, recent, answered };
}
