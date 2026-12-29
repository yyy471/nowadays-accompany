import { RelationshipEpisodeStore } from "../../storage/memory/relationship-episode-store.js";
import { AutonomyScheduleStore } from "../../storage/conversation/autonomy-schedule-store.js";
import { CharacterThreadService } from "./character-thread-service.js";
import { LearnedPreferenceService } from "./learned-preference-service.js";
import type Database from "better-sqlite3";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { MainStageCandidateStore } from "../../storage/conversation/main-stage-candidate-store.js";

interface Pending {
  evidence_id: string | null;
  invalidation_id: string;
  target_kind: string;
  target_id: string;
  reason: string;
}

/** 来源的撤销与逐目标入队由 V63 触发器原子提交。重算不持有群房事务，也不等待模型。 */
export class MemoryInvalidationService {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  revoke(evidenceId: string, reason: string, now: string): boolean {
    return new ExperienceReferenceStore(this.db).revoke(this.roleId, evidenceId, reason, now);
  }

  invalidateRoom(roomId: string, seq: number, revision: number, now: string): void {
    this.db.prepare(`UPDATE experience_references SET status='revoked',revoked_reason='room_invalidated',updated_at=?
      WHERE role_id=? AND scope_kind='room' AND scope_id=? AND source_revision=? AND status<>'revoked'
      AND source_id IN (SELECT turnId FROM group_turn_mirrors WHERE roomId=? AND seq=? AND revision=?)`)
      .run(now, this.roleId, roomId, revision, roomId, seq, revision);
  }

  /** DL-57 更正的是某次解读。保留可核对的原话，不撤销同一原话支撑的无关结论。 */
  corrected(kind: "event" | "daily_summary", id: string, now: string): void {
    this.db.prepare(`INSERT INTO memory_derivation_invalidations
      SELECT lower(hex(randomblob(16))),?,d.evidence_id,'memory_correction',d.target_kind,d.target_id,'pending',?,?
      FROM experience_derivations d WHERE target_kind=? AND target_id=?`).run(this.roleId, now, now, kind, id);
    if (kind === "daily_summary") {
      // 手动核对并重写摘要后解除旧解读的隔离，原件撤回仍由来源权限独立阻断。
      this.db.prepare(`UPDATE memory_derivation_invalidations SET reason='correction_resolved',state='done',updated_at=?
        WHERE role_id=? AND target_kind='daily_summary' AND target_id=? AND reason='correction_dependency'`)
        .run(now, this.roleId, id);
      return;
    }
    this.db.prepare(`INSERT INTO memory_derivation_invalidations
      SELECT lower(hex(randomblob(16))),?,d.evidence_id,'correction_dependency',d.target_kind,d.target_id,'pending',?,?
        FROM experience_derivations d WHERE d.evidence_id IN
          (SELECT evidence_id FROM experience_derivations WHERE target_kind='event' AND target_id=?)
        AND ((target_kind='daily_summary' AND target_id=(SELECT refined_summary_id FROM memory_events WHERE event_id=?))
          OR (target_kind='diary' AND target_id IN (SELECT diary_id FROM diary_events WHERE event_id=?)))`)
      .run(this.roleId, now, now, id, id, id);
  }

  drain(now: string, limit = 128): number {
    return this.db.transaction(() => {
      const jobs = this.db.prepare(`SELECT invalidation_id,evidence_id,target_kind,target_id,reason FROM memory_derivation_invalidations
        WHERE role_id=? AND state='pending' ORDER BY created_at,rowid LIMIT ?`).all(this.roleId, limit) as Pending[];
      for (const job of jobs) {
        const {target_kind: kind, target_id: id} = job;
        // 仅追踪发生变化的原件修订或不可变版本。旧版本的失效不得回退到更早的叙事。
        const episodes=new RelationshipEpisodeStore(this.db,this.roleId);
        const affected = this.db.prepare(`SELECT target_id FROM projection_dependencies
          WHERE target_kind='relationship_episode' AND dependency_kind='experience' AND dependency_id=?
            AND dependency_revision=(SELECT source_revision FROM experience_references
              WHERE evidence_id=? AND role_id=? AND status='revoked')`)
          .pluck().all(job.evidence_id, job.evidence_id, this.roleId) as string[];
        for (const version of affected) episodes.close(version,"revoked",now);
        if (kind==="relationship_episode") {
          episodes.close(id,"revoked",now);
        } else if (kind==="project_step") {
          this.db.prepare(`UPDATE life_projects SET status='blocked',revision=revision+1,updated_at=?,next_review_at=NULL
            WHERE role_id=? AND project_id IN (SELECT project_id FROM life_project_steps WHERE step_id=?)
              AND status NOT IN ('blocked','abandoned')`).run(now,this.roleId,id);
        } else if (kind==="preference_version") {
          this.db.prepare(`UPDATE learned_preference_versions SET status='revoked',reason='source_revoked',
            effective_to=coalesce(effective_to,?) WHERE version_id=? AND role_id=?`).run(now,id,this.roleId);
        } else if (kind==="thread_observation") {
          this.db.prepare(`UPDATE thread_delivery_observations SET status='revoked',settled_at=?
            WHERE role_id=? AND observation_id=? AND status<>'revoked'`).run(now,this.roleId,id);
        } else if (kind==="concern_signal") {
          this.db.prepare("UPDATE concern_signals SET status='revoked',revision=revision+1 WHERE role_id=? AND signal_id=? AND status<>'revoked'")
            .run(this.roleId,id);
        } else if (kind==="schedule") {
          const schedules=new AutonomyScheduleStore(this.db,this.roleId);
          const s=schedules.get(id);
          // 前一版用户原件失效，不能误取消后来重新授权的版本。
          if (s && this.db.prepare("SELECT 1 FROM experience_references WHERE evidence_id=? AND source_id=? AND source_revision=?")
            .get(job.evidence_id,s.sourceMessageId,s.sourceRevision)) schedules.cancel(s,now,"SOURCE_REVOKED");
        } else if (kind==="share_candidate") {
          this.db.prepare(`UPDATE proactive_share_candidates SET status='cancelled',resolved_reason='SOURCE_REVOKED',updated_at=?
            WHERE role_id=? AND candidate_id=? AND status='pending'`).run(now,this.roleId,id);
        } else if (kind==="formation_unit") {
          this.db.prepare("UPDATE memory_formation_units SET status='revoked',next_retry_at=NULL,updated_at=? WHERE role_id=? AND unit_id=?")
            .run(now,this.roleId,id);
        } else if (kind === "thread") {
          new CharacterThreadService(this.db,this.roleId).invalidate(id,now);
        } else if (kind === "preference") {
          if (this.db.prepare("SELECT 1 FROM learned_preference_sources WHERE preference_id=? AND evidence_id=?")
            .get(id,job.evidence_id)) new LearnedPreferenceService(this.db,this.roleId).invalidate(id,now);
        } else if (kind === "fact") {
          // 一条独立原件仍可证明同一原子事实。不得给已关闭的版本重新赋予有效期。
          this.db.prepare(`UPDATE memory_fact_versions SET status='revoked', recorded_to=max(recorded_from,?),reason='source_revoked'
            WHERE role_id=? AND fact_version_id=? AND status IN ('candidate','active','disputed') AND locked=0
              AND NOT EXISTS (SELECT 1 FROM memory_fact_sources s JOIN experience_references r USING(evidence_id)
                WHERE s.fact_version_id=? AND r.role_id=? AND r.status<>'revoked')`).run(now, this.roleId, id, id, this.roleId);
        } else if (kind === "stage") {
          if (job.evidence_id) new MainStageCandidateStore(this.db, this.roleId).invalidateSource(job.evidence_id, now);
          this.db.prepare(`UPDATE stage_verification_candidates SET status='invalidated',updated_at=?
            WHERE role_id=? AND anchor_message_id=? AND status IN ('pending','running','retry')`).run(now, this.roleId, id);
        } else if (!["memory_correction","correction_dependency"].includes(job.reason) && ["event","daily_summary","diary"].includes(kind)) {
          // 自由文本不能靠删掉一个来源编号去掉旧句。撤下索引，剩余原件交由正常整理器重新生成。
          this.db.prepare("DELETE FROM memory_search_documents WHERE role_id=? AND record_type=? AND record_id=?")
            .run(this.roleId, kind, id);
          if (kind === "event") {
            const ids = this.db.prepare(`SELECT r.evidence_id FROM experience_derivations d JOIN experience_references r USING(evidence_id)
              JOIN evidence_processing p USING(evidence_id) WHERE d.target_kind='event' AND d.target_id=? AND r.role_id=?
                AND r.status<>'revoked' AND p.status='processed'`).pluck().all(id, this.roleId) as string[];
            if (ids.length) new MemoryStore(this.db).enqueueTrigger({roleId: this.roleId, kind: "manual", now});
            for (const source of ids) {
              this.db.prepare("DELETE FROM memory_evidence_segments WHERE evidence_id=?").run(source);
              this.db.prepare("UPDATE evidence_processing SET status='pending',last_batch_id=NULL,updated_at=? WHERE evidence_id=?").run(now, source);
            }
          }
        }
        this.db.prepare("UPDATE memory_derivation_invalidations SET state='done',updated_at=? WHERE invalidation_id=?")
          .run(now, job.invalidation_id);
      }
      return jobs.length;
    }).immediate();
  }
}
