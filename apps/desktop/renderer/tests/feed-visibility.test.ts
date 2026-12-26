import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeedVisibilityFilter, upcomingForRole, type Exchange, type Wake } from '../src/feed/data';

test('删除角色后补读失败，旧快照只展示现存角色的个人动态和安排，并保留双方往来', () => {
  const at = '2026-12-21T10:00:00Z';
  const exchange: Exchange = {
    sessionId: 'history', initiatorRoleId: 'a', targetRoleId: 'b', initiatorName: '甲', targetName: '乙',
    topic: '观星', startedAt: at, turnCount: 2, status: 'completed', reason: null,
  };
  const history = { roleId: 'a', exchange };
  const shares = ['a', 'b'].map(roleId => ({ roleId, activityId: 'same', content: roleId }));
  const wakes: Wake[] = ['a', 'b'].map(roleId => ({
    roleId, wakeId: 'same', kind: 'scheduled', status: 'pending', scheduledAt: at, createdAt: at,
    displayIntent: null, canCancel: true, hasError: false,
  }));
  const previous = [...shares, history];
  const visible = createFeedVisibilityFilter([{ roleId: 'b' }]);
  assert.deepEqual(previous.filter(visible), [shares[1], history]);
  assert.deepEqual(upcomingForRole(wakes, 'all').filter(visible), [wakes[1]]);
  assert.deepEqual(upcomingForRole(wakes, 'a').filter(visible), []);
});
