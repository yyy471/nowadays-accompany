import { ExecutionOutputReader } from "./execution-output-reader.js";
import type { ExecutionTriggerType, TaskOrigin } from "../role/role-store.js";
import type Database from "better-sqlite3";
import { parseJsonObject } from "./conversation-json.js";

export interface CommitConversationTaskDecision {
  taskId: string;
  action:
    | { kind: "pause"; reason: string; waitReason?: string }
    | { kind: "continue"; reason: string }
    | { kind: "finish"; status: "completed" | "failed"; endReason: string };
}

export interface RecoveredExecution {
  executionId: string;
  windowId: string | null;
  triggerType: ExecutionTriggerType;
  taskId: string | null;
  taskStatus: string | null;
  taskOrigin: string | null;
}

export interface RecoverableTaskContinuation {
  taskId: string;
  windowId: string;
  origin: TaskOrigin;
}

export interface PrimaryExecutionTask {
  taskId: string;
  status: string;
  origin: TaskOrigin;
  relation: "initiates" | "continues" | "references";
}

export interface CommittedExecutionGap {
  executionId: string;
  taskId: string;
  windowId: string | null;
  replyContent: string;
  /** 已提交的助手回复消息编号；用于重启后重建待回复登记（DL-208）。 */
  replyMessageId: string | null;
  taskDecision: CommitConversationTaskDecision | null;
}

/** 启动恢复和任务续行的只读查询。中断执行及补交回复由原业务事务负责。 */
export class ExecutionRecoveryStore {
  private readonly outputs: ExecutionOutputReader;

  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.outputs = new ExecutionOutputReader(db, roleId);
  }

  findInterruptedUserTask(windowId: string, through = Number.MAX_SAFE_INTEGER): string | null {
    // 待回复消息仍指向原中断执行；在改写消息归属前找回独立任务。
    const row = this.db.prepare(
      `SELECT t.task_id
         FROM messages m
         JOIN executions e ON e.execution_id = m.execution_id
         JOIN execution_tasks et ON et.execution_id = e.execution_id
         JOIN tasks t ON t.task_id = et.task_id
        WHERE m.window_id = ? AND e.role_id = ? AND m.sender = 'user' AND m.sequence <= ?
          AND m.status <> 'transfer_interrupted'
          AND m.deleted_at IS NULL
          AND m.processed_by_execution_id IS NULL
          AND m.claimed_by_execution_id IS NULL
          AND e.status = 'failed' AND t.status = 'active' AND et.relation IN ('initiates','continues')
          AND ((t.origin = 'user' AND (
              EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.task_id = t.task_id)
              OR EXISTS (SELECT 1 FROM task_plans p WHERE p.task_id=t.task_id)
              OR EXISTS (SELECT 1 FROM execution_stream_events s WHERE s.execution_id=e.execution_id
                AND s.event_type='tool_result_saved' AND json_extract(s.payload_json,'$.taskId')=t.task_id)))
            OR (e.trigger_type='user_message' AND et.relation='continues' AND EXISTS (
              SELECT 1 FROM task_reply_requests r WHERE r.task_id=t.task_id AND r.window_id=m.window_id
                AND r.status='settled' AND r.reply_message_id=m.message_id)))
          AND EXISTS (
            SELECT 1 FROM execution_stream_events se
             WHERE se.execution_id = e.execution_id AND se.event_type = 'execution_failed'
               AND json_extract(se.payload_json, '$.errorCode') IN ('PROCESS_INTERRUPTED','RECOVERY_RESUME_FAILED')
          )
        ORDER BY m.sequence ASC LIMIT 1`,
    ).get(windowId, this.roleId, through) as { task_id: string } | undefined;
    return row?.task_id ?? null;
  }

  /**
   * 因角色停止而暂停、等待恢复后继续的任务链及其窗口（RA-R02）。
   * 旧版在排队前先把任务改回 active，此时还需要同一执行的角色停止回执。
   */
  listStoppedTaskContinuations(
    endReason: string,
  ): Array<{ taskId: string; windowId: string; sourceExecutionId: string }> {
    const rows = this.db
      .prepare(
        `SELECT t.task_id AS taskId, e.window_id AS windowId, e.execution_id AS sourceExecutionId
           FROM tasks t
           JOIN executions e ON e.role_id=t.role_id AND e.execution_id=(
             SELECT x.execution_id FROM execution_tasks et JOIN executions x USING(execution_id)
             WHERE et.task_id=t.task_id AND et.relation IN ('initiates','continues') ORDER BY x.rowid DESC LIMIT 1)
          WHERE t.role_id = ? AND e.status = 'paused' AND e.window_id IS NOT NULL
            AND ((t.status = 'paused' AND t.end_reason = ?) OR (t.status = 'active' AND EXISTS (
              SELECT 1 FROM execution_stream_events s WHERE s.role_id=e.role_id AND s.execution_id=e.execution_id
                AND s.window_id=e.window_id AND s.event_type='execution_paused'
                AND json_extract(s.payload_json,'$.errorCode')=?)))
          ORDER BY t.created_at ASC, e.created_at DESC, e.rowid DESC`,
      )
      .all(this.roleId, endReason, endReason) as Array<{
      taskId: string;
      windowId: string;
      sourceExecutionId: string;
    }>;
    return rows;
  }

  listInterruptedExecutions(excludedExecutionIds: readonly string[] = []) {
    const excluded = excludedExecutionIds.filter(
      (executionId) => executionId.length > 0,
    );
    const placeholders = excluded.map(() => "?").join(", ");
    return this.db
      .prepare(
        `SELECT execution_id, window_id, trigger_type FROM executions
          WHERE role_id = ? AND status = 'running'
            ${excluded.length === 0 ? "" : `AND execution_id NOT IN (${placeholders})`}
          ORDER BY created_at ASC`,
      )
      .all(this.roleId, ...excluded) as Array<{
        execution_id: string; window_id: string | null; trigger_type: ExecutionTriggerType;
      }>;
  }

  /** 中断回收优先选择活动的自主任务，与按发起关系查找主任务的排序不同。 */
  getInterruptedTask(executionId: string) {
    return this.db
      .prepare(
        `SELECT et.task_id, t.status, t.origin
           FROM execution_tasks et JOIN tasks t ON t.task_id = et.task_id
          WHERE et.execution_id = ? AND t.role_id = ?
          ORDER BY CASE WHEN t.origin = 'autonomous' AND t.status = 'active'
                        THEN 0 ELSE 1 END,
                   et.created_at ASC
          LIMIT 1`,
      )
      .get(executionId, this.roleId) as
      | { task_id: string; status: string; origin: string }
      | undefined;
  }

  listSupersededTaskContinuations(): RecoverableTaskContinuation[] {
    const rows = this.db
      .prepare(
        `SELECT et.task_id, t.origin, e.window_id
           FROM execution_tasks et
           JOIN executions e ON e.execution_id = et.execution_id
           JOIN tasks t ON t.task_id = et.task_id
          WHERE t.role_id = ? AND t.status = 'active'
            AND e.status = 'superseded' AND e.window_id IS NOT NULL
            AND et.relation IN ('initiates', 'continues')
            AND NOT EXISTS (
              SELECT 1 FROM execution_tasks newer JOIN executions x USING (execution_id)
               WHERE newer.task_id = et.task_id AND newer.relation IN ('initiates', 'continues')
                 AND x.rowid > e.rowid
            )
            AND (
              t.origin = 'autonomous' OR EXISTS (
                SELECT 1 FROM tool_calls tc WHERE tc.task_id = et.task_id
              )
            )
          ORDER BY e.created_at DESC, e.rowid DESC`,
      )
      .all(this.roleId) as Array<{
      task_id: string;
      origin: TaskOrigin;
      window_id: string;
    }>;
    const seen = new Set<string>();
    const continuations: RecoverableTaskContinuation[] = [];
    for (const row of rows) {
      if (seen.has(row.task_id)) {
        continue;
      }
      seen.add(row.task_id);
      continuations.push({
        taskId: row.task_id,
        windowId: row.window_id,
        origin: row.origin,
      });
    }
    return continuations;
  }

  getPrimaryExecutionTask(executionId: string): PrimaryExecutionTask | null {
    const row = this.db
      .prepare(
        `SELECT et.task_id, et.relation, t.status, t.origin
           FROM execution_tasks et JOIN tasks t ON t.task_id = et.task_id
          WHERE et.execution_id = ? AND t.role_id = ?
          ORDER BY CASE et.relation
                     WHEN 'initiates' THEN 0
                     WHEN 'continues' THEN 1
                     ELSE 2
                   END ASC,
                   et.created_at ASC
          LIMIT 1`,
      )
      .get(executionId, this.roleId) as
      | {
          task_id: string;
          relation: "initiates" | "continues" | "references";
          status: string;
          origin: TaskOrigin;
        }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      taskId: row.task_id,
      relation: row.relation,
      status: row.status,
      origin: row.origin,
    };
  }

  listCommittedExecutionGaps(): CommittedExecutionGap[] {
    const rows = this.db
      .prepare(
        `SELECT e.execution_id, et.task_id, e.window_id, e.task_decision_json,
                (SELECT m.content FROM messages m
                  WHERE m.execution_id = e.execution_id
                    AND m.sender = 'assistant' AND m.status = 'completed'
                    AND m.deleted_at IS NULL
                  ORDER BY m.sequence DESC LIMIT 1) AS reply_content,
                (SELECT m.message_id FROM messages m
                  WHERE m.execution_id = e.execution_id
                    AND m.sender = 'assistant' AND m.status = 'completed'
                    AND m.deleted_at IS NULL
                  ORDER BY m.sequence DESC LIMIT 1) AS reply_message_id
           FROM executions e
           JOIN execution_tasks et ON et.execution_id = e.execution_id
             AND et.relation IN ('initiates', 'continues')
           JOIN tasks t ON t.task_id = et.task_id AND t.role_id = e.role_id
          WHERE e.role_id = ? AND e.status = 'completed'
            AND e.state_version_committed IS NOT NULL AND t.status = 'active'
            AND EXISTS (
              SELECT 1 FROM messages m
               WHERE m.execution_id = e.execution_id
                 AND m.sender = 'assistant' AND m.status = 'completed'
                 AND m.deleted_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM execution_tasks et_later
                JOIN executions e_later ON e_later.execution_id = et_later.execution_id
               WHERE et_later.task_id = et.task_id
                 AND et_later.relation IN ('initiates', 'continues')
                 AND e_later.role_id = e.role_id
                 AND e_later.rowid > e.rowid
            )
          ORDER BY e.updated_at ASC, e.rowid ASC`,
      )
      .all(this.roleId) as Array<{
      execution_id: string;
      task_id: string;
      window_id: string | null;
      task_decision_json: string | null;
      reply_content: string;
      reply_message_id: string | null;
    }>;
    return rows.map((row) => ({
      executionId: row.execution_id,
      taskId: row.task_id,
      windowId: row.window_id,
      replyContent: row.reply_content,
      replyMessageId: row.reply_message_id,
      taskDecision: parseTaskDecision(row.task_decision_json, row.task_id),
    }));
  }

  hasInterruptedOutput(executionId: string): boolean {
    if (this.outputs.readLatestOutput(executionId)) {
      return this.db.prepare("SELECT 1 FROM execution_outputs WHERE role_id=? AND execution_id=? AND state='interrupted' LIMIT 1")
        .get(this.roleId, executionId) !== undefined;
    }
    return this.db.prepare(
      `SELECT 1 FROM execution_stream_events
       WHERE role_id = ? AND execution_id = ? AND event_type = 'message_interrupted' LIMIT 1`,
    ).get(this.roleId, executionId) !== undefined;
  }

  partialText(executionId: string): string {
    const output = this.outputs.readLatestOutput(executionId);
    if (output) return output.state === "open" ? output.publishedText : "";
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM execution_stream_events
          WHERE role_id = ? AND execution_id = ? AND event_type = 'message_delta'
            AND stream_event_id > COALESCE((
              SELECT MAX(stream_event_id) FROM execution_stream_events
               WHERE role_id = ? AND execution_id = ? AND event_type = 'message_interrupted'
            ), 0)
          ORDER BY stream_event_id ASC`,
      )
      .all(this.roleId, executionId, this.roleId, executionId) as Array<{ payload_json: string }>;
    return rows
      .map((row) => {
        const payload = parseJsonObject(row.payload_json);
        return typeof payload.delta === "string" ? payload.delta : "";
      })
      .join("");
  }
}

function parseTaskDecision(
  value: string | null,
  expectedTaskId: string,
): CommitConversationTaskDecision | null {
  if (value === null) {
    return null;
  }
  // 仅旧版的 SQL NULL 表示无决定。未知格式和错误归属留给核查，不能推断成功。
  const invalid: CommitConversationTaskDecision = {
    taskId: expectedTaskId,
    action: { kind: "pause", reason: "TASK_DECISION_INVALID", waitReason: "TASK_DECISION_INVALID" },
  };
  const parsed = parseJsonObject(value);
  const taskId = parsed.taskId;
  const action = parsed.action;
  if (
    taskId !== expectedTaskId ||
    action === null ||
    typeof action !== "object" ||
    Array.isArray(action)
  ) {
    return invalid;
  }
  const record = action as Record<string, unknown>;
  if (record.kind === "continue" && typeof record.reason === "string") {
    return { taskId, action: { kind: "continue", reason: record.reason } };
  }
  if (record.kind === "pause" && typeof record.reason === "string") {
    return { taskId, action: { kind: "pause", reason: record.reason,
      ...(typeof record.waitReason === "string" && { waitReason: record.waitReason }) } };
  }
  if (
    record.kind === "finish" &&
    (record.status === "completed" || record.status === "failed") &&
    typeof record.endReason === "string"
  ) {
    return {
      taskId,
      action: {
        kind: "finish",
        status: record.status,
        endReason: record.endReason,
      },
    };
  }
  return invalid;
}
