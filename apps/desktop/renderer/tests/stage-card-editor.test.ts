import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import type { NowadaysStageCardSet, StageTransitionRule } from '../src/types';

test('阶段卡保存并读回保留显式证据字段，旧规则不补默认值，临时字段不随卡送出', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom' });
  t.after(() => vite.close());
  const { normalizeStageCardSetForSave, readStageCardSetClient, nextStageSummary, buildStageCardSummaryClient } =
    await vite.ssrLoadModule('/src/components/config/role/StageCardEditorSection.tsx');
  const rules: StageTransitionRule[] = [
    { toStageId: 'done', trigger: '共同核对。', exclude: '只收到转述。', evidenceMode: 'progressive', actorScope: 'mutual', minimumDistinctEvents: 3 },
    { toStageId: 'done', trigger: '已归档。', evidenceMode: 'event', actorScope: 'role', minimumDistinctEvents: 1 },
    { toStageId: 'done', trigger: '全部填完。', minimumDistinctEvents: 16 },
    { toStageId: 'done', trigger: '旧版条件。' },
  ];
  const card: NowadaysStageCardSet = {
    spec: 'nowadays.stage-card-bundle/v1', name: '原名', defaultStageId: 'start', greetings: [],
    stages: [
      { stageId: 'start', order: 1, title: '接件', profile: '接收材料。', examples: [],
        transitions: rules.map(rule => ({ ...rule, trigger: ` ${rule.trigger} `, draftOnly: true })) },
      { stageId: 'done', order: 2, title: '完成', profile: '已归档。', examples: [], transitions: [] },
    ],
  };
  const saved = normalizeStageCardSetForSave(card, ' 新名 ');
  assert.equal(saved.name, '新名');
  const next = { ...saved, stages: [{ ...saved.stages[0], title: '海边', profile: '更新正文' }, saved.stages[1]] };
  assert.equal(nextStageSummary(saved, '独立手写摘要 XYZ', next), '独立手写摘要 XYZ');
  assert.equal(nextStageSummary(saved, buildStageCardSummaryClient(saved), next), buildStageCardSummaryClient(next));
  assert.deepEqual(saved.stages[0].transitions, rules);
  const read = readStageCardSetClient(JSON.parse(JSON.stringify({ stageCardSet: saved })));
  assert.deepEqual(read?.stages.map(stage => stage.transitions), [rules, []]);
});
