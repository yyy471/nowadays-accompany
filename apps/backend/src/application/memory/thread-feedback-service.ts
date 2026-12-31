import type Database from "better-sqlite3";
import { nextThreadReview, playerThreadReply, type CharacterThread } from "../../domain/character-thread.js";
import { directAudience } from "../../domain/experience-visibility.js";
import { CharacterThreadStore } from "../../storage/memory/character-thread-store.js";
import { ThreadObservationStore, type Observation, type Feedback } from "../../storage/memory/thread-observation-store.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";

// 连发可在同一次领取里改口。按原件序号认最后一个有依据的回应，省略对象的叫停只承接本轮紧邻的话题。
function latestReply(topic: string, rows: readonly { id: string; content: string; roundId: string; adjacent?: number }[]) {
  let reply: { id: string; status: "declined" | "engaged" } | undefined;
  let previousRound: string | undefined;
  for (const row of rows) {
    const status = playerThreadReply(row.content)(topic, !!row.adjacent, previousRound === row.roundId);
    if (status) reply = { id: row.id, status };
    previousRound = status ? row.roundId : undefined;
  }
  return reply;
}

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

  private responses(o: Observation, now: string, topic: string) {
    const rows = this.observations.responses(o, now);
    const refs = interactionSources(this.db, this.roleId, rows.map(r => r.id), directAudience(this.roleId, o.windowId, "scene"));
    const sources = new Map(refs.map(ref => [ref.evidenceId, ref]));
    const eligible = rows.flatMap(row => {
      const source = sources.get(row.id);
      return source ? [{ ...row, content: source.content }] : [];
    });
    const rounds = new Map(eligible.map(row => [row.id, row.roundId]));
    return { rounds, reply: latestReply(topic, eligible) };
  }

  /** 观察的是已发消息的回应。即使下一次关怀还在冷却中，也必须原子结算。 */
  settleDeliveryFeedback(o: Observation, status: Feedback, now: string, ids: string[] = []) {
    return this.db.transaction(() => {
      const t = this.threads.get(o.threadId);
      if (!t || t.kind !== "concern" || t.status !== "active" || t.revision !== o.revision) return false;
      if (status !== "revoked") {
        if ((status === "unanswered" || status === "unobserved") && now < o.observeUntil) return false;
        const { rounds, reply } = this.responses(o, now, t.description);
        if (ids.some(id => !rounds.has(id)) || status === "unanswered" && new Set(ids.map(id => rounds.get(id))).size < 2) return false;
        if (reply ? status !== reply.status || ids.length !== 1 || ids[0] !== reply.id :
          status === "engaged" || status === "declined") return false;
      }
      if (!this.observations.settle(o, status, now, ids)) return false;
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
        const { rounds, reply } = this.responses(o, now, t.description);
        if (reply) {
          this.settleDeliveryFeedback(o, reply.status, now, [reply.id]);
        } else if (now >= o.observeUntil) {
          const byRound = new Map([...rounds].map(([id, round]) => [round, id]));
          this.settleDeliveryFeedback(o, byRound.size >= 2 ? "unanswered" : "unobserved", now, [...byRound.values()].slice(0, 2));
        }
      }
    }).immediate();
  }

  resume(windowId: string, executionId: string, now: string) {
    const rows = this.db.prepare(`SELECT x.evidence_id id FROM messages m JOIN experience_references x ON x.source_id=m.message_id
      WHERE x.role_id=? AND m.window_id=? AND m.processed_by_execution_id=? AND m.sender='user' AND x.story_time IS NULL
        AND x.scope_kind='direct' AND x.scope_id=m.window_id AND x.actor_id='player' ORDER BY m.sequence`)
      .pluck().all(this.roleId, windowId, executionId) as string[];
    const refs = interactionSources(this.db, this.roleId, rows, directAudience(this.roleId, windowId, "scene"));
    if (!refs.length) return;
    const sources = new Map(refs.map(ref => [ref.evidenceId, ref]));
    for (const t of this.threads.list("direct", now, false, true)) {
      if (t.status !== "cooled_off" || t.timeDomain === "story" || t.kind !== "concern") continue;
      const reply = latestReply(t.description, rows.flatMap(id => {
        const ref = sources.get(id);
        return ref && ref.occurredAt > (t.lastRaisedAt ?? "") ? [{ id, content: ref.content, roundId: executionId }] : [];
      }));
      if (reply?.status === "engaged")
        this.threads.transition(t, "active", "engaged", now, reply.id, { next: null, ignored: 0, feedback: true });
    }
  }
}
