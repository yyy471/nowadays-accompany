import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AppError } from "../../domain/errors.js";
import { matchesFields, type TaskPlan, type TaskReview, type TaskStep } from "../../domain/task-plan.js";

export const TASK_PLAN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_plans (
  task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_step_attempts (
  task_id TEXT NOT NULL REFERENCES task_plans(task_id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  receipt_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('internal','external','review')),
  digest TEXT NOT NULL,
  candidate TEXT,
  review_json TEXT CHECK(review_json IS NULL OR json_valid(review_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,step_key,attempt),
  UNIQUE(execution_id,receipt_key)
);`;

type Attempt = {
  task_id: string; step_key: string; attempt: number; execution_id: string; receipt_key: string;
  kind: "internal" | "external" | "review"; digest: string; review_json: string | null;
};
type Proof = { status: string; result: string | null; ref: string };
const issue = (message: string) => new AppError(409, "TASK_PLAN_CONFLICT", message);
export const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

function active(db: Database.Database, taskId: string) {
  if (!db.prepare("SELECT 1 FROM tasks WHERE task_id=? AND status='active'").get(taskId))
    throw issue("任务已暂停或结束");
}

/** 仅在本次读取中使用。按任务主键前缀分组，不读取历史候选正文。 */
function latestAttempts(db: Database.Database, taskId: string) {
  const rows = db.prepare(`WITH newest AS (
      SELECT step_key, MAX(attempt) AS attempt FROM task_step_attempts WHERE task_id=? GROUP BY step_key
    )
    SELECT a.task_id,a.step_key,a.attempt,a.execution_id,a.receipt_key,a.kind,a.digest,a.review_json
    FROM newest n CROSS JOIN task_step_attempts a
    WHERE a.task_id=? AND a.step_key=n.step_key AND a.attempt=n.attempt`).all(taskId, taskId) as Attempt[];
  return new Map(rows.map(row => [row.step_key, row]));
}

/** 同一回执号可以在不同执行中出现，按执行和回执联合定位。 */
function proofs(db: Database.Database, taskId: string, attempts: Attempt[]) {
  const result = new Map<string, Proof>();
  const internal = attempts.filter(a => a.kind === "internal");
  if (internal.length) {
    const executions = [...new Set(internal.map(a => a.execution_id))];
    const steps = new Map(internal.map(a => [JSON.stringify([a.execution_id, a.receipt_key]), a.step_key]));
    // 先走执行索引，每个执行只扫描一次。按回执取最新事件后才解出结果正文。
    const rows = db.prepare(`WITH newest AS (
        SELECT MAX(stream_event_id) event_id FROM execution_stream_events
        WHERE execution_id IN (SELECT value FROM json_each(?))
          AND event_type IN ('tool_started','tool_result_saved') AND json_extract(payload_json,'$.taskId')=?
          AND json_extract(payload_json,'$.internalStepKey') IN (SELECT value FROM json_each(?))
        GROUP BY execution_id, json_extract(payload_json,'$.internalStepKey')
      )
      SELECT e.execution_id, coalesce(json_extract(e.payload_json,'$.status'),'running') status,
        json_quote(json_extract(e.payload_json,'$.outcome.adaptedResult')) result,
        json_extract(e.payload_json,'$.internalStepKey') ref
      FROM newest n CROSS JOIN execution_stream_events e WHERE e.stream_event_id=n.event_id`)
      .all(JSON.stringify(executions), taskId, JSON.stringify(internal.map(a => a.receipt_key))) as (Proof & { execution_id: string })[];
    for (const row of rows) {
      const key = steps.get(JSON.stringify([row.execution_id, row.ref]));
      if (key !== undefined) result.set(key, row);
    }
  }
  const external = attempts.filter(a => a.kind === "external");
  if (external.length) {
    // 由至多 16 份绑定按 (execution_id, step_key) 唯一索引查找。补录只认原任务的成功核查回执。
    const refs = external.map(a => [a.step_key, a.execution_id, a.receipt_key]);
    const rows = db.prepare(`SELECT json_extract(b.value,'$[0]') step_key, c.status, c.tool_call_id ref,
        CASE WHEN r.reconciled_by_call_id IS NULL THEN r.adapted_result_json ELSE v.adapted_result_json END result
      FROM json_each(?) b CROSS JOIN tool_calls c
      LEFT JOIN tool_results r ON r.tool_call_id=c.tool_call_id
      LEFT JOIN tool_calls checker ON checker.tool_call_id=r.reconciled_by_call_id AND checker.task_id=c.task_id
      LEFT JOIN tool_results v ON v.tool_call_id=checker.tool_call_id AND v.status='success'
      WHERE c.task_id=? AND c.execution_id=json_extract(b.value,'$[1]') AND c.step_key=json_extract(b.value,'$[2]')`)
      .all(JSON.stringify(refs), taskId) as (Proof & { step_key: string })[];
    for (const row of rows) result.set(row.step_key, row);
  }
  return result;
}

function latest(db: Database.Database, taskId: string, key: string) {
  return db.prepare(`SELECT task_id,step_key,attempt,execution_id,receipt_key,kind,digest,review_json
    FROM task_step_attempts WHERE task_id=? AND step_key=? ORDER BY attempt DESC LIMIT 1`)
    .get(taskId,key) as Attempt | undefined;
}

type StepView = TaskStep & {
  status: string; attempt?: number; digest?: string; review?: TaskReview | null; receipt?: string;
};

function assess(step: TaskStep, row: Attempt | undefined, saved: Proof | undefined): StepView {
  if (!row) return { ...step, status: "pending" };
  const info = { ...step, attempt: row.attempt, digest: row.digest };
  if (row.kind === "review") {
    const review = row.review_json ? JSON.parse(row.review_json) as TaskReview : null;
    return { ...info, status: review?.decision === "pass" ? "passed" : review?.decision ?? "pending", review };
  }
  if (!saved) return { ...info, status: "pending" };
  const status = saved.status !== "success" ? saved.status :
    matchesFields(saved.result == null ? null : JSON.parse(saved.result), step.expected) ? "passed" : "mismatch";
  return { ...info, status, receipt: saved.ref };
}

export function getTaskPlan(db: Database.Database, taskId: string) {
  const row = db.prepare("SELECT plan_json FROM task_plans WHERE task_id=?").get(taskId) as { plan_json: string } | undefined;
  if (!row) return null;
  const plan = JSON.parse(row.plan_json) as TaskPlan;
  const attempts = latestAttempts(db,taskId);
  const receipts = proofs(db, taskId, [...attempts.values()]);
  const steps = plan.steps.map(step => assess(step, attempts.get(step.key), receipts.get(step.key)));
  const current = steps.find(s => s.status !== "passed") ?? null;
  return { taskId, revision: 1, mode: plan.mode, delivery: plan.delivery, steps, current, verified: current === null };
}

export function pendingTaskRequirement(db: Database.Database, taskId: string): string | null {
  const plan = getTaskPlan(db,taskId);
  const next = plan?.current;
  if (next) return `步骤 ${next.key} 尚未验收（${next.status}），请通过 task_control inspect 核查`;
  if (plan?.delivery === "text" && !signedCandidate(db,plan)) return "缺少本次签审的正文，请重新送审";
  // 专项复核沿用内部回执。由近及远，只承认同一目标上覆盖原检查范围的后续通过。
  const checked = new Map<string, number>();
  const rows = db.prepare(`SELECT json_extract(e.payload_json,'$.outcome.verification') AS report
    FROM execution_tasks t CROSS JOIN execution_stream_events e USING(execution_id)
    WHERE t.task_id=? AND e.event_type='tool_result_saved'
      AND json_extract(e.payload_json,'$.taskId')=? AND json_extract(e.payload_json,'$.internalStepKey') IS NOT NULL
      AND json_type(e.payload_json,'$.outcome.verification')='object'
    ORDER BY e.stream_event_id DESC`).iterate(taskId,taskId) as Iterable<{ report: string }>;
  for (const row of rows) {
    const { subject, level, passed } = JSON.parse(row.report) as { subject: string; level: number; passed: boolean };
    if ((checked.get(subject) ?? 0) >= level) continue;
    if (!passed) return `${subject} 尚未通过复核，请按此前意见修订后再检查`;
    checked.set(subject,level);
  }
  return null;
}

export function requiresReviewedDelivery(db: Database.Database, taskId: string): boolean {
  return !!db.prepare("SELECT 1 FROM task_plans WHERE task_id=? AND json_extract(plan_json,'$.delivery')='text'").get(taskId);
}

/** 只取本任务最后一步的实际签审快照，模型随后复述的正文不具备签审效力。 */
export function reviewedDelivery(db: Database.Database, taskId: string): string | null {
  if (!requiresReviewedDelivery(db,taskId)) return null;
  const plan = getTaskPlan(db,taskId);
  return plan ? signedCandidate(db,plan) : null;
}

function signedCandidate(db: Database.Database, plan: NonNullable<ReturnType<typeof getTaskPlan>>) {
  const final = plan.steps.at(-1);
  if (!plan.verified || final?.check !== "review") return null;
  const row = db.prepare(`SELECT candidate FROM task_step_attempts WHERE task_id=? AND step_key=?
    AND kind='review' AND attempt=?`).get(plan.taskId,final.key,final.attempt) as { candidate: string | null } | undefined;
  return row?.candidate ?? null;
}

export function createTaskPlan(db: Database.Database, taskId: string, plan: TaskPlan) {
  active(db,taskId);
  // 同一委托只有一份验收约定。重复登记原计划幂等，不能改写或缩短要求来绕过验收。
  const json = JSON.stringify(plan);
  db.prepare("INSERT INTO task_plans VALUES(?,?,?) ON CONFLICT(task_id) DO NOTHING")
    .run(taskId,json,new Date().toISOString());
  const stored = db.prepare("SELECT plan_json FROM task_plans WHERE task_id=?").pluck().get(taskId) as string;
  if (stored !== json && !isDeepStrictEqual(JSON.parse(stored),JSON.parse(json)))
    throw issue("本任务已有计划，请先 inspect，保留既有验收条件");
  return getTaskPlan(db,taskId)!;
}

function record(db: Database.Database, taskId: string, step: string, executionId: string,
  receipt: string, kind: Attempt["kind"], digest: string, candidate: string | null) {
  const attempt = (latest(db,taskId,step)?.attempt ?? 0) + 1;
  db.prepare(`INSERT INTO task_step_attempts
    (task_id,step_key,attempt,execution_id,receipt_key,kind,digest,candidate,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(taskId,step,attempt,executionId,receipt,kind,digest,candidate,new Date().toISOString());
  return attempt;
}

/** 在实际调用前绑定当前步骤，不能让一份旧回执验收两个步骤。无计划时不改变调用。 */
export function bindTaskStep(db: Database.Database, input: {
  taskId: string; executionId: string; receiptKey: string; name: string; args: Record<string, unknown>;
  kinds: readonly string[]; internal: boolean; readOnly: boolean; delivers?: boolean;
}): string | null {
  const {taskId, executionId, receiptKey, name, args} = input;
  const plan = getTaskPlan(db,taskId);
  if (!plan) return null;
  if (input.delivers && plan.delivery === "text") return "此任务由宿主提交签审通过的正文，禁止另行发送";
  if (db.prepare("SELECT 1 FROM task_step_attempts WHERE task_id=? AND execution_id=? AND receipt_key=?")
    .get(taskId,executionId,receiptKey)) return null;
  const step = plan.current;
  if (!step || step.check === "review" || step.tool !== name || !matchesFields(args,step.target))
    return input.readOnly ? null : "当前操作与计划中的待验收步骤不匹配，请先 inspect";
  if (!input.kinds.includes(step.check)) return "此工具无法提供计划指定的验证方式";
  if (step.status === "running" || step.status === "unknown" || step.status === "mismatch" && !input.readOnly)
    return "已有在途或未核实操作，请先核查原回执，禁止重发";
  active(db,taskId);
  record(db,taskId,step.key,executionId,receiptKey,input.internal ? "internal" : "external",digestOf(JSON.stringify(args)),null);
  return null;
}

export function startReview(db: Database.Database, taskId: string, executionId: string, key: string,
  receiptKey: string, candidate: string, trial: string | undefined) {
  active(db,taskId);
  const plan = getTaskPlan(db,taskId);
  const step = plan?.steps.find(s => s.key === key && s.check === "review");
  if (!step) throw issue("需要已有计划中的独立复核步骤");
  const digest = digestOf(JSON.stringify([candidate,trial ?? null]));
  const last = latest(db,taskId,key);
  if (last?.digest === digest && last.review_json)
    return { digest, cached: JSON.parse(last.review_json) as TaskReview, goal: step.goal };
  if (plan?.current?.key !== key) throw issue("复核必须对应当前步骤，已通过的稿件不能直接替换");
  record(db,taskId,key,executionId,receiptKey,"review",digest,candidate);
  return { digest, cached: null, goal: step.goal };
}

export function finishReview(db: Database.Database, taskId: string, key: string, receipt: string, report: TaskReview) {
  active(db,taskId);
  const current = latest(db,taskId,key);
  if (current?.receipt_key !== receipt || current.review_json || getTaskPlan(db,taskId)?.current?.key !== key)
    throw issue("这次复核已经失效");
  db.prepare("UPDATE task_step_attempts SET review_json=? WHERE task_id=? AND step_key=? AND attempt=?")
    .run(JSON.stringify(report),taskId,key,current.attempt);
}

/** 只允许引用本任务已经向角色展示的成功回执，不读取原始响应或任意路径。 */
export function candidateFromReceipt(db: Database.Database, taskId: string, ref: string): string {
  const row = db.prepare(`SELECT r.adapted_result_json AS candidate FROM tool_calls c JOIN tool_results r USING(tool_call_id)
    WHERE c.task_id=? AND c.tool_call_id=? AND r.status='success'`).get(taskId,ref) as { candidate: string | null } | undefined;
  if (!row?.candidate) throw issue("找不到本任务已成功的工具回执");
  return row.candidate;
}
