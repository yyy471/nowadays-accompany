import test from 'node:test';
import { dailyEvents, publicOutcome, recordActionLabel, dailyWake } from '../src/feed/reading';
import assert from 'node:assert/strict';
import { orderedExchangeTurns, upcomingForRole, awaitingReplyFor, awaitingReplyOf } from '../src/feed/data';
import { displayOutfit, roleFaceImage } from '../src/components/role-face-image';

test('未确定当前穿着时显示有主页立绘的服饰，确定后使用当前穿着', () => {
  const outfits = [
    { outfitId: 'no-home', home: null },
    { outfitId: 'first-home', home: { assetId: 'first' } },
    { outfitId: 'chosen', home: { assetId: 'chosen' } },
  ];
  assert.equal(displayOutfit(outfits as never, null)?.outfitId, 'first-home');
  assert.equal(displayOutfit(outfits as never, 'chosen')?.outfitId, 'chosen');
  assert.equal(displayOutfit([], null), null);
});

test('书签数量与展开清单共用选中角色的待办，按预定时间排序', () => {
  const wake = (roleId, status, hour) => ({ roleId, status, scheduledAt: new Date(hour * 3600000).toISOString() });
  const source = [wake('a', 'pending', 3), wake('a', 'completed', 1), wake('b', 'pending', 2), wake('a', 'pending', 1)];
  assert.deepEqual(upcomingForRole(source, 'all'), [source[3], source[2], source[0]]);
  assert.deepEqual(upcomingForRole(source, 'a'), [source[3], source[0]]);
  assert.deepEqual(upcomingForRole(source, 'missing'), []);
});

test('往来合笺按发言轮序排布，同一时间戳也保留发起人与收口人', () => {
  const turns = ['乙', '甲'].map((speakerName, i) => ({ turnIndex: 2 - i, speakerName, content: speakerName, createdAt: '2026-11-27T00:00:00Z' }));
  assert.deepEqual(orderedExchangeTurns(turns), [turns[1], turns[0]]);
  assert.equal(turns[0].turnIndex, 2);
});

test('只有实际分享出待回复提问的暂停活动才显示等你回复', () => {
  const reply = { windowId: 'window-1', messageId: 'message-1' };
  const task = { roleId: 'role-1', taskId: 'task-1', awaitingReply: reply };
  const shared = { messageId: 'message-1', windowId: 'window-1', content: '提问', createdAt: '2026-11-27T00:00:00Z' };
  const pausedShare = { status: 'paused', roleId: 'role-1', taskId: 'task-1', sharedMessageId: 'message-1', sharedMessage: shared };
  assert.deepEqual(awaitingReplyFor(pausedShare as never, task as never), reply);
  assert.equal(awaitingReplyFor({ ...pausedShare, sharedMessage: { ...shared, channel: 'phone' } } as never, task as never), null);
  // 同一任务较早的暂停活动没有分享（普通消息）或分享的是旧锚点，都不能复用投影。
  assert.equal(awaitingReplyFor({ ...pausedShare, sharedMessageId: null, sharedMessage: null } as never, task as never), null);
  assert.equal(awaitingReplyFor({ ...pausedShare, sharedMessage: null } as never, task as never), null);
  assert.equal(awaitingReplyFor({ ...pausedShare, sharedMessageId: 'message-old', sharedMessage: { ...shared, messageId: 'message-old' } } as never, task as never), null);
  // 分享窗口与提问窗口不一致时不算。
  assert.equal(awaitingReplyFor({ ...pausedShare, sharedMessage: { ...shared, windowId: 'window-2' } } as never, task as never), null);
  // 跨角色的任务投影不得落到活动上。
  assert.equal(awaitingReplyFor({ ...pausedShare, roleId: 'role-2' } as never, task as never), null);
  assert.equal(awaitingReplyFor({ ...pausedShare, status: 'completed' } as never, task as never), null);
  assert.equal(awaitingReplyFor(pausedShare as never, { awaitingReply: null } as never), null);
  assert.equal(awaitingReplyFor(pausedShare as never, {} as never), null);
  assert.equal(awaitingReplyOf({ awaitingReply: { windowId: '', messageId: 'message-1' } } as never), null);
  assert.equal(awaitingReplyOf({ awaitingReply: { windowId: 'window-1', messageId: '' } } as never), null);
});

test('同一角色更换素材后只裁切标明预设的图片，未标记旧图按自定义图处理', () => {
  const image = (home) => roleFaceImage('主角色', home);
  assert.equal(image({ assetId: 'preset', isPreset: true }).preset, true);
  assert.equal(image({ assetId: 'custom', isPreset: false }).preset, false);
  assert.equal(image({ assetId: 'old' }).preset, false);
  assert.match(image({ assetId: 'old' }).url, /appearance\/assets\/old$/);
  assert.equal(image(null), undefined);
});

test('loadFeed 会拉取对话行动并保留活动结构化来源与动作清单', async () => {
  const { loadFeed } = await import('../src/feed/data');
  const originalFetch = globalThis.fetch;
  const roles = [{
    roleId: 'role-1', displayName: '夏澄', status: 'ready', initError: null, defaultWindowId: 'win-1',
  }];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), 'http://test.local');
    let body: unknown = { items: [] };
    if (url.pathname.endsWith('/state')) body = { state: {}, stateVersion: 1, updatedAt: '' };
    if (url.pathname.endsWith('/autonomy/activities')) {
      body = {
        items: [{
          activityId: 'act-1', roleId: 'role-1', wakeId: 'reflection:idle:1', taskId: 'task-1',
          status: 'completed', sharedMessageId: null, startedAt: '2026-12-03T10:00:00Z', finishedAt: '2026-12-03T10:01:00Z',
          sharedMessage: null, origin: 'reflection_idle',
          actions: [{ kind: 'diary', label: '写了日记《冬夜随笔》', status: 'completed', occurredAt: '2026-12-03T10:00:30Z' }],
        }],
      };
    }
    if (url.pathname.endsWith('/feed/actions')) {
      body = {
        items: [{
          executionId: 'exec-1', roleId: 'role-1', windowId: 'win-1', replyMessageId: 'msg-1',
          status: 'completed', startedAt: '2026-12-03T11:00:00Z', finishedAt: '2026-12-03T11:00:10Z',
          actions: [{ kind: 'workspace', label: '写入了工作空间文件「todo.md」', status: 'completed', occurredAt: '2026-12-03T11:00:05Z' }],
        }],
      };
    }
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const data = await loadFeed(roles as never, new AbortController().signal);
    assert.equal(data.activities[0]?.origin, 'reflection_idle');
    assert.equal(data.activities[0]?.actions?.[0]?.label, '写了日记《冬夜随笔》');
    assert.equal(data.dialogueActions.length, 1);
    assert.equal(data.dialogueActions[0]?.actions[0]?.label, '写入了工作空间文件「todo.md」');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('日常仅合并同角色同安排的结果，不折叠失败或隐藏其他角色的同号事件', () => {
  const a = { roleId: 'a', wakeId: 'w', kind: 'scheduled', status: 'completed', hasError: false, displayIntent: '整理笔记' };
  const pending = { ...a, wakeId: 'p', status: 'pending' };
  const result = { activity: { ...a, actions: [{ kind: 'diary', label: '写了日记', status: 'completed' }] } };
  const failed = { type: 'system', wake: { ...a, hasError: true } };
  const other = { wake: { ...a, roleId: 'b' } };
  const list = [result, { wake: a }, failed, other, { wake: pending }];
  assert.deepEqual(dailyEvents(list as never, [pending] as never), [result, failed, other]);
  assert.equal(dailyWake(failed.wake as never), true);
  assert.deepEqual(dailyEvents([{ wake: a }] as never, []), [{ wake: a }]);
  assert.equal(publicOutcome([{ kind: 'diary', status: 'unknown', label: '未确认' }] as never), null);
  assert.equal(publicOutcome([{ kind: 'web', status: 'completed', label: '阅读网页' },
    { kind: 'diary', status: 'completed', label: '写了一篇日记' }] as never), '写了一篇日记');
});

test('日常保留可读结果、分享与异常，系统维护和旧字段只留在全部记录', () => {
  const state = { kind: 'state', label: '更新了systemStatus：「normal」', status: 'completed' };
  const outfit = { kind: 'outfit', label: '记录了日常穿搭', status: 'completed', dailyText: '穿着短外套，搭配运动鞋。' };
  const routine = { type: 'activity', activity: { status: 'completed', actions: [state] } };
  const content = { type: 'activity', activity: { status: 'completed', actions: [state, outfit] } };
  const first = { roleId: 'a', wakeId: 'first-activation:a', kind: 'scheduled', status: 'claimed' };
  const paused = { type: 'activity', activity: { status: 'paused', actions: [] } };
  const share = { ...routine, type: 'share' };
  const error = { wake: { ...first, hasError: true } };
  const partial = { activity: { status: 'completed', actions: [{ kind: 'tool', status: 'failed' }] } };
  const list = [routine, content, { wake: first }, { type: 'system' }, { wake: { ...first, wakeId: 'b', kind: 'budget_resume' } },
    { activity: { status: 'completed', actions: [{ kind: 'memory', status: 'completed' }] } }, paused, share, error, partial];
  assert.deepEqual(dailyEvents(list as never, []), [content, paused, share, error, partial]);
  assert.equal(publicOutcome([state] as never), null);
  assert.equal(recordActionLabel(state as never), '更新了内部状态');
  assert.equal(recordActionLabel({ ...state, label: '系统状态正常' } as never), '系统状态正常');
  assert.equal(publicOutcome([outfit, { ...outfit, dailyText: '换上了毛衣。' }] as never), '换上了毛衣。');
  assert.equal(publicOutcome([{ ...state, dailyText: '出门散步' }, { ...state, dailyText: '回到家了' }, state] as never), '回到家了');
  assert.equal(publicOutcome([state, outfit] as never), outfit.dailyText);
  assert.equal(publicOutcome([state, { ...state, dailyText: '期待周末' }] as never), '期待周末');
  assert.equal(dailyWake(first as never), false);
});
