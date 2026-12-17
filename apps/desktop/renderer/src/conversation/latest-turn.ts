/**
 * DL-204：直接对话最新轮的文字操作能力投影与纯逻辑。
 *
 * 服务端提供 `MessagePageView.latestTurn`（强类型 capability）时以服务端为准；
 * 旧服务端没有该字段时，按本页已加载消息保守推导最后一轮，历史轮次保持只读。
 * 工具续行、主动分享等「不可重新生成」保护只能由服务端 capability 判定。
 */
import { ApiError } from '../api';
import { errorText } from '../lib/error-text';
import type {
  LatestRoundSnapshotView,
  LatestTurnCapability,
  LatestTurnWriteState
} from './api-types';

/** 纯逻辑只依赖这些字段，便于测试与 EventSource 之外复用。 */
export interface LatestTurnMessageLike {
  messageId: string;
  sender: 'user' | 'assistant';
  sequence: number;
  status: string;
  submissionId?: string | null;
}

export interface LatestTurnOperation {
  canEdit: boolean;
  canDelete: boolean;
  canRegenerate: boolean;
}

export interface LatestTurnView {
  executionId: string | null;
  latestMessageId: string;
  state: LatestTurnWriteState;
  messageIds: ReadonlySet<string>;
  deletedMessageIds: ReadonlySet<string>;
  operations: ReadonlyMap<string, LatestTurnOperation>;
  /** `server` 表示含工具/主动分享保护；`derived` 仅为旧服务端兜底。 */
  source: 'server' | 'derived';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSender(value: unknown): value is 'user' | 'assistant' {
  return value === 'user' || value === 'assistant';
}

function normalizeState(value: unknown): LatestTurnWriteState {
  return value === 'earlier' || value === 'in_progress' ? value : 'writable';
}

/** 把服务端 capability 校验成可用于渲染的视图；字段不完整时返回 null，退回推导。 */
export function normalizeLatestTurn(value: LatestTurnCapability | null | undefined): LatestTurnView | null {
  if (!value || typeof value !== 'object') return null;
  if (!isNonEmptyString(value.windowId) || !isNonEmptyString(value.latestMessageId)) return null;
  if (!Array.isArray(value.messageIds) || !Array.isArray(value.messages)) return null;
  const deleted = Array.isArray(value.deletedMessageIds) ? value.deletedMessageIds.filter(isNonEmptyString) : [];
  const deletedSet = new Set(deleted);
  const messageIds = value.messageIds.filter(isNonEmptyString).filter(messageId => !deletedSet.has(messageId));
  const operations = new Map<string, LatestTurnOperation>();
  for (const item of value.messages) {
    if (!item || !isNonEmptyString(item.messageId) || !isSender(item.sender)) continue;
    if (deletedSet.has(item.messageId)) continue;
    operations.set(item.messageId, {
      canEdit: item.canEdit === true,
      canDelete: item.canDelete === true,
      canRegenerate: item.canRegenerate === true
    });
  }
  return {
    executionId: isNonEmptyString(value.executionId) ? value.executionId : null,
    latestMessageId: value.latestMessageId,
    state: normalizeState(value.state),
    messageIds: new Set(messageIds),
    deletedMessageIds: new Set(deleted),
    operations,
    source: 'server'
  };
}

function ordered(messages: readonly LatestTurnMessageLike[]): readonly LatestTurnMessageLike[] {
  for (let i = 1; i < messages.length; i++) {
    if (messages[i - 1].sequence > messages[i].sequence) {
      return [...messages].sort((left, right) => left.sequence - right.sequence);
    }
  }
  return messages;
}

/**
 * 最后一轮的消息边界（旧服务端兜底）。
 *
 * 末尾是用户消息时取连续用户块；末尾是助手回复时只把这条回复与其紧邻的
 * 连续用户块归入本轮，不越过更早的助手回复。删空本轮用户消息或故事/主动
 * 回复后不会误把上一轮用户消息重新开放为可编辑。
 */
export function latestRoundMessages(messages: readonly LatestTurnMessageLike[]): LatestTurnMessageLike[] {
  const items = ordered(messages);
  if (items.length === 0) return [];
  const last = items.length - 1;
  let start = last;
  if (items[last].sender === 'user') {
    while (start > 0 && items[start - 1].sender === 'user') start -= 1;
    return items.slice(start);
  }
  if (last > 0 && items[last - 1].sender === 'user') {
    start = last - 1;
    while (start > 0 && items[start - 1].sender === 'user') start -= 1;
  }
  return items.slice(start);
}

/**
 * 旧服务端兜底：按已加载消息推导最后一轮。
 *
 * 无法识别工具续行/主动分享，因此保守地只对已收尾的助手回复开放重生成；
 * 服务端 capability 接入后由服务端覆盖。
 */
export function deriveLatestTurn(
  messages: readonly LatestTurnMessageLike[],
  busy: boolean
): LatestTurnView | null {
  const items = ordered(messages);
  if (items.length === 0) return null;
  const round = latestRoundMessages(items);
  if (round.length === 0) return null;
  const hasUserMessage = round.some(message => message.sender === 'user');
  const operations = new Map<string, LatestTurnOperation>();
  for (const message of round) {
    operations.set(message.messageId, {
      canEdit: !busy && message.sender === 'user',
      canDelete: !busy,
      // 旧服务端无法区分删空用户消息与主动分享；没有用户消息时不猜可重生成。
      canRegenerate: !busy && hasUserMessage && message.sender === 'assistant' && message.status !== 'generating'
    });
  }
  return {
    executionId: null,
    latestMessageId: items[items.length - 1].messageId,
    state: busy ? 'in_progress' : 'writable',
    messageIds: new Set(round.map(message => message.messageId)),
    deletedMessageIds: new Set(),
    operations,
    source: 'derived'
  };
}

function withBusy(view: LatestTurnView, busy: boolean): LatestTurnView {
  if (!busy || view.state === 'in_progress') return view;
  const operations = new Map<string, LatestTurnOperation>();
  for (const messageId of view.operations.keys()) {
    operations.set(messageId, { canEdit: false, canDelete: false, canRegenerate: false });
  }
  return { ...view, state: 'in_progress', operations };
}

/**
 * 服务端能力与本地消息对账：capability 仍覆盖本页最新消息时以服务端为准，
 * 发送新消息后页面快照可能尚未刷新，此时退回推导，避免误开放上一轮。
 */
export function resolveLatestTurn(
  capability: LatestTurnCapability | null | undefined,
  messages: readonly LatestTurnMessageLike[],
  busy: boolean
): LatestTurnView | null {
  const normalized = normalizeLatestTurn(capability);
  if (normalized === null) return deriveLatestTurn(messages, busy);
  const items = ordered(messages);
  const latestVisible = items.at(-1)?.messageId ?? null;
  const covered = latestVisible === null
    || normalized.latestMessageId === latestVisible
    || normalized.messageIds.has(latestVisible)
    || normalized.deletedMessageIds.has(latestVisible);
  // 末轮已删空：服务端只剩墓碑，不能再退回可见的上一轮授权。
  if (!covered && normalized.messageIds.size === 0 && normalized.deletedMessageIds.size > 0) {
    return withBusy(normalized, busy);
  }
  if (!covered) return deriveLatestTurn(messages, busy);
  return withBusy(normalized, busy);
}

export function operationFor(view: LatestTurnView | null, messageId: string): LatestTurnOperation | null {
  return view?.operations.get(messageId) ?? null;
}

/**
 * 编辑/删除成功后，服务端返回的紧凑轮次快照覆盖本地 capability 的边界；
 * 已有逐条操作资格若仍属于本轮则保留，新消息保守关闭，等页面刷新再校准。
 * 旧服务端（无 capability）不创建视图。
 */
export function applyLatestRoundSnapshot(
  previous: LatestTurnView | null,
  round: LatestRoundSnapshotView,
  messages: readonly LatestTurnMessageLike[]
): LatestTurnView | null {
  if (previous === null) return null;
  const visible = new Set(round.messageIds);
  const deleted = new Set(round.deletedMessageIds);
  const byId = new Map(messages.map(message => [message.messageId, message]));
  const operations = new Map<string, LatestTurnOperation>();
  for (const messageId of visible) {
    const known = previous.operations.get(messageId);
    if (known !== undefined) {
      operations.set(messageId, known);
      continue;
    }
    const message = byId.get(messageId);
    if (!message) continue;
    operations.set(messageId, {
      canEdit: round.state === 'writable' && message.sender === 'user',
      canDelete: round.state === 'writable',
      canRegenerate: false
    });
  }
  return {
    executionId: round.executionId,
    latestMessageId: round.latestMessageId,
    state: normalizeState(round.state),
    messageIds: visible,
    deletedMessageIds: deleted,
    operations,
    source: previous.source
  };
}

const LATEST_TURN_ERROR_TEXT: Record<string, string> = {
  LATEST_MESSAGE_NOT_FOUND: '这条消息已经不在当前对话里了。',
  LATEST_MESSAGE_WINDOW_MISMATCH: '这条消息不属于当前窗口。',
  LATEST_MESSAGE_WINDOW_NOT_DIRECT: '这个窗口不支持消息操作。',
  LATEST_MESSAGE_EARLIER_ROUND: '只能操作最后一轮消息，较早的轮次是只读的。',
  LATEST_MESSAGE_ROUND_IN_PROGRESS: '本轮仍在处理中，请先等待或取消任务。',
  LATEST_MESSAGE_DELETED: '这条消息已经被删除。',
  LATEST_MESSAGE_NOT_USER: '只有用户消息可以编辑文字。',
  LATEST_MESSAGE_CONTENT_REQUIRED: '消息内容不能为空。',
  LATEST_MESSAGE_REGENERATE_UNSUPPORTED: '这轮回复来自主动分享或工具续行，不能重新生成。',
  LATEST_MESSAGE_REGENERATE_NO_USER: '这一轮没有用户消息，暂时不能重新生成。'
};

/** DL-204 错误码转可读提示；未知错误沿用通用错误文案。 */
export function latestTurnErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code !== null) {
    const mapped = LATEST_TURN_ERROR_TEXT[error.code];
    if (mapped) return mapped;
  }
  return errorText(error);
}

export type ReplyTargetLoss = 'none' | 'ours' | 'external';

/**
 * DL-208：等待锚点消失时的归属判断。
 * `ours` 表示本次页面已提交答复，安静收尾；`external` 表示另一处已结算，
 * 必须保留草稿并给出反馈，不能悄悄当普通消息发送。
 */
export function replyTargetLoss(
  selected: string | null,
  awaiting: ReadonlySet<string>,
  settledByUs: ReadonlySet<string>
): ReplyTargetLoss {
  if (selected === null || awaiting.has(selected)) return 'none';
  return settledByUs.has(selected) ? 'ours' : 'external';
}
