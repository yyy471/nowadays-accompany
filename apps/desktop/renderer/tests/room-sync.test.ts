import assert from 'node:assert/strict';
import test from 'node:test';
import { bookCast, replyTarget, roomPerformance, roomPersonName, roomPortrait } from '../src/conversation/room-performance';
import { createDialogueNavigation } from '../src/conversation/dialogue-navigation';
import { createRoomSync, mergeMetadata, mergeRoom, mergeRoomHistory, type Snapshot, type Turn } from '../src/conversation/room-sync';

function turn(seq: number, revision = 1): Turn {
  return { seq, revision, turnId: String(seq), kind: 'user', name: '我', speakerRoleId: null, content: String(seq),
    assetId: null, status: 'completed', segments: [], sealed: false };
}
const initial: Snapshot = { roomId: 'room', name: '初名', metadataRevision: 0, directorResourceId: null, directorModelName: null,
  version: 40, seats: [], turns: Array.from({ length: 40 }, (_, i) => turn(i + 1)), used: 0,
  nextBefore: null, pending: null, presented: null, waitReason: null };

test('回看时保留从现场首屏移出的发言，修订和删除以上游新快照为准，断层不拼接', () => {
  const read = { turns: [turn(2), turn(3), turn(4), turn(5)], nextBefore: 2 };
  const updated = mergeRoomHistory(read, { turns: [turn(5, 2), turn(6)], nextBefore: 5 });
  assert.deepEqual(updated.turns.map(row => row.seq), [2, 3, 4, 5, 6]);
  assert.equal(updated.turns[3].revision, 2);
  assert.equal(updated.nextBefore, 2);
  const removed = mergeRoomHistory(updated, { turns: [{ ...turn(6, 2), deleted: true }, turn(7)], nextBefore: 6 });
  assert.equal(removed.turns.find(row => row.seq === 6)?.deleted, true);
  const gap = { turns: [turn(20), turn(21)], nextBefore: 20 };
  assert.deepEqual(mergeRoomHistory(removed, gap), gap);
  assert.equal(mergeRoomHistory(initial, { turns: [turn(40), turn(41)], nextBefore: 40 }).nextBefore, null);
});

test('在场立绘按身份与句内服饰取图，不借用同名成员、旧发言或末段换装图', () => {
  const a = { roleId: 'a', name: '甲', present: true, available: true, outfitId: 'day', assetId: 'smile', homeAssetId: 'day-home' };
  const b = { ...a, roleId: 'b', assetId: 'quiet', homeAssetId: 'my-home' };
  const actor: Turn = { ...turn(2), kind: 'role', speakerRoleId: a.roleId, assetId: 'last',
    seatSnapshot: { ...a, outfitId: 'night', assetId: 'last', homeAssetId: 'night-home' } };
  const row = { segmentId: '1', text: '你好', outfitId: 'day', assetId: 'wave' };
  assert.deepEqual(roomPortrait(a, actor, row), { roleId: 'a', asset: 'wave', home: 'day-home' });
  assert.deepEqual(roomPortrait(b, actor, row), { roleId: 'b', asset: 'quiet', home: 'my-home' });
  assert.deepEqual(roomPortrait(a, actor, { ...row, outfitId: 'other', assetId: undefined }), { roleId: 'a', asset: null, home: null });
  assert.equal(roomPortrait(a, { ...actor, seatSnapshot: b }, undefined).asset, 'smile');
});

test('Dock 只记主动选择的模式和房间渠道，退出到目录后不重开，逐句位置和编辑状态不落盘', () => {
  let value = '';
  const storage = { getItem: () => value, setItem: (_: string, next: string) => { value = next; } };
  const session = createDialogueNavigation(storage);
  assert.equal(session.mode, null);
  session.choose('group');
  const one = session.enter('first', 'scene');
  one.editing = true;
  one.read = { key: 'line-private', index: 2, chars: 3 };
  session.enter('second', 'scene');
  assert.equal(session.enter('first'), one);
  session.rememberChannel('first', 'phone');
  assert.doesNotMatch(value, /line-private|editing|chars/);
  const reopened = createDialogueNavigation(storage);
  assert.equal(reopened.mode, 'group');
  assert.equal(reopened.roomId, 'first');
  assert.deepEqual(reopened.enter('first', 'scene'), { channel: 'phone' });
  reopened.directory();
  assert.equal(createDialogueNavigation(storage).roomId, '');
  value = 'bad';
  assert.equal(createDialogueNavigation(storage).mode, null);
});

test('多人书页按画布裁定人数，保留同伴的站位且旁白不换人', () => {
  const seats = ['a', 'b', 'c', 'd'].map(roleId => ({ roleId, name: '甲', assetId: null, present: true, available: true }));
  const cast = (lead: string | undefined, to: string[], prev: string[], width: number) =>
    bookCast(seats, lead, to, ['b', 'a'], prev, width).map(s => s.roleId);
  assert.deepEqual(cast('d', ['c'], ['a', 'c'], 526), ['d', 'c']);
  assert.deepEqual(cast('c', ['d'], ['d', 'c'], 526), ['d', 'c']);
  assert.deepEqual(cast(undefined, [], ['d', 'c'], 526), ['d', 'c']);
  assert.deepEqual(cast('d', ['c'], ['a', 'c'], 250), ['d']);
  assert.deepEqual(cast('c', ['gone'], ['a', 'c'], 526), ['b', 'c']);
});

function apply(current: Snapshot | null, incoming: Snapshot) {
  const result = mergeRoom(current, incoming);
  assert.equal(result.kind, 'applied');
  return result.snapshot;
}

test('同版本旧快照和较晚到达的改名不会覆盖最新名称，元数据与发言可分别前进', () => {
  const changed = mergeMetadata(initial, { roomId: 'room', name: '新名', metadataRevision: 2 });
  assert.deepEqual(apply(changed, initial), changed);
  assert.deepEqual(mergeMetadata(changed, { roomId: 'room', name: '旧名', metadataRevision: 1 }), changed);
  const next = apply(changed, { ...initial, version: 42 });
  assert.equal(next.version, 42);
  assert.equal(next.name, '新名');
  const conflict = apply(next, { ...initial, metadataRevision: 3, name: '更名' });
  assert.equal(conflict.version, 42);
  assert.equal(conflict.name, '更名');
  assert.equal(mergeRoom(initial, { ...initial, roomId: 'foreign' }).kind, 'ignored');
  assert.equal(mergeRoom({ ...initial, mediaVersion: 2 }, { ...initial, mediaVersion: 1 }).kind, 'ignored');
});

test('群头像随元数据更新，改名保持头像，移除后迟到的快照不会恢复旧图', () => {
  const uploaded = mergeMetadata(initial, { ...initial, avatarId: 'first', metadataRevision: 2 });
  const renamed = mergeMetadata(uploaded, { roomId: 'room', name: '车站', metadataRevision: 3 });
  assert.equal(renamed.avatarId, 'first');
  const removed = mergeMetadata(renamed, { ...renamed, avatarId: null, metadataRevision: 4 });
  assert.equal(apply(removed, { ...uploaded, version: 42 }).avatarId, null);
});

test('增量按序号替换修订与封存，最多保留最近一页，跳版要求完整快照', () => {
  const delta = { ...initial, baseVersion: 40, version: 41, turns: [turn(40, 2), turn(41)] };
  const next = apply(initial, delta);
  assert.equal(next.turns.length, 40);
  assert.equal(next.turns[38]?.revision, 2);
  assert.equal(next.nextBefore, 2);
  assert.equal(mergeRoom(next, delta).kind, 'ignored');
  assert.equal(mergeRoom(next, initial).kind, 'ignored');
  assert.equal(mergeRoom(null, delta).kind, 'resync_required');
  assert.equal(mergeRoom(next, { ...delta, baseVersion: 42, version: 43 }).kind, 'resync_required');
  assert.equal(mergeRoom(next, { ...delta, baseVersion: 41, version: 43 }).kind, 'resync_required');
  assert.equal(apply(next, { ...initial, version: 43 }).version, 43);
});

test('缺口合并单次在途重拉，落后快照与报错按指数退避，补齐后继续接收增量', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen: number[] = [], requests: Array<ReturnType<typeof Promise.withResolvers<Snapshot>>> = [];
  let errors = 0;
  const sync = createRoomSync({ roomId: 'room', onError() { errors++; }, apply: s => seen.push(s.version),
    fetchSnapshot() {
      const pending = Promise.withResolvers<Snapshot>();
      requests.push(pending);
      return pending.promise;
    } });
  t.after(() => sync.close());
  const delta = (version: number) => ({ ...initial, version, baseVersion: version - 1 });
  sync.receive(initial);
  sync.receive(delta(43));
  sync.receive(delta(46));
  assert.equal(requests.length, 1);
  requests[0]!.resolve({ ...initial, version: 43 });
  await Promise.resolve();
  t.mock.timers.tick(499);
  sync.receive(delta(46));
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  requests[1]!.reject(new Error('offline'));
  await Promise.resolve();
  assert.equal(errors, 1);
  t.mock.timers.tick(999);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  requests[2]!.resolve({ ...initial, version: 46 });
  await Promise.resolve();
  sync.receive(delta(47));
  t.mock.timers.tick(30000);
  assert.equal(requests.length, 3);
  assert.deepEqual(seen, [40, 43, 46, 47]);
});

test('流已自愈或退出房间时，迟到重拉不回退、不跨房间写入', async () => {
  const ready = Promise.withResolvers<Snapshot>();
  const seen: number[] = [];
  let signal!: AbortSignal;
  const sync = createRoomSync({ roomId: 'room', apply: value => seen.push(value.version), onError: assert.fail,
    fetchSnapshot(s) { signal = s; return ready.promise; } });
  sync.receive({ ...initial, version: 45, baseVersion: 44 });
  sync.receive({ ...initial, roomId: 'foreign', version: 73 });
  sync.receive({ ...initial, version: 49 });
  sync.close();
  assert.ok(signal.aborted);
  ready.resolve({ ...initial, version: 50 });
  await Promise.resolve();
  assert.deepEqual(seen, [49]);
});

test('生成中到段即可阅读和发声，生图各状态不改变阅读锚点，正式完成才附末段编号', () => {
  const actor: Turn = { ...turn(40), status: 'generating', speakerRoleId: 'a', kind: 'role',
    segments: [{ segmentId: '40/1/0', kind: 'speech', text: '听见了。', voice: '欣喜' }] };
  const read = { key: '40/1', index: 0, chars: 4 };
  for (const status of ['queued', 'generating', 'failed', 'succeeded'] as const) {
    const snap = { ...initial, turns: [actor], imageJob: { layer: 'background' as const, status } };
    const frame = roomPerformance(snap, read);
    assert.equal(frame.live, true);
    assert.equal(frame.display, actor);
    assert.equal(frame.speech?.emotion, '欣喜');
    assert.equal(frame.progress?.throughOrdinal, 0);
    assert.equal(frame.progress?.finalSegmentId, undefined);
    assert.equal(roomPerformance(snap, { ...read, chars: 3 }).progress, null);
    const complete = { ...snap, version: 41, turns: [{ ...actor, status: 'completed' }] };
    assert.equal(roomPerformance(complete, read).progress?.finalSegmentId, '40/1/0');
    const segments = [...actor.segments, { segmentId: '40/1/1', text: '点头', kind: 'narration' }];
    const longer = { ...complete, turns: [{ ...actor, status: 'completed', segments }] };
    assert.equal(roomPerformance(longer, read).progress?.finalSegmentId, undefined);
    const last = roomPerformance(longer, { ...read, index: 1 });
    assert.equal(last.speech, null);
    assert.equal(last.progress?.finalSegmentId, '40/1/1');
  }
  const history = { ...actor, status: 'completed', scene: { assetId: 'old', layer: 'background' as const } };
  const fresh = { ...actor, turnId: '41', seq: 41, segments: [] };
  assert.equal(roomPerformance({ ...initial, turns: [history, fresh] }, read).scene, null);
  const replaced = roomPerformance({ ...initial, turns: [{ ...actor, revision: 2 }] }, read);
  assert.equal(replaced.chars, 0);
  assert.equal(replaced.progress, null);
});

test('新场记只沿用同一地点的背景，手机不显示现场背景', () => {
  const before = { background: { roleId: 'a', category: 'indoor' as const, location: '音乐厅' } };
  const display = (location: string, channel: 'scene' | 'phone' = 'scene') => {
    const t: Turn = { ...turn(2), channel, before, boundary: { declaredPlace: true }, afterLedger: {
      timeAndScene: { clockMode: 'story', storyTime: '周六', location, subLocation: '', fixedAppearance: '', weather: '', lightingAndEnv: '' },
      positions: [], spatialRelations: '',
    } };
    return roomPerformance({ ...initial, turns: [t] }, { key: '', index: 0, chars: 0 }, channel).place;
  };
  assert.equal(display('老街'), null);
  assert.equal(display('音乐厅'), before.background);
  assert.equal(display('音乐厅', 'phone'), null);
});

test('旧发言沿用现场，手机展示整条消息且不读出语音，切换到别处不能替对方交棒', () => {
  const first: Turn = { ...turn(1), kind: 'role', speakerRoleId: 'a', name: '甲', sealed: true,
    segments: [{ segmentId: 's', text: '明天见' }] };
  const second: Turn = { ...first, seq: 2, turnId: '2', name: '乙', speakerRoleId: 'b', channel: 'phone',
    sealed: false, segments: [{ segmentId: 'p1', text: '明天' }, { segmentId: 'p2', text: '见' }] };
  const room: Snapshot = { ...initial, channel: 'phone', turns: [first, second] };
  const read = { key: '', index: 0, chars: 0 };
  const scene = roomPerformance(room, read, 'scene');
  assert.equal(scene.display, first);
  assert.equal(scene.unread, true);
  assert.equal(scene.live, false);
  assert.equal(scene.progress, null);
  const phone = roomPerformance(room, read, 'phone');
  assert.equal(phone.display, second);
  assert.equal(phone.live, true);
  assert.equal(phone.speech, null);
  assert.equal(phone.progress?.throughOrdinal, 1);
  assert.equal(phone.progress?.finalSegmentId, 'p2');
  assert.equal(roomPerformance({ ...room, presented: '2/1' }, read, 'phone').progress, null);
  assert.equal(roomPerformance({ ...room, turns: [first, { ...second, deleted: true }] }, read, 'phone').display, undefined);
});

test('手记只指向公开的有效回复，不采用已撤回或更换修订的原文', () => {
  const source = { ...turn(1), name: '甲', speakerRoleId: 'a' };
  const reply: Turn = { ...turn(2), kind: 'role', name: '乙', speakerRoleId: 'b', replyToTurnId: '1', replyToRevision: 1 };
  const room = { ...initial, turns: [source, reply] };
  assert.equal(replyTarget(reply, room), '甲');
  assert.equal(replyTarget({ ...reply, addressedTo: ['player'] }, room), '我');
  assert.equal(replyTarget(reply, { ...room, turns: [{ ...source, deleted: true }, reply] }), '');
  assert.equal(replyTarget({ ...reply, replyToRevision: 2 }, room), '');
  assert.equal(replyTarget({ ...reply, addressedTo: ['c'] }, {
    ...room, seats: [{ roleId: 'c', name: '丙', assetId: null, present: true, available: true }],
  }), '丙');
});

test('故事手记按席位显示站位和持物的主人，缺失成员不暴露内部编号', () => {
  const seats = [{ roleId: 'a', name: '阿澄', assetId: null, present: true, available: true }];
  assert.equal(roomPersonName('role:a', seats), '阿澄');
  assert.equal(roomPersonName('role:unknown', seats), '已离开的成员');
  assert.equal(roomPersonName('player', seats), '我');
  assert.equal(roomPersonName('npc:店员', seats), '店员');
});

test('现场席签与手机名单分别读取，旧成员沿用原状态，预点名只在指定一边提示', () => {
  const seat = { roleId: 'a', name: '甲', assetId: null, present: true, available: true };
  const room: Snapshot = { ...initial, pending: 'a', pendingChannel: 'phone', seats: [
    seat, { ...seat, roleId: 'b', scenePresent: false, phonePresent: true },
    { ...seat, roleId: 'c', scenePresent: true, phonePresent: false },
    { ...seat, roleId: 'd', present: false },
  ] };
  const read = { key: '', index: 0, chars: 0 };
  const scene = roomPerformance(room, read, 'scene');
  const phone = roomPerformance(room, read, 'phone');
  assert.deepEqual(scene.seats.map(member => member.roleId), ['a', 'c']);
  assert.deepEqual(phone.seats.map(member => member.roleId), ['a', 'b']);
  assert.equal(scene.nextSpeaker, undefined);
  assert.equal(phone.nextSpeaker, seat);
  assert.equal(roomPerformance({ ...room, pendingChannel: undefined }, read).nextSpeaker, seat);
  assert.equal(roomPerformance({ ...room, pending: 'c' }, read, 'phone').nextSpeaker, undefined);
  assert.equal(room.seats.length, 4, '暂离仍保留在房间成员名单内');
});

test('较晚抵达的旧名单只能更新房名，不能让离场成员重新到场', async () => {
  const seat = { roleId: 'a', name: '甲', assetId: null, present: true, available: true, scenePresent: true, phonePresent: true };
  const changed = { ...initial, version: 41, seats: [{ ...seat, scenePresent: false }] };
  const seen: Snapshot[] = [];
  const sync = createRoomSync({ roomId: 'room', apply: snapshot => seen.push(snapshot), onError: assert.fail,
    fetchSnapshot: async () => ({ ...changed, version: 42, seats: [] }) });
  sync.receive(changed);
  sync.metadata({ ...initial, metadataRevision: 1, name: '新名' }, [seat]);
  assert.equal(seen.at(-1)?.name, '新名');
  assert.equal(seen.at(-1)?.seats[0]?.scenePresent, false);
  sync.metadata({ ...changed, metadataRevision: 1 }, [{ ...changed.seats[0]!, available: false }]);
  assert.equal(seen.at(-1)?.seats[0]?.available, false);
  sync.metadata({ ...changed, metadataRevision: 1, version: 42 }, [seat]);
  await Promise.resolve();
  assert.equal(seen.at(-1)?.version, 42);
  assert.deepEqual(seen.at(-1)?.seats, []);
  sync.close();
});

test('另一边有人或本边角色全停用，当前输入框都只能保留草稿', () => {
  const read = { key: '', index: 0, chars: 0 };
  const seat = { roleId: 'a', name: '甲', assetId: null, present: true, available: true, scenePresent: false, phonePresent: true };
  const room = { ...initial, seats: [seat] };
  assert.equal(roomPerformance(room, read, 'scene').hasAudience, false);
  assert.equal(roomPerformance(room, read, 'phone').hasAudience, true);
  const disabled = roomPerformance({ ...room, seats: [{ ...seat, available: false }] }, read, 'phone');
  assert.equal(disabled.seats.length, 1);
  assert.equal(disabled.hasAudience, false);
});

test('同版本通知可以提示共享书已失效，迟到通知不能还原旧选择', () => {
  const previous = { roleId: 'a', bookId: 'city', revision: 1, name: '城', entryCount: 1, stale: false };
  const seen: Snapshot[] = [];
  const sync = createRoomSync({ roomId: 'room', apply: snapshot => seen.push(snapshot), onError: assert.fail,
    fetchSnapshot: async () => initial });
  sync.receive({ ...initial, sharedWorldbook: previous });
  sync.metadata(initial, [], { ...previous, stale: true });
  assert.equal(seen.at(-1)?.sharedWorldbook?.stale, true);
  sync.receive({ ...initial, version: 41, sharedWorldbook: { ...previous, revision: 2 } });
  sync.metadata(initial, [], previous);
  assert.equal(seen.at(-1)?.sharedWorldbook?.revision, 2);
  sync.close();
});
