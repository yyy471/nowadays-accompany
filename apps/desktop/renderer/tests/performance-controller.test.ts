import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { PerformanceController, type PerformanceAnchor } from '../src/conversation/performance-controller.ts';
import { StageFrameGate } from '../src/conversation/stage-frame.ts';
import { createStageRevealBridge } from '../src/conversation/stage-reveal.ts';
import { advancePending, handleStreamEvent } from '../src/conversation/session-events.ts';
import { buildSnapshot } from '../src/conversation/session-snapshot.ts';
import { createEmptyState, pendingSubmission, type SessionContext } from '../src/conversation/session-types.ts';
import { createRowIdRegistry } from '../src/conversation/window-model.ts';
import type { StreamEventView } from '../src/conversation/api-types.ts';

function setup() {
  const gate = new StageFrameGate('w');
  const frames = new Map<string, (ok: boolean) => void>();
  const stage = createStageRevealBridge({ gate, resolveSprite: id => id, decode: (_, url) =>
    new Promise(resolve => frames.set(url, ok => { gate.settle(gate.currentEpoch(), url, ok); resolve(ok); })) });
  const audio: (PerformanceAnchor | null)[] = [], events: string[] = [];
  let cancels = 0;
  const controller = new PerformanceController({ scopeId: 'w', epoch: 5, stage,
    onAudio: anchor => audio.push(anchor), cancelPending: () => { cancels++; } });
  const state = createEmptyState();
  state.windowId = 'w';
  state.pending = { ...pendingSubmission(), awaitingSubmission: false, executionId: 'e', outputEpoch: 7 };
  const ctx = { state: { current: state }, performance: controller, rowIds: { current: createRowIdRegistry() },
    presentation: null, refresh: () => {}, storySubmissions: { current: new Map() }, roleRef: { current: 'r' },
    emit: event => events.push(event.reason) } as SessionContext;
  const snapshot = () => buildSnapshot(state, ctx.rowIds.current!.id, 'r');
  const send = (type: StreamEventView['type'], data: object) => handleStreamEvent(ctx, { type, executionId: 'e',
    outputEpoch: 7, replyMessageId: 'm', streamEventId: state.cursor + 1, ...data } as StreamEventView);
  const add = (...ordinals: number[]) => send('message_segments', { partial: true,
    segments: ordinals.map(ordinal => ({ segmentId: 's' + ordinal, messageId: 'm', ordinal, text: '第' + ordinal + '句。',
      spriteAssetId: 'pose' + ordinal, kind: ordinal === 1 ? 'narration' : 'speech' })) });
  return { gate, controller, ctx, state, frames, audio, events, snapshot, send, add, cancels: () => cancels };
}

test('首句一稳定就准备，等待时继续接收 SSE，阅读和实播分别推进', async () => {
  const { add, frames, events, send, snapshot, controller, audio } = setup();
  send('message_delta', { delta: '未闭合的草稿' });
  assert.equal(snapshot().upcoming?.length, 0);
  assert.equal(frames.size, 0);
  add(0);
  assert.ok(frames.has('pose0'));
  add(1, 2);
  assert.equal(snapshot().messages.length, 0);
  frames.get('pose0')!(true);
  await tick();
  const first = snapshot().current!;
  assert.equal(first.sprite, 'pose0');
  const anchor = controller.capture(first)!;
  assert.equal(anchor.epoch, 7);
  controller.audioStarted(anchor);
  add(3);
  send('message_completed', {});
  assert.equal(snapshot().current, first);
  assert.equal(snapshot().upcoming?.length, 3);
  assert.equal(events.filter(e => e === 'segment').length, 1);
  assert.deepEqual(audio, [anchor]);
  controller.audioEnded(anchor);
  assert.equal(audio.at(-1), null);
});

test('首帧准备时终态回执改为整段直出，只有最终帧落定才写已读位置', async () => {
  const { add, frames, send, ctx, events, snapshot } = setup();
  const shown: number[] = [];
  ctx.presentation = { shown: (_target, count) => { shown.push(count); } } as NonNullable<SessionContext['presentation']>;
  add(0, 1, 2);
  send('message_completed', { receiptReply: true });
  frames.get('pose0')!(true);
  await tick();
  assert.deepEqual(shown, []);
  assert.equal(snapshot().current, null);
  frames.get('pose2')!(true);
  await tick();
  assert.deepEqual(shown, [3]);
  assert.equal(snapshot().current?.segmentId, 's2');
  assert.equal(snapshot().activeId, null);
  assert.deepEqual(events.filter(event => event === 'terminal' || event === 'segment'), ['terminal']);
});

test('冷帧连续推进只提交最后一个目标，跨段和错误修订的音频不能驱动舞台', async () => {
  const { add, ctx, gate, frames, snapshot, controller, events, audio, cancels } = setup();
  gate.settle(gate.currentEpoch(), 'pose0', true);
  add(0, 1, 2);
  const first = controller.capture(snapshot().current!)!;
  controller.audioStarted(first);
  const count = cancels();
  assert.ok(advancePending(ctx));
  assert.ok(cancels() > count);
  assert.ok(advancePending(ctx));
  frames.get('pose1')!(true);
  await tick();
  assert.equal(snapshot().current?.segmentId, 's0');
  frames.get('pose2')!(true);
  await tick();
  const row = snapshot().current!;
  assert.equal(row.segmentId, 's2');
  const current = controller.capture(row)!;
  assert.equal(events.filter(e => e === 'segment').length, 2);
  controller.audioStarted(current);
  const before = audio.length;
  for (const wrong of [first, { ...current, scopeId: 'other' }, { ...current, epoch: 8 },
    { ...current, ordinal: 0 }, { ...current, revision: 1 }, { ...current, messageId: 'new' }]) {
    controller.audioStarted(wrong);
    controller.audioEnded(wrong);
  }
  assert.equal(audio.length, before);
  assert.equal(controller.capture(row), current);
  assert.equal(snapshot().current, row);
  controller.dispose();
  assert.equal(audio.at(-1), null);
  controller.audioStarted(current);
  assert.equal(audio.at(-1), null);
});

test('撤回、重生成与卸载作废在途揭示，解码迟到不复活', async () => {
  for (const operation of ['delete', 'regenerate', 'dispose']) {
    const { add, controller, frames, send, events, snapshot } = setup();
    add(0);
    if (operation === 'dispose') controller.dispose();
    else send('turn_mutated', { messageId: 'm', operation });
    frames.get('pose0')!(true);
    await tick();
    assert.ok(!events.includes('segment'));
    assert.equal(snapshot().current, null);
  }
});

test('首帧等待时更正差分和终态，旧图不能放行新句或重复揭示', async () => {
  const { add, frames, send, events, snapshot } = setup();
  add(0);
  send('segment_annotations', { messageId: 'm', items: [{ segmentId: 's0', spriteAssetId: 'fixed' }] });
  send('message_completed', {});
  frames.get('pose0')!(true);
  await tick();
  assert.equal(snapshot().current, null);
  frames.get('fixed')!(false);
  await tick();
  assert.equal(snapshot().current?.sprite, 'fixed');
  assert.equal(events.filter(e => e === 'segment').length, 1);
});

test('双时钟按完整锚点隔离；跳过、恢复及同一行号跨窗复用不接受旧音频', async () => {
  const { controller, audio, cancels } = setup();
  const anchor = { scopeId: 'w', epoch: 5, messageId: 'm', segmentId: 's', ordinal: 0, revision: 1 };
  await controller.prepare(anchor);
  assert.equal(controller.audioStarted(anchor), false);
  controller.reveal(anchor);
  assert.equal(controller.audioStarted({ ...anchor }), true);
  const before = cancels();
  controller.skip(anchor);
  assert.equal(cancels(), before + 1);
  assert.equal(audio.at(-1), null);
  controller.reveal(anchor);
  assert.equal(controller.audioStarted(anchor), false);
  const restored = { id: 1, messageId: 'm', segmentId: 's', ordinal: 0, role: 'assistant' as const,
    text: '到了。', action: '', actionVisible: false, sprite: null, status: 'completed' as const, createdAt: 1 };
  controller.restore(restored, 6);
  const current = controller.capture(restored)!;
  assert.equal(controller.audioStarted(anchor), false);
  assert.equal(controller.audioStarted({ ...current, scopeId: 'other' }), false);
  assert.equal(controller.audioStarted(current), true);
  controller.audioEnded(anchor);
  assert.equal(audio.at(-1), current);
  controller.dispose();
});

test('取消冷帧释放图片回调与截止计时，旧请求不污染同 URL 下一次解码', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const images: FakeImage[] = [];
  class FakeImage {
    removed = false;
    onload?: (() => void) | null;
    onerror?: (() => void) | null;
    constructor() { images.push(this); }
    removeAttribute(name: string) { this.removed = name === 'src'; }
    decode() { return new Promise<void>(() => {}); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: FakeImage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Image', previous);
    else Reflect.deleteProperty(globalThis, 'Image');
  });
  const gate = new StageFrameGate();
  const stage = createStageRevealBridge({ gate, resolveSprite: id => id });
  const row = { id: 1, messageId: 'm', segmentId: 's', ordinal: 0, role: 'assistant' as const,
    text: '到了。', action: '', actionVisible: false, sprite: 'same', status: 'completed' as const, createdAt: 1 };
  const commits: string[] = [];
  const request = (key: string) => stage.request({ key, row, rows: [row], run: () => commits.push(key) });
  request('old');
  const late = images[0].onload!;
  t.mock.timers.tick(20);
  stage.cancel();
  assert.equal(images[0].onload, null);
  assert.equal(images[0].onerror, null);
  assert.ok(images[0].removed);
  request('new');
  late();
  t.mock.timers.tick(180);
  await tick();
  assert.deepEqual(commits, []);
  assert.equal(gate.hasFailed('same'), false);
  images[1].onload!();
  await tick();
  t.mock.timers.tick(1000);
  assert.deepEqual(commits, ['new']);
  assert.equal(gate.isReady('same'), true);
});

test('跳过只到点击时已就绪的末段，解码超时只落定一次，后续追加仍待读', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { add, ctx, frames, snapshot, gate, events } = setup();
  add(0, 1, 2);
  assert.ok(advancePending(ctx, true));
  add(3);
  t.mock.timers.tick(199);
  assert.equal(snapshot().messages.length, 0);
  t.mock.timers.tick(1);
  assert.equal(snapshot().current?.segmentId, 's2');
  assert.equal(snapshot().upcoming?.[0]?.segmentId, 's3');
  assert.ok(gate.hasFailed('pose2'));
  frames.get('pose0')!(true);
  frames.get('pose2')!(true);
  await tick();
  assert.equal(gate.isReady('pose2'), false);
  assert.equal(events.filter(e => e === 'segment').length, 1);
  assert.ok(advancePending(ctx), '没有 600ms 驻留锁');
  frames.get('pose3')!(true);
  await tick();
  assert.equal(snapshot().current?.segmentId, 's3');
});
