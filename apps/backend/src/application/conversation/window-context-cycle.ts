import { emotionalCause, selectDialogueSpans } from "../../domain/dialogue-excerpt.js";
import { messageOrigin, originName } from "../../domain/model.js";
import { archiveCausalUnit, WINDOW_SUMMARY_CHARS, type SummarySource } from "../../domain/summary-evidence.js";
import type Database from "better-sqlite3";
import type { ClaimedMessage, ConversationMessageView } from "../../domain/conversation.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/mobile-history.js";
import { LIVE_MESSAGE_SQL } from "../../storage/memory/experience-reference-store.js";
import { MessageAttachmentStore } from "../../storage/conversation/message-attachments.js";
import { MessageReferenceStore } from "../../storage/conversation/message-references.js";
import { hiddenStoryMessages } from "../../storage/conversation/story-history.js";

/** 60+n 周期默认参数（DL-223 / DL-202）。 */
export const DEFAULT_CYCLE_BASE_MESSAGES = 60;
export const DEFAULT_CYCLE_TRIGGER_NEW_MESSAGES = 20;
export const DEFAULT_CYCLE_TOKEN_PRESSURE_RATIO = 0.78;

export interface WindowContextStateRecord {
  windowId: string;
  roleId: string;
  summaryVersion: number;
  summaryText: string;
  coveredUntilSequence: number;
  historyLeftSequence: number;
  cycleStartSequence: number;
  updatedAt: string;
}

export interface WindowCyclePolicy {
  baseMessages?: number;
  triggerNewMessages?: number;
}

/** 同一份消息供近期原话和滚动摘要使用，来源由持久窗口决定，不能按本轮任务的计费类型反推。 */
export type CycleMessage = ConversationMessageView & { readonly autonomous?: true; readonly interactionKey?: string };

/** 出处来自已发表原件。把冲突前因、回应和修复的相邻原话绑定给局部核验使用。 */
export function compactionSources(messages: readonly CycleMessage[]): SummarySource[] {
  return messages.map((m, index) => {
    const span = selectDialogueSpans(m.content, 156, "compaction");
    // 回复可能只是对一个动作的猜想。局部核验回退时连同这次真实来句一起保留，不凭相邻顺序拼接问答。
    const paired = [messages[index - 1], messages[index + 1]].flatMap(other =>
      other && other.windowId === m.windowId && Math.abs(m.sequence - other.sequence) === 1 &&
      m.channel === other.channel && !!m.autonomous === !!other.autonomous &&
      ((m.interactionKey && m.interactionKey === other.interactionKey) ||
        emotionalCause.test(m.content) || emotionalCause.test(other.content)) ? [other.sequence] : []);
    return { sequence: m.sequence, speaker: m.sender === "user" ? "用户" : "角色", text: m.content,
      channel: m.autonomous ? "自主记录" : originName(messageOrigin(m)), inputChannel: m.channel ?? "scene",
      interrupted: m.status === "interrupted", paired, spans: span.spans,
      excerpt: span.stancePreserved && span.spans.length ? span.display : "" };
  });
}

export interface ProposedWindowCompaction {
  windowId: string;
  roleId: string;
  previousSummaryVersion: number;
  previousSummaryText: string;
  previousCoveredUntilSequence: number;
  /** 本次建议移出并交由摘要覆盖的终点消息序号。 */
  targetCoveredUntilSequence: number;
  /** 切换后新周期的左边界消息序号（已对齐完整交互起点）。 */
  proposedLeftSequence: number;
  /** 待移出并纳入新摘要的公开消息列表。 */
  evictedMessages: CycleMessage[];
  /** 触发时的最新已提交序号。 */
  latestCommittedSequence: number;
}

export interface CycleHistorySelection {
  state: WindowContextStateRecord;
  /** 固定左边界向右追加的已提交公开历史消息（不含 pending 与 generating）。 */
  messages: CycleMessage[];
  /** 当前周期内自左边界/起算点后新增的公开消息数 n。 */
  newMessagesCount: number;
  /** 是否达到阈值应触发后台整理（或被显式提前触发）。 */
  shouldCompact: boolean;
  /** 达到整理条件且存在可安全移出的完整交互段时返回整理计划。 */
  compaction: ProposedWindowCompaction | null;
}

export interface CommitWindowSummaryInput {
  windowId: string;
  roleId: string;
  expectedSummaryVersion: number;
  summaryText: string;
  coveredUntilSequence: number;
  proposedLeftSequence: number;
  latestCommittedSequence: number;
  now: string;
}

export type CommitWindowSummaryResult =
  | { committed: true; state: WindowContextStateRecord }
  | {
      committed: false;
      reason:
        | "EMPTY_SUMMARY"
        | "INSUFFICIENT_COVERAGE"
        | "STALE_VERSION"
        | "NON_MONOTONIC"
        | "INVALID_BOUNDARY";
    };

export interface WindowSummaryCompactorInput {
  roleId: string;
  windowId: string;
  previousSummary: string;
  previousCoveredUntilSequence: number;
  evictedMessages: readonly CycleMessage[];
  targetCoveredUntilSequence: number;
  signal: AbortSignal;
}

export interface WindowSummaryCompactorResult {
  summaryText: string;
  coveredUntilSequence: number;
}

export type WindowSummaryCompactor = (
  input: WindowSummaryCompactorInput,
) => Promise<WindowSummaryCompactorResult>;

interface WindowContextStateRow {
  window_id: string;
  role_id: string;
  summary_version: number;
  summary_text: string;
  covered_until_sequence: number;
  history_left_sequence: number;
  cycle_start_sequence: number;
  updated_at: string;
}

interface CommittedMessageRow {
  interaction_key: string | null;
  autonomous: 0 | 1;
  source_platform: string;
  channel: "scene" | "phone";
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  content: string;
  status: string;
  sequence: number;
  created_at: string;
}

function mapStateRow(row: WindowContextStateRow): WindowContextStateRecord {
  return {
    windowId: row.window_id,
    roleId: row.role_id,
    summaryVersion: row.summary_version,
    summaryText: row.summary_text,
    coveredUntilSequence: row.covered_until_sequence,
    historyLeftSequence: row.history_left_sequence,
    cycleStartSequence: row.cycle_start_sequence,
    updatedAt: row.updated_at,
  };
}

export function getWindowContextState(
  db: Database.Database,
  windowId: string,
): WindowContextStateRecord | null {
  const row = db
    .prepare(
      `SELECT window_id, role_id, summary_version, summary_text,
              covered_until_sequence, history_left_sequence, cycle_start_sequence, updated_at
       FROM window_context_states
       WHERE window_id = ?`,
    )
    .get(windowId) as WindowContextStateRow | undefined;
  return row === undefined ? null : mapStateRow(row);
}

/**
 * DL-204：轮次删改后安全校正窗口滚动摘要派生状态。
 *
 * 摘要文本只覆盖 `covered_until_sequence` 之前、已移出当前周期的消息：
 * - 删改落入已覆盖区间时，冻结的摘要文本已无法反映新正文/墓碑，直接删除该派生
 *   状态行，让下一次选史从仍然完整的消息表重建（不触碰消息、证据或序号）；
 * - 仅落在当前周期的起算基线上时，把 `cycle_start_sequence` 前移到变更点之前，
 *   让该消息在下一轮重新计入新增量，摘要文本本身仍然有效。
 *
 * 两个分支都只改派生状态，不物理删除任何消息。
 */
export function adjustWindowContextAfterMutation(
  db: Database.Database,
  windowId: string,
  sequence: number,
  now: string,
): "reset" | "cycle" | "unchanged" {
  const state = getWindowContextState(db, windowId);
  if (state === null) {
    return "unchanged";
  }
  if (sequence <= state.coveredUntilSequence) {
    db.prepare("DELETE FROM window_context_states WHERE window_id = ?").run(
      windowId,
    );
    return "reset";
  }
  if (sequence <= state.cycleStartSequence) {
    db.prepare(
      `UPDATE window_context_states
          SET cycle_start_sequence = ?, updated_at = ?
        WHERE window_id = ?`,
    ).run(Math.max(0, sequence - 1), now, windowId);
    return "cycle";
  }
  return "unchanged";
}

function listCommittedPublicMessages(
  db: Database.Database,
  roleId: string,
  windowId: string,
  fromSequence: number,
  pendingIds: ReadonlySet<string>,
  through = Number.MAX_SAFE_INTEGER,
  visibleTail?: ReadonlySet<string>,
): CycleMessage[] {
  const firstPending = pendingIds.size === 0 ? null : db.prepare(
    "SELECT MIN(sequence) AS sequence FROM messages WHERE window_id = ? AND message_id IN (SELECT value FROM json_each(?))",
  ).get(windowId, JSON.stringify([...pendingIds])) as { sequence: number | null };
  const rows = db
    .prepare(
      `SELECT message_id, window_id, sender,
              CASE WHEN sender='user' THEN processed_by_execution_id ELSE execution_id END AS interaction_key,
              CASE WHEN status='interrupted' AND sender='assistant' THEN COALESCE(
                (SELECT published_text FROM execution_outputs WHERE message_id=m.message_id ORDER BY output_epoch DESC LIMIT 1), content)
                ELSE content END AS content, status, sequence, created_at, channel, source_platform,
              (SELECT w.source = 'nowadays-autonomy' FROM windows w WHERE w.window_id = m.window_id) AS autonomous
       FROM messages m
       WHERE window_id = ? AND status != 'generating' AND ${LIVE_MESSAGE_SQL}
         AND sequence BETWEEN ? AND ?
         AND (sender <> 'user' OR processed_by_execution_id IS NOT NULL OR sequence < ?)
         AND ${DESKTOP_MODEL_MESSAGE_SQL}
       ${visibleTail ? "AND m.message_id NOT IN (SELECT value FROM json_each(?)) ORDER BY sequence DESC LIMIT ?" : "ORDER BY sequence ASC"}`,
    )
    .all(windowId, fromSequence, through, firstPending?.sequence ?? Number.MAX_SAFE_INTEGER,
      ...(visibleTail ? [JSON.stringify([...visibleTail]), DEFAULT_CYCLE_BASE_MESSAGES] : [])) as CommittedMessageRow[];
  if (visibleTail) rows.reverse();
  const filtered = rows.filter((row) => !pendingIds.has(row.message_id));
  const attachmentsByMessage = new MessageAttachmentStore(db, roleId).listViewsForMessages(
    filtered.map((row) => row.message_id),
  );
  const referencesByMessage = new MessageReferenceStore(db, roleId).listViewsForMessages(
    filtered.map((row) => row.message_id), {activeTargetsOnly: true},
  );
  return filtered.map((row) => {
    const attachments = attachmentsByMessage.get(row.message_id);
    const references = referencesByMessage.get(row.message_id);
    return {
      messageId: row.message_id,
      windowId: row.window_id,
      sender: row.sender,
      channel: row.channel,
      sourcePlatform: row.source_platform,
      ...(row.autonomous && { autonomous: true as const }),
      ...(!row.autonomous && row.interaction_key && { interactionKey: row.interaction_key }),
      content: row.content,
      status: row.status,
      sequence: row.sequence,
      createdAt: row.created_at,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(references && references.length > 0 ? { references } : {}),
    };
  });
}

/** 引用只按目标原件投影，不改写这次输入或其附件。 */
export function visibleReferences<T extends ClaimedMessage>(message: T, hidden: ReadonlySet<string>): T {
  if (!message.references?.some(ref => hidden.has(ref.messageId))) return message;
  return { ...message, references: message.references.filter(ref => !hidden.has(ref.messageId)) };
}

/** 仅为本轮构建视图。压缩和左边界仍按完整的已发布历史结算，之后推进时刻可以重新看到原摘要。 */
export function projectCycleHistory(db: Database.Database, cycle: CycleHistorySelection | null, storyTime?: string) {
  const state = cycle?.state ?? null;
  const messages = cycle?.messages ?? [];
  const hidden = state && storyTime !== undefined
    ? hiddenStoryMessages(db, state.roleId, state.windowId, storyTime, true) : new Set<string>();
  if (!state || !hidden.size) return { state, messages, hidden };
  const visible = messages.filter(m => !hidden.has(m.messageId)).map(m => visibleReferences(m, hidden));
  if (!state.summaryText || !db.prepare(`SELECT 1 FROM messages
      WHERE window_id=? AND sequence<=? AND message_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(state.windowId, state.coveredUntilSequence, JSON.stringify([...hidden]))) {
    return { state, messages: visible, hidden };
  }
  // 旧摘要可能一句合并多个时刻，不能靠解析序号删句。按原有摘要预算，回读可见前史中最近的一段原话。
  const prefix = listCommittedPublicMessages(db, state.roleId, state.windowId, 1, new Set(), state.coveredUntilSequence, hidden);
  const lines: string[] = [];
  let remaining = WINDOW_SUMMARY_CHARS;
  for (const source of compactionSources(prefix).reverse()) {
    const line = archiveCausalUnit(source).text;
    if (line.length > remaining) break;
    lines.unshift(line);
    remaining -= line.length + 1;
  }
  return { state: { ...state, summaryText: lines.join("\n") }, messages: visible, hidden };
}

/** 最多回读一个基础窗口的已压缩原件，历史再长也不扩大查询。 */
export function readCompactablePrefix(db: Database.Database, input: Pick<WindowSummaryCompactorInput,
    "roleId" | "windowId" | "previousSummary" | "previousCoveredUntilSequence">): CycleMessage[] {
  const end = input.previousCoveredUntilSequence;
  if (!input.previousSummary || end < 1) return [];
  const state = getWindowContextState(db, input.windowId);
  if (state?.roleId !== input.roleId || state.coveredUntilSequence !== end || state.summaryText !== input.previousSummary) return [];
  const start = Math.max(1, end - DEFAULT_CYCLE_BASE_MESSAGES + 1);
  const prefix = listCommittedPublicMessages(db, input.roleId, input.windowId, start, new Set(), end);
  // 不把带缺口的原文冒充完整前史。已撤销、删除或清理的内容不从其它来源补齐。
  return prefix.length === end - start + 1 ? prefix : [];
}

/**
 * 读取本窗口由 V35 故事自动续写（`story_continue_intents` 领取执行）产出的助手消息。
 * 这些消息是没有用户轮的真实续写起点，可安全作为历史左边界。
 */
export function listStoryContinuationMessageIds(
  db: Database.Database,
  windowId: string,
): ReadonlySet<string> {
  const rows = db
    .prepare(
      `SELECT m.message_id AS message_id
         FROM messages m
         JOIN executions e ON e.execution_id = m.execution_id
         JOIN story_continue_intents s ON s.intent_id = e.story_intent_id
        WHERE m.window_id = ? AND m.sender = 'assistant'
          AND ${LIVE_MESSAGE_SQL}
          AND s.window_id = m.window_id`,
    )
    .all(windowId) as Array<{ message_id: string }>;
  return new Set(rows.map((row) => row.message_id));
}

/**
 * 寻找保留最近约 targetKeep 条消息时的左边界索引，并对齐到完整交互起点。
 *
 * - 普通对话以 user 消息作为一轮交互起点，向前对齐保留完整问答对；
 * - 故事自动续写是无用户轮的连续助手发言，`continuationMessageIds`（V35
 *   `story_continue_intents` 领取执行产出的消息）可作为真实续写起点；
 * - 回溯与后寻都限制在最近 targetKeep 条内（可验证有界行为），界内没有可用
 *   起点时直接从目标索引开始，避免连续续写一直退到很早的 user 消息或首索引。
 */
export function alignKeepStartIndex(
  messages: readonly CycleMessage[],
  targetKeep: number,
  continuationMessageIds?: ReadonlySet<string>,
): number {
  if (messages.length <= targetKeep) return 0;
  const index = messages.length - targetKeep;
  const key = messages[index]?.interactionKey;
  if (key) {
    let start = index;
    // 旧导入可能复用同一执行编号，已经回复过的轮次和不同渠道不能一起回退。
    while (start > 0 && messages[start - 1]?.interactionKey === key &&
        messages[start - 1]?.sender === "user" && messages[start - 1]?.channel === messages[index]?.channel) start--;
    if (messages[start]?.sender === "user") return start;
  }
  const isTurnStart = (message: ConversationMessageView | undefined): boolean =>
    message !== undefined &&
    (message.sender === "user" || continuationMessageIds?.has(message.messageId) === true);
  // 优先向前微调到当前交互起点，仅在最近 targetKeep 条范围内回溯；下界 >= 1 确保前向压缩不会退回 index=0（B-03）。
  const lowerBound = Math.max(1, index - targetKeep);
  for (let cursor = index; cursor >= lowerBound; cursor -= 1) {
    if (isTurnStart(messages[cursor])) return cursor;
  }
  // 界内没有前置起点时，在同一有界范围内向后寻找最近起点，避免过度移出历史。
  const upperBound = Math.min(messages.length - 1, index + targetKeep);
  for (let cursor = index + 1; cursor <= upperBound; cursor += 1) {
    if (isTurnStart(messages[cursor])) return cursor;
  }
  // 连续续写段在界内没有 user 起点：直接从目标索引开始，保证 30+n 周期仍可压缩。
  return index;
}

/**
 * 按 30+n 策略读取本轮已提交历史并评估是否应触发周期整理（DL-202）：
 * - 周期内固定 history_left_sequence，只向右追加已提交公开消息；
 * - 达到新增阈值 T（或收到 token 压力提前整理请求）时，规划新左边界与待移出段，
 *   但绝不直接切换状态，直到摘要成功覆盖全部移出消息后经 tryCommitWindowSummary 原子切换。
 */
export function selectCycleHistory(
  db: Database.Database,
  roleId: string,
  windowId: string,
  pendingIds: ReadonlySet<string>,
  now: string,
  policy: WindowCyclePolicy = {},
  forceEarlyCompaction = false,
): CycleHistorySelection {
  const baseMessages = Math.max(2, policy.baseMessages ?? DEFAULT_CYCLE_BASE_MESSAGES);
  const triggerNewMessages = Math.max(
    1,
    policy.triggerNewMessages ?? DEFAULT_CYCLE_TRIGGER_NEW_MESSAGES,
  );
  const continuationMessageIds = listStoryContinuationMessageIds(db, windowId);

  let state = getWindowContextState(db, windowId);
  if (state === null) {
    const allCommitted = listCommittedPublicMessages(db, roleId, windowId, 1, pendingIds);
    // 首次建态或摘要重置后，必须从最早未覆盖的已提交消息起算，禁止跳过未摘要前缀造成覆盖区间缺口。
    const leftSequence = allCommitted[0]?.sequence ?? 1;
    const cycleStartSequence = 0;
    db.prepare(
      `INSERT OR IGNORE INTO window_context_states
       (window_id, role_id, summary_version, summary_text, covered_until_sequence,
        history_left_sequence, cycle_start_sequence, updated_at)
       VALUES (?, ?, 0, '', 0, ?, ?, ?)`,
    ).run(windowId, roleId, leftSequence, cycleStartSequence, now);
    state = getWindowContextState(db, windowId) ?? {
      windowId,
      roleId,
      summaryVersion: 0,
      summaryText: "",
      coveredUntilSequence: 0,
      historyLeftSequence: leftSequence,
      cycleStartSequence,
      updatedAt: now,
    };
  }

  const messages = listCommittedPublicMessages(
    db,
    roleId,
    windowId,
    Math.max(1, state.historyLeftSequence),
    pendingIds,
  );
  const latestSeq = messages.at(-1)?.sequence ?? state.cycleStartSequence;
  // n：当已有明确 cycleStartSequence 时计算周期新增公开消息数；初始冷窗时计算超出基础 30 条的增量。
  const newMessagesCount =
    state.cycleStartSequence > 0
      ? messages.filter((item) => item.sequence > state!.cycleStartSequence).length
      : Math.max(0, messages.length - baseMessages);

  // token 压力提前整理且消息数未超 baseMessages 时，缩减保留上限以保证 > 6 条历史可被腾挪（B-03）。
  const effectiveKeep =
    forceEarlyCompaction && messages.length <= baseMessages
      ? Math.max(6, Math.floor(messages.length / 2))
      : baseMessages;
  const shouldCompact =
    (newMessagesCount >= triggerNewMessages || forceEarlyCompaction) &&
    messages.length > effectiveKeep;

  let compaction: ProposedWindowCompaction | null = null;
  if (shouldCompact) {
    const keepIndex = alignKeepStartIndex(
      messages,
      effectiveKeep,
      continuationMessageIds,
    );
    if (keepIndex > 0) {
      // 兼容旧状态行（历史左边界已前移但 coveredUntilSequence 仍为 0）：把未覆盖的前缀一并纳入本次摘要。
      const uncoveredPrefix =
        state.coveredUntilSequence === 0 && state.historyLeftSequence > 1
          ? listCommittedPublicMessages(db, roleId, windowId, 1, pendingIds, state.historyLeftSequence - 1)
          : [];
      const evicted = [...uncoveredPrefix, ...messages.slice(0, keepIndex)];
      const proposedLeft = messages[keepIndex]!.sequence;
      const targetCoveredUntil = evicted.at(-1)!.sequence;
      if (
        proposedLeft > state.historyLeftSequence &&
        targetCoveredUntil > state.coveredUntilSequence
      ) {
        compaction = {
          windowId,
          roleId,
          previousSummaryVersion: state.summaryVersion,
          previousSummaryText: state.summaryText,
          previousCoveredUntilSequence: state.coveredUntilSequence,
          targetCoveredUntilSequence: targetCoveredUntil,
          proposedLeftSequence: proposedLeft,
          evictedMessages: evicted,
          latestCommittedSequence: latestSeq,
        };
      }
    }
  }

  return {
    state,
    messages,
    newMessagesCount,
    shouldCompact,
    compaction,
  };
}

/**
 * 原子切换窗口滚动摘要与新左边界（DL-202）：
 * 仅当摘要非空、覆盖终点覆盖全部准备移出的历史且版本号/序号单调推进时才提交；
 * 否则保持旧周期材料原样可用，避免丢失未覆盖历史。
 */
export function tryCommitWindowSummary(
  db: Database.Database,
  input: CommitWindowSummaryInput,
): CommitWindowSummaryResult {
  const summaryText = input.summaryText.trim();
  if (summaryText.length === 0) {
    return { committed: false, reason: "EMPTY_SUMMARY" };
  }
  if (input.proposedLeftSequence <= 1) {
    return { committed: false, reason: "INVALID_BOUNDARY" };
  }
  return db.transaction((): CommitWindowSummaryResult => {
    const current = getWindowContextState(db, input.windowId);
    if (current === null || current.roleId !== input.roleId || current.summaryVersion !== input.expectedSummaryVersion) {
      return { committed: false, reason: "STALE_VERSION" };
    }
    if (
      input.proposedLeftSequence <= current.historyLeftSequence ||
      input.coveredUntilSequence <= current.coveredUntilSequence
    ) {
      return { committed: false, reason: "NON_MONOTONIC" };
    }
    // 核对即将移出区间内的最后一条已提交公开消息，确认新摘要确实覆盖了全部待移出历史。
    const lastEvicted = db
      .prepare(
        `SELECT MAX(sequence) AS max_seq
         FROM messages m
         WHERE window_id = ? AND status != 'generating' AND ${LIVE_MESSAGE_SQL}
           AND ${DESKTOP_MODEL_MESSAGE_SQL}
           AND sequence >= ? AND sequence < ?`,
      )
      .get(
        input.windowId,
        Math.max(1, current.historyLeftSequence),
        input.proposedLeftSequence,
      ) as { max_seq: number | null } | undefined;
    const requiredCoveredUntil = lastEvicted?.max_seq ?? input.proposedLeftSequence - 1;
    if (input.coveredUntilSequence < requiredCoveredUntil) {
      return { committed: false, reason: "INSUFFICIENT_COVERAGE" };
    }
    if (input.coveredUntilSequence > requiredCoveredUntil) {
      return { committed: false, reason: "INVALID_BOUNDARY" };
    }
    // 核对新左边界对应的消息是完整交互起点（若仍存在且为非 user，拒绝错切）。
    const boundaryRow = db
      .prepare(
        `SELECT sender FROM messages m
         WHERE window_id = ? AND sequence = ? AND status != 'generating'
           AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}`,
      )
      .get(input.windowId, input.proposedLeftSequence) as
      | { sender: "user" | "assistant" }
      | undefined;
    if (boundaryRow === undefined) {
      return { committed: false, reason: "INVALID_BOUNDARY" };
    }

    const nextVersion = current.summaryVersion + 1;
    const nextCycleStart = Math.max(
      input.latestCommittedSequence,
      input.proposedLeftSequence,
    );
    db.prepare(
      `UPDATE window_context_states
       SET summary_version = ?,
           summary_text = ?,
           covered_until_sequence = ?,
           history_left_sequence = ?,
           cycle_start_sequence = ?,
           updated_at = ?
       WHERE window_id = ? AND summary_version = ?`,
    ).run(
      nextVersion,
      summaryText,
      input.coveredUntilSequence,
      input.proposedLeftSequence,
      nextCycleStart,
      input.now,
      input.windowId,
      input.expectedSummaryVersion,
    );
    const updated = getWindowContextState(db, input.windowId)!;
    return { committed: true, state: updated };
  })();
}

/** 渲染周期稳定材料中的窗口滚动历史摘要块；未生成摘要时返回空串。 */
export function formatWindowRollingSummary(
  state: WindowContextStateRecord | null,
): string {
  if (state === null || state.summaryVersion <= 0 || state.summaryText.trim().length === 0) {
    return "";
  }
  return [
    `当前窗口早期历史滚动摘要（版本 v${state.summaryVersion}，覆盖至消息序号 #${state.coveredUntilSequence}）。旧问题和猜想只属于当时的说话人，当时没说透的，可以一直留着。仅作早先谈话脉络参考，不能单凭摘要认定授权、约定成立或承诺已履行。冲突时以近期原话或已纠偏的长期记忆为准，核对原话可用 history_lookup。`,
    state.summaryText.trim(),
  ].join("\n");
}
