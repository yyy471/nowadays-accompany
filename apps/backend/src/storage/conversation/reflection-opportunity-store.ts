import { localDateAndHourFromMs, localDateHourMs } from "../../domain/autonomy-clock.js";
import { AutonomyQuietPolicy } from "../../domain/autonomy-quiet-policy.js";
import { AutonomyArbitrationStore } from "./autonomy-arbitration-store.js";
import { activityForExecution } from "./autonomy-execution.js";
import type Database from "better-sqlite3";
import type { ReflectionOpportunity } from "../../domain/reflection-opportunity.js";

/** 机会只记录资格与消费回执。定时、活动和重启结算复用 autonomy_wakes。 */
export class ReflectionOpportunityStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string, private readonly zone?: string) {}

  private afterBudget(at: string) {
    const day = localDateAndHourFromMs(Date.parse(at), this.zone).localDate;
    return new AutonomyQuietPolicy(this.zone).next(localDateHourMs(day, 24, this.zone));
  }

  /** 升级前可能同时写过独立恢复任务和机会重试。只保留原机会的重试资格。 */
  retireDuplicateResumes(now: string) {
    this.db.transaction(() => {
      const stale = this.db.prepare(`SELECT w.wake_id wakeId,p.reflection_opportunity_id id,p.completed_at ended
        FROM autonomy_wakes w JOIN autonomy_activities a ON a.task_id=w.task_id AND a.role_id=w.role_id
        JOIN autonomy_wakes p ON p.wake_id=a.wake_id AND p.role_id=w.role_id
        WHERE w.role_id=? AND w.kind='budget_resume' AND w.status='pending'
          AND (p.reflection_opportunity_id IS NOT NULL OR p.wake_id LIKE 'reflection:%')`)
        .all(this.roleId) as { wakeId: string; id: string | null; ended: string | null }[];
      for (const row of stale) {
        this.db.prepare(`UPDATE autonomy_wakes SET status='cancelled',completed_at=?,updated_at=?,last_error_code='REFLECTION_RETRY_ONLY'
          WHERE role_id=? AND wake_id=? AND status='pending'`).run(now, now, this.roleId, row.wakeId);
        if (!row.id || !row.ended) continue;
        const retry = new Date(this.afterBudget(row.ended)).toISOString();
        this.db.prepare(`UPDATE reflection_opportunities SET updated_at=?,
          status=CASE WHEN expires_at<=? THEN 'skipped' ELSE status END,
          next_retry_at=CASE WHEN expires_at<=? THEN NULL ELSE max(coalesce(next_retry_at,?),?) END
          WHERE role_id=? AND opportunity_id=? AND status='pending' AND last_error_code='AUTONOMY_BUDGET_EXHAUSTED'`)
          .run(now, retry, retry, retry, retry, this.roleId, row.id);
      }
    })();
  }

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
          AND (next_retry_at IS NULL OR next_retry_at<=?) AND (expires_at IS NULL OR expires_at>?)
          AND (last_error_code IS NOT 'AUTONOMY_BUDGET_EXHAUSTED' OR ?=0)`)
        .run(now,wakeId,this.roleId,this.roleId,id,now,now,now,Number(new AutonomyQuietPolicy(this.zone).quiet(now))).changes===1;
    }).immediate();
  }

  reconcile(now:string) {
    this.retireDuplicateResumes(now);
    const orphaned=this.db.prepare(`SELECT o.active_wake_id id,w.last_error_code error,w.status FROM reflection_opportunities o
      LEFT JOIN autonomy_wakes w ON w.wake_id=o.active_wake_id AND w.role_id=o.role_id
      WHERE o.role_id=? AND o.status='claimed' AND (w.status IS NULL OR w.status IN ('cancelled','completed'))`)
      .all(this.roleId) as {id:string;error:string|null;status:string|null}[];
    for (const row of orphaned) this.finish(row.id,now,row.status!=="completed" || !!row.error,row.error);
  }

  finish(wakeId:string, now:string, failed:boolean, errorCode?:string|null) {
    this.db.transaction(() => {
      const row = this.db.prepare(`SELECT opportunity_id AS id,claimed_through_seq AS seq,kind,
        attempt_count AS attempts,expires_at AS expires
        FROM reflection_opportunities WHERE role_id=? AND active_wake_id=? AND status='claimed'`)
        .get(this.roleId,wakeId) as {id:string;seq:number|null;kind:string;attempts:number;expires:string|null}|undefined;
      if (!row) return;
      // 续行会把执行号移到末段，前段已提交的操作仍归原活动。日记先写日志再保存工具结果，
      // 中途退出时由原操作恢复，不能另开一次反思重复追加。没有落日志或已经失败的操作仍可重试。
      const applied = failed && this.db.prepare(`SELECT 1 FROM autonomy_activities a WHERE a.role_id=? AND a.wake_id=? AND (
        a.shared_message_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM execution_tasks et JOIN executions x USING(execution_id)
          WHERE et.task_id=a.task_id AND et.relation IN ('initiates','continues')
            AND x.role_id=a.role_id AND x.window_id=a.window_id
            AND (x.execution_id=a.execution_id OR (${activityForExecution})=a.activity_id)
            AND (EXISTS (SELECT 1 FROM proactive_share_candidates c WHERE c.role_id=a.role_id
                    AND c.execution_id=x.execution_id AND c.status IN ('pending','delivered'))
              OR EXISTS (SELECT 1 FROM autonomy_schedule_commands c WHERE c.role_id=a.role_id
                    AND c.execution_id=x.execution_id AND c.status='applied' AND c.operation<>'list')
              OR EXISTS (SELECT 1 FROM tool_calls t WHERE t.execution_id=x.execution_id AND t.tool_name='memory_write'
                    AND t.status='success' AND json_extract(t.args_json,'$.action')='diary')
              OR EXISTS (SELECT 1 FROM execution_stream_events s JOIN diary_write_journal j ON j.role_id=s.role_id
                    AND j.operation_id='diary:'||CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json,'$.internalStepKey') END
                  WHERE s.role_id=a.role_id AND s.execution_id=x.execution_id AND s.window_id=a.window_id
                    AND s.event_type='tool_started' AND j.state IN ('prepared','file_committed','completed')
                    AND CASE WHEN json_valid(s.payload_json) THEN
                      json_extract(s.payload_json,'$.toolName')='memory_write' AND json_extract(s.payload_json,'$.purpose')='autonomous'
                      AND json_extract(s.payload_json,'$.executionId')=x.execution_id AND json_extract(s.payload_json,'$.taskId')=a.task_id
                      AND json_extract(s.payload_json,'$.internalStepKey')=json_extract(s.payload_json,'$.toolCallId') END)
            )))`).get(this.roleId,wakeId);
      if (applied) failed=false;
      const busy=failed && /MAINTENANCE|UNBOUND|NO_BINDING|MODEL_NOT_BOUND|FOREGROUND|BUSY|TYPING|USER_MESSAGE/u.test(errorCode ?? "");
      const delays=row.kind==="evening" ? [5,15] : row.kind==="post_memory" ? [5,20,60] : [];
      const delay=busy ? 1 : delays[row.attempts-1];
      const budget = errorCode === "AUTONOMY_BUDGET_EXHAUSTED";
      const earliest = budget ? this.afterBudget(now) : 0;
      const next = failed && delay ? new Date(Math.max(earliest, Date.parse(now) + delay * 60_000)).toISOString() : null;
      const retryAt=next && (!row.expires || next<row.expires) ? next : null;
      this.db.prepare(`UPDATE reflection_opportunities SET status=?,updated_at=?,next_retry_at=?,last_error_code=?,
        attempt_count=max(0,attempt_count-?),active_wake_id=NULL
        WHERE role_id=? AND opportunity_id=? AND active_wake_id=? AND status='claimed'`)
        .run(retryAt?"pending":failed?"skipped":"completed",now,retryAt,errorCode ?? null,Number(busy),this.roleId,row.id,wakeId);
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
