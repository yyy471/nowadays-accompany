import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pcToolsForWindow } from "../../src/application/pc/pc-tools.js";
import { loadAgentTools, rebindTaskTools } from "../../src/application/conversation/agent-tools.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { AppError } from "../../src/domain/errors.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { runCommand } from "../../src/mcp/pc/command.js";
import type { PcOperation } from "../../src/mcp/pc/paths.js";
import { invokePc, pcCatalog, preparePcCall } from "../../src/mcp/pc/server.js";
import { ScriptedChatModel } from "../fixtures/conversation-fixture.js";

function workspace(t: TestContext) {
  const root = fs.mkdtempSync(path.resolve(import.meta.dirname, "../../../../.tools/nowadays-pc-tools-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const appRoot = path.join(root, "app"), workspaceDir = path.join(appRoot, "data", "pc-workspaces", "role-a");
  fs.mkdirSync(workspaceDir, { recursive: true });
  const controller = new AbortController();
  const ctx: PcOperation = { appRoot, workspaceDir, signal: controller.signal, visionSupported: false,
    checkDispatch: () => controller.signal.throwIfAborted(), onDispatch: () => {} };
  const files = async (args: Record<string, unknown>) => {
    const result = await invokePc(preparePcCall("pc_files", args), ctx);
    return JSON.parse(result.content[0].text);
  };
  return { root, ctx, files, controller };
}

test("内置 MCP 只接入已开启角色的桌面直聊，使用真实派发和工具回执，命令拒绝不影响文件", async t => {
  const appRoot = fs.mkdtempSync(path.resolve(import.meta.dirname, "../../../../.tools/nowadays-pc-chat-"));
  let app: ReturnType<typeof createBackendApp>;
  t.after(async () => {
    try { await app?.close(); }
    finally { fs.rmSync(appRoot, { recursive: true, force: true, maxRetries: 10 }); }
  });
  const reply: ModelEvent[] = [{ type: "text_delta", text: "完成核对。" }, { type: "completed", stopReason: "stop" }];
  const call = (name: string, args: object): ModelEvent[] => [
    { type: "tool_call", name, arguments: args, callId: randomUUID() }, { type: "completed", stopReason: "tool_calls" },
  ];
  const model = new ScriptedChatModel([
    reply, call("pc_files", { action: "write", path: "小记.txt", content: "仅为测试" }), reply,
    call("pc_command", { command: "offline-sample" }), call("pc_files", { action: "read", path: "小记.txt" }), reply,
    reply, reply,
  ]);
  app = createBackendApp({ ...parseBackendConfig(["--app-root", appRoot, "--port", "0"]), hostToken: randomUUID() }, {
    modelPortFactory: () => model, disablePresetAssistant: true, disableMemoryRuntime: true, desktopPc: true,
    batchDelayMs: 5, typingMs: 1, toolForegroundWaitMs: 1,
  });
  const { pc, roles, activity, resources } = app.services;
  assert.ok(pc);
  const { roleId, defaultWindowId: windowId } = roles.createRole({ displayName: "小南", definition: { text: "普通角色" } });
  const { resourceId } = resources.create({ kind: "model", name: "离线模型",
    config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" } });
  resources.replaceBindings(roleId, [{ capability: "chat_model", resourceId, modelName: "offline", enabled: true }]);
  app.services.autonomy.setBudget(roleId, { dailyLimit: 1, unlimited: false });
  app.services.autonomy.consumePoint(roleId);
  activity.resume(roleId);
  const send = async (content: string, sourcePlatform = "nowadays") => {
    app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), content, sourcePlatform });
    await app.conversation.waitForIdle(roleId);
  };
  const names = (index: number) => model.requests.at(index)!.tools.map(tool => tool.name);
  await send("说说今天的计划");
  assert.ok(!names(0).some(name => name.startsWith("pc_")));
  const { holdId } = pc.hold();
  const { workspace } = pc.configure(roleId, { action: "enable", holdId, expectedRevision: pc.view(roleId).revision });
  pc.release(holdId);
  const turn = { roleId, appRoot, appStore: app.appStore, roleAccess: app.roleAccess, memory: app.services.memory,
    workspaceDir: workspace, desktopRequest: true, audience: directAudience(roleId, windowId, "scene"),
    admin: { ...app.services, now: () => new Date(),
      pcTools: { forWindow: () => pcToolsForWindow(pc, appRoot, roleId, windowId) } } };
  const fresh = await loadAgentTools({ ...turn, freshPcTurn: true });
  const recovery = await loadAgentTools({ ...turn, freshPcTurn: false });
  try {
    assert.ok(fresh.tools.some(tool => tool.name === "pc_command"));
    for (const catalog of [recovery, rebindTaskTools(fresh, { ...turn, freshPcTurn: false })]) {
      assert.ok(!catalog.tools.some(tool => tool.name.startsWith("pc_")));
    }
  } finally { await Promise.all([fresh.close(), recovery.close()]); }
  await send("在工作目录保存小记");
  for (const tool of pcCatalog) assert.ok(names(1).includes(tool.name), tool.name);
  assert.ok(!names(1).includes("app_confirm_action"));
  assert.equal(fs.readFileSync(path.join(workspace, "小记.txt"), "utf8"), "仅为测试");
  const waiting = send("用命令查看，拒绝时读回小记即可");
  for (let n = 0; n < 500 && !pc.status().pending; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const request = pc.status().pending!;
  assert.match(request.command, /PowerShell.*offline-sample/su);
  pc.decide(request.requestId, false);
  await waiting;
  assert.match(model.requests[4]!.messages.at(-1)!.content, /PC_COMMAND_DENIED/u);
  assert.match(model.requests[5]!.messages.at(-1)!.content, /仅为测试/u);
  assert.deepEqual(pc.view(roleId).history.map(entry => entry.status), ["success", "denied", "success"]);
  assert.doesNotMatch(JSON.stringify(pc.view(roleId).history), /小记|offline-sample/u);
  await send("外部平台", "qq");
  assert.ok(!names(-1).includes("pc_files"));
  pc.configure(roleId, { action: "disable", expectedRevision: pc.view(roleId).revision });
  await send("检查关闭");
  assert.ok(!names(-1).includes("pc_files"));
});

test("电脑工作目录读写、检索、同卷移动和复制均使用独占新名称，长文本可接续", async t => {
  const { ctx, files, root } = workspace(t);
  assert.equal((await files({ action: "info" })).path, ctx.workspaceDir);
  await files({ action: "mkdir", path: "材料" });
  const content = "星".repeat(1800);
  await files({ action: "write", path: "材料/简介.txt", content });
  const start = await files({ action: "read", path: "材料/简介.txt" });
  const end = await files({ action: "read", path: "材料/简介.txt", offset: start.nextOffset });
  assert.equal(start.content + end.content, content);
  assert.equal(end.nextOffset, null);
  const outside = path.join(root, "单独指定.txt");
  await files({ action: "copy", path: "材料/简介.txt", destination: outside });
  await assert.rejects(files({ action: "write", path: outside, content: "覆盖" }), { code: "PC_PATH_EXISTS" });
  await assert.rejects(files({ action: "move", path: outside, destination: "材料/简介.txt" }), { code: "PC_PATH_EXISTS" });
  await files({ action: process.platform === "win32" ? "move" : "copy", path: outside, destination: "整理.txt" });
  if (process.platform === "win32") assert.ok(!fs.existsSync(outside));
  assert.equal(fs.readFileSync(path.join(ctx.workspaceDir, "整理.txt"), "utf8"), content);
  assert.equal((await files({ action: "search", query: ".txt" })).found.length, 2);
  assert.equal((await files({ action: "list" })).found.length, 2);
});

test("引号、换行密集的文本在模型回执中仍可按原始字节续读", async t => {
  const { ctx } = workspace(t);
  const full = ('"\n'.repeat(2500)) + "中文";
  fs.writeFileSync(path.join(ctx.workspaceDir, "分页.txt"), full);
  const tool = pcToolsForWindow({ enabled: () => true, run: (_, execute) => execute({
    workspaceDir: ctx.workspaceDir, check: ctx.checkDispatch, signal: ctx.signal, inputClock: {},
  }) }, ctx.appRoot, "r", "w").find(t => t.name === "pc_files")!;
  let offset: number | null = 0, read = "";
  while (offset !== null) {
    const result = await tool.execute({ action: "read", path: "分页.txt", offset }, {
      roleId: "r", windowId: "w", taskId: null, executionId: "e", signal: ctx.signal,
    });
    const receipt = result.adaptedResult as { content: string; nextOffset: number | null };
    assert.ok(receipt.nextOffset === null || receipt.nextOffset > offset);
    read += receipt.content;
    offset = receipt.nextOffset;
  }
  assert.equal(read, full);
  assert.equal(preparePcCall("pc_files", { action: "read", path: "大文件.txt", offset: 64_000_001 }).action, "read");
});

test("拒绝其他角色、应用内部、路径别名、可执行文件及链接，停止后不再派发", async t => {
  const { root, ctx, files, controller } = workspace(t);
  const other = path.join(ctx.workspaceDir, "..", "role-b");
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(ctx.workspaceDir, "link"), "junction");
  for (const file of ["../b.txt", "link/b.txt", "CON.txt", "a.txt:hidden", "x.txt.", "a.cmd",
    "\\\\server\\file.txt", path.join(other, "b.txt"), path.join(ctx.appRoot, "private.txt")]) {
    await assert.rejects(files({ action: "write", path: file, content: "测试" }), { code: "PC_PATH_DENIED" });
  }
  assert.deepEqual(fs.readdirSync(other), []);
  const hidden = path.join(root, "隐藏.txt");
  fs.writeFileSync(hidden, "外部");
  fs.linkSync(hidden, path.join(ctx.workspaceDir, "hard.txt"));
  await assert.rejects(files({ action: "read", path: "hard.txt" }), { code: "PC_PATH_DENIED" });
  controller.abort();
  await assert.rejects(files({ action: "list" }), { name: "AbortError" });
});

test("命令调用只传递白名单环境和限定输出，授权期间不接受参数替换，不调用真实终端", async t => {
  const { ctx } = workspace(t);
  const input = { shell: "cmd", command: "offline-sample" };
  const call = preparePcCall("pc_command", input);
  input.command = "changed";
  const result = await runCommand(call.args, ctx, options => {
    assert.equal(options.cwd, ctx.workspaceDir);
    assert.deepEqual(options.args, ["/D", "/U", "/S", "/C", '"offline-sample"']);
    assert.ok(!Object.keys(options.env).some(key => /TOKEN|KEY|NOWADAYS|NODE_OPTIONS/iu.test(key)));
    assert.equal(options.signal, ctx.signal);
    options.onOutput("stdout", Buffer.from("结果\r\npassword=example\r\n" + "测".repeat(10000), "utf16le"));
    options.onClose({ code: 0, timedOut: false, signal: null });
  });
  assert.match(result.stdout, /结果/u);
  assert.doesNotMatch(result.stdout, /example/u);
  assert.equal(result.truncated, true);
  const controller = new AbortController();
  await assert.rejects(runCommand(call.args, { ...ctx, signal: controller.signal }, options => {
    controller.abort(new AppError(409, "PC_STOPPED", "停止"));
    options.onError(new Error("PROCESS_LAUNCHER_EXITED"));
  }), { code: "PC_STOPPED" });
  assert.throws(() => preparePcCall("pc_command", { command: "\u202Eexample" }), { code: "PC_COMMAND_INVALID" });
});

test("旧目录、跨窗口和自主轮都不能借用已创建的角色工具", async t => {
  const { ctx: { appRoot } } = workspace(t);
  let enabled = false;
  const permissions = { enabled: () => enabled, run: async () => { throw new Error("不可派发"); } };
  assert.deepEqual(pcToolsForWindow(permissions, appRoot, "a", "w"), []);
  enabled = true;
  const tools = pcToolsForWindow(permissions, appRoot, "a", "w");
  for (const tool of tools) {
    assert.ok(tool.directOnly);
    for (const override of [{ roleId: "b" }, { windowId: "w2" }, { autonomous: true }]) {
      const result = await tool.execute({}, { roleId: "a", windowId: "w", taskId: null,
        executionId: "e", signal: new AbortController().signal, ...override });
      assert.equal(result.diagnosticCode, "PC_DESKTOP_ONLY");
    }
  }
});
