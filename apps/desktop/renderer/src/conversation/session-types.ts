/**
 * 对话接入层的共享类型、常量与纯值工具。
 * 从 use-window-session 拆出，导出形状与行为保持不变。
 */
import type {
  ConversationWaitReason,
  DialogueMode,
  FailedReplyView,
  LatestTurnCapability,
  MessageAttachmentView,
  MessageChannel,
  MessageReferenceInput,
  MessageView,
  SceneTaskView,
  SegmentView,
  StreamEventView,
  WindowView
} from './api-types';
import type { LatestTurnView } from './latest-turn';
import type { PerfRow } from './history';
import type { PerformanceSnapshot } from './performance';
import type { PresentationProgress } from './presentation-progress';
import type { PerformanceController } from './performance-controller';
import { MessageEntries, SessionRowViews, type MessageEntry, type ProjectionRevision, type SessionProjectionCache } from './session-projection-cache';
import type { RowIdRegistry, SceneRequestError } from './window-model';
import { mergeSegments, newerSceneTask, reconcileFinalSegments } from './window-model';

/** task API 里与本链相关的字段；其余任务信息不由对话页消费。 */
export interface TaskReplyProjection {
  awaitingReply?: {
    windowId?: unknown;
    messageId?: unknown;
  } | null;
}

/**
 * 只保留当前窗口、字段完整的待回复锚点。
 * 后端未登记或任务已不再等待时不会投影该字段，这里也不凭任务状态补造。
 */
export function awaitingReplyIdsForWindow(
  tasks: readonly TaskReplyProjection[] | null | undefined,
  windowId: string | null | undefined
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!windowId) return ids;
  for (const task of tasks ?? []) {
    const reply = task?.awaitingReply;
    if (!reply || typeof reply.windowId !== 'string' || reply.windowId !== windowId) continue;
    if (typeof reply.messageId !== 'string' || !reply.messageId) continue;
    ids.add(reply.messageId);
  }
  return ids;
}

/** 普通发送与动态答复共用提交路径；只有答复才携带原提问消息编号。 */
export function submitMessageBody(input: {
  content: string;
  submissionId: string;
  sourcePlatform?: string;
  channel?: MessageChannel;
  replyToMessageId?: string | null;
  attachmentIds?: readonly string[];
  references?: readonly MessageReferenceInput[];
}): {
  content: string;
  submissionId: string;
  source: string;
  channel?: MessageChannel;
  replyToMessageId?: string;
  attachmentIds?: string[];
  references?: MessageReferenceInput[];
} {
  return {
    content: input.content,
    submissionId: input.submissionId,
    source: input.sourcePlatform ?? 'nowadays',
    ...(input.channel === 'phone' ? { channel: input.channel } : {}),
    ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
    ...(input.attachmentIds?.length ? { attachmentIds: [...input.attachmentIds] } : {}),
    ...(input.references?.length ? { references: [...input.references] } : {})
  };
}

export type ConnectionState = 'connecting' | 'open' | 'retrying' | 'closed';
export type SessionEventReason = 'load' | 'reset' | 'send' | 'retryReply' | 'storyContinue' | 'segment' | 'ready' | 'annotation' | 'terminal' | 'scene' | 'error' | 'connection' | 'history' | 'mutation';

export interface SessionEvent {
  reason: SessionEventReason;
  annotatedRows?: readonly PerfRow[];
  channel?: MessageChannel;
  /** 一次略过剩余句段时不触发落点表情的动作。 */
  skipped?: boolean;
  /** 本次事件新增或推进到的演出行。 */
  row?: PerfRow;
  /** 需要提示的错误摘要（提交、过场图或连接）。 */
  message?: string;
  draft?: string;
  /** POST 提交已被后端确认入库（区别于普通 ready），前端可安全释放待发附件缓冲。 */
  submissionAccepted?: boolean;
  /** DL-204：另一处改写了这一轮消息；页面据此只失效该消息相关的音频、舞台与预览。 */
  messageId?: string;
  operation?: 'edit' | 'delete' | 'regenerate';
}

/** 只有新提交会清空输入框。续接已入库的消息失败时，不能把旧正文写进当前草稿。 */
export function sceneSubmissionError(content: string, retry: SubmissionRecord | undefined, message?: string): SessionEvent {
  return { reason: 'error', message, draft: retry ? undefined : content };
}

/** DL-203：可按原意图编号原位重试的失败故事续写。 */
export interface StoryRetryState {
  intentId: string;
  errorCode: string | null;
}

export interface ConversationSnapshot extends PerformanceSnapshot {
  /** 同一窗口重新加载后行号会重新分配，旧演出资源不能复用。 */
  generation: number;
  pendingStage?: string;
  phoneMessages?: PerfRow[];
  phonePending?: boolean;
  phoneLiveText?: string;
  phoneHasOlder?: boolean;
  phoneBefore?: number | null;
  historyBefore?: number | null;
  phoneLoadingOlder?: boolean;
  phoneError?: string | null;
  phoneHistoryError?: string | null;
  phoneFailed?: boolean;
  pendingReceipt?: string;
  roleId: string;
  sceneImagesAvailable: boolean;
  latestSceneTarget: string | null;
  sceneRequests: ReadonlySet<string>;
  sceneRequestErrors: ReadonlyMap<string, SceneRequestError>;
  connection: ConnectionState;
  loading: boolean;
  loadError: string;
  windowId: string | null;
  windows: WindowView[];
  hasOlder: boolean;
  /** 通过引用直接定位、尚未与连续分页衔接的消息。 */
  detachedMessages?: ReadonlySet<string>;
  loadingOlder: boolean;
  historyMessages: PerfRow[];
  historyLoading: boolean;
  historyComplete: boolean;
  historyError: string;
  /** 已收下但未安排回复的原因；null 表示正常排队或正在生成。 */
  waitReason: string | null;
  /** 等待原因来自普通消息还是无用户消息的故事续写。 */
  waitKind: 'message' | 'story' | null;
  waitChannel?: MessageChannel;
  phoneRejected?: boolean;
  /** 当前窗口的对话模式；故事续写入口据此显示。 */
  dialogueMode: DialogueMode;
  /** 仅故事模式有效；关闭时不提供空输入续写。 */
  storyAutoContinue: boolean;
  submissionBlocked?: boolean;
  queueSync?: 'loading' | 'failed';
  /** 本窗口主动提交的发信或重试，确认前不显示已送达。 */
  submission: { kind: SubmissionKind; awaitingReceipt: boolean } | null;
  failedReply: FailedReplyView | null;
  /** DL-203：失败的本次故事续写；提供按原意图编号原位重试的入口。 */
  storyRetry: StoryRetryState | null;
  /** 最近一次发送因角色停止被拒绝：消息未入库，恢复后由用户再提交。 */
  roleRejected: boolean;
  /** 快照确认某条原提交已入库：页面据此收敛失败后恢复的草稿（283 §8 R02）。 */
  confirmedDraft: { content: string; sequence: number } | null;
  /** DL-204：当前窗口最新轮的文字操作能力；null 表示没有可操作轮次。 */
  latestTurn: LatestTurnView | null;
  /** DL-210：场景账本读取代际；窗口切换与回复收尾后递增。 */
  sceneStateRevision: number;
  /** DL-235：窗口内尚无真实用户消息、非开场白助手回复及在途执行时允许切换开场白。 */
  openingLocked: boolean;
  canSwitchOpening: boolean;
  /** 当前窗口激活的开场白正文（仅当窗口仅有开场白时非空）。 */
  activeOpeningContent: string | null;
}

export type SubmissionKind = 'send' | 'retry' | 'story';

export interface PendingReply {
  revision?: ProjectionRevision;
  projectedEntry?: MessageEntry;
  preparing?: { target: number; kind: 'first' | 'advance' | 'all' | 'terminal' };
  regenerates?: string;
  phoneText?: string;
  /** 已发布的现场原文只用于终态判断文档。逐句演出继续以句段和阅读位置为准。 */
  sceneText?: string;
  channel?: MessageChannel;
  stage?: string;
  receiptSummary?: string;
  submissionKind: SubmissionKind | null;
  /** 故事续写的意图编号；用于在 SSE 中认领无用户消息的执行。 */
  storyIntentId: string | null;
  executionId: string | null;
  outputEpoch?: number;
  replyMessageId: string | null;
  replySequence: number | null;
  replyCreatedAt: string | null;
  submittedMessageId: string | null;
  messageRecord: MessageView | null;
  /** DL-232：助手回复完成时随终态事件送达的交付文件。 */
  attachments?: MessageAttachmentView[];
  segments: SegmentView[];
  shown: number;
  terminal: string | null;
  error: string;
  awaitingExecution: boolean;
  startedAt: number;
  awaitingSubmission: boolean;
  bufferedEvents: StreamEventView[];
}

export interface SessionState {
  phoneRejected?: boolean;
  phoneBefore?: number | null;
  phoneLoading?: boolean;
  phoneError?: string | null;
  phoneHistoryError?: string | null;
  windows: WindowView[];
  windowId: string | null;
  loading: boolean;
  loadError: string;
  connection: ConnectionState;
  messages: MessageEntries;
  projections?: SessionProjectionCache;
  rowViews: SessionRowViews;
  extraSegments: Map<string, SegmentView[]>;
  pending: PendingReply | null;
  scenes: Map<string, SceneTaskView>;
  sceneRequests: Set<string>;
  sceneRequestErrors: Map<string, SceneRequestError>;
  sceneImagesAvailable: boolean;
  current: PerfRow | null;
  error: string;
  cursor: number;
  streamEpoch?: number;
  resetting?: boolean;
  /** 同窗控制帧只更新请求代际，不重新分配演出行号或中断已开始的声音。 */
  rowGeneration?: number;
  lastEventId: number;
  generation: number;
  nextBefore: number | null;
  loadingOlder: boolean;
  historyEntries: MessageEntries;
  historyLoading: boolean;
  historyError: string;
  /** 已收下但未安排回复：显示可读原因并释放输入区等待。 */
  wait: {
    kind: 'message' | 'story';
    reason: ConversationWaitReason;
    submissionId: string;
    /** 普通消息的原文；故事续写为空。 */
    content: string;
    /** 原消息标识：对应执行真正开始后清除等待（283 §4 R02）。 */
    messageId?: string;
    /** DL-208：这次等待来自动态答复时，重试仍按原提问结算。 */
    replyToMessageId?: string;
    /** 普通消息保留原始请求，重试不依赖分页后的消息投影。 */
    submission?: SubmissionRecord;
    failedReply?: FailedReplyView;
  } | null;
  failedReply: FailedReplyView | null;
  /** DL-203：可按原编号原位重试的失败故事续写。 */
  storyRetry: StoryRetryState | null;
  /** 发送被角色停止拒绝：消息未入库，保留草稿与原提交标识。 */
  roleRejected: boolean;
  /** 快照确认的原提交；同一窗口重新载入时据此清除重复草稿。 */
  confirmedDraft: { content: string; sequence: number } | null;
  /** DL-204：服务端返回的最新轮能力；渲染时再与本地消息对账。 */
  latestTurn: LatestTurnCapability | null;
  /** DL-204：本页刚软删除的消息，避免分页补读时立刻重新出现。 */
  locallyDeletedMessageIds: Set<string>;
  /** DL-210：场景账本读取代际；窗口切换与回复收尾后递增，弹窗据此重读。 */
  sceneStateRevision: number;
  /** DL-235：权威服务端开场白锁定状态（含软删墓碑与故事续写记录）。 */
  openingLocked: boolean;
}

/** 同一窗口的原提交记录，用于去重与快照确认。 */
export interface SubmissionRecord {
  channel?: MessageChannel;
  content: string;
  submissionId: string;
  startCursor: number;
  startStreamEpoch?: number;
  /** DL-208：动态答复的原提问；普通发送为空。 */
  replyToMessageId?: string | null;
  /** DL-232：同一提交标识的附件顺序与普通引用参与幂等身份。 */
  attachmentIds?: string[];
  references?: MessageReferenceInput[];
}

/** 拆出的模块共享同一份可变引用，调用时读取最新值。 */
export interface SessionContext {
  performance?: PerformanceController;
  clientId: string;
  presentation: PresentationProgress | null;
  nextGeneration: () => number;
  state: { current: SessionState };
  roleRef: { current: string };
  rowIds: { current: RowIdRegistry | null };
  source: { current: Pick<EventSource, 'close'> | null };
  submissions: { current: Map<string, SubmissionRecord> };
  /** 每个窗口尚未收尾的故事续写提交标识；重试复用避免重复意图。 */
  storySubmissions: { current: Map<string, string> };
  draftConfirmationSequence: { current: number };
  emit: (event: SessionEvent) => void;
  /** DL-204：重新读取窗口快照与 latestTurn，补齐别处改写后的消息投影。 */
  refresh: () => void;
}

export type SegmentAnnotationItem = {
  segmentId: string;
  outfitId?: string | null;
  homeAssetId?: string | null;
  spriteAssetId?: string | null;
  spriteMotion?: import('../types').SpriteMotion | null;
  voiceEmotion?: string | null;
};

// 首屏与向上翻页使用相同上限，避免在渲染进程构造整窗历史。
export const LIMIT = 40;

export function createEmptyState(): SessionState {
  return {
    windows: [],
    windowId: null,
    loading: false,
    loadError: '',
    connection: 'connecting',
    messages: new MessageEntries(),
    rowViews: new SessionRowViews(),
    extraSegments: new Map(),
    pending: null,
    scenes: new Map(),
    sceneRequests: new Set(),
    sceneRequestErrors: new Map(),
    sceneImagesAvailable: false,
    current: null,
    error: '',
    cursor: 0,
    lastEventId: 0,
    generation: 0,
    nextBefore: null,
    loadingOlder: false,
    historyEntries: new MessageEntries(),
    historyLoading: false,
    historyError: '',
    wait: null,
    failedReply: null,
    storyRetry: null,
    roleRejected: false,
    confirmedDraft: null,
    latestTurn: null,
    locallyDeletedMessageIds: new Set(),
    sceneStateRevision: 0,
    openingLocked: false
  };
}

export function pendingSubmission(submissionKind: SubmissionKind | null = null): PendingReply {
  return {
    submissionKind,
    storyIntentId: null,
    executionId: null, replyMessageId: null, replySequence: null, replyCreatedAt: null,
    submittedMessageId: null, messageRecord: null, segments: [], shown: 0, terminal: null,
    error: '', awaitingExecution: true, startedAt: Date.now(), awaitingSubmission: true, bufferedEvents: []
  };
}

/** 仅在揭示闸放行后确认位置。终态合入历史前仍保留当前输出的身份。 */
export function revealThrough(ctx: SessionContext, pending: PendingReply, shown: number) {
  pending.shown = shown;
  const { replyMessageId, executionId, outputEpoch } = pending;
  if (replyMessageId && executionId && outputEpoch && shown > 0) {
    ctx.presentation?.shown({ messageId: replyMessageId, executionId, outputEpoch }, shown);
  }
}

export function rememberScene(current: SessionState, task: SceneTaskView): void {
  current.scenes.set(task.taskId, newerSceneTask(current.scenes.get(task.taskId), task));
}

export function syntheticReplyRecord(pending: PendingReply, fallbackSequence: number): MessageView {
  if (pending.messageRecord) {
    return pending.attachments?.length
      ? { ...pending.messageRecord, attachments: pending.attachments }
      : pending.messageRecord;
  }
  const createdAt = pending.replyCreatedAt ?? new Date(pending.startedAt).toISOString();
  return {
    messageId: pending.replyMessageId ?? '',
    windowId: '',
    sender: 'assistant',
    content: '',
    sourcePlatform: 'nowadays',
    status: 'generating',
    sequence: pending.replySequence ?? fallbackSequence,
    submissionId: null,
    ...(pending.attachments?.length ? { attachments: pending.attachments } : {}),
    createdAt,
    updatedAt: createdAt
  };
}

/** 增量句段按 ID 合并；终态列表按原阅读进度收敛。 */
export function applySegmentPatch(
  existing: SegmentView[],
  incoming: SegmentView[],
  partial: boolean,
  shown = 0
): { segments: SegmentView[]; shown: number } {
  if (partial) return { segments: mergeSegments(existing, incoming), shown };
  return reconcileFinalSegments(existing, incoming, shown);
}

export function mergeSceneTask(previous: SceneTaskView | undefined, payload: StreamEventView, windowId: string): SceneTaskView {
  const status = typeof payload.status === 'string' ? payload.status as SceneTaskView['status'] : previous?.status ?? 'queued';
  return {
    taskId: String(payload.taskId),
    roleId: previous?.roleId ?? '',
    windowId: previous?.windowId ?? windowId,
    messageId: String(payload.messageId),
    executionId: previous?.executionId ?? '',
    trigger: payload.trigger === 'auto' ? 'auto' : 'manual',
    layerMode: payload.layerMode === 'full_scene' ? 'full_scene' : 'background',
    startSegmentId: String(payload.startSegmentId ?? previous?.startSegmentId ?? ''),
    endSegmentId: String(payload.endSegmentId ?? previous?.endSegmentId ?? ''),
    status,
    attempt: typeof payload.attempt === 'number' ? payload.attempt : previous?.attempt ?? 1,
    plan: (payload.plan as SceneTaskView['plan'] | null | undefined) ?? previous?.plan ?? null,
    errorCode: typeof payload.errorCode === 'string' ? payload.errorCode : payload.errorCode === null ? null : previous?.errorCode ?? null,
    errorSummary: typeof payload.errorSummary === 'string' ? payload.errorSummary : payload.errorSummary === null ? null : previous?.errorSummary ?? null,
    result: (payload.result as SceneTaskView['result'] | null | undefined) ?? previous?.result ?? null,
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

export function parseDate(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
