import { maxStageEvidenceSequences } from "../../domain/stage-evidence-contract.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/mobile-history.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { DialogueMode, SceneProgressionState } from "../../domain/scene-ledger.js";
import { readStageCardSetFromPayload, resolveActiveStage } from "../../domain/stage-card.js";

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

export interface StageActivationInput {
  windowId: string;
  dialogueMode: DialogueMode;
  anchorMessageId: string;
  fromStageId: string;
  toStageId: string;
  expectedVersion: number;
  candidate: StageVerificationCandidate;
  evidence: StageEvidenceVersion;
  ruleId: string;
  evidenceMessageIds: readonly string[];
  now: string;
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

interface EvidenceSource {
  id: string;
  sequence: number;
  sender: string;
  channel: string;
  content: string;
}

/** 不复制原文。任何一条来源被改写、替换或移到别的渠道后，不再以获准证据名义引用这批话。 */
function sourceHash(rows: readonly EvidenceSource[]): string {
  const hash = createHash("sha256");
  for (const row of rows) hash.update(JSON.stringify([row.id, row.sequence, row.sender, row.channel, row.content]));
  return hash.digest("hex");
}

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

  enterStage(windowId: string, throughSequence: number, restoredEntryId?: string | null): StageEntry {
    const stageEntryId = restoredEntryId ?? randomUUID();
    // 同名重入、手动锁定和直聊复核都会替换入口。正在本事务提交的 approved 单独结算。
    this.db.prepare(`UPDATE main_stage_evidence_candidates SET status='stale',reason='ENTRY_CHANGED',
      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE role_id=? AND window_id=?
        AND status IN ('pending','review_required') AND stage_entry_id<>?`).run(this.roleId, windowId, stageEntryId);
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
    const rows = this.db.prepare(`SELECT m.message_id AS id, m.sequence, m.sender, m.channel, m.content,
        json_extract(s.snapshot_json, '$.activationSourceHash') AS sourceHash
      FROM stage_verification_candidates c
      JOIN message_scene_snapshots s ON s.message_id = c.anchor_message_id AND s.role_id = c.role_id AND s.window_id = c.window_id
      JOIN json_each(c.evidence_message_ids_json) e
      JOIN messages m ON m.message_id = e.value AND m.window_id = c.window_id
      WHERE c.role_id = ? AND c.window_id = ? AND c.anchor_message_id = ?
        AND c.card_revision = ? AND c.status = 'applied' AND m.deleted_at IS NULL AND m.is_opening = 0
      ORDER BY m.sequence, m.message_id`).all(this.roleId, windowId, anchor, revision) as
        (EvidenceSource & { sourceHash: string | null })[];
    // 混合证据中的短信可能包含更正。旧快照无摘要或任一来源缺失时仍保留阶段，只省略引文。
    if (!rows[0]?.sourceHash || rows.some(row => row.channel !== "scene") || rows[0].sourceHash !== sourceHash(rows)) return [];
    return rows.filter(row => row.sender === "user").map(row => row.id);
  }

  listPending(): StageVerificationCandidate[] {
    const rows = this.db.prepare(`SELECT ${CANDIDATE_COLUMNS}
      FROM stage_verification_candidates c JOIN messages m ON m.message_id = c.anchor_message_id
      WHERE c.role_id = ? AND c.status IN (${PENDING})
      ORDER BY m.sequence DESC`).all(this.roleId) as CandidateRow[];
    return rows.map(mapCandidate);
  }

  previousFailedNomination(candidate: StageVerificationCandidate): StageVerificationCandidate | null {
    const row = this.db.prepare(`SELECT ${CANDIDATE_COLUMNS}
      FROM stage_verification_candidates c JOIN messages m ON m.message_id = c.anchor_message_id
      WHERE c.role_id = ? AND c.window_id = ? AND c.stage_entry_id = ? AND c.card_revision = ?
        AND c.from_stage_id = ? AND m.deleted_at IS NULL AND m.status = 'completed'
        AND m.sequence < (SELECT sequence FROM messages WHERE message_id = ?)
      ORDER BY m.sequence DESC LIMIT 1`).get(this.roleId, candidate.windowId, candidate.stageEntryId,
        candidate.cardRevision, candidate.fromStageId, candidate.anchorMessageId) as CandidateRow | undefined;
    if (row?.status !== "failed" || row.proposalJson === null) return null;
    const prior = mapCandidate(row);
    // 上轮物理预算不足是已结算结果。下一轮有新证据仍可召回，但不能仅凭旧提名反复唤醒。
    return this.getBudgetRejection(prior.anchorMessageId) ? null : prior;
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

  /** 预算预检可能没有任何模型请求。复用原现场快照的扩展标志，不写虚假用量或污染提名。 */
  recordBudgetRejection(anchorMessageId: string, evidenceVersion: number, ruleIds: readonly string[]): void {
    if (!ruleIds.length) return;
    this.db.prepare(`UPDATE message_scene_snapshots SET change_flags_json =
      json_set(change_flags_json, '$.stageVerification', json(@diagnostic))
      WHERE message_id = @anchorMessageId AND role_id = @roleId AND EXISTS (
        SELECT 1 FROM stage_verification_candidates c WHERE c.anchor_message_id = @anchorMessageId
          AND c.role_id = @roleId AND c.status = 'running' AND c.evidence_version = @evidenceVersion)`
    ).run({ anchorMessageId, roleId: this.roleId, evidenceVersion, diagnostic: JSON.stringify({
      code: "EVIDENCE_BUDGET_EXCEEDED", evidenceVersion, ruleIds,
    }) });
  }

  getBudgetRejection(anchorMessageId: string) {
    const result = this.db.prepare(`SELECT json_extract(change_flags_json, '$.stageVerification')
      FROM message_scene_snapshots WHERE role_id = ? AND message_id = ?`).pluck()
      .get(this.roleId, anchorMessageId);
    return typeof result === "string"
      ? JSON.parse(result) as { code: "EVIDENCE_BUDGET_EXCEEDED"; evidenceVersion: number; ruleIds: string[] }
      : null;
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

  /** 只在账本提交事务内调用。以库内当前卡的出边顺序重建规则编号，提名和判词不能指定别的目标。 */
  checkActivation(input: StageActivationInput, progression: SceneProgressionState | undefined):
    { sequence: number; previousFloor: number; sourceHash: string } | { reason: string } {
    const { windowId, anchorMessageId, fromStageId, candidate, ruleId } = input;
    const role = this.db.prepare(`SELECT r.definition_revision, r.definition_payload_json
      FROM roles r JOIN windows w USING (role_id) WHERE r.role_id = ? AND w.window_id = ?`)
      .get(this.roleId, windowId) as { definition_revision: number; definition_payload_json: string } | undefined;
    if (!role || role.definition_revision !== candidate.cardRevision) return { reason: "CARD_CHANGED" };
    let card;
    try {
      card = readStageCardSetFromPayload(JSON.parse(role.definition_payload_json));
    } catch {
      return { reason: "CARD_UNAVAILABLE" };
    }
    if (!card || card.stages.length < 2) return { reason: "CARD_UNAVAILABLE" };
    const current = resolveActiveStage(card, progression);
    if (current.stageId !== fromStageId) return { reason: "STAGE_ALREADY_CHANGED" };
    const rule = current.transitions.find((_, i) => ruleId === `rule-${i + 1}`);
    if (!rule || rule.toStageId !== input.toStageId) return { reason: "RULE_MISMATCH" };

    const entry = this.getStageEntry(windowId, progression?.lastTransitionMessageId);
    if (entry.stageEntryId !== candidate.stageEntryId) return { reason: "STAGE_ENTRY_CHANGED" };
    const evidence = this.readEvidence(windowId);
    if (evidence.version !== input.evidence.version || evidence.throughSequence !== input.evidence.throughSequence ||
        evidence.latestUserSequence !== input.evidence.latestUserSequence) return { reason: "EVIDENCE_CHANGED" };
    const running = this.get(anchorMessageId);
    if (running?.status !== "running" || candidate.status !== "running" ||
        running.attemptCount !== candidate.attemptCount || running.evidenceVersion !== evidence.version ||
        candidate.evidenceVersion !== evidence.version || candidate.anchorMessageId !== anchorMessageId ||
        running.cardRevision !== candidate.cardRevision || running.stageEntryId !== entry.stageEntryId ||
        running.windowId !== windowId || candidate.windowId !== windowId || running.executionId !== candidate.executionId ||
        running.dialogueMode !== input.dialogueMode || candidate.dialogueMode !== input.dialogueMode ||
        running.fromStageId !== fromStageId || candidate.fromStageId !== fromStageId ||
        !running.ruleIds.includes(ruleId) || !candidate.ruleIds.includes(ruleId)) return { reason: "CANDIDATE_INACTIVE" };

    const anchor = this.db.prepare(`SELECT m.sequence FROM messages m
      JOIN executions e ON e.execution_id = m.execution_id AND e.window_id = m.window_id
      JOIN message_scene_snapshots s ON s.message_id = m.message_id AND s.window_id = m.window_id AND s.sequence = m.sequence
      WHERE m.message_id = @anchorMessageId AND m.window_id = @windowId AND s.role_id = @roleId
        AND m.sequence > @after AND m.sender = 'assistant' AND m.channel = 'scene' AND m.status = 'completed'
        AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL} AND m.is_opening = 0 AND e.execution_id = @executionId
        AND e.role_id = @roleId AND e.status = 'completed' AND e.trigger_type <> 'autonomous'
        AND json_extract(s.snapshot_json, '$.replyStageOnly') IS NOT 1
        AND json_extract(s.snapshot_json, '$.replyStageId') = @fromStageId
        AND COALESCE(json_extract(s.snapshot_json, '$.replyStageEntryId'), @stageEntryId) = @stageEntryId
        AND COALESCE(json_extract(s.snapshot_json, '$.replyCardRevision'), @cardRevision) = @cardRevision`)
      .get({ ...candidate, roleId: this.roleId, after: entry.stageEnteredAfterSequence }) as { sequence: number } | undefined;
    if (!anchor) return { reason: "ANCHOR_MISSING" };
    const ids = input.evidenceMessageIds;
    if (!ids.length || ids.length > maxStageEvidenceSequences(rule) || new Set(ids).size !== ids.length) return { reason: "EVIDENCE_INVALID" };
    // 既往证据可以作补充。锚后的更正会触发重判，但不能替这次角色落笔提供新正证。
    const matched = this.db.prepare(`SELECT m.message_id AS id, m.sequence, m.sender, m.channel, m.content
      FROM messages m WHERE m.message_id IN (SELECT value FROM json_each(?) WHERE type = 'text')
        AND m.window_id = ? AND m.sequence <= ? AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL} AND m.is_opening = 0
        AND ((m.sender = 'user' AND m.status IN ('received', 'pending')) OR
          (m.sender = 'assistant' AND m.status IN ('completed', 'interrupted', 'receipt_delivered') AND m.content <> ''))
      ORDER BY m.sequence, m.message_id`)
      .all(JSON.stringify(ids), windowId, anchor.sequence) as EvidenceSource[];
    if (matched.length !== ids.length || matched.at(-1)!.sequence <= entry.stageEnteredAfterSequence) {
      return { reason: "EVIDENCE_INVALID" };
    }
    return { sequence: anchor.sequence, previousFloor: entry.stageEnteredAfterSequence, sourceHash: sourceHash(matched) };
  }

  markApplied(input: StageActivationInput): void {
    const saved = this.db.prepare(`UPDATE stage_verification_candidates SET status = 'applied', applied_rule_id = ?,
      evidence_message_ids_json = ?, updated_at = ? WHERE role_id = ? AND anchor_message_id = ?
        AND status = 'running' AND evidence_version = ? AND attempt_count = ?`
    ).run(input.ruleId, JSON.stringify(input.evidenceMessageIds), input.now, this.roleId, input.anchorMessageId,
      input.evidence.version, input.candidate.attemptCount);
    if (!saved.changes) throw new Error("STAGE_VERIFICATION_ATTEMPT_LOST");
  }

  /** 最近一次手动切换可能早于本轮、晚于上一条快照。撤回自动生效锚时恢复实际落笔阶段。 */
  previousProgression(windowId: string, anchor: string, entry: StageEntry) {
    // 连续流转后撤回，必须找回上一生效锚的真实入阶段记录，才能沿用已消费的渠道和继续撤回。
    return this.db.prepare(`SELECT c.from_stage_id AS currentStageId, m.status,
      ps.message_id AS lastTransitionMessageId, json_extract(ps.snapshot_json, '$.activationEntryId') AS restoredEntryId,
      json_extract(s.snapshot_json, '$.previousProgression.afterSequence') AS afterSequence
      FROM stage_verification_candidates c
      JOIN roles r ON r.role_id = c.role_id AND r.definition_revision = c.card_revision
      JOIN message_scene_snapshots s ON s.message_id = c.anchor_message_id AND s.role_id = c.role_id AND s.window_id = c.window_id
      JOIN messages m ON m.message_id = s.message_id AND m.window_id = s.window_id AND m.sequence = s.sequence
      LEFT JOIN stage_verification_candidates p
        ON p.anchor_message_id = json_extract(s.snapshot_json, '$.previousProgression.lastTransitionMessageId')
        AND p.role_id = c.role_id AND p.window_id = c.window_id AND p.card_revision = c.card_revision AND p.status = 'applied'
      LEFT JOIN messages pm ON pm.message_id = p.anchor_message_id AND pm.window_id = p.window_id AND pm.execution_id = p.execution_id
        AND pm.channel = 'scene' AND pm.sender = 'assistant' AND pm.status = 'completed'
        AND pm.deleted_at IS NULL AND pm.is_opening = 0 AND pm.sequence < m.sequence
      LEFT JOIN message_scene_snapshots ps ON ps.message_id = pm.message_id AND ps.window_id = pm.window_id
        AND ps.role_id = p.role_id AND ps.sequence = pm.sequence
        AND json_extract(ps.snapshot_json, '$.activationEntryId') = c.stage_entry_id
        AND json_extract(ps.snapshot_json, '$.progression.currentStageId') = c.from_stage_id
        AND json_extract(ps.snapshot_json, '$.progression.lastTransitionMessageId') = pm.message_id
      WHERE c.role_id = ? AND c.window_id = ? AND c.anchor_message_id = ? AND c.status = 'applied'
        AND json_extract(s.snapshot_json, '$.activationEntryId') = ?
        AND json_extract(s.snapshot_json, '$.previousProgression.currentStageId') = c.from_stage_id`)
      .get(this.roleId, windowId, anchor, entry.stageEntryId) as
        { currentStageId: string; lastTransitionMessageId: string | null; afterSequence: number;
          restoredEntryId: string | null; status: string } | undefined;
  }
}
