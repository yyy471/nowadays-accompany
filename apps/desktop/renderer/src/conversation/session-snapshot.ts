/**
 * 快照投影与消息合并：把 SessionState 映射成页面消费的快照，
 * 并处理分页/事件抵达后的消息与句段合并。保持纯逻辑，便于测试。
 */
import type { MessagePageView, MessageView, SegmentView } from './api-types';
import { replyFormat } from '../../../../backend/src/domain/reply-format';
import { isStreamCursor } from '../../../../backend/src/domain/conversation-stream';
import type { PerfRow } from './history';
import type { PerfScene } from './performance';
import {
  applySegmentAnnotations,
  groupSegments,
  isSubmissionConfirmed,
  lastRowOf,
  latestSceneTarget,
  messageStatusOf,
  nextMessageSequence,
  sceneView
} from './window-model';
import type {
  ConversationSnapshot,
  PendingReply,
  SegmentAnnotationItem,
  SessionContext,
  SessionState
} from './session-types';
import { parseDate, pendingSubmission, rememberScene, syntheticReplyRecord } from './session-types';
import { historicalEntry, revisionOf, SessionProjectionCache, type MessageEntry } from './session-projection-cache';
import { resolveLatestTurn } from './latest-turn';

/**
 * DL-203：用消息快照投影恢复仍可原位重试的失败故事续写。
 * 旧服务端不提供该字段时保留现有入口；返回本次是否改变了重试状态。
 */
export function applyStoryRetryProjection(
  current: SessionState,
  retry: MessagePageView['storyRetry']
): boolean {
  if (retry === undefined) return false;
  const next = retry === null ? null : { intentId: retry.intentId, errorCode: retry.errorCode };
  const previous = current.storyRetry;
  if (previous?.intentId === next?.intentId && previous?.errorCode === next?.errorCode) return false;
  current.storyRetry = next;
  return true;
}

export function projectionsFor(state: SessionState, idFor: (key: string) => number) {
  return state.projections ??= new SessionProjectionCache(idFor);
}

/** 揭示闸、当前行和后续预热共享同一条完整投影。阅读位置只在外层切片。 */
export function pendingRows(state: SessionState, pending: PendingReply, idFor: (key: string) => number) {
  if (!pending.replyMessageId) return [];
  const previous = pending.projectedEntry;
  if (!previous || previous.segments !== pending.segments || previous.revision !== pending.revision ||
      previous.record.messageId !== pending.replyMessageId ||
      previous.record.attachments !== (pending.attachments ?? pending.messageRecord?.attachments)) {
    const record = syntheticReplyRecord(pending, nextMessageSequence(state.messages.ordered));
    pending.projectedEntry = { record: { ...record, status: 'generating' }, segments: pending.segments, revision: pending.revision };
  }
  return projectionsFor(state, idFor).project(pending.projectedEntry!).rows;
}

/** 旧版整段可能展开为多行，附件按原约定跟随此时已揭示的末行。 */
export function shownRows(pending: PendingReply, rows: readonly PerfRow[], shown: number): PerfRow[] {
  if (!shown || !pending.segments.length) return [];
  const visible = shown >= pending.segments.length ? rows.slice() : rows.slice(0, shown);
  const last = visible.at(-1);
  const attachments = rows.at(-1)?.attachments;
  if (last && !last.attachments && attachments?.length) visible[visible.length - 1] = Object.freeze({ ...last, attachments });
  return visible;
}

/** 把接入层状态投影成页面快照；行标识由调用方提供以保持稳定。 */
export function buildSnapshot(
  current: SessionState,
  idFor: (anchor: string) => number,
  roleId: string
): ConversationSnapshot {
  const cache = projectionsFor(current, idFor);
  const deletedMessageIds = new Set(current.locallyDeletedMessageIds);
  for (const messageId of current.latestTurn?.deletedMessageIds ?? []) deletedMessageIds.add(messageId);
  const pending = current.pending;
  const views = current.rowViews.update(current.messages, current.historyEntries, deletedMessageIds,
    pending?.replyMessageId ?? null, cache);
  const all = pending ? pendingRows(current, pending, idFor) : [];
  const shown = pending ? shownRows(pending, all, pending.shown).filter(row => row.channel !== 'phone') : [];
  const detachedMessages = new Set<string>();
  if (current.nextBefore !== null) {
    for (const { record } of views.visible) {
      if (record.sequence >= current.nextBefore) break;
      if (record.channel !== 'phone') detachedMessages.add(record.messageId);
    }
  }
  const sceneRows = shown.length ? views.scene.concat(shown) : views.scene;
  const upcoming = all.slice(pending?.shown ?? 0);
  // 只有过场图任务需要原句段，避免每次为历史上每条消息复制一份索引。
  const segmentsByMessage = new Map<string, SegmentView[]>();
  for (const { messageId } of current.scenes.values()) {
    const live = current.messages.get(messageId);
    const saved = historicalEntry(live, current.historyEntries.get(messageId))
      ?? (live?.record.status === 'generating' ? live : undefined);
    const segments = pending?.replyMessageId === messageId ? pending.segments : saved?.segments;
    if (segments) segmentsByMessage.set(messageId, segments);
  }
  const pendingChannel = current.pending?.channel ?? current.pending?.messageRecord?.channel
    ?? current.messages.get(current.pending?.submittedMessageId ?? '')?.record.channel;
  const phoneFailed = current.failedReply !== null && current.messages.get(current.failedReply.messageId)?.record.channel === 'phone';
  // 阅读指针保存的是揭示当时的行。晚到情绪或终态修订应从本次投影取回同一行的新内容。
  const pointer = current.current;
  const currentRow = pointer && pointer.channel !== 'phone'
    ? sceneRows.find(row => row.id === pointer.id && row.segmentId === pointer.segmentId) ?? pointer
    : lastRowOf(sceneRows);
  // 历史分页可能在实时事件之后返回，按任务创建时间决定哪张属于最新版本。
  const scenes = [...current.scenes.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(task => sceneView(task, segmentsByMessage, roleId))
    .filter((scene): scene is PerfScene => scene !== null && !deletedMessageIds.has(scene.messageId));
  // 自动任务的排队／规划阶段尚无可展示的图，但该轮已不能再发起生成。
  const excluded = new Set([...current.sceneRequests, ...current.sceneRequestErrors.keys()]);
  for (const task of current.scenes.values()) {
    if (task.status !== 'skipped') excluded.add(task.messageId);
  }
  if (current.pending?.replyMessageId) excluded.add(current.pending.replyMessageId);
  const currentWindow = current.windows.find(item => item.windowId === current.windowId);
  const openingLocked = current.openingLocked || views.openingLocked;
  return {
    latestSceneTarget: current.sceneImagesAvailable ? latestSceneTarget(views.visible, excluded) : null,
    messages: sceneRows,
    phoneMessages: views.phone,
    phonePending: pendingChannel === "phone",
    phoneHasOlder: current.phoneBefore !== null,
    phoneBefore: current.phoneBefore,
    historyBefore: current.nextBefore,
    phoneLoadingOlder: current.phoneLoading,
    phoneError: current.phoneError,
    phoneHistoryError: current.phoneHistoryError,
    phoneLiveText: pendingChannel === "phone" ? current.pending?.phoneText : undefined,
    phoneFailed,
    activeId: current.pending === null || pendingChannel === "phone" ? null : (current.pending.replyMessageId ?? '__reply__'),
    canAdvance: current.pending !== null && current.pending.shown < current.pending.segments.length,
    current: currentRow,
    generation: current.rowGeneration ?? current.generation,
    error: current.pending?.error || current.error,
    scenes,
    sceneImagesAvailable: current.sceneImagesAvailable,
    sceneRequests: new Set(current.sceneRequests),
    sceneRequestErrors: new Map(current.sceneRequestErrors),
    availableRounds: views.availableRounds,
    upcoming,
    awaiting: pendingChannel !== "phone" && current.pending !== null && current.pending.segments.length === 0,
    roleId,
    connection: current.connection,
    loading: current.loading,
    loadError: current.loadError,
    windowId: current.windowId,
    windows: current.windows,
    hasOlder: current.nextBefore !== null,
    ...(detachedMessages.size ? { detachedMessages } : {}),
    loadingOlder: current.loadingOlder,
    historyMessages: views.history,
    historyLoading: current.historyLoading || current.loadingOlder,
    historyComplete: current.nextBefore === null,
    historyError: current.historyError,
    waitReason: current.wait?.reason ?? null,
    waitKind: current.wait?.kind ?? null,
    waitChannel: current.wait?.submission?.channel,
    phoneRejected: current.phoneRejected,
    dialogueMode: currentWindow?.dialogueMode ?? 'chat',
    storyAutoContinue: currentWindow?.storyAutoContinue ?? false,
    submission: current.pending?.submissionKind && pendingChannel !== "phone" ? {
      kind: current.pending.submissionKind,
      awaitingReceipt: current.pending.awaitingSubmission,
    } : null,
    failedReply: phoneFailed ? null : current.failedReply,
    storyRetry: current.storyRetry,
    pendingReceipt: current.pending?.receiptSummary,
    pendingStage: current.pending?.stage,
    roleRejected: current.roleRejected,
    confirmedDraft: current.confirmedDraft,
    // DL-204：服务端能力优先；发送新消息后尚未刷新时按本地消息保守推导。
    latestTurn: resolveLatestTurn(
      current.latestTurn,
      detachedMessages.size ? views.round.filter(record => !detachedMessages.has(record.messageId)) : views.round,
      current.pending !== null || views.regenerating
    ),
    sceneStateRevision: current.sceneStateRevision,
    openingLocked,
    canSwitchOpening:
      current.pending === null &&
      current.wait === null &&
      current.storyRetry === null &&
      !openingLocked && current.nextBefore === null,
    activeOpeningContent: views.opening,
  };
}

/** 初次加载窗口快照：合并历史消息、活动回复与过场图任务。 */
export function hydratePage(ctx: SessionContext, page: MessagePageView, previous?: PendingReply | null): void {
  const current = ctx.state.current;
  if (page.streamCursor !== undefined && !isStreamCursor(page.streamCursor)) throw new Error('INVALID_STREAM_CURSOR');
  current.streamEpoch = page.streamCursor?.streamEpoch;
  current.cursor = current.lastEventId = page.streamCursor?.eventId ?? page.cursor;
  current.nextBefore = page.nextBefore;
  current.failedReply = page.failedReply ?? null;
  // DL-203：整页重载后从消息快照恢复同一失败续写意图；不可重试时投影为 null。
  applyStoryRetryProjection(current, page.storyRetry);
  // 读取快照时对照原提交：同一提交标识的消息已入库就结束重试记录，
  // 并通知页面收敛失败后恢复的草稿（283 §7 R02、§8 R02）。
  const submissionKey = JSON.stringify([ctx.roleRef.current, current.windowId]);
  const submissionRecord = ctx.submissions.current.get(submissionKey);
  if (submissionRecord !== undefined && isSubmissionConfirmed(submissionRecord, page.items)) {
    ctx.submissions.current.delete(submissionKey);
    if (submissionRecord.channel !== "phone") current.confirmedDraft = {
      content: submissionRecord.content,
      sequence: ++ctx.draftConfirmationSequence.current
    };
  }
  const grouped = groupSegments(page.segments);
  const activeReply = page.activeReply;
  for (const message of page.items) {
    const active = activeReply?.messageId === message.messageId ? activeReply : null;
    const segments = active?.segments ?? grouped.get(message.messageId) ?? [];
    // 重置期间生成可能已结束。若仍在读同一条回复，保留未揭示的末段，继续按句推进。
    const finishing = !activeReply && !page.awaitingReply && previous?.replyMessageId === message.messageId &&
      previous.shown < segments.length && (message.status === 'completed' || message.status === 'interrupted') &&
      !(message.status === 'completed' && replyFormat(message.content));
    if (active || finishing) {
      const executionId = active?.executionId ?? previous!.executionId;
      const outputEpoch = active ? active.outputEpoch : previous?.outputEpoch;
      const shown = executionId && outputEpoch && ctx.presentation
        ? ctx.presentation.restore({ messageId: message.messageId, executionId, outputEpoch }, segments.length, page.presentationAck)
        : Math.min(segments.length, previous?.replyMessageId === message.messageId ? previous.shown : 1);
      current.pending = {
        submissionKind: null,
        storyIntentId: null,
        executionId,
        outputEpoch,
        replyMessageId: message.messageId,
        replySequence: message.sequence,
        replyCreatedAt: message.createdAt,
        submittedMessageId: page.awaitingReply?.messageId ?? null,
        messageRecord: message,
        ...(message.channel === "phone" ? { channel: "phone" as const, phoneText: active?.text } : {}),
        segments,
        shown,
        terminal: finishing ? message.status : null,
        error: '',
        awaitingExecution: false,
        startedAt: parseDate(message.createdAt),
        awaitingSubmission: false,
        bufferedEvents: []
      };
      if (shown) {
        const rows = pendingRows(current, current.pending, ctx.rowIds.current!.id);
        current.current = lastRowOf(shownRows(current.pending, rows, shown)) ?? current.current;
      }
      continue;
    }
    current.messages.set(message.messageId, { record: message, segments });
  }
  if (!current.pending && page.awaitingReply) {
    current.pending = { ...pendingSubmission(), executionId: page.awaitingReply.executionId,
      submittedMessageId: page.awaitingReply.messageId, awaitingSubmission: false, awaitingExecution: false };
  }
  // 消息落库到执行领取之间还没有 awaitingReply。只保留本窗已确认、仍在队尾等待的那次提交。
  if (!current.pending && !page.failedReply && previous?.awaitingExecution && !previous.awaitingSubmission &&
      previous.submittedMessageId && previous.executionId === null) {
    const submitted = current.messages.get(previous.submittedMessageId)?.record;
    if (submitted?.sender === 'user' && submitted.status === 'received' &&
        page.items.every(item => item.sequence <= submitted.sequence)) {
      current.pending = { ...previous, bufferedEvents: [] };
    }
  }
  current.sceneImagesAvailable = Array.isArray(page.sceneImages);
  current.openingLocked = Boolean(page.openingLocked);
  // DL-204：最新轮能力随页面快照更新；旧服务端缺省时保留 null 并走本地推导。
  current.latestTurn = page.latestTurn ?? null;
  if (current.pending && page.awaitingReply?.receiptSummary) current.pending.receiptSummary = page.awaitingReply.receiptSummary;
  if (current.pending && page.awaitingReply?.stage) current.pending.stage = page.awaitingReply.stage;
  for (const task of page.sceneImages ?? []) rememberScene(current, task);
  if (current.pending === null) {
    const last = current.messages.ordered.at(-1);
    if (last !== undefined) {
      const rows = projectionsFor(current, ctx.rowIds.current!.id).project(current.messages.get(last.messageId)!).rows;
      current.current = lastRowOf(rows) ?? current.current;
    }
  }
}

/** 向前补页时只新增本地没有的消息，已有记录由实时事件维护。 */
export function mergeMessageIntoState(current: SessionState, message: MessageView, segments: SegmentView[]): void {
  if (current.locallyDeletedMessageIds.has(message.messageId)) return;
  if (current.latestTurn?.deletedMessageIds.includes(message.messageId)) return;
  if (!current.messages.has(message.messageId)) {
    current.messages.set(message.messageId, { record: message, segments });
  }
}

/** 流式首句可早于标题或列表发布。等全文确认是文档，才恢复句段之间的原始标点和空行。 */
export function restoreDocument(state: SessionState, pending: PendingReply) {
  const content = pending.sceneText ?? pending.messageRecord?.content;
  if (!content || pending.segments.length < 2 || !replyFormat(content)) return false;
  pending.messageRecord = { ...syntheticReplyRecord(pending, nextMessageSequence(state.messages.ordered)), content };
  const revision = revisionOf(pending);
  pending.revision = { ...revision, messageRevision: revision.messageRevision + 1 };
  return true;
}

/** 把终态回复从 pending 并入已保存消息，并推进当前行。 */
export function mergeTerminalReply(ctx: SessionContext): void {
  const current = ctx.state.current;
  const pending = current.pending;
  if (pending === null) return;
  current.pending = null;
  if (pending.error) {
    if (pending.channel === "phone") current.phoneError = pending.error;
    else current.error = pending.error;
  }
  if (pending.replyMessageId === null) return;
  const record = syntheticReplyRecord(pending, nextMessageSequence(current.messages.ordered));
  current.messages.set(pending.replyMessageId, {
    record: {
      ...record,
      status: pending.terminal === null ? 'completed' : messageStatusOf(pending.terminal)
    },
    segments: pending.segments
  });
  if (pending.segments.length > 0) {
    const rows = projectionsFor(current, ctx.rowIds.current!.id).project(current.messages.get(pending.replyMessageId)!).rows;
    current.current = lastRowOf(rows) ?? current.current;
  }
}

/** 晚到标注同时作用于生成中回复、当前消息与历史副本。 */
export function applyAnnotationUpdate(current: SessionState, messageId: string, items: SegmentAnnotationItem[]): void {
  if (!items.length) return;
  const matches = new Set(items.map(item => item.segmentId));
  const updated = (entry: Pick<MessageEntry, 'segments' | 'revision'>) => {
    if (!entry.segments.some(segment => !segment.performancePublished && matches.has(segment.segmentId))) return;
    const revision = revisionOf(entry);
    return { segments: applySegmentAnnotations(entry.segments, items),
      revision: { ...revision, annotationRevision: revision.annotationRevision + 1 } };
  };
  if (current.pending?.replyMessageId === messageId) {
    const patch = updated(current.pending);
    if (patch) Object.assign(current.pending, patch);
  }
  const live = current.messages.get(messageId);
  for (const map of [current.messages, current.historyEntries]) {
    const entry = map.get(messageId);
    if (map === current.historyEntries && entry === live) continue;
    const patch = entry && updated(entry);
    if (entry && patch) {
      // 标注不改变顺序，沿用源记录并显式换修订；旧快照仍持有冻结的行。
      Object.assign(entry, patch);
      map.set(messageId, entry);
    }
  }
}
