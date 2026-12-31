import type Database from "better-sqlite3";
import { isAdminSeat } from "../../domain/admin-seat.js";
import type { MobileCognitionAuthority } from "../mobile/mobile-cognition-authority.js";
import { concernTopics } from "../../domain/concern-signal.js";
import { threadSpeech } from "../../domain/character-thread.js";

export interface ContactProjection {
  lastContactAt: number | null;
  talking: boolean;
  recent: boolean;
  answered: boolean;
}

export function mobileContactProjection(db: Database.Database, roleId: string, windowId: string,
    builtinKey: string | null, now: number, talking: boolean, topic: string,
    authority?: MobileCognitionAuthority, lastCall?: number, observedAt?: string): ContactProjection {
  const stamp = db.prepare(`SELECT max(m.created_at) FROM messages m JOIN mobile_submissions s USING(message_id)
    WHERE m.window_id=? AND m.channel='phone' AND m.sender='user' AND m.deleted_at IS NULL`).pluck().get(windowId);
  const at = Math.max(typeof stamp === "string" ? Date.parse(stamp) : 0, lastCall ?? 0);
  const recent = at > 0 && now >= at && now - at < 300000;
  // 普通角色只观察接触时间，不读取对方的正文、话题或情绪。
  const shared = isAdminSeat(builtinKey) && topic ? authority?.prepare(db, roleId, windowId, "concernTracking") : undefined;
  const replies = shared?.concernReplies(observedAt ? Date.parse(observedAt) : -Infinity, now);
  // 仅核对同一话题最新的本人分句。“已经”也可能表示仍在持续。
  const answered = replies?.flatMap(text => threadSpeech(text).clauses.reverse()).map(line => {
    const update = concernTopics(line).find(item => item.topicKey === topic);
    if (update) return update.closed;
    if (line.includes(topic)) return /好了|解决了|没事了|不用担心/u.test(line);
  }).find(value => value !== undefined) ?? false;
  return { lastContactAt: at || null, talking, recent, answered };
}
