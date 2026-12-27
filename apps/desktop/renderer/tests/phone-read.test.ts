import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { phoneReadSeen, phoneReadSync, savedPhoneRead, usePhoneRead } from '../src/conversation/use-phone-read';
import type { ConversationSnapshot } from '../src/conversation/session-types';

const rows = [{
  messageId: 'm', segmentId: 'm', role: 'assistant' as const, text: '原文', sequence: 7,
  status: 'completed' as const, id: 1, ordinal: 0, createdAt: 100, action: '', actionVisible: false, sprite: null,
}];
const state = (unread: number, readThrough: number, initialized = true, cursor = 'v1') =>
  Response.json({ unread, readThrough, initialized, cursor });
const mark = (cursor: string, text = '原文') => ({
  through: 7, cursor, seen: { ids: ['m'], digest: createHash('sha256').update(JSON.stringify([['m', 7, text]])).digest('hex') },
});

function stub(t: TestContext, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  });
}

function fixture(t: TestContext, replies: (Response | Promise<Response> | Error)[], legacy = 0) {
  const page = { hidden: false };
  stub(t, 'document', page);
  const requests: { path: string; action: unknown }[] = [];
  stub(t, 'fetch', async (path: string, options: RequestInit) => {
    requests.push({ path, action: options.method === 'GET' ? 'GET' : JSON.parse(String(options.body)) });
    const reply = replies.shift();
    if (!reply || reply instanceof Error) throw reply ?? new Error('UNEXPECTED_REQUEST');
    return reply;
  });
  const counts: (number | undefined)[] = [];
  const sync = phoneReadSync('role/a', 'window?b', legacy, result => counts.push(result?.unread));
  t.after(() => sync.dispose());
  return { page, sync, counts, requests, actions: () => requests.map(request => request.action) };
}

test('读取旧桌面游标按角色和窗口隔离，无权限、损坏或没有记录时从零开始', t => {
  const storage = new Map([['nowadays-phone-read:a:w1', '7'], ['broken', '-1']]);
  stub(t, 'localStorage', { getItem: (key: string) => {
    if (key === 'denied') throw new Error('denied');
    return storage.get(key) ?? null;
  } });
  for (const key of ['denied', 'broken', 'missing']) assert.equal(savedPhoneRead(key), 0);
  function Badge({ windowId }: { windowId: string }) {
    const snapshot = { windowId, roleId: 'a', loading: false, phoneMessages: rows } as ConversationSnapshot;
    return String(usePhoneRead('a', windowId, snapshot, false).phoneUnread);
  }
  assert.equal(renderToStaticMarkup(createElement(Badge, { windowId: 'w1' })), '0');
  assert.equal(renderToStaticMarkup(createElement(Badge, { windowId: 'w2' })), '1');
});

test('仅首次迁移本地记录，之后直接采用主机计数，手机已读不越过桌面独有的未读', async t => {
  const { sync, counts, requests, actions } = fixture(t, [state(9, 0, false), state(3, 7), state(1, 7), state(1, 7)], 7);
  await sync.refresh();
  await sync.refresh();
  await sync.refresh();
  assert.deepEqual(counts, [3, 1, 1]);
  assert.ok(requests.every(request => request.path === '/v1/roles/role%2Fa/windows/window%3Fb/phone-read'));
  assert.deepEqual(actions(), ['GET', { initialize: true, through: 7 }, 'GET', 'GET']);
});

test('已读摘要只含已展示的角色原文，按序号升序取最近一千条且与主机摘要相同', async () => {
  const entries = Array.from({ length: 1002 }, (_, i) => ({
    ...rows[0], sequence: i + 1, messageId: 'm' + (i + 1), text: '原文🍃\n' + i,
  }));
  const seen = await phoneReadSeen([
    { ...rows[0], role: 'user', sequence: 900 },
    { ...rows[0], sequence: 0 }, { ...rows[0], sequence: 1003 }, ...entries.slice().reverse(),
  ], 1002);
  const expected = entries.slice(2);
  assert.deepEqual(seen?.ids, expected.map(entry => entry.messageId));
  assert.equal(seen?.digest, createHash('sha256').update(
    JSON.stringify(expected.map(entry => [entry.messageId, entry.sequence, entry.text]))).digest('hex'));
});

test('没有已展示的角色短信时不发送已读确认', async t => {
  const { sync, actions } = fixture(t, [state(2, 0)]);
  const own = [{ ...rows[0], role: 'user' as const }];
  await sync.refresh(own);
  await sync.mark(7, own);
  assert.deepEqual(actions(), ['GET']);
});

test('首次读取期间的旧到底事件不会自动补交，迁移完成后实际再看到底才带版本上报', async t => {
  const first = Promise.withResolvers<Response>();
  const { sync, counts, actions } = fixture(t, [first.promise, state(2, 0), state(0, 7)]);
  const inFlight = sync.refresh(rows);
  await sync.mark(4, []);
  await sync.mark(7, rows);
  first.resolve(state(2, 0, false));
  await inFlight;
  assert.deepEqual(actions(), ['GET', { initialize: true, through: 0 }]);
  await sync.mark(7, rows);
  assert.deepEqual(actions(), ['GET', { initialize: true, through: 0 }, mark('v1')]);
  assert.deepEqual(counts, [2, 0]);
});

test('同一投影的重复到底与轮询不会重复上报，同序号修订可再次确认', async t => {
  const { sync, actions, counts } = fixture(t, [
    state(1, 7), state(0, 7), state(1, 7), state(1, 7, true, 'v2'), state(0, 7, true, 'v2'),
  ]);
  await sync.refresh(rows);
  await sync.mark(7, rows);
  await sync.mark(7, rows);
  await sync.refresh();
  await sync.mark(7, rows);
  const edited = [{ ...rows[0], text: '已编辑' }];
  await sync.refresh(edited);
  await sync.mark(7, edited);
  assert.deepEqual(actions(), ['GET', mark('v1'), 'GET', 'GET', mark('v2', '已编辑')]);
  assert.deepEqual(counts, [1, 0, 1, 1, 0]);
});

test('定时查询不替换已展示版本，冲突后只刷新状态，新内容实际可见前禁止重放', async t => {
  const updated = () => state(1, 6, true, 'v2');
  const { sync, actions, counts } = fixture(t, [
    state(1, 6), updated(), Response.json({ error: { code: 'MOBILE_HISTORY_CHANGED' } }, { status: 409 }),
    updated(), updated(), updated(), state(0, 7, true, 'v2'),
  ]);
  await sync.refresh(rows);
  await sync.refresh();
  await sync.mark(7, rows);
  await sync.mark(7, rows);
  await sync.refresh();
  await sync.mark(7, rows);
  assert.deepEqual(actions(), ['GET', 'GET', mark('v1'), 'GET', 'GET']);
  const edited = [{ ...rows[0], text: '修订内容' }];
  await sync.refresh(edited);
  await sync.mark(7, rows);
  assert.equal(actions().at(-1), 'GET');
  await sync.mark(7, edited);
  assert.deepEqual(actions().at(-1), mark('v2', '修订内容'));
  assert.deepEqual(counts, [1, 1, 1, 1, 1, 0]);
});

test('隐藏时不轮询或提交，重新可见后须等到底事件再次确认', async t => {
  const first = Promise.withResolvers<Response>();
  const { page, sync, actions, counts } = fixture(t, [first.promise, state(1, 0), state(0, 7)]);
  const inFlight = sync.refresh(rows);
  await sync.mark(7, rows);
  page.hidden = true;
  sync.hide();
  first.resolve(state(1, 0, false));
  await inFlight;
  await sync.refresh();
  await sync.mark(7, rows);
  assert.deepEqual(actions(), ['GET']);
  page.hidden = false;
  await sync.refresh();
  assert.deepEqual(actions(), ['GET', 'GET']);
  await sync.mark(7, rows);
  assert.deepEqual(counts, [1, 0]);
});

test('切换角色或窗口后旧回包不能再迁移或更新未读', async t => {
  const first = Promise.withResolvers<Response>();
  const { sync, actions, counts } = fixture(t, [first.promise]);
  const inFlight = sync.refresh();
  sync.dispose();
  first.resolve(state(10, 0, false));
  await inFlight;
  assert.deepEqual(actions(), ['GET']);
  assert.deepEqual(counts, []);
});

test('临时故障降级为本地计数后可恢复，未开放宿主接口时停止请求', async t => {
  const { sync, counts, actions } = fixture(t, [new TypeError('offline'), state(2, 3), Response.json({}, { status: 404 })]);
  await sync.refresh();
  await sync.mark(7, rows);
  await sync.refresh();
  await sync.refresh();
  await sync.refresh();
  await sync.mark(7, rows);
  assert.deepEqual(actions(), ['GET', 'GET', 'GET']);
  assert.deepEqual(counts, [undefined, 2, undefined]);
});
