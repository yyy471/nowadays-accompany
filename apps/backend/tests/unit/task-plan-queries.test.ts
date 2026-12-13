import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { taskPlanSchema } from "../../src/domain/task-plan.js";
import { BUSINESS_SCHEMA_VERSION, openBusinessDatabase } from "../../src/storage/core/schema.js";
import {
  bindTaskStep, createTaskPlan, finishReview, getTaskPlan, pendingTaskRequirement,
  reviewedDelivery, startReview, TASK_PLAN_SCHEMA_SQL,
} from "../../src/storage/conversation/task-plans.js";

function fixture() {
  const statements: string[] = [];
  const db = new Database(":memory:", { verbose: sql => statements.push(String(sql)) });
  db.exec(`
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE executions(execution_id TEXT PRIMARY KEY);
    CREATE TABLE execution_tasks(task_id TEXT, execution_id TEXT, PRIMARY KEY(execution_id,task_id));
    CREATE INDEX idx_execution_tasks_task ON execution_tasks(task_id,execution_id);
    CREATE TABLE execution_stream_events(stream_event_id INTEGER PRIMARY KEY, execution_id TEXT, event_type TEXT, payload_json TEXT);
    CREATE INDEX idx_execution_stream_execution ON execution_stream_events(execution_id,stream_event_id);
    CREATE TABLE tool_calls(tool_call_id TEXT PRIMARY KEY, task_id TEXT, execution_id TEXT, step_key TEXT, status TEXT,
      UNIQUE(execution_id,step_key));
    CREATE TABLE tool_results(tool_call_id TEXT PRIMARY KEY, status TEXT, adapted_result_json TEXT, reconciled_by_call_id TEXT);
    INSERT INTO tasks VALUES ('t','active'),('other','active');
    INSERT INTO executions VALUES ('x'),('y'),('z');
    INSERT INTO execution_tasks VALUES ('t','x'),('t','y'),('other','z');
    ${TASK_PLAN_SCHEMA_SQL}`);
  const event = db.prepare("INSERT INTO execution_stream_events(execution_id,event_type,payload_json) VALUES (?,?,?)");
  const save = (execution: string, key: string, status: string | undefined, ok = true, taskId = "t") =>
    event.run(execution, status ? "tool_result_saved" : "tool_started", JSON.stringify({
      taskId, internalStepKey: key, status, outcome: { adaptedResult: { ok } },
    }));
  return { db, statements, save };
}

for (const kind of ["internal", "external"]) {
  test(`1、8、16 步的计划读取和待办核验使用固定查询次数 · ${kind}`, t => {
    for (const count of [1, 8, 16]) {
      const { db, statements, save } = fixture();
      t.after(() => db.close());
      const steps = Array.from({ length: count }, (_, i) =>
        ({ key: "k" + i, goal: "核查", check: "result", tool: "read_fixture", expected: { ok: true } }));
      createTaskPlan(db, "t", taskPlanSchema.parse({ action: "plan", mode: "planned", steps }));
      statements.length = 0;
      assert.equal(getTaskPlan(db, "t")?.current?.key, "k0");
      assert.equal(statements.length, 2);
      for (const [i, step] of steps.entries()) {
        const receiptKey = "r" + i;
        const call = { taskId: "t", executionId: "x", receiptKey, name: step.tool, args: {},
          kinds: ["result"], internal: kind === "internal", readOnly: true };
        assert.equal(bindTaskStep(db, call), null);
        if (call.internal) save("x", receiptKey, "success");
        else {
          db.prepare("INSERT INTO tool_calls VALUES (?,'t','x',?,'success')").run("call" + i, receiptKey);
          db.prepare("INSERT INTO tool_results VALUES (?,'success',?,NULL)").run("call" + i, '{"ok":true}');
        }
        assert.equal(bindTaskStep(db, call), null);
      }
      assert.equal(db.prepare("SELECT count(*) FROM task_step_attempts").pluck().get(), count);
      statements.length = 0;
      const plan = getTaskPlan(db,"t")!;
      assert.equal(plan.verified, true);
      assert.deepEqual(plan.steps.map(step => step.receipt), steps.map((_, i) => (kind === "internal" ? "r" : "call") + i));
      assert.equal(statements.length, 3);
      statements.length = 0;
      assert.equal(pendingTaskRequirement(db, "t"), null);
      assert.equal(statements.length, 4);
      const executionPlan = [...statements].flatMap(sql => db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[])
        .map(row => row.detail).join("\n");
      assert.doesNotMatch(executionPlan, /CORRELATED|SCAN (?:execution_stream_events|tool_calls|task_step_attempts|e|c)\b/);
      assert.match(executionPlan, /SEARCH task_step_attempts USING COVERING INDEX/);
      assert.match(executionPlan, /SEARCH t USING COVERING INDEX idx_execution_tasks_task/);
      assert.match(executionPlan, /SEARCH e USING INDEX idx_execution_stream_execution/);
      if (kind === "internal") assert.match(executionPlan, /SEARCH execution_stream_events USING INDEX idx_execution_stream_execution/);
      else assert.match(executionPlan, /SEARCH c USING INDEX .*execution_id=\? AND step_key=\?/);
    }
  });
}

test("新库及 V56 升级均按任务反查执行，V57 校验拒绝同名逆序索引", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-task-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "business.sqlite");
  const explain = (db: Database.Database) => (db.prepare(
    "EXPLAIN QUERY PLAN SELECT execution_id FROM execution_tasks WHERE task_id=?",
  ).get("t") as { detail: string }).detail;
  const fresh = openBusinessDatabase(file).db;
  try {
    assert.match(explain(fresh), /SEARCH execution_tasks USING COVERING INDEX idx_execution_tasks_task/);
    fresh.exec(`DROP INDEX idx_execution_tasks_task;
      ALTER TABLE engineering_jobs DROP COLUMN checks_json;
      ALTER TABLE engineering_jobs DROP COLUMN check_sequence;
      PRAGMA user_version=56;`);
    assert.match(explain(fresh), /SCAN execution_tasks/);
  } finally { fresh.close(); }
  const upgraded = openBusinessDatabase(file, { create: false }).db;
  try {
    assert.equal(upgraded.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
    assert.match(explain(upgraded), /SEARCH execution_tasks USING COVERING INDEX idx_execution_tasks_task/);
    assert.deepEqual(upgraded.prepare("SELECT name FROM pragma_table_info('engineering_jobs') WHERE name LIKE 'check%' ORDER BY name")
      .pluck().all(), ["check_sequence", "checks_json"]);
    upgraded.exec(`DROP INDEX idx_execution_tasks_task;
      CREATE INDEX idx_execution_tasks_task ON execution_tasks(execution_id,task_id);`);
  } finally { upgraded.close(); }
  assert.throws(() => openBusinessDatabase(file), /SCHEMA_INDEX_INVALID:idx_execution_tasks_task/);
});

test("旧计划回放按最近尝试和执行归属取证，补录后重读，并仅交付最终签审正文", t => {
  const { db, statements, save } = fixture();
  t.after(() => db.close());
  const steps = ["first", "second", "external"].map(key =>
    ({ key, goal: "核查", check: "result", tool: "read_fixture", expected: { ok: true } }));
  const plan = taskPlanSchema.parse({ action: "plan", mode: "reviewed", delivery: "text",
    steps: [...steps, { key: "review", goal: "验稿", check: "review" }] });
  // 直接写入历史行，防止测试依赖本版本的写入顺序或进程内对象。
  db.prepare("INSERT INTO task_plans VALUES ('t',?,'old')").run(JSON.stringify(plan));
  db.exec(`
    INSERT INTO task_step_attempts(task_id,step_key,attempt,execution_id,receipt_key,kind,digest,created_at) VALUES
      ('t','first',2,'x','same','internal','new','old'), ('t','first',1,'x','prior','internal','old','old'),
      ('t','second',1,'y','same','internal','second','old'), ('t','external',1,'y','check','external','third','old');
    INSERT INTO tool_calls VALUES ('real','t','y','check','unknown'),('wrong','other','z','check','success'),
      ('verified','t','x','read','success');
    INSERT INTO tool_results VALUES ('real','unknown','{"ok":false}',NULL),('wrong','success','{"ok":true}',NULL),
      ('verified','success','{"ok":true}',NULL);`);
  save("x","prior","success");
  const read = () => getTaskPlan(db,"t")!;
  assert.equal(read().current?.status, "pending", "较早的成功回执不能替代最新尝试缺失的回执");
  save("x","same","failed");
  save("y","same",undefined);
  save("y","same","success",true,"other");
  save("z","same","success");
  assert.deepEqual(read().steps.map(s => s.status), ["failed","running","unknown","pending"]);
  assert.equal(read().current?.digest,"new");
  save("x","same","success",false);
  save("y","same","success");
  assert.equal(read().current?.status, "mismatch");
  save("x","same","success");
  assert.equal(read().current?.receipt,"real");
  db.exec(`UPDATE tool_calls SET status='success' WHERE tool_call_id='real';
    UPDATE tool_results SET status='success',reconciled_by_call_id='wrong' WHERE tool_call_id='real'`);
  assert.equal(read().current?.status, "mismatch");
  db.exec("UPDATE tool_results SET reconciled_by_call_id='verified' WHERE tool_call_id='real'");
  assert.equal(read().current?.key, "review");
  startReview(db, "t", "x", "review", "draft", "旧稿", undefined);
  finishReview(db, "t", "review", "draft", { decision: "revise", feedback: "退修" });
  assert.equal(startReview(db, "t", "x", "review", "repeat", "旧稿", undefined).cached?.decision, "revise");
  startReview(db, "t", "y", "review", "final", "签审原文", undefined);
  assert.equal(reviewedDelivery(db, "t"), null);
  finishReview(db, "t", "review", "final", { decision: "pass", feedback: "核对完毕" });
  assert.equal(reviewedDelivery(db, "t"), "签审原文");
  assert.doesNotMatch(JSON.stringify(read()), /签审原文|旧稿/);
  const reopened = new Database(db.serialize());
  try {
    assert.deepEqual(getTaskPlan(reopened, "t"), read());
    assert.equal(reviewedDelivery(reopened, "t"), "签审原文");
  } finally { reopened.close(); }
  statements.length = 0;
  assert.equal(pendingTaskRequirement(db, "t"), null);
  assert.equal(statements.length, 6);
  db.exec("UPDATE task_step_attempts SET candidate=NULL WHERE receipt_key='final'");
  assert.match(pendingTaskRequirement(db, "t")!, /缺少本次签审/);
});

test("跨执行的专项复核按事件倒序核对，只认同任务同目标且覆盖原检查范围的回执", t => {
  const { db } = fixture();
  t.after(() => db.close());
  const write = db.prepare("INSERT INTO execution_stream_events(execution_id,event_type,payload_json) VALUES (?,'tool_result_saved',?)");
  const report = (execution: string, subject: string, level: number, passed: boolean, taskId = "t") =>
    write.run(execution, JSON.stringify({ taskId, internalStepKey: "verify", outcome: { verification: { subject, level, passed } } }));
  report("x", "正文", 2, false);
  report("y", "正文", 1, true);
  report("y", "标题", 2, true);
  report("z", "正文", 2, true);
  report("x", "正文", 2, true, "other");
  assert.match(pendingTaskRequirement(db, "t")!, /正文/);
  report("y", "正文", 2, true);
  assert.equal(pendingTaskRequirement(db, "t"), null);
});
