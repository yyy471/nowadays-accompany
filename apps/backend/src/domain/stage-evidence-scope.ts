import { createHash } from "node:crypto";

import type { StageEvidencePolicy } from "./room-stage-policy.js";
export { STAGE_EVIDENCE_POLICIES, type RoomStagePolicyState, type StageEvidencePolicy } from "./room-stage-policy.js";

export interface StageEvidenceScope {
  roleId: string;
  target: "main" | "room";
  windowId?: string;
  roomId?: string;
  seatRoleId?: string;
  stageEntryId: string;
  cardRevision: number;
  currentStageId: string;
  policy: StageEvidencePolicy;
  policyRevision: number;
}

/** 在封存时冻结主线入口。补投不得按重启后的新卡重新解释旧棒。 */
export interface MainStageScope extends StageEvidenceScope {
  target: "main";
  roomId: string;
  windowId: string;
  ledgerVersion: number;
  evidenceVersion: number;
}

export interface StageEvidenceCandidate {
  candidateId: string;
  scope: StageEvidenceScope;
  ruleId: string;
  proposedStageId: string;
  sourceEvidenceIds: readonly string[];
  evidenceFingerprint: string;
  status: "pending" | "review_required" | "approved" | "rejected" | "applied" | "stale";
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export interface RoomStageDelivery {
  turnId: string;
  revision: number;
  roleId: string;
  scope: MainStageScope;
  policy: StageEvidencePolicy;
  policyRevision: number;
}

export interface StageEvidenceIdentity {
  evidenceId: string;
  sourceId: string;
  sourceRevision: number;
  contentHash: string;
}

/** 去掉投递顺序、重试次数、策略修订等非事实字段。不同的来源修订绝不共用回执。 */
export function stageEvidenceFingerprint(sources: readonly StageEvidenceIdentity[]): string {
  const keys = sources.map(s => JSON.stringify([s.evidenceId, s.sourceId, s.sourceRevision, s.contentHash]));
  return createHash("sha256").update(JSON.stringify([...new Set(keys)].sort())).digest("hex");
}
