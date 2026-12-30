import { ReminderDeliveryStore } from "./reminder-delivery-store.js";
import { AutonomyScheduleStore } from "./autonomy-schedule-store.js";
import { AutonomyArbitrationStore } from "./autonomy-arbitration-store.js";
import { ReflectionOpportunityStore } from "./reflection-opportunity-store.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError, AutonomyBudgetExhaustedError } from "../../domain/errors.js";
import { localDateFromIso } from "../memory/evidence.js";
import type { ExecutionRecord } from "../../domain/conversation-records.js";
import {
  loadActionsByExecutionIds,
  visibleActionExistsSql,
  type FeedActionItem,
  type ResolveRoleName,
} from "./feed-actions.js";

export const DEFAULT_AUTONOMY_DAILY_LIMIT = 200;

/** 活动续行会更新 execution_id；用最初唤醒的执行定位当时已经启动的最近一次活动。 */
const activityForExecution = `SELECT a.activity_id
  FROM execution_tasks et JOIN autonomy_activities a ON a.task_id = et.task_id AND a.role_id = x.role_id
  JOIN executions current ON current.execution_id = a.execution_id
  WHERE et.execution_id = x.execution_id AND et.relation IN ('initiates','continues')
    AND CASE WHEN current.trigger_type = 'autonomous' AND current.created_at = a.started_at
                   AND current.window_id = a.window_id THEN current.rowid
      ELSE COALESCE((SELECT MIN(first.rowid) FROM executions first JOIN execution_tasks started
        ON started.execution_id = first.execution_id AND started.task_id = a.task_id
         AND started.relation IN ('initiates','continues')
        WHERE first.role_id = a.role_id AND first.window_id = a.window_id
          AND first.trigger_type = 'autonomous' AND first.created_at = a.started_at), current.rowid)
      END <= x.rowid
  ORDER BY a.started_at DESC, a.rowid DESC LIMIT 1`;

// V25 的回填也使用这条查询。删除状态在 V34 引入，读取正文时另行检查。
const verifiedAutonomyShares = `SELECT (${activityForExecution}) AS activity_id, m.message_id, s.stream_event_id
    FROM execution_stream_events s JOIN executions x ON x.execution_id = s.execution_id AND x.role_id = s.role_id
    JOIN messages m ON m.message_id = json_extract(s.payload_json,'$.replyMessageId')
      AND m.window_id = s.window_id AND m.execution_id = s.execution_id
    JOIN windows w ON w.window_id = m.window_id AND w.role_id = s.role_id
    WHERE s.event_type = 'message_completed' AND json_extract(s.payload_json,'$.proactive') = 1
      AND json_extract(s.payload_json,'$.source') = 'autonomy_share'
      AND m.sender = 'assistant' AND m.status IN ('completed', 'interrupted')
      AND w.window_id = (SELECT main.window_id FROM windows main
        WHERE main.role_id = s.role_id AND main.kind = 'main' AND main.source <> 'nowadays-autonomy'
        ORDER BY main.rowid ASC LIMIT 1)`;

export function restoreAutonomyShareLinks(db: Database.Database): void {
  db.exec(`WITH shares AS MATERIALIZED (${verifiedAutonomyShares})
  UPDATE autonomy_activities AS a SET shared_message_id = (
    SELECT message_id FROM shares WHERE activity_id = a.activity_id ORDER BY stream_event_id DESC LIMIT 1
  ) WHERE EXISTS (SELECT 1 FROM shares WHERE activity_id = a.activity_id)
      AND NOT EXISTS (SELECT 1 FROM shares WHERE activity_id = a.activity_id AND message_id = a.shared_message_id)`);
}

export type AutonomyWakeKind = "scheduled" | "budget_resume";
const FIRST_ACTIVATION_WAKE_PREFIX = "first-activation:";

// 新版桌面提醒在 UUID 前标明来源。保留旧版纯 UUID，不允许其他内部前缀进入动态。
export const USER_REMINDER_PREFIX = "user-reminder:";
const uuidGlob = "????????-????-????-????-????????????";
const explicitSchedule = `w.kind = 'scheduled'
  AND (w.wake_id GLOB '${uuidGlob}' OR w.wake_id GLOB '${USER_REMINDER_PREFIX}${uuidGlob}')
  AND length(replace(substr(w.wake_id, -36), '-', '')) = 32
  AND lower(substr(w.wake_id, -36)) NOT GLOB '*[^0-9a-f-]*'`;

// 动态投影和取消写入共用同一条件，领取与取消竞争时只允许一次状态变更。
const cancellableSchedule = `(${explicitSchedule}) AND w.status = 'pending' AND w.task_id IS NULL
  AND w.activity_id IS NULL AND w.claimed_at IS NULL AND w.completed_at IS NULL AND length(trim(w.intent)) > 0`;

export function isFirstActivationWake(wakeId: string): boolean {
  return wakeId.startsWith(FIRST_ACTIVATION_WAKE_PREFIX);
}
export type AutonomyWakeStatus = "pending" | "claimed" | "completed" | "cancelled";
export type AutonomyActivityStatus = "running" | "completed" | "failed" | "paused";
export type AutonomyToolReservationStatus =
  | "reserved"
  | "committed"
  | "released";

export interface AutonomyToolReservationRecord {
  toolCallId: string;
  roleId: string;
  localDate: string;
  counted: boolean;
  status: AutonomyToolReservationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AutonomyBudgetRecord {
  roleId: string;
  localDate: string;
  usedPoints: number;
  dailyLimit: number;
  unlimited: boolean;
  updatedAt: string;
}

export interface AutonomyWakeRecord {
  scheduleId?:string;
  scheduleRevision?:number;
  attemptNo?:number;
  reflectionOpportunityId?:string;
  wakeId: string;
  roleId: string;
  kind: AutonomyWakeKind;
  scheduledAt: string;
  intent: string;
  status: AutonomyWakeStatus;
  sourceExecutionId: string | null;
  taskId: string | null;
  activityId: string | null;
  claimedAt: string | null;
  completedAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BegunAutonomyWake {
  wake: AutonomyWakeRecord;
  execution: ExecutionRecord;
  taskId: string;
  activity: AutonomyActivityRecord;
}

export interface AutonomyActivityRecord {
  activityId: string;
  roleId: string;
  wakeId: string;
  taskId: string;
  executionId: string;
  windowId: string;
  status: AutonomyActivityStatus;
  summary: string | null;
  sharedMessageId: string | null;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutonomyActivityWithShare extends AutonomyActivityRecord {
  sharedMessage: { channel: "scene" | "phone"; messageId: string; windowId: string; content: string; createdAt: string } | null;
}

export type FeedWake = Pick<AutonomyWakeRecord, "wakeId" | "roleId" | "kind" | "scheduledAt" | "status" | "createdAt"> & {
  displayIntent: string | null;
  canCancel: boolean;
  hasError: boolean;
};
export type FeedActivityOrigin =
  | "schedule"
  | "first_activation"
  | "budget_resume"
  | "reflection_evening"
  | "reflection_memory"
  | "reflection_idle"
  | "coplay"
  | "dialogue_observation"
  | "autonomy";

export type FeedActivity = Pick<AutonomyActivityWithShare,
  "activityId" | "roleId" | "wakeId" | "taskId" | "status" | "sharedMessageId" | "startedAt" | "finishedAt" | "sharedMessage"> & {
  origin: FeedActivityOrigin;
  actions: FeedActionItem[];
};

interface BudgetRow {
  role_id: string;
  local_date: string;
  used_points: number;
  daily_limit: number;
  unlimited: number;
  updated_at: string;
}

interface WakeRow {
  schedule_id:string|null;
  schedule_revision:number|null;
  attempt_no:number|null;
  reflection_opportunity_id:string|null;
  wake_id: string;
  role_id: string;
  kind: AutonomyWakeKind;
  scheduled_at: string;
  intent: string;
  status: AutonomyWakeStatus;
  source_execution_id: string | null;
  task_id: string | null;
  activity_id: string | null;
  claimed_at: string | null;
  completed_at: string | null;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
}

interface ActivityRow {
  activity_id: string;
  role_id: string;
  wake_id: string;
  task_id: string;
  execution_id: string;
  window_id: string;
  status: AutonomyActivityStatus;
  summary: string | null;
  shared_message_id: string | null;
  started_at: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ToolReservationRow {
  tool_call_id: string;
  role_id: string;
  local_date: string;
  counted: number;
  status: AutonomyToolReservationStatus;
  created_at: string;
  updated_at: string;
}

export class AutonomyStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
    private readonly timeZone?: string,
  ) {}

  getBudget(nowIso = new Date().toISOString()): AutonomyBudgetRecord {
    return this.db.transaction(() => {
      this.ensureBudgetRow(nowIso);
      return this.readBudget();
    })();
  }

  setBudget(input: {
    dailyLimit: number;
    unlimited: boolean;
    now?: string;
  }): AutonomyBudgetRecord {
    if (!Number.isInteger(input.dailyLimit) || input.dailyLimit <= 0) {
      throw new AppError(
        400,
        "AUTONOMY_BUDGET_INVALID",
        "自主活动每日额度必须是正整数",
      );
    }
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      this.ensureBudgetRow(now);
      this.db
        .prepare(
          `UPDATE autonomy_budget
              SET daily_limit = ?, unlimited = ?, updated_at = ?
            WHERE role_id = ?`,
        )
        .run(
          input.dailyLimit,
          input.unlimited ? 1 : 0,
          now,
          this.roleId,
        );
      return this.readBudget();
    })();
  }

  consumePoint(input: {
    now?: string;
  }): { budget: AutonomyBudgetRecord; counted: boolean; exhausted: boolean } {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      this.ensureBudgetRow(now);
      const current = this.readBudget();
      if (current.unlimited) {
        return { budget: current, counted: false, exhausted: false };
      }
      if (current.usedPoints >= current.dailyLimit) {
        return { budget: current, counted: false, exhausted: true };
      }
      this.db
        .prepare(
          `UPDATE autonomy_budget
              SET used_points = used_points + 1, updated_at = ?
            WHERE role_id = ?`,
        )
        .run(now, this.roleId);
      return {
        budget: this.readBudget(),
        counted: true,
        exhausted: false,
      };
    })();
  }

  reserveToolPoint(input: { toolCallId: string; now?: string }): {
    budget: AutonomyBudgetRecord;
    counted: boolean;
    localDate: string;
    exhausted: boolean;
  } {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      this.ensureBudgetRow(now);
      const current = this.readBudget();
      const existing = this.getToolReservationRow(input.toolCallId);
      if (existing !== undefined) {
        return {
          budget: current,
          counted: existing.counted === 1,
          localDate: existing.local_date,
          exhausted: false,
        };
      }
      if (current.unlimited) {
        this.insertToolReservation({
          toolCallId: input.toolCallId,
          localDate: current.localDate,
          counted: false,
          now,
        });
        return {
          budget: current,
          counted: false,
          localDate: current.localDate,
          exhausted: false,
        };
      }
      if (current.usedPoints >= current.dailyLimit) {
        return {
          budget: current,
          counted: false,
          localDate: current.localDate,
          exhausted: true,
        };
      }
      this.db
        .prepare(
          `UPDATE autonomy_budget
              SET used_points = used_points + 1, updated_at = ?
            WHERE role_id = ?`,
        )
        .run(now, this.roleId);
      this.insertToolReservation({
        toolCallId: input.toolCallId,
        localDate: current.localDate,
        counted: true,
        now,
      });
      return {
        budget: this.readBudget(),
        counted: true,
        localDate: current.localDate,
        exhausted: false,
      };
    })();
  }

  commitToolReservation(input: { toolCallId: string; now?: string }): {
    counted: boolean;
    found: boolean;
  } {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const row = this.getToolReservationRow(input.toolCallId);
      if (row === undefined) {
        return { counted: false, found: false };
      }
      if (row.status === "committed") {
        return { counted: row.counted === 1, found: true };
      }
      if (row.status === "released") {
        return { counted: false, found: true };
      }
      const currentDate = localDateFromIso(now, this.timeZone);
      if (row.counted === 1 && row.local_date === currentDate) {
        this.markToolReservation({
          toolCallId: input.toolCallId,
          status: "committed",
          counted: true,
          now,
        });
        return { counted: true, found: true };
      }
      this.ensureBudgetRow(now);
      const budget = this.readBudget();
      if (budget.unlimited) {
        this.markToolReservation({
          toolCallId: input.toolCallId,
          status: "committed",
          counted: false,
          now,
        });
        return { counted: false, found: true };
      }
      if (budget.usedPoints >= budget.dailyLimit) {
        throw new AutonomyBudgetExhaustedError(
          this.roleId,
          budget.dailyLimit,
          budget.usedPoints,
        );
      }
      this.db
        .prepare(
          `UPDATE autonomy_budget
              SET used_points = used_points + 1, updated_at = ?
            WHERE role_id = ?`,
        )
        .run(now, this.roleId);
      this.markToolReservation({
        toolCallId: input.toolCallId,
        status: "committed",
        counted: true,
        now,
      });
      return { counted: true, found: true };
    })();
  }

  releaseToolReservation(input: { toolCallId: string; now?: string }): {
    released: boolean;
    refunded: boolean;
  } {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const row = this.getToolReservationRow(input.toolCallId);
      if (row === undefined || row.status !== "reserved") {
        return { released: false, refunded: false };
      }
      let refunded = false;
      if (row.counted === 1) {
        const result = this.db
          .prepare(
            `UPDATE autonomy_budget
                SET used_points = used_points - 1, updated_at = ?
              WHERE role_id = ? AND local_date = ? AND used_points > 0`,
          )
          .run(now, this.roleId, row.local_date);
        refunded = result.changes > 0;
      }
      this.markToolReservation({
        toolCallId: input.toolCallId,
        status: "released",
        counted: row.counted === 1,
        now,
      });
      return { released: true, refunded };
    })();
  }

  reconcileToolReservations(now = new Date().toISOString()): {
    committed: number;
    released: number;
    metered: number;
  } {
    return this.db.transaction(() => {
      const reserved = this.db
        .prepare(
          `SELECT r.tool_call_id, r.role_id, r.local_date, r.counted, r.status,
                  r.created_at, r.updated_at, tc.status AS call_status,
                  e.status AS execution_status, tr.status AS result_status
             FROM autonomy_tool_reservations r
             JOIN tool_calls tc ON tc.tool_call_id = r.tool_call_id
             JOIN executions e ON e.execution_id = tc.execution_id
             LEFT JOIN tool_results tr ON tr.tool_call_id = r.tool_call_id
            WHERE r.role_id = ? AND r.status = 'reserved'
            ORDER BY r.created_at ASC, r.rowid ASC`,
        )
        .all(this.roleId) as Array<
        ToolReservationRow & {
          call_status: string;
          execution_status: string;
          result_status: string | null;
        }
      >;
      let committed = 0;
      let released = 0;
      for (const row of reserved) {
        if (row.execution_status === "paused") {
          continue;
        }
        // 预留提交先于实际派发；仍为 reserved 说明派发没有被确认。
        const dispatched =
          row.result_status === "success" || row.result_status === "unknown";
        if (dispatched) {
          this.markToolReservation({
            toolCallId: row.tool_call_id,
            status: "committed",
            counted: row.counted === 1,
            now,
          });
          committed += 1;
        } else {
          if (row.counted === 1) {
            this.db
              .prepare(
                `UPDATE autonomy_budget
                    SET used_points = used_points - 1, updated_at = ?
                  WHERE role_id = ? AND local_date = ? AND used_points > 0`,
              )
              .run(now, this.roleId, row.local_date);
          }
          this.markToolReservation({
            toolCallId: row.tool_call_id,
            status: "released",
            counted: row.counted === 1,
            now,
          });
          released += 1;
        }
      }
      let metered = 0;
      const committedRows = this.db
        .prepare(
          `SELECT r.tool_call_id, r.counted, r.updated_at AS dispatched_at, tc.execution_id, tc.task_id
             FROM autonomy_tool_reservations r
             JOIN tool_calls tc ON tc.tool_call_id = r.tool_call_id
            WHERE r.role_id = ? AND r.status = 'committed'
              AND NOT EXISTS (
                SELECT 1 FROM call_metering m
                 WHERE m.call_kind = 'tool' AND m.call_id = r.tool_call_id
              )
            ORDER BY r.created_at ASC, r.rowid ASC`,
        )
        .all(this.roleId) as Array<{
        tool_call_id: string;
        counted: number;
        dispatched_at: string;
        execution_id: string;
        task_id: string;
      }>;
      for (const row of committedRows) {
        const result = this.db
          .prepare(
            `INSERT OR IGNORE INTO call_metering
               (metering_id, role_id, execution_id, task_id, batch_id,
                call_kind, call_id, purpose, counted, created_at)
             VALUES (?, ?, ?, ?, NULL, 'tool', ?, 'autonomous', ?, ?)`,
          )
          .run(
            randomUUID(),
            this.roleId,
            row.execution_id,
            row.task_id,
            row.tool_call_id,
            row.counted,
            row.dispatched_at,
          );
        metered += result.changes > 0 ? 1 : 0;
      }
      return { committed, released, metered };
    })();
  }

  reconcileTerminalActivities(now = new Date().toISOString(), continuing: ReadonlySet<string> = new Set()): {
    activities: number;
    wakes: number;
  } {
    return this.db.transaction(() => {
      const activities = this.db
        .prepare(
          `SELECT a.activity_id, e.execution_id, e.status AS execution_status,
                  (SELECT m.content FROM messages m
                    WHERE m.execution_id = a.execution_id
                      AND m.sender = 'assistant' AND m.status = 'completed'
                    ORDER BY m.sequence DESC LIMIT 1) AS reply
             FROM autonomy_activities a
             JOIN executions e ON e.execution_id = a.execution_id
            WHERE a.role_id = ? AND a.status = 'running'
              AND e.status IN ('completed', 'failed')
            ORDER BY a.created_at ASC, a.rowid ASC`,
        )
        .all(this.roleId) as Array<{
        activity_id: string;
        execution_id: string;
        execution_status: "completed" | "failed";
        reply: string | null;
      }>;
      const ended = activities.filter(row => !continuing.has(row.execution_id));
      for (const row of ended) {
        const status =
          row.execution_status === "completed" ? "completed" : "failed";
        this.db
          .prepare(
            `UPDATE autonomy_activities
                SET status = ?, summary = COALESCE(?, summary),
                    finished_at = ?, updated_at = ?
              WHERE activity_id = ? AND role_id = ?`,
          )
          .run(
            status,
            status === "completed" ? truncateText(row.reply, 2000) : null,
            now,
            now,
            row.activity_id,
            this.roleId,
          );
      }
      const wakes = this.db
        .prepare(
          `SELECT w.wake_id, a.status AS activity_status
             FROM autonomy_wakes w
             JOIN autonomy_activities a ON a.activity_id = w.activity_id
            WHERE w.role_id = ? AND w.status = 'claimed'
              AND a.status IN ('completed', 'failed')`,
        )
        .all(this.roleId) as Array<{
        wake_id: string;
        activity_status: "completed" | "failed";
      }>;
      for (const row of wakes) {
        this.completeWake({
          wakeId: row.wake_id,
          errorCode:
            row.activity_status === "failed" ? "EXECUTION_FAILED" : null,
          now,
        });
      }
      return { activities: ended.length, wakes: wakes.length };
    })();
  }

  getToolReservation(
    toolCallId: string,
  ): AutonomyToolReservationRecord | null {
    const row = this.getToolReservationRow(toolCallId);
    return row === undefined ? null : mapToolReservation(row);
  }

  private getToolReservationRow(
    toolCallId: string,
  ): ToolReservationRow | undefined {
    return this.db
      .prepare(
        `SELECT tool_call_id, role_id, local_date, counted, status,
                created_at, updated_at
           FROM autonomy_tool_reservations
          WHERE tool_call_id = ? AND role_id = ?`,
      )
      .get(toolCallId, this.roleId) as ToolReservationRow | undefined;
  }

  private insertToolReservation(input: {
    toolCallId: string;
    localDate: string;
    counted: boolean;
    now: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO autonomy_tool_reservations
           (tool_call_id, role_id, local_date, counted, status,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, 'reserved', ?, ?)`,
      )
      .run(
        input.toolCallId,
        this.roleId,
        input.localDate,
        input.counted ? 1 : 0,
        input.now,
        input.now,
      );
  }

  private markToolReservation(input: {
    toolCallId: string;
    status: AutonomyToolReservationStatus;
    counted: boolean;
    now: string;
  }): void {
    this.db
      .prepare(
        `UPDATE autonomy_tool_reservations
            SET status = ?, counted = ?, updated_at = ?
          WHERE tool_call_id = ? AND role_id = ?`,
      )
      .run(
        input.status,
        input.counted ? 1 : 0,
        input.now,
        input.toolCallId,
        this.roleId,
      );
  }

  hasPendingFirstActivation(): boolean {
    return this.db
      .prepare("SELECT 1 FROM roles WHERE role_id = ? AND first_activation_pending = 1")
      .get(this.roleId) !== undefined;
  }

  deferFirstActivation(until: string): void {
    this.db.prepare(`UPDATE autonomy_wakes SET scheduled_at = ?
      WHERE role_id = ? AND wake_id = ? AND status = 'pending' AND julianday(scheduled_at) < julianday(?)`)
      .run(until, this.roleId, FIRST_ACTIVATION_WAKE_PREFIX + this.roleId, until);
  }

  enqueueFirstActivation(now: string, delayMs: number): void {
    this.db.transaction(() => {
      const claimed = this.db.prepare(
        "UPDATE roles SET first_activation_pending = 0 WHERE role_id = ? AND first_activation_pending = 1",
      ).run(this.roleId);
      if (claimed.changes === 0) return;
      this.createWake({
        wakeId: `${FIRST_ACTIVATION_WAKE_PREFIX}${this.roleId}`,
        kind: "scheduled",
        scheduledAt: new Date(Date.parse(now) + delayMs).toISOString(),
        intent: "你第一次开始活动。按照自己的设定想想现在是否有想做的事。你可以使用已经启用的能力采取行动、安排稍后的活动，也可以保持等待。只有确实想主动告诉用户的内容才用 autonomy_share 分享。",
        now,
      });
    }).immediate();
  }

  createWake(input: {
    wakeId?: string;
    kind: AutonomyWakeKind;
    scheduledAt: string;
    intent: string;
    sourceExecutionId?: string | null;
    taskId?: string | null;
    now?: string;
  }): AutonomyWakeRecord {
    const scheduled = Date.parse(input.scheduledAt);
    if (Number.isNaN(scheduled)) {
      throw new AppError(
        400,
        "AUTONOMY_WAKE_TIME_INVALID",
        "自主安排时间格式无效",
      );
    }
    const scheduledAt = new Date(scheduled).toISOString();
    const intent = input.intent.trim();
    if (intent.length === 0) {
      throw new AppError(
        400,
        "AUTONOMY_WAKE_INTENT_INVALID",
        "自主安排目标不能为空",
      );
    }
    const now = input.now ?? new Date().toISOString();
    const wakeId = input.wakeId ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO autonomy_wakes
           (wake_id, role_id, kind, scheduled_at, intent, status,
            source_execution_id, task_id, activity_id, claimed_at,
            completed_at, last_error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        wakeId,
        this.roleId,
        input.kind,
        scheduledAt,
        intent,
        input.sourceExecutionId ?? null,
        input.taskId ?? null,
        now,
        now,
      );
    return this.getWake(wakeId);
  }

  getWake(wakeId: string): AutonomyWakeRecord {
    const row = this.db
      .prepare(
        "SELECT * FROM autonomy_wakes WHERE wake_id = ? AND role_id = ?",
      )
      .get(wakeId, this.roleId) as WakeRow | undefined;
    if (!row) {
      throw new AppError(404, "AUTONOMY_WAKE_NOT_FOUND", "自主安排不存在");
    }
    return mapWake(row);
  }

  listWakes(limit = 100, offset = 0): AutonomyWakeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM autonomy_wakes
          WHERE role_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(this.roleId, limit, offset) as WakeRow[];
    return rows.map(mapWake);
  }

  markMemoryReflection(formedAt: string, immediate: boolean, formationKey = formedAt, sourceIds: readonly string[] = []): void {
    new ReflectionOpportunityStore(this.db, this.roleId, this.timeZone).mark(formationKey,formedAt,immediate,sourceIds);
  }

  listFeedWakes(limit = 100, offset = 0): FeedWake[] {
    return (this.db.prepare(`SELECT w.wake_id AS wakeId, w.role_id AS roleId, w.kind,
      w.scheduled_at AS scheduledAt, w.status, w.created_at AS createdAt,
      CASE WHEN ${explicitSchedule} THEN w.intent END AS displayIntent,
      ${cancellableSchedule} AS canCancel, w.last_error_code IS NOT NULL AS hasError
      FROM autonomy_wakes w WHERE w.role_id = ?
        AND ((${explicitSchedule}) OR w.kind = 'budget_resume' OR w.wake_id = ?)
      ORDER BY w.created_at DESC, w.rowid DESC LIMIT ? OFFSET ?`)
      .all(this.roleId, `${FIRST_ACTIVATION_WAKE_PREFIX}${this.roleId}`, limit, offset) as Array<Omit<FeedWake, "hasError" | "canCancel"> & { hasError: number; canCancel: number }>)
      .map(row => ({ ...row, hasError: Boolean(row.hasError), canCancel: Boolean(row.canCancel) }));
  }

  pendingWakes(): AutonomyWakeRecord[] {
    return (this.db.prepare(`SELECT * FROM autonomy_wakes WHERE role_id=? AND status='pending'
      ORDER BY julianday(scheduled_at),created_at`).all(this.roleId) as WakeRow[]).map(mapWake);
  }

  nextPendingWake(): AutonomyWakeRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM autonomy_wakes
          WHERE role_id = ? AND status = 'pending'
          ORDER BY julianday(scheduled_at) ASC, created_at ASC
          LIMIT 1`,
      )
      .get(this.roleId) as WakeRow | undefined;
    return row === undefined ? null : mapWake(row);
  }

  completeWake(input: {
    wakeId: string;
    errorCode?: string | null;
    now?: string;
  }): AutonomyWakeRecord {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE autonomy_wakes
        SET status='completed',completed_at=?,last_error_code=?,updated_at=?
        WHERE wake_id=? AND role_id=? AND status='claimed'`)
        .run(now,input.errorCode ?? null,now,input.wakeId,this.roleId);
      if (changed.changes) new ReminderDeliveryStore(this.db,this.roleId).finish(input.wakeId,now,input.errorCode);
      if (changed.changes && (input.wakeId.startsWith("reflection:") || this.getWake(input.wakeId).reflectionOpportunityId))
        new ReflectionOpportunityStore(this.db, this.roleId, this.timeZone).finish(input.wakeId,now,!!input.errorCode,input.errorCode);
      return this.getWake(input.wakeId);
    })();
  }

  cancelWake(wakeId: string, now = new Date().toISOString()): AutonomyWakeRecord {
    return this.db.transaction(()=>{
    const result = this.db
      .prepare(
        `UPDATE autonomy_wakes AS w
            SET status = 'cancelled', completed_at = ?, updated_at = ?
          WHERE w.wake_id = ? AND w.role_id = ? AND ${cancellableSchedule}`,
      )
      .run(now, now, wakeId, this.roleId);
    if (result.changes === 0) {
      const existing = this.db
        .prepare(
          "SELECT status FROM autonomy_wakes WHERE wake_id = ? AND role_id = ?",
        )
        .get(wakeId, this.roleId);
      if (existing === undefined) {
        throw new AppError(404, "AUTONOMY_WAKE_NOT_FOUND", "自主安排不存在");
      }
      if ((existing as { status: string }).status === "pending") {
        throw new AppError(409, "AUTONOMY_WAKE_NOT_CANCELLABLE", "只能取消未承担任务续接的普通安排");
      }
      throw new AppError(
        409,
        "AUTONOMY_WAKE_NOT_PENDING",
        "只有待执行的自主安排可以取消",
      );
    }
    const wake=this.getWake(wakeId);
    if (wake.scheduleId) {
      const schedules=new AutonomyScheduleStore(this.db,this.roleId);
      const s=schedules.get(wake.scheduleId);
      if (s?.activeWakeId===wakeId) schedules.cancel(s,now,"USER_CANCELLED");
    }
    return wake;
    }).immediate();
  }

  cancelPendingBudgetResumes(
    taskId: string,
    reason: string,
    now = new Date().toISOString(),
  ): number {
    const result = this.db
      .prepare(
        `UPDATE autonomy_wakes
            SET status = 'cancelled', completed_at = ?,
                last_error_code = ?, updated_at = ?
          WHERE role_id = ? AND task_id = ? AND kind = 'budget_resume'
            AND status = 'pending'`,
      )
      .run(now, reason, now, this.roleId, taskId);
    return result.changes;
  }

  private cancelPendingWake(
    wakeId: string,
    reason: string,
    now: string,
  ): void {
    this.db
      .prepare(
        `UPDATE autonomy_wakes
            SET status = 'cancelled', completed_at = ?,
                last_error_code = ?, updated_at = ?
          WHERE wake_id = ? AND role_id = ? AND status = 'pending'`,
      )
      .run(now, reason, now, wakeId, this.roleId);
  }

  listActivities(limit = 100, offset = 0): AutonomyActivityRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM autonomy_activities
          WHERE role_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(this.roleId, limit, offset) as ActivityRow[];
    return rows.map(mapActivity);
  }

  listActivitiesWithShares(limit = 100, offset = 0): AutonomyActivityWithShare[] {
    return this.readActivitiesWithShares(limit, offset, false).map(({ origin: _origin, actions: _actions, ...rest }) => rest);
  }

  listFeedActivities(limit = 100, offset = 0, resolveRoleName?: ResolveRoleName): FeedActivity[] {
    return this.readActivitiesWithShares(limit, offset, true, resolveRoleName).map(activity => ({
      activityId: activity.activityId, roleId: activity.roleId, wakeId: activity.wakeId, taskId: activity.taskId,
      status: activity.status, startedAt: activity.startedAt, finishedAt: activity.finishedAt,
      sharedMessageId: activity.sharedMessageId, sharedMessage: activity.sharedMessage,
      origin: activity.origin, actions: activity.actions,
    }));
  }

  private readActivitiesWithShares(
    limit: number,
    offset: number,
    feed: boolean,
    resolveRoleName?: ResolveRoleName,
  ): Array<AutonomyActivityWithShare & { origin: FeedActivityOrigin; actions: FeedActionItem[] }> {
    const rows = this.db.prepare(
      `WITH shares AS MATERIALIZED (${verifiedAutonomyShares} AND s.role_id = @roleId),
        latest_shares AS (
          SELECT activity_id, message_id, row_number() OVER (PARTITION BY activity_id ORDER BY stream_event_id DESC) AS rank
          FROM shares WHERE activity_id IS NOT NULL
        )
        SELECT act.*, w.kind AS wake_kind, COALESCE(linked.message_id, latest.message_id) AS verified_id,
              m.message_id AS share_message_id, m.window_id AS share_window_id,
              m.channel AS share_channel, CASE WHEN m.channel = 'phone' THEN '收到新短信' ELSE m.content END AS share_content, m.created_at AS share_created_at
         FROM autonomy_activities act
         LEFT JOIN autonomy_wakes w ON w.wake_id = act.wake_id AND w.role_id = act.role_id
         LEFT JOIN latest_shares latest ON latest.activity_id = act.activity_id AND latest.rank = 1
         LEFT JOIN (SELECT DISTINCT activity_id, message_id FROM shares) linked
           ON linked.activity_id = act.activity_id AND linked.message_id = act.shared_message_id
         LEFT JOIN messages m ON m.message_id = COALESCE(linked.message_id, latest.message_id)
           AND m.deleted_at IS NULL AND trim(m.content) <> ''
        WHERE act.role_id = @roleId
          AND (
            @feed = 0
            OR (
              act.wake_id NOT LIKE 'role-exchange:%'
              AND (
                m.message_id IS NOT NULL
                OR (${explicitSchedule})
                OR w.kind = 'budget_resume'
                OR EXISTS (
                  SELECT 1 FROM executions x
                   WHERE x.role_id = act.role_id
                     AND (
                       x.execution_id = act.execution_id
                       OR (
                         x.window_id = act.window_id
                         AND EXISTS (
                           SELECT 1 FROM execution_tasks et
                            WHERE et.execution_id = x.execution_id
                              AND et.task_id = act.task_id
                              AND et.relation IN ('initiates', 'continues')
                         )
                         AND (${activityForExecution}) = act.activity_id
                       )
                     )
                     AND ${visibleActionExistsSql("x")}
                )
              )
            )
          )
        ORDER BY act.created_at DESC, act.rowid DESC LIMIT @limit OFFSET @offset`,
    ).all({ roleId: this.roleId, feed: Number(feed), limit, offset }) as Array<ActivityRow & {
      wake_kind: AutonomyWakeKind | null;
      verified_id: string | null;
      share_message_id: string | null; share_window_id: string | null;
      share_channel: "scene" | "phone"; share_content: string | null; share_created_at: string | null;
    }>;
    const actionsByActivity = feed
      // 短信动态只返回占位信息，不把同轮穿搭、近况等详情带到客户端。
      ? this.loadActivityActions(rows.filter(row => row.share_channel !== "phone").map(row => row.activity_id), resolveRoleName)
      : new Map<string, FeedActionItem[]>();
    return rows.map(row => ({
      ...mapActivity(row),
      sharedMessageId: row.verified_id ?? (feed ? null : row.shared_message_id),
      sharedMessage: row.share_message_id === null ? null : {
        messageId: row.share_message_id, windowId: row.share_window_id!,
        channel: row.share_channel, content: row.share_content!, createdAt: row.share_created_at!,
      },
      origin: activityOriginOf(row.wake_id, row.wake_kind),
      actions: actionsByActivity.get(row.activity_id) ?? [],
    }));
  }

  private loadActivityActions(
    activityIds: readonly string[],
    resolveRoleName?: ResolveRoleName,
  ): Map<string, FeedActionItem[]> {
    const result = new Map<string, FeedActionItem[]>();
    if (activityIds.length === 0) return result;
    const placeholders = activityIds.map(() => "?").join(", ");
    const execLinks = this.db
      .prepare(
        `SELECT act.activity_id, x.execution_id
           FROM autonomy_activities act
           JOIN executions x ON x.role_id = act.role_id
          WHERE act.role_id = ?
            AND act.activity_id IN (${placeholders})
            AND (
              x.execution_id = act.execution_id
              OR (
                x.window_id = act.window_id
                AND EXISTS (
                  SELECT 1 FROM execution_tasks et
                   WHERE et.execution_id = x.execution_id
                     AND et.task_id = act.task_id
                     AND et.relation IN ('initiates', 'continues')
                )
                AND (${activityForExecution}) = act.activity_id
              )
            )
          ORDER BY x.rowid ASC`,
      )
      .all(this.roleId, ...activityIds) as Array<{
      activity_id: string;
      execution_id: string;
    }>;
    if (execLinks.length === 0) return result;
    const actionsByExec = loadActionsByExecutionIds(
      this.db,
      this.roleId,
      execLinks.map((link) => link.execution_id),
      resolveRoleName,
    );
    for (const link of execLinks) {
      const items = actionsByExec.get(link.execution_id);
      if (!items || items.length === 0) continue;
      const existing = result.get(link.activity_id);
      if (existing) {
        existing.push(...items);
      } else {
        result.set(link.activity_id, [...items]);
      }
    }
    for (const items of result.values()) {
      items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    }
    return result;
  }

  hasPausedActivity(): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM autonomy_activities a
           JOIN tasks t ON t.task_id = a.task_id
          WHERE a.role_id = ? AND a.status = 'paused' AND t.status = 'paused'
          LIMIT 1`,
      )
      .get(this.roleId);
    return row !== undefined;
  }

  getActivity(activityId: string): AutonomyActivityRecord {
    const row = this.db
      .prepare(
        "SELECT * FROM autonomy_activities WHERE activity_id = ? AND role_id = ?",
      )
      .get(activityId, this.roleId) as ActivityRow | undefined;
    if (!row) {
      throw new AppError(
        404,
        "AUTONOMY_ACTIVITY_NOT_FOUND",
        "自主活动不存在",
      );
    }
    return mapActivity(row);
  }

  getLatestActivityByTask(taskId: string): AutonomyActivityRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM autonomy_activities
          WHERE role_id = ? AND task_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(this.roleId, taskId) as ActivityRow | undefined;
    return row === undefined ? null : mapActivity(row);
  }

  getActivityByExecution(executionId: string): AutonomyActivityRecord | null {
    const row = this.db
      .prepare(
        `SELECT a.* FROM executions x JOIN autonomy_activities a
          ON a.activity_id = COALESCE((SELECT own.activity_id FROM autonomy_activities own
            WHERE own.execution_id = x.execution_id AND own.role_id = x.role_id LIMIT 1), (${activityForExecution}))
          WHERE x.role_id = ? AND x.execution_id = ?`,
      )
      .get(this.roleId, executionId) as ActivityRow | undefined;
    return row === undefined ? null : mapActivity(row);
  }

  /** 与续行领取共用事务。旧版本停止和后台工具让路时，执行已中断，活动可能仍为 running。 */
  resumeActivity(taskId: string, execution: ExecutionRecord, sourceExecutionId?: string) {
    const a = this.getActivityByExecution(sourceExecutionId ?? execution.executionId);
    if (!a || a.taskId !== taskId || a.windowId !== execution.windowId) return null;
    if (a.status !== "running" && a.status !== "paused") return null;
    const wake = this.getWake(a.wakeId);
    const schedule = wake.scheduleId ? new AutonomyScheduleStore(this.db, this.roleId).get(wake.scheduleId) : null;
    if (wake.activityId !== a.activityId || wake.status !== "claimed" ||
        (wake.taskId && wake.taskId !== taskId) || (wake.scheduleId &&
          (!schedule || schedule.revision !== wake.scheduleRevision || schedule.activeWakeId !== wake.wakeId))) {
      throw new AppError(409, "AUTONOMY_CONTINUATION_STALE", "活动已结束或日程已变化");
    }
    return this.updateActivity({ activityId: a.activityId, executionId: execution.executionId, status: "running", now: execution.createdAt });
  }

  pauseActivity(executionId: string, taskId: string, now: string) {
    this.db.prepare(`UPDATE autonomy_activities SET status='paused',updated_at=?
      WHERE role_id=? AND task_id=? AND execution_id=? AND status='running'`).run(now, this.roleId, taskId, executionId);
  }

  findPendingBudgetResume(taskId: string): AutonomyWakeRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM autonomy_wakes
          WHERE role_id = ? AND kind = 'budget_resume'
            AND task_id = ? AND status = 'pending'
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(this.roleId, taskId) as WakeRow | undefined;
    return row === undefined ? null : mapWake(row);
  }

  /** 延后投递只关联正式消息，不能改写已结束活动的终态与完成时间。 */
  linkShare(activityId: string, messageId: string, now: string): void {
    this.db.prepare(`UPDATE autonomy_activities SET shared_message_id=?,updated_at=?
      WHERE activity_id=? AND role_id=?`).run(messageId,now,activityId,this.roleId);
  }

  updateActivity(input: {
    activityId: string;
    status: AutonomyActivityStatus;
    executionId?: string;
    summary?: string | null;
    sharedMessageId?: string | null;
    now?: string;
  }): AutonomyActivityRecord {
    const now = input.now ?? new Date().toISOString();
    const sets = ["status = ?", "updated_at = ?"];
    const values: Array<string | null> = [input.status, now];
    if (input.executionId !== undefined) {
      sets.push("execution_id = ?");
      values.push(input.executionId);
    }
    if (input.summary !== undefined) {
      sets.push("summary = ?");
      values.push(input.summary);
    }
    if (input.sharedMessageId !== undefined) {
      sets.push("shared_message_id = ?");
      values.push(input.sharedMessageId);
    }
    if (input.status === "completed" || input.status === "failed") {
      sets.push("finished_at = ?");
      values.push(now);
    }
    values.push(input.activityId, this.roleId);
    this.db
      .prepare(
        `UPDATE autonomy_activities SET ${sets.join(", ")}
          WHERE activity_id = ? AND role_id = ?`,
      )
      .run(...values);
    return this.getActivity(input.activityId);
  }

  beginDueWake(input: {
    selectedWakeId?: string | undefined;
    coplay?: { wakeId: string; intent: string } | undefined;
    windowId: string;
    now?: string;
  }): BegunAutonomyWake | null {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const running = this.db
        .prepare(
          "SELECT execution_id FROM executions WHERE role_id = ? AND status = 'running' LIMIT 1",
        )
        .get(this.roleId) as { execution_id: string } | undefined;
      if (running) {
        return null;
      }
      const opportunities = new ReflectionOpportunityStore(this.db, this.roleId, this.timeZone);
      opportunities.retireDuplicateResumes(now);
      const wakeRow = input.coplay && !input.selectedWakeId ? undefined : this.db.prepare(`SELECT * FROM autonomy_wakes
        WHERE role_id=? AND status='pending' AND julianday(scheduled_at)<=julianday(?) AND (? IS NULL OR wake_id=?)
        ORDER BY schedule_id IS NULL,julianday(scheduled_at),created_at LIMIT 1`)
        .get(this.roleId,now,input.selectedWakeId ?? null,input.selectedWakeId ?? null) as WakeRow | undefined;
      if (wakeRow?.wake_id.startsWith("role-exchange:contact:") &&
          new AutonomyArbitrationStore(this.db).findBlockingWake(this.roleId,now,"peer",wakeRow.wake_id)) return null;
      if (!wakeRow && !input.coplay) {
        return null;
      }
      const role = this.db
        .prepare("SELECT state_version FROM roles WHERE role_id = ?")
        .get(this.roleId) as { state_version: number } | undefined;
      if (!role) {
        return null;
      }
      const window = this.db
        .prepare(
          "SELECT window_id FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(input.windowId, this.roleId) as
        | { window_id: string }
        | undefined;
      if (!window) {
        throw new AppError(404, "AUTONOMY_WINDOW_NOT_FOUND", "自主活动窗口不存在");
      }

      const reflectionId = !wakeRow && input.coplay?.wakeId.startsWith("reflection:") ? input.coplay.wakeId : undefined;
      // 物理次数与消耗的失败预算分离，维护让路后也必须使用新编号。
      const prior = reflectionId ? Number(this.db.prepare(`SELECT count(*) FROM autonomy_wakes
        WHERE role_id=? AND (reflection_opportunity_id=? OR wake_id=?)`).pluck().get(this.roleId,reflectionId,reflectionId)) : 0;
      const physicalId = prior ? reflectionId+":retry:"+prior : input.coplay?.wakeId;
      if (reflectionId && !opportunities.claim(reflectionId,now,physicalId)) return null;
      // 共玩只在领取事务中落库，忙时后续点击仍可更新该批。
      const wake = wakeRow ? mapWake(wakeRow) : this.createWake({
        wakeId: physicalId!, intent: input.coplay!.intent, kind: "scheduled", scheduledAt: now, now,
      });
      if (wake.scheduleId && !new ReminderDeliveryStore(this.db,this.roleId)
        .claim(wake.scheduleId,wake.scheduleRevision!,wake.wakeId,now)) return null;
      let taskId: string | null = null;
      let relation: "initiates" | "continues" = "initiates";
      if (wake.kind === "budget_resume" || wake.taskId !== null) {
        const task = this.db.prepare(
          `SELECT t.status, t.origin, t.wait_reason, t.end_reason, latest.execution_id AS latest,
                  latest.window_id AS windowId
             FROM tasks t LEFT JOIN executions latest ON latest.execution_id=(
                  SELECT x.execution_id FROM execution_tasks et JOIN executions x USING(execution_id)
                    WHERE et.task_id=t.task_id AND et.relation IN ('initiates','continues')
                    ORDER BY x.rowid DESC LIMIT 1)
            WHERE t.task_id=? AND t.role_id=?`,
        ).get(wake.taskId, this.roleId) as {
          status: string; origin: string; wait_reason: string | null; end_reason: string | null; latest: string | null;
          windowId: string | null;
        } | undefined;
        if (!task || (wake.kind === "budget_resume" && task.origin !== "autonomous")) {
          this.cancelPendingWake(
            wake.wakeId,
            "AUTONOMY_RESUME_TASK_MISSING",
            now,
          );
          return null;
        }
        if (task.status !== "paused" && task.status !== "active") {
          this.cancelPendingWake(
            wake.wakeId,
            "AUTONOMY_RESUME_TASK_ENDED",
            now,
          );
          return null;
        }
        // 日程绑定当时那一段。任务后来改等工程、人工确认、熔断或额度时，旧日程只归档。
        const waiting = wake.kind === "budget_resume"
          ? task.status === "paused" && task.end_reason === "AUTONOMY_BUDGET_EXHAUSTED" && !task.wait_reason
          : task.status === "active" || (task.wait_reason === "AWAITING_USER_INPUT" &&
              (wake.sourceExecutionId === null || !this.db.prepare(
                "SELECT 1 FROM task_reply_requests WHERE task_id=? AND status='pending'",
              ).get(wake.taskId)));
        if (!waiting || (task.latest && !task.windowId) ||
            (wake.sourceExecutionId !== null && task.latest !== wake.sourceExecutionId)) {
          this.cancelPendingWake(wake.wakeId, "AUTONOMY_RESUME_WAIT_CHANGED", now);
          return null;
        }
        taskId = wake.taskId;
        if (task.status === "paused") {
          this.db
            .prepare(
              `UPDATE tasks
                  SET status = 'active', end_reason = NULL, wait_reason = NULL, continuable = 0, updated_at = ?
                WHERE task_id = ?`,
            )
            .run(now, taskId);
        }
        relation = "continues";
      }

      const executionId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO executions
             (execution_id, role_id, window_id, trigger_type, trigger_message_id,
              status, state_version_loaded, state_version_committed, created_at, updated_at)
           VALUES (?, ?, ?, 'autonomous', NULL, 'running', ?, NULL, ?, ?)`,
        )
        .run(
          executionId,
          this.roleId,
          input.windowId,
          role.state_version,
          now,
          now,
        );

      if (taskId === null) {
        taskId = randomUUID();
        this.db
          .prepare(
            `INSERT INTO tasks
               (task_id, role_id, goal, status, end_reason, origin,
                initiator_execution_id, created_at, updated_at)
             VALUES (?, ?, ?, 'active', NULL, 'autonomous', ?, ?, ?)`,
          )
          .run(
            taskId,
            this.roleId,
            wake.intent,
            executionId,
            now,
            now,
          );
      }

      this.db
        .prepare(
          `INSERT OR IGNORE INTO execution_tasks
             (execution_id, task_id, relation, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(executionId, taskId, relation, now);

      const activityId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO autonomy_activities
             (activity_id, role_id, wake_id, task_id, execution_id, window_id,
              status, summary, shared_message_id, started_at, finished_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, NULL, ?, NULL, ?, ?)`,
        )
        .run(
          activityId,
          this.roleId,
          wake.wakeId,
          taskId,
          executionId,
          input.windowId,
          now,
          now,
          now,
        );
      this.db
        .prepare(
          `UPDATE autonomy_wakes
              SET status = 'claimed', activity_id = ?, claimed_at = ?, updated_at = ?
            WHERE wake_id = ? AND status = 'pending'`,
        )
        .run(activityId, now, now, wake.wakeId);
      if (reflectionId) this.db.prepare(`UPDATE autonomy_wakes SET reflection_opportunity_id=?,attempt_no=?
        WHERE wake_id=?`).run(reflectionId,prior+1,wake.wakeId);
      this.db.prepare("UPDATE roles SET last_opportunity_at=? WHERE role_id=?").run(now,this.roleId);

      return {
        wake: this.getWake(wake.wakeId),
        execution: {
          executionId,
          roleId: this.roleId,
          windowId: input.windowId,
          triggerType: "autonomous" as const,
          triggerMessageId: null,
          status: "running" as const,
          stateVersionLoaded: role.state_version,
          stateVersionCommitted: null,
          decisionRound: null,
          createdAt: now,
          updatedAt: now,
        },
        taskId,
        activity: this.getActivity(activityId),
      };
    })();
  }

  private ensureBudgetRow(nowIso: string): void {
    const localDate = localDateFromIso(nowIso, this.timeZone);
    const row = this.db
      .prepare(
        "SELECT role_id, local_date FROM autonomy_budget WHERE role_id = ?",
      )
      .get(this.roleId) as { role_id: string; local_date: string } | undefined;
    if (!row) {
      this.db
        .prepare(
          `INSERT INTO autonomy_budget
             (role_id, local_date, used_points, daily_limit, unlimited, updated_at)
           VALUES (?, ?, 0, ?, 0, ?)`,
        )
        .run(this.roleId, localDate, DEFAULT_AUTONOMY_DAILY_LIMIT, nowIso);
      return;
    }
    if (row.local_date !== localDate) {
      this.db
        .prepare(
          `UPDATE autonomy_budget
              SET local_date = ?, used_points = 0, updated_at = ?
            WHERE role_id = ?`,
        )
        .run(localDate, nowIso, this.roleId);
    }
  }

  private readBudget(): AutonomyBudgetRecord {
    const row = this.db
      .prepare("SELECT * FROM autonomy_budget WHERE role_id = ?")
      .get(this.roleId) as BudgetRow | undefined;
    if (!row) {
      throw new AppError(
        500,
        "AUTONOMY_BUDGET_MISSING",
        "自主活动额度记录缺失",
      );
    }
    return {
      roleId: row.role_id,
      localDate: row.local_date,
      usedPoints: row.used_points,
      dailyLimit: row.daily_limit,
      unlimited: row.unlimited === 1,
      updatedAt: row.updated_at,
    };
  }
}

function mapWake(row: WakeRow): AutonomyWakeRecord {
  return {
    ...(row.schedule_id && {scheduleId:row.schedule_id,scheduleRevision:row.schedule_revision!}),
    ...(row.attempt_no && {attemptNo:row.attempt_no}),
    ...(row.reflection_opportunity_id && {reflectionOpportunityId:row.reflection_opportunity_id}),
    wakeId: row.wake_id,
    roleId: row.role_id,
    kind: row.kind,
    scheduledAt: row.scheduled_at,
    intent: row.intent,
    status: row.status,
    sourceExecutionId: row.source_execution_id,
    taskId: row.task_id,
    activityId: row.activity_id,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapActivity(row: ActivityRow): AutonomyActivityRecord {
  return {
    activityId: row.activity_id,
    roleId: row.role_id,
    wakeId: row.wake_id,
    taskId: row.task_id,
    executionId: row.execution_id,
    windowId: row.window_id,
    status: row.status,
    summary: row.summary,
    sharedMessageId: row.shared_message_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapToolReservation(
  row: ToolReservationRow,
): AutonomyToolReservationRecord {
  return {
    toolCallId: row.tool_call_id,
    roleId: row.role_id,
    localDate: row.local_date,
    counted: row.counted === 1,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function truncateText(value: string | null, limit: number): string | null {
  if (value === null) {
    return null;
  }
  const chars = Array.from(value);
  return chars.length <= limit
    ? value
    : `${chars.slice(0, limit).join("")}…`;
}

const UUID_WAKE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUserReminderWake(wakeId: string | undefined): boolean {
  return !!wakeId?.startsWith(USER_REMINDER_PREFIX) && UUID_WAKE_PATTERN.test(wakeId.slice(USER_REMINDER_PREFIX.length));
}

function activityOriginOf(
  wakeId: string,
  wakeKind: AutonomyWakeKind | null,
): FeedActivityOrigin {
  if (wakeKind === "budget_resume") return "budget_resume";
  if (wakeId.startsWith(FIRST_ACTIVATION_WAKE_PREFIX)) return "first_activation";
  if (wakeId.startsWith("reflection:evening:")) return "reflection_evening";
  if (wakeId.startsWith("reflection:memory:")) return "reflection_memory";
  if (wakeId.startsWith("reflection:idle:")) return "reflection_idle";
  if (wakeId.startsWith("coplay/")) return "coplay";
  if (wakeId.startsWith("dialogue-")) return "dialogue_observation";
  if (UUID_WAKE_PATTERN.test(wakeId) || isUserReminderWake(wakeId)) return "schedule";
  return "autonomy";
}
