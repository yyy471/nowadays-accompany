import { ExperienceResolver } from "../memory/experience-resolver.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/mobile-history.js";
import { directAudience, type ExperienceAudience } from "../../domain/experience-visibility.js";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { ClaimedMessage, ConversationMessageView, ConversationTool } from "../../domain/conversation.js";
import type { MemoryDelivery, ModelMessage } from "../../domain/model.js";
import { formatMessageWithAttachments } from "../../domain/message-attachment.js";
import { memoryQueryTokens, recallTopics } from "../../domain/memory-query-tokens.js";
import { MessageAttachmentStore } from "../../storage/conversation/message-attachments.js";
import { MessageReferenceStore } from "../../storage/conversation/message-references.js";
import { hiddenStoryMessages } from "../../storage/conversation/story-history.js";
import { SPOKEN_REPLY_SQL, VISIBLE_HISTORY_MESSAGE_SQL } from "../../storage/memory/evidence.js";
import { contextTerms } from "./context-terms.js";
import { agreementHint, mentionsAgreement, possibleRevision, type HistoryQuoteProjection } from "./dialogue-continuity.js";
import { readsInExcerpt, savedMemoryReads } from "../memory/memory-read-projection.js";
import type { RoleAccess } from "../role/role-access.js";
import { correctionSignal, rankRecallHistory, type RecallHistoryInput, type RecallHistoryResult, type RecallHistoryRow } from "./recall-history-retrieval.js";

export { isUserSelfCorrection } from "./recall-history-retrieval.js";

const lookupSchema = z.object({
  kind: z.enum(["message", "tool", "internal", "evidence"]).optional(),
  id: z.string().min(1).max(512).optional(),
  query: z.string().trim().max(500).optional(),
  scope: z.enum(["window", "task", "spoken", "user_quote"]).default("window"),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  nearby: z.number().int().min(0).max(3).default(0),
  includeCorrections: z.boolean().default(false),
});

interface HistoryScope {
  roleId: string;
  windowId: string;
  taskId: string | null;
  scope: "window" | "task";
  storyTime?: string;
}

export type WebToolProjection = (db: Database.Database, roleId: string, toolCallId: string) => string | undefined;

interface HistoryRow {
  kind: "message" | "tool" | "internal" | "evidence";
  id: string;
  evidenceId: string | null;
  label: string;
  status: string;
  content: string;
  occurredAt: string;
  background: 0 | 1;
  channel: "scene" | "phone" | "qq" | "autonomy" | null;
  memoryReads?: MemoryDelivery[];
}

// 必须先筛掉不可见原话，再分页、截断候选或推断更正关系。
const visibleStoryMessage = "m.message_id NOT IN (SELECT value FROM json_each(@hiddenIds))";

// 可直接追溯业务主键；窗口与任务范围均以执行／消息归属关联表验证。
// 原话和世界书按当前可见内容读取。发起或回复互聊的回执也含话题与参与者，只有原会话可从专用通道取回。
const historyRowsSql = `
  WITH candidates AS (
    SELECT 'message' AS kind, m.message_id AS id, ev.evidence_id AS evidenceId,
           m.sender AS label, m.status, m.content, m.created_at AS occurredAt, 0 AS background,
           CASE WHEN w.source = 'nowadays-autonomy' THEN 'autonomy'
                WHEN m.source_platform = 'qq' THEN 'qq' ELSE m.channel END AS channel
      FROM messages m JOIN windows w ON w.window_id = m.window_id
      LEFT JOIN evidence_records ev ON ev.role_id = w.role_id AND ev.source_kind = 'message'
        AND ev.source_id = m.message_id
     WHERE w.role_id = @roleId AND ${VISIBLE_HISTORY_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL} AND ${visibleStoryMessage}
       AND (m.content <> '' OR EXISTS (
         SELECT 1 FROM message_attachments ma
         WHERE ma.message_id = m.message_id AND ma.status = 'committed'
       ))
       AND ((@scope = 'spoken' AND m.is_opening = 0 AND ${SPOKEN_REPLY_SQL})
         OR (@scope = 'user_quote' AND m.sender = 'user' AND m.source_platform = 'nowadays'
           AND m.processed_by_execution_id IS NOT NULL AND ev.evidence_id IS NOT NULL
           AND w.source = 'nowadays' AND EXISTS (SELECT 1 FROM windows cw
             WHERE cw.role_id = @roleId AND cw.window_id = @windowId AND cw.source = 'nowadays'))
         OR (@scope = 'window' AND m.window_id = @windowId)
         OR (@scope = 'task' AND ev.task_id = @taskId)
         OR (@scope = 'task' AND EXISTS (
           SELECT 1 FROM executions x JOIN execution_tasks xt USING (execution_id)
            WHERE x.role_id = @roleId AND xt.task_id = @taskId AND x.trigger_message_id = m.message_id
         )))
    UNION ALL
    SELECT 'tool', t.tool_call_id, ev.evidence_id, t.tool_name, r.status,
           json_object('status',r.status, 'diagnosticCode',r.diagnostic_code,
             'result',json(r.adapted_result_json)), r.saved_at,
           EXISTS(SELECT 1 FROM tool_call_mode_events mode
             WHERE mode.tool_call_id = t.tool_call_id AND mode.mode = 'background'), NULL
      FROM tool_calls t JOIN executions x USING (execution_id) JOIN tool_results r USING (tool_call_id)
      LEFT JOIN evidence_records ev ON ev.role_id = x.role_id AND ev.source_kind = 'tool_result'
        AND ev.source_id = t.tool_call_id
     WHERE x.role_id = @roleId
       AND t.tool_name NOT IN ('worldbook_lookup', 'history_lookup', 'role_chat_reply', 'app_role_chat_start')
       AND ((@scope = 'window' AND x.window_id = @windowId)
         OR (@scope = 'task' AND t.task_id = @taskId))
    UNION ALL
    SELECT 'evidence', ev.source_id, ev.evidence_id, '网页已读原文',
           ev.source_status, '', ev.occurred_at, 0, NULL
      FROM evidence_records ev
     WHERE ev.role_id = @roleId AND ev.source_kind = 'tool_result'
       AND ev.source_id LIKE 'web-reading:%'
       AND ((@scope = 'window' AND ev.window_id = @windowId)
         OR (@scope = 'task' AND ev.task_id = @taskId))
    UNION ALL
    SELECT 'internal', json_extract(s.payload_json, '$.internalStepKey'), NULL,
           json_extract(s.payload_json, '$.toolName'),
           json_extract(s.payload_json, '$.outcome.status'),
           json_extract(s.payload_json, '$.outcome'), s.created_at, 0, NULL
      FROM execution_stream_events s
     WHERE s.role_id = @roleId AND s.event_type = 'tool_result_saved'
       AND json_extract(s.payload_json, '$.toolName') NOT IN ('worldbook_lookup', 'history_lookup', 'role_chat_reply', 'app_role_chat_start')
       AND NOT (json_extract(s.payload_json, '$.toolName') = 'memory_query'
         AND COALESCE(json_extract(s.payload_json, '$.outcome.adaptedResult.action'),
                      json_extract(s.payload_json, '$.outcome.rawResponse.action'), '') IN ('evidence', 'summary_evidence'))
       AND json_type(s.payload_json, '$.internalStepKey') = 'text'
       AND json_type(s.payload_json, '$.outcome') = 'object'
       AND ((@scope = 'window' AND s.window_id = @windowId)
         OR (@scope = 'task' AND json_extract(s.payload_json, '$.taskId') = @taskId))
       AND s.stream_event_id = (
         SELECT max(newer.stream_event_id) FROM execution_stream_events newer
          WHERE newer.execution_id = s.execution_id AND newer.event_type = 'tool_result_saved'
            AND json_extract(newer.payload_json, '$.internalStepKey') =
                json_extract(s.payload_json, '$.internalStepKey')
       )
  ), matches AS (
    -- 切换为剧情时钟后，旧的现实日程回执也不能经检索或按编号取回。
    SELECT * FROM candidates WHERE @realClock OR kind NOT IN ('tool','internal')
      OR label NOT IN ('autonomy_schedule','autonomy_schedule_update','autonomy_schedule_cancel','autonomy_schedule_list')
  )
`;

interface DirectHistoryMessage {
  id: string;
  windowId: string;
  sequence: number;
  sender: "user" | "assistant";
  channel: "scene" | "phone";
  occurredAt: string;
  content: string;
  status: string;
}

const DIRECT_HISTORY_CONTENT_LIMIT = 4000;
const directHistorySql = `
  SELECT m.message_id AS id, m.window_id AS windowId, m.sequence, m.sender,
         m.channel, m.created_at AS occurredAt, substr(m.content, 1, ${DIRECT_HISTORY_CONTENT_LIMIT}) AS content, m.status
    FROM messages m JOIN windows w USING (window_id)
   WHERE w.role_id = @roleId AND w.source = 'nowadays' AND m.source_platform = 'nowadays'
     AND ${DESKTOP_MODEL_MESSAGE_SQL}
     AND ${VISIBLE_HISTORY_MESSAGE_SQL} AND m.is_opening = 0 AND length(trim(m.content)) > 0
     AND (m.sender = 'assistant' OR EXISTS (SELECT 1 FROM evidence_records er
       WHERE er.role_id = @roleId AND er.source_kind = 'message' AND er.source_id = m.message_id))
`;

/** 从本轮来句向前核对原文。摘要边界可以跨过，删除、未完成及依赖其他材料的消息不能跨过。 */
export function dialogueFactHistory(
  db: Database.Database, roleId: string, windowId: string, executionId: string, pending: readonly ClaimedMessage[],
  storyTime?: string,
): ConversationMessageView[] {
  const first = pending[0];
  const channel = first?.channel ?? "scene";
  if (!first || first.sequence <= 1 || pending.some((m, i) =>
    m.windowId !== windowId || m.sequence !== first.sequence + i || (m.channel ?? "scene") !== channel ||
    !m.content.trim() || m.attachments?.length || m.references?.length) ||
    !canReadUserQuotes(db, roleId, windowId, executionId)) return [];

  // 重新生成或恢复可能改变领取关系。不能用另一轮的输入作为取证上界。
  const claimed = db.prepare(`SELECT message_id AS id FROM messages
    WHERE window_id = ? AND sequence BETWEEN ? AND ? AND claimed_by_execution_id = ?
      AND channel = ? AND sender = 'user' AND status = 'received'
      AND processed_by_execution_id IS NULL AND deleted_at IS NULL ORDER BY sequence`)
    .all(windowId, first.sequence, first.sequence + pending.length - 1, executionId, channel) as { id: string }[];
  if (claimed.length !== pending.length || claimed.some((row, i) => row.id !== pending[i]!.messageId)) return [];

  const rows = db.prepare(directHistorySql + `
    AND m.window_id = @windowId AND m.sequence BETWEEN @start AND @through
    AND m.status = CASE m.sender WHEN 'user' THEN 'received' ELSE 'completed' END
    AND length(m.content) <= ${DIRECT_HISTORY_CONTENT_LIMIT} AND instr(m.content, char(0)) = 0
    AND NOT EXISTS (SELECT 1 FROM message_attachments a WHERE a.message_id = m.message_id AND a.status = 'committed')
    AND NOT EXISTS (SELECT 1 FROM message_references r WHERE r.source_message_id = m.message_id)
    ORDER BY m.sequence DESC`).all({
      roleId, windowId, start: Math.max(1, first.sequence - 32), through: first.sequence - 1,
    }) as DirectHistoryMessage[];
  const hidden = hiddenStoryMessages(db, roleId, windowId, storyTime, false, rows.map(row => row.id));
  const result: ConversationMessageView[] = [];
  for (const { id, occurredAt, ...message } of rows) {
    if (hidden.has(id) || message.sequence !== first.sequence - result.length - 1 || !message.content.trim()) break;
    result.push({ ...message, messageId: id, createdAt: occurredAt });
  }
  return result.reverse();
}

const HISTORY_CONTEXT_CHARS = 500;

/**
 * 回到压缩前谈过的具体话题时，把最近一处相关问答作为可裁剪的引文。
 * 不依赖角色卡、场景字段或记忆模型。旧提议与紧接着的答复放在一起，避免取一方的话推断双方意愿。
 */
export function earlierExchange(
  db: Database.Database, roleId: string, windowId: string, executionId: string, through: number, query: string,
  recent: readonly ConversationMessageView[], project?: (projection: HistoryQuoteProjection) => void,
  storyTime?: string,
): string | undefined {
  if (through <= 0) return;
  const { tokens, extra } = recallTopics(query.slice(-500));
  const terms = [...tokens, ...extra]
    .filter(t => t.length >= 2 && t.length <= 16 && !/^(?:能不能|一下子|我们|你说|你们|你想|到底|还是|刚才|现在|自己|要不要|可以|这个|那个|东西|愿意|一起|是不是|今天|晚上|上午|下午|然后|时候|怎么|事情)$/u.test(t));
  // 追问“我到底答应了什么”往往没有两个实词。允许用连续老消息找一处可消歧的提议及回应。
  const checkAgreement = mentionsAgreement(query) || /提议|陪我|你来|要不要/u.test(query);
  if ((terms.length < 2 && !checkAgreement) || !canReadUserQuotes(db, roleId, windowId, executionId)) return;
  // 只查当前窗口较近的已压缩区间。沿用历史工具的可见性、来源限制，每次读取当前仍有效的正文。
  const candidates = db.prepare(directHistorySql + " AND m.window_id=@windowId AND m.sequence BETWEEN @start AND @through ORDER BY m.sequence")
    .all({ roleId, windowId, start: Math.max(1, through - 63), through }) as DirectHistoryMessage[];
  const hidden = hiddenStoryMessages(db, roleId, windowId, storyTime, false, candidates.map(row => row.id));
  const rows = candidates.filter(row => !hidden.has(row.id));
  if (checkAgreement && rows.at(-1)?.sequence === through &&
      (!recent.length || recent[0]?.sequence === through + 1) &&
      !db.prepare("SELECT 1 FROM message_references WHERE role_id=? AND source_message_id IN (SELECT value FROM json_each(?)) LIMIT 1")
        .get(roleId, JSON.stringify(rows.map(m => m.id)))) {
    const covered = rows.map(m => ({ ...m, messageId: m.id, createdAt: m.occurredAt }));
    const cue = agreementHint([...covered, ...recent], [query], project);
    if (cue) return cue;
  }
  // 明确问约定时，找不到一组可核实的连续问答就不退回孤立摘录。最近一次改口可能在压缩线另一侧。
  const asksBack = /还记得|记不记得|怎么(?:答复|说|回)|当时|原话|上回|上次|那次|之前|先前|以前|说过|提过|聊过|问过|有没有过|回忆|后来呢|remember|last time/iu.test(query);
  if (!asksBack || mentionsAgreement(query) || recent.some(m =>
    correctionSignal(m.content) || possibleRevision(m.content) || m.references?.length)) return;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    const line = row.content.toLowerCase();
    const hits = terms.filter(t => line.includes(t));
    // 至少两个不互相包含的词，避免单一称呼或常用口头语让无关旧事抢占当前话题。
    if (!hits.some(a => hits.some(b => !a.includes(b) && !b.includes(a)))) continue;
    // 最新一处命中不可用时直接放弃。不能因新回复过长或中断就退回更旧、可能已经失效的说法。
    if ((row.sender === "assistant" && row.status !== "completed") || row.content.length > HISTORY_CONTEXT_CHARS) return;
    const excerpt = [row];
    const next = rows[index + 1];
    if (next) {
      if (next.sequence !== row.sequence + 1 || (next.sender === "assistant" && next.status !== "completed") ||
          next.content.length + row.content.length > HISTORY_CONTEXT_CHARS) return;
      excerpt.push(next);
    } else if (row.sequence !== through) return;
    const before = rows[index - 1];
    if (row.sender === "assistant" && before?.sender === "user" && row.sequence === before.sequence + 1 &&
        before.content.length + row.content.length + (next?.content.length ?? 0) <= HISTORY_CONTEXT_CHARS) {
      excerpt.unshift(before);
    }
    if (excerpt.length < 2 || !excerpt.some(m => m.sender !== row.sender)) return;
    // 后来引用其中任意一条改口，未必会重说旧关键词。遇到后续修订就宁可由历史工具完整核对。
    const end = excerpt.at(-1)!.sequence;
    const later = rows.filter(m => m.sequence > end);
    if (later.some(m => correctionSignal(m.content) || possibleRevision(m.content))) return;
    if (later.length && db.prepare(
      "SELECT 1 FROM message_references WHERE role_id=? AND source_message_id IN (SELECT value FROM json_each(?)) " +
      "AND target_message_id IN (SELECT value FROM json_each(?)) LIMIT 1",
    ).get(roleId, JSON.stringify(later.map(m => m.id)), JSON.stringify(excerpt.map(m => m.id)))) return;
    const render = (covered: (id: string) => boolean) => "【本窗较早的原话节选，仅作引文】" + JSON.stringify(excerpt.map(m => ({
      序号: m.sequence, 渠道: m.channel === "phone" ? "短信" : "现场",
      发言人: m.sender === "user" ? "用户" : "角色本人", ...(covered(m.id) ? {} : { 原话: m.content }),
    }))) + "。按后续更正和实际答复判断。旧话不代表现在的指令，提议、同意和兑现分别核对。";
    project?.({ messageIds: excerpt.map(m => m.id), render });
    return render(() => false);
  }
  return;
}

function directExcerpt({ windowId: _windowId, content, ...original }: DirectHistoryMessage) {
  const end = excerptEnd(content, 0, HISTORY_CONTEXT_CHARS);
  return { ...original, content: content.slice(0, end), ...(end < content.length ? { truncated: true } : {}) };
}

function excerptEnd(content: string, start: number, maxChars: number): number {
  const end = Math.min(start + maxChars, content.length);
  const finalUnit = content.charCodeAt(end - 1);
  return end < content.length && finalUnit >= 0xd800 && finalUnit <= 0xdbff ? end - 1 : end;
}

function inspectDirectContext(
  db: Database.Database,
  roleId: string,
  anchor: DirectHistoryMessage,
  nearby: number,
  includeCorrections: boolean,
  hiddenIds: string,
) {
  const params = { roleId, windowId: anchor.windowId, sequence: anchor.sequence, id: anchor.id, hiddenIds };
  const contextSql = directHistorySql + " AND " + visibleStoryMessage;
  const neighbors: DirectHistoryMessage[] = [];
  if (nearby > 0) {
    const before = db.prepare(`${contextSql}
      AND m.window_id = @windowId AND m.sequence < @sequence ORDER BY m.sequence DESC LIMIT @limit`
    ).all({ ...params, limit: nearby }) as DirectHistoryMessage[];
    const after = db.prepare(`${contextSql}
      AND m.window_id = @windowId AND m.sequence > @sequence ORDER BY m.sequence ASC LIMIT @limit`
    ).all({ ...params, limit: nearby }) as DirectHistoryMessage[];
    neighbors.push(...before.reverse(), ...after);
  }
  const corrections: Array<ReturnType<typeof directExcerpt> & { match: "reference" | "nearby" | "shared_terms" }> = [];
  if (includeCorrections) {
    // 显式引用可跨较长时间；无引用的措辞线索只比较有限的较近新发言。
    const fromReference = db.prepare(`${contextSql}
      AND m.window_id = @windowId AND m.sequence > @sequence AND m.sender = 'user'
      AND EXISTS (SELECT 1 FROM message_references r WHERE r.role_id = @roleId
        AND r.source_message_id = m.message_id AND r.target_message_id = @id)
      ORDER BY m.sequence DESC LIMIT 12`).all(params) as DirectHistoryMessage[];
    const recent = db.prepare(`${contextSql}
      AND m.window_id = @windowId AND m.sequence > @sequence AND m.sender = 'user'
      ORDER BY m.sequence DESC LIMIT 60`).all(params) as DirectHistoryMessage[];
    const linked = new Set(fromReference.map(({ id }) => id));
    const candidates = new Map([...fromReference, ...recent].map((row) => [row.id, row]));
    const anchorTokens = new Set(memoryQueryTokens(anchor.content, "auto"));
    for (const row of candidates.values()) {
      if (linked.has(row.id)) {
        corrections.push({ ...directExcerpt(row), match: "reference" });
      } else if (correctionSignal(row.content)) {
        const matched = memoryQueryTokens(row.content, "auto").filter((token) => anchorTokens.has(token));
        if (row.sequence - anchor.sequence <= 3) corrections.push({ ...directExcerpt(row), match: "nearby" });
        else if (matched.some((token) => token.length >= 3) || matched.length >= 2) corrections.push({ ...directExcerpt(row), match: "shared_terms" });
      }
      if (corrections.length === 3) break;
    }
  }
  return {
    ...(nearby > 0 ? { nearby: neighbors.map(directExcerpt) } : {}),
    ...(includeCorrections ? { possibleCorrections: corrections.sort((left, right) => left.sequence - right.sequence) } : {}),
  };
}

export function historyLookupTool(
  roleId: string, access: RoleAccess, webProjection?: WebToolProjection, audience?: ExperienceAudience,
): ConversationTool {
  return {
    name: "history_lookup",
    source: "memory",
    description: "查窗口/任务历史，按 id 回查原话、邻近消息和更正。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { enum: ["message", "tool", "internal", "evidence"] },
        id: { type: "string" },
        query: { type: "string" },
        scope: { enum: ["window", "task", "spoken", "user_quote"] },
        offset: { type: "integer", minimum: 0 },
        nearby: { type: "integer", minimum: 0, maximum: 3 },
        includeCorrections: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async execute(args, context) {
      const parsed = lookupSchema.safeParse(args);
      if (!parsed.success) {
        return { status: "failed", diagnosticCode: "HISTORY_LOOKUP_INVALID" };
      }
      const { scope, kind, id, query, offset, nearby, includeCorrections } = parsed.data;
      const expanded = nearby > 0 || includeCorrections;
      if (expanded && (id === undefined || (kind !== undefined && kind !== "message" && kind !== "evidence"))) {
        return { status: "failed", diagnosticCode: "HISTORY_CONTEXT_REQUIRES_MESSAGE" };
      }
      if (scope === "user_quote" && !id && !query) {
        return { status: "failed", diagnosticCode: "HISTORY_QUERY_REQUIRED" };
      }
      if (scope === "task" && context.taskId === null) {
        return { status: "failed", diagnosticCode: "HISTORY_TASK_REQUIRED" };
      }
      const memoryReads: MemoryDelivery[] = [];
      const result = access.withStore(roleId, ({ business, paths }) => {
        if ((expanded || scope === "user_quote") && !canReadUserQuotes(business.db, roleId, context.windowId, context.executionId)) {
          return id ? { entry: null, nextOffset: null } : { entries: [], nextOffset: null };
        }
        const { hiddenIds, project, realClock } = historyProjection(business.db, roleId, scope === "window" ? context.windowId : undefined,
          audience ?? directAudience(roleId, context.windowId, "scene"), webProjection, paths.workspaceDir);
        const params = { roleId, windowId: context.windowId, taskId: context.taskId, scope, hiddenIds, realClock };
        if (id !== undefined) {
          const row = business.db.prepare(`${historyRowsSql}
            SELECT * FROM matches WHERE (id = @id OR evidenceId = @id)
              AND (@kind IS NULL OR @kind = 'evidence' AND evidenceId = @id OR kind = @kind)
            LIMIT 1`).get({ ...params, id, kind: kind ?? null }) as HistoryRow | undefined;
          if (row === undefined) return { entry: null, nextOffset: null };
          const anchor = expanded ? business.db.prepare(`${directHistorySql} AND m.message_id = @id`)
            .get({ roleId, id: row.id }) as DirectHistoryMessage | undefined : undefined;
          if (expanded && !anchor) return { entry: null, nextOffset: null };
          const { content, channel, background: _background, memoryReads: reads, ...entry } = anchor
            ? row : project(row);
          const end = excerptEnd(content, offset, 2_000);
          if (reads) memoryReads.push(...readsInExcerpt(content, entry.label, reads, offset, end));
          return {
            entry: { ...entry, ...(channel === null ? {} : { channel }), ...(anchor ? { sequence: anchor.sequence } : {}), content: content.slice(offset, end), offset },
            nextOffset: end < content.length ? end : null,
            ...(anchor ? inspectDirectContext(business.db, roleId, anchor, nearby, includeCorrections, hiddenIds) : {}),
          };
        }
        const pageSize = 10;
        const rows = business.db.prepare(`${historyRowsSql}
          SELECT * FROM matches
           WHERE (@kind IS NULL OR kind = @kind OR @kind = 'evidence' AND evidenceId IS NOT NULL)
           ORDER BY occurredAt DESC, id DESC`).iterate({ ...params, kind: kind ?? null });
        const entries = [];
        const search = query?.toLowerCase() ?? "";
        let matched = 0;
        for (const candidate of rows) {
          const { content, channel, background: _background, memoryReads: reads, ...row } = project(candidate as HistoryRow);
          if (search && !row.label.toLowerCase().includes(search) && !content.toLowerCase().includes(search)) continue;
          if (matched++ < offset) continue;
          const hit = search ? content.toLowerCase().indexOf(search) : -1;
          const start = Math.max(0, hit - 32);
          if (reads && entries.length < pageSize) memoryReads.push(...readsInExcerpt(content, row.label, reads, start, start + 120));
          entries.push({ ...row, ...(channel === null ? {} : { channel }), snippet: (start ? "…" : "") + content.slice(start, start + 120) });
          if (entries.length > pageSize) break;
        }
        return {
          entries: entries.slice(0, pageSize),
          nextOffset: entries.length > pageSize ? offset + pageSize : null,
        };
      });
      return { status: "success", adaptedResult: result, ...(memoryReads.length && { memoryReads }) };
    },
  };
}

function canReadUserQuotes(db: Database.Database, roleId: string, windowId: string, executionId: string): boolean {
  // 故事自动续写执行没有自己的用户消息（V35 story_continue_intents 领取），
  // 此时继承同窗口本机直接会话的执行范围；仍要求所有用户消息都来自本机直接对话，
  // 既不把续写内部提示当用户原话，也不放宽到外部/自主窗口。
  const row = db.prepare(`WITH caller AS (
    SELECT x.execution_id, x.rowid AS ordinal, x.trigger_type, x.window_id, x.story_intent_id
      FROM executions x JOIN windows w USING (window_id)
    WHERE x.execution_id=? AND x.role_id=? AND x.window_id=? AND w.source='nowadays'
  ), origin AS (
    SELECT execution_id FROM caller
    UNION SELECT prior.execution_id FROM caller c JOIN execution_tasks et USING (execution_id)
      JOIN execution_tasks ancestor ON ancestor.task_id=et.task_id
      JOIN executions prior ON prior.execution_id=ancestor.execution_id
      WHERE c.trigger_type='tool_result' AND et.relation IN ('initiates','continues')
        AND ancestor.relation IN ('initiates','continues') AND prior.role_id=? AND prior.rowid<=c.ordinal
    UNION SELECT session.execution_id FROM caller c
      JOIN story_continue_intents s ON s.intent_id=c.story_intent_id
        AND s.window_id=c.window_id AND s.role_id=?
      JOIN executions session ON session.window_id=c.window_id AND session.role_id=?
        AND session.rowid<=c.ordinal
  )
  SELECT COUNT(*) AS total, COUNT(CASE WHEN m.source_platform='nowadays' AND w.source='nowadays' THEN 1 END) AS direct
    FROM origin JOIN executions x USING (execution_id)
    JOIN messages m ON m.message_id=x.trigger_message_id OR m.claimed_by_execution_id=x.execution_id OR m.processed_by_execution_id=x.execution_id
    JOIN windows w ON w.window_id=m.window_id WHERE m.sender='user' AND m.deleted_at IS NULL`).get(
    executionId, roleId, windowId, roleId, roleId, roleId,
  ) as {total:number; direct:number};
  return row.total > 0 && row.direct === row.total;
}

/** 主动查阅每次从现有可见消息取原文，执行事件里保存的旧回执不参与搜索。 */
export function lookupRecallHistory(
  roleId: string,
  access: RoleAccess,
  context: { windowId: string; executionId: string; audience: ExperienceAudience },
  input: RecallHistoryInput,
): RecallHistoryResult {
  return access.withStore(roleId, ({ business: { db } }) => {
    const { windowId, executionId } = context;
    if (!canReadUserQuotes(db, roleId, windowId, executionId)) {
      return { available: false, messages: [], corrections: [], worldbookClues: [] };
    }
    const current = db.prepare(`
      SELECT x.created_at AS occurredAt, x.trigger_message_id AS triggerId
        FROM executions x WHERE x.role_id = @roleId AND x.window_id = @windowId AND x.execution_id = @executionId
    `).get({ roleId, windowId, executionId }) as { occurredAt: string; triggerId: string | null } | undefined;
    if (!current) return { available: false, messages: [], corrections: [], worldbookClues: [] };
    const hidden = hiddenStoryMessages(db, roleId, input.windowOnly ? windowId : undefined, context.audience.storyTime);
    const hiddenIds = JSON.stringify([...hidden]);
    const params = { roleId, windowId, executionId, hiddenIds, ...current };
    const requests = db.prepare(`
      SELECT m.message_id AS id, m.sequence, m.content, m.deleted_at AS deletedAt
        FROM messages m WHERE m.window_id = @windowId AND m.sender = 'user'
          AND (m.message_id = @triggerId OR m.claimed_by_execution_id = @executionId OR m.processed_by_execution_id = @executionId)
        ORDER BY m.sequence ASC
    `).all(params) as { id: string; sequence: number; content: string; deletedAt: string | null }[];
    const activeRequests = requests.filter(({ deletedAt }) => deletedAt === null);
    const currentReferences = readRecallReferences(db, roleId, activeRequests.map(({ id }) => id));
    const historySql = `
      SELECT m.message_id AS id, e.evidence_id AS evidenceId, m.window_id AS windowId, m.sequence, m.sender,
             m.channel, m.created_at AS occurredAt, m.content, m.status
        FROM messages m JOIN windows w USING (window_id)
        LEFT JOIN evidence_records e ON e.role_id = w.role_id AND e.source_kind = 'message' AND e.source_id = m.message_id
       WHERE w.role_id = @roleId AND w.source = 'nowadays' AND m.source_platform = 'nowadays'
         AND ${DESKTOP_MODEL_MESSAGE_SQL} AND ${visibleStoryMessage}
         AND ${VISIBLE_HISTORY_MESSAGE_SQL} AND m.is_opening = 0 AND length(trim(m.content)) > 0
         AND (m.sender = 'user' OR ${SPOKEN_REPLY_SQL})
         AND (@windowOnly = 0 OR m.window_id = @windowId)
         AND (@registeredUserQuotesOnly = 0 OR m.sender <> 'user' OR e.evidence_id IS NOT NULL)
         AND (m.window_id = @windowId AND @beforeSequence IS NOT NULL AND m.sequence < @beforeSequence
           OR (m.window_id <> @windowId OR @beforeSequence IS NULL) AND m.created_at < @occurredAt)
    `;
    const scope = {
      ...params,
      beforeSequence: requests[0]?.sequence ?? null,
      windowOnly: Number(input.windowOnly === true),
      registeredUserQuotesOnly: Number(input.registeredUserQuotesOnly === true),
    };
    const queryTermsSql = `EXISTS (SELECT 1 FROM json_each(@terms) WHERE instr(lower(m.content), value) > 0)`;
    const byRecency = `ORDER BY m.created_at DESC, m.sequence DESC, m.message_id`;
    return rankRecallHistory({
      input,
      currentTexts: activeRequests.slice(-4).map(({ content }) => content),
      currentReferences: currentReferences.map(({ targetId }) => targetId),
      reader: {
        byIds(messageIds, evidenceIds) {
          if (!messageIds.length && !evidenceIds.length) return [];
          // 两条索引路径分别用消息主键与证据主键，避免因日期或候选数量挡住远处的明确引用。
          const directIds = db.prepare(`
            SELECT source_id AS id FROM evidence_records WHERE role_id = @roleId AND source_kind = 'message'
              AND evidence_id IN (SELECT value FROM json_each(@ids))
          `).all({ roleId, ids: JSON.stringify(evidenceIds) }) as { id: string }[];
          return db.prepare(`${historySql} AND m.message_id IN (SELECT value FROM json_each(@ids))`)
            .all({ ...scope, ids: JSON.stringify([...new Set([...messageIds, ...directIds.map(({ id }) => id)])]) }) as RecallHistoryRow[];
        },
        byTerms(terms) {
          if (!terms.length) return [];
          return db.prepare(`${historySql} AND (@sender IS NULL OR m.sender = @sender)
            AND ${queryTermsSql} ${byRecency} LIMIT 320`)
            .iterate({ ...scope, sender: input.sender ?? null, terms: JSON.stringify(terms) }) as IterableIterator<RecallHistoryRow>;
        },
        linked(anchorIds) {
          if (!anchorIds.length) return [];
          const ids = JSON.stringify([...new Set(anchorIds)]);
          const directLinks = (column: "target_message_id" | "source_message_id") => db.prepare(`
            SELECT r.source_message_id AS sourceId, r.target_message_id AS targetId
              FROM message_references r JOIN messages m ON m.message_id = r.source_message_id
             WHERE r.${column} IN (SELECT value FROM json_each(@ids))
               AND r.role_id = @roleId AND r.target_kind = 'message' AND m.sender = 'user' AND m.deleted_at IS NULL
               AND ${visibleStoryMessage} AND r.target_message_id NOT IN (SELECT value FROM json_each(@hiddenIds))
             ORDER BY m.sequence DESC LIMIT 48
          `).all({ roleId, ids, hiddenIds }) as { sourceId: string; targetId: string }[];
          return [...directLinks("target_message_id"), ...directLinks("source_message_id")];
        },
        later(anchor, terms) {
          if (!terms.length) return [];
          return db.prepare(`${historySql} AND m.window_id = @anchorWindow AND m.sequence > @anchorSequence
            AND m.sender = 'user' AND ${queryTermsSql} ORDER BY m.sequence DESC LIMIT 60`)
            .iterate({ ...scope, anchorWindow: anchor.windowId, anchorSequence: anchor.sequence, terms: JSON.stringify(terms) }) as IterableIterator<RecallHistoryRow>;
        },
        nextUser(anchor) {
          return db.prepare(`${historySql} AND m.window_id = @anchorWindow AND m.sender = 'user'
            AND m.sequence = (SELECT min(u.sequence) FROM messages u WHERE u.window_id = @anchorWindow
              AND u.sender = 'user' AND u.sequence > @anchorSequence AND u.sequence <= @anchorSequence + 3)`)
            .get({ ...scope, anchorWindow: anchor.windowId, anchorSequence: anchor.sequence }) as RecallHistoryRow | undefined;
        },
      },
    });
  });
}

function readRecallReferences(db: Database.Database, roleId: string, messageIds: readonly string[]) {
  if (!messageIds.length) return [];
  return db.prepare(`
    SELECT r.target_message_id AS targetId FROM message_references r JOIN json_each(@ids) i ON i.value = r.source_message_id
     WHERE r.role_id = @roleId AND r.target_kind = 'message'
  `).all({ roleId, ids: JSON.stringify(messageIds) }) as { targetId: string }[];
}

/** 取回显式引用与匹配的原文，即使原文已早于运行时的近期窗口。 */
export function findAgentEvidence(
  db: Database.Database,
  scope: HistoryScope,
  query: string,
  existing: readonly ModelMessage[],
  seedTaskHistory: boolean,
  webProjection?: WebToolProjection,
  allowFuzzyMessages = true,
): ModelMessage[] {
  const terms = contextTerms(query);
  const identifiers = new Set(query.match(/[a-z0-9][a-z0-9:_-]{7,511}/gi) ?? []);
  if (!terms.length && identifiers.size === 0 && !seedTaskHistory) return [];
  const ids = new Set(existing.flatMap(({ source }) =>
    [source?.messageId, source?.toolCallId, source?.internalStepKey, source?.evidenceId],
  ));
  const scopes: HistoryScope[] = scope.taskId === null ? [scope] : [scope, { ...scope, scope: "task" }];
  const audience = directAudience(scope.roleId, scope.windowId, "scene");
  if (scope.storyTime !== undefined) audience.storyTime = scope.storyTime;
  // 自动取证先在库内选出必要的旧回执。实际入选的日记由出站 projectMessages 核对文件，避免逐条读取整窗历史。
  const { hiddenIds, project, realClock } = historyProjection(db, scope.roleId, scope.taskId === null ? scope.windowId : undefined,
    audience, webProjection);
  const selected = new Map<string, { row: HistoryRow; scope: HistoryScope["scope"] }>();
  for (const searchScope of scopes) {
    const isContinuation = seedTaskHistory && searchScope.scope === "task";
    const ranked: Array<{ row: HistoryRow; relevance: number }> = [];
    const rows = db.prepare(`${historyRowsSql}
      SELECT * FROM matches ORDER BY occurredAt DESC, id DESC`).iterate({ ...searchScope, hiddenIds, realClock });
    let taskFacts = 0;
    for (const candidate of rows) {
      const raw = candidate as HistoryRow;
      if (ids.has(raw.id)) continue;
      const isSeed = isContinuation && (raw.kind === "tool" || raw.kind === "internal") && taskFacts++ < 40;
      // 后台完成的调用在原任务第一次带回模型时可送达候选片段；一般回查以已读范围为准。
      const mayDeliver = isContinuation && raw.background === 1 && raw.status === "success";
      const exact = identifiers.has(raw.id) || (raw.evidenceId !== null && identifiers.has(raw.evidenceId));
      // 直聊由有出处的引文核对旧话，不将历史提问作为当前用户消息重放。保留按 ID 的取证和工具回执。
      if (!exact && !allowFuzzyMessages && raw.kind === "message") continue;
      if (!exact && raw.kind === "evidence") continue;
      const row = mayDeliver ? raw : project(raw);
      // 当前经历由记忆索引召回。旧工具回执只在续原任务或明确回查时使用，避免已纠正的快照再次混入日常对话。
      if (!isSeed && !exact && row.kind === "internal" && row.memoryReads?.length) continue;
      const haystack = `${row.label}\n${row.content}`.toLowerCase();
      const relevance = exact ? 1000 : terms.filter((term) => haystack.includes(term)).length;
      if (isSeed || exact) selected.set(row.id, { row, scope: searchScope.scope });
      if (relevance > 0 && !exact && !isSeed) {
        ranked.push({ row, relevance });
        ranked.sort((a, b) => b.relevance - a.relevance);
        if (ranked.length > 16) ranked.pop();
      }
    }
    for (const { row } of ranked) {
      selected.set(row.id, { row, scope: searchScope.scope });
    }
  }
  return [...selected.values()]
    .sort((a, b) => a.row.occurredAt.localeCompare(b.row.occurredAt))
    .map(({ row, scope }) => historyMessage(row, scope, seedTaskHistory && scope === "task", true));
}

function historyProjection(db: Database.Database, roleId: string, windowId: string | undefined,
  audience: ExperienceAudience, webProjection?: WebToolProjection, workspaceDir?: string) {
  const hidden = hiddenStoryMessages(db, roleId, windowId, audience.storyTime);
  const resolver = new ExperienceResolver(db, roleId, audience, workspaceDir);
  return {
    realClock: Number(audience.storyTime === undefined),
    hiddenIds: JSON.stringify([...hidden]),
    project: (row: HistoryRow) => projectRow(db, roleId, row, hidden, resolver, webProjection),
  };
}

function projectRow(db: Database.Database, roleId: string, row: HistoryRow, hidden: ReadonlySet<string>,
  resolver: ExperienceResolver, webProjection?: WebToolProjection): HistoryRow {
  if (row.kind === "message") {
    const attachments = new MessageAttachmentStore(db, roleId).listViewsForMessages([row.id]).get(row.id);
    const references = new MessageReferenceStore(db, roleId).listViewsForMessages([row.id], { activeTargetsOnly: true })
      .get(row.id)?.filter(ref => !hidden.has(ref.messageId));
    if (
      (attachments === undefined || attachments.length === 0) &&
      (references === undefined || references.length === 0)
    ) {
      return row;
    }
    return {
      ...row,
      content: formatMessageWithAttachments(row.content, attachments, null, references),
    };
  }
  if (row.kind === "internal") {
    const outcome = JSON.parse(row.content);
    const reads = outcome.memoryReads ?? savedMemoryReads(row.label, outcome.rawResponse ?? outcome.adaptedResult);
    if (row.label.startsWith("memory_") &&
        !resolver.canReplay(row.label, outcome.rawResponse ?? outcome.adaptedResult, reads, new Date().toISOString())) {
      return {...row, content: "", memoryReads: []};
    }
    const content = JSON.stringify({ status: outcome.status, ...(outcome.diagnosticCode && { diagnosticCode: outcome.diagnosticCode }),
      result: outcome.adaptedResult ?? null });
    return { ...row, content, ...(reads.length && { memoryReads: reads }) };
  }
  if (row.kind !== "tool" && row.kind !== "evidence") return row;
  const content = webProjection?.(db, roleId, row.id);
  return content === undefined ? row : { ...row, content };
}

function historyMessage(
  row: HistoryRow,
  scope: HistoryScope["scope"],
  continuing: boolean,
  ephemeralEvidence = false,
): ModelMessage {
  const source = {
    scope,
    ...(row.evidenceId === null ? {} : { evidenceId: row.evidenceId }),
    ...(ephemeralEvidence ? { ephemeralEvidence: true } : {}),
  };
  if (row.kind === "message") {
    return {
      role: row.label === "user" ? "user" : "assistant",
      content: row.status === "interrupted" ? `${row.content}\n[以上回复中断，未完成]` : row.content,
      source: { ...source, messageId: row.id, sentAt: row.occurredAt, messageChannel: row.channel ?? "scene" },
    };
  }
  return {
    role: "tool",
    toolCallId: row.id,
    toolName: row.label,
    content: row.content,
    source: {
      ...source,
      historical: true,
      ...(row.memoryReads && { memoryReads: row.memoryReads }),
      ...(continuing && row.background === 1 && row.status === "success" ? { webPrefetch: true } : {}),
      ...(row.kind === "tool" ? { toolCallId: row.id } : row.kind === "internal" ? { internalStepKey: row.id } : {}),
    },
  };
}
