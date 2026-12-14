import type Database from "better-sqlite3";
import { classifyModelCallCategory, parseStoredUsageJson, type TokenUsageCallEvent } from "../../domain/token-usage.js";

/** 与模型结算使用同一个角色库事务。导入只复制历史调用，不复制本机待办。 */
export function markLocalUsage(db: Database.Database, modelCallId: string): void {
  db.prepare("INSERT OR IGNORE INTO pending_model_usage(model_call_id) VALUES (?)").run(modelCallId);
}

export function acknowledgeUsage(db: Database.Database, modelCallId: string): void {
  db.prepare("DELETE FROM pending_model_usage WHERE model_call_id = ?").run(modelCallId);
}

export function pendingRoleUsage(db: Database.Database, roleId: string): TokenUsageCallEvent[] {
  const rows = db.prepare(`
    SELECT c.model_call_id, c.resource_id, c.protocol, c.model_name, c.purpose,
           c.call_kind, c.status, c.finished_at, c.usage_json, r.display_name
      FROM pending_model_usage p JOIN model_calls c USING(model_call_id)
      JOIN roles r ON r.role_id = c.role_id WHERE c.role_id = ?`).all(roleId) as Array<{
    model_call_id: string; resource_id: string | null; protocol: TokenUsageCallEvent["protocol"];
    model_name: string; purpose: string; call_kind: string; status: TokenUsageCallEvent["status"];
    finished_at: string; usage_json: string | null; display_name: string;
  }>;
  return rows.map(row => ({
    sourceCallId: `role:${roleId}:${row.model_call_id}`, roleId, roleName: row.display_name,
    resourceId: row.resource_id, modelName: row.model_name, protocol: row.protocol,
    category: classifyModelCallCategory(row.purpose, row.call_kind), status: row.status,
    occurredAt: row.finished_at, usage: parseStoredUsageJson(row.usage_json),
  }));
}

/** 角色终态与应用库无法原子提交。先移交，后确认，重放不得覆盖带诊断信息的完整回调。 */
export function queueUsage(db: Database.Database, event: TokenUsageCallEvent, replay = false): void {
  const conflict = replay
    ? "DO NOTHING"
    : "DO UPDATE SET event_json = excluded.event_json";
  db.prepare(`INSERT INTO pending_token_usage(source_call_id, event_json)
              SELECT ?, ? WHERE ? = 0 OR NOT EXISTS (
                SELECT 1 FROM token_usage_records WHERE source_call_id = ?
              ) ON CONFLICT(source_call_id) ${conflict}`)
    .run(event.sourceCallId, JSON.stringify(event), Number(replay), event.sourceCallId);
}

export function pendingUsage(db: Database.Database): TokenUsageCallEvent[] {
  const rows = db.prepare("SELECT source_call_id, event_json FROM pending_token_usage").all() as {source_call_id: string; event_json: string}[];
  return rows.flatMap(row => {
    try {
      const event = JSON.parse(row.event_json) as TokenUsageCallEvent;
      return event?.sourceCallId === row.source_call_id ? [event] : [];
    } catch { return []; }
  });
}

export function commitUsage(db: Database.Database, event: TokenUsageCallEvent, write: () => void): void {
  db.transaction(() => {
    write();
    db.prepare("DELETE FROM pending_token_usage WHERE source_call_id = ?").run(event.sourceCallId);
  })();
}
