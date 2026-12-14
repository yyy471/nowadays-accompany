import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type KeyboardEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { sendOnEnter } from '../src/conversation/composer-keys.ts';
import { memoryProgress } from '../src/components/config/role/memory-status.ts';

test('直聊、手机和群聊共用回车规则，组词与换行不过滤，重复键不插入换行也不重发', () => {
  for (const [input, composing, expected] of [
    [{}, false, ['prevent', 'send']], [{ shiftKey: true }, false, []],
    [{ repeat: true }, false, ['prevent']], [{}, true, []], [{ keyCode: 229 }, false, []],
    [{ nativeEvent: { isComposing: true } }, false, []], [{ key: 'a' }, false, []],
  ] as const) {
    const calls: string[] = [];
    sendOnEnter({ key: 'Enter', nativeEvent: {}, preventDefault: () => calls.push('prevent'), ...input } as KeyboardEvent<HTMLTextAreaElement>,
      composing, () => calls.push('send'));
    assert.deepEqual(calls, expected);
  }
});

test('记忆状态保留热聊底数，仅在失败或积压且没有运行批次时允许重整', () => {
  const base = { runningBatchId: null, pendingEvidence: 60, failedEvidence: 0, deferredEvidence: 5,
    lastBatch: { status: 'completed' as const, finishedAt: '2026-12-14T04:00:00.000Z' } };
  assert.match(memoryProgress(base).text, /最近整理于.*60 条/);
  assert.equal(memoryProgress(base).canRetry, false);
  assert.ok(memoryProgress({ ...base, pendingEvidence: 80 }).canRetry);
  assert.ok(memoryProgress({ ...base, failedEvidence: 1 }).canRetry);
  assert.ok(memoryProgress({ ...base, lastBatch: { ...base.lastBatch, status: 'failed' } }).canRetry);
  assert.equal(memoryProgress({ ...base, runningBatchId: 'running', failedEvidence: 1 }).canRetry, false);
});

test('笔记支持标题和表格，Markdown 图片、链接及内嵌 HTML 都不能触发资源加载', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  t.after(() => vite.close());
  const { SafeMarkdown } = await vite.ssrLoadModule('/src/components/SafeMarkdown.tsx');
  const text = '# 标题\n\n|列|\n|-|\n|**内容**|\n\n![图](https://example.invalid/i) [站点](https://example.invalid/)\n\n<img src="/v1/secret"><iframe src="file:///x"></iframe>';
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text }));
  assert.match(html, /<h1>标题/);
  assert.match(html, /<table>/);
  assert.match(html, /<strong>内容/);
  assert.doesNotMatch(html, /<(?:img|iframe|a |script|link)|(?:src|href)=/i);
});
