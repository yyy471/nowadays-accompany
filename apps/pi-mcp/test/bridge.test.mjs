import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openBridge } from "../src/bridge/index.mjs";
import { catalog, fingerprint } from "../src/workspace/catalog.mjs";
import { createRecorder } from "../src/runner/steps.mjs";
import { scrubber } from "../src/worker.mjs";

async function fixture(t, purpose, extras = {}) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "engineering-bridge-"));
  const cwd = path.join(temp.path, "draft");
  const agentDir = path.join(temp.path, "private");
  await fs.mkdir(cwd);
  await fs.mkdir(agentDir);
  const job = { jobId: path.basename(temp.path), purpose, cwd, agentDir, lease: randomUUID(), toolLease: randomUUID(),
    bridgeToken: randomUUID(), ...extras };
  const scrub = scrubber(job);
  const recorder = createRecorder(job, scrub);
  const runtime = { ...await catalog(job, recorder.observe), scrub };
  const bridge = await openBridge(job, runtime);
  const client = new Client({ name: "fixture", version: "1" });
  const transport = new StdioClientTransport({ ...bridge.mcp, env: { NOWADAYS_ENGINEERING_TOOL: job.bridgeToken } });
  t.after(async () => {
    await client.close();
    bridge.close();
    await recorder.flush();
    await temp.remove();
  });
  await client.connect(transport);
  const run = (name, args) => client.callTool({ name, arguments: args });
  return { job, runtime, bridge, run, recorder, client };
}

test("只读审查仅暴露 read，拒绝越界与隐式执行，不加载 Skill 或外部 MCP", async t => {
  const { client, run, job } = await fixture(t, "review", { allowShell: true, sharedTools: true, skills: [{ id: "secret" }] });
  await fs.writeFile(path.join(job.cwd, "file"), "ok");
  const before = await fingerprint(job.cwd);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["read"]);
  assert.equal((await run("read", { path: "file" })).content[0].text, "ok");
  assert.equal((await run("read", { path: "../secret" })).isError, true);
  for (const name of ["write", "draft_test", "skill_run", "engineering_task_start", "pi_task_start"]) {
    await assert.rejects(run(name, {}), /UNAVAILABLE/);
  }
  assert.equal(await fingerprint(job.cwd), before);
});

test("真实 stdio 桥写入、读回、隔离测试，失败项需按原文件复验，改稿后成功证据失效", async t => {
  const { run, recorder, job, runtime } = await fixture(t, "build");
  const bad = "import assert from 'node:assert'; assert.fail('test');";
  const good = "import fs from 'node:fs'; fs.writeFileSync('side-effect','ok');";
  await run("write", { path: "a.mjs", content: bad });
  await run("write", { path: "b.mjs", content: good });
  assert.equal((await run("read", { path: "a.mjs" })).content[0].text, bad);
  assert.match((await run("draft_test", { file: "a.mjs" })).content[0].text, /Exit code: 1/);
  assert.match((await run("draft_test", { file: "b.mjs" })).content[0].text, /Exit code: 0/);
  assert.equal(recorder.verification, "failed");
  assert.deepEqual(recorder.checks.map(c => c.state), ["failed", "passed"]);
  assert.equal(recorder.checks[0].key, createHash("sha256").update("a.mjs").digest("hex"));
  assert.equal(recorder.checks[0].environment, `draft-test-v1/${process.version}/${process.platform}/${process.arch}`);
  await assert.rejects(fs.access(path.join(job.cwd, "side-effect")), /ENOENT/);
  await run("edit", { path: "a.mjs", edits: [{ oldText: bad, newText: good }] });
  await run("draft_test", { file: "./a.mjs" });
  assert.deepEqual(recorder.checks.map(c => c.state), ["passed", "unknown"]);
  assert.equal(recorder.verification, "unknown");
  await run("draft_test", { file: "b.mjs" });
  assert.equal(recorder.verification, "passed");
  const write = runtime.tools.find(t => t.name === "write");
  const args = { path: "file", content: job.lease };
  await write.execute("id", args);
  assert.equal(recorder.verification, "unknown");
  await fs.writeFile(path.join(job.cwd, "file"), "external");
  await write.execute("id", args);
  assert.equal(await fs.readFile(path.join(job.cwd, "file"), "utf8"), "external");
  await assert.rejects(write.execute("id", { ...args, content: "other" }), /CONFLICT/);
  await recorder.flush();
  const log = await fs.readFile(path.join(job.cwd, "..", "steps.json"), "utf8");
  assert(!log.includes(job.lease));
  assert.equal(JSON.parse(log).steps.length, 9);
});

test("MCP 长名称映射回原工具，代理只接收工具令牌，未知回执不重发", async t => {
  const toolLease = randomUUID();
  const original = "mcp_" + "x".repeat(60) + "_echo";
  const calls = [];
  const host = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + toolLease);
    if (req.url.endsWith("/list")) {
      res.end(JSON.stringify({ tools: [{ name: original, description: "test", inputSchema: { type: "object" } }] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    res.end(JSON.stringify({ status: "unknown" }));
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => host.close());
  const { runtime, bridge } = await fixture(t, "build", {
    sharedTools: true, toolLease, baseUrl: "http://127.0.0.1:" + host.address().port + "/v1/internal/model-proxy",
  });
  const name = bridge.names.at(-1);
  assert.ok(("mcp__nowadays__" + name).length <= 64);
  const tool = runtime.tools.at(-1);
  for (let i = 0; i < 2; i++) await assert.rejects(tool.execute("same", {}), /unknown/);
  assert.deepEqual(calls, [{ name: original, arguments: {}, callId: "same" }]);
});
