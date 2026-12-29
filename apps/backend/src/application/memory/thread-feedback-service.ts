import type Database from "better-sqlite3";
import { nextThreadReview, threadMatches, type CharacterThread } from "../../domain/character-thread.js";
import { directAudience } from "../../domain/experience-visibility.js";
import { CharacterThreadStore } from "../../storage/memory/character-thread-store.js";
import { ThreadObservationStore, type Observation, type Feedback } from "../../storage/memory/thread-observation-store.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";

const decline = /别再?(?:提|问|管|催)|不用再?(?:关心|提醒|问|担心)|不想(?:再)?聊|不要再?(?:问|提|催|提醒)/u;

export class ThreadFeedbackService {
  private readonly threads: CharacterThreadStore;
  private readonly observations: ThreadObservationStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.threads = new CharacterThreadStore(db, roleId);
    this.observations = new ThreadObservationStore(db, roleId);
  }

  delivered(thread: CharacterThread, messageId: string, windowId: string, now: string) {
    if (thread.kind !== "concern" || thread.timeDomain === "story") return;
    return this.observations.observe(thread, messageId, windowId, now);
  }

  /** 观察的是已发消息的回应。即使下一次关怀还在冷却中，也必须原子结算。 */
  settleDeliveryFeedback(o: Observation, status: Feedback, now: string, ids: string[] = []) {
    return this.db.transaction(() => {
      const t = this.threads.get(o.threadId);
      if (status !== "revoked") {
        if ((status === "unanswered" || status === "unobserved") && now < o.observeUntil) return false;
        const rows = this.observations.responses(o, now);
        const refs = interactionSources(this.db, this.roleId, rows.map(r => r.id), directAudience(this.roleId, o.windowId, "scene"));
        const evidence = new Set(refs.map(r => r.evidenceId));
        const rounds = new Set(rows.filter(r => evidence.has(r.id) && ids.includes(r.id)).map(r => r.roundId));
        if (ids.some(id => !evidence.has(id)) || status === "unanswered" && rounds.size < 2 ||
          (status === "engaged" || status === "declined") && !ids.length) return false;
      }
      if (!t || t.kind !== "concern" || t.status !== "active" || t.revision !== o.revision ||
        !this.observations.settle(o, status, now, ids)) return false;
      if (status === "revoked") return true;
      const ignored = status === "engaged" ? 0 : t.ignoredCount + Number(status === "unanswered");
      const stop = status === "declined" || ignored >= 2;
      this.threads.transition(t, stop ? "cooled_off" : "active", status, now, undefined,
        { next: stop ? null : nextThreadReview(now, ignored), ignored, feedback: true });
      return true;
    }).immediate();
  }

  reconcile(now: string) {
    this.db.transaction(() => {
      for (const o of this.observations.pending()) {
        const t = this.threads.get(o.threadId);
        if (!t || t.revision !== o.revision || t.status !== "active") {
          this.db.prepare(`UPDATE thread_delivery_observations SET status='revoked',settled_at=?
            WHERE observation_id=? AND status='awaiting_response'`).run(now, o.id);
          continue;
        }
        const rows = this.observations.responses(o, now);
        const refs = interactionSources(this.db, this.roleId, rows.map(r => r.id), directAudience(this.roleId, o.windowId, "scene"));
        const reply = refs.find(r => decline.test(r.content) || threadMatches(t.description, r.content) ||
          /^(好些了|好多了|没事了|还行|谢谢关心|已经好了)[。！!啦呀]*$/u.test(r.content));
        if (reply) {
          this.settleDeliveryFeedback(o, decline.test(reply.content) ? "declined" : "engaged", now, [reply.evidenceId]);
        } else if (now >= o.observeUntil) {
          const rounds = new Map(refs.map(r => [r.eventId, r.evidenceId]));
          this.settleDeliveryFeedback(o, rounds.size >= 2 ? "unanswered" : "unobserved", now, [...rounds.values()].slice(0, 2));
        }
      }
    }).immediate();
  }

  resume(windowId: string, executionId: string, now: string) {
    const rows = this.db.prepare(`SELECT x.evidence_id id FROM messages m JOIN experience_references x ON x.source_id=m.message_id
      WHERE x.role_id=? AND m.window_id=? AND m.processed_by_execution_id=? AND m.sender='user' AND x.story_time IS NULL`)
      .pluck().all(this.roleId, windowId, executionId) as string[];
    const refs = interactionSources(this.db, this.roleId, rows, directAudience(this.roleId, windowId, "scene"));
    if (!refs.length) return;
    for (const t of this.threads.list("direct", now, false, true)) {
      if (t.status !== "cooled_off" || t.timeDomain === "story" || t.kind !== "concern") continue;
      const r = refs.find(s => s.occurredAt > (t.lastRaisedAt ?? "") && !decline.test(s.content) && threadMatches(t.description, s.content));
      if (r) this.threads.transition(t, "active", "engaged", now, r.evidenceId, { next: null, ignored: 0, feedback: true });
    }
  }
}
