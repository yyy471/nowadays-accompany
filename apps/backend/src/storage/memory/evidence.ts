import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import { createHash, randomUUID } from "node:crypto";
import { derivedTool, ExperienceReferenceStore, LIVE_MESSAGE_SQL, type RoomWitnesses } from "./experience-reference-store.js";
import type Database from "better-sqlite3";
import { extractMcpWebFragments, parseWebJson } from "../../domain/web-reading.js";

/** 自主活动窗口不是用户可直接操作的对话窗口，其证据沿用原有整理规则。 */
export const INTERNAL_WINDOW_SOURCE = "nowadays-autonomy";

/** 查询方将 messages、windows 分别命名为 m、w；整理和跨窗口回查共用实际发表条件。 */
export const SPOKEN_REPLY_SQL = `w.source <> '${INTERNAL_WINDOW_SOURCE}' AND m.sender = 'assistant'
  AND m.status IN ('completed', 'interrupted') AND length(trim(m.content)) > 0`;

/** 范围调用方另行校验角色和窗口；此处只判断可回查的消息生命状态。 */
export const VISIBLE_HISTORY_MESSAGE_SQL = `${LIVE_MESSAGE_SQL} AND (
  (m.sender = 'user' AND m.processed_by_execution_id IS NOT NULL)
  OR (m.sender = 'assistant' AND m.status IN ('completed', 'interrupted'))
)`;

/** 消息所属轮次：用户消息按处理执行归属，未处理时回退实际领取执行；助手消息按自身执行归属。 */
function messageOwnerExecutionSql(alias: string): string {
  return `(CASE WHEN ${alias}.sender = 'user'
    THEN COALESCE(${alias}.processed_by_execution_id, ${alias}.claimed_by_execution_id, ${alias}.execution_id)
    ELSE ${alias}.execution_id END)`;
}

/**
 * DL-204：直接聊天窗口末轮与软删消息的证据整理屏蔽条件。
 *
 * - 软删消息的证据不再进入整理，也不回写既有事件；
 * - 直接聊天窗口最新轮的证据暂缓整理：窗口实际存在执行轮次（最新消息归属执行）
 *   时才成立。尚未被执行的用户消息在提交阶段还未登记证据，因此不会被误整理；
 * - 同一窗口接受新一轮后，最新执行变为新轮，上一轮自然放行；
 * - 删空末轮仍以末条消息定位所属执行，旧轮继续按已放行范围整理；
 * - 自主活动窗口、工具回执与角色互聊证据不受影响。
 *
 * 调用方以 `NOT (${evidenceRoundShieldSql(alias)})` 过滤候选与待整理计数；
 * 已整理证据不在此处重置，迁移与存量数据保持原状态。
 */
export function evidenceRoundShieldSql(alias = "er"): string {
  const owner = messageOwnerExecutionSql("m");
  return `(
    EXISTS (SELECT 1 FROM experience_references xr WHERE xr.evidence_id=${alias}.evidence_id AND xr.status='revoked')
    OR ${alias}.source_kind = 'tool_result' AND EXISTS (
      SELECT 1 FROM tool_calls tc WHERE tc.tool_call_id=${alias}.source_id
        AND (tc.tool_name GLOB 'memory_*' OR tc.tool_name IN ('history_lookup','state_update','role_chat_reply'))
    )
    OR ${alias}.source_kind = 'message' AND EXISTS (
      SELECT 1
        FROM messages m
        JOIN windows w ON w.window_id = m.window_id
       WHERE m.message_id = ${alias}.source_id
         AND w.role_id = ${alias}.role_id
         AND (
           m.deleted_at IS NOT NULL
           OR (
             w.source <> '${INTERNAL_WINDOW_SOURCE}'
             AND ${owner} IS NOT NULL
             AND ${owner} = (
               SELECT ${messageOwnerExecutionSql("lm")}
                 FROM messages lm
                WHERE lm.window_id = m.window_id
                ORDER BY lm.sequence DESC
                LIMIT 1
             )
           )
         )
    )
  )`;
}

/** 自主执行落定前不领取半成品。所有整理入口在原末轮保护之外再核对证据策略。 */
// 已领取的旧片段也要重查派发依赖。即使引用缺失或撤权仍在补跑，共享回复也不能进入整理。
export const formationEligibleSql = `er.source_status <> 'revoked'
  AND (er.source_kind <> 'message' OR NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.message_id=er.source_id AND NOT ${DESKTOP_MODEL_MESSAGE_SQL}))
  AND NOT EXISTS (SELECT 1 FROM autonomy_evidence_policy ap
    WHERE ap.evidence_id=er.evidence_id AND ap.disposition NOT IN ('normal','priority'))
  AND NOT EXISTS (SELECT 1 FROM autonomy_activities aa WHERE aa.execution_id=er.execution_id AND aa.status='running'
    AND NOT EXISTS (SELECT 1 FROM autonomy_records ar WHERE ar.execution_id=aa.execution_id))`;
export const priorityEvidenceSql = `EXISTS (SELECT 1 FROM autonomy_evidence_policy ap
  WHERE ap.role_id=er.role_id AND ap.evidence_id=er.evidence_id AND ap.disposition='priority')`;

interface MessageEvidenceRow {
  eligible: number;
  message_id: string;
  window_id: string;
  status: string;
  sequence: number;
  created_at: string;
}

/** 普通领取和房间定时器共用释放条件，避免定时器唤醒后没有可领证据。 */
export const RELEASED_DEFERRED_SQL = `(
  (SELECT MAX(x.role_sequence) FROM evidence_records x WHERE x.role_id = er.role_id) > ep.deferred_after_sequence
  AND NOT EXISTS (SELECT 1 FROM memory_triggers mt
    WHERE mt.role_id = er.role_id AND mt.kind = 'manual'
      AND mt.consumed_at IS NULL AND mt.batch_id IS NOT NULL)
)`;

interface ToolEvidenceRow {
  tool_call_id: string;
  status: string;
  saved_at: string;
  task_id: string;
  execution_id: string;
  window_id: string | null;
  tool_name: string;
  raw_response_json: string | null;
}

interface EvidenceInput {
  roleId: string;
  sourceKind: "message" | "tool_result" | "role_exchange" | "group_turn";
  sourceId: string;
  windowId: string | null;
  taskId: string | null;
  executionId: string | null;
  sourceStatus: string;
  occurredAt: string;
  localDate: string;
  room?: RoomWitnesses;
  readonlyStoryTime?: string | undefined;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function localDateFromIso(iso: string, timeZone?: string): string {
  return createLocalDateFormatter(timeZone)(iso);
}

const WEEKDAY_ZH: Record<string, string> = {
  Sun: "周日",
  Mon: "周一",
  Tue: "周二",
  Wed: "周三",
  Thu: "周四",
  Fri: "周五",
  Sat: "周六",
};

/** 冻结可读本地日期时间（例如 `2026-12-07 周一 20:34`），避免 Layer 4 出现 UTC 时间与本地日期跨日矛盾。 */
export function localDateTimeLabelFromIso(
  iso: string,
  timeZone?: string,
): { localDate: string; localTime: string; weekday: string; label: string } {
  return createLocalClockFormatter(timeZone)(iso);
}

/** 每份请求复用一个时区格式化器。消息与经历共用同一套当地日历。 */
export function createLocalClockFormatter(timeZone?: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) throw new Error(`INVALID_TIMESTAMP:${iso}`);
    const parts = formatter.formatToParts(date);
    const value = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === type)?.value ?? "";
    const localDate = `${value("year")}-${value("month")}-${value("day")}`;
    const rawHour = value("hour");
    const hour = rawHour === "24" ? "00" : rawHour;
    const localTime = `${hour}:${value("minute")}`;
    const weekday = WEEKDAY_ZH[value("weekday")] ?? value("weekday");
    return {
      localDate,
      localTime,
      weekday,
      label: weekday ? `${localDate} ${weekday} ${localTime}` : `${localDate} ${localTime}`,
    };
  };
}

export function createLocalDateFormatter(timeZone?: string): (iso: string) => string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (iso) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) throw new Error(`INVALID_TIMESTAMP:${iso}`);
    const parts = formatter.formatToParts(date);
    const value = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === type)?.value ?? "";
    return `${value("year")}-${value("month")}-${value("day")}`;
  };
}

export function registerMessageEvidence(
  db: Database.Database,
  input: {
    roleId: string;
    messageIds: readonly string[];
    executionId: string | null;
    readonlyStoryTime?: string | undefined;
    timeZone?: string;
    now?: string;
  },
): number {
  const rows = input.messageIds.map((messageId) => {
    const row = db
      .prepare(
        `SELECT m.message_id, m.window_id, m.status, m.sequence, m.created_at, ${DESKTOP_MODEL_MESSAGE_SQL} AS eligible
         FROM messages m JOIN windows w ON w.window_id = m.window_id
         WHERE m.message_id = ? AND w.role_id = ?`,
      )
      .get(messageId, input.roleId) as MessageEvidenceRow | undefined;
    if (!row) {
      throw new Error(`EVIDENCE_MESSAGE_NOT_FOUND:${messageId}`);
    }
    if (row.status === "generating") {
      throw new Error(`EVIDENCE_MESSAGE_NOT_FINAL:${messageId}`);
    }
    return row;
  }).filter(row => row.eligible);
  for (const row of rows) {
    upsertEvidence(db, {
      roleId: input.roleId,
      sourceKind: "message",
      sourceId: row.message_id,
      windowId: row.window_id,
      readonlyStoryTime: input.readonlyStoryTime,
      taskId: null,
      executionId: input.executionId,
      sourceStatus: row.status,
      occurredAt: row.created_at,
      localDate: localDateFromIso(row.created_at, input.timeZone),
    }, input.now);
  }
  return rows.length;
}

export function registerToolResultEvidence(
  db: Database.Database,
  input: {
    roleId: string;
    toolCallId: string;
    timeZone?: string;
    now?: string;
  },
): boolean {
  const row = db
    .prepare(
      `SELECT tr.tool_call_id, tr.status, tr.saved_at, tr.raw_response_json, tc.task_id, tc.tool_name,
              tc.execution_id, e.window_id
       FROM tool_results tr
       JOIN tool_calls tc ON tc.tool_call_id = tr.tool_call_id
       JOIN tasks t ON t.task_id = tc.task_id
       LEFT JOIN executions e ON e.execution_id = tc.execution_id
       WHERE tr.tool_call_id = ? AND t.role_id = ?`,
    )
    .get(input.toolCallId, input.roleId) as ToolEvidenceRow | undefined;
  if (!row || isWebResult(row) || derivedTool(row.tool_name)) {
    return false;
  }
  upsertEvidence(db, {
    roleId: input.roleId,
    sourceKind: "tool_result",
    sourceId: row.tool_call_id,
    windowId: row.window_id,
    taskId: row.task_id,
    executionId: row.execution_id,
    sourceStatus: row.status,
    occurredAt: row.saved_at,
    localDate: localDateFromIso(row.saved_at, input.timeZone),
  }, input.now);
  return true;
}

export function backfillEvidence(
  db: Database.Database,
  timeZone?: string,
): void {
  const role = db
    .prepare("SELECT role_id FROM roles ORDER BY rowid ASC LIMIT 1")
    .get() as { role_id: string } | undefined;
  if (!role) {
    return;
  }
  const hasAttachments =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_attachments'",
      )
      .get() !== undefined;
  const messageFilter = hasAttachments
    ? `sender = 'user' OR content <> '' OR EXISTS (
         SELECT 1 FROM message_attachments ma
         WHERE ma.message_id = messages.message_id AND ma.status = 'committed'
       )`
    : "sender = 'user' OR content <> ''";
  const messages = db
    .prepare(
      `SELECT message_id, window_id, status, sequence, created_at
       FROM messages
       WHERE ${messageFilter}
       ORDER BY created_at ASC, window_id ASC, sequence ASC`,
    )
    .all() as MessageEvidenceRow[];
  const tools = db
    .prepare(
      `SELECT tr.tool_call_id, tr.status, tr.saved_at, tr.raw_response_json, tc.task_id, tc.tool_name,
              tc.execution_id, e.window_id
       FROM tool_results tr
       JOIN tool_calls tc ON tc.tool_call_id = tr.tool_call_id
       JOIN tasks t ON t.task_id = tc.task_id
       LEFT JOIN executions e ON e.execution_id = tc.execution_id
       WHERE t.role_id = ?
       ORDER BY tr.saved_at ASC, tr.tool_call_id ASC`,
    )
    .all(role.role_id) as ToolEvidenceRow[];
  const rows: Array<{ occurredAt: string; kind: "message" | "tool_result"; row: MessageEvidenceRow | ToolEvidenceRow }> = [
    ...messages.map((row) => ({
      occurredAt: row.created_at,
      kind: "message" as const,
      row,
    })),
    ...tools.filter((row) => !isWebResult(row)).map((row) => ({
      occurredAt: row.saved_at,
      kind: "tool_result" as const,
      row,
    })),
  ].sort((left, right) => {
    const byTime = left.occurredAt.localeCompare(right.occurredAt);
    if (byTime !== 0) {
      return byTime;
    }
    const byKind = left.kind.localeCompare(right.kind);
    if (byKind !== 0) {
      return byKind;
    }
    if (left.kind === "message") {
      const leftMessage = left.row as MessageEvidenceRow;
      const rightMessage = right.row as MessageEvidenceRow;
      const byWindow = leftMessage.window_id.localeCompare(rightMessage.window_id);
      if (byWindow !== 0) {
        return byWindow;
      }
      const bySequence = leftMessage.sequence - rightMessage.sequence;
      if (bySequence !== 0) {
        return bySequence;
      }
      return leftMessage.message_id.localeCompare(rightMessage.message_id);
    }
    const leftId = (left.row as ToolEvidenceRow).tool_call_id;
    const rightId = (right.row as ToolEvidenceRow).tool_call_id;
    return leftId.localeCompare(rightId);
  });
  for (const item of rows) {
    if (item.kind === "message") {
      const row = item.row as MessageEvidenceRow;
      writeEvidence(db, {
        roleId: role.role_id,
        sourceKind: "message",
        sourceId: row.message_id,
        windowId: row.window_id,
        taskId: null,
        executionId: null,
        sourceStatus: row.status,
        occurredAt: row.created_at,
        localDate: localDateFromIso(row.created_at, timeZone),
      }, undefined, true);
      continue;
    }
    const row = item.row as ToolEvidenceRow;
    writeEvidence(db, {
      roleId: role.role_id,
      sourceKind: "tool_result",
      sourceId: row.tool_call_id,
      windowId: row.window_id,
      taskId: row.task_id,
      executionId: row.execution_id,
      sourceStatus: row.status,
      occurredAt: row.saved_at,
      localDate: localDateFromIso(row.saved_at, timeZone),
    }, undefined, true);
  }
}

function isWebResult(row: ToolEvidenceRow): boolean {
  // 工具目录为 MCP 工具分配专用名称空间，历史调用也持久化了此名称。
  return row.status === "success" && row.tool_name.startsWith("mcp_") &&
    extractMcpWebFragments(parseWebJson(row.raw_response_json)).length > 0;
}

/** 网页证据使用不可变的送达批次，各次续读分别进入记忆形成。 */
export function registerWebReadingEvidence(
  db: Database.Database,
  input: {
    roleId: string;
    sourceId: string;
    windowId: string | null;
    taskId: string | null;
    executionId: string;
    now: string;
    timeZone?: string;
  },
): void {
  upsertEvidence(db, {
    ...input,
    sourceKind: "tool_result",
    sourceStatus: "success",
    occurredAt: input.now,
    localDate: localDateFromIso(input.now, input.timeZone),
  }, input.now);
}

export function upsertEvidence(
  db: Database.Database,
  input: EvidenceInput,
  now = new Date().toISOString(),
): void {
  writeEvidence(db, input, now);
}

function writeEvidence(db: Database.Database, input: EvidenceInput, now = new Date().toISOString(), legacy = false, revision = 1): void {
  if (!db.inTransaction) {
    db.transaction(() => writeEvidence(db, input, now, legacy, revision)).immediate();
    return;
  }
  const existing = db
    .prepare(
      "SELECT evidence_id FROM evidence_records WHERE role_id = ? AND source_kind = ? AND source_id = ?",
    )
    .get(input.roleId, input.sourceKind, input.sourceId) as
    | { evidence_id: string }
    | undefined;
  if (existing) {
    db.prepare(
      `UPDATE evidence_records
       SET source_status = ?, window_id = COALESCE(?, window_id),
           task_id = COALESCE(?, task_id), execution_id = COALESCE(?, execution_id)
       WHERE evidence_id = ?`,
    ).run(
      input.sourceStatus,
      input.windowId,
      input.taskId,
      input.executionId,
      existing.evidence_id,
    );
    if (!legacy) new ExperienceReferenceStore(db).register(existing.evidence_id, input.room, revision, input.readonlyStoryTime);
    return;
  }
  const sequence = (
    db
      .prepare(
        "SELECT COALESCE(MAX(role_sequence), 0) + 1 AS next_sequence FROM evidence_records WHERE role_id = ?",
      )
      .get(input.roleId) as { next_sequence: number }
  ).next_sequence;
  const evidenceId = randomUUID();
  db.prepare(
    `INSERT INTO evidence_records (
       evidence_id, role_id, source_kind, source_id, window_id, task_id,
       execution_id, source_status, occurred_at, local_date, role_sequence, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    evidenceId,
    input.roleId,
    input.sourceKind,
    input.sourceId,
    input.windowId,
    input.taskId,
    input.executionId,
    input.sourceStatus,
    input.occurredAt,
    input.localDate,
    sequence,
    now,
  );
  db.prepare(
    "INSERT INTO evidence_processing (evidence_id, status, updated_at) VALUES (?, 'pending', ?)",
  ).run(evidenceId, now);
  if (!legacy) new ExperienceReferenceStore(db).register(evidenceId, input.room, revision, input.readonlyStoryTime);
}

/** 已提交的旧锚不可换绑。正常末轮尚未整理，可原位替换待办，不增加待处理证据数。 */
export function replaceRevisedEvidence(db: Database.Database, roleId: string, kind: "message" | "group_turn",
  sourceId: string, now: string, room?: RoomWitnesses): void {
  const old = db.prepare(`SELECT er.*,r.source_revision FROM evidence_records er JOIN experience_references r USING(evidence_id)
    WHERE er.role_id=? AND er.source_kind=? AND er.source_id=? AND r.status='revoked'`).get(roleId, kind, sourceId) as
    { evidence_id: string; source_revision: number; execution_id: string | null; window_id: string | null;
      source_status: string; occurred_at: string; local_date: string } | undefined;
  if (!old) return;
  const id = old.evidence_id;
  if (db.prepare(`SELECT 1 FROM memory_event_sources WHERE evidence_id=?
    UNION ALL SELECT 1 FROM memory_evidence_segments WHERE evidence_id=?
    UNION ALL SELECT 1 FROM experience_derivations WHERE evidence_id=?`).get(id,id,id)) {
    db.prepare("UPDATE evidence_records SET source_id=? WHERE evidence_id=?").run("revoked:" + id, id);
  } else {
    db.prepare("DELETE FROM evidence_processing WHERE evidence_id=?").run(id);
    db.prepare("DELETE FROM evidence_records WHERE evidence_id=?").run(id);
  }
  writeEvidence(db, { roleId, sourceKind: kind, sourceId, sourceStatus: old.source_status, windowId: old.window_id,
    executionId: old.execution_id, taskId: null, occurredAt: old.occurred_at, localDate: old.local_date, ...(room && { room }) },
    now, false, old.source_revision + 1);
}
