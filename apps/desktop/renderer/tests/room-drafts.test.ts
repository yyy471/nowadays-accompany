import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoomDrafts } from '../src/conversation/room-drafts';

test('退房时在途消息仍按房间锁定，回执只清空已受理的原文', async () => {
  const drafts = createRoomDrafts();
  const calls: string[] = [];
  let release!: () => void;
  const post = async ({ submissionId }: { submissionId: string }) => {
    calls.push(submissionId);
    await new Promise<void>(resolve => { release = resolve; });
  };
  drafts.edit('a', '第一句');
  const first = drafts.send('a', post);
  drafts.edit('b', '另一间');
  assert.equal(drafts.get('a').sending, true);
  assert.equal(await drafts.send('a', post), false);
  assert.equal(calls.length, 1);
  release();
  assert.equal(await first, true);
  assert.equal(drafts.get('a').text, '');
  assert.equal(drafts.get('b').text, '另一间');
  drafts.edit('a', '第二句');
  const second = drafts.send('a', post);
  drafts.edit('a', '正在写下一句');
  release();
  assert.equal(await second, false);
  assert.deepEqual(drafts.get('a'), { text: '正在写下一句', sending: false });
});

test('断线重试同一房间原文沿用提交标识，主动再发同样文字另用新标识', async () => {
  const drafts = createRoomDrafts();
  const ids: string[] = [];
  drafts.edit('a', '你好');
  const post = async ({ submissionId }: { submissionId: string }) => {
    ids.push(submissionId);
    if (ids.length === 1) throw new Error('连接中断');
  };
  assert.equal(await drafts.send('a', post), false);
  assert.equal(drafts.get('a').error, '连接中断');
  assert.equal(await drafts.send('a', post), true);
  assert.equal(ids[1], ids[0]);
  drafts.edit('a', '你好');
  assert.equal(await drafts.send('a', post), true);
  assert.notEqual(ids[2], ids[0]);
});
