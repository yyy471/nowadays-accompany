// DL-189 首次生图图层选择测试。运行：在 apps/desktop/renderer 下执行 node --test。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseInitialSceneAction,
  normalizeSceneLayers
} from '../src/conversation/scene-options';

test('过滤未知图层标识并去重，保持后端顺序', () => {
  assert.deepEqual(normalizeSceneLayers(['background', 'unknown', 'background', 'full_scene']), ['background', 'full_scene']);
  assert.deepEqual(normalizeSceneLayers(undefined), []);
  assert.deepEqual(normalizeSceneLayers('full_scene'), []);
  assert.deepEqual(normalizeSceneLayers([]), []);
});

test('两种图层且舞台有立绘时弹出选择', () => {
  assert.deepEqual(chooseInitialSceneAction(['background', 'full_scene'], true), { kind: 'choose' });
  assert.deepEqual(chooseInitialSceneAction(['full_scene', 'background'], true), { kind: 'choose' });
});

test('两种图层但舞台缺立绘时优先直接生成人物与背景', () => {
  assert.deepEqual(chooseInitialSceneAction(['background', 'full_scene'], false), { kind: 'direct', mode: 'full_scene' });
  assert.deepEqual(chooseInitialSceneAction(['full_scene', 'background'], false), { kind: 'direct', mode: 'full_scene' });
});

test('只有一种图层时直接使用该图层', () => {
  assert.deepEqual(chooseInitialSceneAction(['background'], true), { kind: 'direct', mode: 'background' });
  assert.deepEqual(chooseInitialSceneAction(['full_scene'], true), { kind: 'direct', mode: 'full_scene' });
  // 图生图缺目标服饰参考图时通常只剩背景工作流。
  assert.deepEqual(chooseInitialSceneAction(['background'], false), { kind: 'direct', mode: 'background' });
});

test('无可用图层时返回 none，交给界面提示原因', () => {
  assert.deepEqual(chooseInitialSceneAction([], true), { kind: 'none' });
  assert.deepEqual(chooseInitialSceneAction(['invalid'], false), { kind: 'none' });
  assert.deepEqual(chooseInitialSceneAction(undefined, true), { kind: 'none' });
});
