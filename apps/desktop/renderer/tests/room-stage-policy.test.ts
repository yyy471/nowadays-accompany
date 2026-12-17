import assert from 'node:assert/strict';
import test from 'node:test';
import { decisionPath, policyChange, stagePolicies, type RoomStageSettings } from '../src/conversation/room-stage-policy';

test('创建和编辑共用三档说明，明确影响、确认要求与手动锁定', () => {
  assert.deepEqual(Object.keys(stagePolicies), ['isolated', 'allow_main_review', 'allow_main_auto_apply']);
  assert.match(stagePolicies.isolated.hint, /群聊经历保留，主线阶段独立/u);
  assert.match(stagePolicies.allow_main_review.hint, /待确认建议/u);
  assert.match(stagePolicies.allow_main_auto_apply.hint, /可能自动改变角色主线阶段.*锁定/u);
});

test('策略保存只提交用户编辑时的独立修订，审核路径绑定角色与建议', () => {
  const snapshot: RoomStageSettings = { stageEvidencePolicy: 'allow_main_review', policyRevision: 7, suggestions: [] };
  assert.deepEqual(policyChange(snapshot, 'isolated'), { stageEvidencePolicy: 'isolated', expectedRevision: 7 });
  for (const action of ['approve', 'reject'] as const) {
    const path = decisionPath({ candidateId: 'item/1', roleId: 'role/2', roleName: '同名',
      currentStageTitle: '相识', proposedStageTitle: '同游', sources: [] }, action);
    assert.equal(path, '/v1/roles/role%2F2/stage-candidates/item%2F1/' + action);
  }
});
