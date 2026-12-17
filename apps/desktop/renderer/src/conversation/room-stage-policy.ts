import type { StageEvidencePolicy } from '../../../../backend/src/domain/room-stage-policy';
export type { StageEvidencePolicy };

export const stagePolicies = {
  isolated: {
    label: '主线独立',
    hint: '群聊经历保留，主线阶段独立。',
  },
  allow_main_review: {
    label: '由我确认',
    hint: '群聊经历通过主线复核后，会在这里生成待确认建议。核对原话后，由你决定是否改变主线阶段。',
  },
  allow_main_auto_apply: {
    label: '复核后自动推进',
    hint: '新封存的群聊经历通过独立复核后，可能自动改变角色主线阶段。已锁定的阶段不会改变。',
  },
} satisfies Record<StageEvidencePolicy, { label: string; hint: string }>;

export interface StageSuggestion {
  candidateId: string;
  roleId: string;
  roleName: string;
  currentStageTitle: string;
  proposedStageTitle: string;
  sources: { turnId: string; revision: number; seq: number; speaker: string; summary: string }[];
}

export interface RoomStageSettings {
  stageEvidencePolicy: StageEvidencePolicy;
  policyRevision: number;
  suggestions: StageSuggestion[];
}

export function policyChange(snapshot: RoomStageSettings, selected: StageEvidencePolicy) {
  return { stageEvidencePolicy: selected, expectedRevision: snapshot.policyRevision };
}

export function decisionPath(item: StageSuggestion, action: 'approve' | 'reject') {
  return '/v1/roles/' + encodeURIComponent(item.roleId) + '/stage-candidates/' +
    encodeURIComponent(item.candidateId) + '/' + action;
}
