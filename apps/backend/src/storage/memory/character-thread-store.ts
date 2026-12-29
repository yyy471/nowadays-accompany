import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CharacterThread, CharacterThreadStatus } from "../../domain/character-thread.js";

const select = `SELECT t.thread_id threadId,t.role_id roleId,t.kind,t.scope_key scopeKey,
  t.subject_ids_json subjects,t.description,t.status,t.salience,t.occurred_at occurredAt,t.story_deadline storyDeadline,
  t.next_eligible_at nextEligibleAt,t.expires_at expiresAt,t.half_life_hours halfLifeHours,t.last_raised_at lastRaisedAt,
  t.ignored_count ignoredCount,t.revision,t.topic_key topicKey,t.time_domain timeDomain,
  t.timeline_key timelineKey,t.event_at eventAt,t.last_confirmed_at lastConfirmedAt,
  (SELECT json_group_array(evidence_id) FROM character_thread_sources WHERE thread_id=t.thread_id) sources
  FROM character_threads t WHERE t.role_id=?`;

type Row = Omit<CharacterThread, "sourceEvidenceIds" | "subjectIds"> & { subjects: string; sources: string };
function mapThread({ subjects, sources, ...row }: Row): CharacterThread {
  for (const key of ["topicKey","eventAt","lastConfirmedAt","storyDeadline", "nextEligibleAt", "expiresAt", "halfLifeHours", "lastRaisedAt"] as const)
    if (row[key] === null) delete row[key];
  return { ...row, subjectIds: JSON.parse(subjects), sourceEvidenceIds: JSON.parse(sources) };
}

export class CharacterThreadStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }

  get(id: string) {
    const row = this.db.prepare(select + " AND t.thread_id=?").get(this.roleId, id) as Row | undefined;
    return row && mapThread(row);
  }

  related(kind: string, ids: readonly string[]) {
    const row = this.db.prepare(select + ` AND kind=? AND t.thread_id IN
      (SELECT thread_id FROM character_thread_sources WHERE evidence_id IN (SELECT value FROM json_each(?)))`)
      .get(this.roleId, kind, JSON.stringify(ids)) as Row | undefined;
    return row && mapThread(row);
  }

  list(scope: string, now: string, history = false, review = false, consideredSince?: string) {
    const rows = this.db.prepare(select + ` AND scope_key=? AND ` + (history
      ? "kind='promise' AND status NOT IN ('revoked','candidate')"
      : `status IN ('active','cooled_off') AND (? OR next_eligible_at IS NULL OR next_eligible_at<=?)
        AND (expires_at IS NULL OR expires_at>?)`) +
      (consideredSince ? ` AND NOT EXISTS (SELECT 1 FROM character_thread_transitions h
        WHERE h.thread_id=t.thread_id AND h.reason='considered' AND h.created_at>?)` : "") +
      " ORDER BY updated_at DESC,thread_id")
      .all(this.roleId, scope, ...(history ? [] : [Number(review), now, now]), ...(consideredSince ? [consideredSince] : [])) as Row[];
    return rows.map(mapThread);
  }

  insert(t: CharacterThread, now: string) {
    this.db.prepare(`INSERT INTO character_threads(thread_id,role_id,kind,scope_key,subject_ids_json,description,
      status,salience,occurred_at,story_deadline,expires_at,half_life_hours,revision,created_at,updated_at,
      topic_key,time_domain,timeline_key,event_at,last_confirmed_at)
      VALUES(?,?,?,?,?,?,'candidate',?,?,?,?,?,1,?,?,?,?,?,?,?)`)
      .run(t.threadId, this.roleId, t.kind, t.scopeKey, JSON.stringify(t.subjectIds), t.description, t.salience,
        t.occurredAt, t.storyDeadline ?? null, t.expiresAt ?? null, t.halfLifeHours ?? null, now, now,
        t.topicKey ?? t.description,t.timeDomain ?? "real_utc",t.timelineKey ?? "real",t.eventAt ?? t.occurredAt,t.occurredAt);
    for (const id of t.sourceEvidenceIds) this.link(t.threadId, id);
    this.transition(t, "active", "verified", now, t.sourceEvidenceIds[0]);
  }

  addSources(t: CharacterThread, ids: readonly string[], now: string) {
    const fresh = ids.filter(id => !t.sourceEvidenceIds.includes(id));
    if (!fresh.length) return t;
    for (const id of fresh.slice(1)) this.link(t.threadId, id);
    return this.transition(t, t.status, "source_added", now, fresh[0]);
  }

  private link(id: string, evidenceId: string) {
    this.db.prepare("INSERT OR IGNORE INTO character_thread_sources VALUES(?,?)").run(id, evidenceId);
  }

  transition(t: CharacterThread, status: CharacterThreadStatus, reason: string, now: string, evidenceId?: string,
    delivery?: { next: string | null; ignored: number; feedback?:boolean }) {
    const next = delivery?.next ?? (status === t.status ? t.nextEligibleAt : null);
    const row = this.db.prepare(`UPDATE character_threads SET status=?,revision=revision+1,updated_at=?,
        last_confirmed_at=coalesce(?,last_confirmed_at),last_raised_at=coalesce(?,last_raised_at),ignored_count=coalesce(?,ignored_count),next_eligible_at=?
      WHERE role_id=? AND thread_id=? AND revision=?`)
      .run(status, now, evidenceId || reason==="engaged" ? now : null, delivery && !delivery.feedback ? now : null, delivery?.ignored ?? null, next ?? null, this.roleId, t.threadId, t.revision);
    if (!row.changes) throw new Error("THREAD_REVISION_CONFLICT");
    if (evidenceId) this.link(t.threadId, evidenceId);
    this.db.prepare(`INSERT INTO character_thread_transitions
      (transition_id,thread_id,from_status,to_status,reason,evidence_id,revision,created_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), t.threadId, t.status, status, reason, evidenceId ?? null, t.revision + 1, now);
    return this.get(t.threadId)!;
  }

  history(id: string) {
    return this.db.prepare(`SELECT h.from_status fromStatus,h.to_status toStatus,h.reason,h.evidence_id evidenceId,
      h.revision,h.created_at createdAt FROM character_thread_transitions h JOIN character_threads t USING(thread_id)
      WHERE t.role_id=? AND h.thread_id=? ORDER BY h.revision`).all(this.roleId, id) as {
      fromStatus: CharacterThreadStatus; toStatus: CharacterThreadStatus; reason: string;
      evidenceId: string | null; revision: number; createdAt: string;
    }[];
  }
}
