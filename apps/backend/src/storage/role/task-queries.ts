import type Database from "better-sqlite3";
import type { TaskStatus } from "../../domain/conversation-records.js";
import { TaskNotFoundError } from "../../domain/errors.js";
import type { ModelUsage } from "../../domain/model.js";

export type TaskOrigin = "user" | "autonomous" | "memory";

export interface TaskUsageSummary {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  callCount: number;
  missingUsageCalls: number;
}

export interface TaskRecord {
  taskId: string;
  roleId: string;
  goal: string;
  status: TaskStatus;
  endReason: string | null;
  origin: TaskOrigin;
  initiatorExecutionId: string | null;
  continuable: boolean;
  waitReason: string | null;
  consecutiveFailures: number;
  consecutiveNoProgress: number;
  usage: TaskUsageSummary;
  createdAt: string;
  updatedAt: string;
  /** DL-208：仅由真实待回复记录投影，旧暂停数据不推断。 */
  awaitingReply?: { windowId: string; messageId: string } | null;
}

interface TaskRow {
  task_id: string;
  role_id: string;
  goal: string;
  status: TaskStatus;
  end_reason: string | null;
  origin: TaskOrigin;
  initiator_execution_id: string | null;
  continuable: number;
  wait_reason: string | null;
  consecutive_failures: number;
  consecutive_no_progress: number;
  created_at: string;
  updated_at: string;
}

/** 复用角色业务库的连接和外层事务。任务状态与用量从同一份事实读取。 */
export class TaskQueries {
  constructor(private readonly db: Database.Database) {}

  isTaskOpen(roleId: string, taskId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tasks WHERE role_id=? AND task_id=? AND status IN ('active','paused')")
      .get(roleId, taskId);
  }

  getTask(roleId: string, taskId: string): TaskRecord {
    const row = this.db
      .prepare(
        `SELECT task_id, role_id, goal, status, end_reason, origin, initiator_execution_id,
                continuable, wait_reason, consecutive_failures, consecutive_no_progress,
                created_at, updated_at
           FROM tasks
          WHERE task_id = ? AND role_id = ?`,
      )
      .get(taskId, roleId) as TaskRow | undefined;
    if (!row) {
      throw new TaskNotFoundError(taskId);
    }
    const usageByTask = this.readTaskUsageMap(roleId, taskId);
    return mapTask(row, usageByTask.get(taskId) ?? emptyTaskUsage());
  }

  listTasks(roleId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT task_id, role_id, goal, status, end_reason, origin, initiator_execution_id,
                continuable, wait_reason, consecutive_failures, consecutive_no_progress,
                created_at, updated_at
           FROM tasks
          WHERE role_id = ?
          ORDER BY created_at ASC, task_id ASC`,
      )
      .all(roleId) as TaskRow[];
    const usageByTask = this.readTaskUsageMap(roleId);
    return rows.map((row) =>
      mapTask(row, usageByTask.get(row.task_id) ?? emptyTaskUsage()),
    );
  }

  /** 查询任务最近一次关联窗口的执行上下文，供显式取消暂停任务时写入流事件。 */
  findLatestTaskExecutionWindow(
    roleId: string,
    taskId: string,
  ): { executionId: string; windowId: string } | null {
    const row = this.db
      .prepare(
        `SELECT e.execution_id, e.window_id
           FROM execution_tasks et
           JOIN executions e ON e.execution_id = et.execution_id
          WHERE et.task_id = ? AND e.role_id = ? AND e.window_id IS NOT NULL
          ORDER BY e.created_at DESC, e.rowid DESC
          LIMIT 1`,
      )
      .get(taskId, roleId) as
      | { execution_id: string; window_id: string }
      | undefined;
    if (!row) {
      return null;
    }
    return { executionId: row.execution_id, windowId: row.window_id };
  }

  private readTaskUsageMap(
    roleId: string,
    taskId?: string,
  ): Map<string, TaskUsageSummary> {
    const rows = (
      taskId === undefined
        ? this.db
            .prepare(
              `SELECT task_id, usage_json
                 FROM model_calls
                WHERE role_id = ?
                  AND task_id IS NOT NULL
                  AND call_kind = 'primary_decision'
                  AND purpose != 'memory_maintenance'
                  AND status != 'running'`,
            )
            .all(roleId)
        : this.db
            .prepare(
              `SELECT task_id, usage_json
                 FROM model_calls
                WHERE role_id = ?
                  AND task_id = ?
                  AND call_kind = 'primary_decision'
                  AND purpose != 'memory_maintenance'
                  AND status != 'running'`,
            )
            .all(roleId, taskId)
    ) as Array<{ task_id: string; usage_json: string | null }>;
    const map = new Map<string, TaskUsageSummary>();
    for (const row of rows) {
      let summary = map.get(row.task_id);
      if (summary === undefined) {
        summary = emptyTaskUsage();
        map.set(row.task_id, summary);
      }
      accumulateTaskUsage(summary, row.usage_json);
    }
    for (const summary of map.values()) {
      summary.totalTokens = summary.inputTokens + summary.outputTokens;
    }
    return map;
  }
}

function emptyTaskUsage(): TaskUsageSummary {
  return {
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    callCount: 0,
    missingUsageCalls: 0,
  };
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function accumulateTaskUsage(
  target: TaskUsageSummary,
  usageJson: string | null,
): void {
  target.callCount += 1;
  if (usageJson === null) {
    target.missingUsageCalls += 1;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(usageJson) as unknown;
  } catch {
    target.missingUsageCalls += 1;
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    target.missingUsageCalls += 1;
    return;
  }
  const usage = parsed as ModelUsage;
  const hasInput = isFiniteNonNegativeNumber(usage.inputTokens);
  const hasOutput = isFiniteNonNegativeNumber(usage.outputTokens);
  if (!hasInput && !hasOutput) {
    target.missingUsageCalls += 1;
    return;
  }
  const inputTokens = hasInput ? usage.inputTokens! : 0;
  const outputTokens = hasOutput ? usage.outputTokens! : 0;
  const rawCached = isFiniteNonNegativeNumber(usage.cachedTokens)
    ? usage.cachedTokens!
    : 0;
  const cachedTokens = hasInput ? Math.min(rawCached, inputTokens) : rawCached;
  target.inputTokens += inputTokens;
  target.cachedTokens += cachedTokens;
  target.outputTokens += outputTokens;
}

function mapTask(row: TaskRow, usage = emptyTaskUsage()): TaskRecord {
  return {
    taskId: row.task_id,
    roleId: row.role_id,
    goal: row.goal,
    status: row.status,
    endReason: row.end_reason,
    origin: row.origin,
    initiatorExecutionId: row.initiator_execution_id,
    continuable: row.continuable === 1,
    waitReason: row.wait_reason,
    consecutiveFailures: row.consecutive_failures,
    consecutiveNoProgress: row.consecutive_no_progress,
    usage,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
