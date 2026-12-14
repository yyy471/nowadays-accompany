import test from 'node:test';
import assert from 'node:assert/strict';
import { receiveShare, type ShareNotice } from '../src/conversation/share-notice.ts';

const roles = [{ roleId: 'seat', defaultWindowId: 'main' }, { roleId: 'ordinary', defaultWindowId: 'other-main' }];
const share: ShareNotice = {source: 'autonomy_share', roleId: 'seat', windowId: 'main', messageId: 'm1', channel: 'scene', summary: '分享'};

test('只接收在册角色主窗口正式来信，关闭或重连后按消息号去重', () => {
  const seen = new Set<string>();
  for (const event of [{...share, source: 'task_circuit_breaker'}, {...share, roleId: 'other'}, {...share, windowId: 'custom'}]) {
    assert.equal(receiveShare(event as ShareNotice, roles, seen), null);
  }
  assert.deepEqual(receiveShare(share, roles, seen), share);
  assert.equal(receiveShare(share, roles, seen), null);
});

test('短信即使带了旧摘要和多余字段也只保留通用提示与定位信息', () => {
  const incoming = { ...share, channel: 'phone' as const, summary: '短信隐私', phoneMessage: '不随通知带出', homeAssetId: 'avatar' };
  const seen = new Set<string>();
  assert.deepEqual(receiveShare(incoming, roles, seen), {source:'autonomy_share', channel:'phone',
    roleId:'seat', windowId:'main', messageId:'m1', summary:'收到新短信'});
  assert.equal(receiveShare(incoming, roles, seen), null);
});

test('角色列表就绪前收下普通角色分享，重连回放只追加新消息', () => {
  const first = { ...share, roleId: 'ordinary', windowId: 'other-main' };
  const second = { ...first, messageId: 'm2' };
  const seen = new Set<string>();
  const pending = [first, first, second].map(event => receiveShare(event, [], seen)).filter(Boolean);
  assert.deepEqual(pending.map(item => item.messageId), ['m1','m2']);
});
