import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// 仅替换 CLI 可执行程序。子进程从真实配置读取命令和参数，经 stdio 访问本轮工作区。
async function offlineCli(clientModule, transportModule) {
  const { Client } = await import(clientModule);
  const { StdioClientTransport } = await import(transportModule);
  const { readFile } = await import("node:fs/promises");
  const config = await readFile(process.env.CODEX_HOME + "/config.toml", "utf8");
  const command = JSON.parse(/^command = (.+)$/m.exec(config)[1]);
  const args = JSON.parse(/^args = (.+)$/m.exec(config)[1]);
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(new StdioClientTransport({ command, args, env: { NOWADAYS_ENGINEERING_TOOL: process.env.NOWADAYS_ENGINEERING_TOOL } }));
  const call = async (name, input) => {
    const reply = await client.callTool({ name, arguments: input });
    if (reply.isError) throw Error(reply.content[0].text);
    return reply.content[0].text;
  };
  try {
    const path = "example.mjs";
    await call("write", { path, content: "throw Error('failed')" });
    await call("edit", { path, edits: [{ oldText: "throw Error('failed')", newText: "export const checked = true;" }] });
    if (!(await call("read", { path })).includes("checked = true")) throw Error("READBACK_FAILED");
    if (!(await call("draft_test", { file: path })).includes("Exit code: 0")) throw Error("CHECK_FAILED");
  } finally { await client.close(); }
  for (const frame of [{ type: "thread.started", thread_id: crypto.randomUUID() }, { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "离线 CLI 完成" } }, { type: "turn.completed" }]) {
    console.log(JSON.stringify(frame));
  }
}

test("禁止解析 Pi SDK 时，CLI 仍能通过工作区桥执行和结算，Pi 单独报错", { timeout: 30000 }, async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "engineering-isolated-"));
  t.after(() => temp.remove());
  const base = await fs.realpath(temp.path);
  const job = { executorId: "codex", purpose: "build", apiFlavor: "openai-responses", modelName: "offline",
    jobId: path.basename(base), cwd: path.join(base, "draft"), agentDir: path.join(base, "agent"),
    sessionDir: path.join(base, "session"), sessionCwd: path.join(base, "session", "work"),
    bridgeToken: randomUUID(), lease: randomUUID(), prompt: "离线测试", executablePath: process.execPath,
    baseUrl: "http://127.0.0.1:1/v1/internal/model-proxy" };
  for (const dir of [job.cwd, job.agentDir, job.sessionCwd]) await fs.mkdir(dir, { recursive: true });
  const modules = ["index.js", "stdio.js"].map(name => JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/" + name)));
  const script = "await (" + offlineCli.toString() + ")(" + modules.join(",") + ")";
  const original = childProcess.spawn;
  const spawn = t.mock.method(childProcess, "spawn", (command, args, options) =>
    original(command, args[0] === "exec" ? ["--input-type=module", "-e", script] : args, options));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const attempts = [];
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith("@earendil-works/")) {
      attempts.push(specifier);
      throw Error("SDK_BLOCKED");
    }
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { execute } = await import("../src/worker.mjs");
  const result = await execute(job);
  assert.deepEqual(attempts, []);
  assert.equal(result.state, "completed", result.error);
  assert.equal(result.result, "离线 CLI 完成");
  assert.equal(result.verification, "passed");
  assert.deepEqual(result.checks.map(check => check.state), ["passed"]);
  const log = JSON.parse(await fs.readFile(path.join(base, "steps.json"), "utf8"));
  assert.deepEqual(log.steps.map(step => step.tool), ["write", "edit", "read", "draft_test"]);
  const pi = await execute({ ...job, executorId: "pi", apiFlavor: "openai-completions" });
  assert.equal(pi.error, "PI_SDK_UNAVAILABLE");
  assert.deepEqual(attempts, ["@earendil-works/pi-coding-agent"]);
});
