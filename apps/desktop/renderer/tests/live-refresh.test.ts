// H2 前台轮询降频与可见性调度。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from 'node:test';
import assert from 'node:assert/strict';
import { backendReachable } from '../src/components/shell/BackendConnection';
import {
  FEED_EVENT_DEBOUNCE_MS,
  FEED_EVENT_RECONNECT_MS,
  HEALTH_POLL_INTERVAL_MS,
  STATE_REFRESH_FALLBACK_MS,
  appliesToCurrentRole,
  healthPollInterval,
  isStateRefreshTopic,
  stateRefreshInterval,
} from '../src/live-refresh.ts';

test('前台状态兜底轮询降到 30s，失焦沿用原 30s', () => {
  assert.equal(STATE_REFRESH_FALLBACK_MS, 30_000);
  assert.equal(stateRefreshInterval(), 30_000);
});

test('健康检查只在文档可见时轮询，隐藏时停表', () => {
  assert.equal(HEALTH_POLL_INTERVAL_MS, 5_000);
  assert.equal(healthPollInterval(true), 5_000);
  assert.equal(healthPollInterval(false), null);
});

test('只有会影响 /state 与外观的主题触发立即补读', () => {
  for (const topic of ['activity', 'wake', 'exchange', 'memory', 'role_activity']) {
    assert.equal(isStateRefreshTopic(topic), true, `${topic} 应触发补读`);
  }
  assert.equal(isStateRefreshTopic('unknown'), false);
  assert.equal(isStateRefreshTopic(''), false);
});

test('多角色事件只补读全局事件或当前角色，不因他人写入反复刷新', () => {
  assert.equal(appliesToCurrentRole(undefined, 'role-a'), true);
  assert.equal(appliesToCurrentRole('role-a', 'role-a'), true);
  assert.equal(appliesToCurrentRole('role-b', 'role-a'), false);
  assert.equal(appliesToCurrentRole('role-b', ''), false);
});

test('事件合并与重连使用固定的小延迟，避免前台频繁补读', () => {
  assert.ok(FEED_EVENT_DEBOUNCE_MS > 0 && FEED_EVENT_DEBOUNCE_MS <= 1_000);
  assert.ok(FEED_EVENT_RECONNECT_MS > 0 && FEED_EVENT_RECONNECT_MS <= 5_000);
});

test('健康检查只在 status ok 时判定可达，状态异常或网络失败视为不可达', async t => {
  const controller = new AbortController();
  const responses: Array<() => Response> = [
    () => Response.json({ status: 'ok' }),
    () => Response.json({ status: 'degraded' }),
    () => { throw new TypeError('Failed to fetch'); },
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!());
  assert.equal(await backendReachable(controller.signal), true);
  assert.equal(await backendReachable(controller.signal), false);
  assert.equal(await backendReachable(controller.signal), false);
});
