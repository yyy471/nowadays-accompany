import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { changePreference, getPreferences, type PreferenceItem } from '../src/relations/learned-preference-api.ts';

const item: PreferenceItem = {
  preferenceId: 'p/1', subjectId: 'shared', description: '散步时一起听歌', revision: 7, locked: false,
  status: 'active', effective: true, sources: [1, 2, 3].map(i => ({ evidenceId: String(i), excerpt: '听歌', occurredAt: '' }))
};

test('相处偏好列表、锁定/解锁、删除只提交读时版本，不自动重放冲突写入', async t => {
  const calls: unknown[] = [];
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.signal, controller.signal);
    calls.push([url, init.method, init.body && JSON.parse(String(init.body))]);
    if (init.method === 'DELETE') return Response.json({ error: { code: 'PREFERENCE_REVISION_CONFLICT' } }, { status: 409 });
    return Response.json({ items: [item] });
  });
  const route = '/v1/roles/a%2Fb/learned-preferences';
  const path = route + '/p%2F1';
  const {items} = await getPreferences('a/b', controller.signal);
  assert.deepEqual(items, [item]);
  await changePreference('a/b', item, 'lock', controller.signal);
  await changePreference('a/b', {...item, revision: 8}, 'unlock', controller.signal);
  await assert.rejects(changePreference('a/b', item, 'delete', controller.signal), { status: 409, code: 'PREFERENCE_REVISION_CONFLICT' });
  assert.deepEqual(calls, [
    [route, undefined, undefined],
    [path, 'PATCH', { expectedRevision: 7, locked: true }],
    [path, 'PATCH', { expectedRevision: 8, locked: false }],
    [path, 'DELETE', { expectedRevision: 7 }]
  ]);
});

test('偏好行用共享折叠与按钮，锁定状态可读，失效原件不出现查看入口', async t => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  t.after(() => server.close());
  const { PreferenceRow } = await server.ssrLoadModule('/src/relations/LearnedPreferences.tsx');
  const render = (value: PreferenceItem) => renderToStaticMarkup(createElement(PreferenceRow, {
    roleName: '小夏', roleId: 'a', item: value, busy: '', onChange: () => {}
  }));
  const html = render(item);
  assert.match(html, /共同习惯/);
  assert.match(html, /原始记录（3）/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-describedby=/);
  assert.match(html, /删除/);
  const locked = render({...item, locked: true, status: 'locked', effective: false, sources: []});
  assert.match(locked, /已锁定/);
  assert.match(locked, /取消锁定/);
  assert.match(locked, /当前不用于对话/);
  assert.doesNotMatch(locked, /原始记录/);
});
