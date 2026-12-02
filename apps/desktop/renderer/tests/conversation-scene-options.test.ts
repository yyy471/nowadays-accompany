// DL-228 修订 DL-189：首次生图默认直接请求「人物与背景」，仅其不可用时回退「只换背景」。运行：在 apps/desktop/renderer 下执行 npm test。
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

test('两种图层均可用时不再弹窗，默认直接生成人物与背景', () => {
  assert.deepEqual(chooseInitialSceneAction(['background', 'full_scene'], true), { kind: 'direct', mode: 'full_scene' });
  assert.deepEqual(chooseInitialSceneAction(['full_scene', 'background'], true), { kind: 'direct', mode: 'full_scene' });
  assert.deepEqual(chooseInitialSceneAction(['background', 'full_scene'], false), { kind: 'direct', mode: 'full_scene' });
  assert.deepEqual(chooseInitialSceneAction(['full_scene', 'background'], false), { kind: 'direct', mode: 'full_scene' });
});

test('人物与背景不可用时自动回退只换背景', () => {
  assert.deepEqual(chooseInitialSceneAction(['background'], true), { kind: 'direct', mode: 'background' });
  assert.deepEqual(chooseInitialSceneAction(['full_scene'], true), { kind: 'direct', mode: 'full_scene' });
  assert.deepEqual(chooseInitialSceneAction(['background'], false), { kind: 'direct', mode: 'background' });
});

test('无可用图层时返回 none，交给界面提示原因', () => {
  assert.deepEqual(chooseInitialSceneAction([], true), { kind: 'none' });
  assert.deepEqual(chooseInitialSceneAction(['invalid'], false), { kind: 'none' });
  assert.deepEqual(chooseInitialSceneAction(undefined, true), { kind: 'none' });
});
