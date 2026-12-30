import type Database from "better-sqlite3";
import { AutonomyStore } from "./autonomy-store.js";
import { ConversationStore } from "./conversation-store.js";

export interface OutfitReview {
  status: "pending" | "charged" | "selected" | "applied" | "failed" | "interrupted" | "stale";
  expected_state_version: number;
  outfit_id: string | null;
  model_call_id: string | null;
}

/** 日审与调用、额度共用角色库事务。未知结果只结算，不重发。 */
export class DailyOutfitStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string, private readonly date: string) {}

  reminderDue(now: string) {
    return !!this.db.prepare(`SELECT 1 FROM autonomy_wakes WHERE role_id=? AND status='pending'
      AND (wake_id LIKE 'user-reminder:%' OR (kind='budget_resume' AND schedule_id IS NOT NULL))
      AND julianday(scheduled_at)<=julianday(?) LIMIT 1`).get(this.roleId,now);
  }

  review() {
    return this.db.prepare("SELECT * FROM daily_outfit_reviews WHERE role_id=? AND local_date=?")
      .get(this.roleId,this.date) as OutfitReview | undefined;
  }

  recover(now: string) {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE model_calls SET status='unknown',error_code='PROCESS_INTERRUPTED',finished_at=?
        WHERE role_id=? AND status='running' AND model_call_id IN
        (SELECT model_call_id FROM daily_outfit_reviews WHERE role_id=? AND status='charged')`)
        .run(now,this.roleId,this.roleId);
      this.db.prepare(`UPDATE daily_outfit_reviews SET status=CASE WHEN status='charged' THEN 'interrupted' ELSE 'stale' END,
        updated_at=? WHERE role_id=? AND (status='charged' OR (status IN ('selected','pending') AND local_date<?))`)
        .run(now,this.roleId,this.date);
    }).immediate();
  }

  private pending(version: number, now: string) {
    this.db.prepare(`INSERT INTO daily_outfit_reviews(role_id,local_date,expected_state_version,created_at,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(role_id,local_date) DO NOTHING`).run(this.roleId,this.date,version,now,now);
    const row = this.review()!;
    if (row.status !== "pending") return false;
    if (row.expected_state_version === version && this.db.prepare(
      "SELECT 1 FROM roles WHERE role_id=? AND state_version=?").get(this.roleId,version)) return true;
    this.settle("stale",now);
    return false;
  }

  /** 状态编辑器在日审前手选，或在选择途中换装，都要保留用户的新状态。 */
  protectManual(version: number, now: string) {
    this.pending(version,now);
    this.settle("stale",now);
  }

  single(version: number, now: string, id: string) {
    return this.db.transaction(() => this.pending(version,now) && this.select(null,id,now)).immediate();
  }

  charge(version: number, now: string, timeZone: string | undefined,
    model: Pick<Parameters<ConversationStore["startModelCall"]>[0],"resourceId"|"modelName"|"protocol">) {
    return this.db.transaction(() => {
      if (this.reminderDue(now) || !this.pending(version,now)) return null;
      const budget = new AutonomyStore(this.db,this.roleId,timeZone).consumePoint({now});
      if (budget.exhausted) return null;
      const id = new ConversationStore(this.db,this.roleId).startModelCall({
        ...model, executionId:null, purpose:"autonomous", counted:budget.counted, now,
      });
      this.db.prepare(`UPDATE daily_outfit_reviews SET status='charged',counted=?,model_call_id=?,updated_at=?
        WHERE role_id=? AND local_date=? AND status='pending'`).run(Number(budget.counted),id,now,this.roleId,this.date);
      return id;
    }).immediate();
  }

  select(callId: string | null, outfitId: string, now: string) {
    if (!this.db.prepare("SELECT 1 FROM outfits WHERE role_id=? AND outfit_id=? AND deleted_at IS NULL")
      .get(this.roleId,outfitId)) {
      this.settle("stale",now);
      return false;
    }
    return this.db.prepare(`UPDATE daily_outfit_reviews SET status='selected',outfit_id=?,updated_at=?
      WHERE role_id=? AND local_date=? AND model_call_id IS ? AND status=?`)
      .run(outfitId,now,this.roleId,this.date,callId,callId ? "charged" : "pending").changes === 1;
  }

  settle(status: "failed" | "interrupted" | "applied" | "stale", now: string) {
    const from = status === "applied" ? "selected" : status === "stale" ? "pending" : "charged";
    return this.db.prepare(`UPDATE daily_outfit_reviews SET status=?,updated_at=?
      WHERE role_id=? AND local_date=? AND (status=? OR (?='stale' AND status IN ('charged','selected')))`)
      .run(status,now,this.roleId,this.date,from,status).changes === 1;
  }
}
