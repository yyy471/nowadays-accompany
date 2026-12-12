// 从 apps/backend 运行 node --import tsx scripts/verify/engineering-cli.mjs。
// 使用本机两个 CLI、真实受管 MCP、隔离后端和脚本化回环上游，不读取个人模型配置。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { listen } from "../../src/bootstrap/app.ts";
import { EngineeringJobs } from "../../src/storage/conversation/engineering-jobs.ts";
import { createFixtureWithModel, ScriptedChatModel, withStorage } from "../../tests/fixtures/conversation-fixture.ts";

const credential = randomUUID();
const errors = [];
const calls = [];
let current;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  const body = JSON.parse(raw);
  const claude = req.url === "/v1/messages?beta=true";
  const step = calls.length + 1;
  const text = current.result;
  const id = "msg_" + step;
  const tool = current.tools.shift();
  const names = claude ? body.tools?.map(t => t.name.replace(/^mcp__nowadays__/, ""))
    : body.tools?.find(t => t.name === "mcp__nowadays")?.tools?.map(t => t.name);
  try {
    assert.ok(claude ? req.headers["x-api-key"] === credential : req.headers.authorization === "Bearer " + credential);
    assert.equal(req.url, current.agent === "claude" ? "/v1/messages?beta=true" : "/v1/responses");
    assert.equal(body.model, current.agent === "claude" ? "claude-sonnet-4-6" : "gpt-5.4");
    assert.ok(body.stream && !raw.includes(credential));
    if (current.readOnly) assert.deepEqual(names, ["read"]);
    if (tool) assert.ok(names.includes(tool[0]), "missing " + tool[0]);
    if (!current.round && current.previous) assert.ok(raw.includes(current.previous), "missing CLI history");
    if (current.readOnly) assert.ok(!raw.includes("SECRET_WRITER_MARKER"));
    if (!tool && current.expects) assert.ok(raw.includes(current.expects), "missing " + current.expects);
  } catch (err) { errors.push(err.message); }
  current.round++;
  calls.push({ agent: current.agent, tool: tool?.[0] ?? "done", count: names?.length });
  if (current.fault === "unauthorized") {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "fixture" } }));
  }
  if (current.fault === "timeout" || current.fault === "cancel") return;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const events = claude ? messagesFrames() : responsesFrames();
  if (current.fault === "truncated") events.splice(1);
  for (const [i, event] of events.entries()) {
    const data = claude ? event : { ...event, sequence_number: i };
    res.write("event: " + event.type + "\ndata: " + JSON.stringify(data) + "\n\n");
  }
  res.end();

  function messagesFrames() {
    const msg = { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 31, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
    const block = tool
      ? { type: "tool_use", id: "toolu_demo_" + step, name: "mcp__nowadays__" + tool[0], input: {} }
      : { type: "text", text: "" };
    const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool[1]) } : { type: "text_delta", text };
    return [
      { type: "message_start", message: msg },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
  }

  function responsesFrames() {
    const part = { type: "output_text", text, annotations: [] };
    const item = tool
      ? { type: "function_call", id: "fc_demo_" + step, call_id: "call_demo_" + step, name: tool[0],
          namespace: "mcp__nowadays", arguments: JSON.stringify(tool[1]), status: "completed" }
      : { type: "message", id, status: "completed", role: "assistant", content: [part] };
    const response = { id: "resp_" + step, object: "response", created_at: Math.floor(Date.now()/1000), model: body.model,
      status: "completed", output: [item], usage: { input_tokens: 31, output_tokens: 5, total_tokens: 36,
        input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 0 } } };
    const messages = tool ? [
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    ] : [
      { type: "response.content_part.added", item_id: id, output_index: 0, content_index: 0, part: { ...part, text: "" } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: id, delta: text },
      { type: "response.output_text.done", output_index: 0, content_index: 0, item_id: id, text },
      { type: "response.content_part.done", item_id: id, output_index: 0, content_index: 0, part },
    ];
    return [
      { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0,
        item: { ...item, status: "in_progress", ...(tool ? { arguments: "" } : { content: [] }) } },
      ...messages,
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ];
  }
});

const f = createFixtureWithModel(new ScriptedChatModel([[{ type: "text_delta", text: "收到" },
  { type: "completed", stopReason: "stop" }]]), { disablePresetAssistant: false, presetAssetsDir: "tests/fixtures", piLeaseMs: 15000 });
const { app } = f;
const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng").roleId;
const windowId = app.services.roles.initializeRole(roleId).defaultWindowId;
const main = { ...f, roleId, windowId };
const { managedEngineering: engineering, resources, engineeringPool: pool, extensions } = app.services;
try {
  const port = await listen(upstream, 0, "127.0.0.1");
  const apiPort = await listen(app.server, 0, "127.0.0.1");
  const members = [["openai-responses", "gpt-5.4"], ["anthropic-messages", "claude-sonnet-4-6"]].map(([protocol, modelName]) => ({
    enabled: true, modelName, resourceId: resources.create({kind: "model", name: protocol, secret: credential,
      config: { baseUrl: "http://127.0.0.1:" + port + "/v1", protocol } }).resourceId,
  }));
  const executors = ["codex", "claude"].map(id => ({id, enabled: true, allowedMembers: null}));
  const view = pool.update({ enabled: true, members, executors, allowShell: false });
  for (const {id} of executors) {
    const probe = await fetch("http://127.0.0.1:" + apiPort + "/v1/engineering/executors/" + id + "/probe", {method:"POST"});
    const info = await probe.json();
    assert.equal(info.installed, true, id + " " + JSON.stringify(info));
    assert.equal(view.executors.find(e => e.id === id).readiness, "ready");
    console.log("probe", id, info.version);
  }
  const [binding] = resources.listBindings(roleId);
  resources.replaceBindings(roleId, [{ capability:"mcp", resourceId: binding.resourceId },
    { capability:"chat_model", resourceId: members[0].resourceId, modelName:"offline" }]);
  app.services.activity.resume(roleId);
  await app.conversation.waitForIdle(roleId, 30000);
  const ctx = withStorage(main, ({business}) => {
    const {executionId} = business.createExecution({roleId, windowId, triggerType:"user_message"});
    const {taskId} = business.createTask({roleId, goal:"工程适配器集成验收", initiatorExecutionId:executionId});
    business.linkExecutionTask({roleId, taskId, executionId, relation:"initiates"});
    return {roleId, windowId, taskId, executionId, signal:new AbortController().signal};
  });
  const tools = await engineering.tools(roleId, ctx.taskId);
  assert.equal(tools.length, 5);
  const invoke = (action, input, toolCallId = randomUUID()) =>
    tools.find(t => t.name === "engineering_task_" + action).execute(input, {...ctx, toolCallId});
  async function run(agent, input, plan, result, expected = {}) {
    const action = input.jobId ? "continue" : "start";
    const operation = {executorId: agent, prompt: "完成受控工程样例的本轮操作", ...input};
    const toolCallId = randomUUID();
    current = {agent, tools: plan.slice(), result, round:0, readOnly: input.purpose === "review", ...expected};
    const started = await invoke(action, operation, toolCallId);
    assert.equal(started.status, "success", JSON.stringify(started));
    const {jobId} = started.adaptedResult;
    const replay = await invoke(action, operation, toolCallId);
    assert.equal(replay.adaptedResult.jobId, jobId);
    assert.equal((await invoke(action, {...operation,prompt:"修改已登记参数"},toolCallId)).diagnosticCode, "ENGINEERING_DISPATCH_CONFLICT");
    for (let i=0; i<1000; i++) {
      const job = app.roleAccess.withStore(roleId, ({business}) => new EngineeringJobs(business.db).find(jobId));
      if (job.status === "running") { await delay(50); continue; }
      const record = { agent, purpose:job.purpose, mode:job.continuationMode, status:job.status,
        verification:job.verification, requests:current.round, digest:job.outputDigest?.slice(0,12) };
      console.log(JSON.stringify(record));
      assert.deepEqual(errors, []);
      assert.equal(job.status,"completed",job.summary + " " + JSON.stringify(calls));
      assert.equal(job.summary,result);
      assert.equal(current.round,plan.length + 1);
      assert.equal(job.executorId,agent);
      assert.ok(job.outputDigest);
      const receipt = await invoke("result",{jobId});
      assert.equal(receipt.adaptedResult.outputDigest,job.outputDigest);
      assert.ok(receipt.adaptedResult.diagnostics.every(code => /^ENGINEERING_[A-Z_]+$/.test(code)));
      assert.equal(receipt.adaptedResult.steps.length, plan.length);
      return job;
    }
    throw Error("ENGINEERING_CLI_ACCEPTANCE_TIMEOUT");
  }
  const entry = value => "export const answer=" + value + "; export default () => {};";
  const write = (path,content) => ["write",{path,content}];
  const test = ["draft_test",{file:"check.mjs"}];
  const read = ["read",{path:"entry.mjs"}];
  const first = await run("codex",{extId:"sample",acceptance:["answer 为 42"]},[
    write("manifest.json",JSON.stringify({version:"v1",entry:"entry.mjs",ui:[]})),
    write("entry.mjs",entry(41)),
    write("check.mjs","import assert from 'node:assert/strict';import {answer} from './entry.mjs';assert.equal(answer,42);console.log('OK_FIXTURE');"),
    test,
  ],"SECRET_WRITER_MARKER");
  assert.equal(first.verification,"failed");
  assert.throws(()=>engineering.publishCandidate(roleId,first.jobId),{code:"ENGINEERING_NOT_PUBLISHABLE"});
  const review = await run("claude",{jobId:first.jobId,purpose:"review"},[read],"EXPECTED_42",{expects:"answer=41"});
  assert.equal(review.outputDigest,first.outputDigest);
  assert.throws(()=>engineering.publishCandidate(roleId,review.jobId),{code:"ENGINEERING_NOT_PUBLISHABLE"});
  const fixed = await run("codex",{jobId:first.jobId,reviewJobId:review.jobId},[
    write("entry.mjs",entry(42)), test,
  ],"REVISED_42",{previous:"SECRET_WRITER_MARKER",expects:"OK_FIXTURE"});
  assert.equal(fixed.continuationMode,"native");
  assert.notEqual(fixed.outputDigest,first.outputDigest);
  assert.equal(fixed.verification,"passed");
  const check = await run("claude",{jobId:fixed.jobId,purpose:"review"},[read],"REVIEW_PASSED",{expects:"answer=42"});
  assert.equal(check.continuationMode,"artifact");
  assert.equal(check.outputDigest,fixed.outputDigest);
  assert.equal((await invoke("continue",{jobId:fixed.jobId,reviewJobId:review.jobId,prompt:"使用错误版本"})).diagnosticCode,"ENGINEERING_REVIEW_MISMATCH");
  const next = await run("claude",{jobId:fixed.jobId},[read],"FRESH_CLAUDE");
  const continued = await run("claude",{jobId:next.jobId},[test],"CLAUDE_CONTINUED",{previous:"FRESH_CLAUDE",expects:"OK_FIXTURE"});
  assert.equal(continued.continuationMode,"native");
  assert.equal(continued.verification,"passed");
  const candidate = engineering.publishCandidate(roleId,fixed.jobId);
  await extensions.publishWork(candidate.extId,fixed.jobId,candidate.outputDigest);
  assert.match(JSON.stringify(extensions.source({extId:"sample",file:"entry.mjs"})),/answer=42/);
  const ledger = app.appStore.db.prepare("SELECT executor_id,COUNT(*) AS n FROM token_usage_records WHERE task_id=? AND status='succeeded' GROUP BY executor_id").all(ctx.taskId);
  assert.equal(ledger.reduce((sum,row)=>sum+row.n,0),calls.length);
  assert.equal(ledger.length,2);
  // 每个故障使用新的成员，避免上一轮预期中的源冷却影响下一种情形。
  for (const agent of ["codex", "claude"]) {
    for (const [fault, status] of [["truncated", "failed"], ["unauthorized", "failed"], ["cancel", "cancelled"], ["timeout", "timed_out"]]) {
      const modelName = agent === "codex" ? "gpt-5.4" : "claude-sonnet-4-6";
      const protocol = agent === "codex" ? "openai-responses" : "anthropic-messages";
      const { resourceId } = resources.create({ kind: "model", name: agent + "-" + fault, secret: credential,
        config: { protocol, baseUrl: "http://127.0.0.1:" + port + "/v1" } });
      pool.update({ members: [{ resourceId, modelName, enabled: true }] });
      current = { agent, tools: [], result: "unexpected", round: 0, fault };
      const started = await invoke("start", { executorId: agent, extId: "sample", prompt: "本轮预期发生中断" });
      assert.equal(started.status, "success", JSON.stringify(started));
      const { jobId } = started.adaptedResult;
      const deadline = Date.now() + 30000;
      let cancelled = false;
      while (engineering.running().some(job => job.jobId === jobId)) {
        if (Date.now() > deadline) throw Error("ENGINEERING_FAULT_TEST_TIMEOUT");
        if (fault === "cancel" && current.round && !cancelled) {
          cancelled = true;
          await invoke("cancel", { jobId });
        }
        await delay(50);
      }
      const job = (await invoke("result", { jobId })).adaptedResult;
      console.log(JSON.stringify({ agent, fault, state: job.state, requests: current.round }));
      assert.deepEqual(errors, []);
      assert.equal(job.state, status);
      assert.equal(current.round, 1, "中断不能触发第二次上游调用");
      assert.ok(!job.outputDigest);
      assert.throws(() => engineering.publishCandidate(roleId, jobId), { code: "ENGINEERING_NOT_PUBLISHABLE" });
    }
  }
  console.log(JSON.stringify({ success: true, realUpstream: false, ledger, published: extensions.get("sample").version }));
} finally {
  await f.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
