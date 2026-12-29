import { ReminderDeliveryStore } from "../../storage/conversation/reminder-delivery-store.js";
import type { Schedule } from "../../storage/conversation/autonomy-schedule-store.js";
import { AppError } from "../../domain/errors.js";

/** 领取、结束在存储事务内进行。应用层负责候选投递和重启后的状态核对。 */
export class ReminderDeliveryService extends ReminderDeliveryStore {
  forExecution(executionId: string) {
    const row = this.db.prepare(`SELECT w.schedule_id id,w.schedule_revision rev FROM autonomy_activities a
      JOIN autonomy_wakes w USING(wake_id) JOIN reminder_deliveries d ON d.schedule_id=w.schedule_id AND d.schedule_revision=w.schedule_revision
      WHERE a.role_id=? AND a.execution_id=?`).get(this.roleId, executionId) as { id: string; rev: number } | undefined;
    if (!row) return;
    const s = this.schedules.get(row.id);
    if (!s || s.revision !== row.rev || s.status !== "executing")
      throw new AppError(409, "REMINDER_NOT_EXECUTING", "委托已经结束或已有待发消息");
    return s;
  }

  attach(s: Schedule, id: string, now: string) {
    this.status(s, "candidate_pending", now);
    this.db.prepare(`UPDATE reminder_deliveries SET candidate_id=? WHERE role_id=? AND schedule_id=? AND schedule_revision=?`)
      .run(id, this.roleId, s.scheduleId, s.revision);
  }

  settle(s: Schedule, now: string, status: string, reason: string, messageId?: string, resumeAt?:string) {
    if (status === "scheduled") {
      const until = resumeAt ?? new Date(Date.parse(now) + 5000).toISOString();
      this.status(s, "candidate_pending", now, reason, until);
      this.db.prepare("UPDATE proactive_share_candidates SET defer_until=? WHERE schedule_id=? AND schedule_revision=? AND status='pending'")
        .run(until, s.scheduleId, s.revision);
    } else if (messageId) {
      this.status(s, "delivered", now);
      const done = this.db.prepare(`UPDATE reminder_deliveries SET message_id=?,delivered_at=? WHERE role_id=?
        AND schedule_id=? AND schedule_revision=? AND message_id IS NULL AND status='delivered'`)
        .run(messageId, now, this.roleId, s.scheduleId, s.revision);
      if (done.changes !== 1) throw Error("REMINDER_DELIVERY_CONFLICT");
    } else if (reason === "PROACTIVE_EMPTY_SPEECH") this.retry(s, now, reason);
    else this.status(s, status === "expired" ? "expired" : "cancelled", now, reason);
  }

  reconcile(now: string, pausedReason?: string, typing = false) {
    this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT s.schedule_id id,w.status wakeStatus FROM autonomy_schedules s
        LEFT JOIN autonomy_wakes w ON w.wake_id=s.active_wake_id
        WHERE s.role_id=? AND s.origin IN ('desktop_user','direct_user') AND s.due_at<=?
          AND s.status IN ('pending','executing','candidate_pending','paused')`).all(this.roleId, now) as { id: string; wakeStatus: string }[];
      for (const row of rows) {
        const s = this.schedules.get(row.id)!;
        if (!this.valid(s, now)) {
          this.schedules.cancel(s, now, "REMINDER_SOURCE_INVALID");
          if (s.expiresAt && s.expiresAt <= now) this.status(s, "expired", now, "REMINDER_EXPIRED");
        } else if (s.status === "executing" && row.wakeStatus === "completed") this.retry(s, now, "REMINDER_NO_DELIVERY");
        else if (s.status === "pending" && pausedReason) this.status(s, "paused", now, pausedReason);
        else if (s.status === "paused" && !pausedReason) this.status(s, "pending", now);
        if (s.status === "pending" && !pausedReason && typing) {
          // 输入中先让路，保留未领取的物理唤醒，既不花模型额度也不消耗补发次数。
          this.db.prepare(`UPDATE reminder_deliveries SET terminal_reason='USER_TYPING',next_retry_at=?,updated_at=?
            WHERE schedule_id=? AND schedule_revision=? AND status='pending' AND (next_retry_at IS NULL OR next_retry_at<=?)`)
            .run(new Date(Date.parse(now) + 5000).toISOString(), now, s.scheduleId, s.revision, now);
        }
      }
    }).immediate();
  }
}
