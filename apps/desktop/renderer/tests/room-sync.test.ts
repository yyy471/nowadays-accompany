import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeMetadata, mergeRoom, type Snapshot, type Turn } from '../src/conversation/room-sync';

function turn(seq: number, revision = 1): Turn {
  return { seq, revision, turnId: String(seq), kind: 'user', name: '我', speakerRoleId: null, content: String(seq),
    assetId: null, status: 'completed', segments: [], sealed: false };
}
const initial: Snapshot = { roomId: 'room', name: '初名', metadataRevision: 0, directorResourceId: null, directorModelName: null,
  version: 40, seats: [], turns: Array.from({ length: 40 }, (_, i) => turn(i + 1)), used: 0,
  nextBefore: null, pending: null, presented: null, waitReason: null };

test('同版本旧快照和较晚到达的改名不会覆盖最新名称，元数据与发言可分别前进', () => {
  const changed = mergeMetadata(initial, { roomId: 'room', name: '新名', metadataRevision: 2 });
  assert.deepEqual(mergeRoom(changed, initial), changed);
  assert.deepEqual(mergeMetadata(changed, { roomId: 'room', name: '旧名', metadataRevision: 1 }), changed);
  const next = mergeRoom(changed, { ...initial, version: 42 })!;
  assert.equal(next.version, 42);
  assert.equal(next.name, '新名');
  const conflict = mergeRoom(next, { ...initial, metadataRevision: 3, name: '更名' })!;
  assert.equal(conflict.version, 42);
  assert.equal(conflict.name, '更名');
});

test('增量按序号替换修订与封存，最多保留最近一页，跳版只接受重连快照', () => {
  const delta = { ...initial, baseVersion: 40, version: 41, turns: [turn(40, 2), turn(41)] };
  const next = mergeRoom(initial, delta)!;
  assert.equal(next.turns.length, 40);
  assert.equal(next.turns[38]?.revision, 2);
  assert.equal(next.nextBefore, 2);
  assert.equal(mergeRoom(next, delta), next);
  assert.equal(mergeRoom(next, { ...delta, baseVersion: 42, version: 43 }), next);
  assert.equal(mergeRoom(next, { ...initial, version: 43 })?.version, 43);
});
