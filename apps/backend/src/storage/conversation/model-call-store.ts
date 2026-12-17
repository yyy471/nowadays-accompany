import { markLocalUsage } from "../core/pending-usage.js";
import { randomUUID } from "node:crypto";
import type { ModelProtocol, ModelUsage } from "../../domain/model.js";
import type { ModelCallKind } from "../role/role-store.js";
import type Database from "better-sqlite3";
import { parseJsonObject } from "./conversation-json.js";

export interface StartModelCallInput {
  executionId: string | null;
  resourceId: string;
  modelName: string;
  protocol: ModelProtocol;
  taskId?: string | null;
  callKind?: ModelCallKind;
  purpose?: "user_chat" | "user_task" | "memory_maintenance" | "autonomous" | "connection_test";
  counted?: boolean;
  now?: string;
}

export interface FinishModelCallInput {
  modelCallId: string;
  status: "succeeded" | "failed";
  errorCode: string | null;
  usage?: ModelUsage | null;
  rawResponse?: unknown;
  continuation?: unknown;
  wireCallIds?: Record<string, string>;
  now?: string;
}

/** 调用登记与计量复用同一角色连接。原始回包、续接内容和厂商调用号保存在一起。 */
export class ModelCallStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  hasSucceeded(executionId: string, modelCallId: string): boolean {
    return this.db.prepare("SELECT 1 FROM model_calls WHERE role_id=? AND execution_id=? AND model_call_id=? AND status='succeeded'")
      .get(this.roleId, executionId, modelCallId) !== undefined;
  }

  matchesResource(modelCallId: string, resourceId: string): boolean {
    return this.db.prepare("SELECT 1 FROM model_calls WHERE role_id = ? AND model_call_id = ? AND resource_id = ?")
      .get(this.roleId, modelCallId, resourceId) !== undefined;
  }

  startModelCall(input: StartModelCallInput): string {
    const now = input.now ?? new Date().toISOString();
    const purpose = input.purpose ?? "user_chat";
    const callKind: ModelCallKind = input.callKind ?? "other";
    return this.db.transaction(() => {
      const modelCallId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO model_calls
             (model_call_id, role_id, execution_id, batch_id, task_id, call_kind,
              purpose, resource_id, model_name, protocol, status, error_code,
              started_at, finished_at, usage_json, raw_response_json)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, NULL, NULL, NULL)`,
        )
        .run(
          modelCallId,
          this.roleId,
          input.executionId,
          input.taskId ?? null,
          callKind,
          purpose,
          input.resourceId,
          input.modelName,
          input.protocol,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO call_metering
             (metering_id, role_id, execution_id, task_id, batch_id, call_kind,
              call_id, purpose, counted, created_at)
           VALUES (?, ?, ?, NULL, NULL, 'model', ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          this.roleId,
          input.executionId,
          modelCallId,
          purpose,
          input.counted === true ? 1 : 0,
          now,
        );
      return modelCallId;
    })();
  }

  finishModelCall(input: FinishModelCallInput): void {
    const now = input.now ?? new Date().toISOString();
    const raw =
      input.rawResponse === undefined &&
      input.continuation === undefined &&
      input.wireCallIds === undefined
        ? null
        : JSON.stringify({
            ...(input.rawResponse === undefined
              ? {}
              : { rawResponse: input.rawResponse }),
            ...(input.continuation === undefined
              ? {}
              : { continuation: input.continuation }),
            ...(input.wireCallIds === undefined
              ? {}
              : { wireCallIds: input.wireCallIds }),
          });
    this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE model_calls
              SET status = ?, error_code = ?, finished_at = ?, usage_json = ?,
                  raw_response_json = ?
            WHERE model_call_id = ? AND role_id = ?`,
        )
        .run(
          input.status,
          input.errorCode,
          now,
          input.usage === undefined || input.usage === null
            ? null
            : JSON.stringify(input.usage),
          raw,
          input.modelCallId,
          this.roleId,
        );
      if (result.changes) markLocalUsage(this.db, input.modelCallId);
    })();
  }

  attachWireCallIds(
    modelCallId: string,
    wireCallIds: Record<string, string>,
  ): void {
    const row = this.db
      .prepare(
        "SELECT raw_response_json FROM model_calls WHERE model_call_id = ? AND role_id = ?",
      )
      .get(modelCallId, this.roleId) as
      | { raw_response_json: string | null }
      | undefined;
    if (!row) {
      return;
    }
    const payload =
      row.raw_response_json === null
        ? {}
        : parseJsonObject(row.raw_response_json);
    this.db
      .prepare(
        "UPDATE model_calls SET raw_response_json = ? WHERE model_call_id = ?",
      )
      .run(
        JSON.stringify({
          ...payload,
          wireCallIds: {
            ...(payload.wireCallIds !== null &&
            typeof payload.wireCallIds === "object" &&
            !Array.isArray(payload.wireCallIds)
              ? (payload.wireCallIds as Record<string, string>)
              : {}),
            ...wireCallIds,
          },
        }),
        modelCallId,
      );
  }

  /** 附加模型调用按任务来源计量：自主任务扣点，其余走用户对话。 */
  getExecutionPurpose(executionId: string): "user_chat" | "autonomous" {
    const row = this.db
      .prepare(
        `SELECT e.trigger_type, t.origin
           FROM executions e
           LEFT JOIN execution_tasks et ON et.execution_id = e.execution_id
             AND et.relation IN ('initiates', 'continues')
           LEFT JOIN tasks t ON t.task_id = et.task_id AND t.role_id = e.role_id
          WHERE e.execution_id = ? AND e.role_id = ?
          ORDER BY CASE et.relation
                     WHEN 'initiates' THEN 0
                     WHEN 'continues' THEN 1
                     ELSE 2
                   END ASC,
                   et.created_at ASC
          LIMIT 1`,
      )
      .get(executionId, this.roleId) as
      | { trigger_type: string; origin: string | null }
      | undefined;
    if (row === undefined) {
      return "user_chat";
    }
    return row.origin === "autonomous" ||
      (row.origin === null && row.trigger_type === "autonomous")
      ? "autonomous"
      : "user_chat";
  }

  /** 启动收尾：已完成或已中断执行遗留的在途调用归为进程中断。 */
  failOrphanedModelCalls(now = new Date().toISOString()): number {
    return this.db
      .prepare(
        `UPDATE model_calls
            SET status = 'failed', error_code = 'PROCESS_INTERRUPTED',
                finished_at = ?
          WHERE role_id = ? AND status = 'running'
            AND (execution_id IS NOT NULL OR (batch_id IS NULL AND purpose IN ('autonomous', 'user_chat') AND call_kind = 'other'))`,
      )
      .run(now, this.roleId).changes;
  }

  /** 只结算仍在运行的调用，部分回复及分段由调用方在同一事务中保存。 */
  markRunningFailed(executionId: string, now: string, errorCode: string): number {
    return this.db.prepare(
      `UPDATE model_calls
          SET status = 'failed', error_code = ?, finished_at = ?
        WHERE execution_id = ? AND role_id = ? AND status = 'running'`,
    ).run(errorCode, now, executionId, this.roleId).changes;
  }
}
