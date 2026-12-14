import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArgs } from "./verify-plan.mjs";
import { formatHistory, makeReport, reviewHistory, saveReport, stepReader, testReader } from "./verify-report.mjs";

function scratch(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nowadays-metrics-"));
  t.after(() => temp.remove());
  return temp.path;
}

function collect(...lines) {
  const reader = testReader();
  lines.forEach(reader.line);
  return reader.finish();
}

test("只统计用例，排除套件、失败重印、堆栈和未收齐结果，保留同名提示", () => {
  const metrics = collect("▶ 套件", "  ✔ 第一项 (1.2ms)", "  ✖ 第二项 (55.5ms)", "✖ 套件 (75ms)",
    "ℹ tests 2", "ℹ pass 1", "ℹ fail 1", "✖ failing tests:", "✖ 第二项 (55.5ms)", " Error: sensitive-example");
  assert.equal(metrics.observed, 2);
  assert.deepEqual(metrics.failed, ["第二项"]);
  assert.equal(metrics.slow[0].ms, 56);
  assert.ok(metrics.caseSet);
  assert.doesNotMatch(JSON.stringify(metrics), /sensitive-example/);
  const duplicate = collect("✔ A (2ms)", "✔ A (3ms)", "ℹ tests 2", "ℹ pass 2", "ℹ fail 0");
  assert.deepEqual(duplicate.repeated, ["A"]);
  assert.equal(collect("✔ A (2ms)", "ℹ tests 2", "ℹ pass 2", "ℹ fail 0").caseSet, undefined);
  const tap = collect("ok 1 - 第一项", "  ---", "  duration_ms: 12.1", "not ok 2 - 第二项", "  duration_ms: 7",
    "# tests 2", "# pass 1", "# fail 1");
  assert.equal(tap.caseSet, metrics.caseSet);
  assert.deepEqual(tap.failed, metrics.failed);
});

test("报告跟随本轮运行编号，保留定向复跑来源，拒绝越界、缺失和损坏的子报告", t => {
  const root = scratch(t), id = "e2e-2026-12-14T01-00-00-000Z-1234abcd";
  const dir = path.join(root, "test-results", "desktop-e2e", id);
  fs.mkdirSync(dir, { recursive: true });
  const event = runDirectory => JSON.stringify({ event: "e2e_started", runDirectory });
  const reader = stepReader("desktop-e2e", root);
  reader.line(event(path.join(root, id)));
  assert.ok(reader.finish().missingReport);
  reader.line(event(dir));
  reader.line(event(dir.slice(0, -1) + "0"));
  assert.ok(reader.finish().missingReport);
  const file = path.join(dir, "gates.json");
  fs.writeFileSync(file, "{");
  assert.ok(reader.finish().missingReport);
  fs.writeFileSync(file, JSON.stringify({ partial: true, complete: false, retryOf: "original", selected: 1,
    results: [{ name: "example#focus", passed: true, ms: 20, error: "private-debug-log" }] }));
  const summary = reader.finish();
  assert.equal(summary.report, "test-results/desktop-e2e/" + id + "/gates.json");
  assert.equal(summary.retryOf, "original");
  assert.equal(summary.complete, false);
  assert.doesNotMatch(JSON.stringify(summary), /private-debug-log/);
});

test("前置失败保留未执行项和选测原因，报告读取不新建目录，跳过损坏记录", t => {
  const root = scratch(t);
  assert.match(formatHistory(reviewHistory(root)), /暂无可用记录/);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.throws(() => parseArgs(["report", "--plan"]), /VERIFY_REPORT_ARGUMENT_INVALID/);
  const plan = { mode: "gate", scope: "门禁", steps: [
    { id: "renderer-build", reason: "构建" }, { id: "desktop-e2e", tests: ["abc"], reason: "窗口验证" },
  ] };
  const run = makeReport({ plan, options: { files: ["README.md", "apps/backend/secrets/hidden"] },
    results: [{ id: "renderer-build", passed: false, ms: 900 }], started: 0, finished: 1000 });
  assert.equal(run.passed, false);
  assert.equal(run.wallMs, 1000);
  assert.equal(run.totalMs, 900);
  assert.deepEqual(run.selection.files, ["README.md"]);
  assert.deepEqual(run.steps.map(s => s.status), ["failed", "skipped"]);
  const file = saveReport(run, root);
  fs.writeFileSync(path.join(root, file.replace(/[\da-f]{8}\.json$/, "ffffffff.json").replace("1970-", "1971-")), "{");
  const history = reviewHistory(root);
  assert.equal(history.unreadable.length, 1);
  assert.match(formatHistory(history), /desktop-e2e +skipped.*窗口验证/);
});

test("波动只比较同一输入与清单，排除修改中、复跑、采样残缺和同名歧义", t => {
  const root = scratch(t);
  let time = 0;
  function store(passed, patch = {}, details = {}) {
    const step = { id: "desktop-e2e", status: passed ? "passed" : "failed", entryStable: true,
      caseSet: "set", tests: ["same"], repeated: [], failed: passed ? [] : ["same"], ...details };
    return saveReport({ schema: 1, scope: "完整离线门禁", mode: "gate", passed, finishedAt: new Date(++time).toISOString(),
      wallMs: 500, inputsStable: true, inputHash: "source", steps: [step], ...patch }, root);
  }
  const pass = store(true);
  store(false, { inputHash: "other" });
  store(false, { inputsStable: false });
  for (const details of [{ caseSet: undefined }, { caseSet: "other" }, { entryStable: false },
    { retryOf: "earlier" }, { repeated: ["same"] }, { tests: ["different"] }]) store(false, {}, details);
  assert.deepEqual(reviewHistory(root).mixed, []);
  const fail = store(false);
  assert.deepEqual(reviewHistory(root).mixed, [{ id: "desktop-e2e", name: "same", pass: path.basename(pass), fail: path.basename(fail) }]);
});
