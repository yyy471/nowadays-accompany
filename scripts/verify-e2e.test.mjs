import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConfigSession } from "../apps/desktop/tests/helpers/config-session.cjs";
import { prepareLaunch, selectSuite } from "../apps/desktop/tests/helpers/run-e2e.cjs";

function scratch(t) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nowadays-e2e-"));
  t.after(() => tmp.remove());
  return tmp.path;
}

test("失败复跑限定运行编号和原始精确名称，保留同脚本模式，拒绝损坏或不稳定的报告", t => {
  const root = scratch(t), run = "e2e-2026-12-14T00-00-00-000Z-1234abcd";
  const dir = path.join(root, run);
  fs.mkdirSync(dir);
  const first = "relations-review-234.e2e.cjs#base", second = "relations-review-234.e2e.cjs#focus";
  const results = [{ name: second, passed: false }, { name: "settings-workspace.e2e.cjs", passed: true }, { name: first, passed: false }];
  const report = { kind: "desktop_e2e", startedAt: "2026-12-14T00:00:00.000Z", finishedAt: "2026-12-14T00:01:00.000Z",
    passed: false, entryStable: true, partial: true, complete: false, expectedSuiteSize: 37, selected: 3, results };
  const write = patch => fs.writeFileSync(path.join(dir, "gates.json"), JSON.stringify({ ...report, ...patch }));
  write({});
  const select = (...args) => selectSuite(["--failed", run, ...args], root);
  assert.deepEqual(select().selected, [first, second]);
  assert.equal(selectSuite(["--failed=" + run], root).retryOf, run);
  assert.throws(() => select("--filter", "settings"), /E2E_FAILED_WITH_FILTER/);
  assert.throws(() => select("--failed", run), /E2E_FAILED_RUN_DUPLICATE/);
  assert.throws(() => selectSuite(["--failed", "../" + run], root), /E2E_FAILED_RUN_INVALID/);
  assert.throws(() => selectSuite(["--failed"], root), /E2E_FAILED_RUN_REQUIRED/);
  write({ partial: false, complete: true, expectedSuiteSize: 3 });
  assert.deepEqual(select().selected, [first, second]);
  for (const patch of [{ finishedAt: null }, { finishedAt: "invalid" }, { finishedAt: "2026-01-01" }, { entryStable: "false" },
    { partial: false }, { complete: true }, { expectedSuiteSize: 2 }, { partial: false, complete: true },
    { selected: 5 }, { results: [results[0], results[0], results[1]] },
    { selected: 1, results: [{ name: "relations-review-234", passed: false }] }, { entryStable: false }]) {
    write(patch);
    assert.throws(() => select(), /E2E_FAILED_/);
  }
  write({ passed: true, selected: 1, results: [results[1]] });
  assert.throws(() => select(), /E2E_NO_FAILED_CASES/);
});

test("冷启动结束计时即可并发，原进程只运行一次，提前失败不会阻断其他项", async () => {
  const boot = "boot-window-intent.e2e.cjs", other = "group-rooms.e2e.cjs";
  const calls = [], done = Promise.withResolvers();
  let measured;
  const start = (name, dir, signal) => {
    calls.push(name);
    if (name !== boot) return Promise.resolve({ passed: true });
    measured = signal;
    return done.promise;
  };
  assert.equal(await prepareLaunch([other], "", start), start);
  const ready = prepareLaunch([boot, other], "", start);
  assert.deepEqual(calls, [boot]);
  measured();
  const launch = await ready;
  assert.equal(launch(boot, ""), done.promise);
  assert.ok((await launch(other, "")).passed);
  done.resolve({ passed: false });
  assert.deepEqual(calls, [boot, other]);
  const early = await prepareLaunch([boot, other], "", start);
  assert.equal((await early(boot, "")).passed, false);
  assert.ok((await early(other, "")).passed);
});

function fakeWindow() {
  const calls = [];
  const ws = {
    readyState: 1,
    send(data) {
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (method === "no-response") return;
      const result = method === "Page.captureScreenshot" ? { data: Buffer.from("sample").toString("base64") } :
        { result: { value: params.expression?.includes("windowState") ? { visibility: "visible" } : true } };
      queueMicrotask(() => ws.onmessage({ data: JSON.stringify({ id, result }) }));
    },
  };
  queueMicrotask(() => ws.onopen());
  return { calls, ws };
}

test("连接先准备前台窗口，命令无响应和连接断开都能释放等待，弹窗和页面异常保留", async () => {
  const { calls, ws } = fakeWindow();
  const session = createConfigSession();
  await session.connect(ws, { watchDialogs: true });
  assert.deepEqual(calls.map(c => c.method), ["Page.enable", "Runtime.enable", "Emulation.setFocusEmulationEnabled",
    "Emulation.setDeviceMetricsOverride", "Runtime.evaluate"]);
  assert.match(calls.at(-1).params.expression, /document.hasFocus/);
  ws.onmessage({ data: JSON.stringify({ method: "Runtime.exceptionThrown", params: { exceptionDetails: { text: "异常" } } }) });
  ws.onmessage({ data: JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "alert", message: "确认" } }) });
  assert.deepEqual(session.errors, ["异常", "未预期的本机确认：alert 确认"]);
  assert.equal(calls.at(-1).params.accept, false);
  await assert.rejects(session.cmd("no-response", {}, 10), /E2E_CDP_TIMEOUT/);
  const job = session.cmd("no-response");
  ws.readyState = 3;
  ws.onclose();
  await assert.rejects(job, /E2E_CDP_CLOSED/);
  await assert.rejects(session.until(() => session.ev("true")), /E2E_CDP_CLOSED/);
});

test("卡住的条件有截止时间，断言失败不重试，失败状态与截图落在各自目录", async t => {
  const root = scratch(t);
  const session = createConfigSession();
  await session.connect(fakeWindow().ws);
  let attempts = 0;
  await assert.rejects(session.until(() => { attempts++; assert.fail("原断言"); }), /原断言/);
  assert.equal(attempts, 1);
  await assert.rejects(session.until(() => new Promise(() => {}), "测试挂起", 15), /E2E_WAIT_TIMEOUT.*测试挂起/);
  await session.recordFailure(Error("原错误"), root);
  const dir = path.join(root, "failures", path.basename(process.argv[1]));
  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json")));
  assert.equal(state.phase, "测试挂起");
  assert.equal(state.page.visibility, "visible");
  assert.equal(fs.readFileSync(path.join(dir, state.screenshot), "utf8"), "sample");
});
