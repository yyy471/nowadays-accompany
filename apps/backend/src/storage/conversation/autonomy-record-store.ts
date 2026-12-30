import type Database from "better-sqlite3";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { AUTONOMY_POLICY_VERSION, classifyAutonomyOutcome, type AutonomyFinish, type EvidenceDisposition } from "../../domain/autonomy-record.js";
import { AppError } from "../../domain/errors.js";
import { sha256 } from "../memory/evidence.js";

const protectedWake = /^(first-activation:|role-exchange:|coplay\/|dialogue-)/u;
const noteHash = (role: string, wake: string, execution: string, original: string) =>
  sha256(JSON.stringify([role, wake, execution, original]));

// 保存计划也会沿用旧单元。只有实际新增或改变的单元才算本次留下了稿件。
const draftWrite = `SELECT 1 FROM material_revisions r
  JOIN json_each(CASE WHEN json_valid(r.files_json) THEN r.files_json END) f
  WHERE r.execution_id=? AND f.type='text' AND f.value<>'' AND NOT EXISTS (
    SELECT 1 FROM material_revisions p
    JOIN json_each(CASE WHEN json_valid(p.files_json) THEN p.files_json END) old
    WHERE p.project_id=r.project_id AND p.revision=r.revision-1 AND old.key=f.key AND old.value=f.value)`;

export class AutonomyRecordStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }

  assertFinish(executionId: string, outcome: AutonomyFinish, digest?: unknown) {
    const row = this.db.prepare(`SELECT w.wake_id,w.kind,w.task_id,a.shared_message_id,a.task_id task FROM autonomy_activities a
      JOIN autonomy_wakes w USING(wake_id,activity_id,role_id) JOIN executions x USING(execution_id,role_id,window_id)
      WHERE a.role_id=? AND a.execution_id=? AND x.status='running' AND w.status='claimed' AND a.status='running'
      AND NOT EXISTS(SELECT 1 FROM reminder_deliveries d WHERE d.schedule_id=w.schedule_id AND d.schedule_revision=w.schedule_revision
        AND d.status<>'delivered') AND NOT EXISTS(SELECT 1 FROM task_reply_requests r WHERE r.task_id=a.task_id AND r.status='pending')`)
      .get(this.roleId, executionId) as { wake_id: string; kind: string; task_id: string | null; shared_message_id: string | null } | undefined;
    const produced = outcome === "quiet" && this.db.prepare(`SELECT 1 FROM web_reading_deliveries WHERE execution_id=? AND accepted_at IS NOT NULL
      UNION ALL ${draftWrite}
      UNION ALL SELECT 1 FROM tool_calls c JOIN tool_results t USING(tool_call_id) WHERE c.execution_id=? AND t.status='success'
        AND (c.tool_name LIKE '%workspace_write' OR c.tool_name LIKE '%workspace_edit') LIMIT 1`).get(executionId, executionId, executionId);
    if (!row || produced || row.kind !== "scheduled" || row.task_id || protectedWake.test(row.wake_id)
      || outcome === "quiet" && (row.shared_message_id || this.db.prepare("SELECT 1 FROM proactive_share_candidates WHERE role_id=? AND execution_id=?")
        .get(this.roleId, executionId))) throw new AppError(409, "AUTONOMY_FINISH_PROTECTED", "当前唤醒仍有交付或确认责任");
    // 先对工具收到的全文取摘要。活动展示即使截去了后文，也不能把半句当作本人的决定。
    if (outcome === "noted" && typeof digest === "string" && digest.trim())
      return noteHash(this.roleId, row.wake_id, executionId, digest);
  }

  /** 同一步须有派发、成功终止和计量。恢复时不得借用别次唤醒的回执，也不挑选有利的一条。 */
  private notedReceipt(executionId: string, original: string) {
    if (!original.trim() || original.length > 360) return false;
    const receipt = this.db.prepare(`WITH steps AS (
        SELECT stream_event_id seq,role_id,window_id,event_type,CASE WHEN json_valid(payload_json) THEN payload_json END body
        FROM execution_stream_events WHERE execution_id=? AND event_type IN ('tool_started','tool_result_saved')
      ), finishes AS (
        SELECT * FROM steps WHERE json_extract(body,'$.toolName')='autonomy_finish'
      )
      SELECT a.wake_id wake, json_extract(s.body,'$.outcome.feedMeta.noteHash') hash
      FROM autonomy_activities a JOIN call_metering m USING(role_id,task_id,execution_id)
      JOIN finishes s USING(role_id,window_id) JOIN finishes b USING(role_id,window_id)
      WHERE a.role_id=? AND a.execution_id=? AND m.call_kind='tool' AND m.purpose='autonomous'
        AND b.event_type='tool_started' AND b.seq<s.seq AND s.event_type='tool_result_saved'
        AND s.seq=(SELECT max(seq) FROM steps WHERE body IS NULL OR json_extract(body,'$.internalStepKey') IS NOT NULL)
        AND (SELECT count(*) FROM finishes WHERE event_type='tool_result_saved' AND json_extract(body,'$.status')='success')=1
        AND json_extract(s.body,'$.status')='success' AND json_extract(s.body,'$.outcome.status')='success'
        AND json_extract(s.body,'$.outcome.adaptedResult.outcome')='noted'
        AND json_extract(s.body,'$.dispatchedAt')=json_extract(b.body,'$.dispatchedAt')
        AND json_extract(b.body,'$.internalStepKey')=m.call_id AND json_extract(s.body,'$.internalStepKey')=m.call_id
        AND NOT EXISTS (SELECT 1 FROM finishes f WHERE json_extract(f.body,'$.internalStepKey')=m.call_id AND (
          json_extract(f.body,'$.toolCallId') IS NOT m.call_id OR json_extract(f.body,'$.purpose') IS NOT 'autonomous'
          OR json_extract(f.body,'$.taskId') IS NOT a.task_id OR json_extract(f.body,'$.windowId') IS NOT a.window_id
          OR json_extract(f.body,'$.executionId') IS NOT a.execution_id OR f.seq NOT IN (b.seq,s.seq)))`)
      .get(executionId, this.roleId, executionId) as { wake: string; hash: string } | undefined;
    return !!receipt && !protectedWake.test(receipt.wake) &&
      receipt.hash === noteHash(this.roleId, receipt.wake, executionId, original);
  }

  /** 私记只证明本人曾这样打算。转移重建的记录也必须有相同的原文、终态和工具回执。 */
  verifiedNote(executionId: string, digest: string): boolean {
    const row = this.db.prepare(`SELECT a.summary,r.digest,r.reason_code reason
      FROM autonomy_records r JOIN executions x USING(execution_id,role_id)
      JOIN autonomy_activities a USING(activity_id,execution_id,role_id,window_id)
      JOIN windows w USING(window_id,role_id) JOIN autonomy_wakes wake USING(wake_id,activity_id,role_id)
      JOIN execution_tasks et ON et.task_id=a.task_id AND et.execution_id=x.execution_id
      JOIN tasks t ON t.task_id=a.task_id AND t.role_id=x.role_id
      WHERE r.role_id=? AND r.execution_id=? AND w.source='nowadays-autonomy'
        AND (r.record_kind='working_note' AND r.reason_code='PRIVATE_NOTE'
          OR r.record_kind='grounded_experience' AND r.reason_code IN ('ATTEMPT_VERIFIED','READING_ACCEPTED','LEGACY_ACTIVITY')
          OR r.record_kind='authored_artifact' AND r.reason_code='DRAFT_COMMITTED'
          OR r.record_kind='meaningful_change' AND r.reason_code='PLAN_CHANGED'
          OR r.record_kind='legacy_unclassified' AND r.reason_code='LEGACY_ACTIVITY')
        AND x.status='completed' AND x.state_version_committed IS NOT NULL AND a.status='completed'
        AND wake.status='completed' AND wake.kind='scheduled' AND wake.task_id IS NULL
        AND t.origin='autonomous' AND t.status='completed' AND t.end_reason='AUTONOMY_FINISHED'
        AND (x.trigger_type='autonomous' AND et.relation='initiates' OR x.trigger_type='tool_result' AND et.relation='continues')
        AND CASE WHEN json_valid(x.task_decision_json) THEN
          json_extract(x.task_decision_json,'$.taskId')=a.task_id AND json_extract(x.task_decision_json,'$.action.kind')='finish'
          AND json_extract(x.task_decision_json,'$.action.status')='completed'
          AND json_extract(x.task_decision_json,'$.action.endReason')='AUTONOMY_FINISHED' END
        AND NOT EXISTS (SELECT 1 FROM autonomy_activities other WHERE other.execution_id=x.execution_id AND other.activity_id<>a.activity_id)
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.execution_id=x.execution_id AND m.sender='assistant')
        AND NOT EXISTS (SELECT 1 FROM evidence_records e JOIN experience_references ref USING(evidence_id)
          WHERE e.execution_id=x.execution_id AND ref.status='revoked')`)
      .get(this.roleId, executionId) as { summary: string | null; digest: string; reason: string } | undefined;
    if (!row || typeof row.summary !== "string" || typeof row.digest !== "string") return false;
    const normalized = (text: string) => row.reason === "LEGACY_ACTIVITY" ? text.trim() : text;
    return normalized(row.digest) === normalized(digest) && row.summary.trim() === normalized(digest) &&
      this.notedReceipt(executionId, row.summary);
  }

  record(executionId: string, text: string, now: string, finish?: AutonomyFinish | "peer" | "failed") {
    const a = this.db.prepare("SELECT activity_id id,shared_message_id share FROM autonomy_activities WHERE role_id=? AND execution_id=?")
      .get(this.roleId, executionId) as { id: string; share: string | null } | undefined;
    if (!a) return;
    const has = (sql: string) => !!this.db.prepare(sql).get(executionId);
    const proof = {
      reading: has("SELECT 1 FROM web_reading_deliveries WHERE execution_id=? AND accepted_at IS NOT NULL"),
      artifact: has(draftWrite),
      attempt: has(`SELECT 1 FROM tool_calls c JOIN tool_results t USING(tool_call_id) WHERE c.execution_id=?
        AND t.status='success' AND (c.tool_name LIKE '%workspace_write' OR c.tool_name LIKE '%workspace_edit')`),
      changed: has(`SELECT 1 FROM autonomy_schedule_commands WHERE execution_id=? AND operation IN ('update','cancel') AND status='applied'`),
      shared: !!a.share,
    };
    const r = classifyAutonomyOutcome(text, proof, finish);
    if (finish === "noted" && r.kind === "working_note" && this.notedReceipt(executionId, text)) r.reason = "PRIVATE_NOTE";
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
  // 摘记尾部可能是失败、改口或保留条件。省略中段时保留缺口，不把半句话显示成定论。
  const excerpt = (digest: string, limit: number) => boundedDialogueExcerpt(digest.replace(/[\r\n]+/gu, " "), limit);
  const read = (filter: string, limit: number, ...values: string[]) => db.prepare(`SELECT r.execution_id id,r.digest,r.reason_code reason FROM autonomy_records r
    JOIN autonomy_activities a USING(activity_id,role_id) WHERE r.role_id=? AND r.digest<>'' AND ${filter}
    AND NOT EXISTS(SELECT 1 FROM evidence_records e JOIN experience_references x USING(evidence_id)
      WHERE e.execution_id=r.execution_id AND x.status='revoked')
    ORDER BY r.occurred_at DESC,r.rowid DESC LIMIT ?`).all(roleId, ...values, limit) as { id: string; digest: string; reason: string }[];
  const summary = [
    ...read("a.status='completed' AND r.record_kind IN ('grounded_experience','authored_artifact','meaningful_change')", 7)
      .map(({ reason, digest }) => {
        const action = receiptActions.get(reason);
        const prefix = (action ? "活动回执（" + action + "）" : "") + "当时自述（未经核实） ";
        return prefix + excerpt(digest, 198 - prefix.length);
      }),
    ...read("a.status IN ('running','paused') AND r.record_kind NOT IN ('blank','peer_receipt')", 2)
      .map(({ digest }) => "未完活动自述（未经核实） " + excerpt(digest, 170)),
    ...read("r.record_kind='working_note' AND r.occurred_at>=? AND a.status='completed'", 2, new Date(Date.parse(now) - 86_400_000).toISOString())
      .filter(({ id, reason, digest }) => reason !== "PRIVATE_NOTE" || new AutonomyRecordStore(db, roleId).verifiedNote(id, digest))
      .map(({ digest }) => "过程笔记（未经证实，不能当作经历） " + excerpt(digest, 140)),
  ];
  return summary.join("\n").slice(0, 2100);
}
