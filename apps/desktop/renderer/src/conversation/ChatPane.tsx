import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Button, Icon, IconButton, useMotionPolicy } from '../ui';
import { errorDescriptions } from '../lib/error-descriptions';
import { VoiceWave } from '../ui/voice-wave';
import { dayKey, dateLabel } from './history';
import type { PerfRow } from './history';
import type { PerfScene } from './performance';
import { ReplyContent } from './ReplyContent';
import { sceneFeedback, sceneFeedbackPhase, sceneForEachReply, scenePendingLabel } from './window-model';
import { syncMessageFeather } from './message-scroll';
import type { SceneLayerMode } from './performance';
import type { ConversationSnapshot } from './use-window-session';
import { shouldAdvanceFromClick, shouldAdvanceFromKey } from './advance';
import { canOfferStoryContinue, storyFailureText, storySubmissionText, storyWaitText } from './story-continue';
import '../styles/conversation-feedback.css';
import { PhotoDevelopment } from '../ui/photo-development';

function timeLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

function dateCaption(key: string): string {
  return `${key === dayKey(Date.now()) ? '今天 · ' : ''}${dateLabel(key)}`;
}

export type DialogueLocation = { rowId: number; sequence: number; fromHistory: boolean };

export function ChatPane({
  snapshot,
  pendingVoiceId,
  playingId,
  follow,
  hasNew,
  liveRowId,
  location,
  dateNotice,
  requestDraftFocus,
  awaitingReplyIds,
  replyTarget,
  onReplyTarget,
  initialDraft,
  onDraftChange,
  recoveredDraft,
  onRecoveredDraftApplied,
  clearDraft,
  onClearDraftApplied,
  onDraftFocusHandled,
  onScrollFollow,
  onLatest,
  onSend,
  onStoryContinue,
  onTyping,
  onLoadOlder,
  onAdvance,
  onAdvanceAll,
  onSpeaker,
  onGenerateScene,
  onRetryScene,
  onRegenerateScene,
  onOpenScene,
  activeSceneMessageId = null,
  precheckingSceneIds,
  waitReason,
  roleStopped,
  resuming,
  voiceUnavailable,
  onResumeRole,
  onConfigureModel,
  onRetryWaiting,
  onRetryFailedReply,
  onRetryStoryContinue,
  onEditMessage,
  onDeleteMessage,
  onRegenerateMessage,
  replySettled,
  onDismissReplySettled,
}: {
  snapshot: ConversationSnapshot;
  pendingVoiceId: number | null;
  playingId: number | null;
  follow: boolean;
  hasNew: boolean;
  liveRowId: number | null;
  location: DialogueLocation | null;
  dateNotice: string | null;
  requestDraftFocus: number;
  /** DL-208：当前窗口由 task API 投影的真实助手提问锚点。 */
  awaitingReplyIds: ReadonlySet<string>;
  /** 已选中的动态提问；发送时沿原路径携带 replyToMessageId。 */
  replyTarget: string | null;
  onReplyTarget: (messageId: string | null) => void;
  initialDraft: string;
  onDraftChange: (value: string) => void;
  recoveredDraft: { value: string; sequence: number } | null;
  onRecoveredDraftApplied: () => void;
  /** 快照确认原提交已入库且草稿未被编辑：清空输入区（283 §9 R02）。 */
  clearDraft: number | null;
  /** 清空信号已消费：父页面据此丢弃它，切回窗口时不重放（283 §10 R02）。 */
  onClearDraftApplied: () => void;
  onDraftFocusHandled: () => void;
  onScrollFollow: (follow: boolean) => void;
  onLatest: () => void;
  onSend: (text: string) => boolean;
  /** 空输入时推进一次故事续写；不产生用户消息。 */
  onStoryContinue: () => boolean;
  onTyping: () => void;
  onLoadOlder: () => void;
  onAdvance: () => void;
  onAdvanceAll?: () => void;
  onSpeaker: (row: PerfRow) => void;
  onGenerateScene: (messageId: string) => void;
  onRetryScene: (messageId: string, mode: SceneLayerMode) => void;
  /** 已有成图时重画：沿用该图原有图层，并在生成期间保留旧图。 */
  onRegenerateScene: (scene: PerfScene) => void;
  onOpenScene: (scene: PerfScene) => void;
  /** 当前已在左侧舞台展示的过场图所属消息编号，供查看/收起状态切换。 */
  activeSceneMessageId?: string | null;
  /** 正在读取可用图层的消息集合，便于展示预检阶段文案。 */
  precheckingSceneIds?: ReadonlySet<string>;
  /** 已收下但未安排回复的原因；显示等待原因与恢复入口。 */
  waitReason: string | null;
  /** 页面已知角色处于停止状态；发送被拒绝时也会进入同一恢复入口。 */
  roleStopped: boolean;
  resuming: boolean;
  voiceUnavailable: boolean;
  onResumeRole: () => void;
  onConfigureModel: () => void;
  onRetryWaiting: () => void;
  onRetryFailedReply: () => void;
  /** DL-203：按同一失败意图编号原位重试故事续写。 */
  onRetryStoryContinue: () => void;
  /** DL-204：保存最后一轮用户消息的新文字，返回是否成功。 */
  onEditMessage: (messageId: string, content: string) => Promise<boolean>;
  /** DL-204：删除最后一轮的指定消息，返回是否成功。 */
  onDeleteMessage: (messageId: string) => Promise<boolean>;
  /** DL-204：重新生成整轮助手回复，返回是否成功。 */
  onRegenerateMessage: (messageId: string) => Promise<boolean>;
  /** DL-208：另一处已结算当前提问；保留草稿并提示，下一次发送才作为普通消息。 */
  replySettled: boolean;
  onDismissReplySettled: () => void;
}) {
  const policy = useMotionPolicy();
  const scroller = useRef<HTMLDivElement>(null);
  const draft = useRef<HTMLTextAreaElement>(null);
  const rows = useRef(new Map<number, HTMLElement>());
  const composing = useRef(false);
  const focusAdvance = useRef(false);
  const olderAnchor = useRef<{ height: number; top: number } | null>(null);
  const placedLocation = useRef<DialogueLocation | null>(null);
  const locationScroll = useRef<number | null>(null);
  const [draftValue, setDraftValue] = useState(initialDraft);
  const recoveredSequence = useRef(0);
  const confirmedSequence = useRef(0);
  const followRef = useRef(follow);
  followRef.current = follow;
  const advancing = snapshot.activeId !== null;
  // 选中的动态提问仍须属于当前窗口；父层已按窗口投影，这里只做发送前一致性检查。
  const replyingToTask = replyTarget !== null && awaitingReplyIds.has(replyTarget);
  const latestTurn = snapshot.latestTurn;
  // DL-204：最后一轮的行内编辑与进行中的删除/重生成。
  const [editing, setEditing] = useState<{ messageId: string; value: string; busy: boolean } | null>(null);
  const [operationBusy, setOperationBusy] = useState<string | null>(null);
  const editComposing = useRef(false);

  useEffect(() => {
    if (!recoveredDraft || recoveredDraft.sequence <= recoveredSequence.current) return;
    recoveredSequence.current = recoveredDraft.sequence;
    setDraftValue(recoveredDraft.value);
    onRecoveredDraftApplied();
  }, [recoveredDraft, onRecoveredDraftApplied]);

  useEffect(() => {
    if (!clearDraft || clearDraft <= confirmedSequence.current) return;
    confirmedSequence.current = clearDraft;
    setDraftValue('');
    window.requestAnimationFrame(() => {
      if (draft.current) resizeDraft(draft.current);
    });
    onClearDraftApplied();
  }, [clearDraft, onClearDraftApplied]);

  const scenesByReply = sceneForEachReply(snapshot.scenes);
  const lastOfRound = new Map<string, number>();
  for (const row of snapshot.messages) lastOfRound.set(row.messageId, row.id);

  useLayoutEffect(() => {
    if (olderAnchor.current && !snapshot.loadingOlder && scroller.current) {
      scroller.current.scrollTop = olderAnchor.current.top + scroller.current.scrollHeight - olderAnchor.current.height;
      olderAnchor.current = null;
      return;
    }
    if (followRef.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [snapshot.messages, snapshot.loadingOlder, follow]);

  useLayoutEffect(() => {
    if (!focusAdvance.current) return;
    focusAdvance.current = false;
    // 发送后把焦点交给消息区：按 Enter 继续下一句，不再依赖底部按钮。
    scroller.current?.focus({ preventScroll: true });
  });

  useLayoutEffect(() => {
    if (!location || placedLocation.current === location) return;
    const element = rows.current.get(location.rowId);
    const host = scroller.current;
    if (!element || !host) return;
    placedLocation.current = location;
    const previousTop = host.scrollTop;
    const top = element.getBoundingClientRect().top - host.getBoundingClientRect().top + previousTop - 18;
    // 定位落位的滚动事件不应把阅读位置切回实时跟随。
    olderAnchor.current = null;
    host.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
    locationScroll.current = host.scrollTop === previousTop ? null : host.scrollTop;
    element.focus({ preventScroll: true });
  }, [location, snapshot.messages]);

  useEffect(() => {
    if (requestDraftFocus <= 0) return;
    draft.current?.focus({ preventScroll: true });
    onDraftFocusHandled();
  }, [requestDraftFocus, onDraftFocusHandled]);

  useLayoutEffect(() => {
    if (scroller.current) syncMessageFeather(scroller.current);
  }, [snapshot.messages, snapshot.loadingOlder, follow, location]);

  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    syncMessageFeather(element);
    const placedTop = locationScroll.current;
    locationScroll.current = null;
    if (placedTop !== null && element.scrollTop === placedTop) return;
    const next = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    onScrollFollow(next);
  };

  const resizeDraft = (element: HTMLTextAreaElement) => {
    element.style.height = '';
    const { minHeight, maxHeight } = getComputedStyle(element);
    const height = Math.max(Number.parseFloat(minHeight), element.scrollHeight);
    element.style.height = `${Math.min(Number.parseFloat(maxHeight), height)}px`;
  };

  const send = () => {
    const value = draftValue.trim();
    if (!value || composing.current || advancing) return;
    if (!onSend(value)) return;
    setDraftValue('');
    onDraftChange('');
    if (draft.current) resizeDraft(draft.current);
    focusAdvance.current = true;
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    send();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) send();
    }
  };

  /** 编辑最后一轮用户消息：定位到消息末端并聚焦输入框。 */
  const beginEdit = (messageId: string, text: string) => {
    setEditing({ messageId, value: text, busy: false });
    setOperationBusy(null);
    window.requestAnimationFrame(() => {
      const article = [...rows.current.values()].find(element => element.dataset.messageId === messageId);
      article?.scrollIntoView({ block: 'nearest' });
      document.getElementById(`dialogue-edit-${messageId}`)?.focus({ preventScroll: true });
    });
  };

  const cancelEdit = () => setEditing(null);

  const onEditChange = (value: string) => {
    setEditing(current => current === null ? current : { ...current, value });
  };

  const commitEdit = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    const current = editing;
    if (current === null || current.busy) return;
    const value = current.value.trim();
    if (!value) return;
    setEditing({ ...current, busy: true });
    const saved = await onEditMessage(current.messageId, value);
    setEditing(latest => saved ? null : latest === null ? null : { ...latest, busy: false });
  };

  const onEditKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !editComposing.current && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) void commitEdit(event);
    }
  };

  /** 删除/重生成互斥，避免同一轮重复提交；成功后行由快照更新移除或重载。 */
  const runOperation = async (messageId: string, action: () => Promise<boolean>) => {
    if (operationBusy !== null) return;
    setOperationBusy(messageId);
    if (editing?.messageId === messageId) setEditing(null);
    try {
      await action();
    } finally {
      setOperationBusy(null);
    }
  };

  const submission = snapshot.submission;
  const firstReplyText = submission?.kind === 'retry'
    ? submission.awaitingReceipt ? '正在请求重新回复…' : '正在重新生成回复…'
    : submission?.kind === 'story'
      ? storySubmissionText(submission.awaitingReceipt)
      : submission?.kind === 'send'
        ? submission.awaitingReceipt ? '正在发送消息…' : '消息已接收，正在组织回复…'
        : '正在组织回复…';
  // 请求回执与首句等待分开，已展示的回复继续使用逐句反馈。
  const waitingText = !advancing
    ? null
    : snapshot.awaiting || !snapshot.current
      ? snapshot.pendingReceipt ? `${snapshot.pendingReceipt} 正在整理回复…` : firstReplyText
      : !snapshot.canAdvance
        ? '下一句还在准备…'
        : null;

  /** 点击对话栏（消息区或底部推进区）推进下一段；不吞掉按钮、链接、输入与选中文字的操作。 */
  const advanceFromClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!snapshot.canAdvance) return;
    const selection = window.getSelection();
    const hasSelection = selection !== null && !selection.isCollapsed;
    if (!shouldAdvanceFromClick(event.target, hasSelection)) return;
    onAdvance();
  };

  /** 焦点在消息区时，Enter 或空格推进下一段。 */
  const advanceFromKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!snapshot.canAdvance) return;
    if (!shouldAdvanceFromKey(event.key, event.target, event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    onAdvance();
  };

  let lastDay = '';
  // 已停止、等待恢复或发送被拒绝都提供同一处恢复入口（283 §4 R07）。
  const stoppedNotice = roleStopped || waitReason === 'ROLE_STOPPED' || snapshot.roleRejected;
  const storyWaiting = snapshot.waitKind === 'story' && waitReason !== null;
  // 输入为空、故事模式且开启自动推进时才提供一次「推进故事」；有草稿走普通发送。
  const storyContinueAvailable = canOfferStoryContinue({
    dialogueMode: snapshot.dialogueMode,
    storyAutoContinue: snapshot.storyAutoContinue,
    draft: draftValue,
    busy: advancing || waitReason !== null || snapshot.roleRejected || replyingToTask || snapshot.storyRetry !== null
  });
  const replyError = snapshot.failedReply && errorDescriptions.get(snapshot.failedReply.errorCode);
  return <div className="dialogue-chat" data-can-advance={snapshot.canAdvance ? 'true' : undefined} onClick={advanceFromClick}>
    <div className="dialogue-messages-wrap">
    <div className="dialogue-messages" ref={scroller} onScroll={onScroll}
      onKeyDown={advanceFromKey}
      role="log" aria-live="off" tabIndex={0}
      data-can-advance={snapshot.canAdvance ? 'true' : undefined}
      aria-keyshortcuts={snapshot.canAdvance ? 'Enter Space' : undefined}
      aria-label={snapshot.canAdvance ? '对话记录，可上下滚动；点击消息、立绘或按空格 / Enter 继续下一句' : '对话记录，可上下滚动'}>
      {snapshot.hasOlder && <button type="button" className="dialogue-scene-chip" disabled={snapshot.loadingOlder} onClick={() => {
        if (scroller.current) olderAnchor.current = { height: scroller.current.scrollHeight, top: scroller.current.scrollTop };
        onScrollFollow(false);
        onLoadOlder();
      }}>{snapshot.loadingOlder ? '正在读取…' : '读取更早的消息'}</button>}
      {!snapshot.messages.length && !snapshot.loadingOlder && !waitingText &&
        <p className="dialogue-messages-empty">{stoppedNotice ? '恢复活动后，就能在这里聊聊天。' : '还没有对话，写一句开头慢慢说。'}</p>}
      {snapshot.messages.map((row) => {
        const key = dayKey(row.createdAt);
        const divider = key !== lastDay;
        lastDay = key;
        const isLive = liveRowId === row.id;
        const awaitingReply = row.role === 'assistant' && lastOfRound.get(row.messageId) === row.id
          && awaitingReplyIds.has(row.messageId);
        const replying = awaitingReply && replyTarget === row.messageId;
        const atEnd = row.role === 'assistant' && lastOfRound.get(row.messageId) === row.id && snapshot.activeId !== row.messageId && snapshot.availableRounds.has(row.messageId);
        const scene = atEnd ? scenesByReply.get(row.messageId) : undefined;
        const feedback = sceneFeedback(snapshot.scenes, snapshot.sceneRequests, snapshot.sceneRequestErrors, row.messageId);
        const prechecking = atEnd && Boolean(precheckingSceneIds?.has(row.messageId));
        const pendingPhase = prechecking ? 'prechecking' : sceneFeedbackPhase(snapshot.scenes, snapshot.sceneRequests, row.messageId);
        const pending = atEnd && (prechecking || feedback.pending);
        const failure = atEnd ? feedback.error : null;
        const canDraw = atEnd && snapshot.sceneImagesAvailable && !!row.segmentId;
        const needsImageConfig = failure?.code === 'SCENE_IMAGE_NOT_CONFIGURED' || failure?.code === 'IMAGE_SERVICE_DISABLED';
        // DL-204：文字操作只对当前窗口最后一轮开放；较早轮次无 capability 项即为只读。
        const operation = latestTurn?.operations.get(row.messageId) ?? null;
        const userTools = row.role === 'user' && operation !== null
          && (operation.canEdit || operation.canDelete) && editing?.messageId !== row.messageId
          ? operation : null;
        const assistantTools = row.role === 'assistant' && lastOfRound.get(row.messageId) === row.id
          && operation !== null && (operation.canDelete || operation.canRegenerate)
          ? operation : null;
        const editor = editing?.messageId === row.messageId ? editing : null;
        // 回复末尾统一用小图标承载生成、查看/收起与重画，并按真实阶段展示进度（DL-228）。
        const succeeded = scene?.status === 'succeeded' ? scene : null;
        const sceneLabel = succeeded?.mode === 'background' ? '背景图' : '人物场景图';
        const viewingScene = succeeded !== null && activeSceneMessageId === succeeded.messageId;
        let sceneControl: ReactNode = null;
        if (succeeded || pending || failure || canDraw) sceneControl = <>
          {succeeded && <IconButton className="dialogue-scene-tool" icon="image"
            label={viewingScene ? `收起${sceneLabel}` : `查看${sceneLabel}`}
            aria-pressed={viewingScene}
            onClick={() => onOpenScene(succeeded)} />}
          {/* 生成中保留重画入口并置为忙碌，既拦截重复提交又不丢焦点；旧图仍可查看，并在下方显示真实阶段进度。 */}
          {succeeded && <IconButton className="dialogue-scene-tool" icon="refresh" label="重新生成过场图" busy={pending} onClick={() => onRegenerateScene(succeeded)} />}
          {pending && pendingPhase ? <span className="dialogue-scene-pending" data-phase={pendingPhase} role="status"><span className="spinner" aria-hidden="true" />{scenePendingLabel(pendingPhase)}</span> : null}
          {failure ? <PhotoDevelopment state="failed" reason={failure.reason}
            actionLabel={needsImageConfig ? '去生图设置' : undefined}
            onAction={needsImageConfig ? onConfigureModel : undefined}
            onRetry={!succeeded && !needsImageConfig && canDraw ? () => onRetryScene(row.messageId, failure.mode) : undefined} />
            : !succeeded && !pending && canDraw ? <IconButton className="dialogue-scene-tool" icon="image" label="生成过场图"
              data-history-generate={row.messageId !== snapshot.latestSceneTarget || undefined} onClick={() => onGenerateScene(row.messageId)} /> : null}
        </>;
        const located = location?.rowId === row.id ? location : null;
        const parts: ReactNode[] = [];
        if (row.action) {
          parts.push(<div key={`action-${row.id}`} className="dialogue-direction" data-story={snapshot.dialogueMode === 'story' || undefined} data-reveal={isLive ? '' : undefined}>
            <span className="cue-line" aria-hidden="true" />
            <span className="sr-only">{snapshot.dialogueMode === 'story' ? '旁白：' : '动作：'}</span><span className="cue-text">{row.action}</span>
          </div>);
        } else {
          const voiceState = playingId === row.id ? 'playing' : pendingVoiceId === row.id ? 'synthesizing' : null;
          const voiceAction = voiceState === 'playing' ? '停止播放这句' : voiceState === 'synthesizing' ? '合成中，可取消' : '播放这句';
          parts.push(<div key={`speech-${row.id}`} className="dialogue-speech" data-live={isLive ? '' : undefined}>
            {editor ? <form className="dialogue-message-edit" onSubmit={event => void commitEdit(event)}>
              <label className="sr-only" htmlFor={`dialogue-edit-${row.messageId}`}>编辑消息</label>
              <textarea id={`dialogue-edit-${row.messageId}`} rows={2} maxLength={2000}
                value={editor.value} disabled={editor.busy}
                onChange={event => onEditChange(event.target.value)}
                onCompositionStart={() => { editComposing.current = true; }}
                onCompositionEnd={() => { editComposing.current = false; }}
                onKeyDown={onEditKeyDown} />
              <div className="dialogue-message-edit-actions">
                <button type="button" className="dialogue-scene-chip" onClick={cancelEdit}>取消</button>
                <button type="submit" className="dialogue-scene-chip" disabled={editor.busy || !editor.value.trim()}>
                  {editor.busy ? '保存中…' : '保存'}
                </button>
              </div>
            </form> : <div className="dialogue-bubble"><ReplyContent row={row} story={snapshot.dialogueMode === 'story'} /></div>}
            {row.role === 'assistant' && !row.format && row.segmentId && <button type="button" className="dialogue-speaker" aria-label={`${voiceAction}：${row.text.slice(0, 28)}`} title={voiceUnavailable ? '尚未配置音色' : voiceAction}
              aria-disabled={voiceUnavailable || undefined}
              aria-busy={voiceState === 'synthesizing' || undefined} data-playing={voiceState === 'playing' ? '' : undefined} data-voice={voiceState ?? undefined} onClick={() => onSpeaker(row)}>
              {voiceState ? <>
                <VoiceWave state={voiceState} />
                <span aria-hidden="true">{voiceState === 'playing' ? '停止' : '合成中'}</span>
              </> : <Icon name="speaker" size={16} />}
            </button>}
          </div>);
        }
        if (row.status === 'interrupted') {
          parts.push(<div key={`status-${row.id}`} className="dialogue-status dialogue-interrupted"><Icon name="warning" size={13} />未说完</div>);
        }
        return <article key={row.id} className={`dialogue-message ${row.role}`} data-segment-id={row.segmentId} data-message-id={row.messageId}
          ref={element => { if (element) rows.current.set(row.id, element); else rows.current.delete(row.id); }}
          tabIndex={-1}
          data-live={isLive ? '' : undefined} data-located={located?.sequence}
          aria-label={`${row.role === 'user' ? '你' : '角色'}，${dateCaption(key)} ${timeLabel(row.createdAt)}`}>
          {divider ? <div className="dialogue-date" aria-hidden="true">{dateCaption(key)}</div> : null}
          <div className="dialogue-message-content">
            {parts}
            {row.deliveredReceipt && <div className="dialogue-status" role="status">系统回执 · {row.deliveredReceipt}</div>}
            {awaitingReply && <div className="dialogue-status dialogue-awaiting-reply" data-awaiting-reply={row.messageId}>
              <span>来自动态的提问，等你回复。</span>
              <button type="button" className="dialogue-scene-chip" aria-pressed={replying}
                onClick={() => onReplyTarget(replying ? null : row.messageId)}>
                <Icon name={replying ? 'close' : 'messages'} size={14} />
                <span>{replying ? '取消回复' : '在这里回复'}</span>
              </button>
            </div>}
            {userTools && <div className="dialogue-round-tools dialogue-message-tools" data-align="end" data-tools>
              {userTools.canEdit && <IconButton className="dialogue-scene-tool" icon="edit" label="编辑消息" busy={operationBusy === row.messageId}
                onClick={() => beginEdit(row.messageId, row.text)} />}
              {userTools.canDelete && <IconButton className="dialogue-scene-tool" icon="trash" label="删除消息" busy={operationBusy === row.messageId}
                onClick={() => void runOperation(row.messageId, () => onDeleteMessage(row.messageId))} />}
            </div>}
            {assistantTools !== null || sceneControl ? <div className="dialogue-round-tools" data-tools>
              {assistantTools?.canRegenerate && <IconButton className="dialogue-scene-tool" icon="refresh" label="重新生成回复" busy={operationBusy === row.messageId}
                onClick={() => void runOperation(row.messageId, () => onRegenerateMessage(row.messageId))} />}
              {assistantTools?.canDelete && <IconButton className="dialogue-scene-tool" icon="trash" label="删除回复" busy={operationBusy === row.messageId}
                onClick={() => void runOperation(row.messageId, () => onDeleteMessage(row.messageId))} />}
              {sceneControl}
            </div> : null}
            <time className="dialogue-time" title={`${dateCaption(key)} ${timeLabel(row.createdAt)}`}>{timeLabel(row.createdAt)}</time>
            {located && <span key={located.sequence} className="dialogue-location-ink" data-from-history={located.fromHistory || undefined} aria-hidden="true" />}
          </div>
        </article>;
      })}
      {waitingText ? <div className="dialogue-waiting" data-submitting={submission?.awaitingReceipt || undefined}
        role={submission?.awaitingReceipt ? undefined : 'status'}>
        <span>{waitingText}</span>
        {!policy.reduced ? <span className="dialogue-waiting-dots" aria-hidden="true"><i /><i /><i /></span> : null}
      </div> : null}
    </div>
    <div className="dialogue-date-notice" hidden={!dateNotice} role="status">{dateNotice}</div>
    <button type="button" className="dialogue-latest" hidden={follow} data-new={hasNew ? '' : undefined} onClick={onLatest}>
      <Icon name="down" size={15} /><span>回到最新</span><i aria-hidden="true" />
    </button>
    </div>
    <div className="dialogue-zone">
      {snapshot.failedReply && !advancing && !waitReason && <div className="dialogue-wait-notice" role="status" data-failed-message-id={snapshot.failedReply.messageId}>
        <span title={snapshot.failedReply.errorCode}>{snapshot.failedReply.receiptSummary
          ? `${snapshot.failedReply.receiptSummary}角色的完整回复暂未送达。`
          : '上一条消息已保存，回复中断了。'}{replyError && <small>（{replyError}）</small>}</span>
        {!snapshot.failedReply.receiptSummary && <button type="button" onClick={onRetryFailedReply} disabled={stoppedNotice}>重新回复</button>}
      </div>}
      {snapshot.storyRetry && !stoppedNotice && !snapshot.failedReply && !advancing && !waitReason ? <div className="dialogue-wait-notice" role="status" data-story-retry={snapshot.storyRetry.intentId}>
        <span title={snapshot.storyRetry.errorCode ?? undefined}>{storyFailureText(snapshot.storyRetry.errorCode)}</span>
        <button type="button" onClick={onRetryStoryContinue} disabled={stoppedNotice}>重新回复</button>
      </div> : null}
      {waitReason || roleStopped || snapshot.roleRejected ? <div className="dialogue-wait-notice" role="status">
        <span>{storyWaiting
          ? storyWaitText(waitReason)
          : waitReason === 'MODEL_MISSING'
            ? '消息已接收，但还没有可用的对话模型。'
            : waitReason === 'ROLE_STOPPED'
              ? '消息已接收。角色已停止，恢复活动后会继续处理。'
              : waitReason === 'WINDOW_BLOCKED'
                ? '消息已接收；这个窗口当前无法继续。'
                : waitReason
                  ? '消息已接收，正在等待处理。'
                  : snapshot.roleRejected
                    ? '角色已停止，这次内容还没有发送。恢复活动后请再试一次。'
                    : '角色已停止，恢复活动后即可继续对话。'}</span>
        {stoppedNotice ? <Button size="sm" busy={resuming} onClick={onResumeRole}>恢复活动</Button> : null}
        {waitReason === 'MODEL_MISSING' ? <button type="button" onClick={onConfigureModel}>配置对话模型</button> : null}
        {waitReason ? <button type="button" onClick={onRetryWaiting}>重试</button> : null}
      </div> : null}
      {advancing ? <div className="dialogue-advance-bar">
        {snapshot.canAdvance && !snapshot.awaiting ? <>
          <span className="dialogue-advance-meta">
            <span>还有 {snapshot.upcoming?.length ?? 0} 句</span>
            <small>点对话区、下方输入区、左侧立绘或按空格 / Enter 继续</small>
          </span>
          <div className="dialogue-advance-actions">
            {onAdvanceAll && (snapshot.upcoming?.length ?? 0) > 1 ? <button type="button" className="dialogue-advance-secondary" onClick={onAdvanceAll}>全部展开</button> : null}
            <button type="button" className="dialogue-advance-primary" onClick={onAdvance}>继续下一句</button>
          </div>
        </> : <span className="dialogue-advance-meta">
          <span>{waitingText || '正在组织回复…'}</span>
        </span>}
      </div> : <form className="dialogue-composer" onSubmit={submit}>
            {replyingToTask ? <div className="dialogue-wait-notice" role="status">
              <span>正在回复动态里的提问，发送后会结束这次等待。</span>
              <button type="button" onClick={() => onReplyTarget(null)}>取消回复</button>
            </div> : null}
            {replySettled && !replyingToTask ? <div className="dialogue-wait-notice" role="status" data-reply-settled>
              <span>这条提问已在另一处回复，草稿已保留；再发送一次会作为普通消息。</span>
              <button type="button" onClick={onDismissReplySettled}>知道了</button>
            </div> : null}
            <div className="dialogue-writing">
              <label className="sr-only" htmlFor="dialogue-draft">输入消息</label>
              <textarea ref={draft} id="dialogue-draft" rows={2} maxLength={2000} placeholder={replyingToTask ? '写下对这条提问的答复…' : '想说什么，就慢慢说。'}
                aria-describedby="dialogue-composer-hint"
                spellCheck={false} value={draftValue} onChange={event => { setDraftValue(event.target.value); onDraftChange(event.target.value); resizeDraft(event.target); onTyping(); }}
                onInput={event => resizeDraft(event.currentTarget)}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={event => { composing.current = false; resizeDraft(event.currentTarget); }}
                onKeyDown={onKeyDown} />
              <div className="dialogue-composer-row">
                <span className="dialogue-composer-hint" id="dialogue-composer-hint">{storyContinueAvailable
                  ? '输入为空时可点「推进故事」继续情节'
                  : 'Enter 发送 · Shift + Enter 换行'}</span>
                {storyContinueAvailable ? <button type="button" className="dialogue-send dialogue-story-continue" onClick={() => onStoryContinue()}>
                  <span>推进故事</span><Icon name="play" size={16} />
                </button> : <button type="submit" className="dialogue-send" disabled={!draftValue.trim()} aria-disabled={!draftValue.trim()}>
                  <span>发送</span><Icon name="send" size={16} />
                </button>}
              </div>
            </div>
            {snapshot.error && !snapshot.storyRetry ? <p className="dialogue-reply-error" role="status">{snapshot.error}</p> : null}
          </form>}
    </div>
  </div>;
}
