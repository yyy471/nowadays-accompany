import { WindowedList } from './WindowedList';
import { clipboardFiles, sendOnEnter } from './composer-keys';
import { PlayerFree, PlayerSegments, PlayerToggle, usePlayerComposer } from '../components/PlayerComposer';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Button, Disclosure, Field, Icon, IconButton, Select, Textarea, useConfirm, useMotionPolicy } from '../ui';
import type { StageCardGreeting, StageCardItem } from '../types';
import { errorText } from '../lib/error-text';
import { api, apiUpload, ApiError } from '../api';
import { errorDescriptions } from '../lib/error-descriptions';
import { useModalLayerManager } from '../ui/modal-layers';
import { VoiceWave } from '../ui/voice-wave';
import { isSpeakable } from './segment-voice-key';
import { dayKey, dateLabel } from './history';
import type { PerfRow } from './history';
import type { PerfScene } from './performance';
import { readPreference } from './dialogue-preference';
import { TheaterLine, TheaterReply, TurnActions } from './TheaterLine';
import { InlineDialogue, ReplyContent } from './ReplyContent';
import { sceneFeedback, sceneFeedbackPhase, sceneForEachReply, scenePendingLabel } from './window-model';
import { syncMessageFeather } from './message-scroll';
import type { SceneLayerMode } from './performance';
import type { ConversationSnapshot } from './use-window-session';
import type { DraftInput } from './use-window-draft';
import { shouldAdvanceFromClick, shouldAdvanceFromKey } from './advance';
import { canOfferStoryContinue, storyFailureText, storySubmissionText } from './story-continue';
import { ComposerAttachments } from './ComposerAttachments';
import {
  AttachmentViewerModal,
  MessageAttachments,
  type AttachmentPreviewTarget,
} from './MessageAttachments';
import {
  formatReferenceLabel,
  MAX_ATTACHMENT_BYTES,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_REFERENCES,
  restoreSentAttachments,
  restoreSentReferences,
  shouldDeleteStagedOnScopeChange,
  type DraftAttachment,
  type DraftReference,
} from './attachments';
import type { MessageReferenceInput } from './api-types';
import '../styles/conversation-feedback.css';
import { PhotoDevelopment } from '../ui/photo-development';

function timeLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

function dateCaption(key: string): string {
  return `${key === dayKey(Date.now()) ? '今天 · ' : ''}${dateLabel(key)}`;
}

export type DialogueLocation = { rowId: number; sequence: number; fromHistory: boolean; scrollAnchor?: boolean };

type DialogueFacts = {
  snapshot: ConversationSnapshot;
  /** DL-208：当前窗口由 task API 投影的真实助手提问锚点。 */
  awaitingReplyIds: ReadonlySet<string>;
  recovery: ReactNode;
  /** DL-235：多阶段/单阶段角色卡开场白列表（首条真实用户消息/续写前可切换或覆盖）。 */
  openingGreetings?: ReadonlyArray<StageCardGreeting>;
  openingStages?: ReadonlyArray<StageCardItem>;
  roleName?: string;
};

type DialogueActions = {
  onSend: (text: string, attachmentIds: string[], references?: MessageReferenceInput[]) => boolean;
  /** 空输入时推进一次故事续写；不产生用户消息。 */
  onStoryContinue: () => boolean;
  onTyping: () => void;
  onConfigureModel: () => void;
  onConfigureImage: (messageId: string, segmentId?: string) => void;
  onRetryFailedReply: () => void;
  /** DL-203：按同一失败意图编号原位重试故事续写。 */
  onRetryStoryContinue: () => void;
  /** DL-204：保存最后一轮用户消息的新文字，返回是否成功。 */
  onEditMessage: (messageId: string, content: string) => Promise<boolean>;
  /** DL-204：删除最后一轮的指定消息，返回是否成功。 */
  onDeleteMessage: (messageId: string) => Promise<boolean>;
  /** DL-204：重新生成整轮助手回复，返回是否成功。 */
  onRegenerateMessage: (messageId: string) => Promise<boolean>;
  onSwitchOpeningGreeting?: (input: { greetingId?: string; content?: string; stageId?: string }) => Promise<boolean>;
};

type ReadingControls = {
  follow: boolean;
  hasNew: boolean;
  liveRowId: number | null;
  location: DialogueLocation | null;
  dateNotice: string | null;
  onScrollFollow: (follow: boolean, rowId?: number) => void;
  onLatest: () => void;
  onLocateMessage?: (messageId: string) => void;
  onLoadOlder: () => Promise<boolean>;
  onAdvance: () => void;
  onAdvanceAll?: () => void;
};

type PlaybackControls = {
  pendingVoiceId: number | null;
  playingId: number | null;
  onReplayNext?: () => void;
  onSkipRead?: () => void;
  theater: boolean; theaterRowId?: number; reveal: { id: number; offset: number } | null; onDocument: (row: PerfRow) => void;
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
  voiceUnavailable: string | null;
};

type ReplySelection = {
  /** 已选中的动态提问；发送时沿原路径携带 replyToMessageId。 */
  replyTarget: string | null;
  onReplyTarget: (messageId: string | null) => void;
  /** DL-208：另一处已结算当前提问；保留草稿并提示，下一次发送才作为普通消息。 */
  replySettled: boolean;
  onDismissReplySettled: () => void;
};

export interface ComposerMemory {
  attachments: DraftAttachment[];
  references: DraftReference[];
  files: Map<string, File>;
  discard: () => void;
}

export function ChatPane({ facts, actions, reading, playback, draftInput, selection, capture, initial }: {
  capture?: React.RefObject<(() => ComposerMemory) | null>;
  initial?: ComposerMemory;
  facts: DialogueFacts;
  actions: DialogueActions;
  reading: ReadingControls;
  playback: PlaybackControls;
  draftInput: DraftInput;
  selection: ReplySelection;
}) {
  const { snapshot, recovery, awaitingReplyIds,
    openingGreetings = [], openingStages = [], roleName = '' } = facts;
  const { waitReason } = snapshot;
  const { onSend, onStoryContinue, onTyping, onConfigureModel, onConfigureImage, onRetryFailedReply,
    onRetryStoryContinue, onEditMessage, onDeleteMessage, onRegenerateMessage, onSwitchOpeningGreeting } = actions;
  const { follow, hasNew, liveRowId, location, dateNotice, onScrollFollow, onLatest, onLocateMessage,
    onLoadOlder, onAdvance, onAdvanceAll } = reading;
  const { pendingVoiceId, playingId, onReplayNext, onSkipRead, theater, theaterRowId, reveal, onDocument,
    onSpeaker, onGenerateScene, onRetryScene, onRegenerateScene, onOpenScene, activeSceneMessageId = null,
    precheckingSceneIds, voiceUnavailable } = playback;
  const { replyTarget, onReplyTarget, replySettled, onDismissReplySettled } = selection;
  const { requestDraftFocus, initialDraft, openingDraft, onOpeningDraft, onDraftChange, recoveredDraft,
    onRecoveredDraftApplied, clearDraft, onClearDraftApplied, settledAttachments, onSettledAttachmentsApplied,
    onDraftFocusHandled } = draftInput;
  const policy = useMotionPolicy();
  const scroller = useRef<HTMLDivElement>(null);
  const draft = useRef<HTMLTextAreaElement>(null);
  const rows = useRef(new Map<number, HTMLElement>());
  const composing = useRef(false);
  const focusAdvance = useRef(false);
  const olderAnchor = useRef<{ height: number; top: number; row?: HTMLElement; offset?: number } | null>(null);
  const capturePosition = (host: HTMLElement) => {
    const { top, bottom } = host.getBoundingClientRect();
    // 旧块重新挂载后的注册顺序与屏幕顺序可能不同，按文档顺序取首个可见项。
    const row = [...host.querySelectorAll<HTMLElement>('.dialogue-message')].find(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > top && rect.top < bottom;
    });
    return { height: host.scrollHeight, top: host.scrollTop, row, offset: row && row.getBoundingClientRect().top - top };
  };
  const layers = useModalLayerManager();
  const placedLocation = useRef<DialogueLocation | null>(null);
  const locationScroll = useRef<number | null>(null);
  const [draftValue, setDraftValue] = useState(initialDraft);
  const player = usePlayerComposer('window:' + snapshot.roleId + ':' + snapshot.windowId, draftValue, value => {
    setDraftValue(value);
    onDraftChange(value);
    if (value) onTyping();
  }, 2000, draft);
  const [inputOpen, setInputOpen] = useState(false);
  function openInput() {
    setInputOpen(true);
    requestAnimationFrame(() => draft.current?.focus({ preventScroll: true }));
  }
  const recoveredSequence = useRef(0);
  const confirmedSequence = useRef(0);
  const settledAttachmentsSequence = useRef(0);
  const followRef = useRef(follow);
  followRef.current = follow;
  const advancing = snapshot.activeId !== null || reveal !== null;
  // 选中的动态提问仍须属于当前窗口；父层已按窗口投影，这里只做发送前一致性检查。
  const replyingToTask = replyTarget !== null;
  const checkingReply = replyingToTask && !awaitingReplyIds.has(replyTarget);
  const latestTurn = snapshot.latestTurn;
  // DL-204：最后一轮的行内编辑与进行中的删除/重生成。
  const [editing, setEditing] = useState<{ messageId: string; value: string; busy: boolean } | null>(null);
  const [operationBusy, setOperationBusy] = useState<string | null>(null);
  const editComposing = useRef(false);
  // DL-235：首条真实对话前的开场白切换与自定义态。
  const [selectedGreetingId, setSelectedGreetingId] = useState('');
  const [openingExpanded, setOpeningExpanded] = useState<boolean | undefined>(openingDraft ? true : undefined);
  const [customOpeningOpen, setCustomOpeningOpen] = useState(!!openingDraft);
  const [customOpeningText, setCustomOpeningText] = useState(openingDraft?.text ?? '');
  const [customOpeningStageId, setCustomOpeningStageId] = useState(openingDraft?.stageId ?? '');
  const [openingBusy, setOpeningBusy] = useState(false);
  const [openingError, setOpeningError] = useState('');
  const confirm = useConfirm();
  const pendingPrompt = useRef<AbortController | null>(null);
  useEffect(() => () => pendingPrompt.current?.abort(), []);
  const openingInput = useRef<HTMLTextAreaElement>(null);
  const [stageEdited, setStageEdited] = useState(Boolean(openingDraft?.stageId));
  const openingDirty = Boolean(customOpeningText.trim() && (stageEdited || customOpeningText.trim() !== snapshot.activeOpeningContent?.trim()));
  const updateOpening = (text: string, stageId: string) => {
    setCustomOpeningText(text);
    setCustomOpeningStageId(stageId);
    if (!text.trim()) setStageEdited(false);
    onOpeningDraft(text.trim() ? { text, stageId } : undefined);
  };
  const beforeFirstTurn = (submit: () => void) => {
    if (openingBusy || pendingPrompt.current) return;
    if (!snapshot.canSwitchOpening || !openingDirty) { submit(); return; }
    const request = new AbortController();
    pendingPrompt.current = request;
    void confirm({
      title: '开场白还没写入', cancelFocus: () => openingInput.current,
      description: '直接继续后，这段草稿不会写入对话，也无法再更改开场白。',
      confirmLabel: '跳过开场白并继续', cancelLabel: '返回编辑', signal: request.signal,
    }).then(skip => {
      pendingPrompt.current = null;
      if (request.signal.aborted) return;
      if (skip) { submit(); return; }
      setOpeningExpanded(true);
      setCustomOpeningOpen(true);
    });
  };
  useEffect(() => {
    const activeText = snapshot.activeOpeningContent?.trim() ?? '';
    const renderChar = (raw: string) =>
      roleName ? raw.replace(/\{\{\s*char\s*\}\}/gi, roleName).trim() : raw.trim();
    const matched = activeText
      ? openingGreetings.find(
          g => g.content.trim() === activeText || renderChar(g.content) === activeText,
        )
      : undefined;
    if (matched) {
      setSelectedGreetingId(matched.id);
      if (matched.stageId && !openingDirty) setCustomOpeningStageId(matched.stageId);
    } else {
      setSelectedGreetingId(prev =>
        openingGreetings.some(g => g.id === prev) ? prev : (openingGreetings[0]?.id ?? ''),
      );
      setCustomOpeningStageId(prev =>
        openingStages.some(s => s.stageId === prev)
          ? prev
          : (openingGreetings[0]?.stageId ?? openingStages[0]?.stageId ?? ''),
      );
    }
  }, [snapshot.roleId, snapshot.windowId, snapshot.activeOpeningContent, openingGreetings, openingStages, roleName]);
  // DL-232：附件先上传暂存，再与正文和普通引用一起发送；失败项可重试或移除。
  const [attachments, setAttachments] = useState<DraftAttachment[]>(initial?.attachments ?? []);
  const [draftReferences, setDraftReferences] = useState<DraftReference[]>(initial?.references ?? []);
  const [viewerTarget, setViewerTarget] = useState<AttachmentPreviewTarget | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const attachmentFiles = useRef(initial?.files ?? new Map<string, File>());
  const suspended = useRef(false);
  // 仍在输入区里的暂存项；上传回执晚于移除或切窗时，据此清理无人引用的暂存行。
  const draftAttachmentIds = useRef(new Set(initial?.attachments.map(item => item.localId)));
  const filePicker = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const attachmentsScope = useRef({ windowId: snapshot.windowId, roleId: snapshot.roleId });
  // 发送后等待后端回执前保留附件、文件引用与消息引用；HTTP 提交失败时原样放回输入区。
  const pendingSentAttachments = useRef<{ attachments: DraftAttachment[]; files: Map<string, File>; references: DraftReference[] } | null>(null);

  const discardPendingSentAttachments = (): void => {
    const sent = pendingSentAttachments.current;
    if (sent === null) return;
    pendingSentAttachments.current = null;
    for (const item of sent.attachments) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
  };

  const addDraftReference = (input: MessageReferenceInput & { fileName?: string; kind?: DraftAttachment['kind'] }): void => {
    setDraftReferences(current => {
      if (current.length >= MAX_DRAFT_REFERENCES) {
        setAttachmentError(`单条消息最多引用 ${MAX_DRAFT_REFERENCES} 项。`);
        return current;
      }
      const duplicate = current.some(item =>
        item.targetKind === input.targetKind &&
        item.messageId === input.messageId &&
        item.attachmentId === input.attachmentId &&
        JSON.stringify(item.locator ?? null) === JSON.stringify(input.locator ?? null));
      if (duplicate) return current;
      return [...current, { ...input, localId: crypto.randomUUID() }];
    });
    openInput();
  };

  useLayoutEffect(() => {
    if (!capture) return;
    capture.current = () => {
      suspended.current = true;
      // 在途上传的回执仍属于原组件。回来后只允许手动重试，避免重复提交文件。
      const saved = attachments.map(item => item.status === 'uploading'
        ? { ...item, status: 'failed' as const, retryable: true, errorText: '上传中断，请重试' } : item);
      return { attachments: saved, references: draftReferences, files: attachmentFiles.current, discard: () => {
        for (const item of saved) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          if (item.attachmentId) void api('/v1/roles/' + encodeURIComponent(snapshot.roleId) +
            '/attachments/' + encodeURIComponent(item.attachmentId), { method: 'DELETE' }).catch(() => undefined);
        }
      }};
    };
    return () => { capture.current = null; };
  }, [capture, snapshot.roleId, attachments, draftReferences]);
  useEffect(() => (): void => {
    draftAttachmentIds.current.clear();
    if (!suspended.current) for (const item of attachmentsRef.current) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    discardPendingSentAttachments();
    // 仅组件卸载时释放本地预览；依赖为空避免每次输入重新执行。
  }, []);

  /** 上传一批附件并把返回的暂存标识回填到对应条目。 */
  const uploadAttachments = async (entries: Array<{ localId: string; file: File }>): Promise<void> => {
    const form = new FormData();
    for (const entry of entries) {
      const name = entry.file.name || `剪贴板图片-${Date.now()}.png`;
      form.append('files', entry.file, name);
    }
    const result = await apiUpload<{ items: Array<{ attachmentId: string; kind: DraftAttachment['kind']; fileName: string; mediaType: string; byteSize: number }> }>(
      `/v1/roles/${encodeURIComponent(snapshot.roleId)}/attachments`,
      form,
    ).catch((error: unknown) => {
      // 失败只影响这一批；其他批次继续各自回填。
      const message = error instanceof ApiError ? error.message : '附件上传失败';
      const ids = new Set(entries.map(entry => entry.localId));
      setAttachments(current => current.map(item =>
        ids.has(item.localId) ? { ...item, status: 'failed' as const, retryable: true, errorText: message } : item));
      return null;
    });
    if (result === null) return;
    // 回执到达前已被移除或随窗口切换清空的暂存行没有引用者，直接撤销。
    for (const [index, entry] of entries.entries()) {
      const view = result.items[index];
      if (view && !draftAttachmentIds.current.has(entry.localId)) {
        void api(`/v1/roles/${encodeURIComponent(snapshot.roleId)}/attachments/${encodeURIComponent(view.attachmentId)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    }
    setAttachments(current => current.map(item => {
      const index = entries.findIndex(entry => entry.localId === item.localId);
      if (index === -1) return item;
      const view = result.items[index];
      if (!view) {
        return { ...item, status: 'failed' as const, retryable: true, errorText: '服务没有返回这份附件' };
      }
      return {
        ...item,
        status: 'ready' as const,
        attachmentId: view.attachmentId,
        fileName: view.fileName,
        mediaType: view.mediaType,
        byteSize: view.byteSize,
        kind: view.kind,
      };
    }));
    setAttachmentError(null);
  };

  /** 拖入、粘贴或选择文件：立即建立预览项并上传。 */
  const addFiles = (incoming: File[]): void => {
    const remaining = MAX_DRAFT_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setAttachmentError(`单条消息最多 ${MAX_DRAFT_ATTACHMENTS} 份附件。`);
      return;
    }
    const accepted = incoming.slice(0, remaining);
    if (incoming.length > remaining) {
      setAttachmentError(`只加入前 ${remaining} 份附件；单条消息最多 ${MAX_DRAFT_ATTACHMENTS} 份。`);
    } else {
      setAttachmentError(null);
    }
    const entries: Array<{ localId: string; file: File }> = [];
    const items: DraftAttachment[] = [];
    for (const [index, file] of accepted.entries()) {
      const localId = crypto.randomUUID();
      const named = file.name ? file : new File([file], `剪贴板图片-${Date.now()}-${index}.png`, { type: file.type || 'image/png' });
      if (named.size > MAX_ATTACHMENT_BYTES) {
        items.push({
          localId,
          fileName: named.name,
          mediaType: named.type || 'application/octet-stream',
          byteSize: named.size,
          kind: named.type.startsWith('image/') ? 'image' : 'other',
          status: 'failed',
          retryable: false,
          errorText: '超过 32 MiB 上限',
        });
        continue;
      }
      const kind: DraftAttachment['kind'] = named.type.startsWith('image/')
        ? 'image'
        : /(\.txt|\.md|\.markdown|\.csv|\.pdf)$/iu.test(named.name) ? 'document' : 'other';
      items.push({
        localId,
        fileName: named.name,
        mediaType: named.type || 'application/octet-stream',
        byteSize: named.size,
        kind,
        status: 'uploading',
        ...(kind === 'image' ? { previewUrl: URL.createObjectURL(named) } : {}),
      });
      attachmentFiles.current.set(localId, named);
      draftAttachmentIds.current.add(localId);
      entries.push({ localId, file: named });
    }
    if (items.length === 0) return;
    setAttachments(current => [...current, ...items]);
    // 逐份上传，单个文件失败只影响自己，其余附件照常进入就绪状态。
    if (entries.length > 0) void (async (): Promise<void> => {
      for (const entry of entries) {
        if (!draftAttachmentIds.current.has(entry.localId)) continue;
        await uploadAttachments([entry]);
      }
    })();
  };

  const removeAttachment = (localId: string): void => {
    const item = attachments.find(candidate => candidate.localId === localId);
    if (!item) return;
    draftAttachmentIds.current.delete(localId);
    attachmentFiles.current.delete(localId);
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    if (item.attachmentId) {
      void api(`/v1/roles/${encodeURIComponent(snapshot.roleId)}/attachments/${encodeURIComponent(item.attachmentId)}`, { method: 'DELETE' }).catch(() => undefined);
    }
    setAttachments(current => current.filter(candidate => candidate.localId !== localId));
  };

  const retryAttachment = (localId: string): void => {
    const file = attachmentFiles.current.get(localId);
    if (!file) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setAttachmentError('这份文件超过 32 MiB 上限，请移除后换一份。');
      return;
    }
    setAttachments(current => current.map(item =>
      item.localId === localId ? { ...item, status: 'uploading', errorText: undefined } : item));
    void uploadAttachments([{ localId, file }]);
  };

  const moveAttachment = (localId: string, direction: -1 | 1): void => {
    setAttachments(current => {
      const index = current.findIndex(item => item.localId === localId);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= current.length) return current;
      const next = [...current];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item!);
      return next;
    });
  };

  const stashSentAttachments = (ready: DraftAttachment[], refs: DraftReference[]): void => {
    discardPendingSentAttachments();
    if (ready.length > 0 || refs.length > 0) {
      const files = new Map<string, File>();
      for (const item of ready) {
        const file = attachmentFiles.current.get(item.localId);
        if (file) files.set(item.localId, file);
      }
      pendingSentAttachments.current = { attachments: ready, files, references: refs };
    }
    draftAttachmentIds.current.clear();
    attachmentFiles.current.clear();
    setAttachments([]);
    setDraftReferences([]);
    setAttachmentError(null);
  };

  // 附件属于发送所在的对话窗口；切换角色或窗口时按原作用域丢弃尚未发送的暂存项。
  useEffect(() => {
    const previous = attachmentsScope.current;
    const next = { windowId: snapshot.windowId, roleId: snapshot.roleId };
    if (!shouldDeleteStagedOnScopeChange(previous, next)) return;
    attachmentsScope.current = next;
    const pending = [...attachmentsRef.current, ...(pendingSentAttachments.current?.attachments ?? [])];
    for (const item of pending) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      if (item.attachmentId) {
        void api(`/v1/roles/${encodeURIComponent(previous.roleId)}/attachments/${encodeURIComponent(item.attachmentId)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    }
    pendingSentAttachments.current = null;
    draftAttachmentIds.current.clear();
    attachmentFiles.current.clear();
    setAttachments([]);
    setDraftReferences([]);
    setViewerTarget(null);
    setAttachmentError(null);
  }, [snapshot.windowId, snapshot.roleId]);

  useEffect(() => {
    if (!recoveredDraft || recoveredDraft.sequence <= recoveredSequence.current) return;
    recoveredSequence.current = recoveredDraft.sequence;
    setDraftValue(recoveredDraft.value);
    setInputOpen(true);
    const sent = pendingSentAttachments.current;
    if (sent !== null) {
      pendingSentAttachments.current = null;
      for (const item of sent.attachments) {
        draftAttachmentIds.current.add(item.localId);
        const file = sent.files.get(item.localId);
        if (file) attachmentFiles.current.set(item.localId, file);
      }
      if (sent.attachments.length > 0) {
        setAttachments(current => restoreSentAttachments(current, sent.attachments));
      }
      if (sent.references.length > 0) {
        setDraftReferences(current => restoreSentReferences(current, sent.references));
      }
    }
    onRecoveredDraftApplied();
  }, [recoveredDraft, onRecoveredDraftApplied]);

  useEffect(() => {
    if (!settledAttachments || settledAttachments <= settledAttachmentsSequence.current) return;
    settledAttachmentsSequence.current = settledAttachments;
    discardPendingSentAttachments();
    onSettledAttachmentsApplied?.();
  }, [settledAttachments, onSettledAttachmentsApplied]);

  useEffect(() => {
    if (!clearDraft || clearDraft <= confirmedSequence.current) return;
    confirmedSequence.current = clearDraft;
    discardPendingSentAttachments();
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
    const host = scroller.current;
    if (snapshot.historyLoading && !followRef.current && host && !olderAnchor.current) {
      olderAnchor.current = capturePosition(host);
    }
    if (olderAnchor.current && !snapshot.historyLoading && host) {
      const { row, offset, top, height } = olderAnchor.current;
      if (row?.isConnected && offset !== undefined) {
        host.scrollTop += row.getBoundingClientRect().top - host.getBoundingClientRect().top - offset;
      } else host.scrollTop = top + host.scrollHeight - height;
      olderAnchor.current = null;
      return;
    }
    if (!theater && followRef.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [snapshot.messages, snapshot.historyLoading, follow, theater]);

  // 对话框随窗口、草稿和附件一起重排。只在跟随最新消息时贴底，不抢走回看位置。
  useLayoutEffect(() => {
    const host = scroller.current;
    if (!host || theater) return;
    const observer = new ResizeObserver(() => {
      if (followRef.current && !olderAnchor.current && host.clientHeight) host.scrollTop = host.scrollHeight;
      syncMessageFeather(host);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [theater]);

  useLayoutEffect(() => {
    if (theater && scroller.current) scroller.current.scrollTop = 0;
  }, [theater, theaterRowId]);

  useLayoutEffect(() => {
    if (!focusAdvance.current) return;
    focusAdvance.current = false;
    // 发送后把焦点交给消息区：按 Enter 继续下一句，不再依赖底部按钮。
    scroller.current?.focus({ preventScroll: true });
  });

  useLayoutEffect(() => {
    if (!location || location.scrollAnchor || placedLocation.current === location) return;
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
    // 从手机等纸笺跳回现场时，退场动画仍隔离背景，由当前弹窗完成焦点交接。
    const layer = layers?.top();
    if (layer && element.closest('[inert]')) layer.restoreFocus = element;
    else element.focus({ preventScroll: true });
  }, [location, snapshot.messages, layers]);

  useEffect(() => {
    if (requestDraftFocus <= 0) return;
    openInput();
    onDraftFocusHandled();
  }, [requestDraftFocus, onDraftFocusHandled]);

  useLayoutEffect(() => {
    if (scroller.current) syncMessageFeather(scroller.current);
  }, [snapshot.messages, snapshot.loadingOlder, follow, location]);

  const lastScrollTop = useRef(0);
  const loadEarlier = () => {
    const element = scroller.current;
    if (!element || !snapshot.hasOlder || snapshot.historyLoading || olderAnchor.current) return;
    olderAnchor.current = capturePosition(element);
    onScrollFollow(false);
    void onLoadOlder();
  };
  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    syncMessageFeather(element);
    const movingUp = element.scrollTop < lastScrollTop.current;
    lastScrollTop.current = element.scrollTop;
    const placedTop = locationScroll.current;
    locationScroll.current = null;
    if (placedTop !== null && element.scrollTop === placedTop) return;
    const next = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    if (!theater) {
      const tracking = snapshot.historyLoading && olderAnchor.current;
      const position = !next || tracking ? capturePosition(element) : null;
      const first = position?.row?.dataset.rowId;
      onScrollFollow(next, !next && first ? Number(first) : undefined);
      if (tracking) olderAnchor.current = position;
      if (movingUp && !next && element.scrollTop <= 24 && !snapshot.historyError && !snapshot.detachedMessages) loadEarlier();
    }
  };

  const resizeDraft = (element: HTMLTextAreaElement) => {
    element.style.height = '';
    if (theater) return;
    const { minHeight, maxHeight } = getComputedStyle(element);
    const height = Math.max(Number.parseFloat(minHeight), element.scrollHeight);
    element.style.height = `${Math.min(Number.parseFloat(maxHeight), height)}px`;
  };

  // 上传中或失败的附件不能悄悄丢掉；仅在本机记下心理时不涉及附件。
  const message = draftValue.trim();
  const readyToSend = (Boolean(message) || attachments.length > 0) && attachments.every(item => item.status === 'ready');
  const canSubmit = !advancing && !player.over && (player.privateOnly || (!snapshot.submissionBlocked && !checkingReply && readyToSend));

  const send = () => {
    if (composing.current) return;
    const payloadRefs: MessageReferenceInput[] = draftReferences.map(
      ({ localId: _id, fileName: _fn, kind: _k, ...rest }) => rest,
    );
    if (!player.remember() || !onSend(message, attachments.map(item => item.attachmentId!), payloadRefs)) return;
    player.clear();
    setDraftValue('');
    onDraftChange('');
    setInputOpen(false);
    stashSentAttachments(attachments, draftReferences);
    if (draft.current) resizeDraft(draft.current);
    focusAdvance.current = true;
  };

  // 快捷键与发送按钮共用前置判定，空稿或附件未就绪时不弹出跳过开场白的确认。
  const requestSend = () => {
    if (!canSubmit || composing.current) return;
    if (player.privateOnly) {
      if (player.remember()) player.clear();
    } else beforeFirstTurn(send);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    requestSend();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    sendOnEnter(event, composing.current, requestSend);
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
  const runOperation = async (messageId: string, kind: 'regenerate' | 'delete' | 'deleteUser', action: () => Promise<boolean>) => {
    if (operationBusy !== null) return;
    const accepted = await confirm(kind === 'regenerate'
      ? { title: '重新生成整条回复？', description: '新内容会替换这条回复的所有句子。', confirmLabel: '重新生成' }
      : { title: kind === 'deleteUser' ? '删除这条消息？' : '删除整条回复？',
          description: kind === 'deleteUser' ? '删除后无法恢复。' : '这条回复的所有句子都会被删除，无法恢复。', confirmLabel: '确认删除', tone: 'danger' });
    if (!accepted) return;
    setOperationBusy(messageId);
    if (editing?.messageId === messageId) setEditing(null);
    try {
      await action();
    } finally {
      setOperationBusy(null);
    }
  };

  const submission = snapshot.submission;
  const modelStageText = snapshot.pendingStage === 'tool' ? '正在执行工具…'
    : snapshot.pendingStage === 'connected' ? '已连接，等待模型回复…'
    : snapshot.pendingStage === 'receiving' ? '正在接收回复…'
    : snapshot.pendingStage === 'waiting' ? '等待模型响应…' : null;
  const failedReason = snapshot.failedReply?.modelErrorReason;
  const failureText = failedReason === 'timeout:headers' ? '等待服务响应超时。'
    : failedReason === 'timeout:stream' ? '接收回复时超时。'
    : failedReason?.startsWith('http:not_found_error') ? '模型或调用入口不可用（404）。'
    : failedReason?.includes('stop=') ? `模型提前结束（${failedReason.split('stop=')[1]?.split(':')[0]}）。`
    : '上一条消息已保存，回复中断了。';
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
      ? snapshot.pendingReceipt ? `${snapshot.pendingReceipt} 正在整理回复…` : modelStageText ?? firstReplyText
      : !snapshot.canAdvance
        ? '下一句还在准备…'
        : null;

  /** 点击对话栏（消息区或底部推进区）推进下一段；不吞掉按钮、链接、输入与选中文字的操作。 */
  const advanceFromClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!snapshot.canAdvance && !reveal && !onReplayNext) return;
    const selection = window.getSelection();
    const hasSelection = selection !== null && !selection.isCollapsed;
    if (!shouldAdvanceFromClick(event.target, hasSelection)) return;
    onAdvance();
  };

  /** 焦点在消息区时，Enter 或空格推进下一段。 */
  const advanceFromKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!snapshot.canAdvance && !reveal && !onReplayNext) return;
    if (!shouldAdvanceFromKey(event.key, event.target, event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    onAdvance();
  };

  const olderButton = !theater && snapshot.hasOlder && <div className="dialogue-earlier">
    <Button size="sm" variant="ghost" disabled={snapshot.historyLoading} onClick={loadEarlier}>
      {snapshot.historyLoading ? '正在读取…' : snapshot.historyError ? '重试读取' : snapshot.detachedMessages ? '加载中间的记录' : '读取更早的消息'}
    </Button>
  </div>;
  const emptyConversation = !snapshot.messages.length && !snapshot.loadingOlder && !waitingText;
  const recoverInEmpty = emptyConversation && !advancing && !theater;
  // 输入为空、故事模式且开启自动推进时才提供一次「推进故事」；有草稿走普通发送。
  const storyContinueAvailable = canOfferStoryContinue({
    dialogueMode: snapshot.dialogueMode,
    storyAutoContinue: snapshot.storyAutoContinue,
    draft: player.hasThought ? '…' : draftValue,
    hasAttachments: attachments.length > 0,
    busy: !!snapshot.submissionBlocked || advancing || waitReason !== null || snapshot.roleRejected || replyingToTask || snapshot.storyRetry !== null
  });
  const replyError = snapshot.failedReply && errorDescriptions.get(snapshot.failedReply.errorCode);
  return <div className={theater ? 'dialogue-chat theater-panel' : 'dialogue-chat'} data-can-advance={snapshot.canAdvance ? 'true' : undefined} onClick={advanceFromClick}>
    <div className="dialogue-messages-wrap">
    <div className="dialogue-messages" data-theater-scroll={theater || undefined} ref={scroller} onScroll={onScroll}
      onKeyDown={advanceFromKey}
      role="log" aria-live="off" tabIndex={0}
      data-can-advance={snapshot.canAdvance ? 'true' : undefined}
      aria-keyshortcuts={snapshot.canAdvance ? 'Enter Space' : undefined}
      aria-label={snapshot.canAdvance ? '对话记录，可上下滚动；点击消息、立绘或按空格 / Enter 继续下一句' : '对话记录，可上下滚动'}>
      {!snapshot.detachedMessages && olderButton}
      {emptyConversation &&
        <div className="dialogue-messages-empty">
          {!theater && <div className="dialogue-empty-title"><Icon name="messages" size={20}/>
            <strong>{roleName ? `与${roleName}的对话` : '开始对话'}</strong>
          </div>}
          {recovery ? recoverInEmpty && recovery : <span role="status">随时可以开口，也可以发一张照片。</span>}
        </div>}
      <WindowedList items={snapshot.messages} identity={row => row.id} target={location?.rowId} disabled={theater}>{(row, index) => {
        if (theater && row.id !== theaterRowId) return null;
        const visibleText = (value: string) => reveal?.id === row.id ? value.slice(0, reveal.offset) : value;
        const key = dayKey(row.createdAt);
        const speaker = row.role === 'user' ? '你' : row.otherSpeaker ?? roleName;
        const previous = snapshot.messages[index - 1];
        const sameTurn = previous?.messageId === row.messageId && previous.otherSpeaker === row.otherSpeaker;
        const detached = snapshot.detachedMessages?.has(row.messageId);
        const gap = !detached && previous && snapshot.detachedMessages?.has(previous.messageId);
        const divider = theater || !previous || key !== dayKey(previous.createdAt) || gap;
        const isLive = liveRowId === row.id;
        const awaitingReply = row.role === 'assistant' && lastOfRound.get(row.messageId) === row.id
          && awaitingReplyIds.has(row.messageId);
        const replying = awaitingReply && replyTarget === row.messageId;
        const showNext = !reveal && (!!onReplayNext || snapshot.canAdvance && !snapshot.awaiting);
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
          {succeeded && <IconButton className="dialogue-scene-tool" icon="edit" label="重新生成过场图" title="重画过场图" busy={pending} onClick={() => onRegenerateScene(succeeded)} />}
          {pending && pendingPhase ? <span className="dialogue-scene-pending" data-phase={pendingPhase} role="status"><span className="spinner" aria-hidden="true" />{scenePendingLabel(pendingPhase)}</span> : null}
          {failure ? <PhotoDevelopment state="failed" reason={failure.reason}
            actionLabel={needsImageConfig ? '去生图设置' : undefined}
            onAction={needsImageConfig ? () => onConfigureImage(row.messageId, row.segmentId) : undefined}
            onRetry={!succeeded && canDraw
              ? needsImageConfig ? () => onGenerateScene(row.messageId) : () => onRetryScene(row.messageId, failure.mode)
              : undefined} />
            : !succeeded && !pending && canDraw ? <IconButton className="dialogue-scene-tool" icon="image" label="生成过场图"
              data-history-generate={row.messageId !== snapshot.latestSceneTarget || undefined} onClick={() => onGenerateScene(row.messageId)} /> : null}
        </>;
        const located = !location?.scrollAnchor && location?.rowId === row.id ? location : null;
        const parts: ReactNode[] = [];
        if (row.action) {
          parts.push(<div key={`action-${row.id}`} className="dialogue-direction" data-story={snapshot.dialogueMode === 'story' || undefined} data-reveal={isLive ? '' : undefined}>
            <span className="cue-line" aria-hidden="true" />
            <span className="sr-only">{snapshot.dialogueMode === 'story' ? '旁白：' : '动作：'}</span><span className="cue-text">{theater ? <TheaterLine text={row.action} visible={visibleText(row.action)} render={text => <InlineDialogue text={text}/>} next={showNext}/> : <InlineDialogue text={row.action}/>}</span>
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
            </form> : row.text || row.action ? <div className="dialogue-bubble">{theater && row.format ? <button type="button" className="dialogue-scene-chip" onClick={() => onDocument(row)}>{row.text.split('\n')[0].replace(/^#+\s*/, '').slice(0, 36) || '文档'} · 展开阅读</button> : theater ? <TheaterLine speaker={speaker} text={row.text} visible={visibleText(row.text)} next={showNext}
                  render={text => <ReplyContent row={{ ...row, text }} story={snapshot.dialogueMode === 'story'}/>} /> : <>{row.otherSpeaker && <strong>{row.otherSpeaker}：</strong>}<ReplyContent row={row} story={snapshot.dialogueMode === 'story'} /></>}</div> : null}
            {isSpeakable(row) && <button type="button" className="dialogue-speaker" aria-label={`${voiceAction}：${row.text.slice(0, 28)}`} title={voiceUnavailable || voiceAction}
              aria-disabled={!!voiceUnavailable || undefined}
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
        return <Fragment key={row.id}>
          {!theater && gap && olderButton}
          {!theater && detached && previous?.messageId !== row.messageId
            ? <div className="dialogue-date">{dateCaption(key)} · 已定位原文，附近记录尚未加载</div>
            : divider && <div className="dialogue-date" aria-hidden="true">{dateCaption(key)}</div>}
          <article className={`dialogue-message ${row.role}`} data-segment-id={row.segmentId} data-message-id={row.messageId}
          data-speaker={speaker} data-row-id={row.id}
          data-same-turn={sameTurn ? '' : undefined}
          ref={element => { if (element) rows.current.set(row.id, element); else rows.current.delete(row.id); }}
          tabIndex={-1}
          data-live={isLive ? '' : undefined} data-located={located?.sequence}
          aria-label={`${speaker || '角色'}，${dateCaption(key)} ${timeLabel(row.createdAt)}`}>
          <div className="dialogue-message-content">
            {row.references?.length ? <div className="dialogue-message-references" data-no-advance>
              {row.references.map(ref => (
                <button
                  key={ref.referenceId}
                  type="button"
                  className="dialogue-message-reference-link"
                  onClick={() => {
                    if (ref.targetKind === 'attachment' && ref.attachmentId) {
                      setViewerTarget({
                        mode: ref.kind === 'image' ? 'image' : 'document',
                        messageId: ref.messageId,
                        attachmentId: ref.attachmentId,
                        fileName: ref.fileName ?? '附件',
                        ...(ref.locator ? { locator: ref.locator } : {}),
                      });
                    } else {
                      onLocateMessage?.(ref.messageId);
                    }
                  }}
                >
                  <Icon name={ref.targetKind === 'attachment' ? (ref.kind === 'image' ? 'image' : 'notebook') : 'messages'} size={13} />
                  <span>{formatReferenceLabel(ref)}</span>
                </button>
              ))}
            </div> : null}
            {parts}
            {row.attachments?.length ? <MessageAttachments
              roleId={snapshot.roleId}
              messageId={row.messageId}
              attachments={row.attachments}
              onOpenPreview={setViewerTarget}
              onQuoteAttachment={addDraftReference}
            /> : null}
            {row.deliveredReceipt && <div className="dialogue-status" role="status">系统回执 · {row.deliveredReceipt}</div>}
            {awaitingReply && <div className="dialogue-status dialogue-awaiting-reply" data-awaiting-reply={row.messageId}>
              <span>来自动态的提问，等你回复。</span>
              <button type="button" className="dialogue-scene-chip" aria-pressed={replying}
                onClick={() => onReplyTarget(replying ? null : row.messageId)}>
                <Icon name={replying ? 'close' : 'messages'} size={14} />
                <span>{replying ? '取消回复' : '在这里回复'}</span>
              </button>
            </div>}
            {row.role === 'user' && <TurnActions theater={theater} user><div className="dialogue-round-tools dialogue-message-tools" data-align="end" data-tools>
              <time className="dialogue-time" title={`${dateCaption(key)} ${timeLabel(row.createdAt)}`}>{timeLabel(row.createdAt)}</time>
              <button type="button" className="dialogue-scene-chip" onClick={() => addDraftReference({
                targetKind: 'message',
                messageId: row.messageId,
                excerpt: row.text.slice(0, 120),
              })}>引用</button>
              {userTools?.canEdit && <IconButton className="dialogue-scene-tool" icon="edit" label="编辑消息" busy={operationBusy === row.messageId}
                onClick={() => beginEdit(row.messageId, row.text)} />}
              {userTools?.canDelete && <IconButton className="dialogue-scene-tool" icon="trash" label="删除消息" busy={operationBusy === row.messageId}
                onClick={() => void runOperation(row.messageId, 'deleteUser', () => onDeleteMessage(row.messageId))} />}
            </div></TurnActions>}
            {(assistantTools !== null || sceneControl || (row.role === 'assistant' && lastOfRound.get(row.messageId) === row.id)) ? <TurnActions theater={theater} failure={failure?.reason}><div className="dialogue-round-tools" data-tools>
              {row.role === 'assistant' && lastOfRound.get(row.messageId) === row.id && <>
                <time className="dialogue-time" title={`${dateCaption(key)} ${timeLabel(row.createdAt)}`}>{timeLabel(row.createdAt)}</time>
                <button type="button" className="dialogue-scene-chip" onClick={() => addDraftReference({
                  targetKind: 'message',
                  messageId: row.messageId,
                  excerpt: row.text.slice(0, 120),
                })}>引用</button>
              </>}
              {sceneControl}
              {assistantTools?.canRegenerate && <IconButton className="dialogue-scene-tool" icon="refresh" label="重新生成整条回复" busy={operationBusy === row.messageId}
                onClick={() => void runOperation(row.messageId, 'regenerate', () => onRegenerateMessage(row.messageId))} />}
              {assistantTools?.canDelete && <IconButton className="dialogue-scene-tool" icon="trash" label="删除整条回复" busy={operationBusy === row.messageId}
                onClick={() => void runOperation(row.messageId, 'delete', () => onDeleteMessage(row.messageId))} />}
            </div></TurnActions> : null}
            {located && <span key={located.sequence} className="dialogue-location-ink" data-from-history={located.fromHistory || undefined} aria-hidden="true" />}
          </div>
          </article>
        </Fragment>;
      }}</WindowedList>
      {snapshot.detachedMessages?.has(snapshot.messages.at(-1)?.messageId ?? '') && olderButton}
      {snapshot.canSwitchOpening && !recovery && onSwitchOpeningGreeting && (
        <section className="dialogue-opening-switcher" aria-label="开场白选择">
          <Disclosure title="设置开场白（可选）"
            description={openingDirty ? '草稿未写入' : openingExpanded ? '发送首条消息后锁定' : undefined}
            open={openingExpanded ?? false} onOpenChange={setOpeningExpanded}>
          <div className="dialogue-opening-switcher-head">
            {openingGreetings.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                disabled={openingBusy}
                onClick={() => {
                  setCustomOpeningOpen(v => !v);
                  if (!customOpeningOpen && snapshot.activeOpeningContent && !customOpeningText) {
                    setCustomOpeningText(snapshot.activeOpeningContent);
                  }
                }}
              >
                {customOpeningOpen ? '收起自定义' : '自定义开场白'}
              </Button>
            )}
          </div>
          {openingGreetings.length > 0 && (
            <div className="dialogue-opening-switcher-row">
              <Select
                aria-label="预设开场白"
                value={selectedGreetingId}
                disabled={openingBusy}
                onChange={event => setSelectedGreetingId(event.target.value)}
              >
                {openingGreetings.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.title}{item.stageId ? `（${openingStages.find(s => s.stageId === item.stageId)?.title ?? item.stageId}）` : ''}
                  </option>
                ))}
              </Select>
              <Button
                size="sm"
                variant="primary"
                busy={openingBusy}
                disabled={openingBusy || !selectedGreetingId}
                onClick={() => {
                  if (!selectedGreetingId || openingBusy) return;
                  setOpeningBusy(true);
                  setOpeningError('');
                  void onSwitchOpeningGreeting({ greetingId: selectedGreetingId })
                    .catch(err => setOpeningError(errorText(err)))
                    .finally(() => setOpeningBusy(false));
                }}
              >
                应用开场白
              </Button>
            </div>
          )}
          {(customOpeningOpen || openingGreetings.length === 0) && (
            <div className="dialogue-opening-custom">
              {openingStages.length > 1 && (
                <Field label="开场阶段">
                  <Select
                    aria-label="开场阶段"
                    value={customOpeningStageId}
                    disabled={openingBusy}
                    onChange={event => { setStageEdited(true); updateOpening(customOpeningText, event.target.value); }}
                  >
                    {openingStages.map(stage => (
                      <option key={stage.stageId} value={stage.stageId}>
                        {stage.order}. {stage.title}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <Field label="自定义开场白正文">
                <Textarea
                  ref={openingInput} rows={3}
                  disabled={openingBusy}
                  placeholder="写下开场白…"
                  value={customOpeningText}
                  className="dialogue-opening-text" onChange={event => updateOpening(event.target.value, customOpeningStageId)}
                />
              </Field>
              <Button
                size="sm"
                busy={openingBusy}
                disabled={openingBusy || !customOpeningText.trim()}
                onClick={() => {
                  if (!customOpeningText.trim() || openingBusy) return;
                  setOpeningBusy(true);
                  setOpeningError('');
                  void onSwitchOpeningGreeting({
                    content: customOpeningText.trim(),
                    ...(customOpeningStageId ? { stageId: customOpeningStageId } : {}),
                  })
                    .then(ok => { if (ok) { setCustomOpeningOpen(false); setOpeningExpanded(false); updateOpening('', customOpeningStageId); } })
                    .catch(err => setOpeningError(errorText(err)))
                    .finally(() => setOpeningBusy(false));
                }}
              >
                写入自定义开场白
              </Button>
            </div>
          )}
          {openingError && <p className="dialogue-opening-error" role="alert">{openingError}</p>}
          </Disclosure>
        </section>
      )}
      {waitingText && !theater ? <div className="dialogue-waiting" data-submitting={submission?.awaitingReceipt || undefined}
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
      {onReplayNext && <button type="button" className="dialogue-scene-chip" onClick={onReplayNext}>阅读下一句</button>}
      {onSkipRead && <button type="button" className="dialogue-scene-chip" onClick={onSkipRead}>跳过已读</button>}
      {!recoverInEmpty && !advancing && recovery}
      {snapshot.failedReply && !recovery && !advancing && !waitReason && <div className="dialogue-wait-notice" role="status" data-failed-message-id={snapshot.failedReply.messageId}>
        <span title={failedReason ?? snapshot.failedReply.errorCode}>{snapshot.failedReply.receiptSummary
          ? `${snapshot.failedReply.receiptSummary}角色的完整回复暂未送达。`
          : failureText}{replyError && <small>（{replyError}）</small>}</span>
        {snapshot.failedReply.autoRetryPending ? <span>正在安排一次补答…</span> : <>
          <button type="button" onClick={onRetryFailedReply}>重新回复</button>
          <button type="button" onClick={onConfigureModel}>切换对话模型</button>
        </>}
      </div>}
      {snapshot.storyRetry && !recovery && !snapshot.failedReply && !advancing && !waitReason ? <div className="dialogue-wait-notice" role="status" data-story-retry={snapshot.storyRetry.intentId}>
        <span title={snapshot.storyRetry.errorCode ?? undefined}>{storyFailureText(snapshot.storyRetry.errorCode)}</span>
        <button type="button" onClick={onRetryStoryContinue}>重新回复</button>
      </div> : null}
      {advancing ? <div className="dialogue-advance-bar">
        {(reveal || snapshot.canAdvance && !snapshot.awaiting) ? <>
          <span className="dialogue-advance-meta">
            {theater && !snapshot.upcoming?.length
              ? <span>按空格或 Enter {reveal ? '显全本句' : '继续'}</span>
              : <span>还剩 {snapshot.upcoming?.length ?? 0} 句</span>}
            {!theater && !readPreference('advanced') && <small>点对话区、立绘或按空格 / Enter 继续</small>}
          </span>
          <div className="dialogue-advance-actions">
            {onAdvanceAll && (snapshot.upcoming?.length ?? 0) > 1 ? <button type="button" className="dialogue-advance-secondary" onClick={onAdvanceAll}>{theater ? '跳到最新一句' : '全部展开'}</button> : null}
            <button type="button" className="dialogue-advance-primary" onClick={onAdvance}>{reveal ? '显全本句' : '继续下一句'}</button>
          </div>
        </> : <span className="dialogue-advance-meta" role={theater ? 'status' : undefined}>
          <span>{waitingText || '正在组织回复…'}</span>
        </span>}
      </div> :
        <TheaterReply theater={theater} open={inputOpen} input={draft} onOpenChange={setInputOpen}
          hasDraft={!!draftValue || player.hasThought || attachments.length > 0 || draftReferences.length > 0}>
          <form className="dialogue-composer" onSubmit={submit}>
            {replyingToTask ? <div className="dialogue-wait-notice" role="status">
              <span>{checkingReply ? '正在核对原提问，确认后即可回复。' : '正在回复动态里的提问，发送后会结束这次等待。'}</span>
              <button type="button" onClick={() => onReplyTarget(null)}>取消回复</button>
            </div> : null}
            {replySettled && !replyingToTask ? <div className="dialogue-wait-notice" role="status" data-reply-settled>
              <span>这条提问已在另一处回复，草稿已保留；再发送一次会作为普通消息。</span>
              <button type="button" onClick={onDismissReplySettled}>知道了</button>
            </div> : null}
            <div className={theater ? 'theater-writing' : 'dialogue-writing'} data-dragging={draggingFiles ? '' : undefined}
              onDragOver={event => {
                if (![...event.dataTransfer.types].includes('Files')) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                setDraggingFiles(true);
              }}
              onDragLeave={event => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setDraggingFiles(false);
              }}
              onDrop={(event: ReactDragEvent<HTMLDivElement>) => {
                event.preventDefault();
                setDraggingFiles(false);
                const files = [...event.dataTransfer.files];
                if (files.length > 0) addFiles(files);
              }}>
              {draftReferences.length > 0 ? <ul className="dialogue-composer-references" aria-label="已选引用">
                {draftReferences.map(item => (
                  <li key={item.localId} className="dialogue-reference-pill">
                    <span className="dialogue-reference-pill-text">
                      {formatReferenceLabel({
                        targetKind: item.targetKind,
                        fileName: item.fileName ?? null,
                        locator: item.locator ?? null,
                        excerpt: item.excerpt ?? null,
                      })}
                    </span>
                    <button
                      type="button"
                      className="dialogue-composer-attachment-remove"
                      aria-label="移除引用"
                      onClick={() => setDraftReferences(current => current.filter(entry => entry.localId !== item.localId))}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                ))}
              </ul> : null}
              <ComposerAttachments roleId={snapshot.roleId} items={attachments}
                onRemove={removeAttachment} onRetry={retryAttachment} onMove={moveAttachment} />
              {player.enabled ? <PlayerSegments key={player.scope} editor={player} first={draft}
                send={requestSend}
                onPaste={event => {
                  const files = clipboardFiles(event.clipboardData);
                  if (files.length) { event.preventDefault(); addFiles(files); }
                }} /> : <>
              <label className="sr-only" htmlFor="dialogue-draft">输入消息</label>
              <PlayerFree key={player.scope} editor={player} variant="inline" ref={draft} id="dialogue-draft" rows={theater ? 1 : 2} maxLength={2000} placeholder={replyingToTask ? '写下对这条提问的答复…' : attachments.length > 0 ? '为附件补充一句说明…' : '想说什么，就慢慢说。'}
                aria-describedby="dialogue-composer-hint"
                spellCheck={false}
                onPaste={(event: ReactClipboardEvent<HTMLTextAreaElement>) => {
                  const files = clipboardFiles(event.clipboardData);
                  if (files.length === 0) return;
                  event.preventDefault();
                  addFiles(files);
                }}
                onInput={event => resizeDraft(event.currentTarget)}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={event => { composing.current = false; resizeDraft(event.currentTarget); }}
                onKeyDown={onKeyDown} /></>}
              {player.error && <span role="alert">{player.error}</span>}
              <div className="dialogue-composer-row">
                <span className={(theater || player.enabled) && !attachmentError ? 'sr-only' : 'dialogue-composer-hint'}
                  id="dialogue-composer-hint" role={attachmentError ? 'alert' : undefined}>
                  {attachmentError ?? (storyContinueAvailable ? '输入为空时可点「推进故事」继续情节' : 'Enter 发送 · Shift + Enter 换行')}
                </span>
                <span className="dialogue-composer-actions">
                  <PlayerToggle editor={player} />
                  <input ref={filePicker} type="file" multiple hidden
                    onChange={event => {
                      const files = [...(event.currentTarget.files ?? [])];
                      event.currentTarget.value = '';
                      if (files.length > 0) addFiles(files);
                    }} />
                  <IconButton className="dialogue-attach-button" variant="ghost" icon="upload" size={16}
                    label="添加附件" title="添加图片或文件" onClick={() => filePicker.current?.click()} />
                  {storyContinueAvailable ? <Button variant="primary" size="sm" icon="play" className="dialogue-send dialogue-story-continue" onClick={() => beforeFirstTurn(onStoryContinue)}>
                    推进故事
                  </Button> : <Button variant="primary" size="sm" icon="send" type="submit" className="dialogue-send"
                    disabled={!canSubmit}>
                    {player.privateOnly ? '仅记下' : '发送'}
                  </Button>}
                </span>
              </div>
            </div>
            {snapshot.error && !snapshot.storyRetry ? <p className="dialogue-reply-error" role="status">{snapshot.error}</p> : null}
          </form>
        </TheaterReply>}
    </div>
    <AttachmentViewerModal
      roleId={snapshot.roleId}
      target={viewerTarget}
      onClose={() => setViewerTarget(null)}
      onQuote={addDraftReference}
      onChangeLocator={locator => setViewerTarget(current => current?.mode === 'document' ? { ...current, locator } : current)}
    />
  </div>;
}
