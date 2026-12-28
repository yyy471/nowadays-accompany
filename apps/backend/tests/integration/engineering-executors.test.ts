import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { listen } from "../../src/bootstrap/app.js";
import { engineeringCatalog, probeEngineeringExecutor } from "../../src/mcp/engineering-catalog.js";
import { restrictCliTools } from "../../src/mcp/engineering-wire.js";
import { PiModelReceipt } from "../../src/mcp/model-receipt.js";
import { engineeringRoute } from "../../src/mcp/engineering-route.js";
import { EngineeringPool } from "../../src/mcp/engineering-pool.js";
import { EngineeringJobs } from "../../src/storage/conversation/engineering-jobs.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

test("独立安装按项隔离坏清单和程序路径，默认项失效不换用健康项，宿主不加载安装目录的代码", async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "engineering install-"));
  t.after(() => temp.remove());
  const previous = process.env.NOWADAYS_PI_MCP_ROOT;
  t.after(() => {
    if (previous === undefined) delete process.env.NOWADAYS_PI_MCP_ROOT;
    else process.env.NOWADAYS_PI_MCP_ROOT = previous;
  });
  process.env.NOWADAYS_PI_MCP_ROOT = temp.path;
  const root = path.join(temp.path, "src/adapters");
  const errors = new Map([
    ["pi", "ENGINEERING_MANIFEST_INVALID"], ["empty", "ENGINEERING_MANIFEST_MISSING"],
    ["protocol", "ENGINEERING_MANIFEST_INVALID"], ["missing", "ENGINEERING_ENTRY_MISSING"],
    ["badbin", "ENGINEERING_MANIFEST_INVALID"], ["claude", "ENGINEERING_ADAPTER_MISSING"],
  ]);
  for (const id of ["pi", "empty", "protocol", "missing", "badbin", "codex", "custom"]) {
    const dir = path.join(root, id);
    await fs.mkdir(dir, { recursive: true });
    if (id === "empty") continue;
    const manifest = { id, displayName: id, ...(id === "codex" && { command: "fixturecli" }), driver: "cli", nativeResume: false, entry: "index.mjs",
      modelProtocols: id === "protocol" ? ["unknown"] : ["openai-responses"],
      ...(id === "badbin" && { windowsBins: ["../secret.exe"] }) };
    await fs.writeFile(path.join(dir, "manifest.json"), id === "pi" ? "{secret" : JSON.stringify(manifest));
    if (id !== "missing") await fs.writeFile(path.join(dir, "index.mjs"), 'throw Error("HOST_IMPORTED_ENTRY")');
  }
  const registry = path.join(temp.path, "src/registry.mjs");
  await fs.writeFile(registry, 'throw Error("HOST_IMPORTED_SERVICE")');
  const paths = { codex: process.execPath, custom: path.join(temp.path, "secret.exe") };
  const catalog = engineeringCatalog(paths);
  assert.equal(catalog.find(c => c.id === "codex")?.installed, true);
  assert.equal(catalog.find(c => c.id === "custom")?.reason, "ENGINEERING_EXECUTABLE_INVALID");
  await fs.copyFile(new URL("../../../pi-mcp/src/registry.mjs", import.meta.url), registry);
  const { resolveAdapter } = await import(pathToFileURL(registry).href);
  for (const [id, reason] of errors) {
    const entry = catalog.find(c => c.id === id)!;
    assert.equal(entry.installed, false);
    assert.equal(entry.reason, reason);
    assert.deepEqual(await probeEngineeringExecutor(entry), { installed: false, version: null, reason });
    assert.throws(() => resolveAdapter({ executorId: id }), { message: reason });
  }
  const { app, close } = createFixture([], { disablePresetAssistant: false });
  t.after(close);
  const pool = app.services.engineeringPool;
  const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const taskId = app.roleAccess.withStore(roleId, ({ business }) => business.createTask({ roleId, goal: "故障隔离" }).taskId);
  const { resourceId } = app.services.resources.create({ kind: "model", name: "离线", config: {
    protocol: "openai-responses", baseUrl: "http://127.0.0.1:1" } });
  const settings = pool.update({ members: [{ resourceId, modelName: "offline", enabled: true }],
    executors: [{ id: "codex", enabled: true, allowedMembers: null, executablePath: process.execPath }] });
  assert.doesNotMatch(JSON.stringify(settings), /secret|engineering install|node\.exe|HOST_IMPORTED/);
  assert.equal(settings.readiness, "unavailable");
  const pathsBefore = process.env.PATH;
  const bin = process.platform === "win32" ? "fixturecli.exe" : "fixturecli";
  const first = path.join(temp.path, bin);
  const second = path.join(root, bin);
  await fs.writeFile(first, "never run", { mode: 0o755 });
  await fs.writeFile(second, "never run", { mode: 0o755 });
  try {
    process.env.PATH = [temp.path, root, temp.path].join(path.delimiter);
    const list = pool.programs("codex");
    assert.equal(list.items.length, 2);
    assert.equal(list.revision, settings.revision);
    assert.doesNotMatch(JSON.stringify(list), /engineering install|adapters|fixturecli/);
    assert.equal(pool.settings().revision, settings.revision);
    const select = (candidateId: string) => pool.update({ expectedRevision: settings.revision, executors: [{ id: "codex", candidateId }] });
    const choices = pool.programs("codex").items;
    assert.throws(() => select(list.items[0]!.candidateId), { code: "ENGINEERING_PROGRAM_CHANGED" });
    await fs.unlink(first);
    assert.throws(() => select(choices[0]!.candidateId), { code: "ENGINEERING_PROGRAM_CHANGED" });
    assert.equal(select(choices[1]!.candidateId).revision, settings.revision + 1);
    // 即使套用最新的配置版本，旧扫描也不能再用于切换程序。
    assert.throws(() => pool.update({ expectedRevision: settings.revision + 1,
      executors: [{ id: "codex", candidateId: choices[1]!.candidateId }] }), { code: "ENGINEERING_PROGRAM_CHANGED" });
    assert.equal(pool.catalog().find(c => c.id === "codex")?.executablePath, await fs.realpath(second));
  } finally {
    process.env.PATH = pathsBefore;
    pool.update({ executors: [{ id: "codex", executablePath: process.execPath }] });
  }
  assert.deepEqual(pool.available(roleId, taskId), { ids: ["codex"], defaultExecutorId: "pi" });
  assert.throws(() => pool.allocate(roleId, taskId), /ENGINEERING_MANIFEST_INVALID/);
  const binding = pool.allocate(roleId, taskId, "codex");
  assert.equal(resolveAdapter({ ...binding, apiFlavor: binding.config.protocol, sessionDir: temp.path, sessionCwd: temp.path }).id, "codex");
});

test("只增加适配器目录即可发现第四款执行器，并沿用协议路由和工程授权", async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "engineering-adapter-"));
  t.after(() => temp.remove());
  const adapters = path.join(temp.path, "adapters");
  const dir = path.join(adapters, "fixture");
  const registry = path.join(temp.path, "registry.mjs");
  await fs.mkdir(dir, { recursive: true });
  await fs.copyFile(new URL("../../../pi-mcp/src/registry.mjs", import.meta.url), registry);
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({ id: "fixture", displayName: "第四款",
    driver: "cli", nativeResume: false, modelProtocols: ["openai-responses"], entry: "index.mjs" }));
  await fs.writeFile(path.join(dir, "index.mjs"), 'export async function run() { return { result: "fixture-ok" }; }');
  const { app, close } = createFixture([], { disablePresetAssistant: false });
  t.after(close);
  const pool = new EngineeringPool(app.appStore, app.services.resources, app.roleAccess, Date.now,
    paths => engineeringCatalog(paths, adapters));
  const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const taskId = app.roleAccess.withStore(roleId, ({ business }) => business.createTask({ roleId, goal: "第四款" }).taskId);
  const { resourceId } = app.services.resources.create({ kind: "model", name: "服务", config: {
    protocol: "openai-chat", provider: "deepseek", baseUrl: "https://api.deepseek.com" } });
  const member = { resourceId, modelName: "offline", enabled: true };
  assert.equal(pool.settings().executors[0]?.enabled, false);
  const settings = pool.update({ defaultExecutorId: "fixture", members: [member],
    executors: [{ id: "fixture", enabled: true, allowedMembers: null, executablePath: process.execPath }] });
  assert.equal(settings.readiness, "ready");
  assert.deepEqual(pool.available(roleId, taskId).ids, ["fixture"]);
  const binding = pool.allocate(roleId, taskId);
  assert.equal(binding.config.protocol, "openai-responses");
  const { resolveAdapter } = await import(pathToFileURL(registry).href);
  const adapter = resolveAdapter({ ...binding, apiFlavor: binding.config.protocol, sessionDir: temp.path, sessionCwd: temp.path });
  assert.equal((await (await adapter.load()).run()).result, "fixture-ok");
  const denied = pool.update({ members: [{ ...member, maxTokens: 2048 }] });
  assert.equal(denied.executors[0]?.compatibleCount, 0);
  assert.equal(pool.discover(roleId, taskId), false);
  assert.throws(() => pool.allocate(roleId, taskId), /unsupported_options/);
});

test("执行器按协议和授权独立轮询，冷却共享且不向设置泄露程序路径", t => {
  const { app, close } = createFixture([], { disablePresetAssistant: false });
  t.after(close);
  const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const taskId = app.roleAccess.withStore(roleId, ({ business }) => business.createTask({ roleId, goal: "派工" }).taskId);
  const pool = new EngineeringPool(app.appStore, app.services.resources, app.roleAccess, Date.now, () =>
    ["pi", "codex", "claude"].map(id => ({ id, driver: id === "pi" ? "sdk" : "cli", displayName: id, installed: true,
      version: "1", executablePath: "private-program", nativeResume: false, modelProtocols: id === "pi" ?
        ["openai-responses", "anthropic-messages"] : [id === "claude" ? "anthropic-messages" : "openai-responses"] })));
  const member = (modelName: string, protocol: "openai-responses" | "anthropic-messages") => ({
    modelName, enabled: true, resourceId: app.services.resources.create({ kind: "model", name: modelName,
      config: { protocol, baseUrl: "http://localhost" } }).resourceId,
  });
  const a = member("A", "openai-responses"), b = member("B", "anthropic-messages"), c = member("C", "openai-responses");
  pool.update({ members: [a, b, c], mode: "round_robin" });
  assert.equal(pool.discover(roleId, taskId, "codex"), false);
  const settings = pool.update({ executors: [{ id: "codex", enabled: true, allowedMembers: null },
    { id: "claude", enabled: true, allowedMembers: [{ resourceId: b.resourceId, modelName: b.modelName }] }] });
  assert.equal(JSON.stringify(settings).includes("private-program"), false);
  assert.equal(settings.defaultExecutorId, "pi");
  const pick = (id: string) => pool.allocate(roleId, taskId, id).modelName;
  assert.equal(pick("pi"), "A");
  assert.equal(pick("codex"), "A");
  assert.equal(pick("claude"), "B");
  assert.equal(pick("pi"), "B");
  pool.reportFailure(c.resourceId, c.modelName, "480");
  assert.equal(pick("codex"), "A");
  assert.equal(pick("pi"), "A");
  assert.throws(() => pool.update({ executors: [{ id: "pi" }, { id: "pi" }] }));
  assert.throws(() => pool.update({ executors: [{ id: "codex", executablePath: "cmd --version" }] }));
  assert.throws(() => pool.update({ executors: [{ id: "claude", allowedMembers: [{ ...b, modelName: "unknown" }] }] }));
  pool.update({ members: [a, c] });
  assert.deepEqual(pool.update({ members: [a, b, c] }).executors.find(x => x.id === "claude")?.allowedMembers, []);
  app.roleAccess.withStore(roleId, ({ business }) => {
    new EngineeringJobs(business.db).register({ roleId, taskId, windowId: app.services.roles.getRole(roleId).defaultWindowId!,
      jobId: "original", origin: "user", extId: "sample", title: "原链", startedAt: new Date().toISOString(),
      workDir: app.config.appRoot, modelResourceId: a.resourceId, modelName: "A",
      protocol: "openai-responses", maxTokens: 2048, contextWindow: 16384, thinkingLevel: "medium", allowShell: false });
  });
  pool.update({ enabled: false, members: [], allowShell: true });
  assert.equal(pool.discover(roleId, taskId, "codex"), false);
  const original = pool.allocate(roleId, taskId);
  assert.deepEqual([original.modelName, original.maxTokens, original.contextWindow, original.thinkingLevel, original.allowShell],
    ["A", 2048, 16384, "medium", false]);
});

test("模型与工具租约隔离，代理限制 CLI 工具，真实调用结算到同一工程", async t => {
  const { app, close } = createFixture([], { disablePresetAssistant: false });
  t.after(close);
  const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const taskId = app.roleAccess.withStore(roleId, ({ business }) => business.createTask({ roleId, goal: "租约" }).taskId);
  let requests = 0;
  const upstream = http.createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    assert.deepEqual(JSON.parse(data).tools, [{ type: "namespace", name: "mcp__nowadays", tools: requests === 2 ? [{ name: "read" }] : [{ name: "read" }, { name: "write" }] }]);
    requests++;
    if (requests === 3) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"type":"response.in_progress","response":{"usage":{"input_tokens":16}}}\n\n');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests === 2) res.write('data: {"type":"response.output_item.added","item":{"type":"function_call","name":"view_image"}}\n\n');
    res.end('data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":42}}}\n\n');
  });
  const port = await listen(upstream, 0, "127.0.0.1");
  t.after(() => { upstream.close(); });
  const config = { protocol: "openai-responses" as const, baseUrl: "http://127.0.0.1:" + port };
  const { resourceId } = app.services.resources.create({ name: "测试", kind: "model", config });
  const proxy = app.services.modelProxy;
  const job = { jobId: "test", taskId, executorId: "codex" };
  const tools = app.services.toolProxy.forJob({ ...job, roleId, executionId: "one", autonomous: false, cwd: app.config.appRoot });
  const issue = (jobId: string) => proxy.issueJob(roleId, { resourceId, modelName: "A", config, driver: "cli" }, false,
    Date.now() + 30000, tools, undefined, { ...job, jobId });
  assert.throws(() => issue("other"));
  const { lease, toolLease, hasSuccessfulCall } = issue(job.jobId);
  const host = await listen(app.server, 0, "127.0.0.1");
  const post = (token: string, path = "model-proxy/responses", model = "A", overrides = {}) =>
    fetch("http://127.0.0.1:" + host + "/v1/internal/" + path, { method: "POST", headers: {
      authorization: "Bearer " + token, "content-type": "application/json",
    }, body: JSON.stringify({ model, ...overrides, tools: [{ type: "function", name: "view_image" },
      { type: "namespace", name: "mcp__nowadays", tools: [{ name: "read" }, { name: "write" }] }] }) });
  assert.equal((await post(lease, "tool-proxy/list")).status, 403);
  assert.equal((await post(toolLease)).status, 403);
  assert.equal((await post(lease, undefined, "B")).status, 403);
  assert.equal((await post(lease, undefined, "A", { models: ["B"] })).status, 403);
  assert.equal((await post(lease, "model-proxy/responses?test")).status, 403);
  assert.equal(requests, 0);
  assert.equal(hasSuccessfulCall(), false);
  assert.equal((await post(lease)).status, 200);
  assert.equal(hasSuccessfulCall(), true);
  const entry = app.appStore.db.prepare("SELECT job_id,task_id,executor_id,status,input_tokens FROM token_usage_records WHERE source_call_id LIKE 'engineering:%'").all();
  assert.deepEqual(entry, [{ job_id: "test", task_id: taskId, executor_id: "codex", status: "succeeded", input_tokens: 42 }]);
  assert.equal((await post(lease)).status, 403);
  assert.equal(hasSuccessfulCall(), false);
  proxy.revoke(toolLease);
  const review = proxy.issueJob(roleId, { resourceId, modelName: "A", config, driver: "cli" }, false, Date.now() + 30000, tools,
    undefined, { ...job, purpose: "review" });
  for (const route of ["list", "call", "skill/read", "skill/run"])
    assert.ok((await post(review.toolLease, "tool-proxy/" + route)).status >= 400);
  const truncated = await post(review.lease);
  await truncated.text().catch(() => undefined);
  assert.equal(review.hasSuccessfulCall(), false);
  assert.deepEqual(app.appStore.db.prepare("SELECT status,input_tokens FROM token_usage_records ORDER BY rowid DESC LIMIT 1").get(),
    { status: "unknown", input_tokens: 16 });
  proxy.revoke(review.lease);
  assert.equal((await post(lease)).status, 403);
  assert.equal((await post(toolLease, "tool-proxy/list")).status, 403);
});

test("工程流式回执按单个事件限制字节数，同一事件跨行或跨分片仍然计入", () => {
  const receipt = new PiModelReceipt("openai-responses");
  const line = Buffer.from(":" + "中文".repeat(400_000));
  receipt.push(line);
  receipt.push(Buffer.from("\r\n\r"));
  receipt.push(Buffer.from("\n"));
  receipt.push(line);
  receipt.push(Buffer.from("\n"));
  assert.throws(() => receipt.push(line), { code: "UPSTREAM_RESPONSE_TOO_LARGE" });
});

test("Claude 只保留宿主桥并在分帧越权调用到达客户端前阻止转发", () => {
  const tool = { name: "mcp__nowadays__read", input_schema: { type: "object" } };
  const body = { tools: [tool, { name: "Bash" }, { name: "mcp__other__write" }] };
  const validate = restrictCliTools("anthropic-messages", body)!;
  assert.deepEqual(body.tools, [tool]);
  validate({ content_block: { type: "tool_use", name: tool.name } });
  const receipt = new PiModelReceipt("anthropic-messages", validate);
  const start = Buffer.from('data: {"type":"content_block_start","content_block":{"type":"tool_use",');
  const end = '"name":"mcp__nowadays__write"}}';
  assert.equal(receipt.push(start).length, 0);
  assert.throws(() => receipt.push(Buffer.from(end + "\r\n\r\n")), { code: "ENGINEERING_TOOL_FORBIDDEN" });
  const tail = new PiModelReceipt("anthropic-messages", validate);
  assert.equal(tail.push(Buffer.concat([start, Buffer.from(end)])).length, 0);
  assert.throws(() => tail.end(), { code: "ENGINEERING_TOOL_FORBIDDEN" });
});

test("工程代理只转发至首个终帧，坏帧与终帧同片和异片的结果相同", () => {
  for (const eol of ["\r\n", "\r", "\n"]) {
    const data = Buffer.from(['data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}', '',
      'data: {"type":"message_stop"}', '', ''].join(eol));
    const trailer = Buffer.from("data: invalid\n\n");
    for (const validate of [undefined, restrictCliTools("anthropic-messages", { tools: [] })]) {
      for (const split of [1, data.length - 5, data.length]) {
        const receipt = new PiModelReceipt("anthropic-messages", validate);
        const output = Buffer.concat([receipt.push(data.subarray(0, split)),
          receipt.push(Buffer.concat([data.subarray(split), trailer])), receipt.end()]);
        assert.deepEqual(output, data);
        assert.equal(receipt.completed, true);
      }
    }
  }
});

test("仅 DeepSeek 官方 Chat 根允许跨协议复用，同名站点和非标准路径不改写", () => {
  for (const baseUrl of ["https://api.deepseek.com", "https://api.deepseek.com/v1", "https://api.deepseek.com/v1/"]) {
    const config = { protocol: "openai-chat" as const, baseUrl };
    assert.equal(engineeringRoute(config, ["openai-chat", "openai-responses", "anthropic-messages"]), config);
    assert.equal(engineeringRoute(config, ["openai-responses"]).protocol, "openai-responses");
    assert.equal(engineeringRoute(config, ["anthropic-messages"]).protocol, "anthropic-messages");
  }
  for (const baseUrl of ["http://api.deepseek.com", "https://api.deepseek.com:444", "https://api.deepseek.com.example.org",
    "https://example.org/api.deepseek.com", "https://user@api.deepseek.com", "https://api.deepseek.com?query",
    "https://api.deepseek.com#fragment", "https://api.deepseek.com/custom", "https://api.deepseek.com/custom/../v1"]) {
    const config = { provider: "deepseek" as const, protocol: "openai-chat" as const, baseUrl };
    for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages"]) assert.equal(engineeringRoute(config, [protocol]), config);
  }
});

test("DeepSeek 复用同一资源和凭据，租约逐次重验协议并按实际线路计量", async t => {
  const { app, close } = createFixture([], { disablePresetAssistant: false });
  t.after(close);
  const pool = new EngineeringPool(app.appStore, app.services.resources, app.roleAccess, Date.now, () =>
    ["pi", "codex", "claude"].map(id => ({ id, driver: id === "pi" ? "sdk" : "cli", displayName: id, installed: true,
      version: "1", nativeResume: false, modelProtocols: [id === "pi" ? "openai-chat" : id === "claude" ? "anthropic-messages" : "openai-responses"] })));
  const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const taskId = app.roleAccess.withStore(roleId, ({ business }) => business.createTask({ roleId, goal: "协议" }).taskId);
  const { resourceId } = app.services.resources.create({ kind: "model", name: "测试", secret: "fake-credential",
    config: { protocol: "openai-chat", provider: "deepseek", baseUrl: "https://api.deepseek.com/v1" } });
  const member = { resourceId, modelName: "fixture" };
  const original = app.appStore.getResource(resourceId).config;
  const settings = pool.update({ members: [{ ...member, enabled: true }],
    executors: ["codex", "claude"].map(id => ({ id, enabled: true, allowedMembers: [member] })) });
  for (const item of settings.executors) assert.deepEqual(item.compatibleMembers, [member]);
  assert.deepEqual(pool.allocate(roleId, taskId).config, original);
  const host = await listen(app.server, 0, "127.0.0.1");
  const local = globalThis.fetch;
  const calls: string[][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push([url, headers.get("authorization") ?? "", headers.get("x-api-key") ?? ""]);
    const stop = url.includes("/anthropic/") ? { stop_reason: "end_turn" } : { status: "completed" };
    return Response.json({ ...stop, usage: { input_tokens: 25 } });
  });
  const proxy = app.services.modelProxy;
  for (const executorId of ["codex", "claude"]) {
    const binding = pool.allocate(roleId, taskId, executorId);
    const jobId = "fixture-" + executorId;
    const { lease, hasSuccessfulCall } = proxy.issueJob(roleId, binding, false, Date.now() + 30000, undefined, undefined,
      { jobId, taskId, executorId });
    const claude = executorId === "claude";
    const post = () => local("http://127.0.0.1:" + host + "/v1/internal/model-proxy/" + (claude ? "v1/messages?beta=true" : "responses"),
      { method: "POST", headers: { "content-type": "application/json", ...(claude ? { "x-api-key": lease } : { authorization: "Bearer " + lease }) },
        body: JSON.stringify({ model: member.modelName }) });
    assert.equal((await post()).status, 200);
    assert.equal(hasSuccessfulCall(), true);
    assert.deepEqual(app.appStore.getResource(resourceId).config, original);
    app.appStore.updateResource({ resourceId, config: { ...original, baseUrl: "https://other.invalid" } });
    assert.equal((await post()).status, 409);
    assert.equal(pool.discover(roleId, taskId, executorId), false);
    proxy.revoke(lease);
    app.appStore.updateResource({ resourceId, config: original });
    app.roleAccess.withStore(roleId, ({ business }) => {
      new EngineeringJobs(business.db).register({ roleId, taskId, windowId: app.services.roles.getRole(roleId).defaultWindowId!,
        jobId, executorId, origin: "user", extId: "sample", title: "续用", startedAt: new Date().toISOString(),
        workDir: app.config.appRoot, modelResourceId: resourceId, modelName: member.modelName, protocol: binding.config.protocol });
    });
  }
  pool.update({ members: [], enabled: false });
  assert.equal(pool.allocate(roleId, taskId, "codex").config.protocol, "openai-responses");
  assert.equal(pool.allocate(roleId, taskId, "claude").config.protocol, "anthropic-messages");
  assert.deepEqual(calls, [["https://api.deepseek.com/responses", "Bearer fake-credential", ""],
    ["https://api.deepseek.com/anthropic/v1/messages?beta=true", "", "fake-credential"]]);
  assert.deepEqual(app.appStore.db.prepare("SELECT resource_id,protocol FROM token_usage_records WHERE task_id=? ORDER BY rowid").raw().all(taskId),
    [[resourceId, "openai-responses"], [resourceId, "anthropic-messages"]]);
});
