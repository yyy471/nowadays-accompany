import { AutonomyArbitrationStore } from "./autonomy-arbitration-store.js";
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
        WHERE role_id=? AND kind=? AND status='pending' AND idempotency_key<>?
        AND (idempotency_key LIKE '%:concern:%')=(? LIKE '%:concern:%')`)
        .run(now,this.roleId,o.kind,o.idempotencyKey,o.idempotencyKey);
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

  mark(formationKey:string, formedAt:string, immediate:boolean, sourceIds:readonly string[]) {
    this.db.transaction(() => {
      const added = this.db.prepare(`INSERT INTO reflection_inputs
        SELECT role_id,pending_reflection_seq+1,?,?,?, ?,NULL,NULL FROM roles WHERE role_id=?
        ON CONFLICT(role_id,formation_key) DO NOTHING`)
        .run(formationKey,formedAt,Number(immediate),JSON.stringify(sourceIds),this.roleId);
      if (added.changes) this.db.prepare("UPDATE roles SET pending_reflection_seq=pending_reflection_seq+1 WHERE role_id=?").run(this.roleId);
      else this.db.prepare(`UPDATE reflection_inputs SET immediate=max(immediate,?),formed_at=min(formed_at,?)
        WHERE role_id=? AND formation_key=? AND consumed_by IS NULL`).run(Number(immediate),formedAt,this.roleId,formationKey);
      this.refresh();
    }).immediate();
  }

  private refresh() {
    this.db.prepare(`UPDATE roles SET (pending_reflection_at,pending_reflection_immediate)=
      (SELECT min(formed_at),coalesce(max(immediate),0) FROM reflection_inputs WHERE role_id=? AND consumed_by IS NULL)
      WHERE role_id=?`).run(this.roleId,this.roleId);
  }

  retry(id:string) {
    return this.db.prepare(`SELECT next_retry_at AS retryAt,attempt_count AS attempts FROM reflection_opportunities
      WHERE role_id=? AND opportunity_id=? AND status='pending'`).get(this.roleId,id) as
      {retryAt:string|null;attempts:number} | undefined;
  }

  claim(id:string, now:string, wakeId=id) {
    return this.db.transaction(() => {
      const kind = this.db.prepare("SELECT kind FROM reflection_opportunities WHERE role_id=? AND opportunity_id=?")
        .pluck().get(this.roleId,id) as ReflectionOpportunity["kind"] | undefined;
      if (!kind || new AutonomyArbitrationStore(this.db).findBlockingWake(this.roleId,now,kind,wakeId)) return false;
      return this.db.prepare(`UPDATE reflection_opportunities SET status='claimed',updated_at=?,active_wake_id=?,
        attempt_count=attempt_count+1,next_retry_at=NULL,claimed_through_seq=CASE WHEN kind<>'idle'
          THEN (SELECT pending_reflection_seq FROM roles WHERE role_id=?) END
        WHERE role_id=? AND opportunity_id=? AND status='pending' AND eligible_at<=?
          AND (next_retry_at IS NULL OR next_retry_at<=?) AND (expires_at IS NULL OR expires_at>?)`)
        .run(now,wakeId,this.roleId,this.roleId,id,now,now,now).changes===1;
    }).immediate();
  }

  finish(wakeId:string, now:string, failed:boolean, errorCode?:string|null) {
    this.db.transaction(() => {
      const row = this.db.prepare(`SELECT opportunity_id AS id,claimed_through_seq AS seq,kind
        FROM reflection_opportunities WHERE role_id=? AND active_wake_id=? AND status='claimed'`)
        .get(this.roleId,wakeId) as {id:string;seq:number|null;kind:string}|undefined;
      if (!row) return;
      const retry = failed && row.kind==="post_memory";
      this.db.prepare(`UPDATE reflection_opportunities SET status=?,updated_at=?,next_retry_at=?,last_error_code=?
        WHERE role_id=? AND opportunity_id=?`).run(retry?"pending":failed?"skipped":"completed",now,
          retry?new Date(Date.parse(now)+300_000).toISOString():null,errorCode ?? null,this.roleId,row.id);
      // 消费上限由领取事务冻结，执行期间新到的代际继续待处理。
      if (!failed && row.seq) {
        this.db.prepare(`UPDATE reflection_inputs SET consumed_by=?,consumed_at=?
          WHERE role_id=? AND generation<=? AND consumed_by IS NULL`).run(row.id,now,this.roleId,row.seq);
        this.db.prepare("UPDATE roles SET consumed_reflection_seq=max(consumed_reflection_seq,?) WHERE role_id=?")
          .run(row.seq,this.roleId);
        this.db.prepare(`UPDATE reflection_opportunities SET status='skipped',updated_at=?
          WHERE role_id=? AND kind='post_memory' AND status='pending' AND source_revision<=?`).run(now,this.roleId,row.seq);
        this.refresh();
      }
    }).immediate();
  }
}
