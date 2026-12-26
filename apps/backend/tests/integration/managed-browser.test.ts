import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { managedBrowserCommand } from "../../src/domain/resource.js";
import { AppError, TaskEndedError } from "../../src/domain/errors.js";
import { rolePaths } from "../../src/infra/backend-paths.js";
import { listWebReadingPositions } from "../../src/storage/conversation/web-reading.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { taskToolResources } from "../../src/application/resources/task-tool-resources.js";
import { toolDispatchPolicy } from "../../src/application/conversation/tool-dispatcher.js";
import { browserMcpTools, externalMcpTool } from "../../src/application/conversation/mcp-tool.js";
import { browserFixture } from "../fixtures/browser-cdp.js";
import { addBinding, createFixture, createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";

const endpoint = "/v1/resources/mcp/browser";
const config = { command: managedBrowserCommand, args: [], env: {} };
const check = () => {};

test("MCP 工具目录拒绝跨角色借用，不访问内置浏览器或外部连接池", async () => {
  const paths = rolePaths(".", randomUUID());
  const calls: string[] = [];
  const [builtin] = browserMcpTools(paths, "browser", {
    async call() { calls.push("browser"); throw new Error(); },
  });
  const external = externalMcpTool(paths, { name: "mcp_test", original: "browser_open", description: "", inputSchema: {} }, {
    async acquire() { calls.push("external"); throw new Error(); },
  });
  for (const tool of [builtin!, external]) {
    const result = await tool.execute({}, { roleId: randomUUID(), executionId: "e", windowId: "w", taskId: "t",
      signal: new AbortController().signal, onDispatch: () => calls.push("dispatch") });
    assert.equal(result.diagnosticCode, "TURN_CATALOG_ROLE_MISMATCH");
  }
  assert.deepEqual(calls, []);
});

test("浏览器动作的前置超时与明确拒绝记为失败，操作后未确认保留未知回执", async () => {
  const paths = rolePaths(".", randomUUID());
  for (const [code, status] of [["BROWSER_PAGE_PENDING", "failed"], ["BROWSER_BLOCKED", "failed"],
    ["BROWSER_ACTION_UNCONFIRMED", "unknown"]] as const) {
    const tool = browserMcpTools(paths, "browser", {
      async call(_roleId, _name, _args, dispatch) { dispatch(); throw new AppError(408, code, "离线回执"); },
    }).find(item => item.name.endsWith("browser_act"))!;
    const outcome = await tool.execute({ action: "press", key: "Enter" }, {
      roleId: paths.roleId, executionId: "e", windowId: "w", taskId: "t", signal: new AbortController().signal,
    });
    assert.equal(outcome.status, status);
    assert.equal(outcome.diagnosticCode, code);
  }
});

test("内置浏览器独立播种、禁止命令转换、无需启动即可探测，停用只保留原任务授权", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { app, roleId } = f;
  const { resources, browser } = app.services;
  const base = await start(f);
  const resourceId = browser.status().resourceId;
  assert.equal(resources.get(resourceId).enabled, true);
  assert.deepEqual(browser.status().roles, []);
  assert.equal(errorCode(await api(base, "POST", endpoint + "/login", { roleId })), "BROWSER_NOT_BOUND");
  const probe = await api(base, "POST", "/v1/resources/mcp/probe", { resourceId });
  assert.equal((probe.body.tools as unknown[]).length, 5);
  assert.equal(resources.create({ name: "重复", kind: "mcp", config }).resourceId, resourceId);
  assert.throws(() => resources.update(resourceId, { config: { ...config, command: "node" } }), { code: "BROWSER_MANAGED_ONLY" });
  assert.throws(() => resources.update(resourceId, { config: { ...config, args: ["--no-sandbox"] } }));
  assert.equal(errorCode(await api(base, "PATCH", endpoint, { resourceId, customPath: f.root })), "BROWSER_PATH_INVALID");
  const save = await api(base, "PATCH", endpoint, { resourceId, customPath: process.execPath });
  assert.equal(save.status, 200, save.raw);
  assert.equal(browser.status().effectivePath, fs.realpathSync.native(process.execPath));
  const foreign = await fetch(base + endpoint, { headers: { origin: "https://example.invalid" } });
  assert.equal(foreign.status, 403);
  assert.ok(!(await api(base, "GET", "/v1/resources")).raw.includes(JSON.stringify(process.execPath)));
  addBinding(f, "mcp", resourceId);
  resources.update(resourceId, { enabled: false });
  const bindings = resources.listBindings(roleId);
  assert.equal(taskToolResources(app.appStore, bindings, []).length, 0);
  assert.equal(taskToolResources(app.appStore, bindings, [resourceId])[0]?.resourceId, resourceId);
  await app.close();
  const next = createBackendApp(app.config, { disableMemoryRuntime: true, disablePresetAssistant: true });
  try {
    assert.equal(next.services.browser.status().resourceId, resourceId);
    assert.equal(next.services.resources.get(resourceId).enabled, false);
    assert.equal(next.services.browser.savePath(resourceId, null).customPath, null);
  } finally { await next.close(); }
});

test("原生 WebSocket 离线 CDP 五工具、下载、重定向拦截与校验受阻", async t => {
  const mock = await browserFixture();
  const f = createFixture([], { browserFixture: mock });
  t.after(async () => { await f.close(); mock.close(); });
  const { browser } = f.app.services;
  const id = f.roleId;
  const url = mock.origin + "/news";
  await assert.rejects(browser.call(id, "browser_open", { url: "file:///tmp/demo" }, check), { code: "BROWSER_URL_BLOCKED" });
  assert.equal(mock.launches.length, 0);
  const open = await browser.call(id, "browser_open", { url }, check);
  assert.match(JSON.stringify(open.content), /第一段/);
  assert.ok(mock.log.includes("deny") && mock.log.includes("Fetch.enable"));
  const read = await browser.call(id, "browser_read", {}, check);
  assert.match(JSON.stringify(read.content), /@e1 input 站内搜索/);
  for (const args of [{ action: "type", ref: "@e1", text: "搜索" }, { action: "press", key: "Enter" },
    { action: "scroll" }, { action: "click", ref: "@e1" }, { action: "forward" }, { action: "back" }]) {
    await browser.call(id, "browser_act", args, check);
  }
  for (const method of ["clicked", "scroll", "Input.insertText", "Input.dispatchKeyEvent", "Page.navigateToHistoryEntry"]) assert.ok(mock.log.includes(method), method);
  assert.deepEqual((await browser.call(id, "browser_screenshot", {}, check)).content, [{ type: "image", mimeType: "image/png", data: mock.png }]);
  await browser.call(id, "browser_open", { url, newTab: true }, check);
  await browser.call(id, "browser_tabs", { action: "switch", tab: 1 }, check);
  assert.match(JSON.stringify(await browser.call(id, "browser_tabs", {}, check)), /tab\\":2/);
  await browser.call(id, "browser_tabs", { action: "close", tab: 2 }, check);
  assert.doesNotMatch(JSON.stringify(await browser.call(id, "browser_tabs", {}, check)), /tab\\":2/);
  for (const [suffix, code] of [["redirect","BROWSER_URL_BLOCKED"],["download","BROWSER_DOWNLOAD_DENIED"],
    ["login","BROWSER_BLOCKED"],["verify","BROWSER_BLOCKED"]]) {
    await assert.rejects(browser.call(id, "browser_open", { url: mock.origin + "/" + suffix }, check), { code });
  }
  assert.ok(mock.log.includes("Fetch.failRequest"));
  await assert.rejects(browser.call(id, "browser_act", { action: "press", key: "Enter" }, check), /停止重试/);
  assert.equal(mock.launches.length, 1);
});

test("回车已发出后结果页不可达保留未知回执，下一次前置检查失败不再按键", async t => {
  const mock = await browserFixture();
  const f = createFixture([], { browserFixture: mock });
  t.after(async () => { await f.close(); mock.close(); });
  const { browser } = f.app.services;
  const tool = browserMcpTools(rolePaths(f.root, f.roleId), browser.status().resourceId, browser)
    .find(item => item.name.endsWith("browser_act"))!;
  await browser.call(f.roleId, "browser_open", { url: mock.origin + "/submit-offline" }, check);
  const press = () => tool.execute({ action: "press", key: "Enter" }, {
    roleId: f.roleId, executionId: "e", windowId: "w", taskId: "t", signal: new AbortController().signal,
  });
  const sent = await press();
  assert.deepEqual([sent.status, sent.diagnosticCode], ["unknown", "BROWSER_ACTION_UNCONFIRMED"]);
  const refused = await press();
  assert.deepEqual([refused.status, refused.diagnosticCode], ["failed", "BROWSER_LOAD_FAILED"]);
  assert.equal(mock.log.filter(method => method === "Input.dispatchKeyEvent").length, 2);
});

test("浏览器等待页面或控件时取消，后续操作不会发给 CDP", async t => {
  const mock = await browserFixture();
  t.after(() => mock.close());
  const f = createFixture([], { browserFixture: mock });
  t.after(() => f.close());
  const { browser } = f.app.services;
  const tools = browserMcpTools(rolePaths(f.root, f.roleId), browser.status().resourceId, browser);
  await browser.call(f.roleId, "browser_read", {}, check);
  for (const [name, args, after, count, forbidden] of [
    ["browser_act", { action: "click", ref: "@e1" }, "Page.getFrameTree", 2, "clicked"],
    ["browser_act", { action: "scroll" }, "Page.getFrameTree", 2, "scroll"],
    ["browser_act", { action: "type", ref: "@e1", text: "取消" }, "Runtime.evaluate", 2, "Input.insertText"],
    ["browser_act", { action: "press", key: "Enter" }, "Runtime.evaluate", 2, "Input.dispatchKeyEvent"],
    ["browser_act", { action: "back" }, "Page.getNavigationHistory", 1, "Page.navigateToHistoryEntry"],
    ["browser_screenshot", {}, "Runtime.evaluate", 1, "Page.captureScreenshot"],
    ["browser_open", { url: mock.origin + "/news", newTab: true }, "Target.getTargets", 1, "Target.createTarget"],
    ["browser_open", { url: mock.origin + "/news" }, "Target.activateTarget", 1, "Page.navigate"],
    ["browser_tabs", { action: "switch", tab: 1 }, "Target.getTargets", 1, "Target.activateTarget"],
    ["browser_tabs", { action: "close", tab: 1 }, "Target.activateTarget", 1, "Target.closeTarget"],
  ] as const) {
    const start = mock.log.length;
    let dispatched = 0;
    const tool = tools.find(item => item.name.endsWith(name))!;
    await assert.rejects(tool.execute(args, {
      roleId: f.roleId, executionId: "e", windowId: "w", taskId: "t", signal: new AbortController().signal,
      onDispatch: () => { dispatched++; },
      checkDispatch: () => {
        if (mock.log.slice(start).filter(method => method === after).length >= count) throw new TaskEndedError("t", "failed");
      },
    }), { code: "TASK_ENDED" }, forbidden);
    assert.equal(dispatched, 1);
    assert.ok(!mock.log.slice(start).includes(forbidden), forbidden);
  }
});

test("真实任务派发将短编号和正文一起送达，交叠阅读去重，截图单次续轮", async t => {
  const mock = await browserFixture();
  const use = (tool: string, args: Record<string, unknown> = {}) => (request: ModelRequest): ModelEvent[] => {
    const name = request.tools.find(item => item.name.endsWith(tool))!.name;
    return [{ type: "tool_call", callId: randomUUID(), name, arguments: args }, { type: "completed", stopReason: "tool_calls" }];
  };
  const model = new ScriptedChatModel([use("browser_open", { url: mock.origin + "/news" }),
    use("browser_read", { maxChars: 5 }), use("browser_read", { offset: 3, maxChars: 9 }), use("browser_screenshot"),
    [{ type: "text_delta", text: "读到了。" }, { type: "completed", stopReason: "stop" }]]);
  const f = createFixtureWithModel(model, { browserFixture: mock, toolForegroundWaitMs: 10_000 });
  t.after(async () => { await f.close(); mock.close(); });
  const { app, roleId, windowId } = f;
  addBinding(f, "mcp", app.services.browser.status().resourceId);
  app.conversation.submitMessage(roleId, windowId, { content: "查看网页", sourcePlatform: "desktop", submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId, 15000);
  const first = model.requests[2]?.messages.at(-1)?.content ?? "";
  assert.match(first, /@e1/);
  assert.doesNotMatch(first, /第二段/);
  assert.ok(model.requests[4]?.messages.some(m => m.role === "user" && m.images?.length === 1));
  withStorage(f, ({ business, checkpoint }) => {
    const positions = listWebReadingPositions(business.db, { roleId, offset: 0, limit: 5 });
    assert.deepEqual(positions.pages[0]?.ranges, [{ startOffset: 0, endOffset: 12 }]);
    for (const rows of [business.db.prepare("SELECT * FROM tool_results").all(),
      checkpoint.db.prepare("SELECT * FROM execution_checkpoints").all()]) assert.ok(!JSON.stringify(rows).includes(mock.png));
  });
});

test("标签列表只读，文本结果不承诺按字段回读；切换和关闭仍按操作处理", () => {
  const tabTool = browserMcpTools(rolePaths(".", randomUUID()), "browser", {
    async call() { throw new Error("UNEXPECTED_DISPATCH"); },
  }).find(item => item.name.endsWith("browser_tabs"))!;
  for (const action of [undefined, "list", "switch", "close"]) {
    const policy = toolDispatchPolicy(tabTool, { action });
    assert.deepEqual(policy.kinds, ["result"]);
    assert.equal(policy.readOnly, !action || action === "list");
    assert.equal(policy.requiresTask, true);
  }
});

test("同轮标签列表读取最新状态，明确切回标签可重入，重复关闭只派发一次", async t => {
  const mock = await browserFixture();
  t.after(() => mock.close());
  const model = new ScriptedChatModel([
    (request: ModelRequest): ModelEvent[] => {
      const call = (tool: string, args: Record<string, unknown>): ModelEvent => ({
        type: "tool_call", callId: randomUUID(),
        name: request.tools.find(item => item.name.endsWith(tool))!.name, arguments: args,
      });
      const list = { action: "list", _nowadaysAction: { occurrence: 1 } };
      const close = { action: "close", tab: 2 };
      return [
        call("browser_tabs", {}), call("browser_tabs", list),
        call("browser_open", { url: mock.origin + "/news", newTab: true }),
        call("browser_tabs", {}), call("browser_tabs", list),
        call("browser_tabs", { action: "switch", tab: 1 }),
        call("browser_tabs", { action: "switch", tab: 2 }),
        call("browser_tabs", { action: "switch", tab: 1, _nowadaysAction: { occurrence: 2 } }),
        call("browser_tabs", {}),
        call("browser_tabs", close), call("browser_tabs", close),
        { type: "completed", stopReason: "tool_calls" },
      ];
    },
    [{ type: "text_delta", text: "已核对标签。" }, { type: "completed", stopReason: "stop" }],
  ]);
  const f = createFixtureWithModel(model, { browserFixture: mock, toolForegroundWaitMs: 10_000 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  addBinding(f, "mcp", app.services.browser.status().resourceId);
  app.conversation.submitMessage(roleId, windowId, { content: "核对新开前后的标签，切到原标签、新标签、再切回原标签，最后关闭新标签。", sourcePlatform: "desktop", submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId, 15000);
  const results = model.requests[1]!.messages.filter(m => m.role === "tool").map(m => JSON.parse(String(m.content)));
  assert.deepEqual([5, 6, 7, 8].map(i => JSON.parse(results[i].result).find((tab: { current: boolean }) => tab.current)?.tab), [1, 2, 1, 1]);
  assert.deepEqual([0, 1, 3, 4, 9, 10].map(i => JSON.parse(results[i].result).length), [1, 1, 2, 2, 1, 1]);
  assert.equal(results[10].receipt.reused, true);
  assert.equal(mock.log.filter(method => method === "Target.closeTarget").length, 1);
});

test("角色间隔离、同角色登录互斥、手动关窗重用、休眠、停机、删除和退出", async t => {
  const mock = await browserFixture();
  const f = createFixture([], { browserFixture: { ...mock, idleMs: 350 } });
  t.after(async () => { await f.close(); mock.close(); });
  const { app, roleId } = f;
  const base = await start(f);
  const { browser, activity, roles, resources } = app.services;
  const resourceId = browser.status().resourceId;
  addBinding(f, "mcp", resourceId);
  const other = roles.createRole({ displayName: "另一位", definition: { text: "独立" } }).roleId;
  resources.replaceBindings(other, [{ resourceId, capability: "mcp", enabled: true }]);
  activity.resume(other);
  const call = () => browser.call(roleId, "browser_tabs", {}, check);
  await browser.call(roleId, "browser_open", { url: mock.origin + "/story" }, check);
  const login = () => api(base, "POST", endpoint + "/login", { roleId });
  assert.equal((await login()).status, 200);
  const [first, visible] = mock.launches;
  assert.ok(first?.stopped && visible?.visible);
  assert.equal(visible.profile, first.profile);
  assert.equal(first.profile, fs.realpathSync.native(rolePaths(app.config.dataRoot, roleId).browserDir));
  assert.ok(!visible.args.some(a => /headless|automation|debugging/.test(a)));
  assert.ok(visible.args.includes(mock.origin + "/story"));
  assert.equal(errorCode(await login()), "BROWSER_LOGIN_ACTIVE");
  await assert.rejects(call(), /用户正在浏览器窗口中操作/);
  await browser.login(other);
  assert.notEqual(mock.launches[2]?.profile, first.profile);
  visible.close();
  await t.waitFor(() => assert.equal(browser.status(roleId).roles[0]?.login, "closed"));
  assert.match(JSON.stringify(await call()), /story/);
  await t.waitFor(() => assert.equal(mock.launches[3]?.stopped, true));
  assert.equal(mock.launches[2]?.stopped, false);
  await call();
  activity.requestStop(roleId);
  await app.externalRuntimes.stopRole(roleId);
  assert.ok(mock.launches[4]?.stopped);
  await assert.rejects(call(), { code: "BROWSER_ROLE_INACTIVE" });
  activity.resume(roleId);
  await browser.login(roleId);
  await app.services.roleDeletion.remove(roleId, false);
  assert.ok(mock.launches[5]?.stopped);
  assert.equal(fs.existsSync(first.profile), false);
  await app.close();
  assert.ok(mock.launches.every(p => p.stopped));
});
