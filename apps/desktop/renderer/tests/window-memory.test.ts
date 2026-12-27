import test from 'node:test';
import assert from 'node:assert/strict';
import { directWindows, INTERNAL_WINDOW_SOURCE, resolveDirectWindow } from '../src/conversation/window-memory.ts';

const old = { roleId: 'a', windowId: 'old', source: 'legacy', kind: 'custom' as const };
const main = { ...old, windowId: 'main', source: 'nowadays', kind: 'main' as const };
const windows = [
  old,
  { ...old, windowId: 'auto', source: INTERNAL_WINDOW_SOURCE },
  { ...main, roleId: 'b', windowId: 'other' },
  main,
];

test('只保留当前角色的可见窗口，旧来源可回看', () => {
  assert.deepEqual(directWindows(windows, 'a'), [old, main]);
  assert.deepEqual(directWindows(windows, 'b').map(item => item.windowId), ['other']);
  assert.deepEqual(directWindows(windows, ''), []);
});

test('主窗在末尾、默认编号过期或指向旧窗均不改变日常入口', () => {
  const items = directWindows(windows, 'a');
  for (const previous of ['old', 'deleted', 'auto', 'other', undefined]) {
    assert.equal(resolveDirectWindow(items, null, previous), 'main');
  }
  assert.equal(resolveDirectWindow([{ ...old, kind: 'main' }, main], null, 'main'), 'main');
  assert.equal(resolveDirectWindow([old]), null);
  assert.equal(resolveDirectWindow([]), null);
});

test('显式分享可临时定位旧窗口，其他角色、内部活动或过期目标无法覆盖主窗口', () => {
  const items = directWindows(windows, 'a');
  assert.equal(resolveDirectWindow(items, 'old', 'main'), 'old');
  for (const target of ['auto', 'other', 'deleted', '', null]) {
    assert.equal(resolveDirectWindow(items, target, 'main'), 'main');
  }
  assert.equal(resolveDirectWindow(items), 'main');
});
