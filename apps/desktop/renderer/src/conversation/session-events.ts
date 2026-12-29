/**
 * SSE 订阅与事件分发：维护 EventSource 生命周期、重连状态，
 * 并把流事件合并进 SessionState 后通过快照通知页面。
 */
import { api } from '../api';
import { isConversationStreamFrame, isStreamCursor, isStreamResetRequired } from '../../../../backend/src/domain/conversation-stream';
import { errorDescriptions } from '../lib/error-descriptions';
import type { MessageDetailView, MessagePageView, MessageView, SegmentView, StreamEventView } from './api-types';
import { openEventStream } from './event-stream';
import { lastRowOf, nextMessageSequence } from './window-model';
import type {
  PendingReply,
  SegmentAnnotationItem,
  SessionContext,
  SessionState
} from './session-types';
import { applySegmentPatch, createEmptyState, LIMIT, mergeSceneTask, pendingSubmission, rememberScene, revealThrough } from './session-types';
import { applyAnnotationUpdate, hydratePage, mergeTerminalReply, pendingRows, projectionsFor, restoreDocument, shownRows } from './session-snapshot';
import { revisionOf } from './session-projection-cache';
import { latestRoundMessages } from './latest-turn';

export async function fetchWindowSnapshot(role: string, windowId: string, clientId: string, signal?: AbortSignal) {
  const path = `/v1/roles/${encodeURIComponent(role)}/windows/${encodeURIComponent(windowId)}/messages`;
  const page = await api<MessagePageView & { phoneTail?: MessageView[] }>(
    `${path}?limit=${LIMIT}&channel=scene&includePhoneState=1&clientId=${encodeURIComponent(clientId)}`, { signal });
  if (page.phoneTail?.length) {
    page.items = page.items.concat(page.phoneTail.filter(row => row.channel === 'phone' && row.windowId === windowId))
      .sort((a, b) => a.sequence - b.sequence);
  }
  return page;
}

/** 读取实时事件游标后建立连接；地址解析失败时退回同源代理。 */
export function subscribeEvents(ctx: SessionContext, targetRole: string, targetWindow: string): void {
  if (typeof EventSource === 'undefined') return;
  let generation = ctx.state.current.generation;
  const ownsWindow = () => ctx.state.current.generation === generation && ctx.roleRef.current === targetRole &&
    ctx.state.current.windowId === targetWindow;
  ctx.source.current?.close();
  ctx.source.current = openEventStream({
    path() {
      const { streamEpoch, cursor } = ctx.state.current;
      const protocol = streamEpoch === undefined ? '' : `protocol=2&streamEpoch=${streamEpoch}&`;
      return `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/events?${protocol}after=${cursor}&clientId=${encodeURIComponent(ctx.clientId)}`;
    },
    reset: {
      accepts: data => ownsWindow() && isStreamResetRequired(data),
      begin() {
        ctx.performance?.cancel();
        ctx.presentation?.flush();
        ctx.state.current.resetting = true;
        ctx.state.current.connection = 'retrying';
        ctx.emit({ reason: 'reset' });
      },
      async reload(signal) {
        const old = ctx.state.current;
        const pending = old.pending;
        // 提交回执与快照交错时等待本地提交结算，避免旧请求覆盖新窗口或丢失草稿。
        if (pending?.awaitingSubmission) throw new Error('SUBMISSION_IN_FLIGHT');
        const page = await fetchWindowSnapshot(targetRole, targetWindow, ctx.clientId, signal);
        if (signal.aborted || !ownsWindow()) return;
        if (!isStreamCursor(page.streamCursor) || old.pending !== pending) throw new Error('SNAPSHOT_STALE');
        const fresh = createEmptyState();
        fresh.windows = old.windows;
        fresh.windowId = targetWindow;
        fresh.sceneStateRevision = old.sceneStateRevision + 1;
        fresh.rowGeneration = old.rowGeneration ?? old.generation;
        hydratePage({ ...ctx, state: { current: fresh } }, page, pending);
        ctx.performance?.cancel();
        old.projections?.clear();
        fresh.generation = generation = ctx.nextGeneration();
        ctx.state.current = fresh;
        ctx.emit({ reason: 'load' });
      }
    },
    events: {
      execution(data) {
        if (!ownsWindow() || !isConversationStreamFrame(data)) return;
        const payload = data;
        if (payload.type === 'message_segments' && (!Array.isArray(payload.segments) ||
            !payload.segments.every(part => typeof part?.segmentId === 'string' && typeof part.text === 'string'))) return;
        if (payload.phoneMessage) {
          const message = payload.phoneMessage as MessageView;
          if (typeof message.messageId !== 'string' || message.channel !== 'phone' ||
              typeof message.content !== 'string' || !Number.isSafeInteger(message.sequence)) return;
        }
        handleStreamEvent(ctx, payload);
      }
    },
    connection(next) {
      if (!ownsWindow() || ctx.state.current.connection === next) return;
      ctx.state.current.connection = next;
      ctx.emit({ reason: 'connection', message: next === 'closed' ? '实时连接已断开。' : undefined });
    }
  });
}

function bindPending(current: SessionState, payload: Record<string, unknown>): PendingReply | null {
  const pending = current.pending;
  if (pending === null) return null;
  const executionId = typeof payload.executionId === 'string' ? payload.executionId : null;
  const replyMessageId = typeof payload.replyMessageId === 'string' ? payload.replyMessageId : null;
  if (pending.replyMessageId !== null && replyMessageId !== null && replyMessageId !== pending.replyMessageId) {
    return null;
  }
  // 尚未收到 execution_started 时不认领事件，避免把同窗口的主动分享挂到本次发送上。
  if (pending.executionId === null) return null;
  if (executionId !== null && executionId !== pending.executionId) return null;
  if (typeof payload.outputEpoch === 'number' && Number.isSafeInteger(payload.outputEpoch) && payload.outputEpoch > 0) {
    if (pending.outputEpoch !== undefined && pending.outputEpoch !== payload.outputEpoch) return null;
    pending.outputEpoch = payload.outputEpoch;
  }
  if (replyMessageId !== null) pending.replyMessageId = replyMessageId;
  if (typeof payload.replySequence === 'number' && Number.isFinite(payload.replySequence)) {
    pending.replySequence = payload.replySequence;
  }
  if (typeof payload.replyCreatedAt === 'string' && payload.replyCreatedAt) {
    pending.replyCreatedAt = payload.replyCreatedAt;
  }
  return pending;
}

/** 首句、手动推进和回执共用一扇闸。等待时继续接收 SSE，不预写 shown 和 ACK。 */
function requestReveal(ctx: SessionContext, pending: PendingReply, target: number,
  kind: NonNullable<PendingReply['preparing']>['kind']) {
  const current = ctx.state.current;
  pending.preparing = { target, kind };
  const rows = shownRows(pending, pendingRows(current, pending, ctx.rowIds.current!.id), target);
  const row = lastRowOf(rows);
  const run = () => {
    if (ctx.state.current !== current || current.pending !== pending) return;
    const request = pending.preparing;
    if (!request || request.target !== target) return;
    pending.preparing = undefined;
    const shown = Math.min(target, pending.segments.length);
    revealThrough(ctx, pending, shown);
    if (request.kind === 'terminal') {
      settlePending(ctx);
      return;
    }
    // 等待时可能已收到终态、附件或补标，提交时以最新整条投影为准。
    const latest = lastRowOf(shownRows(pending, pendingRows(current, pending, ctx.rowIds.current!.id), shown));
    if (latest) current.current = latest;
    if (pending.terminal !== null && shown >= pending.segments.length) mergeTerminalReply(ctx);
    ctx.emit({ reason: 'segment', row: latest ?? undefined, skipped: request.kind === 'all' });
  };
  if (ctx.performance) void ctx.performance.present({ rows, row, run }, pending.outputEpoch);
  else run();
}

/** 连续点击以正在准备的目标为起点；跳过只读到这次点击时已发布的末段。 */
export function advancePending(ctx: SessionContext, all = false): boolean {
  const pending = ctx.state.current.pending;
  if (!pending || pending.shown >= pending.segments.length) return false;
  const from = pending.preparing?.target ?? pending.shown;
  const target = all ? pending.segments.length : Math.min(from + 1, pending.segments.length);
  requestReveal(ctx, pending, target, all ? 'all' : 'advance');
  return true;
}

export function refreshPreparation(ctx: SessionContext, pending: PendingReply) {
  if (ctx.state.current.pending !== pending) return;
  const request = pending.preparing;
  if (!request) return;
  const target = Math.min(request.target, pending.segments.length);
  if (target <= pending.shown) {
    pending.preparing = undefined;
    ctx.performance?.cancel(pending.replyMessageId ?? undefined);
  } else requestReveal(ctx, pending, target, request.kind);
}

export function handleStreamEvent(ctx: SessionContext, payload: StreamEventView): void {
  const current = ctx.state.current;
  if (payload.streamEpoch !== current.streamEpoch) return;
  if (current.pending?.awaitingSubmission) {
    current.pending.bufferedEvents.push(payload);
    return;
  }
  if (typeof payload.streamEventId === 'number') {
    if (payload.streamEventId <= current.lastEventId) return;
    current.lastEventId = payload.streamEventId;
    current.cursor = Math.max(current.cursor, payload.streamEventId);
  }
  switch (payload.type) {
    case 'model_call_status':
    case 'tool_started': {
      const pending = bindPending(current, payload);
      const stage = payload.type === 'tool_started' ? 'tool' : payload.stage;
      if (pending && (stage === 'waiting' || stage === 'connected' || stage === 'receiving' || stage === 'tool')) {
        pending.stage = stage;
        ctx.emit({ reason: 'ready' });
      }
      break;
    }
    case 'execution_started': {
      const messageIds = Array.isArray(payload.messageIds) ? payload.messageIds.filter(item => typeof item === 'string') as string[] : [];
      const triggerType = typeof payload.triggerType === 'string' ? payload.triggerType : '';
      // 手机提交的原话不经过桌面编辑框。按主窗口事实补齐并按 ID 合并，保留桌面未发送的草稿。
      if (triggerType === 'user_message' && !current.pending?.awaitingSubmission
        && messageIds.some(id => !current.messages.has(id) && !current.historyEntries.has(id))) ctx.refresh();
      // DL-203：无用户消息的故事续写没有 messageIds，只能按意图编号认领执行。
      const storyIntentId = typeof payload.storyIntentId === 'string' ? payload.storyIntentId : null;
      const storyTrigger = payload.triggerKind === 'story_continue' || storyIntentId !== null;
      // 新一轮用户消息会取代此前失败的故事意图：旧入口已不可能原位重试。
      if (!storyTrigger && triggerType === 'user_message') current.storyRetry = null;
      const storyPending = current.pending;
      if (storyPending !== null && storyPending.submissionKind === 'story' && storyTrigger
        && (storyPending.storyIntentId === null || storyIntentId === null || storyIntentId === storyPending.storyIntentId)) {
        if (storyIntentId !== null) storyPending.storyIntentId = storyIntentId;
        if (typeof payload.executionId === 'string') storyPending.executionId = payload.executionId;
        storyPending.awaitingExecution = false;
        current.storyRetry = null;
        if (current.wait?.kind === 'story') current.wait = null;
        ctx.emit({ reason: 'ready' });
        return;
      }
      if (current.failedReply && messageIds.includes(current.failedReply.messageId) && triggerType === 'user_message') {
        if (current.pending?.terminal === 'failed') mergeTerminalReply(ctx);
        current.pending ??= { ...pendingSubmission(), submittedMessageId: current.failedReply.messageId, awaitingSubmission: false };
        current.failedReply = null;
        current.error = '';
      }
      // 重生成重新领取原轮用户消息。只认领这一轮的执行，不重建窗口和无关历史。
      if (!current.pending && triggerType === 'user_message' && current.messages.ordered.at(-1)?.status === 'regenerating') {
        const round = latestRoundMessages(current.messages.ordered);
        const origin = round.find(item => item.sender === 'user' && messageIds.includes(item.messageId));
        if (origin) current.pending = { ...pendingSubmission(), awaitingSubmission: false,
          submittedMessageId: origin.messageId, regenerates: round.at(-1)!.messageId };
      }
      // 原消息对应的执行真正开始：清除「等待处理」提示。其他窗口或自主
      // 消息不会出现在本窗口的 messageIds 里，不会提前清除（283 §4 R02）。
      let clearedWait = false;
      const waitMessageId = current.wait?.messageId;
      if (current.wait !== null && waitMessageId !== undefined && triggerType === 'user_message' && messageIds.includes(waitMessageId)) {
        // 原执行已被确认：结束对应的重试记录，之后同文本再发使用新标识。
        // 尚未确认的提交仍保留原标识用于去重（283 §6 R02）。
        const cleared = current.wait;
        current.wait = null;
        clearedWait = true;
        const key = JSON.stringify([ctx.roleRef.current, current.windowId]);
        if (ctx.submissions.current.get(key)?.submissionId === cleared.submissionId) {
          ctx.submissions.current.delete(key);
        }
      }
      const pending = current.pending;
      if (pending && typeof payload.receiptSummary === 'string' && messageIds.includes(pending.submittedMessageId ?? '')) {
        pending.receiptSummary = payload.receiptSummary;
      }
      if (pending !== null && pending.executionId === null) {
        const matches = pending.submittedMessageId !== null && messageIds.includes(pending.submittedMessageId);
        if (matches && triggerType === 'user_message') {
          pending.executionId = typeof payload.executionId === 'string' ? payload.executionId : null;
          pending.awaitingExecution = false;
        }
      }
      if (clearedWait || pending?.executionId === payload.executionId) ctx.emit({ reason: 'ready' });
      return;
    }
    case 'message_delta': {
      const pending = bindPending(current, payload as Record<string, unknown>);
      if (pending !== null && payload.channel === 'phone' && typeof payload.delta === 'string') {
        pending.channel = 'phone';
        pending.phoneText = (pending.phoneText ?? '') + payload.delta;
        ctx.emit({ reason: 'ready' });
      } else if (pending && payload.channel === 'scene' && typeof payload.delta === 'string') {
        pending.sceneText = (pending.sceneText ?? pending.messageRecord?.content ?? '') + payload.delta;
      }
      // 增量原文尚未判定为文档，逐句展示只用 message_segments。
      return;
    }
    case 'message_segments': {
      const segments = Array.isArray(payload.segments) ? payload.segments as SegmentView[] : [];
      const replyMessageId = typeof payload.replyMessageId === 'string' ? payload.replyMessageId : null;
      const pending = bindPending(current, payload as Record<string, unknown>);
      if (pending !== null) {
        const before = pending.segments.length;
        const patch = applySegmentPatch(pending.segments, segments, payload.partial === true, pending.shown);
        pending.segments = patch.segments;
        pending.shown = patch.shown;
        const revision = revisionOf(pending);
        pending.revision = { ...revision, segmentRevision: revision.segmentRevision + 1 };
        if (payload.partial !== true) {
          // 无已读前缀时让快照选最近可见行，不再排序、重投全部旧消息。
          current.current = pending.shown
            ? lastRowOf(shownRows(pending, pendingRows(current, pending, ctx.rowIds.current!.id), pending.shown))
            : null;
        }
        const added = pending.segments.length > before;
        if (!pending.preparing && pending.shown === 0 && before === 0 && pending.segments.length > 0) {
          requestReveal(ctx, pending, 1, 'first');
          // 冷帧等待期间也发布预热候选，正文仍停在上一句。
          if (pending.preparing) ctx.emit({ reason: 'ready' });
          return;
        }
        refreshPreparation(ctx, pending);
        if (current.pending !== pending) return;
        if (pending.terminal !== null && pending.shown >= pending.segments.length) {
          mergeTerminalReply(ctx);
          ctx.emit({ reason: 'terminal' });
        } else if (added || payload.partial !== true) ctx.emit({ reason: 'ready' });
        return;
      }
      if (replyMessageId !== null && !current.locallyDeletedMessageIds.has(replyMessageId) &&
          !current.latestTurn?.deletedMessageIds.includes(replyMessageId)) {
        const existing = current.extraSegments.get(replyMessageId) ?? [];
        current.extraSegments.set(replyMessageId, applySegmentPatch(existing, segments, payload.partial === true).segments);
      }
      return;
    }
    case 'segment_annotations': {
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : null;
      if (messageId === null) return;
      const items = Array.isArray(payload.items) ? payload.items as SegmentAnnotationItem[] : [];
      applyAnnotationUpdate(current, messageId, items);
      if (current.pending?.replyMessageId === messageId) refreshPreparation(ctx, current.pending);
      const entry = current.messages.get(messageId) ?? current.historyEntries.get(messageId);
      const annotatedRows = current.pending?.replyMessageId === messageId
        ? pendingRows(current, current.pending, ctx.rowIds.current!.id)
        : entry ? projectionsFor(current, ctx.rowIds.current!.id).project(entry).rows : [];
      ctx.emit({ reason: 'annotation', messageId, annotatedRows });
      return;
    }
    case 'scene_state_updated': {
      current.sceneStateRevision += 1;
      ctx.emit({ reason: 'ready' });
      return;
    }
    case 'message_completed': {
      if (ingestPhoneReply(ctx, current, payload, 'completed')) return;
      // DL-210：本轮收尾后场景账本可能已被补丁合并，递增读取代际让弹窗重读。
      current.sceneStateRevision += 1;
      clearStorySubmission(ctx, payload);
      const pending = bindPending(current, payload as Record<string, unknown>);
      if (pending !== null) {
        pending.terminal = 'completed';
        if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
          pending.attachments = payload.attachments as MessageView['attachments'];
        }
        if (restoreDocument(current, pending) || payload.receiptReply === true) {
          // 终态直接发布：先等目标差分有界就绪，再与全部文字同帧揭示。
          requestReveal(ctx, pending, pending.segments.length, 'terminal');
          return;
        }
        settlePending(ctx);
        return;
      }
      const replyMessageId = typeof payload.replyMessageId === 'string' ? payload.replyMessageId : null;
      if (replyMessageId !== null) void ingestExtraMessage(ctx, replyMessageId, 'completed');
      return;
    }
    case 'message_interrupted': {
      if (ingestPhoneReply(ctx, current, payload, 'interrupted')) return;
      // DL-210：中断后不再生成，弹窗可恢复编辑并重读最新账本。
      current.sceneStateRevision += 1;
      clearStorySubmission(ctx, payload);
      const pending = bindPending(current, payload as Record<string, unknown>);
      if (pending !== null) {
        pending.terminal = 'interrupted';
        if (pending.segments.length === 0) pending.error = '这轮回复没有说完。';
        settlePending(ctx);
        return;
      }
      const replyMessageId = typeof payload.replyMessageId === 'string' ? payload.replyMessageId : null;
      if (replyMessageId !== null) void ingestExtraMessage(ctx, replyMessageId, 'interrupted');
      return;
    }
    case 'execution_superseded':
    case 'execution_paused':
    case 'execution_failed': {
      // DL-203：失败的续写意图可按原编号原位重试；本页即使没持有在途提交也能给出入口。
      const storyIntentId = typeof payload.storyIntentId === 'string' ? payload.storyIntentId : null;
      if (payload.type === 'execution_failed' && storyIntentId !== null
        && (current.pending === null || current.pending.storyIntentId === storyIntentId)) {
        current.storyRetry = {
          intentId: storyIntentId,
          errorCode: typeof payload.errorCode === 'string' ? payload.errorCode : 'EXECUTION_FAILED'
        };
      }
      // 本轮重新生成失败时，服务端会恢复原回复；本地同步解除临时隐藏。
      if (payload.type === 'execution_failed') restoreRegeneratingReplies(current);
      // 暂停的故事意图会在恢复活动后由服务端重新排入，保留提交标识以便重试复用。
      if (payload.type !== 'execution_paused') clearStorySubmission(ctx, payload);
      const pending = current.pending;
      const executionId = typeof payload.executionId === 'string' ? payload.executionId : null;
      if (payload.type === 'execution_failed' && typeof payload.failedMessageId === 'string' && typeof payload.deliveredReceipt === 'string') {
        const origin = current.messages.get(payload.failedMessageId);
        if (origin) current.messages.set(origin.record.messageId, { ...origin,
          record: { ...origin.record, status: 'receipt_delivered', deliveredReceipt: payload.deliveredReceipt } });
        else void ingestExtraMessage(ctx, payload.failedMessageId, 'receipt_delivered');
        ctx.emit({ reason: 'ready' });
      }
      if (payload.type === 'execution_failed' && executionId && typeof payload.failedMessageId === 'string') {
        current.failedReply = { executionId, messageId: payload.failedMessageId,
          errorCode: typeof payload.errorCode === 'string' ? payload.errorCode : 'EXECUTION_FAILED',
          ...(typeof payload.receiptSummary === 'string' ? { receiptSummary: payload.receiptSummary } : {}),
          ...(typeof payload.modelErrorReason === 'string' ? { modelErrorReason: payload.modelErrorReason } : {}),
          ...(payload.autoRetryPending === true ? { autoRetryPending: true } : {}) };
        if (pending?.executionId !== executionId) ctx.emit({ reason: 'ready' });
      }
      if (pending === null) return;
      if (pending.executionId === null || executionId !== pending.executionId) return;
      if (payload.type === 'execution_superseded') {
        pending.terminal = 'superseded';
        if (pending.segments.length === 0) pending.error = '这轮回复被新的消息打断了。';
      } else if (payload.type === 'execution_paused') {
        pending.terminal = 'paused';
        if (pending.segments.length === 0) pending.error = '这轮回复暂时停了下来。';
      } else {
        pending.terminal = 'failed';
        if (pending.segments.length === 0 && !current.failedReply && !payload.deliveredReceipt) {
          const reason = errorDescriptions.get(typeof payload.errorCode === 'string' ? payload.errorCode : 'EXECUTION_FAILED');
          pending.error = reason ? `这轮回复暂时没有送达（${reason}）。` : '这轮回复暂时没有送达。';
        }
        if (payload.deliveredReceipt) {
          // 失败但回执已送达：同样先等目标差分有界就绪，再与文字同帧揭示。
          requestReveal(ctx, pending, pending.segments.length, 'terminal');
          return;
        }
      }
      settlePending(ctx);
      return;
    }
    case 'scene_image_task': {
      const taskId = typeof payload.taskId === 'string' ? payload.taskId : null;
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : null;
      if (taskId === null || messageId === null) return;
      const previous = current.scenes.get(taskId);
      const task = mergeSceneTask(previous, payload, current.windowId ?? '');
      rememberScene(current, task);
      ctx.emit({ reason: 'scene' });
      return;
    }
    case 'turn_mutated': {
      // DL-204：别处编辑/删除/重新生成只以真实消息编号同步，不替代任何执行终态。
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : null;
      const operation = payload.operation;
      if (messageId === null) return;
      if (operation !== 'edit' && operation !== 'delete' && operation !== 'regenerate') return;
      // DL-210：末轮改写可能连带场景账本变化；递增后由弹窗按草稿是否改动决定是否重读。
      current.sceneStateRevision += 1;
      applyTurnMutation(ctx, current, messageId, operation);
      return;
    }
    // 工具与任务事实不直接结束回复，仅推进当前窗口游标。
    case 'tool_backgrounded':
    case 'tool_result_saved':
    case 'task_cancelled':
      return;
    default:
      payload satisfies never;
      return;
  }
}

/** POST 和 SSE 抵达顺序不固定。只临时收起原回复，保留其失败恢复所需的源记录。 */
export function markRegenerating(current: SessionState, messageId: string) {
  const entry = current.messages.get(messageId);
  if (!entry || entry.record.status === 'regenerating' || entry.record.status === 'regenerating_deleted') return;
  current.messages.set(messageId, { ...entry, record: { ...entry.record, status: 'regenerating' } });
  if (current.current?.messageId === messageId) current.current = null;
  current.projections?.invalidate(messageId);
}

/**
 * DL-204：把别处的轮次改写并入本地快照。
 * - 删除保留墓碑，重新生成只临时收起原消息；
 * - 只清理本条消息的过场图与状态，保留无关的待发送草稿与在途回合；
 * - 编辑需要拉取正文，其余交给窗口快照补齐 latestTurn 与新回复。
 */
function applyTurnMutation(
  ctx: SessionContext,
  current: SessionState,
  messageId: string,
  operation: 'edit' | 'delete' | 'regenerate'
): void {
  ctx.performance?.cancel(messageId);
  current.projections?.invalidate(messageId);
  if (operation === 'delete') {
    // 删除是墓碑：记为本地已删，补读分页时不会把旧内容复活。
    current.locallyDeletedMessageIds.add(messageId);
    current.messages.delete(messageId);
    current.historyEntries.delete(messageId);
  } else if (operation === 'regenerate') {
    markRegenerating(current, messageId);
  }
  if (operation === 'delete' || operation === 'regenerate') {
    // 旧回复的迟到碎片不能把它重新拼回列表。
    current.extraSegments.delete(messageId);
    for (const [taskId, task] of current.scenes) {
      if (task.messageId === messageId) current.scenes.delete(taskId);
    }
    current.sceneRequests.delete(messageId);
    current.sceneRequestErrors.delete(messageId);
    if (current.pending?.replyMessageId === messageId) current.pending = null;
  }
  if (current.current?.messageId === messageId) current.current = null;
  if (current.failedReply?.messageId === messageId) current.failedReply = null;
  if (operation === 'edit') void refreshMessageDetail(ctx, messageId);
  ctx.refresh();
  ctx.emit({ reason: 'mutation', messageId, operation });
}

/** 编辑只改正文：按编号补读被触碰的一条消息，不整页覆盖其他在途内容。 */
async function refreshMessageDetail(ctx: SessionContext, messageId: string): Promise<void> {
  const current = ctx.state.current;
  const generation = current.generation;
  const windowId = current.windowId;
  if (windowId === null || current.locallyDeletedMessageIds.has(messageId)) return;
  try {
    const detail = await api<MessageDetailView>(`/v1/roles/${encodeURIComponent(ctx.roleRef.current)}/windows/${encodeURIComponent(windowId)}/messages/${encodeURIComponent(messageId)}`);
    if (ctx.state.current.generation !== generation) return;
    if (ctx.state.current.locallyDeletedMessageIds.has(messageId)) return;
    for (const map of [current.messages, current.historyEntries]) {
      const entry = map.get(messageId);
      if (entry) map.set(messageId, { record: { ...entry.record, ...detail.message }, segments: detail.segments });
    }
    for (const task of detail.sceneImages ?? []) rememberScene(ctx.state.current, task);
    ctx.emit({ reason: 'ready' });
  } catch {
    // 断开时保留现有快照；下一次补读或用户重试会再读取。
  }
}

/** 重新生成执行失败：恢复原回复可见；原本已删除的原回复保持隐藏。 */
function restoreRegeneratingReplies(current: SessionState): void {
  for (const [messageId, entry] of current.messages) {
    if (entry.record.status === 'regenerating') {
      current.messages.set(messageId, { ...entry, record: { ...entry.record, status: 'completed' } });
    } else if (entry.record.status === 'regenerating_deleted') {
      current.messages.delete(messageId);
    }
  }
}

/** 一轮回复收尾后清理该窗口的故事提交标识；仍在等提交回执时保留以继续去重。 */function clearStorySubmission(ctx: SessionContext, payload: StreamEventView): void {
  const pending = ctx.state.current.pending;
  const key = JSON.stringify([ctx.roleRef.current, ctx.state.current.windowId]);
  if (pending?.submissionKind === 'story') {
    if (pending.awaitingSubmission) return;
    const storyIntentId = typeof payload.storyIntentId === 'string' ? payload.storyIntentId : null;
    const executionId = typeof payload.executionId === 'string' ? payload.executionId : null;
    // 同一窗口的其他执行收尾时，不清理尚未开始的本次故事意图。
    if (storyIntentId !== null) {
      if (pending.storyIntentId !== null && storyIntentId !== pending.storyIntentId) return;
    } else if (executionId !== null && (pending.executionId === null || executionId !== pending.executionId)) {
      return;
    }
    ctx.storySubmissions.current.delete(key);
    return;
  }
  // 没有在途故事时，任意回复收尾都说明此前的故事意图已经结束。
  ctx.storySubmissions.current.delete(key);
}

function ingestPhoneReply(
  ctx: SessionContext,
  current: SessionState,
  payload: Record<string, unknown>,
  terminal: 'completed' | 'interrupted',
): boolean {
  if (!payload.phoneMessage || typeof payload.phoneMessage !== 'object') return false;
  const message = payload.phoneMessage as MessageView;
  if (message.channel !== 'phone') return false;
  const pending = bindPending(current, payload);
  current.messages.set(message.messageId, { record: message, segments: [] });
  if (pending) {
    pending.channel = 'phone';
    pending.replyMessageId = null;
    pending.terminal = terminal;
    settlePending(ctx);
  } else ctx.emit({ reason: 'ready', channel: 'phone' });
  return true;
}

function settlePending(ctx: SessionContext): void {
  const current = ctx.state.current;
  const pending = current.pending;
  if (pending === null) return;
  if (pending.regenerates && pending.terminal === 'completed') {
    current.locallyDeletedMessageIds.add(pending.regenerates);
    current.messages.delete(pending.regenerates);
    current.historyEntries.delete(pending.regenerates);
  }
  if (pending.terminal !== null && pending.shown >= pending.segments.length) {
    mergeTerminalReply(ctx);
    ctx.emit({ reason: 'terminal', channel: pending.channel });
    return;
  }
  ctx.emit({ reason: 'ready', channel: pending.channel });
}

async function ingestExtraMessage(ctx: SessionContext, messageId: string, status: string): Promise<void> {
  const current = ctx.state.current;
  const generation = current.generation;
  const accepts = () => ctx.state.current === current && current.generation === generation &&
    !current.messages.has(messageId) && !current.locallyDeletedMessageIds.has(messageId) &&
    !current.latestTurn?.deletedMessageIds.includes(messageId);
  if (!accepts()) return;
  try {
    const detail = await api<MessageDetailView>(`/v1/roles/${encodeURIComponent(ctx.roleRef.current)}/windows/${encodeURIComponent(ctx.state.current.windowId ?? '')}/messages/${encodeURIComponent(messageId)}`);
    if (!accepts()) return;
    current.extraSegments.delete(messageId);
    ctx.state.current.messages.set(messageId, { record: { ...detail.message, status }, segments: detail.segments });
    if (detail.message.channel === 'phone') {
      ctx.emit({ reason: 'ready', channel: 'phone' });
      return;
    }
    for (const task of detail.sceneImages ?? []) rememberScene(ctx.state.current, task);
    const rows = projectionsFor(ctx.state.current, ctx.rowIds.current!.id).project(ctx.state.current.messages.get(messageId)!).rows;
    ctx.state.current.current = lastRowOf(rows) ?? ctx.state.current.current;
    ctx.emit({ reason: 'ready' });
  } catch {
    if (!accepts()) return;
    const segments = ctx.state.current.extraSegments.get(messageId);
    if (!segments || segments.length === 0) return;
    current.extraSegments.delete(messageId);
    const record: MessageView = {
      messageId,
      windowId: ctx.state.current.windowId ?? '',
      sender: 'assistant',
      content: segments.filter(segment => segment.kind === 'speech').map(segment => segment.text).join('\n\n'),
      sourcePlatform: 'nowadays',
      status,
      sequence: nextMessageSequence(ctx.state.current.messages.ordered),
      submissionId: null,
      createdAt: segments[0].createdAt,
      updatedAt: segments[0].createdAt
    };
    ctx.state.current.messages.set(messageId, { record, segments });
    const rows = projectionsFor(ctx.state.current, ctx.rowIds.current!.id).project(ctx.state.current.messages.get(messageId)!).rows;
    ctx.state.current.current = lastRowOf(rows) ?? ctx.state.current.current;
    ctx.emit({ reason: 'ready' });
  }
}
