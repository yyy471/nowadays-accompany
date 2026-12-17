import type Database from "better-sqlite3";
import type { ReflectionOpportunity } from "../../domain/reflection-opportunity.js";

/** 机会只记录资格与消费回执。定时、活动和重启结算复用 autonomy_wakes。 */
export class ReflectionOpportunityStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  expire(now: string) {
    this.db.prepare(`UPDATE reflection_opportunities SET status='expired',updated_at=?
      WHERE role_id=? AND status='pending' AND expires_at<=?`).run(now,this.roleId,now);
  }

  plan(o: ReflectionOpportunity, now: string) {
    return this.db.transaction(() => {
      this.db.prepare(`UPDATE reflection_opportunities SET status='skipped',updated_at=?
        WHERE role_id=? AND kind=? AND status='pending' AND idempotency_key<>?`)
        .run(now,this.roleId,o.kind,o.idempotencyKey);
      this.db.prepare(`INSERT INTO reflection_opportunities
        (opportunity_id,role_id,kind,local_date,eligible_at,expires_at,source_revision,idempotency_key,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(role_id,idempotency_key) DO UPDATE SET
        eligible_at=excluded.eligible_at,source_revision=excluded.source_revision,updated_at=excluded.updated_at
        WHERE status='pending' AND (eligible_at<>excluded.eligible_at OR source_revision<>excluded.source_revision)`)
        .run(o.opportunityId,this.roleId,o.kind,o.localDate,o.eligibleAt,o.expiresAt ?? null,o.sourceRevision,o.idempotencyKey,now,now);
      return !!this.db.prepare("SELECT 1 FROM reflection_opportunities WHERE role_id=? AND opportunity_id=? AND status='pending'")
        .get(this.roleId,o.opportunityId);
    })();
  }

  claim(id:string, now:string) {
    return this.db.prepare(`UPDATE reflection_opportunities SET status='claimed',updated_at=?
      WHERE role_id=? AND opportunity_id=? AND status='pending' AND eligible_at<=? AND (expires_at IS NULL OR expires_at>?)
        AND NOT EXISTS (SELECT 1 FROM autonomy_wakes WHERE role_id=? AND status='pending'
          AND (reflection_opportunities.kind<>'evening' OR julianday(scheduled_at)<=julianday(?)))`)
      .run(now,this.roleId,id,now,now,this.roleId,now).changes === 1;
  }

  finish(id:string, now:string, failed:boolean) {
    this.db.prepare(`UPDATE reflection_opportunities SET status=?,updated_at=?
      WHERE role_id=? AND opportunity_id=? AND status='claimed'`).run(failed?"skipped":"completed",now,this.roleId,id);
  }

  consumeMemory(now:string) {
    this.db.prepare(`UPDATE reflection_opportunities SET status='skipped',updated_at=?
      WHERE role_id=? AND kind='post_memory' AND status='pending' AND source_revision<=?`)
      .run(now,this.roleId,Date.parse(now));
  }
}
