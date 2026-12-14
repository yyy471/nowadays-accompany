import type Database from "better-sqlite3";
import type { TaskStatus } from "../../domain/conversation-records.js";

export const engineeringWait = "AWAITING_ENGINEERING_JOB";
export type EngineeringTerminal = "completed" | "failed" | "cancelled" | "timed_out" | "interrupted_unknown";
type Binding = {
  protocol?: string; allowShell?: boolean; maxTokens?: number; contextWindow?: number;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
};
interface Round {
  executorId: string; executorVersion: string | null;
  dispatchKey: string | null; dispatchDigest: string | null;
  parentJobId: string | null; purpose: "build" | "review" | "revise"; reviewJobId: string | null;
  continuationMode: "fresh" | "artifact" | "native"; inputDigest: string | null;
  acceptance: string[];
}
export type EngineeringVerification = "not_run" | "passed" | "failed" | "unknown";
export type EngineeringCheck = {
  key: string; state: Exclude<EngineeringVerification, "not_run">; environment: string;
};
export type EngineeringResult = {
  status: EngineeringTerminal; summary: string; finishedAt: string;
  outputDigest: string | null; verification: EngineeringVerification; checks?: EngineeringCheck[];
};
// 与 pi-mcp 的 draft_test 沙箱协议同步。切换模型或执行器不改变测试环境。
const testEnvironment = `draft-test-v1/${process.version}/${process.platform}/${process.arch}`;
export interface EngineeringJob extends Round {
  jobId: string; roleId: string; taskId: string; windowId: string | null; origin: "user" | "autonomous";
  extId: string; title: string; workDir: string; startedAt: string; finishedAt: string | null;
  status: "running" | EngineeringTerminal; summary: string;
  modelResourceId: string | null; modelName: string | null;
  verification: EngineeringVerification; outputDigest: string | null;
}
type Registration = Omit<EngineeringJob, keyof Round | "status" | "finishedAt" | "summary" | "verification" | "outputDigest"> &
  Partial<Round> & Binding;
const projection = `job_id AS jobId, role_id AS roleId, task_id AS taskId, window_id AS windowId,
  origin, ext_id AS extId, title, work_dir AS workDir, started_at AS startedAt, finished_at AS finishedAt, status, summary,
  executor_id AS executorId, executor_version AS executorVersion, dispatch_key AS dispatchKey, dispatch_digest AS dispatchDigest,
  parent_job_id AS parentJobId, purpose, review_job_id AS reviewJobId, continuation_mode AS continuationMode,
  input_digest AS inputDigest, output_digest AS outputDigest, verification, acceptance_json AS acceptanceJson,
  model_resource_id AS modelResourceId, model_name AS modelName`;

function decode(row: unknown): EngineeringJob {
  const { acceptanceJson, ...job } = row as Omit<EngineeringJob, "acceptance"> & { acceptanceJson: string };
  return { ...job, acceptance: JSON.parse(acceptanceJson) };
}
// 本机派发总会登记工作目录；角色包从不携带该目录，导入后的空值只代表历史记录。
const localAssignment = "j.work_dir <> ''";

export class EngineeringJobs {
  constructor(private db: Database.Database) {}
  register(job: Registration, executionId?: string) {
    // 房间工具上下文的 windowId 只是图节点标识。工程交付地址取自已经关联的任务执行。
    if (executionId) {
      const source = this.db.prepare(`SELECT x.window_id AS windowId, x.room_id AS roomId, t.origin
        FROM tasks t JOIN execution_tasks et ON et.task_id=t.task_id JOIN executions x USING(execution_id)
        WHERE x.execution_id=? AND x.role_id=? AND t.task_id=? AND t.role_id=x.role_id AND t.status='active'
          AND et.relation IN ('initiates','continues')`).get(executionId, job.roleId, job.taskId) as
        Pick<EngineeringJob, "windowId" | "origin"> & {roomId: string | null} | undefined;
      if (source) {
        if (!source.windowId && !source.roomId) throw new Error("PI_TASK_SOURCE_MISSING");
        job = { ...job, windowId: source.windowId, origin: source.origin };
      } else if (!this.db.prepare("SELECT 1 FROM tasks WHERE task_id=? AND role_id=? AND status='active' AND initiator_execution_id IS NULL")
          .get(job.taskId, job.roleId)) {
        throw new Error("PI_TASK_SOURCE_MISMATCH");
      }
    }
    const { protocol, allowShell, maxTokens, contextWindow, thinkingLevel } = job;
    this.db.prepare(`INSERT INTO engineering_jobs(job_id,role_id,task_id,window_id,origin,ext_id,title,work_dir,started_at,status,model_resource_id,model_name,
      executor_id,executor_version,dispatch_key,dispatch_digest,parent_job_id,purpose,review_job_id,continuation_mode,input_digest,acceptance_json,binding_json)
      VALUES (@jobId,@roleId,@taskId,@windowId,@origin,@extId,@title,@workDir,@startedAt,'running',@modelResourceId,@modelName,
      @executorId,@executorVersion,@dispatchKey,@dispatchDigest,@parentJobId,@purpose,@reviewJobId,@continuationMode,@inputDigest,@acceptanceJson,@bindingJson)`)
      .run({ ...job, executorId: job.executorId ?? "pi", executorVersion: job.executorVersion ?? null,
        dispatchKey: job.dispatchKey || null, dispatchDigest: job.dispatchDigest ?? null, parentJobId: job.parentJobId ?? null,
        purpose: job.purpose ?? "build", reviewJobId: job.reviewJobId ?? null, continuationMode: job.continuationMode ?? "fresh",
        inputDigest: job.inputDigest ?? null, acceptanceJson: JSON.stringify(job.acceptance ?? []),
        bindingJson: JSON.stringify({ protocol, allowShell, maxTokens, contextWindow, thinkingLevel }) });
  }

  chainModels(taskId: string, executorId = "pi") {
    const rows = this.db.prepare(`SELECT j.model_resource_id AS resourceId, j.model_name AS modelName, j.binding_json AS binding
      FROM engineering_jobs j JOIN tasks t USING(task_id)
      WHERE j.task_id=? AND j.executor_id=? AND ${localAssignment} AND t.status IN ('active','paused')
        AND j.model_resource_id IS NOT NULL AND j.model_name IS NOT NULL
      GROUP BY j.model_resource_id, j.model_name ORDER BY MIN(j.rowid)`).all(taskId, executorId) as
      Array<{ resourceId: string; modelName: string; binding: string }>;
    return rows.map(({ binding, ...model }) => ({ ...model, ...JSON.parse(binding) as Binding }));
  }

  modelReferences(resourceId: string) {
    return this.db.prepare(`SELECT DISTINCT j.task_id AS taskId, t.status AS taskStatus
      FROM engineering_jobs j JOIN tasks t USING(task_id) WHERE j.model_resource_id=? AND ${localAssignment}
      AND (t.status IN ('active','paused') OR j.status='running') ORDER BY j.task_id`)
      .all(resourceId) as Array<{ taskId: string; taskStatus: TaskStatus }>;
  }
  find(id: string) {
    const row = this.db.prepare("SELECT " + projection + " FROM engineering_jobs WHERE job_id=?").get(id);
    return row ? decode(row) : undefined;
  }
  byDispatch(roleId: string, dispatchKey: string) {
    const row = this.db.prepare("SELECT " + projection + " FROM engineering_jobs WHERE role_id=? AND dispatch_key=? AND work_dir<>''")
      .get(roleId, dispatchKey);
    return row ? decode(row) : undefined;
  }
  listRunning() {
    return this.db.prepare("SELECT " + projection + " FROM engineering_jobs WHERE status='running' ORDER BY started_at, job_id").all().map(decode);
  }
  listRecent(limit = 20) {
    return this.db.prepare("SELECT " + projection +
      " FROM engineering_jobs ORDER BY started_at DESC, job_id DESC LIMIT ?").all(limit).map(decode);
  }
  /** 按冻结内容追溯输入，覆盖同摘要的并行分支；无关的新稿不继承检查项。 */
  verificationFor(job: EngineeringJob): EngineeringVerification {
    if (!job.outputDigest || !job.workDir || job.status !== "completed") return "unknown";
    const rows = this.db.prepare(`WITH RECURSIVE rounds AS (
        SELECT input_digest, output_digest, verification, checks_json, check_sequence FROM engineering_jobs
        WHERE role_id=? AND task_id=? AND ext_id=? AND work_dir<>'' AND status='completed' AND output_digest IS NOT NULL
      ), versions(digest) AS (
        SELECT ? UNION SELECT r.input_digest FROM rounds r JOIN versions v ON r.output_digest=v.digest
        WHERE r.input_digest IS NOT NULL
      )
      SELECT output_digest AS digest, checks_json AS checks, verification
      FROM rounds JOIN versions ON output_digest=versions.digest ORDER BY check_sequence`)
      .all(job.roleId, job.taskId, job.extId, job.outputDigest) as
      Array<{ digest: string; checks: string | null; verification: EngineeringVerification }>;
    const items = new Map<string, EngineeringCheck["state"]>();
    let stale = false, legacyPassed = false, legacyRetest = false;
    for (const row of rows) {
      if (row.checks === null) {
        // 旧库没有逐项证据，不能凭某个新测试推断此前失败的项目已经通过。
        if (row.verification === "failed" && row.digest === job.outputDigest) return "failed";
        if (row.verification === "passed") {
          if (row.digest === job.outputDigest) legacyPassed = true;
          else legacyRetest = true;
        } else if (row.verification !== "not_run") stale = true;
        continue;
      }
      for (const check of JSON.parse(row.checks) as EngineeringCheck[]) {
        // 测试可读取整个草稿。祖先版本只提供检查清单，只有当前版本能更新结果。
        if (row.digest === job.outputDigest) {
          items.set(check.key, check.state === "passed" && check.environment !== testEnvironment ? "unknown" : check.state);
        } else if (!items.has(check.key)) items.set(check.key, "unknown");
      }
    }
    const states = new Set(items.values());
    if (states.has("failed")) return "failed";
    if (stale || states.has("unknown")) return "unknown";
    if (items.size || legacyPassed) return "passed";
    return legacyRetest ? "unknown" : "not_run";
  }
  // 首份已核验结果独立提交。即便后面的唤醒事务回滚，重投或重启也只能使用原结果。
  commitResult(id: string, result: EngineeringResult) {
    this.db.prepare(`INSERT INTO engineering_pending_results(job_id,result_json)
      SELECT job_id, ? FROM engineering_jobs WHERE job_id=? AND status='running'
      ON CONFLICT(job_id) DO NOTHING`).run(JSON.stringify(result), id);
    return this.recoverResult(id, result.finishedAt);
  }
  recoverResult(id: string, now: string) {
    return this.db.transaction(() => {
      const json = this.db.prepare("SELECT result_json FROM engineering_pending_results WHERE job_id=?").pluck().get(id);
      if (typeof json !== "string") return this.settle(id, "interrupted_unknown", "宿主重新启动，工程结果待核查", now);
      const result = JSON.parse(json) as EngineeringResult;
      const changed = this.settle(id, result.status, result.summary, result.finishedAt, result);
      this.db.prepare("DELETE FROM engineering_pending_results WHERE job_id=?").run(id);
      return changed;
    })();
  }
  settle(id: string, state: EngineeringTerminal, summary: string, finishedAt: string,
    evidence: Partial<Pick<EngineeringJob, "outputDigest" | "verification">> & { checks?: EngineeringCheck[] } = {}) {
    return this.db.transaction(() => {
      const raw = evidence.verification ?? (state === "interrupted_unknown" ? "unknown" : "not_run");
      const checks = evidence.checks ?? [];
      const states = new Set(checks.map(check => check.state));
      const aggregate = states.has("failed") ? "failed" : states.has("unknown") ? "unknown" : checks.length ? "passed" : "not_run";
      const consistent = raw === aggregate && new Set(checks.map(check => check.key)).size === checks.length;
      // 同毫秒可有多轮结束，独立记录结算顺序；不把继承的结果写成新检查。
      const changed = this.db.prepare(`UPDATE engineering_jobs SET status=?, summary=?, finished_at=?, output_digest=?, verification=?,
        checks_json=?, check_sequence=(SELECT COALESCE(MAX(j.check_sequence),0)+1 FROM engineering_jobs j WHERE j.task_id=engineering_jobs.task_id)
        WHERE job_id=? AND status='running'`).run(state, summary.slice(0, 1200), finishedAt, evidence.outputDigest ?? null,
          consistent || raw === "failed" ? raw : "unknown", consistent ? JSON.stringify(checks) : null, id).changes;
      if (changed && state === "completed" && evidence.outputDigest) {
        const verification = this.verificationFor(this.find(id)!);
        this.db.prepare("UPDATE engineering_jobs SET verification=? WHERE job_id=?").run(verification, id);
      }
      // 工程可能早于前台回复结算，active 也要留回执。父任务已结束则只保留工程事实。
      if (changed) this.db.prepare(`INSERT INTO engineering_wakes(wake_id,job_id)
        SELECT ?,j.job_id FROM engineering_jobs j JOIN tasks t USING(task_id)
        WHERE j.job_id=? AND j.role_id=t.role_id AND t.status IN ('active','paused')`).run("pi:" + id, id);
      return changed > 0;
    })();
  }
  /** 与父任务终态同事务调用。启动时不传任务号，清理旧版本遗留的待领取项。 */
  discardTerminalWakes(taskId?: string) {
    this.db.prepare(`DELETE FROM engineering_wakes WHERE execution_id IS NULL AND job_id IN (
      SELECT j.job_id FROM engineering_jobs j JOIN tasks t USING(task_id)
      WHERE t.status IN ('failed','completed') ${taskId === undefined ? "" : "AND j.task_id=?"}
    )`).run(...(taskId === undefined ? [] : [taskId]));
  }
  hasLocalTask(taskId: string) {
    return !!this.db.prepare("SELECT 1 FROM engineering_jobs WHERE task_id=? AND work_dir<>'' LIMIT 1").get(taskId);
  }
  awaiting(taskId: string) {
    return !!this.db.prepare(`SELECT 1 FROM engineering_jobs j LEFT JOIN engineering_wakes w USING(job_id)
      WHERE task_id=? AND (j.status='running' OR (w.wake_id IS NOT NULL AND w.execution_id IS NULL)) LIMIT 1`).get(taskId);
  }
  running(taskId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM engineering_jobs WHERE task_id=? AND status='running' LIMIT 1").get(taskId);
  }
  nextDelivery() {
    return this.db.prepare(`SELECT j.task_id AS taskId, j.window_id AS windowId
      FROM engineering_wakes w JOIN engineering_jobs j USING(job_id) JOIN tasks t ON t.task_id=j.task_id
      WHERE w.execution_id IS NULL AND t.status='paused' AND t.wait_reason=? AND j.window_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM engineering_jobs pending WHERE pending.task_id=t.task_id AND pending.status='running')
      ORDER BY j.finished_at, w.rowid LIMIT 1`).get(engineeringWait) as { taskId: string; windowId: string } | undefined;
  }
  claim(taskId: string, executionId: string) {
    // 领取也核对角色、执行和来源，不能只靠调度器此前读过的任务号。
    return this.db.prepare(`UPDATE engineering_wakes SET execution_id=@executionId WHERE execution_id IS NULL
      AND job_id IN (
        SELECT j.job_id FROM engineering_jobs j JOIN tasks t USING(task_id)
        JOIN executions x ON x.execution_id=@executionId AND x.role_id=j.role_id
        WHERE j.task_id=@taskId AND t.role_id=j.role_id AND t.status IN ('active','paused')
          AND x.window_id IS j.window_id AND x.status='running'
          AND (t.initiator_execution_id IS NULL OR EXISTS (
            SELECT 1 FROM execution_tasks et WHERE et.execution_id=x.execution_id AND et.task_id=t.task_id
            AND et.relation IN ('initiates','continues')))
          AND (j.window_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM executions origin WHERE origin.execution_id=t.initiator_execution_id AND origin.room_id=x.room_id))
      )
      AND NOT EXISTS (SELECT 1 FROM engineering_jobs WHERE task_id=@taskId AND status='running')`)
      .run({ executionId, taskId }).changes;
  }
  receipts(taskId: string, executionId: string) {
    return this.db.prepare(`SELECT job_id AS jobId, ext_id AS extId, title, j.status, summary, j.executor_id AS executorId,
      j.parent_job_id AS parentJobId, j.review_job_id AS reviewJobId, j.purpose, j.verification, j.continuation_mode AS continuationMode,
      j.input_digest AS inputDigest, j.output_digest AS outputDigest
      FROM engineering_jobs j JOIN engineering_wakes w USING(job_id) JOIN executions e ON e.execution_id=w.execution_id
      WHERE j.task_id=? AND (w.execution_id=? OR e.status IN ('paused','superseded','failed'))
      ORDER BY finished_at, job_id`).all(taskId, executionId);
  }
}
