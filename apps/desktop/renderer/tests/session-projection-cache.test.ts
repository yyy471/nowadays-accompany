import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { createEmptyState, pendingSubmission, syntheticReplyRecord, type SessionContext, type SessionState } from '../src/conversation/session-types.ts';
import { applyAnnotationUpdate, buildSnapshot, mergeMessageIntoState } from '../src/conversation/session-snapshot.ts';
import { createRowIdRegistry, latestSceneTarget, nextMessageSequence, rowsForMessage, sceneView } from '../src/conversation/window-model.ts';
import type { PerfRow } from '../src/conversation/history.ts';
import type { StreamEventView } from '../src/conversation/api-types.ts';
import { resolveLatestTurn } from '../src/conversation/latest-turn.ts';
import { handleStreamEvent, markRegenerating } from '../src/conversation/session-events.ts';
import { SessionProjectionCache, type MessageEntry } from '../src/conversation/session-projection-cache.ts';

const time = '2026-12-17T00:00:00Z';
function entry(sequence: number, sender: 'assistant' | 'user' = 'assistant'): MessageEntry {
  const messageId = 'm' + sequence, content = '车到了。';
  const record = { messageId, windowId: 'w', sequence, content, sender, status: 'completed',
    sourcePlatform: 'nowadays', submissionId: null, createdAt: time, updatedAt: time };
  return { record, segments: sender === 'user' ? [] : [{ messageId, windowId: 'w', segmentId: 's' + sequence,
    ordinal: 0, text: content, kind: 'speech', startOffset: 0, endOffset: content.length,
    homeAssetId: null, outfitId: null, spriteAssetId: null, annotatedAt: null, createdAt: time }] };
}

test('跨页定位保留回看游标，补齐后去重且不会越过空缺推导末轮操作', () => {
  const state = createEmptyState(), id = createRowIdRegistry().id;
  state.windowId = 'w';
  state.nextBefore = 90;
  state.messages.set('m90', entry(90, 'user'));
  state.messages.set('m3', entry(3, 'user'));
  const snapshot = () => buildSnapshot(state, id, 'role');
  const partial = snapshot();
  assert.deepEqual(partial.detachedMessages, new Set(['m3']));
  assert.equal(partial.historyComplete, false);
  assert.equal(partial.latestTurn?.operations.has('m3'), false);
  assert.equal(partial.latestTurn?.operations.has('m90'), true);
  const same = entry(3, 'user');
  mergeMessageIntoState(state, same.record, same.segments);
  state.messages.set('m4', entry(4));
  state.nextBefore = null;
  const complete = snapshot();
  assert.equal(complete.detachedMessages, undefined);
  assert.equal(complete.historyComplete, true);
  assert.deepEqual(complete.historyMessages.map(row => row.messageId), ['m3', 'm4', 'm90']);
});

// 独立保留原有全量排序、覆盖、分渠道与前缀投影算法，避免将两次缓存命中互相比对。
function reference(state: SessionState, id: (key: string) => number) {
  const deleted = new Set([...state.locallyDeletedMessageIds, ...state.latestTurn?.deletedMessageIds ?? []]);
  const hidden = (e: MessageEntry) => ['regenerating', 'regenerating_deleted'].includes(e.record.status);
  const visible = (e: MessageEntry) => !deleted.has(e.record.messageId) && !hidden(e);
  const order = (a: MessageEntry, b: MessageEntry) => a.record.sequence - b.record.sequence;
  const project = (e: MessageEntry) => rowsForMessage(e.record, e.segments, id);
  const all = [...state.messages.values()].sort(order), entries = all.filter(visible);
  const pending = state.pending;
  const rows = entries.filter(e => e.record.messageId !== pending?.replyMessageId).flatMap(project);
  const history = new Map(state.historyEntries);
  for (const e of entries) if (e.record.status !== 'generating') history.set(e.record.messageId, e);
  const historical = [...history.values()].filter(visible).sort(order).flatMap(project);
  let upcoming: PerfRow[] = [];
  if (pending?.replyMessageId) {
    const record = { ...syntheticReplyRecord(pending, nextMessageSequence(all.map(e => e.record))), status: 'generating' };
    if (pending.shown) rows.push(...rowsForMessage(record, pending.segments.slice(0, pending.shown), id));
    upcoming = rowsForMessage(record, pending.segments, id).slice(pending.shown);
  }
  const messages = rows.filter(row => row.channel !== 'phone');
  const pointer = state.current;
  const current = pointer && pointer.channel !== 'phone'
    ? messages.find(row => row.id === pointer.id && row.segmentId === pointer.segmentId) ?? pointer
    : messages.at(-1) ?? null;
  const latest = entries.filter(e => e.record.sender === 'assistant').at(-1)?.record.sequence ?? -1;
  const phone = (pending?.channel ?? pending?.messageRecord?.channel ??
    state.messages.get(pending?.submittedMessageId ?? '')?.record.channel) === 'phone';
  const phoneFailed = !!state.failedReply && state.messages.get(state.failedReply.messageId)?.record.channel === 'phone';
  const segments = new Map(entries.map(e => [e.record.messageId, e.segments]));
  for (const e of history.values()) if (visible(e)) segments.set(e.record.messageId, e.segments);
  if (pending?.replyMessageId) segments.set(pending.replyMessageId, pending.segments);
  const tasks = [...state.scenes.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const excluded = new Set([...state.sceneRequests, ...state.sceneRequestErrors.keys(),
    ...tasks.filter(t => t.status !== 'skipped').map(t => t.messageId)]);
  if (pending?.replyMessageId) excluded.add(pending.replyMessageId);
  const openingLocked = state.openingLocked || entries.some(e => e.record.sender === 'user' || !e.record.isOpening);
  return { messages, historyMessages: historical.filter(row => row.channel !== 'phone'),
    scenes: tasks.map(task => sceneView(task, segments, 'role')).filter(scene => scene && !deleted.has(scene.messageId)),
    latestSceneTarget: state.sceneImagesAvailable ? latestSceneTarget(entries, excluded) : null,
    sceneImagesAvailable: state.sceneImagesAvailable, sceneRequests: new Set(state.sceneRequests),
    sceneRequestErrors: new Map(state.sceneRequestErrors), sceneStateRevision: state.sceneStateRevision,
    generation: state.rowGeneration ?? state.generation, error: pending?.error || state.error,
    roleId: 'role', connection: state.connection, loading: state.loading, loadError: state.loadError,
    windowId: state.windowId, windows: state.windows, hasOlder: state.nextBefore !== null,
    historyBefore: state.nextBefore, phoneBefore: state.phoneBefore,
    loadingOlder: state.loadingOlder, historyLoading: state.historyLoading || state.loadingOlder, historyComplete: state.nextBefore === null,
    historyError: state.historyError, roleRejected: state.roleRejected, confirmedDraft: state.confirmedDraft,
    openingLocked, canSwitchOpening: !pending && !state.wait && !state.storyRetry && !openingLocked && state.nextBefore === null,
    activeOpeningContent: entries.find(e => e.record.sender === 'assistant' && e.record.isOpening)?.record.content ?? null,
    submission: pending?.submissionKind && !phone ? { kind: pending.submissionKind, awaitingReceipt: pending.awaitingSubmission } : null,
    pendingReceipt: pending?.receiptSummary, pendingStage: pending?.stage, phoneHasOlder: state.phoneBefore !== null,
    phoneLoadingOlder: state.phoneLoading, phoneError: state.phoneError, phoneHistoryError: state.phoneHistoryError,
    phoneMessages: historical.filter(row => row.channel === 'phone'), current, upcoming,
    activeId: pending && !phone ? pending.replyMessageId ?? '__reply__' : null,
    canAdvance: !!pending && pending.shown < pending.segments.length,
    awaiting: !!pending && !phone && !pending.segments.length,
    phonePending: phone, phoneLiveText: phone ? pending?.phoneText : undefined,
    phoneFailed, failedReply: phoneFailed ? null : state.failedReply, storyRetry: state.storyRetry,
    waitKind: state.wait?.kind ?? null, waitReason: state.wait?.reason ?? null,
    waitChannel: state.wait?.submission?.channel, phoneRejected: state.phoneRejected,
    dialogueMode: state.windows[0]?.dialogueMode ?? 'chat', storyAutoContinue: state.windows[0]?.storyAutoContinue ?? false,
    availableRounds: new Set(entries.filter(e => e.record.sender === 'assistant' && e.record.status !== 'generating').map(e => e.record.messageId)),
    latestTurn: resolveLatestTurn(state.latestTurn, entries.map(e => e.record), !!pending ||
      all.some(e => hidden(e) && e.record.sequence > latest)) };
}

test('缓存与全量参考逐字段一致，分页、编辑、换装、重生成与恢复、撤回、手机和故事续写', () => {
  const state = createEmptyState(), id = createRowIdRegistry().id;
  state.windowId = 'w';
  state.windows = [{ windowId: 'w', dialogueMode: 'story', storyAutoContinue: true } as typeof state.windows[number]];
  const compare = () => {
    const expected = reference(state, id);
    const snapshot = buildSnapshot(state, id, 'role');
    assert.deepStrictEqual(snapshot, expected);
    return snapshot;
  };
  const reply = entry(4);
  state.sceneImagesAvailable = true;
  compare();
  const phone = entry(2);
  phone.record.channel = 'phone';
  state.messages.set('m4', reply);
  state.messages.set('m3', entry(3, 'user'));
  state.messages.set('m2', phone);
  const before = compare();
  state.current = before.current;
  state.historyEntries.set('m1', entry(1));
  state.historyEntries.set('m4', entry(4));
  state.scenes.set('task', { taskId: 'task', roleId: 'role', windowId: 'w', messageId: 'm4', executionId: 'e',
    trigger: 'auto', layerMode: 'background', startSegmentId: 's4', endSegmentId: 's4', status: 'planning',
    attempt: 1, plan: null, errorCode: null, errorSummary: null, result: null, createdAt: time, updatedAt: time });
  assert.equal(compare().current, before.current);
  applyAnnotationUpdate(state, 'm4', [{ segmentId: 's4', voiceEmotion: '愉快', outfitId: 'new', spriteAssetId: 'smile' }]);
  const changed = compare();
  assert.equal(changed.current?.id, before.current?.id);
  assert.equal(changed.current?.voiceEmotion, '愉快');
  assert.equal(before.current?.voiceEmotion, undefined);
  assert.equal(changed.current, changed.historyMessages.at(-1));
  const user = state.messages.get('m3')!;
  state.messages.set('m3', { ...user, record: { ...user.record, content: '换一句' } });
  compare();
  state.current = null;
  state.historyEntries.delete('m4');
  for (const status of ['regenerating', 'completed', 'regenerating_deleted']) {
    state.messages.set('m4', { ...reply, record: { ...reply.record, status } });
    compare();
  }
  state.locallyDeletedMessageIds.add('m4');
  state.messages.delete('m4');
  mergeMessageIntoState(state, reply.record, reply.segments);
  assert.ok(!compare().historyMessages.some(r => r.messageId === 'm4'));
  state.pending = { ...pendingSubmission(), channel: 'phone', phoneText: '半句话' };
  state.failedReply = { messageId: 'm2', executionId: 'e', errorCode: 'FAILED' };
  compare();
  state.storyRetry = { intentId: 'intent', errorCode: 'FAILED' };
  state.wait = { kind: 'story', submissionId: 'i', reason: 'BUSY', content: '' };
  state.pending = { ...pendingSubmission('story'), replyMessageId: 'm5', segments: [entry(5).segments[0],
    { ...entry(5).segments[0], segmentId: 'next', ordinal: 1, kind: 'narration' }] };
  const first = compare().upcoming![0];
  state.pending.shown = 1;
  assert.equal(compare().current, first);
  applyAnnotationUpdate(state, 'm5', [{ segmentId: 's5', voiceEmotion: '轻声' }]);
  compare();
  state.pending.shown = 2;
  compare();
});

test('投影按修订失效，LRU 有界且清空后不串窗口', () => {
  const cache = new SessionProjectionCache(createRowIdRegistry().id, 2);
  const a = entry(1), b = entry(2);
  const original = cache.project(a);
  assert.ok(Object.isFrozen(original.rows) && Object.isFrozen(original.rows[0]));
  const second = cache.project(b);
  assert.equal(cache.project(a), original);
  cache.project(entry(3));
  assert.equal(cache.size, 2);
  assert.notEqual(cache.project(b), second);
  for (const field of ['messageRevision', 'segmentRevision', 'annotationRevision', 'visibilityRevision'] as const) {
    const old = cache.project(a);
    a.revision = { ...old.revision, [field]: old.revision[field] + 1 };
    assert.notEqual(cache.project(a), old);
  }
  const last = cache.project(a);
  cache.invalidate('m1');
  assert.notEqual(cache.project(a), last);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('同窗重生成只收起目标行，失败恢复原锚点，成功后旧回复不再被分页或后续失败复活', () => {
  const state = createEmptyState(), rowIds = createRowIdRegistry();
  state.windowId = 'w';
  state.historyEntries.set('m1', entry(1));
  state.messages.set('m2', entry(2, 'user'));
  state.messages.set('m3', entry(3));
  state.historyEntries.set('m3', entry(3));
  const ctx: SessionContext = { state: { current: state }, roleRef: { current: 'r' }, rowIds: { current: rowIds },
    clientId: 'client', presentation: null, nextGeneration: () => 1, source: { current: null },
    submissions: { current: new Map() }, draftConfirmationSequence: { current: 0 },
    storySubmissions: { current: new Map() }, emit: () => {}, refresh: () => {} };
  const snapshot = () => buildSnapshot(state, rowIds.id, 'r');
  const before = snapshot();
  const send = (type: StreamEventView['type'], fields = {}) => handleStreamEvent(ctx,
    { type, executionId: 'retry', streamEventId: state.cursor + 1, ...fields } as StreamEventView);
  const start = () => {
    markRegenerating(state, 'm3');
    send('turn_mutated', { messageId: 'm3', operation: 'regenerate' });
    assert.deepEqual(snapshot().historyMessages.map(r => r.messageId), ['m1', 'm2']);
    send('execution_started', { triggerType: 'user_message', messageIds: ['m2'] });
    assert.equal(snapshot().awaiting, true);
  };
  start();
  send('execution_failed');
  assert.equal(snapshot().current?.id, before.current?.id);
  start();
  send('message_segments', { replyMessageId: 'm4', segments: entry(4).segments });
  send('message_completed', { replyMessageId: 'm4' });
  send('turn_mutated', { messageId: 'm3', operation: 'regenerate' });
  send('execution_failed', { executionId: 'later' });
  mergeMessageIntoState(state, entry(3).record, entry(3).segments);
  const after = snapshot();
  assert.deepEqual(after.historyMessages.map(row => row.messageId), ['m1', 'm2', 'm4']);
  assert.equal(after.historyMessages[0], before.historyMessages[0]);
  assert.equal(after.messages[0], before.messages[0]);
});

for (const count of [100, 1000, 5000]) test('离线投影基准 ' + count, t => {
  const state = createEmptyState(), id = createRowIdRegistry().id;
  const cache = state.projections = new SessionProjectionCache(id, 64);
  for (let i = 1; i <= count; i++) state.messages.set('m' + i, entry(i));
  const snapshot = () => buildSnapshot(state, id, 'role');
  const start = performance.now(), initial = snapshot(), cold = performance.now() - start;
  assert.equal(cache.computed, count);
  assert.equal(initial.messages.length, count);
  assert.equal(initial.historyMessages.length, count);
  assert.equal(snapshot().historyMessages, initial.historyMessages);
  const index = Math.floor(count / 2);
  const sorts: number[] = [];
  const sort = Array.prototype.sort;
  t.after(() => { Array.prototype.sort = sort; });
  Array.prototype.sort = function (compare) {
    if (this.length >= count) sorts.push(this.length);
    return sort.call(this, compare);
  };
  const began = performance.now();
  applyAnnotationUpdate(state, 'm' + index, [{ segmentId: 's' + index, voiceEmotion: '低声' }]);
  const updated = snapshot(), annotated = performance.now() - began;
  assert.equal(state.messages.get('m' + index)?.revision?.annotationRevision, 1);
  assert.equal(cache.computed, count + 1);
  assert.equal(updated.historyMessages[index - 1].voiceEmotion, '低声');
  assert.equal(initial.historyMessages[index - 1].voiceEmotion, undefined);
  assert.equal(updated.messages[index - 1], updated.historyMessages[index - 1]);
  assert.equal(updated.historyMessages.filter((row, i) => row !== initial.historyMessages[i]).length, 1);
  const append = performance.now();
  state.messages.set('m' + (count + 1), entry(count + 1));
  const next = snapshot(), appended = performance.now() - append;
  assert.equal(next.historyMessages.at(-1)?.messageId, 'm' + (count + 1));
  assert.equal(cache.computed, count + 2);
  assert.equal(cache.size, 64);
  assert.deepEqual(sorts, []);
  t.diagnostic('消息 ' + count + '，冷投影 / 单条补标 / 追加 (ms) ' +
    [cold, annotated, appended].map(n => n.toFixed(3)).join(' / ') + '，重算 1 / 1，全量排序 0');
});
