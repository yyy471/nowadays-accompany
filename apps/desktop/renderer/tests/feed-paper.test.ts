import test from 'node:test';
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
