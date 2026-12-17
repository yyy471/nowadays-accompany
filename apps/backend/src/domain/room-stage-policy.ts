/** 创建、设置和渲染器共享同一组可序列化策略值。 */
export const STAGE_EVIDENCE_POLICIES = ["isolated", "allow_main_review", "allow_main_auto_apply"] as const;
export type StageEvidencePolicy = typeof STAGE_EVIDENCE_POLICIES[number];

export interface RoomStagePolicyState {
  policy: StageEvidencePolicy;
  revision: number;
  updatedAt: string;
}
