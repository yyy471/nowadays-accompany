import type Database from "better-sqlite3";
import { isAdminSeat } from "../../domain/admin-seat.js";
import type { AgentExecutionState } from "../../domain/conversation.js";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { AUTONOMY_POLICY_VERSION, classifyAutonomyOutcome, type AutonomyFinish, type EvidenceDisposition } from "../../domain/autonomy-record.js";
import { AppError } from "../../domain/errors.js";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { sha256 } from "../memory/evidence.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import { verifiedAutonomyShares } from "./autonomy-store.js";

const protectedWake = /^(first-activation:|role-exchange:|coplay\/|dialogue-)/u;
type PrivateOutcome = "noted" | "lived";
// 移机重建时旧表不带分类。先按原动作缩小候选，再验计量和整段原文，空白活动不占回看名额。
const legacyCandidate = (kind: PrivateOutcome) => `(r.record_kind='legacy_unclassified' AND r.reason_code='LEGACY_ACTIVITY'
  AND EXISTS (SELECT 1 FROM execution_stream_events e WHERE e.execution_id=r.execution_id AND e.role_id=r.role_id
    AND e.event_type='tool_result_saved' AND CASE WHEN json_valid(e.payload_json)
      THEN json_extract(e.payload_json,'$.toolName')='autonomy_finish'
        AND json_extract(e.payload_json,'$.outcome.adaptedResult.outcome')='${kind}' END))`;
// 旧笔记继续使用原摘要，演绎另绑定类型，不能通过改写分类将笔记提升为经历。
const noteHash = (role: string, wake: string, execution: string, original: string, kind: PrivateOutcome) =>
  sha256(JSON.stringify(kind === "noted" ? [role, wake, execution, original] : [role, wake, execution, kind, original]));

// 移机保留正式消息及发布事件，不带本机候选队列。只认同次执行实际发往主窗的分享。
const postedShares = `${verifiedAutonomyShares}
  AND s.role_id=@roleId AND s.execution_id IN (SELECT value FROM json_each(@executions))
  AND x.room_id IS NULL AND x.trigger_type IN ('autonomous','tool_result')
  AND m.status='completed' AND m.source_platform='nowadays' AND m.is_opening=0
  AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}`;

// 保存计划也会沿用旧单元。只有实际新增或改变的单元才算本次留下了稿件。
const draftWrite = `SELECT 1 FROM material_revisions r
  JOIN json_each(CASE WHEN json_valid(r.files_json) THEN r.files_json END) f
  WHERE r.execution_id=? AND f.type='text' AND f.value<>'' AND NOT EXISTS (
    SELECT 1 FROM material_revisions p
    JOIN json_each(CASE WHEN json_valid(p.files_json) THEN p.files_json END) old
    WHERE p.project_id=r.project_id AND p.revision=r.revision-1 AND old.key=f.key AND old.value=f.value)`;

export class AutonomyRecordStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }

  private outcomeProof(executionId: string) {
    const has = (sql: string) => !!this.db.prepare(sql).get(executionId);
    return {
      reading: has("SELECT 1 FROM web_reading_deliveries WHERE execution_id=? AND accepted_at IS NOT NULL"),
      artifact: has(draftWrite),
      attempt: has(`SELECT 1 FROM tool_calls c JOIN tool_results t USING(tool_call_id) WHERE c.execution_id=?
        AND t.status='success' AND (c.tool_name LIKE '%workspace_write' OR c.tool_name LIKE '%workspace_edit')`),
      changed: has(`SELECT 1 FROM autonomy_schedule_commands WHERE execution_id=? AND operation IN ('update','cancel') AND status='applied'`),
    };
  }

  /** 每次出示目录、实际派发和最终提交都按当前执行核对，不能沿用上轮的交付状态。 */
  finishAccess(executionId: string) {
    const row = this.db.prepare(`SELECT w.wake_id,w.kind,w.task_id,a.shared_message_id,r.builtin_key FROM autonomy_activities a
      JOIN autonomy_wakes w USING(wake_id,activity_id,role_id) JOIN executions x USING(execution_id,role_id,window_id)
      JOIN roles r USING(role_id)
      WHERE a.role_id=? AND a.execution_id=? AND x.status='running' AND w.status='claimed' AND a.status='running'
      AND NOT EXISTS(SELECT 1 FROM reminder_deliveries d WHERE d.schedule_id=w.schedule_id AND d.schedule_revision=w.schedule_revision
        AND d.status<>'delivered') AND NOT EXISTS(SELECT 1 FROM task_reply_requests r WHERE r.task_id=a.task_id AND r.status='pending')`)
      .get(this.roleId, executionId) as { wake_id: string; kind: string; task_id: string | null; shared_message_id: string | null; builtin_key: string | null } | undefined;
    if (!row || row.kind !== "scheduled" || row.task_id || protectedWake.test(row.wake_id)) return;
    const proof = this.outcomeProof(executionId);
    const produced = proof.reading || proof.artifact || proof.attempt || proof.changed;
    return {
      wake_id: row.wake_id,
      quiet: !produced && !row.shared_message_id && !this.db.prepare("SELECT 1 FROM proactive_share_candidates WHERE role_id=? AND execution_id=?")
        .get(this.roleId, executionId),
      lived: !produced && !isAdminSeat(row.builtin_key),
    };
  }

  assertFinish(executionId: string, outcome: AutonomyFinish, digest?: unknown) {
    const row = this.finishAccess(executionId);
    if (!row || outcome === "quiet" && !row.quiet || outcome === "lived" && !row.lived)
      throw new AppError(409, "AUTONOMY_FINISH_PROTECTED", "当前活动不能按此方式结束");
    // 先对工具收到的全文取摘要。活动展示即使截去了后文，也不能把半句当作本人的决定。
    if (outcome === "lived" && (typeof digest !== "string" || !digest.trim() || digest.length > 360))
      throw new AppError(400, "PERSONAL_SCENE_INVALID", "请在 digest 中写下本次独处演绎，限 360 字");
    if ((outcome === "noted" || outcome === "lived") && typeof digest === "string" && digest.trim())
      return noteHash(this.roleId, row.wake_id, executionId, digest, outcome);
  }

  /** 私人收尾没有对外正文。重启只能沿用原决定和已经记账的回执，不能只凭图中的文字补写。 */
  canSettlePrivate(state: AgentExecutionState) {
    const terminal = state.rounds.at(-1)?.toolCalls.at(-1);
    const action = state.taskAction;
    if (state.roleId !== this.roleId || state.text || state.pendingCalls.length ||
        action?.kind !== "finish" || action.status !== "completed" || action.endReason !== "AUTONOMY_FINISHED" ||
        terminal?.name !== "autonomy_finish" || terminal.result.status !== "success") return false;
    const args = terminal.arguments as { outcome?: unknown; digest?: unknown } | null;
    return (args?.outcome === "lived" || args?.outcome === "noted") && typeof args.digest === "string" &&
      this.privateReceipt(state.executionId, args.digest, args.outcome);
  }

  /** 同一步须有派发、成功终止和计量。恢复时不得借用别次唤醒的回执，也不挑选有利的一条。 */
  private privateReceipt(executionId: string, original: string, kind: PrivateOutcome) {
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
        AND json_extract(s.body,'$.outcome.adaptedResult.outcome')=?
        AND json_extract(s.body,'$.dispatchedAt')=json_extract(b.body,'$.dispatchedAt')
        AND json_extract(b.body,'$.internalStepKey')=m.call_id AND json_extract(s.body,'$.internalStepKey')=m.call_id
        AND NOT EXISTS (SELECT 1 FROM finishes f WHERE json_extract(f.body,'$.internalStepKey')=m.call_id AND (
          json_extract(f.body,'$.toolCallId') IS NOT m.call_id OR json_extract(f.body,'$.purpose') IS NOT 'autonomous'
          OR json_extract(f.body,'$.taskId') IS NOT a.task_id OR json_extract(f.body,'$.windowId') IS NOT a.window_id
          OR json_extract(f.body,'$.executionId') IS NOT a.execution_id OR f.seq NOT IN (b.seq,s.seq)))`)
      .get(executionId, this.roleId, executionId, kind) as { wake: string; hash: string } | undefined;
    return !!receipt && !protectedWake.test(receipt.wake) &&
      receipt.hash === noteHash(this.roleId, receipt.wake, executionId, original, kind);
  }

  /** 私记只能作为意向依据。 */
  verifiedNote(executionId: string, digest: string): boolean {
    return this.verifiedEntry(executionId, digest, "noted");
  }

  /** 包含移机重建的记录。两条路径核对同一执行的原文、终态及各自的工具回执。 */
  private verifiedEntry(executionId: string, digest: string, kind: PrivateOutcome): boolean {
    const row = this.db.prepare(`SELECT a.summary,r.digest,r.reason_code reason
      FROM autonomy_records r JOIN executions x USING(execution_id,role_id)
      JOIN autonomy_activities a USING(activity_id,execution_id,role_id,window_id)
      JOIN windows w USING(window_id,role_id) JOIN autonomy_wakes wake USING(wake_id,activity_id,role_id)
      JOIN execution_tasks et ON et.task_id=a.task_id AND et.execution_id=x.execution_id
      JOIN tasks t ON t.task_id=a.task_id AND t.role_id=x.role_id
      WHERE r.role_id=@roleId AND r.execution_id=@executionId AND w.source='nowadays-autonomy'
        AND (r.record_kind='personal_scene' AND r.reason_code='PERSONAL_SCENE'
          OR r.record_kind='working_note' AND r.reason_code='PRIVATE_NOTE'
          OR r.record_kind='operational' AND r.reason_code='OPERATION_RECEIPT' AND a.shared_message_id IS NOT NULL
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
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.execution_id=x.execution_id AND m.sender='assistant'
          AND m.message_id NOT IN (SELECT message_id FROM (${postedShares}) WHERE activity_id=a.activity_id))
        AND NOT EXISTS (SELECT 1 FROM evidence_records e JOIN experience_references ref USING(evidence_id)
          WHERE e.execution_id=x.execution_id AND ref.status='revoked')`)
      .get({ roleId: this.roleId, executionId, executions: JSON.stringify([executionId]) }) as
      { summary: string | null; digest: string; reason: string } | undefined;
    if (!row || typeof row.summary !== "string" || typeof row.digest !== "string") return false;
    const normalized = (text: string) => row.reason === "LEGACY_ACTIVITY" ? text.trim() : text;
    return normalized(row.digest) === normalized(digest) && row.summary.trim() === normalized(digest) &&
      this.privateReceipt(executionId, row.summary, kind);
  }

  /** 最多读取近期原件，用户来信或本次唤醒后发生的事不能倒流进来。 */
  recentScenes(until: string) {
    const rows = this.db.prepare(`SELECT r.execution_id id,r.digest,r.occurred_at at
      FROM autonomy_records r JOIN autonomy_activities a USING(role_id,activity_id,execution_id)
      WHERE r.role_id=? AND r.occurred_at<=? AND a.finished_at=r.occurred_at AND r.digest<>''
        AND (r.record_kind='personal_scene' OR ${legacyCandidate("lived")})
      ORDER BY r.occurred_at DESC,r.rowid DESC LIMIT 8`).all(this.roleId, until) as
        { id: string; digest: string; at: string }[];
    return rows.filter(row => this.verifiedEntry(row.id, row.digest, "lived"));
  }

  record(executionId: string, text: string, now: string, finish?: AutonomyFinish | "peer" | "failed") {
    const a = this.db.prepare("SELECT activity_id id FROM autonomy_activities WHERE role_id=? AND execution_id=?")
      .get(this.roleId, executionId) as { id: string } | undefined;
    if (!a) return;
    const proof = this.outcomeProof(executionId);
    const r = classifyAutonomyOutcome(text, proof, finish);
    if (finish === "noted" && r.kind === "working_note" && this.privateReceipt(executionId, text, finish)) r.reason = "PRIVATE_NOTE";
    if (finish === "lived" && (r.kind !== "personal_scene" || !this.privateReceipt(executionId, text, finish)))
      throw new AppError(409, "PERSONAL_SCENE_UNVERIFIED", "未能核对本次独处演绎的原文和收尾回执");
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
    const shares: string[] = [];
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
      } else if (e.kind === "message") {
        shares.push(e.source);
        continue;
      }
      insert.run(e.id, this.roleId, executionId, disposition, proofKind, Number(disposition === "priority"), now, r.reason, AUTONOMY_POLICY_VERSION);
    }
    for (const id of shares) this.recordShare(executionId, id, now);
    return r;
  }

  /** 先登记同轮的成果，再核对正式发布的原话。只有全文与优先整理的原件相同才按副本去重。 */
  recordShare(executionId: string, messageId: string, now: string) {
    const row = this.db.prepare(`SELECT e.evidence_id id,r.policy_version version,r.reason_code reason,m.content,x.content_hash hash,
        EXISTS (SELECT 1 FROM autonomy_evidence_policy ap JOIN experience_references original USING(evidence_id,role_id)
          WHERE ap.execution_id=e.execution_id AND ap.role_id=e.role_id AND ap.disposition='priority'
            AND original.status='completed' AND original.scope_kind='autonomy' AND original.content_hash=x.content_hash) duplicate
      FROM evidence_records e JOIN autonomy_records r USING(role_id,execution_id)
      LEFT JOIN (${postedShares}) p ON p.activity_id=r.activity_id AND p.execution_id=e.execution_id AND p.message_id=e.source_id
      LEFT JOIN messages m ON m.message_id=p.message_id AND m.window_id=e.window_id AND e.source_status='completed'
      LEFT JOIN experience_references x ON x.evidence_id=e.evidence_id AND x.role_id=e.role_id AND x.source_id=m.message_id
        AND x.scope_kind='direct' AND x.scope_id=m.window_id AND x.actor_id=e.role_id AND x.channel=m.channel
        AND x.status='completed' AND x.source_revision=1 AND EXISTS (SELECT 1 FROM experience_participants
          WHERE evidence_id=x.evidence_id AND relation='recipient' AND participant_id=@player)
      WHERE e.role_id=@roleId AND e.execution_id=@executionId AND e.source_kind='message' AND e.source_id=@messageId`)
      .get({ roleId: this.roleId, executions: JSON.stringify([executionId]), executionId, messageId, player: PLAYER_ID }) as
      { id: string; version: number; reason: string; content: string | null; hash: string | null; duplicate: number } | undefined;
    if (!row) return; // 尚未收尾时由 record 在活动落定后处理。
    const published = row.content && row.hash === sha256(row.content);
    this.db.prepare("INSERT OR IGNORE INTO autonomy_evidence_policy VALUES (?,?,?,?,?,?,?,?,?)")
      .run(row.id, this.roleId, executionId, published && !row.duplicate ? "normal" : "excluded",
        !published ? "receipt" : row.duplicate ? "published_copy" : "published", 0, now,
        row.duplicate ? "ALREADY_RECORDED" : row.reason, row.version);
  }
}

const receiptActions = new Map([
  ["ATTEMPT_VERIFIED", "工作区写入或编辑成功"],
  ["READING_ACCEPTED", "读到网页片段"],
  ["DRAFT_COMMITTED", "保存过材料版本"],
  ["PLAN_CHANGED", "调整过日程"]
]);

type ActivityExcerpt = { id: string; digest: string; reason: string };

/** 仅给独处核对当次投递。候选正文可能有被过滤的动作，或根本没有发出，不能用作引文。 */
function shareReceipts(db: Database.Database, roleId: string, notes: ActivityExcerpt[], now: string) {
  const result = new Map<string, string>();
  if (!notes.length) return result;
  const rows = db.prepare(`SELECT c.execution_id id,m.channel,m.content,x.content_hash hash,
      CASE WHEN c.status='pending' AND c.expires_at<=@now THEN 'expired' ELSE c.status END status
    FROM proactive_share_candidates c
    JOIN autonomy_records r USING(execution_id,role_id)
    LEFT JOIN (${postedShares}) p ON p.execution_id=c.execution_id AND p.activity_id=r.activity_id
      AND p.message_id=c.delivered_message_id
    LEFT JOIN messages m ON m.message_id=p.message_id
    LEFT JOIN evidence_records e ON e.role_id=c.role_id AND e.execution_id=c.execution_id AND e.window_id=m.window_id
      AND e.source_kind='message' AND e.source_id=m.message_id AND e.source_status='completed'
    LEFT JOIN experience_references x ON x.evidence_id=e.evidence_id AND x.role_id=e.role_id AND x.source_id=e.source_id
    WHERE c.role_id=@roleId AND c.execution_id IN (SELECT value FROM json_each(@executions)) AND c.updated_at<=@now
      AND (c.status<>'delivered' AND c.delivered_message_id IS NULL OR
        c.status='delivered' AND c.resolved_reason='DELIVERED' AND c.delivery_channel=m.channel AND m.created_at<=@now
        AND x.status='completed' AND x.scope_kind='direct' AND x.scope_id=m.window_id AND x.actor_id=c.role_id
        AND x.channel=m.channel AND x.story_time IS NULL AND x.source_revision=1
        AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=x.evidence_id
          AND relation='recipient' AND participant_id=@player)
        AND CASE WHEN json_valid(c.source_evidence_ids_json) THEN json_type(c.source_evidence_ids_json)='array'
        AND NOT EXISTS (SELECT 1 FROM json_each(c.source_evidence_ids_json) src
          LEFT JOIN experience_references anchor ON anchor.role_id=c.role_id AND anchor.evidence_id=src.value
          WHERE anchor.evidence_id IS NULL OR anchor.status='revoked') END)
    ORDER BY m.sequence DESC`).all({ roleId, executions: JSON.stringify(notes.map(n => n.id)), now, player: PLAYER_ID }) as
    { id: string; status: string; channel: string | null; content: string | null; hash: string | null }[];
  for (const { id } of notes) {
    const attempts = rows.filter(row => row.id === id);
    const sent = attempts.filter(row => row.content && row.hash === sha256(row.content));
    const last = sent[0];
    const parts: string[] = [];
    if (last?.content) {
      const quote = JSON.stringify(boundedDialogueExcerpt(last.content, 56));
      parts.push((sent.length > 1 ? "最近一条" : "") + (last.channel === "phone" ? "已发短信" : "现场已发布") +
        (quote.length <= 72 ? quote : "（原文省略）"));
    }
    if (attempts.some(row => row.status === "pending")) parts.push("有分享待投递");
    if (attempts.some(row => row.status !== "pending" && row.status !== "delivered")) parts.push("有分享未发出");
    if (parts.length) result.set(id, parts.join("、"));
  }
  return result;
}

/** 独处按原执行分列内部摘记与分享回执。未完成事项与短期笔记各自限量。 */
export function selectAutonomyContext(db: Database.Database, roleId: string, now: string) {
  // 摘记尾部可能是失败、改口或保留条件。省略中段时保留缺口，不把半句话显示成定论。
  const excerpt = (digest: string, limit: number) => boundedDialogueExcerpt(digest.replace(/[\r\n]+/gu, " "), limit);
  const read = (filter: string, limit: number, ...values: string[]) => db.prepare(`SELECT r.execution_id id,r.digest,r.reason_code reason FROM autonomy_records r
    JOIN autonomy_activities a USING(activity_id,role_id) WHERE r.role_id=? AND r.occurred_at<=? AND ${filter}
    AND NOT EXISTS(SELECT 1 FROM evidence_records e JOIN experience_references x USING(evidence_id)
      WHERE e.execution_id=r.execution_id AND x.status='revoked')
    ORDER BY r.occurred_at DESC,r.rowid DESC LIMIT ?`).all(roleId, now, ...values, limit) as ActivityExcerpt[];
  const done = read("a.status='completed' AND r.record_kind IN ('grounded_experience','authored_artifact','meaningful_change')", 7);
  const unfinished = read("a.status IN ('running','paused') AND r.digest<>'' AND r.record_kind NOT IN ('blank','peer_receipt')", 2);
  const since = new Date(Date.parse(now) - 86_400_000).toISOString();
  const notes = read(`a.status='completed' AND r.occurred_at>=? AND r.digest<>'' AND (r.record_kind='working_note'
    OR ${legacyCandidate("noted")}
    OR r.record_kind='operational' AND r.reason_code='OPERATION_RECEIPT' AND a.shared_message_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.task_id=a.task_id AND t.end_reason='AUTONOMY_FINISHED'))`,
    2, since)
    .filter(({ id, reason, digest }) => !["PRIVATE_NOTE","OPERATION_RECEIPT","LEGACY_ACTIVITY"].includes(reason) ||
      new AutonomyRecordStore(db, roleId).verifiedNote(id, digest));
  // 即使没有给自己留笔记，已经发出的话也不会随之消失。只展示回执，不拿空白或失败的收尾作证。
  const entries = [...done, ...unfinished, ...notes];
  const recent = read(`r.occurred_at>=? AND EXISTS (SELECT 1 FROM proactive_share_candidates c
    WHERE c.role_id=r.role_id AND c.execution_id=r.execution_id AND c.status='delivered')`, 2, since)
    .filter(row => !entries.some(entry => entry.id === row.id));
  const shares = shareReceipts(db, roleId, [...entries, ...recent], now);
  const line = ({ id, digest }: ActivityExcerpt, prefix: string, limit: number) => {
    const receipt = shares.has(id) ? " ｜ " + shares.get(id) : "";
    return prefix + excerpt(digest, limit - prefix.length - receipt.length) + receipt;
  };
  return [
    ...done.map(row => {
      const action = receiptActions.get(row.reason);
      return line(row, (action ? "活动回执（" + action + "）" : "") + (row.digest ? "当时自述（未经核实） " : ""), 198);
    }),
    ...unfinished.map(row => line(row, "未完活动自述（未经核实） ", 184)),
    ...notes.map(row => line(row, "过程笔记（未经证实，不能当作经历） ", 164)),
    ...recent.map(row => shares.get(row.id) ?? ""),
  ].filter(Boolean).join("\n");
}
