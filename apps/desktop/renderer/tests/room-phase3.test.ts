import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../src/api';
import { createRoomDrafts, needsAudienceConfirmation } from '../src/conversation/room-drafts';
import { audienceHint, audienceLabel, roomPerformance } from '../src/conversation/room-performance';
import { createRoomSync, type AudienceView, type Snapshot, type Turn } from '../src/conversation/room-sync';
import { createServer } from 'vite';

const vite = await createServer({ appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true } });
after(() => vite.close());
const { AudienceDetails } = await vite.ssrLoadModule('/src/conversation/RoomTranscript.tsx');

const scene: AudienceView = { channel: 'scene', zoneLabel: '书店', zoneId: 'book', audienceEpoch: 4,
  audienceKey: 'first', listenerIds: ['a', 'b'], addressedIds: [], speakableIds: ['a'],
  originKind: 'desktop', isHistorical: false };
const phone: AudienceView = { ...scene, channel: 'phone', zoneId: undefined, zoneLabel: '手机群聊',
  audienceKey: 'second', listenerIds: ['a', 'c'], speakableIds: ['a', 'c'] };
const changed = { ...scene, listenerIds: ['a'], audienceEpoch: 5, audienceKey: 'changed' };
const room: Snapshot = { roomId: 'r', name: '房间', metadataRevision: 0, version: 12, turns: [], nextBefore: null,
  used: 0, pending: 'c', presented: null, waitReason: null, directorResourceId: null, directorModelName: null,
  audiences: { scene, phone }, pendingChannel: 'phone', pendingAudience: { ...phone, addressedIds: ['c'] },
  spatialState: { generation: 0, revision: 1, focusZoneId: 'book', assignments: { a: 'book', b: 'book', c: 'tea' },
    zones: [{ zoneId: 'book', name: '书店' }, { zoneId: 'tea', name: '饮品店' }] },
  seats: ['甲', '乙', '丙'].map((name, i) => ({ roleId: 'abc'[i], name, present: true, available: true,
    sceneJoined: true, scenePresent: i < 2, phonePresent: i !== 1, canSpeak: true, assetId: null })) };

test('现场和手机各自按快照显示听众、旁听和分区，预点名只在下一棒的渠道生效', () => {
  const read = { key: '', index: 0, chars: 0 };
  const live = roomPerformance(room, read);
  assert.deepEqual(live.seats.map(s => s.name), ['甲', '乙']);
  assert.equal(live.seats[1]?.canSpeak, false);
  assert.equal(live.nextSpeaker, undefined);
  assert.equal(roomPerformance(room, read, 'phone').nextSpeaker?.name, '丙');
  assert.equal(audienceLabel(room, 'scene'), '同场对话 · 书店 · 甲、乙 在场');
  assert.equal(audienceLabel(room, 'phone'), '手机群聊 · 2 位成员可见');
  assert.match(audienceHint(room, 'scene'), /丙在手机群聊.*丙在饮品店.*乙仅旁听/);
});

test('暂停的同场成员仍可展示立绘，不计入听众也不能点名', () => {
  const paused = { ...room, seats: room.seats.map(s => ({ ...s, available: false })),
    audiences: { scene: { ...scene, listenerIds: [], speakableIds: [] }, phone } };
  const live = roomPerformance(paused, { key: '', index: 0, chars: 0 });
  assert.deepEqual(live.seats.map(s => s.name), ['甲', '乙']);
  assert.ok(live.seats.every(s => !s.canSpeak));
  assert.equal(live.hasAudience, false);
  assert.match(audienceLabel(paused, 'scene'), /暂无听众/);
  assert.match(audienceHint(paused, 'scene'), /甲、乙暂不可用/);
});

test('输入时固定范围，409 保留两边草稿并刷新，未经确认不能重发到新名单', async () => {
  const drafts = createRoomDrafts();
  drafts.edit('r', '原文', 'scene', scene);
  drafts.edit('r', '原文还在', 'scene', changed);
  drafts.edit('r', '手机草稿', 'phone', phone);
  let refreshed = 0;
  const calls: { submissionId: string }[] = [];
  const send = (view: AudienceView, confirmed = false) => drafts.send('r', async body => {
    calls.push(body);
    if (calls.length === 1) throw new ApiError('范围已变', 409, 'ROOM_AUDIENCE_CHANGED');
  }, 'scene', { view, confirmed, refresh: () => { refreshed++; } });
  assert.equal(needsAudienceConfirmation(drafts.get('r'), changed), true);
  assert.equal(await send(scene), false);
  assert.equal(refreshed, 1);
  assert.equal(drafts.get('r').text, '原文还在');
  assert.match(drafts.get('r').error!, /草稿已保留/);
  assert.equal(await send(changed), false);
  assert.equal(calls.length, 1);
  assert.equal(await send(changed, true), true);
  assert.equal(drafts.get('r').text, '');
  assert.equal(drafts.get('r', 'phone').text, '手机草稿');
  assert.deepEqual(calls.map(({ submissionId, ...request }) => request), [
    { channel: 'scene', text: '原文还在', expectedAudienceEpoch: 4, expectedAudienceKey: 'first', zoneId: 'book' },
    { channel: 'scene', text: '原文还在', expectedAudienceEpoch: 5, expectedAudienceKey: 'changed', zoneId: 'book' },
  ]);
});

test('同版本元数据、增量和冲突后的强制刷新更新听众，迟到数据不回退', async () => {
  const seen: Snapshot[] = [];
  const next = { ...room, version: 14, audiences: { scene: changed, phone } };
  const sync = createRoomSync({ roomId: 'r', apply: value => seen.push(value), onError: assert.fail,
    fetchSnapshot: async () => next });
  sync.receive(room);
  sync.metadata({ ...room, audiences: { scene: changed, phone } }, room.seats);
  assert.equal(seen.at(-1)?.audiences?.scene.audienceEpoch, 5);
  sync.receive({ ...room, baseVersion: 12, version: 13, pendingAudience: null });
  assert.equal(seen.at(-1)?.pendingAudience, null);
  await sync.refresh();
  sync.metadata(room, room.seats);
  assert.equal(seen.at(-1)?.audiences?.scene.audienceKey, 'changed');
  sync.close();
});

test('历史受众从棒次快照读取当时姓名和来源，不按当前分区重算', () => {
  const turn = { channel: 'phone', audience: { ...phone, listenerIds: ['c'], isHistorical: true,
    originKind: 'restricted_mobile' }, before: { cast: [{ roleId: 'c', name: '旧称' }] } } as Turn;
  const render = () => renderToStaticMarkup(createElement(AudienceDetails, { room, turn }));
  assert.match(render(), /真实移动端（受限授权）.*当时可见.*旧称/);
  assert.doesNotMatch(render(), /甲|乙|丙|audienceKey|deviceId/);
  turn.audience = { ...phone, isHistorical: true };
  assert.match(render(), /桌面手机群聊/);
  turn.channel = 'scene';
  turn.audience = { ...scene, isHistorical: true };
  assert.match(render(), /桌面同场对话.*当时在场.*甲、乙/);
});
