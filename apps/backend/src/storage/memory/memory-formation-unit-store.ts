import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { evidenceRoundShieldSql, formationEligibleSql, sha256 } from "./evidence.js";
import type { NextSegment } from "./memory-store.js";

type Unit = {
  unit_id: string; evidence_id: string; domain: string; clue_key: string; span_start: number; span_end: number;
  attempt_count: number; status: string; source_revision: number
};
interface Effect { kind: string; id: string; version: number; body: string }
const ready = `FROM memory_formation_units u JOIN evidence_records er USING(evidence_id)
  JOIN evidence_processing ep USING(evidence_id) JOIN experience_references x USING(evidence_id)
  WHERE u.role_id=? AND u.status='repair_pending' AND ep.status IN ('processed','deferred')
    AND x.status<>'revoked' AND x.source_revision=u.source_revision AND u.attempt_count<2
    AND ${formationEligibleSql} AND NOT ${evidenceRoundShieldSql("er")}`;

export class MemoryFormationUnitStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }

  nextPriorityAt() {
    return this.db.prepare(`SELECT min(ap.eligible_at) FROM autonomy_evidence_policy ap
      JOIN evidence_processing ep USING(evidence_id) JOIN evidence_records er USING(evidence_id)
      WHERE ap.role_id=? AND ap.disposition='priority' AND ep.status='pending'
        AND ${formationEligibleSql} AND NOT ${evidenceRoundShieldSql("er")}`).pluck().get(this.roleId) as string | null;
  }

  nextRetry() {
    return this.db.prepare(`SELECT min(u.next_retry_at) ${ready}`).pluck().get(this.roleId) as string | null;
  }

  /** 每次外层调度只选一个原件。只重开与缺口相交的片段，上一轮的其他写入和来源不回放。 */
  prepareRepair(now: string) {
    return this.db.transaction(() => {
      const id = this.db.prepare(`SELECT u.evidence_id ${ready} AND u.next_retry_at<=?
        ORDER BY u.next_retry_at,u.rowid LIMIT 1`).pluck().get(this.roleId, now) as string | undefined;
      if (!id) return;
      this.db.prepare(`UPDATE memory_formation_units SET status='repairing',attempt_count=attempt_count+1,
        next_retry_at=NULL,updated_at=? WHERE role_id=? AND evidence_id=? AND status='repair_pending'
        AND next_retry_at<=? AND attempt_count<2`).run(now, this.roleId, id, now);
      this.db.prepare(`UPDATE memory_evidence_segments AS s SET status='pending',updated_at=? WHERE evidence_id=?
        AND EXISTS(SELECT 1 FROM memory_formation_units u WHERE u.evidence_id=s.evidence_id AND u.status='repairing'
          AND u.span_start<s.to_char AND u.span_end>s.from_char)`).run(now, id);
      this.db.prepare(`UPDATE evidence_processing SET status='failed',last_error_code='MEMORY_FORMATION_REPAIR',
        next_retry_at=?,updated_at=? WHERE evidence_id=?`).run(now, now, id);
      return id;
    }).immediate();
  }

  register(next: NextSegment[], batchId: string, now: string,
    formationClues: (text: string, offset: number, priority: boolean, original?: string) => { key: string; domain: string; start: number; end: number }[]) {
    const hints: { evidenceId: string; clue: string; domain: string }[] = [];
    this.db.transaction(() => {
      for (const { evidence: e, segment, content } of next) {
        const ref = this.db.prepare(`SELECT x.source_revision revision,x.actor_id actor,ap.disposition FROM experience_references x
          LEFT JOIN autonomy_evidence_policy ap USING(evidence_id) WHERE x.role_id=? AND x.evidence_id=? AND x.status<>'revoked'`)
          .get(this.roleId, e.evidenceId) as { revision: number; actor: string | null; disposition: string | null } | undefined;
        if (!ref) continue;
        const repairing = this.db.prepare(`SELECT * FROM memory_formation_units WHERE role_id=? AND evidence_id=?
          AND status='repairing' AND span_start<? AND span_end>?`).all(this.roleId, e.evidenceId, segment.toChar, segment.fromChar) as Unit[];
        if (repairing.length) {
          for (const u of repairing) {
            this.db.prepare("UPDATE memory_formation_units SET batch_id=?,updated_at=? WHERE unit_id=?").run(batchId, now, u.unit_id);
            hints.push({ evidenceId: e.evidenceId, clue: u.clue_key, domain: u.domain });
          }
          continue;
        }
        const text = Array.from(content).slice(segment.fromChar, segment.toChar).join("");
        const clues = formationClues(e.sourceKind === "message" || ref.disposition === "priority" ? text : "",
          segment.fromChar, ref.disposition === "priority", e.sourceKind === "message" && ref.actor === "player" ? content : "");
        for (const clue of clues) {
          const id = randomUUID();
          const added = this.db.prepare(`INSERT OR IGNORE INTO memory_formation_units VALUES (?,?,?,?,?,?,?,?,'pending',0,NULL,?,NULL,?)`)
            .run(id, this.roleId, e.evidenceId, ref.revision, clue.start, clue.end || segment.toChar, clue.domain, clue.key, batchId, now);
          if (added.changes) this.db.prepare("INSERT OR IGNORE INTO experience_derivations VALUES (?,'formation_unit',?)")
            .run(e.evidenceId, id);
          else this.db.prepare(`UPDATE memory_formation_units SET batch_id=?,updated_at=? WHERE role_id=? AND evidence_id=?
            AND source_revision=? AND span_start=? AND span_end=? AND domain=? AND clue_key=? AND status='pending'`)
            .run(batchId, now, this.roleId, e.evidenceId, ref.revision, clue.start, clue.end || segment.toChar, clue.domain, clue.key);
        }
      }
    }).immediate();
    return hints;
  }

  private effects(id: string) {
    return this.db.prepare(`WITH refs AS (SELECT target_kind k,target_id id FROM experience_derivations WHERE evidence_id=?)
      SELECT 'event' kind,e.event_id id,e.version,e.title||' '||e.summary body FROM refs JOIN memory_events e ON k='event' AND e.event_id=refs.id
      UNION ALL SELECT 'thread',t.thread_id,t.revision,t.description FROM refs JOIN character_threads t ON k='thread' AND t.thread_id=refs.id
        WHERE t.status NOT IN ('candidate','revoked')
      UNION ALL SELECT 'fact',f.fact_version_id,1,f.predicate||' '||f.value FROM refs JOIN memory_fact_versions f
        ON k='fact' AND f.fact_version_id=refs.id WHERE f.status='active'
      UNION ALL SELECT 'preference',p.preference_id,p.revision,p.description FROM refs JOIN learned_preferences p
        ON k='preference' AND p.preference_id=refs.id WHERE p.status IN ('active','locked')
      UNION ALL SELECT 'peer',p.id,1,p.description FROM peer_memories p WHERE p.role_id=? AND EXISTS
        (SELECT 1 FROM json_each(p.sources) j WHERE j.value=?)`).all(id, this.roleId, id) as Effect[];
  }

  settle(next: NextSegment[], batchId: string, now: string, coversClue: (key: string, text: string, source: string) => boolean) {
    let uncovered = false;
    for (const { evidence: e, content, segment } of next) {
      const units = this.db.prepare(`SELECT * FROM memory_formation_units WHERE role_id=? AND evidence_id=? AND batch_id=?
        AND status IN ('pending','repairing') AND span_start>=? AND span_end<=?`)
        .all(this.roleId, e.evidenceId, batchId, segment.fromChar, segment.toChar) as Unit[];
      if (!units.length) continue;
      const effects = this.effects(e.evidenceId);
      const chars = Array.from(content);
      for (const u of units) {
        const source = chars.slice(u.span_start, u.span_end).join("");
        const hits = effects.filter(t => coversClue(u.clue_key, t.body, source));
        for (const t of hits) {
          const key = sha256(JSON.stringify([u.unit_id, t.kind, t.id, t.version]));
          this.db.prepare(`INSERT OR IGNORE INTO memory_formation_effects VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(key, this.roleId, u.unit_id, batchId, u.domain, t.kind, t.id, t.version, "materialized", now);
        }

        const status = hits.length ? "already_covered" : u.clue_key === "ordinary" ? "no_value" : u.attempt_count >= 2 ? "needs_review" : "repair_pending";
        const retry = status === "repair_pending" ? new Date(Date.parse(now) + (u.attempt_count ? 120_000 : 30_000)).toISOString() : null;
        uncovered ||= status === "needs_review";
        this.db.prepare("UPDATE memory_formation_units SET status=?,next_retry_at=?,error_code=?,updated_at=? WHERE unit_id=?")
          .run(status, retry, status === "needs_review" ? "MEMORY_HIGH_VALUE_UNCOVERED" : null, now, u.unit_id);
      }
    }
    return uncovered;
  }

  /** 补偿调用本身失败同样受两次上限约束，不落入普通无限退避。 */
  failedRepair(batchId: string, now: string) {
    this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT DISTINCT evidence_id FROM memory_formation_units WHERE role_id=? AND batch_id=? AND status='repairing'`)
        .pluck().all(this.roleId, batchId) as string[];
      for (const id of rows) {
        this.db.prepare(`UPDATE memory_formation_units SET status=CASE WHEN attempt_count>=2 THEN 'needs_review' ELSE 'repair_pending' END,
          next_retry_at=CASE WHEN attempt_count<2 THEN ? END,error_code='MEMORY_HIGH_VALUE_UNCOVERED',updated_at=?
          WHERE evidence_id=? AND status='repairing'`).run(new Date(Date.parse(now) + 120_000).toISOString(), now, id);
        this.db.prepare("UPDATE memory_evidence_segments SET status='processed',updated_at=? WHERE evidence_id=? AND batch_id=?").run(now, id, batchId);
        this.db.prepare("UPDATE evidence_processing SET status='processed',next_retry_at=NULL,updated_at=? WHERE evidence_id=? AND last_batch_id=?")
          .run(now, id, batchId);
      }
    }).immediate();
  }
}
