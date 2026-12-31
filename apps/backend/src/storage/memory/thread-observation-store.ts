import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CharacterThread } from "../../domain/character-thread.js";
import { conveysConcern } from "../../domain/concern-signal.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/mobile-history.js";
import { LIVE_MESSAGE_SQL } from "./experience-reference-store.js";

export type Feedback = "engaged" | "declined" | "unanswered" | "unobserved" | "revoked";
export type Observation = {
  id: string; threadId: string; revision: number; messageId: string; windowId: string;
  raisedAt: string; observeUntil: string; status: Feedback | "awaiting_response"
};
export class ThreadObservationStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }
  pending() {
    return this.db.prepare(`SELECT observation_id id,thread_id threadId,thread_revision revision,message_id messageId,
      scope_key windowId,raised_at raisedAt,observe_until observeUntil,status FROM thread_delivery_observations
      WHERE role_id=? AND status='awaiting_response'`).all(this.roleId) as Observation[];
  }
  observe(t: CharacterThread, messageId: string, windowId: string, now: string) {
    if (t.status !== "active" || t.expiresAt && t.expiresAt <= now) return;
    const content = this.db.prepare(`SELECT m.content FROM messages m JOIN experience_references r ON r.source_id=m.message_id
      JOIN executions x ON x.execution_id=m.execution_id AND x.role_id=r.role_id
      WHERE m.message_id=? AND r.role_id=? AND m.window_id=? AND m.sender='assistant' AND m.status='completed'
        AND m.deleted_at IS NULL AND r.scope_kind='direct' AND r.status='completed' AND r.story_time IS NULL
        AND x.trigger_type='autonomous' AND ${DESKTOP_MODEL_MESSAGE_SQL}`).pluck().get(messageId, this.roleId, windowId);
    if (typeof content !== "string" || !conveysConcern(t.description, phoneSpeech(content))) return;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO thread_delivery_observations VALUES (?,?,?,?,?,?,?,?,'awaiting_response',NULL,NULL)`)
      .run(id, this.roleId, t.threadId, t.revision, messageId, windowId, now, new Date(Date.parse(now) + 2 * 3_600_000).toISOString());
    this.db.prepare(`INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'thread_observation',?
      FROM experience_references WHERE role_id=? AND status='completed' AND
      (source_id=? OR evidence_id IN (SELECT evidence_id FROM character_thread_sources WHERE thread_id=?))`)
      .run(id, this.roleId, messageId, t.threadId);
    return id;
  }
  responses(o: Observation, now: string) {
    const until = Date.parse(now) < Date.parse(o.observeUntil) ? now : o.observeUntil;
    // 按窗口原序号核对紧邻关系。只看筛选后的第一条玩家来信会跳过中途的其他来信或角色发言。
    return this.db.prepare(`SELECT x.evidence_id id,m.processed_by_execution_id roundId,
        m.sequence=sent.sequence+1 adjacent FROM messages m
      JOIN messages sent ON sent.message_id=? AND sent.window_id=m.window_id AND sent.sequence<m.sequence
      JOIN experience_references x ON x.source_id=m.message_id AND x.scope_id=m.window_id
      WHERE x.role_id=? AND m.window_id=? AND m.created_at>? AND m.created_at<=? AND m.sender='user'
        AND x.scope_kind='direct' AND x.status='completed' AND x.actor_id='player' AND x.story_time IS NULL
        AND m.processed_by_execution_id IS NOT NULL AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
      ORDER BY m.sequence LIMIT 100`).all(o.messageId, this.roleId, o.windowId, o.raisedAt, until) as {
        id: string; roundId: string; adjacent: number
      }[];
  }
  settle(o: Observation, status: Feedback, now: string, ids: string[]) {
    const changed = this.db.prepare(`UPDATE thread_delivery_observations SET status=?,response_evidence_id=?,settled_at=?
      WHERE role_id=? AND observation_id=? AND thread_id=? AND thread_revision=? AND status='awaiting_response'
      AND message_id=? AND scope_key=? AND raised_at=? AND observe_until=? AND raised_at<=?
      AND EXISTS (SELECT 1 FROM character_threads WHERE role_id=? AND thread_id=? AND revision=?)`)
      .run(status, ids.at(-1) ?? null, now, this.roleId, o.id, o.threadId, o.revision, o.messageId, o.windowId,
        o.raisedAt, o.observeUntil, now, this.roleId, o.threadId, o.revision).changes;
    if (changed) for (const id of ids) this.db.prepare(`INSERT OR IGNORE INTO experience_derivations VALUES (?,'thread_observation',?)`).run(id, o.id);
    return !!changed;
  }
}
