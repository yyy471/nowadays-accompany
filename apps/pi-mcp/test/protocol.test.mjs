import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NotificationSchema } from "@modelcontextprotocol/sdk/types.js";

test("v2 工程握手，仅公布通用工具，Pi 只读任务按幂等键执行一次，终态携带本轮 nonce", { timeout: 30000 }, async t => {
  const tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "engineering-protocol-"));
  const cwd = path.join(tmp.path, "draft");
  await fs.mkdir(cwd);
  const jobId = path.basename(tmp.path);
  const nonce = randomUUID(), lease = randomUUID(), toolLease = randomUUID();
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = { id: "test", model: "test", choices: [{ index: 0, delta: { role: "assistant",
      content: "ok " + lease + " " + toolLease }, finish_reason: "stop" }] };
    res.end("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    server.close();
    await tmp.remove();
  });
  const terminal = Promise.withResolvers();
  client.fallbackNotificationHandler = event => {
    if (event.method === "notifications/nowadays/engineering-terminal") terminal.resolve(NotificationSchema.parse(event).params);
  };
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url))] }));
  assert.deepEqual(client.getServerVersion(), { name: "nowadays-pi", version: "2" });
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
    ["engineering_task_cancel", "engineering_task_result", "engineering_task_start", "engineering_task_status"]);
  const job = { cwd, jobId, lease, toolLease, nonce, purpose: "review", protocolVersion: 1, executorId: "pi",
    apiFlavor: "openai-completions", modelName: "test", expiresAt: Date.now() + 25000, allowShell: true,
    sharedTools: true, baseUrl: "http://127.0.0.1:" + server.address().port + "/v1/internal/model-proxy" };
  const start = (meta, prompt = "review") => client.callTool({ name: "engineering_task_start",
    arguments: { extId: "draft", prompt }, _meta: { nowadays: meta } });
  assert.match((await start({ ...job, toolLease: lease })).structuredContent.error, /PROTOCOL_INVALID/);
  assert.match((await start({ ...job, protocolVersion: 2 })).structuredContent.error, /PROTOCOL_INVALID/);
  assert.equal((await start(job)).structuredContent.state, "running");
  assert.equal((await start(job)).structuredContent.jobId, jobId);
  assert.match((await start(job, "conflict")).structuredContent.error, /DUPLICATE/);
  const receipt = await terminal.promise;
  assert.equal(receipt.nonce, nonce);
  assert.equal(receipt.sequence, 1);
  assert.equal(receipt.state, "completed", receipt.summary);
  assert.equal(receipt.verification, "not_run");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].auth, "Bearer " + lease);
  assert.deepEqual(JSON.parse(requests[0].body).tools.map(tool => tool.function.name), ["read"]);
  const result = await client.callTool({ name: "engineering_task_result", arguments: { jobId } });
  assert.equal(result.structuredContent.state, "completed");
  for (const key of [lease, toolLease, nonce]) assert(!JSON.stringify(result).includes(key));
  const lookup = (action, token) => client.callTool({ name: "engineering_task_" + action, arguments: { jobId },
    _meta: { nowadays: { nonce: token } } });
  for (const action of ["status", "cancel"]) {
    await assert.rejects(lookup(action, randomUUID()), /PI_JOB_NOT_FOUND/);
    assert.deepEqual((await lookup(action, nonce)).structuredContent, receipt);
  }
});
