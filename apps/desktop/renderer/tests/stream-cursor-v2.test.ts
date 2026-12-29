import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { MessagePageView } from '../src/conversation/api-types.ts';
import { invalidateBackendBaseUrl } from '../src/conversation/backend-base.ts';
import { PresentationProgress } from '../src/conversation/presentation-progress.ts';
import { handleStreamEvent, subscribeEvents } from '../src/conversation/session-events.ts';
import { buildSnapshot, hydratePage, mergeTerminalReply } from '../src/conversation/session-snapshot.ts';
import { createEmptyState, pendingSubmission, revealThrough, type SessionContext } from '../src/conversation/session-types.ts';
import { settleMessageReceipt } from '../src/conversation/use-window-session.ts';
import { createRowIdRegistry } from '../src/conversation/window-model.ts';

const output = { executionId: 'exec', outputEpoch: 6, messageId: 'reply' };
const now = '2026-12-17T00:00:00.000Z';
const ack = { windowId: 'win', clientId: 'client', executionId: 'exec', outputEpoch: 6,
  throughOrdinal: 2, lastAudioOrdinal: 1, updatedAt: now };
function page(): MessagePageView {
  const lines = ['第一句。', '第二句。', '第三句。'];
  return {
    items: [{ messageId: 'reply', windowId: 'win', sender: 'assistant', content: lines.join(''), sourcePlatform: 'nowadays',
      status: 'generating', sequence: 10, submissionId: null, createdAt: now, updatedAt: now }],
    segments: lines.map((text, ordinal) => ({ messageId: 'reply', windowId: 'win', segmentId: 's' + ordinal,
      kind: 'speech', text, ordinal, startOffset: ordinal * 4, endOffset: (ordinal + 1) * 4, outfitId: null,
      homeAssetId: null, spriteAssetId: null, annotatedAt: null, createdAt: now })),
    nextBefore: null, nextAfter: null, activeReply: { ...output, text: lines.join('') },
    cursor: 7, streamCursor: { streamEpoch: 2, eventId: 7 }, presentationAck: ack,
  };
}

function session() {
  let generation = 1;
  const emitted: string[] = [];
  const ctx: SessionContext = {
    clientId: 'client', presentation: new PresentationProgress('role', 'win', 'client'), nextGeneration: () => ++generation,
    state: { current: { ...createEmptyState(), windowId: 'win', generation } },
    roleRef: { current: 'role' }, source: { current: null }, rowIds: { current: createRowIdRegistry() },
    submissions: { current: new Map() }, storySubmissions: { current: new Map() }, draftConfirmationSequence: { current: 0 },
    emit: event => emitted.push(event.reason), refresh: () => {},
  };
  const snapshot = () => buildSnapshot(ctx.state.current, ctx.rowIds.current!.id, 'role');
  return { ctx, snapshot, emitted };
}

function blockedSubmission(channel: 'scene' | 'phone') {
  const { ctx, snapshot } = session();
  const submission = { channel, submissionId: 'old', content: '后续批次', startCursor: 0 };
  const message = { ...page().items[0]!, messageId: 'later', sender: 'user' as const,
    channel, status: 'received', submissionId: submission.submissionId, content: submission.content };
  const result = { message, decisionScheduled: false, duplicate: true, waitReason: 'WINDOW_BLOCKED' as const };
  const key = JSON.stringify(['role', 'win']);
  ctx.submissions.current.set(key, submission);
  const pending = ctx.state.current.pending = pendingSubmission('send');
  pending.channel = channel;
  return { ctx, snapshot, pending, submission, key, result };
}

test('后续批次重复提交仍被阻塞时改读队首，不能再用旧提交重试或清空另一角色的记录', () => {
  for (const channel of ['scene', 'phone'] as const) {
    const { ctx, snapshot, pending, submission, key, result } = blockedSubmission(channel);
    const other = JSON.stringify(['other-role', 'win']);
    ctx.submissions.current.set(other, submission);
    const failed = { executionId: 'exec-head', messageId: 'head', errorCode: 'FAILED' };
    ctx.state.current.failedReply = failed;
    assert.equal(settleMessageReceipt(ctx, pending, result, submission), 'reload');
    assert.equal(ctx.state.current.pending, null);
    assert.equal(ctx.state.current.wait, null);
    assert.equal(ctx.state.current.failedReply, failed);
    assert.equal(ctx.submissions.current.has(key), false);
    assert.equal(ctx.submissions.current.get(other), submission);
    const head = { ...result.message, messageId: 'head', submissionId: 'first', sequence: 9,
      channel: channel === 'scene' ? 'phone' as const : 'scene' as const };
    ctx.state.current = { ...createEmptyState(), windowId: 'win' };
    hydratePage(ctx, { ...page(), items: [head, result.message], activeReply: null, segments: [], failedReply: failed });
    assert.equal(snapshot().waitReason, null);
    assert.equal(snapshot().phoneFailed, head.channel === 'phone');
    assert.deepEqual(snapshot().failedReply, head.channel === 'phone' ? null : failed);
    assert.equal(snapshot().confirmedDraft, null);
  }
});

test('首次阻塞、缺模型或停止仍保留原提交，先到的执行事件不被重复回执覆盖', () => {
  for (const reason of ['WINDOW_BLOCKED', 'MODEL_MISSING', 'ROLE_STOPPED'] as const) {
    const { ctx, pending, submission, result, key } = blockedSubmission('scene');
    const receipt = { ...result, waitReason: reason, duplicate: reason !== 'WINDOW_BLOCKED' };
    assert.equal(settleMessageReceipt(ctx, pending, receipt, submission), 'wait');
    assert.equal(ctx.state.current.wait?.reason, reason);
    assert.equal(ctx.state.current.wait?.submission, submission);
    assert.equal(ctx.submissions.current.get(key), submission);
  }
  const { ctx, pending, submission, result } = blockedSubmission('phone');
  handleStreamEvent(ctx, { type: 'execution_started', messageIds: ['later'], executionId: 'live',
    triggerType: 'user_message', streamEventId: 1 });
  assert.equal(settleMessageReceipt(ctx, pending, result, submission), 'consume');
  for (const event of pending.bufferedEvents) handleStreamEvent(ctx, event);
  assert.equal(ctx.state.current.pending?.executionId, 'live');
  assert.equal(ctx.state.current.wait, null);
});

test('迟到的重复阻塞回执不释放新角色的在途消息，已调度的重复回执仍重放原游标', () => {
  const { ctx, pending, submission, result } = blockedSubmission('scene');
  ctx.roleRef.current = 'other-role';
  const active = pendingSubmission('send');
  ctx.state.current = { ...createEmptyState(), windowId: 'win', pending: active };
  assert.equal(settleMessageReceipt(ctx, pending, result, submission), 'ignore');
  assert.equal(ctx.state.current.pending, active);
  assert.equal(active.awaitingSubmission, true);
  assert.equal(settleMessageReceipt(ctx, active, { ...result, decisionScheduled: true, waitReason: null }, submission), 'replay');
  assert.equal(active.submittedMessageId, result.message.messageId);
  assert.equal(active.awaitingSubmission, false);
});

function fakeStreams(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const instances: Source[] = [];
  class Source extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    onerror?: () => void;
    onopen?: () => void;
    constructor(readonly url: string) { super(); instances.push(this); }
    close() { this.readyState = Source.CLOSED; }
    send(type: string, data: unknown) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })); }
    reset() { this.send('reset_required', { type: 'reset_required', reason: 'EPOCH_CHANGED', streamEpoch: 3 }); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { value: Source, configurable: true });
  invalidateBackendBaseUrl();
  t.after(() => {
    invalidateBackendBaseUrl();
    if (previous) Object.defineProperty(globalThis, 'EventSource', previous);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  });
  return instances;
}

test('V2 重置先关闭旧流，再依原子快照重建；新代可回到更小的位置，旧帧和重复控制帧无效', async t => {
  const streams = fakeStreams(t);
  const { ctx, emitted, snapshot } = session();
  const requests: string[] = [];
  const next = { ...page(), cursor: 3, streamCursor: { streamEpoch: 3, eventId: 3 } };
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api-config.json') return Response.json({});
    requests.push(path);
    assert.equal(streams[0]!.readyState, 2);
    assert.deepEqual(emitted, ['reset']);
    return Response.json(next);
  });
  hydratePage(ctx, { ...page(), presentationAck: null });
  const generation = snapshot().generation;
  subscribeEvents(ctx, 'role', 'win');
  t.after(() => ctx.source.current?.close());
  await tick();
  const old = streams[0]!;
  assert.equal(old.url, '/v1/roles/role/windows/win/events?protocol=2&streamEpoch=2&after=7&clientId=client');
  old.send('reset_required', { type: 'reset_required', reason: 'UNKNOWN', streamEpoch: 3 });
  assert.equal(old.readyState, 1);
  old.reset();
  old.reset();
  old.onerror?.();
  old.send('execution', { type: 'task_cancelled', streamEpoch: 2, streamEventId: 99 });
  await tick();
  assert.deepEqual(requests, ['/v1/roles/role/windows/win/messages?limit=40&channel=scene&includePhoneState=1&clientId=client']);
  assert.deepEqual(emitted, ['reset', 'load']);
  assert.equal(streams.length, 2);
  const latest = streams[1]!;
  assert.equal(latest.url, '/v1/roles/role/windows/win/events?protocol=2&streamEpoch=3&after=3&clientId=client');
  assert.equal(snapshot().generation, generation);
  assert.equal(ctx.state.current.pending?.shown, 2);
  assert.equal(snapshot().current?.text, '第二句。');
  latest.send('execution', { type: 'task_cancelled', streamEpoch: 2, streamEventId: 100 });
  assert.equal(ctx.state.current.cursor, 3);
  latest.send('execution', { type: 'task_cancelled', streamEpoch: 3, streamEventId: 4 });
  assert.equal(ctx.state.current.cursor, 4);
  latest.close();
  latest.onerror?.();
  t.mock.timers.tick(1000);
  await tick();
  assert.match(streams[2]!.url, /streamEpoch=3&after=4&clientId=client/);
});

test('快照失败按 1、2、4 秒递增到 30 秒，连续收到控制帧也不会热循环；关闭取消重试', async t => {
  const streams = fakeStreams(t);
  const { ctx } = session();
  hydratePage(ctx, page());
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api-config.json') return Response.json({});
    attempts++;
    if (attempts === 1) return Response.json({ ...page(), streamCursor: undefined });
    if (attempts < 8) return new Response('', { status: 503 });
    return Response.json({ ...page(), streamCursor: { streamEpoch: 3, eventId: 7 } });
  });
  subscribeEvents(ctx, 'role', 'win');
  await tick();
  streams[0]!.reset();
  await tick();
  assert.equal(attempts, 1);
  for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
    const before = attempts;
    t.mock.timers.tick(delay * 1000 - 1);
    await tick();
    assert.equal(attempts, before);
    assert.equal(streams.length, 1);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(attempts, before + 1);
  }
  assert.equal(streams.length, 2);
  streams[1]!.onopen?.();
  streams[1]!.reset();
  t.mock.timers.tick(29_999);
  await tick();
  assert.equal(attempts, 8);
  ctx.source.current?.close();
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(attempts, 8);
  assert.equal(streams.length, 2);
});

test('切换窗口中止重置请求，迟到的快照不能重新占有连接', async t => {
  const streams = fakeStreams(t);
  const { ctx, emitted } = session();
  hydratePage(ctx, page());
  const request = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (path: string, options: RequestInit) => {
    if (path === '/api-config.json') return Promise.resolve(Response.json({}));
    signal = options.signal!;
    return request.promise;
  });
  subscribeEvents(ctx, 'role', 'win');
  await tick();
  streams[0]!.reset();
  ctx.source.current?.close();
  assert.ok(signal?.aborted);
  ctx.state.current = { ...createEmptyState(), windowId: 'other', generation: ctx.nextGeneration() };
  request.resolve(Response.json(page()));
  await tick();
  assert.equal(streams.length, 1);
  assert.equal(ctx.state.current.windowId, 'other');
  assert.deepEqual(emitted, ['reset']);
});

test('按客户端、执行和输出代际恢复阅读与实播；无确认或不匹配仅展示首句，旧快照保留 V1', async t => {
  for (const [confirmation, shown] of [[ack, 2], [null, 1], [{ ...ack, clientId: 'other' }, 1],
    [{ ...ack, outputEpoch: 7 }, 1], [{ ...ack, throughOrdinal: 0, lastAudioOrdinal: 0 }, 0]] as const) {
    const { ctx, snapshot } = session();
    hydratePage(ctx, { ...page(), presentationAck: confirmation });
    const view = snapshot();
    assert.equal(view.messages.length, shown);
    assert.equal(view.upcoming?.length, 3 - shown);
    assert.equal(view.current?.text, page().segments[shown - 1]?.text);
    assert.equal(ctx.presentation!.canAutoPlay(view.messages[0] ?? view.upcoming![0]!), confirmation !== ack);
    if (shown === 2) assert.equal(ctx.presentation!.canAutoPlay(view.messages[1]!), true);
  }
  const streams = fakeStreams(t);
  const { ctx, snapshot } = session();
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  hydratePage(ctx, { ...page(), activeReply: { executionId: 'exec', messageId: 'reply', text: '' }, streamCursor: undefined });
  assert.equal(snapshot().messages.length, 1);
  subscribeEvents(ctx, 'role', 'win');
  await tick();
  assert.match(streams[0]!.url, /events\?after=7&clientId=client$/);
  ctx.source.current?.close();
});

test('实播、揭示与末句合并使用同一输出，去重后上报；失败静默且本地进度不因旧快照回退', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ctx, snapshot } = session();
  const bodies: object[] = [];
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    paths.push(path);
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length === 1) throw new TypeError('offline');
    return Response.json({});
  });
  const pending = ctx.state.current.pending = { ...pendingSubmission(), awaitingSubmission: false, executionId: 'exec' };
  handleStreamEvent(ctx, { type: 'message_segments', streamEventId: 1, ...output, replyMessageId: 'reply',
    partial: true, segments: page().segments });
  assert.equal(pending.shown, 1);
  const first = snapshot().current!;
  ctx.presentation!.audioStarted(first);
  ctx.presentation!.audioStarted(first);
  revealThrough(ctx, pending, 2);
  revealThrough(ctx, pending, 2);
  assert.equal(bodies.length, 0);
  t.mock.timers.tick(100);
  await tick();
  const key = { clientId: 'client', executionId: 'exec', outputEpoch: 6 };
  assert.deepEqual(bodies, [{ ...key, throughOrdinal: 2, lastAudioOrdinal: 1 }]);
  assert.equal(ctx.presentation!.restore(output, 3, { ...ack, throughOrdinal: 1 }), 2);
  revealThrough(ctx, pending, 3);
  mergeTerminalReply(ctx);
  const last = snapshot().current!;
  ctx.presentation!.audioStarted(last);
  ctx.presentation!.audioStarted(first);
  t.mock.timers.tick(100);
  await tick();
  assert.deepEqual(bodies[1], { ...key, throughOrdinal: 3, lastAudioOrdinal: 3 });
  ctx.presentation!.audioStarted(last);
  t.mock.timers.tick(1000);
  assert.deepEqual(paths, Array(2).fill('/v1/roles/role/windows/win/presentation-ack'));
});

test('重置介于提交与执行领取之间时，下一代仍能按原消息认领执行，旧缓冲不会跨代', () => {
  const { ctx, snapshot } = session();
  const previous = pendingSubmission('send');
  previous.awaitingSubmission = false;
  previous.submittedMessageId = 'question';
  previous.bufferedEvents.push({ type: 'task_cancelled', streamEpoch: 1, streamEventId: 80 });
  const question = { ...page().items[0]!, messageId: 'question', sender: 'user' as const, status: 'received', sequence: 9 };
  hydratePage(ctx, { ...page(), items: [question], segments: [], activeReply: null, presentationAck: null }, previous);
  assert.equal(snapshot().awaiting, true);
  assert.deepEqual(ctx.state.current.pending?.bufferedEvents, []);
  handleStreamEvent(ctx, { type: 'execution_started', streamEpoch: 2, streamEventId: 8, executionId: 'other',
    messageIds: ['other'], triggerType: 'user_message' });
  assert.equal(ctx.state.current.pending?.executionId, null);
  handleStreamEvent(ctx, { type: 'execution_started', streamEpoch: 2, streamEventId: 9, executionId: 'exec',
    messageIds: ['question'], triggerType: 'user_message' });
  assert.equal(ctx.state.current.pending?.executionId, 'exec');
  assert.equal(ctx.state.current.pending?.awaitingExecution, false);
  const ended = session();
  hydratePage(ended.ctx, { ...page(), items: [question, { ...page().items[0]!, status: 'completed' }],
    activeReply: null, presentationAck: null }, previous);
  assert.equal(ended.snapshot().awaiting, false);
});

test('重置期间回复结束仍保留余下两句，不在快照中直接读完', () => {
  const { ctx, snapshot } = session();
  const initial = page();
  hydratePage(ctx, { ...initial, presentationAck: null });
  const previous = ctx.state.current.pending;
  ctx.state.current = { ...createEmptyState(), windowId: 'win' };
  hydratePage(ctx, { ...initial, items: [{ ...initial.items[0]!, status: 'completed' }], activeReply: null, presentationAck: null }, previous);
  assert.equal(snapshot().messages.length, 1);
  assert.equal(snapshot().upcoming?.length, 2);
  assert.equal(ctx.state.current.pending?.terminal, 'completed');
});

test('流式引言后出现整份文档，终态和重连都恢复原文，不额外要求翻句', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lead = '值班表如下。';
  const rest = '\n\n---\n\n### 今晚\n\n- **甲**\n- 乙';
  const full = lead + rest;
  const [first, last] = page().segments;
  const segments = [{ ...first!, text: lead, endOffset: lead.length },
    { ...last!, text: rest.trimStart(), startOffset: lead.length + 2, endOffset: full.length }];
  for (const restore of ['live', 'during', 'finished']) {
    const { ctx, snapshot } = session();
    ctx.state.current.pending = { ...pendingSubmission(), awaitingSubmission: false, executionId: 'exec' };
    handleStreamEvent(ctx, { ...output, type: 'message_delta', streamEventId: 1, channel: 'scene', delta: lead });
    handleStreamEvent(ctx, { ...output, type: 'message_segments', streamEventId: 2, replyMessageId: 'reply',
      partial: true, segments: segments.slice(0, 1) });
    assert.equal(snapshot().current?.text, lead);
    if (restore !== 'live') {
      const previous = ctx.state.current.pending;
      ctx.state.current = { ...createEmptyState(), windowId: 'win' };
      const ended = restore === 'finished';
      hydratePage(ctx, { ...page(), items: [{ ...page().items[0]!, status: ended ? 'completed' : 'generating',
        content: ended ? full : lead }], activeReply: ended ? null : { ...output, text: lead },
        presentationAck: null, segments: ended ? segments : segments.slice(0, 1) }, previous);
    }
    if (restore !== 'finished') {
      const source = { ...output, streamEpoch: ctx.state.current.streamEpoch };
      handleStreamEvent(ctx, { ...source, type: 'message_delta', streamEventId: 8, channel: 'scene', delta: rest });
      handleStreamEvent(ctx, { ...source, type: 'message_segments', streamEventId: 9, replyMessageId: 'reply', segments });
      assert.equal(snapshot().current?.text, lead);
      handleStreamEvent(ctx, { ...source, type: 'message_completed', streamEventId: 10, replyMessageId: 'reply' });
    }
    assert.equal(snapshot().messages.length, 1);
    assert.equal(snapshot().current?.text, full, restore);
    assert.equal(snapshot().current?.format, 'markdown');
    assert.equal(snapshot().canAdvance, false);
    assert.equal(ctx.state.current.pending, null);
  }
});
