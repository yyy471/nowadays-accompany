import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { conveysReminder } from "../../domain/reminder-speech.js";
import { sha256 } from "../memory/evidence.js";
import { AutonomyScheduleStore, delegated, type Schedule } from "./autonomy-schedule-store.js";

const retryMinutes = [1, 5, 15];

/** 所有状态转换与调用方的领取、完成或正式消息提交共用同一个角色库事务。 */
export class ReminderDeliveryStore {
  protected readonly schedules: AutonomyScheduleStore;
  constructor(protected readonly db: Database.Database, protected readonly roleId: string) {
    this.schedules = new AutonomyScheduleStore(db, roleId);
  }

  protected status(s: Schedule, status: string, now: string, reason: string | null = null, retryAt: string | null = null) {
    this.db.prepare(`UPDATE autonomy_schedules SET status=?,updated_at=? WHERE role_id=? AND schedule_id=? AND revision=?`)
      .run(status === "delivered" ? "completed" : status, now, this.roleId, s.scheduleId, s.revision);
    this.db.prepare(`UPDATE reminder_deliveries SET status=?,terminal_reason=?,next_retry_at=?,updated_at=?
      WHERE role_id=? AND schedule_id=? AND schedule_revision=? AND message_id IS NULL`)
      .run(status, reason, retryAt, now, this.roleId, s.scheduleId, s.revision);
  }

  valid(s: Schedule, now: string) {
    if (s.expiresAt && s.expiresAt <= now) return false;
    if (s.origin !== "direct_user") return true;
    const original = this.db.prepare(`SELECT m.content FROM experience_references r
      JOIN experience_derivations d USING(evidence_id) JOIN messages m ON m.message_id=r.source_id AND m.window_id=r.scope_id
      WHERE r.role_id=? AND r.source_id=? AND r.source_revision=? AND r.scope_kind='direct'
      AND r.story_time IS NULL AND r.actor_id='player' AND m.sender='user' AND m.deleted_at IS NULL
      AND r.content_hash=? AND r.status='completed' AND d.target_kind='schedule' AND d.target_id=?`)
      .pluck().get(this.roleId, s.sourceMessageId, s.sourceRevision, s.sourceHash, s.scheduleId);
    return typeof original === "string" && sha256(original) === s.sourceHash;
  }

  protected delivered(s: Schedule, messageId: string, now: string, candidateId?: string, sent = now) {
    this.status(s, "delivered", now);
    const done = this.db.prepare(`UPDATE reminder_deliveries SET message_id=?,delivered_at=?,candidate_id=coalesce(?,candidate_id)
      WHERE role_id=? AND schedule_id=? AND schedule_revision=? AND message_id IS NULL AND status='delivered'`)
      .run(messageId, sent, candidateId ?? null, this.roleId, s.scheduleId, s.revision);
    if (done.changes !== 1) throw Error("REMINDER_DELIVERY_CONFLICT");
  }

  /** 只认同一修订已正式发布到主窗的候选。活动中的其他分享、草稿和正文相似均不作数。 */
  protected restorePublished(s: Schedule, now: string) {
    // 用 idx_share_pending 的角色、状态和创建时间范围收窄到本次到期之后的候选。
    const published = this.db.prepare(`SELECT c.candidate_id id,m.message_id message,m.created_at sent,m.content
      FROM proactive_share_candidates c JOIN messages m ON m.message_id=c.delivered_message_id AND m.execution_id=c.execution_id
      JOIN windows w ON w.window_id=m.window_id AND w.role_id=c.role_id AND w.kind='main'
      WHERE c.role_id=? AND c.status='delivered' AND c.created_at>=? AND c.schedule_id=? AND c.schedule_revision=?
        AND m.sender='assistant' AND m.status='completed'
        AND EXISTS(SELECT 1 FROM execution_stream_events e WHERE e.role_id=c.role_id AND e.execution_id=c.execution_id
          AND e.window_id=m.window_id AND e.event_type='message_completed' AND json_extract(e.payload_json,'$.proactive')=1
          AND json_extract(e.payload_json,'$.source')='autonomy_share' AND json_extract(e.payload_json,'$.replyMessageId')=m.message_id)
      ORDER BY m.sequence`).all(this.roleId, s.dueAt, s.scheduleId, s.revision) as
      { id: string; message: string; sent: string; content: string }[];
    const receipt = published.find(row => conveysReminder(s.intent, phoneSpeech(row.content)));
    if (!receipt) return false;
    this.db.prepare(`UPDATE autonomy_wakes SET status='cancelled',completed_at=?,updated_at=?
      WHERE role_id=? AND schedule_id=? AND schedule_revision=? AND status='pending'`)
      .run(now, now, this.roleId, s.scheduleId, s.revision);
    this.delivered(s, receipt.message, now, receipt.id, receipt.sent);
    return true;
  }

  claim(id: string, rev: number, wakeId: string, now: string) {
    const s = this.schedules.get(id);
    if (!s || s.revision !== rev || s.activeWakeId !== wakeId || s.status !== "pending" || !this.valid(s, now)) {
      this.db.prepare("UPDATE autonomy_wakes SET status='cancelled',completed_at=?,updated_at=? WHERE role_id=? AND wake_id=? AND status='pending'")
        .run(now, now, this.roleId, wakeId);
      if (s && s.revision === rev && s.status === "pending") this.status(s, s.expiresAt && s.expiresAt <= now ? "expired" : "cancelled", now, "REMINDER_SOURCE_INVALID");
      return false;
    }
    if (delegated(s.origin) && this.restorePublished(s, now)) return false;
    this.status(s, "executing", now);
    this.db.prepare(`UPDATE reminder_deliveries SET attempt_count=attempt_count+1 WHERE role_id=? AND schedule_id=? AND schedule_revision=?`)
      .run(this.roleId, id, rev);
    return true;
  }

  finish(wakeId: string, now: string, error?: string | null) {
    const id = this.db.prepare("SELECT schedule_id FROM autonomy_wakes WHERE role_id=? AND wake_id=?").pluck().get(this.roleId, wakeId) as string | null;
    if (!id) return;
    const s = this.schedules.get(id);
    if (!s || s.activeWakeId !== wakeId || s.status !== "executing") return;
    if (!delegated(s.origin)) { this.status(s, error ? "failed" : "completed", now, error); return; }
    if (this.restorePublished(s, now)) return;
    const code = error ?? "REMINDER_NO_DELIVERY";
    this.db.prepare("UPDATE autonomy_wakes SET last_error_code=? WHERE role_id=? AND wake_id=?").run(code, this.roleId, wakeId);
    if (code === "AUTONOMY_BUDGET_EXHAUSTED") {
      // 额度恢复只走任务续接，不再同时创建一个普通提醒，且不消耗补发次数。
      this.status(s, "paused", now, code);
      this.db.prepare("UPDATE reminder_deliveries SET attempt_count=max(0,attempt_count-1) WHERE schedule_id=? AND schedule_revision=?")
        .run(s.scheduleId, s.revision);
      return;
    }
    this.retry(s, now, code);
  }

  bindBudgetResume(previousId: string, wakeId: string, now: string) {
    const s = this.db.prepare(`SELECT s.schedule_id id,s.revision,d.attempt_count attempts FROM autonomy_schedules s
      JOIN reminder_deliveries d ON s.schedule_id=d.schedule_id AND s.revision=d.schedule_revision
      WHERE s.role_id=? AND s.active_wake_id=? AND s.status='paused' AND d.terminal_reason='AUTONOMY_BUDGET_EXHAUSTED'`)
      .get(this.roleId, previousId) as { id: string; revision: number; attempts: number } | undefined;
    if (!s) return;
    this.db.prepare("UPDATE autonomy_wakes SET schedule_id=?,schedule_revision=?,attempt_no=? WHERE role_id=? AND wake_id=? AND kind='budget_resume'")
      .run(s.id, s.revision, s.attempts + 1, this.roleId, wakeId);
    this.db.prepare("UPDATE autonomy_schedules SET active_wake_id=?,updated_at=? WHERE role_id=? AND schedule_id=?")
      .run(wakeId, now, this.roleId, s.id);
  }

  protected retry(s: Schedule, now: string, code: string) {
    const attempts = Number(this.db.prepare("SELECT attempt_count FROM reminder_deliveries WHERE schedule_id=? AND schedule_revision=?")
      .pluck().get(s.scheduleId, s.revision));
    const delay = retryMinutes[Math.max(0, attempts - 1)];
    if (!delay) { this.status(s, "failed", now, code); return; }
    const at = new Date(Date.parse(now) + delay * 60_000).toISOString();
    if (s.expiresAt && at >= s.expiresAt) { this.status(s, "expired", now, "REMINDER_EXPIRED"); return; }
    const wakeId = "user-reminder:" + randomUUID();
    this.schedules.insertWake(s.scheduleId, s.revision, wakeId, at, s.intent, null, attempts + 1, now);
    this.db.prepare("UPDATE autonomy_schedules SET active_wake_id=? WHERE role_id=? AND schedule_id=?")
      .run(wakeId, this.roleId, s.scheduleId);
    this.status(s, "pending", now, code, at);
  }

}
