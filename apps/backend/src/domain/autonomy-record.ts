export type AutonomyRecordKind = "blank" | "peer_receipt" | "operational" | "working_note" | "personal_scene" | "grounded_experience" | "authored_artifact" | "meaningful_change";
export type EvidenceDisposition = "priority" | "normal" | "context_only" | "excluded" | "review_required";
export type AutonomyFinish = "quiet" | "noted" | "produced" | "lived";
export const AUTONOMY_POLICY_VERSION = 1;
export type OutcomeProof = { reading: boolean; artifact: boolean; attempt: boolean; changed: boolean };
export type AutonomyOutcome = { kind: AutonomyRecordKind; digest: string; reason: string; meaningful: boolean };


/** 证据由宿主从已提交的回执取出。模型自报 produced 或描述离线行为都不能证明产出。 */
export function classifyAutonomyOutcome(text: string, proof: OutcomeProof, finish?: AutonomyFinish | "peer" | "failed"): AutonomyOutcome {
  const digest = text.trim().slice(0, 360);
  if (finish === "peer") return { kind: "peer_receipt", digest, reason: "PEER_RECEIPT", meaningful: false };
  if (finish === "quiet") return { kind: "blank", digest: "", reason: "QUIET", meaningful: false };
  if (finish === "failed") return { kind: "operational", digest: "", reason: "EXECUTION_FAILED", meaningful: false };
  if (proof.artifact) return { kind: "authored_artifact", digest, reason: "DRAFT_COMMITTED", meaningful: true };
  if (proof.reading || proof.attempt) return {
    kind: "grounded_experience", digest,
    reason: proof.reading ? "READING_ACCEPTED" : "ATTEMPT_VERIFIED", meaningful: true
  };
  if (proof.changed) return { kind: "meaningful_change", digest, reason: "PLAN_CHANGED", meaningful: true };
  // 仅在独处工具正式提交时成立。不给真实操作、工作成果或记忆整理提供凭证。
  if (finish === "lived" && digest) return { kind: "personal_scene", digest, reason: "PERSONAL_SCENE", meaningful: false };
  // 这次说过什么由主窗的发布回执证明，不能用它替独处收尾定性。
  if (!digest || /^(?:暂无|无事|没什么|安静结束|暂不联系|本轮角色间发言已送达)[。！.!]?$/u.test(digest))
    return { kind: "blank", digest: "", reason: "NO_ACTIVITY", meaningful: false };
  if (finish !== "noted" && /^(?:已安排|已发送|已提交|执行完毕|任务完成)/u.test(digest))
    return { kind: "operational", digest, reason: "OPERATION_RECEIPT", meaningful: false };
  return { kind: "working_note", digest, reason: "UNVERIFIED_NOTE", meaningful: false };
}
