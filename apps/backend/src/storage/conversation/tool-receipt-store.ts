import { randomUUID } from "node:crypto";
import type { ConversationToolOutcome } from "../../domain/conversation.js";
import type { ExecutionRecoveryStore } from "./execution-recovery-store.js";
import type { appendStreamEvent } from "./stream-event.js";
import type Database from "better-sqlite3";
import { parseJsonObject } from "./conversation-json.js";

interface InternalToolReceiptRow {
  execution_id: string;
  window_id: string | null;
  execution_status: string;
  payload_json: string;
  created_at: string;
}

export interface SaveInternalToolReceiptInput {
  executionId: string;
  windowId: string | null;
  taskId: string | null;
  stepKey: string;
  toolName: string;
  purpose: "user_chat" | "autonomous";
  counted: boolean;
  outcome?: ConversationToolOutcome;
  now: string;
}

export interface RecordToolMeteringInput {
  executionId: string;
  taskId: string | null;
  toolCallId: string;
  purpose?: "user_chat" | "user_task" | "memory_maintenance" | "autonomous" | "connection_test";
  counted?: boolean;
  now?: string;
}

/** 内部步骤的事件回执和工具计量共享事务。恢复时只查询原执行的任务归属。 */
export class ToolReceiptStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
    private readonly tasks: Pick<ExecutionRecoveryStore, "getPrimaryExecutionTask">,
    private readonly append: (input: Parameters<typeof appendStreamEvent>[2]) => void,
  ) {}

  scheduleReceipt(executionId:string,stepKey:string):ConversationToolOutcome|undefined {
    const recorded=this.db.prepare(`SELECT result_json FROM autonomy_schedule_commands
      WHERE role_id=? AND execution_id=? AND step_key=? AND status IN ('applied','awaiting_commit')`)
      .pluck().get(this.roleId,executionId,stepKey) as string|undefined;
    return recorded ? {status:"success",adaptedResult:JSON.parse(recorded)} : undefined;
  }

  getInternalToolReceipt(executionId: string, stepKey: string): {
    outcome: ConversationToolOutcome | null;
    counted: boolean;
    dispatchedAt: string;
  } | null {
    const row = this.db.prepare(
      `SELECT payload_json, created_at FROM execution_stream_events
        WHERE role_id = ? AND execution_id = ?
          AND event_type IN ('tool_started', 'tool_result_saved')
          AND json_extract(payload_json, '$.internalStepKey') = ?
        ORDER BY stream_event_id DESC LIMIT 1`,
    ).get(this.roleId, executionId, stepKey) as
      { payload_json: string; created_at: string } | undefined;
    if (row === undefined) return null;
    const payload = parseJsonObject(row.payload_json);
    return {
      outcome: (payload.outcome as ConversationToolOutcome | undefined) ?? null,
      counted: payload.counted === true,
      dispatchedAt: typeof payload.dispatchedAt === "string" ? payload.dispatchedAt : row.created_at,
    };
  }

  saveInternalToolReceipt(input: SaveInternalToolReceiptInput): void {
    // 复用业务事件保存步骤凭据；完成凭据与计量在同一事务中落盘。
    this.db.transaction(() => {
      const previous = this.getInternalToolReceipt(input.executionId, input.stepKey);
      const dispatchedAt = previous?.dispatchedAt ?? input.now;
      this.append({
        windowId: input.windowId,
        executionId: input.executionId,
        type: input.outcome === undefined ? "tool_started" : "tool_result_saved",
        payload: {
          executionId: input.executionId,
          toolCallId: input.stepKey,
          toolName: input.toolName,
          internalStepKey: input.stepKey,
          taskId: input.taskId,
          purpose: input.purpose,
          counted: input.counted,
          dispatchedAt,
          ...(input.outcome === undefined ? {} : { status: input.outcome.status, outcome: input.outcome }),
        },
        now: input.now,
      });
      if (input.outcome !== undefined && input.purpose === "autonomous") {
        this.recordToolMetering({
          executionId: input.executionId,
          taskId: input.taskId,
          toolCallId: input.stepKey,
          purpose: input.purpose,
          counted: input.counted,
          now: dispatchedAt,
        });
      }
    })();
  }

  private latestInternalToolReceipts(taskId: string | null = null): InternalToolReceiptRow[] {
    return this.db.prepare(
      `SELECT s.execution_id, s.window_id, e.status AS execution_status,
              s.payload_json, s.created_at
         FROM execution_stream_events s JOIN executions e ON e.execution_id = s.execution_id
        WHERE s.role_id = ? AND e.role_id = ?
          AND s.event_type IN ('tool_started', 'tool_result_saved')
          AND json_extract(s.payload_json, '$.internalStepKey') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM execution_stream_events newer
             WHERE newer.role_id = s.role_id AND newer.execution_id = s.execution_id
               AND newer.event_type IN ('tool_started', 'tool_result_saved')
               AND newer.stream_event_id > s.stream_event_id
               AND json_extract(newer.payload_json, '$.internalStepKey') = json_extract(s.payload_json, '$.internalStepKey')
          )
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM execution_tasks et
             WHERE et.execution_id = s.execution_id AND et.task_id = ?
               AND et.relation IN ('initiates', 'continues')
          ))
        ORDER BY s.stream_event_id ASC`,
    ).all(this.roleId, this.roleId, taskId, taskId) as InternalToolReceiptRow[];
  }

  reconcileInterruptedInternalTools(now = new Date().toISOString()): number {
    // 启动协调不依赖再次进入原节点；终态任务也必须保存实际操作的未知事实。
    return this.db.transaction(() => {
      let reconciled = 0;
      for (const row of this.latestInternalToolReceipts()) {
        if (row.execution_status === "paused") continue;
        const payload = parseJsonObject(row.payload_json);
        const primary = this.tasks.getPrimaryExecutionTask(row.execution_id);
        const task = primary?.relation === "references" ? null : primary;
        const purpose = payload.purpose === "autonomous" ||
          (payload.purpose === undefined && (payload.counted === true || task?.origin === "autonomous"))
          ? "autonomous" : "user_chat";
        const stepKey = String(payload.internalStepKey);
        const dispatchedAt = typeof payload.dispatchedAt === "string" ? payload.dispatchedAt : row.created_at;
        if (payload.outcome === undefined || payload.outcome === null) {
          this.saveInternalToolReceipt({
            executionId: row.execution_id, windowId: row.window_id,
            taskId: task?.taskId ?? null, stepKey, toolName: String(payload.toolName),
            purpose, counted: payload.counted === true, now,
            outcome: this.scheduleReceipt(row.execution_id,stepKey) ?? {
              status: "unknown", diagnosticCode: "PROCESS_INTERRUPTED",
              adaptedResult: { error: { code: "PROCESS_INTERRUPTED", message: "内部操作已进入执行但结果未保存，请先核查实际记录。" } },
            },
          });
          reconciled++;
        } else if (purpose === "autonomous") {
          // 完成凭据已有时仍允许幂等补账，绝不再消耗点数。
          this.recordToolMetering({
            executionId: row.execution_id, taskId: task?.taskId ?? null,
            toolCallId: stepKey, purpose, counted: payload.counted === true, now: dispatchedAt,
          });
        }
      }
      return reconciled;
    })();
  }

  listTaskInternalToolFacts(taskId: string): Array<{
    stepKey: string; toolName: string; dispatchedAt: string;
    executionId: string; executionStatus: string; outcome: ConversationToolOutcome;
  }> {
    return this.latestInternalToolReceipts(taskId).flatMap((row) => {
      const payload = parseJsonObject(row.payload_json);
      if (payload.outcome === undefined || payload.outcome === null) return [];
      return [{
        stepKey: String(payload.internalStepKey), toolName: String(payload.toolName),
        dispatchedAt: typeof payload.dispatchedAt === "string" ? payload.dispatchedAt : row.created_at,
        executionId: row.execution_id, executionStatus: row.execution_status,
        outcome: payload.outcome as ConversationToolOutcome,
      }];
    });
  }

  recordToolMetering(input: RecordToolMeteringInput): void {
    if (this.db.prepare(
      "SELECT 1 FROM call_metering WHERE role_id = ? AND call_kind = 'tool' AND call_id = ?",
    ).get(this.roleId, input.toolCallId)) return;
    const reservation = this.db.prepare(
      `SELECT updated_at FROM autonomy_tool_reservations
        WHERE role_id = ? AND tool_call_id = ? AND status = 'committed'`,
    ).get(this.roleId, input.toolCallId) as { updated_at: string } | undefined;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO call_metering
           (metering_id, role_id, execution_id, task_id, batch_id, call_kind,
            call_id, purpose, counted, created_at)
         VALUES (?, ?, ?, ?, NULL, 'tool', ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        this.roleId,
        input.executionId,
        input.taskId,
        input.toolCallId,
        input.purpose ?? "user_chat",
        input.counted === true ? 1 : 0,
        reservation?.updated_at ?? input.now ?? new Date().toISOString(),
      );
  }
}
