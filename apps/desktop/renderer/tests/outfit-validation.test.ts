// 服饰草稿校验的纯逻辑测试（DL-205）。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from 'node:test';
import assert from 'node:assert/strict';
import { outfitIssues } from '../src/components/appearance/outfit-validation.ts';

test('名称与素材显示名都有效时没有问题', () => {
  assert.deepEqual(outfitIssues('居家服', {}), []);
  assert.deepEqual(outfitIssues('居家服', { 'asset-1': '正视图' }), []);
});

test('服饰名称裁剪后为空时报在名称字段', () => {
  assert.deepEqual(outfitIssues('', {}), [{ field: 'name', message: '请填写服饰名称。' }]);
  assert.deepEqual(outfitIssues('   ', {}), [{ field: 'name', message: '请填写服饰名称。' }]);
});

test('已改动的素材显示名裁剪后为空时报在对应素材', () => {
  assert.deepEqual(outfitIssues('居家服', { 'asset-1': '  ' }), [
    { field: 'assetName', assetId: 'asset-1', message: '素材显示名不能为空。' },
  ]);
});

test('名称错误总在素材错误之前，素材按传入顺序保留', () => {
  const issues = outfitIssues('', { home: '', 'sprite-2': ' ', 'sprite-1': '微笑' });
  assert.deepEqual(
    issues.map(issue => issue.field === 'assetName' ? `assetName:${issue.assetId}` : issue.field),
    ['name', 'assetName:home', 'assetName:sprite-2'],
  );
});

test('只校验传入的改动素材，未改动素材不受影响', () => {
  // 空对象表示没有素材显示名改动；即使素材原本名称为空也不在本函数职责内。
  assert.deepEqual(outfitIssues('居家服', {}), []);
});
