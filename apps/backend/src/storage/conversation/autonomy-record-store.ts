import type Database from "better-sqlite3";
import { AUTONOMY_POLICY_VERSION, classifyAutonomyOutcome, type AutonomyFinish, type EvidenceDisposition } from "../../domain/autonomy-record.js";
import { AppError } from "../../domain/errors.js";

export class AutonomyRecordStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }

  assertFinish(executionId: string, outcome: AutonomyFinish) {
    const row = this.db.prepare(`SELECT w.wake_id,w.kind,w.task_id,a.shared_message_id,a.task_id task FROM autonomy_activities a
      JOIN autonomy_wakes w USING(wake_id) JOIN executions x ON a.execution_id=x.execution_id
      WHERE a.role_id=? AND a.execution_id=? AND x.status='running' AND w.status='claimed' AND a.status='running'
      AND NOT EXISTS(SELECT 1 FROM reminder_deliveries d WHERE d.schedule_id=w.schedule_id AND d.schedule_revision=w.schedule_revision
        AND d.status<>'delivered') AND NOT EXISTS(SELECT 1 FROM task_reply_requests r WHERE r.task_id=a.task_id AND r.status='pending')`)
      .get(this.roleId, executionId) as { wake_id: string; kind: string; task_id: string | null; shared_message_id: string | null } | undefined;
    const produced = outcome === "quiet" && this.db.prepare(`SELECT 1 FROM web_reading_deliveries WHERE execution_id=? AND accepted_at IS NOT NULL
      UNION ALL SELECT 1 FROM material_revisions WHERE execution_id=? AND files_json NOT IN ('[]','{}')
      UNION ALL SELECT 1 FROM tool_calls c JOIN tool_results t USING(tool_call_id) WHERE c.execution_id=? AND t.status='success'
        AND (c.tool_name LIKE '%workspace_write' OR c.tool_name LIKE '%workspace_edit') LIMIT 1`).get(executionId, executionId, executionId);
    if (!row || produced || row.kind !== "scheduled" || row.task_id || /^(first-activation:|role-exchange:|coplay\/|dialogue-)/u.test(row.wake_id)
      || outcome === "quiet" && (row.shared_message_id || this.db.prepare("SELECT 1 FROM proactive_share_candidates WHERE role_id=? AND execution_id=?")
        .get(this.roleId, executionId))) throw new AppError(409, "AUTONOMY_FINISH_PROTECTED", "当前唤醒仍有交付或确认责任");
  }

  record(executionId: string, text: string, now: string, finish?: AutonomyFinish | "peer" | "failed") {
    const a = this.db.prepare("SELECT activity_id id,shared_message_id share FROM autonomy_activities WHERE role_id=? AND execution_id=?")
      .get(this.roleId, executionId) as { id: string; share: string | null } | undefined;
    if (!a) return;
    const has = (sql: string) => !!this.db.prepare(sql).get(executionId);
    const proof = {
      reading: has("SELECT 1 FROM web_reading_deliveries WHERE execution_id=? AND accepted_at IS NOT NULL"),
      artifact: has("SELECT 1 FROM material_revisions WHERE execution_id=? AND files_json NOT IN ('[]','{}')"),
      attempt: has(`SELECT 1 FROM tool_calls c JOIN tool_results t USING(tool_call_id) WHERE c.execution_id=?
        AND t.status='success' AND (c.tool_name LIKE '%workspace_write' OR c.tool_name LIKE '%workspace_edit')`),
      changed: has(`SELECT 1 FROM autonomy_schedule_commands WHERE execution_id=? AND operation IN ('update','cancel') AND status='applied'`),
      shared: !!a.share,
    };
    const r = classifyAutonomyOutcome(text, proof, finish);
    this.db.prepare(`INSERT OR IGNORE INTO autonomy_records VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(executionId, this.roleId, a.id, r.kind, r.digest, r.reason, AUTONOMY_POLICY_VERSION, now, now);
    if (r.meaningful) this.db.prepare("UPDATE roles SET last_meaningful_at=? WHERE role_id=?").run(now, this.roleId);
    const sources = this.db.prepare(`SELECT e.evidence_id id,e.source_kind kind,e.source_id source,w.source window,
        c.tool_name tool,t.status result FROM evidence_records e LEFT JOIN windows w USING(window_id)
        LEFT JOIN tool_calls c ON c.tool_call_id=e.source_id LEFT JOIN tool_results t ON t.tool_call_id=c.tool_call_id
        WHERE e.role_id=? AND e.execution_id=? AND e.source_kind IN ('message','tool_result') ORDER BY e.role_sequence`)
      .all(this.roleId, executionId) as { id: string; kind: string; source: string; window: string; tool: string | null; result: string | null }[];
    const artifact = proof.artifact && [...sources].reverse().find(e => e.result === "success" && (e.tool === "material" || e.tool === "app_material"));
    const insert = this.db.prepare("INSERT OR IGNORE INTO autonomy_evidence_policy VALUES (?,?,?,?,?,?,?,?,?)");
    for (const e of sources) {
      let disposition: EvidenceDisposition = "excluded";
      let proofKind = "receipt";
      if (e.tool === "app_role_records_query" && e.result === "success" && !finish) {
        // 管理员查阅的是带来源的引述原件，沿用原有权限和普通整理通道。
        disposition = "normal"; proofKind = "consultation";
      } else if (r.meaningful && e === artifact) {
        disposition = "priority"; proofKind = "material_revision";
      } else if (r.meaningful && e.source.startsWith("web-reading:") && proof.reading) {
        disposition = "priority"; proofKind = "accepted_reading";
      } else if (r.meaningful && proof.attempt && e.result === "success" && /workspace_(?:write|edit)$/u.test(e.tool ?? "")) {
        disposition = "priority"; proofKind = "workspace_result";
      } else if (e.kind === "message" && e.window === "nowadays-autonomy") {
        if (r.meaningful && !proof.reading && !proof.attempt && !artifact) { disposition = "priority"; proofKind = r.kind; }
        else if (r.kind === "working_note" || r.meaningful) { disposition = "context_only"; proofKind = "note"; }
      } else if (e.kind === "message" && !r.meaningful && !finish) {
        disposition = "normal"; proofKind = "published";
      }
      insert.run(e.id, this.roleId, executionId, disposition, proofKind, Number(disposition === "priority"), now, r.reason, AUTONOMY_POLICY_VERSION);
    }
    return r;
  }
}

const receiptActions = new Map([
  ["ATTEMPT_VERIFIED", "工作区写入或编辑成功"],
  ["READING_ACCEPTED", "读到网页片段"],
  ["DRAFT_COMMITTED", "保存过材料版本"],
  ["PLAN_CHANGED", "调整过日程"]
]);

/** 独处只有内部摘记。未完成事项与短期笔记各自限量，不把旧独白长期当作事实。 */
export function selectAutonomyContext(db: Database.Database, roleId: string, now: string) {
  const read = (filter: string, limit: number, ...values: string[]) => db.prepare(`SELECT r.digest,r.reason_code reason FROM autonomy_records r
    JOIN autonomy_activities a ON a.activity_id=r.activity_id WHERE r.role_id=? AND r.digest<>'' AND ${filter}
    AND NOT EXISTS(SELECT 1 FROM evidence_records e JOIN experience_references x USING(evidence_id)
      WHERE e.execution_id=r.execution_id AND x.status='revoked')
    ORDER BY r.occurred_at DESC,r.rowid DESC LIMIT ?`).all(roleId, ...values, limit) as { digest: string; reason: string }[];
  const summary = [
    ...read("a.status='completed' AND r.record_kind IN ('grounded_experience','authored_artifact','meaningful_change')", 7)
      .map(({ reason, digest }) => {
        const action = receiptActions.get(reason);
        const receipt = action ? "活动回执（" + action + "）" : "";
        return (receipt + "当时自述（未经核实） " + digest.replace(/[\r\n]+/gu, " ")).slice(0, 198);
      }),
    ...read("a.status IN ('running','paused') AND r.record_kind NOT IN ('blank','peer_receipt')", 2)
      .map(({ digest }) => ("未完活动自述（未经核实） " + digest.replace(/[\r\n]+/gu, " ")).slice(0, 185)),
    ...read("r.record_kind='working_note' AND r.occurred_at>=? AND a.status='completed'", 2, new Date(Date.parse(now) - 86_400_000).toISOString())
      .map(({ digest }) => "过程笔记（未经证实，不能当作经历） " + digest.slice(0, 140)),
  ];
  return summary.join("\n").slice(0, 2100);
}
