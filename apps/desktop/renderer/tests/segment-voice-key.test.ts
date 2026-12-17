import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { isSpeakable, segmentSpeechKey, voicePrefetchSignature } from '../src/conversation/segment-voice-key.ts';
import { SegmentVoicePlayer } from '../src/conversation/segment-voice-player.ts';
import { createEmptyState } from '../src/conversation/session-types.ts';
import { applyAnnotationUpdate, buildSnapshot } from '../src/conversation/session-snapshot.ts';
import { createRowIdRegistry } from '../src/conversation/window-model.ts';
import type { PerfRow } from '../src/conversation/history.ts';
import type { PerformanceAnchor } from '../src/conversation/performance-controller.ts';

function line(id = 1, voiceEmotion?: string | null): PerfRow {
  return { id, role: 'assistant', messageId: 'm', segmentId: 's' + id, text: '车来了。', ordinal: id,
    voiceEmotion, action: '', actionVisible: false, sprite: null, status: 'completed', createdAt: 1 };
}

class Player {
  paused = true;
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  released = false;
  constructor(readonly url: string) {}
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  removeAttribute() { this.released = true; }
}

function setup(t: TestContext, clock: Pick<ConstructorParameters<typeof SegmentVoicePlayer>[0], 'capture' | 'started' | 'ended'> = {}) {
  const players: Player[] = [], urls: string[] = [], revoked: string[] = [];
  const requests: { path: string; body: object; signal: AbortSignal; finish(status?: number): void }[] = [];
  const notices: string[] = [];
  const started: PerfRow[] = [];
  let available: boolean | null = null, playing: number | null = null, pending: number | null = null;
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const win = {
    setTimeout(fn: () => void, ms: number) { assert.equal(ms, 220); timers.set(nextTimer, fn); return nextTimer++; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  Object.assign(globalThis, { window: win, Audio: class extends Player {
    constructor(url: string) { super(url); players.push(this); }
  } });
  t.mock.method(URL, 'createObjectURL', () => { const url = 'blob:test-' + urls.length; urls.push(url); return url; });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => revoked.push(url));
  // 即使请求已取消也允许旧传输返回，验证成功与失败两条迟到路径。
  t.mock.method(globalThis, 'fetch', (path: string, init: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ path, body: JSON.parse(String(init.body)), signal: init.signal!,
      finish(status = 200) { resolve(new Response(status === 200 ? 'audio' :
        JSON.stringify({ error: { code: 'VOICE_DISABLED', message: '停用' } }), { status })); } });
  }));
  const voice = new SegmentVoicePlayer({
    availability: value => { available = value; }, playing: id => { playing = id; },
    started: row => started.push(row),
    ...clock,
    pending: id => { pending = id; }, notify: text => notices.push(text),
  });
  voice.reset('role', 'window');
  voice.configure('2026-12-16T00:00:00Z', true);
  t.after(() => {
    voice.release();
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'Audio');
    assert.deepEqual([...revoked].sort(), [...urls].sort());
  });
  return { voice, players, urls, revoked, requests, notices, started,
    state: () => ({ available, playing, pending }),
    advance() { const due = [...timers.values()]; timers.clear(); due.forEach(fn => fn()); } };
}

test('预取和点播共用稳定台词边界，叹词和拟声只允许主动点播', t => {
  const { voice, requests, advance } = setup(t);
  const invalid = [
    { text: ' “……” ' }, { text: '🎵！！' }, { text: ' ' }, { text: '（抬头）', action: '抬头' },
    { actionVisible: true }, { segmentId: '' }, { otherSpeaker: '店员' }, { channel: 'phone' as const },
    { role: 'user' as const }, { format: 'markdown' as const },
  ].map(change => ({ ...line(), ...change }));
  voice.prefetch(invalid);
  for (const row of invalid) voice.play(row);
  assert.equal(requests.length, 0);
  for (const text of ['嗯。', '「啊！」', '砰砰！', '咚！', '哦哦']) {
    const row = { ...line(), text };
    assert.equal(isSpeakable(row), true);
    voice.prefetch([row]);
    voice.play(row, true);
    advance();
  }
  assert.equal(requests.length, 0);
  voice.play({ ...line(), text: '嗯。' });
  voice.prefetch([{ ...line(2), text: '走！' }, { ...line(3), text: '嗯，走吧。' }]);
  assert.equal(requests.length, 3, '有明确语义的单字指令和完整台词仍允许自动播报');
});

test('播放器在领取意图时绑定阅读修订，迟到 playing 和 ended 都不能接管新句', async t => {
  let current: PerformanceAnchor = { scopeId: 'w', epoch: 3, messageId: 'm', segmentId: 's1', ordinal: 1, revision: 1 };
  const events: string[] = [];
  const { voice, players, requests, advance } = setup(t, {
    capture: row => row.segmentId === current.segmentId ? current : undefined,
    started: (_, anchor) => events.push('start-' + anchor?.revision),
    ended: anchor => events.push('end-' + anchor.revision),
  });
  voice.play(line(), true);
  advance();
  requests[0].finish();
  await tick();
  current = { ...current, revision: 2 };
  players[0].onplaying!();
  assert.ok(players[0].released);
  assert.deepEqual(events, []);
  voice.play(line(), true);
  advance();
  await tick();
  players[1].onplaying!();
  const lateEnd = players[1].onended!;
  current = { ...current, segmentId: 's2', ordinal: 2, revision: 3 };
  voice.play(line(2), true);
  advance();
  requests[1].finish();
  await tick();
  assert.deepEqual(events, ['start-2']);
  players[2].onplaying!();
  lateEnd();
  assert.deepEqual(events, ['start-2', 'end-2', 'start-3']);
  players[2].onended!();
  assert.deepEqual(events, ['start-2', 'end-2', 'start-3', 'end-3']);
});

test('推进立刻撤销合成请求，迟到的失败不污染下一句，已开始的旧声只在新声 playing 时停止', async t => {
  const { voice, requests, players, state, advance } = setup(t);
  voice.play(line());
  requests[0].finish();
  await tick();
  players[0].onplaying!();
  voice.play(line(2), true);
  advance();
  voice.cancelPending();
  assert.equal(requests[1].signal.aborted, true);
  requests[1].finish(409);
  voice.play(line(3));
  requests[2].finish();
  await tick();
  assert.equal(state().available, true);
  assert.equal(players[0].paused, false);
  players[1].onplaying!();
  assert.equal(players[0].released, true);
  assert.equal(state().playing, 3);
});

test('只在实际开始播放时回报一次；重置撤销候选，不中断已播放的声音或误报迟到启动', async t => {
  const { voice, players, requests, started, advance } = setup(t);
  const first = line(1), second = line(2);
  voice.prefetch([first, second]);
  requests.forEach(request => request.finish());
  await tick();
  voice.play(first, true);
  advance();
  await tick();
  assert.deepEqual(started, []);
  players[0]!.onplaying!();
  players[0]!.onplaying!();
  assert.deepEqual(started, [first]);
  voice.play(second, true);
  advance();
  await tick();
  const late = players[1]!.onplaying!;
  voice.cancelPending();
  late();
  assert.equal(players[0]!.paused, false);
  assert.equal(players[1]!.paused, true);
  assert.deepEqual(started, [first]);
});

test('voice_cache_key_includes_emotion', async t => {
  const identity = { roleId: 'r', windowId: 'w', segmentId: 's', text: '你好', voiceRevision: 'none' };
  const key = (emotion?: string | null) => segmentSpeechKey({ ...identity, emotion });
  assert.equal(key(), key('  '));
  assert.equal(key(), key(null));
  assert.equal(key(' 紧张 '), key('紧张'));
  assert.notEqual(key('紧张'), key('平静'));
  for (const field of Object.keys(identity)) assert.notEqual(key(), segmentSpeechKey({ ...identity, [field]: '替换' }));
  const { voice, requests } = setup(t);
  voice.prefetch([line(1), line(2, '  '), line(3, null), line(4, ' 平静 ')]);
  assert.deepEqual(requests.map(r => r.body), [{}, {}, {}, { emotion: '平静' }]);
});

test('voice_prefetch_refreshes_on_late_annotation', async t => {
  const { voice, requests, urls } = setup(t);
  const state = createEmptyState(), id = createRowIdRegistry().id;
  state.messages.set('m', { record: { messageId: 'm', sender: 'assistant', status: 'completed',
    content: '车来了。', sequence: 1, createdAt: '2026-12-16T00:00:00Z' }, segments: [{
    messageId: 'm', segmentId: 's1', text: '车来了。', ordinal: 0, startOffset: 0, endOffset: 4, kind: 'speech',
  }] });
  const first = buildSnapshot(state, id, 'role').current!;
  state.current = first;
  voice.prefetch([first]);
  applyAnnotationUpdate(state, 'm', [{ segmentId: 's1', voiceEmotion: '轻声' }]);
  const next = buildSnapshot(state, id, 'role').current!;
  assert.equal(first.id, next.id);
  assert.equal(next.voiceEmotion, '轻声');
  const sign = (row: PerfRow) => voicePrefetchSignature([row], 'none');
  assert.notEqual(sign(first), sign(next));
  assert.notEqual(sign(next), sign({ ...next, text: '改口' }));
  assert.notEqual(sign(next), voicePrefetchSignature([next], '新配置'));
  assert.equal(sign(first), sign({ ...first, voiceEmotion: '  ' }));
  voice.prefetch([next]);
  assert.equal(requests.length, 2);
  requests[1]!.finish();
  requests[0]!.finish();
  await tick();
  assert.equal(urls.length, 1);
  voice.play(next);
  await tick();
  assert.equal(requests.length, 2);
});

test('voice_pending_candidate_is_invalidated_by_new_emotion', async t => {
  const { voice, players, requests, advance, state } = setup(t);
  voice.play(line(), true);
  voice.sync([line(1, '轻声')]);
  advance();
  assert.deepEqual(requests.map(r => r.body), [{ emotion: '轻声' }]);
  requests[0]!.finish();
  await tick();
  const oldStart = players[0]!.onplaying!;
  voice.prefetch([line(1, '惊喜')]);
  assert.ok(players[0]!.paused);
  oldStart();
  assert.equal(state().playing, null);
  requests[1]!.finish();
  await tick();
  advance();
  await tick();
  players[1]!.onplaying!();
  assert.equal(state().playing, 1);
  assert.deepEqual(requests[1]?.body, { emotion: '惊喜' });
});

test('voice_playing_audio_is_not_restarted_by_annotation', async t => {
  const { voice, players, requests, advance } = setup(t);
  voice.play(line());
  requests[0]!.finish();
  await tick();
  players[0]!.onplaying!();
  voice.prefetch([line(1, '急切')]);
  requests[1]!.finish();
  await tick();
  advance();
  assert.equal(players.length, 1);
  assert.equal(players[0]!.paused, false);
  voice.play(line(1, '急切'));
  await tick();
  assert.equal(players[0]!.paused, false);
  assert.equal(requests.length, 2);
  assert.notEqual(players[1]!.url, players[0]!.url);
  players[1]!.onplaying!();
  assert.ok(players[0]!.paused);
});

test('voice_old_window_response_is_discarded', async t => {
  const { voice, players, requests, state, urls, notices } = setup(t);
  voice.play(line());
  voice.prefetch([line(2)]);
  voice.reset('role', 'next');
  voice.configure('v1', true);
  voice.play(line());
  voice.reset('other', 'next');
  voice.configure('v1', true);
  voice.prefetch([line()]);
  voice.configure('v2', true);
  voice.play(line());
  assert.equal(requests.length, 5);
  assert.ok(requests.slice(0, 4).every(r => r.signal.aborted));
  requests[0]!.finish(409);
  requests[1]!.finish();
  requests[2]!.finish();
  requests[3]!.finish(409);
  requests[4]!.finish();
  await tick();
  assert.deepEqual(notices, []);
  assert.equal(players.length, 1);
  assert.equal(urls.length, 1);
  assert.equal(state().available, true);
  assert.match(requests.at(-1)!.path, /roles\/other\/windows\/next/);
  players[0]!.onplaying!();
  assert.equal(state().playing, 1);
});

test('voice_cache_evicts_and_releases_blob_urls', async t => {
  const { voice, requests, urls, revoked } = setup(t);
  voice.prefetch(Array.from({ length: 50 }, (_, i) => line(i)));
  requests.forEach(r => r.finish());
  await tick();
  assert.equal(urls.length, 50);
  assert.deepEqual(revoked, urls.slice(0, 2));
  voice.release();
  assert.deepEqual(revoked, urls);
});

test('voice_prefetch_deduplicates_identical_requests', async t => {
  const { voice, requests, players } = setup(t);
  voice.prefetch([line(), line(1, null), line(1, ' ')]);
  voice.play(line());
  assert.equal(requests.length, 1);
  requests[0]!.finish();
  await tick();
  assert.equal(players.length, 1);
  voice.prefetch([line(1, ' '), line()]);
  assert.equal(requests.length, 1);
});

test('手动点播最新正文和情绪时，即使未触发预取也丢弃旧请求的失败', async t => {
  const { voice, requests, players, state, notices } = setup(t);
  voice.prefetch([line()]);
  voice.play({ ...line(1, '低声'), text: '车到了。' });
  assert.ok(requests[0]!.signal.aborted);
  requests[1]!.finish();
  await tick();
  requests[0]!.finish(409);
  await tick();
  assert.equal(state().available, true);
  assert.deepEqual(notices, []);
  assert.equal(players.length, 1);
});

test('删除在播消息不影响另一条待播，原窗同键重载隔离旧代际的响应', async t => {
  const { voice, requests, players, state, urls } = setup(t);
  voice.play(line());
  requests[0]!.finish();
  await tick();
  players[0]!.onplaying!();
  const other = { ...line(2), messageId: 'other' };
  voice.play(other);
  voice.invalidateMessage('m');
  assert.ok(players[0]!.paused);
  assert.equal(state().pending, 2);
  voice.reset('role', 'window');
  voice.configure('2026-12-16T00:00:00Z', true);
  voice.play(other);
  requests[1]!.finish();
  requests[2]!.finish();
  await tick();
  assert.equal(players.length, 2);
  assert.equal(urls.length, 2);
  players[1]!.onplaying!();
  assert.equal(state().playing, 2);
});

test('voice_action_advance_preserves_started_audio', async t => {
  const { voice, players, requests, state, advance } = setup(t);
  voice.play(line());
  requests[0]!.finish();
  await tick();
  players[0]!.onplaying!();
  voice.play(line(2), true);
  voice.cancelPending();
  advance();
  assert.equal(requests.length, 1);
  voice.play(line(2));
  voice.cancelPending();
  requests[1]!.finish();
  await tick();
  assert.equal(players.length, 1);
  assert.equal(state().playing, 1);
  assert.equal(players[0]!.paused, false);
  voice.stop();
  assert.ok(players[0]!.paused);
  assert.equal(state().playing, null);
});
