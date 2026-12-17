/**
 * 快照投影与消息合并：把 SessionState 映射成页面消费的快照，
 * 并处理分页/事件抵达后的消息与句段合并。保持纯逻辑，便于测试。
 */
import type { MessagePageView, MessageView, SegmentView } from './api-types';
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
  rowsForMessage,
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

/** 把接入层状态投影成页面快照；行标识由调用方提供以保持稳定。 */
export function buildSnapshot(
  current: SessionState,
  idFor: (anchor: string) => number,
  roleId: string
): ConversationSnapshot {
  const rows: PerfRow[] = [];
  const segmentsByMessage = new Map<string, SegmentView[]>();
  const entries = [...current.messages.values()].sort((left, right) => left.record.sequence - right.record.sequence);
  // 软删除消息不应因分页补读或旧服务端未过滤 deleted_at 而重新出现。
  const deletedMessageIds = new Set(current.locallyDeletedMessageIds);
  for (const messageId of current.latestTurn?.deletedMessageIds ?? []) deletedMessageIds.add(messageId);
  // 后端重新生成期间把原回复标记为这两个临时状态，成功后软删除、失败恢复。
  const hiddenStatus = (status: string) => status === 'regenerating' || status === 'regenerating_deleted';
  let latestVisibleAssistantSequence = -1;
  for (const entry of entries) {
    if (deletedMessageIds.has(entry.record.messageId) || hiddenStatus(entry.record.status)) continue;
    if (entry.record.sender === 'assistant') latestVisibleAssistantSequence = Math.max(latestVisibleAssistantSequence, entry.record.sequence);
  }
  const visibleEntries = entries.filter(entry => !deletedMessageIds.has(entry.record.messageId)
    && !hiddenStatus(entry.record.status));
  // 旧回复仍标记为重新生成且尚无更晚的新回复时，本轮视为在途；新回复出现后自行解除。
  const regenerating = entries.some(entry => hiddenStatus(entry.record.status)
    && entry.record.sequence > latestVisibleAssistantSequence);
  for (const entry of visibleEntries) {
    segmentsByMessage.set(entry.record.messageId, entry.segments);
    if (current.pending?.replyMessageId === entry.record.messageId) continue;
    rows.push(...rowsForMessage(entry.record, entry.segments, idFor));
  }
  const historyEntries = new Map(current.historyEntries);
  for (const entry of visibleEntries) {
    if (entry.record.status !== 'generating') historyEntries.set(entry.record.messageId, entry);
  }
  const historyMessages = [...historyEntries.values()]
    .filter(entry => !deletedMessageIds.has(entry.record.messageId) && !hiddenStatus(entry.record.status))
    .sort((left, right) => left.record.sequence - right.record.sequence)
    .flatMap(entry => {
      segmentsByMessage.set(entry.record.messageId, entry.segments);
      return rowsForMessage(entry.record, entry.segments, idFor);
    });
  let upcoming: PerfRow[] = [];
  if (current.pending !== null) {
    const pending = current.pending;
    if (pending.replyMessageId !== null) {
      segmentsByMessage.set(pending.replyMessageId, pending.segments);
      const record = syntheticReplyRecord(pending, nextMessageSequence(entries.map(item => item.record)));
      const effective: MessageView = {
        ...record,
        // 生成中的末段不提前显示「未说完」；终态在收尾写入保存消息时生效。
        status: 'generating'
      };
      const shownSegments = pending.segments.slice(0, pending.shown);
      if (shownSegments.length > 0) {
        rows.push(...rowsForMessage(effective, shownSegments, idFor));
      }
      const all = rowsForMessage(effective, pending.segments, idFor);
      upcoming = all.slice(pending.shown);
    }
  }
  const sceneRows = rows.filter(row => row.channel !== 'phone');
  const phoneMessages = historyMessages.filter(row => row.channel === 'phone');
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
  const availableRounds = new Set(
    visibleEntries
      .filter(entry => entry.record.sender === 'assistant' && entry.record.status !== 'generating')
      .map(entry => entry.record.messageId)
  );
  // 自动任务的排队／规划阶段尚无可展示的图，但该轮已不能再发起生成。
  const excluded = new Set([...current.sceneRequests, ...current.sceneRequestErrors.keys()]);
  for (const task of current.scenes.values()) {
    if (task.status !== 'skipped') excluded.add(task.messageId);
  }
  if (current.pending?.replyMessageId) excluded.add(current.pending.replyMessageId);
  const currentWindow = current.windows.find(item => item.windowId === current.windowId);
  const openingLocked = current.openingLocked || visibleEntries.some(({ record }) =>
    record.sender === 'user' || (record.sender === 'assistant' && record.isOpening !== true),
  );
  return {
    latestSceneTarget: current.sceneImagesAvailable ? latestSceneTarget(visibleEntries, excluded) : null,
    messages: sceneRows,
    phoneMessages,
    phonePending: pendingChannel === "phone",
    phoneHasOlder: current.phoneBefore !== null,
    phoneLoadingOlder: current.phoneLoading,
    phoneError: current.phoneError,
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
    availableRounds,
    upcoming,
    awaiting: pendingChannel !== "phone" && current.pending !== null && current.pending.segments.length === 0,
    roleId,
    connection: current.connection,
    loading: current.loading,
    loadError: current.loadError,
    windowId: current.windowId,
    windows: current.windows,
    hasOlder: current.nextBefore !== null,
    loadingOlder: current.loadingOlder,
    historyMessages: historyMessages.filter(row => row.channel !== "phone"),
    historyLoading: current.historyLoading,
    historyComplete: current.historyBefore === null,
    historyError: current.historyError,
    waitReason: current.wait?.reason ?? null,
    waitKind: current.wait?.kind ?? null,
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
      visibleEntries.map(entry => entry.record),
      current.pending !== null || regenerating
    ),
    sceneStateRevision: current.sceneStateRevision,
    openingLocked,
    canSwitchOpening:
      current.pending === null &&
      current.wait === null &&
      current.storyRetry === null &&
      !openingLocked && current.nextBefore === null,
    activeOpeningContent:
      visibleEntries.find(
        entry => entry.record.sender === 'assistant' && entry.record.isOpening === true,
      )?.record.content ?? null,
  };
}

/** 初次加载窗口快照：合并历史消息、活动回复与过场图任务。 */
export function hydratePage(ctx: SessionContext, page: MessagePageView, previous?: PendingReply | null): void {
  const current = ctx.state.current;
  if (page.streamCursor !== undefined && !isStreamCursor(page.streamCursor)) throw new Error('INVALID_STREAM_CURSOR');
  current.streamEpoch = page.streamCursor?.streamEpoch;
  current.cursor = current.lastEventId = page.streamCursor?.eventId ?? page.cursor;
  current.nextBefore = current.historyBefore = page.nextBefore;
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
      previous.shown < segments.length && (message.status === 'completed' || message.status === 'interrupted');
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
      const shownRows = shown ? rowsForMessage(message, segments.slice(0, shown), ctx.rowIds.current!.id) : [];
      current.current = lastRowOf(shownRows) ?? current.current;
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
    const entries = [...current.messages.values()].sort((left, right) => left.record.sequence - right.record.sequence);
    const last = entries.at(-1);
    if (last !== undefined) {
      const rows = rowsForMessage(last.record, last.segments, ctx.rowIds.current!.id);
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
  const record = syntheticReplyRecord(pending, nextMessageSequence([...current.messages.values()].map(item => item.record)));
  current.messages.set(pending.replyMessageId, {
    record: {
      ...record,
      status: pending.terminal === null ? 'completed' : messageStatusOf(pending.terminal)
    },
    segments: pending.segments
  });
  if (pending.segments.length > 0) {
    const rows = rowsForMessage({ ...record, status: messageStatusOf(pending.terminal) }, pending.segments, ctx.rowIds.current!.id);
    current.current = lastRowOf(rows) ?? current.current;
  }
}

/** 晚到标注同时作用于生成中回复、当前消息与历史副本。 */
export function applyAnnotationUpdate(current: SessionState, messageId: string, items: SegmentAnnotationItem[]): void {
  if (current.pending?.replyMessageId === messageId) {
    current.pending.segments = applySegmentAnnotations(current.pending.segments, items);
  }
  const entry = current.messages.get(messageId);
  if (entry !== undefined) entry.segments = applySegmentAnnotations(entry.segments, items);
  const historyEntry = current.historyEntries.get(messageId);
  if (historyEntry !== undefined && historyEntry !== entry) {
    historyEntry.segments = applySegmentAnnotations(historyEntry.segments, items);
  }
}
