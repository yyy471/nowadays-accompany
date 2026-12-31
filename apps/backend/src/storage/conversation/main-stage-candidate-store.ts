import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ExperienceReference } from "../../domain/experience-reference.js";
import { directAudience, experiencePermission } from "../../domain/experience-visibility.js";
import { stageEvidenceFingerprint, type MainStageScope, type RoomStagePolicyState,
  type StageEvidenceCandidate } from "../../domain/stage-evidence-scope.js";
import { ExperienceReferenceStore } from "../memory/experience-reference-store.js";

export type MainStageCandidate = StageEvidenceCandidate & { scope: MainStageScope };
type Row = Omit<MainStageCandidate, "scope" | "sourceEvidenceIds"> & MainStageScope & { sources: string };

const read = `SELECT candidate_id AS candidateId, role_id AS roleId, target_scope AS target,
  room_id AS roomId, window_id AS windowId, stage_entry_id AS stageEntryId, card_revision AS cardRevision,
  policy, policy_revision AS policyRevision, current_stage_id AS currentStageId, proposed_stage_id AS proposedStageId,
  evidence_version AS evidenceVersion, ledger_version AS ledgerVersion, rule_id AS ruleId,
  evidence_fingerprint AS evidenceFingerprint, status, reason, created_at AS createdAt, updated_at AS updatedAt,
  (SELECT json_group_array(evidence_id) FROM main_stage_candidate_sources s WHERE s.candidate_id=c.candidate_id) AS sources
  FROM main_stage_evidence_candidates c WHERE role_id=?`;
const identity = `role_id=@roleId AND target_scope=@target AND stage_entry_id=@stageEntryId
  AND card_revision=@cardRevision AND rule_id=@ruleId AND evidence_fingerprint=@evidenceFingerprint`;

function decode(row: Row): MainStageCandidate {
  const { candidateId, proposedStageId, ruleId, evidenceFingerprint, status, reason, createdAt, updatedAt, sources, ...scope } = row;
  return { candidateId, scope, proposedStageId, ruleId, evidenceFingerprint, status, reason, createdAt, updatedAt,
    sourceEvidenceIds: JSON.parse(sources) };
}

/** 所有改动由调用方的角色库短事务包住。房间只保存待投递身份，不保存复核原文。 */
export class MainStageCandidateStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  get(id: string) {
    const row = this.db.prepare(read + " AND candidate_id=?").get(this.roleId, id) as Row | undefined;
    return row && decode(row);
  }

  suggestions(roomId?: string) {
    const rows = this.db.prepare(read + " AND status='review_required'" + (roomId ? " AND room_id=?" : "") +
      " ORDER BY created_at,candidate_id").all(this.roleId, ...(roomId ? [roomId] : [])) as Row[];
    return rows.map(decode);
  }

  source(roomId: string, turnId: string, revision: number) {
    const row = this.db.prepare(`SELECT er.evidence_id AS id,m.content,m.seq,m.speakerRoleId
      FROM evidence_records er JOIN group_turn_mirrors m ON m.turnId=er.source_id
      WHERE er.role_id=? AND er.source_kind='group_turn' AND er.source_status='completed'
        AND er.source_id=? AND m.roomId=? AND m.revision=?`)
      .get(this.roleId, turnId, roomId, revision) as
      { id: string; content: string; seq: number; speakerRoleId: string | null } | undefined;
    if (!row) return;
    const ref = new ExperienceReferenceStore(this.db).get(this.roleId, row.id);
    if (!ref || ref.scope.kind !== "room" || ref.scope.roomId !== roomId || ref.sourceId !== turnId ||
        ref.sourceRevision !== revision || ref.status !== "completed" ||
        ref.contentHash !== createHash("sha256").update(row.content).digest("hex")) return;
    return { ...row, ref };
  }

  references(candidate: MainStageCandidate) {
    const store = new ExperienceReferenceStore(this.db);
    return candidate.sourceEvidenceIds.flatMap(id => store.get(this.roleId, id) ?? []);
  }

  prepare(scope: MainStageScope, ruleId: string, proposedStageId: string, refs: ExperienceReference[], now: string) {
    const evidenceFingerprint = stageEvidenceFingerprint(refs);
    const key = { ...scope, ruleId, evidenceFingerprint };
    if (this.db.prepare("SELECT 1 FROM stage_evidence_consumptions WHERE " + identity).get(key)) return;
    const candidateId = randomUUID();
    const added = this.db.prepare(`INSERT INTO main_stage_evidence_candidates
      (candidate_id,role_id,window_id,target_scope,room_id,stage_entry_id,card_revision,rule_id,evidence_fingerprint,
       ledger_version,evidence_version,policy,policy_revision,current_stage_id,proposed_stage_id,status,reason,created_at,updated_at)
      VALUES(@candidateId,@roleId,@windowId,@target,@roomId,@stageEntryId,@cardRevision,@ruleId,@evidenceFingerprint,
       @ledgerVersion,@evidenceVersion,@policy,@policyRevision,@currentStageId,@proposedStageId,'pending','',@now,@now)
      ON CONFLICT(role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint) DO NOTHING`)
      .run({ ...key, candidateId, proposedStageId, now });
    if (added.changes) {
      const link = this.db.prepare("INSERT INTO main_stage_candidate_sources VALUES(?,?)");
      const derive = this.db.prepare("INSERT OR IGNORE INTO experience_derivations VALUES(?,'stage',?)");
      for (const ref of refs) {
        link.run(candidateId, ref.evidenceId);
        derive.run(ref.evidenceId, candidateId);
      }
    }
    const row = this.db.prepare(read + " AND " + identity + " AND status='pending'").get(this.roleId, key) as Row | undefined;
    return row && decode(row);
  }

  consume(candidate: MainStageCandidate, now: string) {
    return this.db.prepare(`INSERT INTO stage_evidence_consumptions VALUES
      (@roleId,@target,@stageEntryId,@cardRevision,@ruleId,@evidenceFingerprint,@now)
      ON CONFLICT DO NOTHING`).run({ ...candidate.scope, ruleId: candidate.ruleId,
        evidenceFingerprint: candidate.evidenceFingerprint, now }).changes === 1;
  }

  consumed(candidate: MainStageCandidate) {
    return !!this.db.prepare("SELECT 1 FROM stage_evidence_consumptions WHERE " + identity)
      .get({ ...candidate.scope, ruleId: candidate.ruleId, evidenceFingerprint: candidate.evidenceFingerprint });
  }

  invalidateSource(evidenceId: string, now: string) {
    this.db.prepare(`UPDATE main_stage_evidence_candidates SET status='stale',reason='SOURCE_REVOKED',updated_at=?
      WHERE role_id=? AND status IN ('pending','review_required','approved') AND candidate_id IN
        (SELECT candidate_id FROM main_stage_candidate_sources WHERE evidence_id=?)`).run(now, this.roleId, evidenceId);
  }

  /** 中断后旧入口或授权已经失效时，不能只确认投递而遗留永久 pending。 */
  expirePending(roomId: string, turnId: string, revision: number, now: string) {
    this.db.prepare(`UPDATE main_stage_evidence_candidates SET status='stale',reason='CONTEXT_CHANGED',updated_at=?
      WHERE role_id=? AND room_id=? AND status='pending' AND candidate_id IN (
        SELECT s.candidate_id FROM main_stage_candidate_sources s JOIN experience_references r USING(evidence_id)
        WHERE r.scope_kind='room' AND r.scope_id=? AND r.source_id=? AND r.source_revision=?
      )`).run(now, this.roleId, roomId, roomId, turnId, revision);
  }

  change(candidate: MainStageCandidate, status: MainStageCandidate["status"], reason: string, now: string,
      entry: string | null = null) {
    return this.db.prepare(`UPDATE main_stage_evidence_candidates SET status=?,reason=?,updated_at=?,applied_entry_id=?
      WHERE candidate_id=? AND role_id=? AND status=?`)
      .run(status, reason, now, entry, candidate.candidateId, this.roleId, candidate.status).changes === 1;
  }

  reconcile(roomId: string, current: RoomStagePolicyState) {
    // 已经送审的建议不因用户升档而自动批准。撤回授权直接作废，迟到的模型无法再认领。
    this.db.prepare(`UPDATE main_stage_evidence_candidates SET policy_revision=@revision,updated_at=@updatedAt,
      policy=CASE WHEN @policy='allow_main_auto_apply' THEN policy ELSE @policy END,
      status=CASE WHEN @policy='isolated' THEN 'stale' ELSE status END,
      reason=CASE WHEN @policy='isolated' THEN 'POLICY_REVOKED' ELSE reason END
      WHERE role_id=@roleId AND room_id=@roomId AND status IN ('pending','review_required','approved')
        AND policy_revision<@revision`).run({ roleId: this.roleId, roomId, ...current });
  }

  /** 首次回到直聊只引述获准的玩家原话。撤回、换版、失去披露许可后不再传递原文。 */
  handoff(windowId: string, stageEntryId: string, revision: number, after: number, channel: "scene" | "phone",
      storyTime?: string) {
    const row = this.db.prepare(read + ` AND window_id=? AND status='applied' AND applied_entry_id=? AND card_revision=?
      AND NOT EXISTS (SELECT 1 FROM messages m JOIN message_scene_snapshots s ON s.message_id=m.message_id
        WHERE m.window_id=? AND m.sequence>? AND m.channel=? AND m.sender='assistant'
        AND m.is_opening=0 AND m.deleted_at IS NULL AND m.status='completed'
        AND json_extract(s.snapshot_json,'$.replyStageEntryId')=c.applied_entry_id
        AND json_extract(s.snapshot_json,'$.replyCardRevision')=c.card_revision)`)
      .get(this.roleId, windowId, stageEntryId, revision, windowId, after, channel) as Row | undefined;
    if (!row) return;
    const candidate = decode(row);
    const refs = this.references(candidate);
    if (!refs.length || stageEvidenceFingerprint(refs) !== candidate.evidenceFingerprint) return;
    const audience = directAudience(this.roleId, windowId, channel);
    if (storyTime !== undefined) audience.storyTime = storyTime;
    // 阶段已经生效。原话不可在此刻披露时，只承接阶段本身。
    if (refs.some(ref => !experiencePermission(ref, audience).mayDisclose)) return { sources: [], room: true };
    const quotes = refs.flatMap(ref => {
      const source = this.source(candidate.scope.roomId, ref.sourceId, ref.sourceRevision);
      return source && ref.actorId === "player" && source.content.length <= 300 ? [source.content] : [];
    });
    return { sources: quotes, room: true };
  }
}
