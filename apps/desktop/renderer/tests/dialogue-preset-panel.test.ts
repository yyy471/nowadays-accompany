import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('DialoguePresetPanel 仅在本人文风草稿显示恢复原声，预览隐藏，保存和冲突时禁用', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  t.after(() => vite.close());
  const { RestoreRoleVoiceButton } = await vite.ssrLoadModule('/src/components/config/role/DialoguePresetPanel.tsx');
  const render = (patch: Record<string, boolean>) => renderToStaticMarkup(createElement(RestoreRoleVoiceButton, {
    hasWriting: true, preview: false, busy: false, conflict: false, onRestore: () => assert.fail('渲染不得改写预设'), ...patch,
  }));
  assert.match(render({}), /<button[^>]*>.*恢复角色原声/u);
  assert.doesNotMatch(render({}), /disabled/u);
  assert.equal(render({ hasWriting: false }), '');
  assert.equal(render({ preview: true }), '');
  assert.match(render({ busy: true }), /disabled/u);
  assert.match(render({ conflict: true }), /disabled/u);
});
