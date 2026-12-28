import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { parseExtensionSnapshot } from '../src/extensions/use-extensions';

test('旧快照缺失或返回 null 的 tools、ui 均可渲染扩展行', async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const { ConfirmProvider } = await vite.ssrLoadModule('/src/ui/confirm.tsx');
    const { ExtensionsPage } = await vite.ssrLoadModule('/src/extensions/ExtensionViews.tsx');
    for (const [connection, label] of [['loading', '正在读取'], ['reconnecting', '正在重连'], ['ready', '制作自己的扩展']]) {
      const markup = renderToStaticMarkup(createElement(ExtensionsPage, { state: { connection, items: [] }, roles: [] }));
      assert.ok(markup.includes(label));
      assert.match(markup, /打开互动故事书架/);
      assert.match(markup, /aria-label="制作与修复记录"/);
      assert.equal(markup.includes('主角色就绪后可制作扩展'), connection === 'ready');
      assert.equal(markup.includes('去对话里提想法'), false, '没有主角色时不引导到空对话');
    }
    for (const fields of [{}, { tools: null, ui: null }]) {
      const items = parseExtensionSnapshot(JSON.stringify([{ extId: 'legacy', version: 'v1', status: 'enabled', lastError: null, ...fields }]));
      assert.deepEqual([items[0].tools, items[0].ui], [[], []]);
      const page = createElement(ExtensionsPage, { state: { items, connection: 'ready' }, roles: [] });
      const row = renderToStaticMarkup(createElement(ConfirmProvider, null, page));
      assert.match(row, /legacy/);
      assert.match(row, /legacy 的操作/);
    }
  } finally { await vite.close(); }
});
