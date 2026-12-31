import type Database from "better-sqlite3";
import { isAdminSeat } from "../../domain/admin-seat.js";
import type { MobileCognitionAuthority } from "../mobile/mobile-cognition-authority.js";
import { concernTopics, isConcernTopic, type ConcernSignal } from "../../domain/concern-signal.js";
import { threadSpeech } from "../../domain/character-thread.js";

export interface ContactProjection {
  lastContactAt: number | null;
  talking: boolean;
  recent: boolean;
  answered: boolean;
}

/** 一次筛选共用同一个授权快照。只回答指定话题，不把手机原话带进反思或普通对话。 */
export function mobileConcernCheck(db: Database.Database, roleId: string, windowId: string,
    builtinKey: string | null, now: number, authority?: MobileCognitionAuthority) {
  const shared = isAdminSeat(builtinKey) ? authority?.prepare(db, roleId, windowId, "concernTracking") : undefined;
  return (topic: string, observedAt?: string): boolean => {
    if (!shared) return false;
    const replies = shared.concernReplies(observedAt ? Date.parse(observedAt) : -Infinity, now);
    // 从新到旧按整条原话核对，保留同一条中承接前文的叫停和改口。
    if (isConcernTopic(topic)) {
      for (const reply of replies) {
        const update = concernTopics(reply).find(item => item.topicKey === topic);
        if (update) return update.closed;
      }
      return false;
    }
    // 旧版自定义牵挂没有标准话题。不能把这条宽松匹配用于已经排除他人近况的标准话题。
    const line = replies.flatMap(text => threadSpeech(text).clauses.reverse()).find(text => text.includes(topic));
    return !!line && /好了|解决了|没事了|不用担心/u.test(line);
  };
}

export function mobileContactProjection(db: Database.Database, roleId: string, windowId: string,
    builtinKey: string | null, now: number, talking: boolean, topic: string,
    authority?: MobileCognitionAuthority, lastCall?: number, observedAt?: string,
    otherConcerns: readonly ConcernSignal[] = []): ContactProjection {
  const stamp = db.prepare(`SELECT max(m.created_at) FROM messages m JOIN mobile_submissions s USING(message_id)
    WHERE m.window_id=? AND m.channel='phone' AND m.sender='user' AND m.deleted_at IS NULL`).pluck().get(windowId);
  const at = Math.max(typeof stamp === "string" ? Date.parse(stamp) : 0, lastCall ?? 0);
  const recent = at > 0 && now >= at && now - at < 300000;
  // 普通角色只观察接触时间，不读取对方的正文、话题或情绪。
  const check = topic || otherConcerns.length ? mobileConcernCheck(db, roleId, windowId, builtinKey, now, authority) : undefined;
  const answered = !!check && (!!topic && check(topic, observedAt) || otherConcerns.some(s => check(s.topicKey, s.observedAt)));
  return { lastContactAt: at || null, talking, recent, answered };
}
