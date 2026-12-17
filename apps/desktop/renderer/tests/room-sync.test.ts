import assert from 'node:assert/strict';
import test from 'node:test';
import { roomPerformance } from '../src/conversation/room-performance';
import { createRoomSync, mergeMetadata, mergeRoom, type Snapshot, type Turn } from '../src/conversation/room-sync';

function turn(seq: number, revision = 1): Turn {
  return { seq, revision, turnId: String(seq), kind: 'user', name: '我', speakerRoleId: null, content: String(seq),
    assetId: null, status: 'completed', segments: [], sealed: false };
}
const initial: Snapshot = { roomId: 'room', name: '初名', metadataRevision: 0, directorResourceId: null, directorModelName: null,
  version: 40, seats: [], turns: Array.from({ length: 40 }, (_, i) => turn(i + 1)), used: 0,
  nextBefore: null, pending: null, presented: null, waitReason: null };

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
