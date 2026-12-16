import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { DialogueMode } from "../../domain/scene-ledger.js";

export interface StageProposalCandidate {
  to: string;
  evidence: string;
  confidence?: "high" | "medium" | undefined;
}

export interface StageEvidenceVersion {
  version: number;
  throughSequence: number;
  latestUserSequence: number;
}

export interface StageEntry {
  stageEntryId: string;
  stageEnteredAfterSequence: number;
}

type CandidateStatus = "pending" | "running" | "retry" | "insufficient" | "invalidated" | "applied" | "failed";

interface CandidateIdentity {
  windowId: string;
  dialogueMode: DialogueMode;
  anchorMessageId: string;
  executionId: string;
  fromStageId: string;
  cardRevision: number;
  stageEntryId: string;
  proposal: StageProposalCandidate | null;
}

export interface StageVerificationCandidate extends CandidateIdentity {
  status: CandidateStatus;
  evidenceVersion: number;
  attemptCount: number;
  ruleIds: string[];
}

interface CandidateRow extends Omit<StageVerificationCandidate, "proposal" | "ruleIds"> {
  proposalJson: string | null;
  ruleIdsJson: string;
}

const CANDIDATE_COLUMNS = `c.window_id AS windowId, c.dialogue_mode AS dialogueMode,
  c.anchor_message_id AS anchorMessageId, c.execution_id AS executionId,
  c.from_stage_id AS fromStageId, c.card_revision AS cardRevision, c.stage_entry_id AS stageEntryId,
  c.proposal_json AS proposalJson, c.status, c.evidence_version AS evidenceVersion,
  c.attempt_count AS attemptCount, c.rule_ids_json AS ruleIdsJson`;

const PENDING = "'pending', 'running', 'retry'";
const INITIAL_STAGE_ENTRY = "initial";
export const MAX_STAGE_VERIFICATION_ATTEMPTS = 3;

function mapCandidate(row: CandidateRow): StageVerificationCandidate {
  const { proposalJson, ruleIdsJson, ...candidate } = row;
  return {
    ...candidate,
    proposal: proposalJson === null ? null : JSON.parse(proposalJson) as StageProposalCandidate,
    ruleIds: JSON.parse(ruleIdsJson) as string[],
  };
}

export class StageVerificationStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  getStageEntry(windowId: string, lastTransitionMessageId?: string | null): StageEntry {
    const row = this.db.prepare(`SELECT stage_entry_id AS stageEntryId,
      stage_entered_after_sequence AS stageEnteredAfterSequence
      FROM window_stage_verification_scopes WHERE window_id = ?`).get(windowId) as StageEntry | undefined;
    if (row && row.stageEntryId !== INITIAL_STAGE_ENTRY) return row;
    // V46 及之前的窗口可从已经留下的流转锚恢复历史阶段的证据下界。
    const legacy = lastTransitionMessageId ? this.db.prepare(`SELECT sequence FROM messages
      WHERE window_id = ? AND message_id = ? AND deleted_at IS NULL`).get(windowId, lastTransitionMessageId) as
      { sequence: number } | undefined : undefined;
    return { stageEntryId: INITIAL_STAGE_ENTRY, stageEnteredAfterSequence: legacy?.sequence ?? 0 };
  }

  enterStage(windowId: string, throughSequence: number): StageEntry {
    const stageEntryId = randomUUID();
    this.db.prepare(`INSERT INTO window_stage_verification_scopes
      (window_id, stage_entry_id, stage_entered_after_sequence) VALUES (?, ?, ?)
      ON CONFLICT (window_id) DO UPDATE SET stage_entry_id = excluded.stage_entry_id,
        stage_entered_after_sequence = excluded.stage_entered_after_sequence`).run(windowId, stageEntryId, throughSequence);
    return { stageEntryId, stageEnteredAfterSequence: throughSequence };
  }

  readEvidence(windowId: string): StageEvidenceVersion {
    return this.db.prepare(`SELECT
      COALESCE((SELECT evidence_version FROM window_stage_verification_scopes WHERE window_id = @windowId), 0) AS version,
      COALESCE((SELECT sequence FROM messages WHERE window_id = @windowId AND deleted_at IS NULL
        AND is_opening = 0 AND (sender = 'user' OR status IN ('completed', 'interrupted', 'receipt_delivered'))
        ORDER BY sequence DESC LIMIT 1), 0) AS throughSequence,
      COALESCE((SELECT sequence FROM messages WHERE window_id = @windowId AND deleted_at IS NULL
        AND is_opening = 0 AND sender = 'user' ORDER BY sequence DESC LIMIT 1), 0) AS latestUserSequence`
    ).get({ windowId }) as StageEvidenceVersion;
  }

  /** 与正式回复一同提交，启动时可以重新找到尚未筛查或尚未结算的证据。 */
  enqueue(input: CandidateIdentity & { now: string }): boolean {
    const evidence = this.readEvidence(input.windowId);
    const result = this.db.prepare(`INSERT INTO stage_verification_candidates
      (anchor_message_id, window_id, execution_id, role_id, dialogue_mode, from_stage_id,
        card_revision, stage_entry_id, proposal_json, evidence_version, updated_at)
      SELECT @anchorMessageId, @windowId, @executionId, @roleId, @dialogueMode, @fromStageId,
        @cardRevision, @stageEntryId, @proposalJson, @evidenceVersion, @now
      FROM roles WHERE role_id = @roleId AND definition_revision = @cardRevision
      ON CONFLICT(anchor_message_id) DO NOTHING`).run({
      ...input,
      roleId: this.roleId,
      proposalJson: input.proposal === null ? null : JSON.stringify(input.proposal),
      evidenceVersion: evidence.version,
    });
    return result.changes === 1;
  }

  get(anchorMessageId: string): StageVerificationCandidate | null {
    const row = this.db.prepare(`SELECT ${CANDIDATE_COLUMNS}
      FROM stage_verification_candidates c WHERE c.anchor_message_id = ? AND c.role_id = ?`
    ).get(anchorMessageId, this.roleId) as CandidateRow | undefined;
    return row ? mapCandidate(row) : null;
  }

  /** 仅供新阶段首次承接。限定在原卡修订、本窗及已落库的复核，不读取提名或判词。 */
  appliedSceneSources(windowId: string, anchor: string, revision: number): string[] {
    const rows = this.db.prepare(`SELECT m.message_id AS id, m.deleted_at AS deleted, m.sender, m.channel
      FROM stage_verification_candidates c
      JOIN json_each(c.evidence_message_ids_json) e
      LEFT JOIN messages m ON m.message_id = e.value AND m.window_id = c.window_id
      WHERE c.role_id = ? AND c.window_id = ? AND c.anchor_message_id = ?
        AND c.card_revision = ? AND c.status = 'applied'
      ORDER BY m.sequence`).all(this.roleId, windowId, anchor, revision) as
        { id: string | null; deleted: string | null; sender: string; channel: string }[];
    // 混合证据中的短信可能包含更正。任何一项不可用时，整批不摘。
    if (rows.some(row => !row.id || row.deleted !== null || row.channel !== "scene")) return [];
    return rows.flatMap(row => row.sender === "user" && row.id ? [row.id] : []);
  }

  listPending(): StageVerificationCandidate[] {
    const rows = this.db.prepare(`SELECT ${CANDIDATE_COLUMNS}
      FROM stage_verification_candidates c JOIN messages m ON m.message_id = c.anchor_message_id
      WHERE c.role_id = ? AND c.status IN (${PENDING})
      ORDER BY m.sequence DESC`).all(this.roleId) as CandidateRow[];
    return rows.map(mapCandidate);
  }

  hasReviewedProposal(candidate: StageVerificationCandidate): boolean {
    if (candidate.proposal === null) return false;
    return this.db.prepare(`SELECT 1 FROM stage_verification_candidates c
      JOIN messages m ON m.message_id = c.anchor_message_id
      WHERE c.role_id = @roleId AND c.window_id = @windowId AND c.stage_entry_id = @stageEntryId
        AND c.card_revision = @cardRevision AND c.from_stage_id = @fromStageId
        AND c.anchor_message_id <> @anchorMessageId AND c.status = 'insufficient' AND c.attempt_count > 0
        AND m.deleted_at IS NULL AND m.status = 'completed'
        AND json_extract(c.proposal_json, '$.to') = @target AND trim(json_extract(c.proposal_json, '$.evidence')) = @evidence
      LIMIT 1`).get({
      roleId: this.roleId,
      windowId: candidate.windowId,
      stageEntryId: candidate.stageEntryId,
      cardRevision: candidate.cardRevision,
      fromStageId: candidate.fromStageId,
      anchorMessageId: candidate.anchorMessageId,
      target: candidate.proposal.to,
      evidence: candidate.proposal.evidence.trim(),
    }) !== undefined;
  }

  beginAttempt(anchorMessageId: string, evidenceVersion: number, ruleIds: readonly string[], now: string): boolean {
    const result = this.db.prepare(`UPDATE stage_verification_candidates
      SET status = 'running', rule_ids_json = @ruleIdsJson, evidence_version = @evidenceVersion,
          attempt_count = CASE WHEN evidence_version = @evidenceVersion THEN attempt_count + 1 ELSE 1 END,
          updated_at = @now
      WHERE role_id = @roleId AND anchor_message_id = @anchorMessageId
        AND @evidenceVersion = COALESCE((SELECT evidence_version FROM window_stage_verification_scopes
          WHERE window_id = stage_verification_candidates.window_id), 0)
        AND ((status = 'pending' AND evidence_version <= @evidenceVersion)
          OR (status = 'retry' AND evidence_version = @evidenceVersion AND attempt_count < @attemptLimit)
          OR (status IN ('running', 'retry', 'insufficient', 'failed') AND evidence_version < @evidenceVersion))`
    ).run({ roleId: this.roleId, anchorMessageId, evidenceVersion, ruleIdsJson: JSON.stringify(ruleIds),
      attemptLimit: MAX_STAGE_VERIFICATION_ATTEMPTS, now });
    return result.changes === 1;
  }

  finishAttempt(anchorMessageId: string, evidenceVersion: number,
    status: "retry" | "insufficient" | "invalidated" | "failed", now: string): void {
    this.db.prepare(`UPDATE stage_verification_candidates SET status = ?, updated_at = ?
      WHERE role_id = ? AND anchor_message_id = ? AND evidence_version = ? AND status = 'running'`
    ).run(status, now, this.roleId, anchorMessageId, evidenceVersion);
  }

  screenOut(anchorMessageId: string, evidenceVersion: number, now: string): void {
    this.db.prepare(`UPDATE stage_verification_candidates SET status = 'insufficient',
      evidence_version = @evidenceVersion, rule_ids_json = '[]', attempt_count = 0, updated_at = @now
      WHERE role_id = @roleId AND anchor_message_id = @anchorMessageId
        AND (status = 'pending' OR (status IN ('running', 'retry') AND evidence_version < @evidenceVersion))
        AND @evidenceVersion = COALESCE((SELECT evidence_version FROM window_stage_verification_scopes
          WHERE window_id = stage_verification_candidates.window_id), 0)`
    ).run({ roleId: this.roleId, anchorMessageId, evidenceVersion, now });
  }

  recoverInterrupted(): void {
    this.db.prepare(`UPDATE stage_verification_candidates
      SET status = CASE WHEN attempt_count < ? THEN 'retry' ELSE 'failed' END
      WHERE role_id = ? AND status = 'running'`).run(MAX_STAGE_VERIFICATION_ATTEMPTS, this.roleId);
  }

  invalidate(anchorMessageId: string, now: string): void {
    this.db.prepare(`UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = ?
      WHERE role_id = ? AND anchor_message_id = ? AND status IN (${PENDING})`
    ).run(now, this.roleId, anchorMessageId);
  }

  invalidateWindow(windowId: string, now: string): void {
    this.db.prepare(`UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = ?
      WHERE role_id = ? AND window_id = ? AND status IN (${PENDING})`
    ).run(now, this.roleId, windowId);
  }

  markApplied(anchorMessageId: string, ruleId: string, evidenceMessageIds: readonly string[], now: string): void {
    this.db.prepare(`UPDATE stage_verification_candidates SET status = 'applied', applied_rule_id = ?,
      evidence_message_ids_json = ?, updated_at = ? WHERE role_id = ? AND anchor_message_id = ?`
    ).run(ruleId, JSON.stringify(evidenceMessageIds), now, this.roleId, anchorMessageId);
  }
}
