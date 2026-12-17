import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { errorText } from '../lib/error-text';
import type {
  DeleteLatestMessageView,
  EditLatestMessageView,
  FailedReplyView,
  MessageDetailView,
  MessagePageView,
  MessageReferenceInput,
  MessageView,
  RegenerateMessageView,
  RetryStoryContinueView,
  SceneTaskView,
  SegmentBackground,
  SegmentView,
  SubmitMessageView,
  SubmitStoryContinueView,
  ConversationWaitReason,
  WindowSceneState,
  WindowSceneStateView,
  WindowSettingsInput,
  WindowView
} from './api-types';
import { createRowIdRegistry, groupSegments, lastRowOf, nextMessageSequence, rowsForMessage } from './window-model';
import { createTypingState } from './typing-state';
import { PresentationProgress } from './presentation-progress';
import { storyFailureText } from './story-continue';
import type { SceneLayerMode } from './performance';
import type { PerfRow } from './history';
import type { ConversationSnapshot, PendingReply, SessionContext, SessionEvent, SessionState, SubmissionRecord } from './session-types';
import { createEmptyState, LIMIT, makeUuid, pendingSubmission, rememberScene, revealThrough, submitMessageBody, syntheticReplyRecord } from './session-types';
import { applyStoryRetryProjection, buildSnapshot, hydratePage, mergeMessageIntoState, mergeTerminalReply } from './session-snapshot';
import { handleStreamEvent, subscribeEvents, windowSnapshotPath } from './session-events';
import { StageFrameGate } from './stage-frame';
import { createStageRevealBridge, setStageReveal, type StageRevealBridge } from './stage-reveal';
import { latestTurnErrorText } from './latest-turn';

export type { ConnectionState, SessionEventReason, SessionEvent, ConversationSnapshot } from './session-types';

/** 同一桌面重启后仍可找回上次阅读位置。存储不可用时退回本次挂载的身份。 */
export function presentationClientId(): string {
  const key = 'nowadays-presentation-client';
  const id = makeUuid();
  try {
    const saved = localStorage.getItem(key);
    if (saved && saved.length <= 128 && saved === saved.trim()) return saved;
    localStorage.setItem(key, id);
  } catch { /* 隐私模式下只在内存中使用。 */ }
  return id;
}

/**
 * 窗口数据接入层：读取快照、订阅 SSE、提交消息、按句推进与过场图任务。
 * 页面只消费快照；切换角色/窗口、重连与迟到事件都在本层处理。
 * 快照投影、事件分发与合并逻辑已拆分到会话目录的兄弟模块。
 */
export function useWindowSession({
  roleId,
  preferredWindowId,
  onEvent,
  stageFrameGate,
  resolveSprite,
  preparePortrait,
  resolveBackground
}: {
  roleId: string;
  preferredWindowId?: string | null;
  onEvent: (snapshot: ConversationSnapshot, event: SessionEvent) => void;
  /** DL-206：与舞台预览共享的解码门；首句/推进前用它做短时有界等待。 */
  stageFrameGate?: StageFrameGate;
  /** 差分素材编号解析为图片地址；与舞台立绘使用同一解析。 */
  preparePortrait?: (assetId: string) => Promise<unknown> | undefined;
  resolveSprite?: (assetId: string) => string;
  resolveBackground?: (background: SegmentBackground) => readonly string[];
}) {
  const state = useRef(createEmptyState());
  const [clientId] = useState(presentationClientId);
  const generationCounter = useRef(0);
  const draftConfirmationSequence = useRef(0);
  const rowIds = useRef<ReturnType<typeof createRowIdRegistry> | null>(null);
  const source = useRef<Pick<EventSource, 'close'> | null>(null);
  const typing = useRef<ReturnType<typeof createTypingState> | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const submissions = useRef(new Map<string, SubmissionRecord>());
  // 故事续写按窗口保留未收尾的提交标识，重复点击或重试复用同一意图（DL-203）。
  const storySubmissions = useRef(new Map<string, string>());
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [windowId, setWindowId] = useState<string | null>(null);
  const [windows, setWindows] = useState<WindowView[]>([]);
  const [reloadToken, setReloadToken] = useState(0);
  const [windowsToken, setWindowsToken] = useState(0);
  const preferred = useRef(preferredWindowId);
  preferred.current = preferredWindowId;
  const roleRef = useRef(roleId);
  roleRef.current = roleId;

  // DL-206：揭示闸与舞台共享同一解码门/缓存；在首句、终态直出与手动推进前短暂等待。
  const preparePortraitRef = useRef(preparePortrait);
  preparePortraitRef.current = preparePortrait;
  const resolveSpriteRef = useRef(resolveSprite);
  resolveSpriteRef.current = resolveSprite;
  const resolveBackgroundRef = useRef(resolveBackground);
  resolveBackgroundRef.current = resolveBackground;
  const stageGateRef = useRef<StageFrameGate | null>(null);
  let stageGate = stageGateRef.current;
  if (stageGate === null) {
    stageGate = stageFrameGate ?? new StageFrameGate();
    stageGateRef.current = stageGate;
  }
  const revealRef = useRef<StageRevealBridge | null>(null);
  let revealBridge = revealRef.current;
  if (revealBridge === null) {
    revealBridge = createStageRevealBridge({
      gate: stageGate,
      preparePortrait: asset => preparePortraitRef.current?.(asset),
      resolveSprite: assetId => resolveSpriteRef.current?.(assetId) ?? '',
      resolveBackground: background => resolveBackgroundRef.current?.(background) ?? []
    });
    revealRef.current = revealBridge;
  }

  useEffect(() => {
    if (!roleId || !windowId) return;
    // 输入态仍按挂载隔离，演出订阅换代关闭不能清掉当前正在输入的状态。
    const typingId = makeUuid();
    const path = `/v1/roles/${encodeURIComponent(roleId)}/windows/${encodeURIComponent(windowId)}/input-state`;
    const input = createTypingState({
      update: value => api(path, { method: 'POST', body: { clientId: typingId, typing: value } }),
      clear: () => api(`${path}?clientId=${encodeURIComponent(typingId)}`, { method: 'DELETE' })
    });
    typing.current = input;
    return () => {
      if (typing.current === input) typing.current = null;
      void input.close();
    };
  }, [roleId, windowId]);

  const build = useCallback(
    (): ConversationSnapshot => buildSnapshot(state.current, rowIds.current?.id ?? ((_anchor: string) => 0), roleId),
    [roleId]
  );

  const emit = useCallback((event: SessionEvent) => {
    const next = build();
    setSnapshot(next);
    onEventRef.current(next, event);
  }, [build]);

  // 拆出的模块共享同一组可变引用；emit 每次渲染保持最新（与原有闭包语义一致）。
  const contextRef = useRef<SessionContext | null>(null);
  const ctx: SessionContext = contextRef.current ?? (contextRef.current = {
    clientId,
    presentation: null,
    nextGeneration: () => ++generationCounter.current,
    state,
    roleRef,
    rowIds,
    source,
    submissions,
    storySubmissions,
    draftConfirmationSequence,
    emit,
    refresh: () => {}
  });
  ctx.emit = emit;
  // 事件分发层通过会话实例找回同一扇揭示闸（不引入模块级单例）。
  setStageReveal(ctx, revealBridge);

  // 角色切换：读取窗口列表并选定默认窗口。
  useEffect(() => {
    const targetRole = roleId;
    if (!targetRole) {
      state.current = createEmptyState();
      state.current.generation = ++generationCounter.current;
      setWindows([]);
      setWindowId(null);
      setSnapshot(null);
      return;
    }
    let active = true;
    state.current.windows = [];
    state.current.pending = null;
    state.current.failedReply = null;
    state.current.storyRetry = null;
    state.current.messages = new Map();
    state.current.scenes = new Map();
    state.current.error = '';
    state.current.loading = true;
    setWindows([]);
    setWindowId(null);
    void api<{ items: WindowView[] }>(`/v1/roles/${encodeURIComponent(targetRole)}/windows`).then(result => {
      if (!active) return;
      state.current.windows = result.items;
      setWindows(result.items);
      if (result.items.length === 0) {
        state.current.loading = false;
        state.current.loadError = '这个角色还没有对话窗口。';
        emit({ reason: 'error', message: state.current.loadError });
        return;
      }
      const wanted = result.items.find(item => item.windowId === preferred.current)?.windowId
        || result.items.find(item => item.kind === 'main')?.windowId || result.items[0]?.windowId || null;
      setWindowId(wanted);
    }).catch(error => {
      if (!active) return;
      state.current.loading = false;
      state.current.loadError = errorText(error);
      emit({ reason: 'error', message: state.current.loadError });
    });
    return () => { active = false; };
  }, [roleId, emit, windowsToken]);

  // 窗口数据加载：快照 + SSE 游标。
  useEffect(() => {
    const targetRole = roleId;
    const targetWindow = windowId;
    if (!targetRole || !targetWindow) return;
    if (!state.current.windows.some(item => item.windowId === targetWindow)) return;
    const generation = ++generationCounter.current;
    source.current?.close();
    source.current = null;
    const fresh = createEmptyState();
    fresh.generation = generation;
    // DL-210：切换窗口后场景账本属于另一份数据，弹窗按代际重新读取。
    fresh.sceneStateRevision = state.current.sceneStateRevision + 1;
    fresh.windows = state.current.windows;
    fresh.windowId = targetWindow;
    fresh.loading = true;
    fresh.connection = 'connecting';
    state.current = fresh;
    ctx.presentation = new PresentationProgress(targetRole, targetWindow, clientId);
    rowIds.current = createRowIdRegistry();
    // 切角色/窗口后旧纪元无权再补播揭示。
    revealRef.current?.cancel();
    emit({ reason: 'load' });
    let active = true;
    const controller = new AbortController();
    void api<MessagePageView>(windowSnapshotPath(targetRole, targetWindow, clientId), { signal: controller.signal }).then(page => {
      if (!active || state.current.generation !== generation) return;
      hydratePage(ctx, page);
      state.current.loading = false;
      emit({ reason: 'load' });
      subscribeEvents(ctx, targetRole, targetWindow);
    }).catch(error => {
      if (!active || state.current.generation !== generation) return;
      state.current.loading = false;
      state.current.loadError = errorText(error);
      emit({ reason: 'error', message: state.current.loadError });
    });
    return () => {
      active = false;
      controller.abort();
      ctx.presentation?.flush();
      ctx.presentation = null;
      historyRequest.current?.abort();
      historyRequest.current = null;
      state.current.generation = ++generationCounter.current;
      revealRef.current?.cancel();
      source.current?.close();
      source.current = null;
    };
    // 窗口列表只在角色切换或列表重试时更换；读取共享状态避免设置更新触发整窗重载。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roleId, windowId, reloadToken]);

  const send = useCallback((text: string, failed?: FailedReplyView, replyToMessageId?: string | null, attachmentIds: readonly string[] = [], references: readonly MessageReferenceInput[] = [], channel: 'scene' | 'phone' = 'scene', retry?: SubmissionRecord, onReceipt?: (accepted: boolean) => void): boolean => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    const content = text.trim();
    const attachments = [...attachmentIds];
    const refs = structuredClone([...references]);
    const previousReply = state.current.pending;
    const waiting = retry ? state.current.wait : null;
    if (!targetRole || !targetWindow || (!content && !failed && attachments.length === 0)
      || previousReply?.awaitingSubmission || (previousReply && failed)) return false;
    if (previousReply?.terminal) mergeTerminalReply(ctx);
    state.current.error = '';
    state.current.wait = null;
    state.current.storyRetry = null;
    const pending = pendingSubmission(failed ? 'retry' : 'send');
    pending.channel = failed ? state.current.messages.get(failed.messageId)?.record.channel ?? channel : channel;
    state.current.pending = pending;
    state.current.phoneError = null;
    emit({ reason: failed ? 'retryReply' : 'send', channel: pending.channel });
    const submissionKey = JSON.stringify([targetRole, targetWindow]);
    const previous = failed ? undefined : retry ?? submissions.current.get(submissionKey);
    // DL-208 / DL-232：原提问编号、附件顺序与引用列表共同参与幂等身份。
    const replyTarget = replyToMessageId ?? null;
    const sameIntent = previous !== undefined && (previous.channel ?? 'scene') === channel && previous.content === content
      && (previous.replyToMessageId ?? null) === replyTarget
      && JSON.stringify(previous.attachmentIds ?? []) === JSON.stringify(attachments)
      && JSON.stringify(previous.references ?? []) === JSON.stringify(refs);
    const submissionId = sameIntent && previous !== undefined ? previous.submissionId : makeUuid();
    const startCursor = sameIntent && previous !== undefined ? previous.startCursor : state.current.cursor;
    const startStreamEpoch = sameIntent && previous !== undefined ? previous.startStreamEpoch : state.current.streamEpoch;
    const submission: SubmissionRecord = {
      content,
      channel,
      submissionId,
      startCursor,
      startStreamEpoch,
      replyToMessageId: replyTarget,
      ...(attachments.length ? { attachmentIds: attachments } : {}),
      ...(refs.length ? { references: refs } : {})
    };
    if (!failed) submissions.current.set(submissionKey, submission);
    const generation = state.current.generation;
    const messagesUrl = `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages`;
    void api<SubmitMessageView>(failed ? `${messagesUrl}/${encodeURIComponent(failed.messageId)}/retry` : messagesUrl, {
      method: 'POST',
      body: failed
        ? { executionId: failed.executionId }
        : submitMessageBody({ content, submissionId, sourcePlatform: 'nowadays', replyToMessageId: replyTarget, attachmentIds: attachments, references: refs, channel })
    }).then(result => {
      onReceipt?.(true);
      if (state.current.windowId !== targetWindow || state.current.generation !== generation || roleRef.current !== targetRole) return;
      const waitReason = result.waitReason ?? null;
      const releaseWaiting = result.decisionScheduled === false && (
        waitReason === 'ROLE_STOPPED' || waitReason === 'MODEL_MISSING' || waitReason === 'WINDOW_BLOCKED'
      );
      const message = result.message;
      pending.channel = message.channel ?? pending.channel;
      if (!state.current.messages.has(message.messageId)) {
        state.current.messages.set(message.messageId, { record: message, segments: [] });
      }
      if (state.current.pending === pending) {
        state.current.failedReply = null;
        pending.submittedMessageId = message.messageId;
        pending.awaitingSubmission = false;
        // 响应晚于 SSE 时，缓冲里可能已经有原消息对应的执行与回复。
        // 这时以流事件为准，不能落入旧的等待提示而丢掉已到达的内容（283 §5 R02）。
        const bufferedHasExecution = pending.bufferedEvents.some(event =>
          event.type === 'execution_started' &&
          Array.isArray(event.messageIds) &&
          event.messageIds.includes(message.messageId)
        );
        const waitRejected = releaseWaiting && !bufferedHasExecution;
        state.current.roleRejected = false;
        if (!failed && !waitRejected && submissions.current.get(submissionKey)?.submissionId === submissionId) submissions.current.delete(submissionKey);
        if (waitRejected) {
          // 消息已收下但没有安排回复：显示原因、释放输入区，保留原提交标识供重试。
          state.current.wait = {
            kind: 'message',
            reason: waitReason as ConversationWaitReason,
            submissionId: message.submissionId ?? submissionId,
            content: failed ? message.content : content,
            submission,
            messageId: message.messageId,
            ...(replyTarget ? { replyToMessageId: replyTarget } : {}),
            ...(failed ? { failedReply: failed } : {})
          };
          state.current.pending = null;
          pending.bufferedEvents = [];
        } else if (!failed && !bufferedHasExecution && result.duplicate) {
          // 上次请求可能已提交但响应丢失，重放原提交之前的游标以恢复执行归属。
          source.current?.close();
          source.current = null;
          if (state.current.streamEpoch !== startStreamEpoch) {
            setReloadToken(value => value + 1);
          } else {
            state.current.cursor = startCursor;
            state.current.lastEventId = startCursor;
            state.current.connection = 'connecting';
            subscribeEvents(ctx, targetRole, targetWindow);
          }
          pending.bufferedEvents = [];
        } else {
          for (const event of pending.bufferedEvents) handleStreamEvent(ctx, event);
          pending.bufferedEvents = [];
        }
      }
      typing.current?.stop();
      emit(failed ? { reason: 'ready', channel: pending.channel } : { reason: 'ready', channel: pending.channel, submissionAccepted: true });
    }).catch(error => {
      onReceipt?.(false);
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      if (state.current.pending === pending) {
        if (waiting) state.current.wait = waiting;
        state.current.pending = previousReply ?? null;
        for (const event of pending.bufferedEvents) handleStreamEvent(ctx, event);
      }
      if (pending.channel === 'phone') {
        state.current.phoneError = errorText(error);
        emit({ reason: 'error', channel: 'phone' });
        return;
      }
      if (failed) {
        // 另一处已经领取或应答，以及已提交但回执丢失时，以窗口快照和其游标重新接续。
        if (error instanceof ApiError && error.code === 'REPLY_RETRY_STALE') {
          setReloadToken(value => value + 1);
        } else {
          state.current.failedReply ??= failed;
          state.current.error = errorText(error);
          emit({ reason: 'error', message: state.current.error });
        }
        return;
      }
      // 角色已停止会拒绝新消息：消息未入库，保留草稿并给出就地恢复入口（283 R07）。
      if (error instanceof ApiError && error.code === 'ROLE_ACTIVITY_STOPPED') {
        state.current.roleRejected = true;
        emit({ reason: 'error', draft: content });
        return;
      }
      state.current.error = errorText(error);
      emit({ reason: 'error', message: state.current.error, draft: content });
    });
    return true;
  }, [emit]);

  /**
   * 无用户消息的故事续写（DL-203）：不写用户消息，只提交幂等意图。
   * 同一窗口重试复用提交标识；执行由 SSE execution_started 按意图编号认领。
   */
  const storyContinue = useCallback((): boolean => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow || state.current.pending !== null) return false;
    const key = JSON.stringify([targetRole, targetWindow]);
    const submissionId = storySubmissions.current.get(key) ?? makeUuid();
    storySubmissions.current.set(key, submissionId);
    state.current.error = '';
    state.current.wait = null;
    state.current.roleRejected = false;
    // 新的一次推进不沿用旧的失败入口；重试走显式的原位重试。
    state.current.storyRetry = null;
    const pending = pendingSubmission('story');
    state.current.pending = pending;
    emit({ reason: 'storyContinue' });
    const generation = state.current.generation;

    const fail = (error: unknown): void => {
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      if (state.current.pending === pending) state.current.pending = null;
      // 回执丢失时执行可能已经开始：先消化缓冲事件，正文仍可照常到达。
      const buffered = pending.bufferedEvents;
      pending.bufferedEvents = [];
      for (const event of buffered) handleStreamEvent(ctx, event);
      // 明确的 4xx 表示意图没有建立，换新标识；网络或服务端不确定时保留以便幂等重试。
      if (error instanceof ApiError && error.status > 0 && error.status < 500) storySubmissions.current.delete(key);
      const message = errorText(error);
      if (error instanceof ApiError && error.code === 'ROLE_ACTIVITY_STOPPED') {
        state.current.roleRejected = true;
        emit({ reason: 'error', message });
        return;
      }
      state.current.error = message;
      emit({ reason: 'error', message });
    };

    const post = (id: string): void => {
      void api<SubmitStoryContinueView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/story-continue`, {
        method: 'POST',
        body: { submissionId: id }
      }).then(result => {
        if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
        if (state.current.pending !== pending) return;
        pending.awaitingSubmission = false;
        const intent = result.intent;
        pending.storyIntentId = intent.intentId;
        if (intent.status === 'failed' || intent.status === 'superseded') {
          storySubmissions.current.delete(key);
          state.current.pending = null;
          // 失败保留同一意图编号供原位重试；被新消息取代则没有可重试的失败意图。
          state.current.storyRetry = intent.status === 'failed'
            ? { intentId: intent.intentId, errorCode: intent.errorCode }
            : null;
          const message = storyFailureText(intent.errorCode);
          state.current.error = message;
          emit({ reason: 'error', message });
          return;
        }
        if (intent.status === 'paused') {
          state.current.pending = null;
          state.current.wait = { kind: 'story', reason: 'ROLE_STOPPED', submissionId: id, content: '' };
          emit({ reason: 'ready' });
          return;
        }
        if (intent.status === 'completed') {
          // 找回的是已收尾的旧意图：清掉旧标识并重载窗口，让已保存的续写先显示出来。
          storySubmissions.current.delete(key);
          pending.bufferedEvents = [];
          state.current.pending = null;
          emit({ reason: 'ready' });
          setReloadToken(value => value + 1);
          return;
        }
        if (intent.executionId !== null) {
          pending.executionId = intent.executionId;
          pending.awaitingExecution = false;
        }
        const waitReason = result.waitReason ?? null;
        const bufferedHasExecution = pending.bufferedEvents.some(event => event.type === 'execution_started');
        const releaseWaiting = result.decisionScheduled === false && (
          waitReason === 'ROLE_STOPPED' || waitReason === 'MODEL_MISSING' || waitReason === 'WINDOW_BLOCKED'
        );
        if (releaseWaiting && pending.executionId === null && !bufferedHasExecution) {
          state.current.wait = {
            kind: 'story',
            reason: waitReason as ConversationWaitReason,
            submissionId: id,
            content: ''
          };
          state.current.pending = null;
          emit({ reason: 'ready' });
          return;
        }
        // 响应可能晚于 SSE：补放等待期间到达的执行与句段事件。
        const buffered = pending.bufferedEvents;
        pending.bufferedEvents = [];
        for (const event of buffered) handleStreamEvent(ctx, event);
        emit({ reason: 'ready' });
      }).catch(fail);
    };

    post(submissionId);
    return true;
  }, [emit]);

  /**
   * DL-203：失败故事续写原位重试。
   * 携带失败意图编号调用存储里的重试端点，复用同一意图重新排队，
   * 不新建意图也不伪造用户消息；`STORY_RETRY_STALE` 与普通失败分开处理。
   */
  const retryStoryContinue = useCallback((): boolean => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    const failedIntent = state.current.storyRetry;
    if (!targetRole || !targetWindow || failedIntent === null || state.current.pending !== null) return false;
    state.current.error = '';
    state.current.wait = null;
    state.current.roleRejected = false;
    const pending = pendingSubmission('story');
    pending.storyIntentId = failedIntent.intentId;
    state.current.pending = pending;
    state.current.storyRetry = null;
    emit({ reason: 'storyContinue' });
    const generation = state.current.generation;

    const fail = (error: unknown): void => {
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      if (state.current.pending === pending) state.current.pending = null;
      const buffered = pending.bufferedEvents;
      pending.bufferedEvents = [];
      for (const event of buffered) handleStreamEvent(ctx, event);
      if (error instanceof ApiError && error.code === 'STORY_RETRY_STALE') {
        // 意图已完成或被更新轮次取代：不再保留旧入口，按最新快照接续。
        state.current.storyRetry = null;
        state.current.error = '';
        emit({ reason: 'ready' });
        setReloadToken(value => value + 1);
        return;
      }
      // 角色停止、模式被切回或网络不确定时都保留原意图入口，恢复后可再次原位重试。
      state.current.storyRetry = failedIntent;
      const message = errorText(error);
      if (error instanceof ApiError && error.code === 'ROLE_ACTIVITY_STOPPED') {
        state.current.roleRejected = true;
        emit({ reason: 'error', message });
        return;
      }
      state.current.error = message;
      emit({ reason: 'error', message });
    };

    void api<RetryStoryContinueView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/story-continue/retry`, {
      method: 'POST',
      body: { intentId: failedIntent.intentId }
    }).then(result => {
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      if (state.current.pending !== pending) return;
      pending.awaitingSubmission = false;
      const intent = result.intent;
      pending.storyIntentId = intent.intentId;
      if (intent.status === 'failed' || intent.status === 'superseded') {
        state.current.pending = null;
        state.current.storyRetry = intent.status === 'failed'
          ? { intentId: intent.intentId, errorCode: intent.errorCode }
          : null;
        const message = storyFailureText(intent.errorCode);
        state.current.error = message;
        const buffered = pending.bufferedEvents;
        pending.bufferedEvents = [];
        for (const event of buffered) handleStreamEvent(ctx, event);
        emit({ reason: 'error', message });
        return;
      }
      if (intent.status === 'completed') {
        // 竞态下原意图已收尾：清掉入口并重载，让已保存的续写先显示出来。
        pending.bufferedEvents = [];
        state.current.pending = null;
        state.current.storyRetry = null;
        emit({ reason: 'ready' });
        setReloadToken(value => value + 1);
        return;
      }
      if (intent.executionId !== null) {
        pending.executionId = intent.executionId;
        pending.awaitingExecution = false;
      }
      // 响应可能晚于 SSE：补放等待期间到达的执行与句段事件。
      const buffered = pending.bufferedEvents;
      pending.bufferedEvents = [];
      for (const event of buffered) handleStreamEvent(ctx, event);
      emit({ reason: 'ready' });
    }).catch(fail);
    return true;
  }, [emit]);

  /** 窗口演出设置（DL-203）：更新本地窗口列表与当前快照；失败时交给调用方就地展示。 */
  const updateWindowSettings = useCallback(async (input: WindowSettingsInput): Promise<string | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return '暂时没有可设置的窗口。';
    try {
      const updated = await api<WindowView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/settings`, {
        method: 'PATCH',
        body: input
      });
      if (roleRef.current !== targetRole || state.current.windowId !== targetWindow) return null;
      const apply = (list: WindowView[]) => list.map(item => item.windowId === updated.windowId ? updated : item);
      state.current.windows = apply(state.current.windows);
      setWindows(apply);
      // 切回普通模式后，尚未开始执行的续写意图不会再被领取，释放输入区。
      if (updated.dialogueMode !== 'story' && state.current.pending?.submissionKind === 'story'
        && state.current.pending.executionId === null) {
        state.current.pending = null;
      }
      if (updated.dialogueMode !== 'story' || !updated.storyAutoContinue) {
        if (state.current.wait?.kind === 'story') state.current.wait = null;
        // 关闭自动推进后，服务端会拒绝原位重试，旧入口一并收起。
        state.current.storyRetry = null;
      }
      // DL-210：生效开关或对话模式可能已变，场景弹窗需要重读顶部状态。
      state.current.sceneStateRevision += 1;
      emit({ reason: 'ready' });
      return null;
    } catch (error) {
      return errorText(error);
    }
  }, [emit]);

  /**
   * DL-210：读取当前窗口的场景账本。返回值包含生效开关、版本与生成中标记；
   * 窗口在请求期间切换时返回 null，调用方按过期作废处理。
   */
  const loadSceneState = useCallback(async (): Promise<WindowSceneStateView | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return null;
    const generation = state.current.generation;
    const result = await api<WindowSceneStateView>(
      `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/scene-state`
    );
    if (state.current.generation !== generation || roleRef.current !== targetRole
      || state.current.windowId !== targetWindow) return null;
    return result;
  }, []);

  /** DL-210：整体保存场景账本（含用户锁定区），带乐观锁版本。 */
  const saveSceneState = useCallback(async (
    next: WindowSceneState,
    expectedVersion: number
  ): Promise<WindowSceneStateView | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return null;
    const generation = state.current.generation;
    const result = await api<WindowSceneStateView>(
      `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/scene-state`,
      { method: 'PUT', body: { state: next, expectedVersion } }
    );
    if (state.current.generation !== generation || roleRef.current !== targetRole
      || state.current.windowId !== targetWindow) return null;
    return result;
  }, []);

  /** DL-210：重置场景账本；默认保留用户锁定区。 */
  const resetSceneState = useCallback(async (
    preserveUserLocked: boolean
  ): Promise<WindowSceneStateView | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return null;
    const generation = state.current.generation;
    const result = await api<WindowSceneStateView>(
      `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/scene-state?preserveUserLocked=${preserveUserLocked ? 1 : 0}`,
      { method: 'DELETE' }
    );
    if (state.current.generation !== generation || roleRef.current !== targetRole
      || state.current.windowId !== targetWindow) return null;
    return result;
  }, []);

  /** 等待原因解除后（恢复活动、补好模型）用原提交标识重试，避免重复入库。 */
  const retryWaiting = useCallback((): boolean => {
    const wait = state.current.wait;
    if (wait === null) return false;
    if (wait.kind === 'story') return storyContinue();
    const original = wait.submission;
    if (!original) return false;
    return send(original.content, wait.failedReply, original.replyToMessageId, original.attachmentIds,
      original.references, original.channel, original);
  }, [send, storyContinue]);

  const retryFailedReply = useCallback((): boolean => {
    const failed = state.current.failedReply;
    return failed !== null && send('', failed);
  }, [send]);

  /** 恢复活动成功后清掉「发送被拒绝」提示；消息仍由用户自己重新提交。 */
  const clearRejection = useCallback((): void => {
    if (!state.current.roleRejected) return;
    state.current.roleRejected = false;
    emit({ reason: 'ready' });
  }, [emit]);

  /**
   * DL-206：用同一扇揭示闸决定何时把目标句写入「已展示」。
   * 帧已就绪/已失败/无差分时同步提交，保持原先的即时推进；
   * 冷缓存时短时等待，就绪后与文字同帧揭示，超时也提交并走默认回退。
   */
  const requestReveal = useCallback((
    current: SessionState,
    pending: PendingReply,
    target: number,
    key: string,
    run: () => void
  ): void => {
    const bridge = revealRef.current;
    if (bridge === null) {
      run();
      return;
    }
    const record = syntheticReplyRecord(pending, nextMessageSequence([...current.messages.values()].map(item => item.record)));
    const rows = rowsForMessage({ ...record, status: 'generating' }, pending.segments.slice(0, target), rowIds.current!.id);
    bridge.request({ key, row: lastRowOf(rows), rows, run });
  }, []);

  const advance = useCallback((): boolean => {
    const current = state.current;
    const pending = current.pending;
    if (pending === null || pending.shown >= pending.segments.length) return false;
    const target = pending.shown + 1;
    const replyId = pending.replyMessageId ?? pending.executionId ?? 'pending';
    requestReveal(current, pending, target, `advance:${replyId}:${target}`, () => {
      if (state.current !== current || state.current.pending !== pending) return;
      const shown = Math.min(target, pending.segments.length);
      if (shown <= pending.shown) return;
      revealThrough(ctx, pending, shown);
      const record = syntheticReplyRecord(pending, nextMessageSequence([...state.current.messages.values()].map(item => item.record)));
      const effective: MessageView = { ...record, status: 'generating' };
      const row = lastRowOf(rowsForMessage(effective, pending.segments.slice(0, pending.shown), rowIds.current!.id));
      if (row) state.current.current = row;
      if (pending.terminal !== null && pending.shown >= pending.segments.length) mergeTerminalReply(ctx);
      emit({ reason: 'segment', row: row ?? undefined });
    });
    return true;
  }, [emit, requestReveal]);

  const advanceAll = useCallback((): boolean => {
    const current = state.current;
    const pending = current.pending;
    if (pending === null || pending.shown >= pending.segments.length) return false;
    const target = pending.segments.length;
    const replyId = pending.replyMessageId ?? pending.executionId ?? 'pending';
    requestReveal(current, pending, target, `advanceAll:${replyId}:${target}`, () => {
      if (state.current !== current || state.current.pending !== pending) return;
      // 保持点击时的目标：等待期间新到的句段留作后续「继续」，不一次多放。
      const shown = Math.min(target, pending.segments.length);
      if (shown <= pending.shown) return;
      revealThrough(ctx, pending, shown);
      const record = syntheticReplyRecord(pending, nextMessageSequence([...state.current.messages.values()].map(item => item.record)));
      const effective: MessageView = { ...record, status: 'generating' };
      const row = lastRowOf(rowsForMessage(effective, pending.segments.slice(0, shown), rowIds.current!.id));
      if (row) state.current.current = row;
      if (pending.terminal !== null && shown >= pending.segments.length) mergeTerminalReply(ctx);
      emit({ reason: 'segment', row: row ?? undefined, skipped: true });
    });
    return true;
  }, [emit, requestReveal]);

  const requestScene = useCallback((messageId: string, mode: SceneLayerMode, options?: { prompt?: string; negativePrompt?: string }): void => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow || !state.current.sceneImagesAvailable) return;
    const requests = state.current.sceneRequests;
    if (requests.has(messageId) || [...state.current.scenes.values()].some(task => task.messageId === messageId
      && ['queued', 'planning', 'generating'].includes(task.status))) return;
    const customPrompt = options?.prompt?.trim();
    requests.add(messageId);
    state.current.sceneRequestErrors.delete(messageId);
    emit({ reason: 'ready' });
    const generation = state.current.generation;
    void api<{ task: SceneTaskView; duplicate: boolean }>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages/${encodeURIComponent(messageId)}/scene-images`, {
      method: 'POST',
      body: {
        idempotencyKey: makeUuid(),
        layerMode: mode,
        ...(customPrompt ? { prompt: customPrompt } : {}),
        ...(options?.negativePrompt === undefined ? {} : { negativePrompt: options.negativePrompt.trim() }),
      }
    }).then(result => {
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      rememberScene(state.current, result.task);
      emit({ reason: 'scene' });
    }).catch(error => {
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      const message = errorText(error);
      const code = error instanceof ApiError ? error.code : undefined;
      state.current.sceneRequestErrors.set(messageId, { reason: message, mode, ...(code ? { code } : {}) });
      emit({ reason: 'error', message });
    }).finally(() => {
      requests.delete(messageId);
      if (state.current.generation === generation) emit({ reason: 'ready' });
    });
  }, [emit]);

  const selectWindow = useCallback((nextWindowId: string) => {
    if (nextWindowId === state.current.windowId) return;
    setWindowId(nextWindowId);
  }, []);

  const loadOlder = useCallback(async (): Promise<boolean> => {
    const current = state.current;
    const before = current.nextBefore;
    const targetRole = roleRef.current;
    const targetWindow = current.windowId;
    const generation = current.generation;
    if (before === null || current.loadingOlder || !targetRole || !targetWindow) return false;
    current.loadingOlder = true;
    emit({ reason: 'ready' });
    try {
      const page = await api<MessagePageView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages?before=${before}&limit=${LIMIT}`);
      if (state.current.generation !== generation || roleRef.current !== targetRole) return false;
      const grouped = groupSegments(page.segments);
      for (const message of page.items) {
        mergeMessageIntoState(state.current, message, grouped.get(message.messageId) ?? []);
      }
      for (const task of page.sceneImages ?? []) rememberScene(state.current, task);
      state.current.nextBefore = page.nextBefore;
      return true;
    } catch (error) {
      if (state.current.generation === generation && roleRef.current === targetRole) {
        emit({ reason: 'error', message: errorText(error) });
      }
      return false;
    } finally {
      if (state.current.generation === generation && roleRef.current === targetRole) {
        state.current.loadingOlder = false;
        emit({ reason: 'ready' });
      }
    }
  }, [emit]);

  const loadPhoneHistory = useCallback(async (): Promise<void> => {
    const current = state.current;
    const role = roleRef.current;
    const windowId = current.windowId;
    const before = current.phoneBefore;
    if (!role || !windowId || current.phoneLoading || before === null) return;
    current.phoneLoading = true;
    emit({ reason: 'history', channel: 'phone' });
    try {
      const page = await api<MessagePageView>(`/v1/roles/${encodeURIComponent(role)}/windows/${encodeURIComponent(windowId)}/messages?channel=phone&limit=${LIMIT}${before === undefined ? '' : `&before=${before}`}`);
      if (state.current !== current) return;
      for (const message of page.items) {
        if (!current.locallyDeletedMessageIds.has(message.messageId) && message.status !== 'generating') {
          current.historyEntries.set(message.messageId, { record: message, segments: [] });
        }
      }
      current.phoneBefore = page.nextBefore;
    } catch (error) {
      if (state.current === current) current.phoneError = errorText(error);
    } finally {
      if (state.current === current) {
        current.phoneLoading = false;
        emit({ reason: 'history', channel: 'phone' });
      }
    }
  }, [emit]);

  const loadHistory = useCallback(async () => {
    const current = state.current;
    const targetRole = roleRef.current;
    const targetWindow = current.windowId;
    const generation = current.generation;
    if (!targetRole || !targetWindow || current.historyLoading || current.historyBefore === null) return;
    const controller = new AbortController();
    historyRequest.current = controller;
    current.historyLoading = true;
    current.historyError = '';
    emit({ reason: 'history' });
    try {
      while (current.historyBefore !== null) {
        const before: number = current.historyBefore;
        const page: MessagePageView = await api<MessagePageView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages?channel=scene&before=${before}&limit=${LIMIT}`, { signal: controller.signal });
        if (controller.signal.aborted || state.current.generation !== generation || roleRef.current !== targetRole) return;
        if (page.nextBefore !== null && page.nextBefore >= before) throw new Error('历史分页游标没有向前推进');
        const grouped = groupSegments(page.segments);
        for (const message of page.items) {
          current.historyEntries.set(message.messageId, { record: message, segments: grouped.get(message.messageId) ?? [] });
        }
        for (const task of page.sceneImages ?? []) rememberScene(current, task);
        current.historyBefore = page.nextBefore;
        emit({ reason: 'history' });
      }
    } catch (error) {
      if (!controller.signal.aborted && state.current.generation === generation) current.historyError = errorText(error);
    } finally {
      if (historyRequest.current === controller) {
        historyRequest.current = null;
        if (state.current.generation === generation) {
          current.historyLoading = false;
          emit({ reason: 'history' });
        }
      }
    }
  }, [emit]);

  const cancelHistory = useCallback(() => {
    const controller = historyRequest.current;
    if (!controller) return;
    historyRequest.current = null;
    controller.abort();
    state.current.historyLoading = false;
    emit({ reason: 'history' });
  }, [emit]);

  /**
   * DL-208：可靠快照补齐。动态页答复后，本窗口可能只收到回复侧事件，
   * 用户消息需要从同一消息分页补齐；按消息编号去重，重复调用保持幂等。
   */
  const refreshMessages = useCallback(async (): Promise<void> => {
    const targetRole = roleRef.current;
    const current = state.current;
    const targetWindow = current.windowId;
    if (!targetRole || !targetWindow) return;
    const generation = current.generation;
    try {
      const page = await api<MessagePageView>(windowSnapshotPath(targetRole, targetWindow, ctx.clientId));
      if (state.current.generation !== generation || roleRef.current !== targetRole || state.current.windowId !== targetWindow) return;
      const grouped = groupSegments(page.segments);
      const serverDeleted = new Set(page.latestTurn?.deletedMessageIds ?? []);
      let changed = false;
      for (const message of page.items) {
        const existing = state.current.messages.get(message.messageId);
        if (existing && (message.channel !== 'phone' || existing.record.status === message.status)) continue;
        if (state.current.pending?.replyMessageId === message.messageId && message.channel === 'phone' && message.status !== 'generating') {
          state.current.pending = null;
        }
        if (state.current.locallyDeletedMessageIds.has(message.messageId) || serverDeleted.has(message.messageId)) continue;
        state.current.messages.set(message.messageId, { record: message, segments: grouped.get(message.messageId) ?? [] });
        changed = true;
      }
      if (page.latestTurn !== undefined) {
        state.current.latestTurn = page.latestTurn ?? null;
        changed = true;
      }
      // DL-203：增量补读同步恢复失败续写入口，不覆盖草稿、舞台与在途执行。
      changed = applyStoryRetryProjection(state.current, page.storyRetry) || changed;
      for (const task of page.sceneImages ?? []) rememberScene(state.current, task);
      if (changed) emit({ reason: 'ready' });
    } catch {
      // 断开时保留现有快照；下一次轮询或用户重试会再读取。
    }
  }, [emit]);
  // DL-204：SSE 收到别处的轮次改写时，由事件层通过同一快照补齐 latestTurn。
  ctx.refresh = () => { void refreshMessages(); };

  /**
   * DL-204：编辑最后一轮单条用户消息的文字。不自动触发重新生成；
   * 成功后就地更新本地正文，并补读一次能力投影（服务端接入后校准）。
   */
  const editMessage = useCallback(async (messageId: string, content: string): Promise<string | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return '当前对话窗口暂不可用。';
    if (content.trim().length === 0) return '消息内容不能为空。';
    try {
      const result = await api<EditLatestMessageView>(
        `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages/${encodeURIComponent(messageId)}`,
        { method: 'PATCH', body: { content } }
      );
      if (roleRef.current !== targetRole || state.current.windowId !== targetWindow) return null;
      const entry = state.current.messages.get(messageId);
      if (entry) entry.record = { ...entry.record, content: result.message.content, updatedAt: result.message.updatedAt };
      const history = state.current.historyEntries.get(messageId);
      if (history) history.record = { ...history.record, content: result.message.content, updatedAt: result.message.updatedAt };
      if (state.current.current?.messageId === messageId) state.current.current = null;
      emit({ reason: 'ready' });
      void refreshMessages();
      return null;
    } catch (error) {
      return latestTurnErrorText(error);
    }
  }, [emit, refreshMessages]);

  /**
   * DL-204：软删除最后一轮的一条消息。用户消息与助手回复各自独立；
   * 本地移除后补读快照。调用方负责先停掉失效演出与音频。
   */
  const deleteMessage = useCallback(async (messageId: string): Promise<string | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return '当前对话窗口暂不可用。';
    try {
      await api<DeleteLatestMessageView>(
        `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages/${encodeURIComponent(messageId)}`,
        { method: 'DELETE' }
      );
      if (roleRef.current !== targetRole || state.current.windowId !== targetWindow) return null;
      state.current.locallyDeletedMessageIds.add(messageId);
      state.current.messages.delete(messageId);
      state.current.historyEntries.delete(messageId);
      for (const [taskId, task] of state.current.scenes) {
        if (task.messageId === messageId) state.current.scenes.delete(taskId);
      }
      state.current.sceneRequests.delete(messageId);
      state.current.sceneRequestErrors.delete(messageId);
      state.current.extraSegments.delete(messageId);
      if (state.current.failedReply?.messageId === messageId) state.current.failedReply = null;
      if (state.current.current?.messageId === messageId) state.current.current = null;
      emit({ reason: 'ready' });
      void refreshMessages();
      return null;
    } catch (error) {
      return latestTurnErrorText(error);
    }
  }, [emit, refreshMessages]);

  /**
   * DL-204：按回复消息编号重新生成整轮。端点与响应仍在服务端接入中；
   * 成功后重读窗口快照，让新执行与旧回复的去留以服务端为准。
   */
  const regenerateMessage = useCallback(async (messageId: string): Promise<string | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return '当前对话窗口暂不可用。';
    try {
      await api<RegenerateMessageView>(
        `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/messages/${encodeURIComponent(messageId)}/regenerate`,
        { method: 'POST' }
      );
      if (roleRef.current !== targetRole || state.current.windowId !== targetWindow) return null;
      state.current.error = '';
      state.current.failedReply = null;
      // 原回复在重新生成期间由服务端收起；先本地隐藏，避免重读快照前短暂显示两条。
      state.current.locallyDeletedMessageIds.add(messageId);
      state.current.messages.delete(messageId);
      if (state.current.current?.messageId === messageId) state.current.current = null;
      emit({ reason: 'ready' });
      setReloadToken(value => value + 1);
      return null;
    } catch (error) {
      return latestTurnErrorText(error);
    }
  }, [emit]);

  /** DL-235：手动切换或锁定当前窗口的角色卡阶段。 */
  const saveWindowStage = useCallback(async (
    stageId: string,
    stageLocked: boolean,
    expectedVersion?: number
  ): Promise<WindowSceneStateView | null> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return null;
    const generation = state.current.generation;
    const result = await api<WindowSceneStateView>(
      `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/stage`,
      {
        method: 'PUT',
        body: {
          stageId,
          stageLocked,
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
        },
      }
    );
    if (state.current.generation !== generation || roleRef.current !== targetRole
      || state.current.windowId !== targetWindow) return null;
    state.current.sceneStateRevision += 1;
    emit({ reason: 'ready' });
    return result;
  }, [emit]);

  /** DL-235：在首条真实用户消息前设置或切换当前窗口开场白（原地替换，不清空消息也不重连 SSE）。 */
  const putOpeningGreeting = useCallback(async (input: {
    greetingId?: string;
    content?: string;
    stageId?: string;
  }): Promise<boolean> => {
    const targetRole = roleRef.current;
    const targetWindow = state.current.windowId;
    if (!targetRole || !targetWindow) return false;
    const generation = state.current.generation;
    const result = await api<{
      message: MessageView;
      segments?: SegmentView[];
      sceneState: WindowSceneStateView;
    }>(
      `/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(targetWindow)}/opening-greeting`,
      { method: 'PUT', body: input }
    );
    if (state.current.generation !== generation || roleRef.current !== targetRole
      || state.current.windowId !== targetWindow) return false;

    for (const [id, entry] of [...state.current.messages.entries()]) {
      if (entry.record.sender === 'assistant' && entry.record.isOpening === true) {
        state.current.messages.delete(id);
        state.current.locallyDeletedMessageIds.add(id);
      }
    }
    for (const [id, entry] of [...state.current.historyEntries.entries()]) {
      if (entry.record.sender === 'assistant' && entry.record.isOpening === true) {
        state.current.historyEntries.delete(id);
      }
    }
    if (result.message) {
      const openingRecord: MessageView = { ...result.message, isOpening: true };
      const openingSegments = Array.isArray(result.segments) ? result.segments : [];
      state.current.locallyDeletedMessageIds.delete(result.message.messageId);
      state.current.messages.set(result.message.messageId, {
        record: openingRecord,
        segments: openingSegments,
      });
      state.current.historyEntries.set(result.message.messageId, {
        record: openingRecord,
        segments: openingSegments,
      });
    }
    state.current.sceneStateRevision += 1;
    emit({ reason: 'ready' });
    return Boolean(result.message);
  }, [emit]);


  const ensureVisible = useCallback(async (rowId: number): Promise<boolean> => {
    const generation = state.current.generation;
    const targetRole = roleRef.current;
    const target = build().historyMessages.find(row => row.id === rowId);
    if (!target) return false;
    while (!state.current.messages.has(target.messageId)) {
      if (state.current.generation !== generation || roleRef.current !== targetRole) return false;
      if (!await loadOlder()) return false;
    }
    return true;
  }, [build, loadOlder]);

  const locateMessage = useCallback(async (messageId: string): Promise<PerfRow | null> => {
    const current = state.current;
    const targetRole = roleRef.current;
    const loaded = current.messages.get(messageId) ?? current.historyEntries.get(messageId);
    if (loaded?.record.channel === 'phone') {
      return build().phoneMessages?.find(row => row.messageId === messageId) ?? null;
    }
    if (!loaded && targetRole && current.windowId) {
      try {
        const detail = await api<MessageDetailView>(`/v1/roles/${encodeURIComponent(targetRole)}/windows/${encodeURIComponent(current.windowId)}/messages/${encodeURIComponent(messageId)}`);
        if (state.current !== current) return null;
        if (detail.message.channel === 'phone') {
          current.historyEntries.set(messageId, { record: detail.message, segments: [] });
          emit({ reason: 'history', channel: 'phone' });
          return build().phoneMessages?.find(row => row.messageId === messageId) ?? null;
        }
        // 来信流可先于当前窗口事件到达。新消息直接并入，旧消息仍逐页回溯以保留上下文。
        if (detail.message.messageId === messageId && detail.message.windowId === current.windowId &&
            detail.message.status === 'completed' &&
            [...current.messages.values()].every(entry => entry.record.sequence < detail.message.sequence)) {
          mergeMessageIntoState(current, detail.message, detail.segments ?? []);
          emit({ reason: 'ready' });
        }
      } catch {
        // 旧服务端的单条接口不可用时仍可按历史分页定位。
      }
    }
    while (!current.messages.has(messageId)) {
      if (state.current !== current || roleRef.current !== targetRole) return null;
      if (!await loadOlder()) return null;
    }
    if (state.current !== current || roleRef.current !== targetRole) return null;
    return build().messages.find(row => row.messageId === messageId) ?? null;
  }, [build, emit, loadOlder]);

  const retry = useCallback(() => {
    if (state.current.windowId && !state.current.resetting && !state.current.loadError && !state.current.loading && roleRef.current) {
      subscribeEvents(ctx, roleRef.current, state.current.windowId);
      return;
    }
    if (windows.length === 0) setWindowsToken(value => value + 1);
    else setReloadToken(value => value + 1);
  }, [windows.length]);

  const noteTyping = useCallback(() => typing.current?.input(), []);
  const audioStarted = useCallback((row: PerfRow) => ctx.presentation?.audioStarted(row), [ctx]);
  const canAutoPlay = useCallback((row: PerfRow) => ctx.presentation?.canAutoPlay(row) ?? true, [ctx]);
  return { snapshot, windows, windowId, selectWindow, retry, send, storyContinue, retryStoryContinue, updateWindowSettings, retryWaiting, retryFailedReply, clearRejection, advance, advanceAll, audioStarted, canAutoPlay, requestScene, noteTyping, loadOlder, loadPhoneHistory, loadHistory, cancelHistory, ensureVisible, locateMessage, refreshMessages, editMessage, deleteMessage, regenerateMessage, sceneStateRevision: snapshot?.sceneStateRevision ?? 0, loadSceneState, saveSceneState, resetSceneState, saveWindowStage, putOpeningGreeting };
}
