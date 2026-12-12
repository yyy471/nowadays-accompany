/**
 * 在 apps/backend 执行 node --import tsx scripts/verify/compare-pi-turns.ts。
 * 可加 --scenario=slow 单测，也可加 --repeat=3 轮换先后次序，记录各轮首段延迟。
 * 只用隔离安装、脚本模型和内存工具，结果写入仓库 test-results。禁止连接真实提供方。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import type { TurnEngineFactory } from "../../src/application/conversation/turn-engine.js";
import type { AgentRunResult, ConversationTool } from "../../src/domain/conversation.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixtureWithModel, deferred, GatedChatModel, ScriptedChatModel, withStorage } from "../../tests/fixtures/conversation-fixture.js";
import { createPiTurnEngine, unguardedPause } from "./pi-turn-engine.js";

const sdk = new URL("../../../pi-mcp/node_modules/@earendil-works/pi-agent-core/package.json", import.meta.url);
const version: string = JSON.parse(fs.readFileSync(sdk, "utf8")).version;
assert.equal(version, "1.6.1", "Pi Core 已升级，请重新核对试验接口");
const output = fileURLToPath(new URL("../../../../test-results/backend-material/pi-turn-comparison.json", import.meta.url));
const nativeEngine: TurnEngineFactory = (deps, checkpoints) => new AgentGraphRunner(deps, checkpoints);
const scenarios = ["text", "tool", "pause", "interrupt", "cancel", "slow", "paused-receipt", "rebind",
  "restore-tools", "restore-model", "tool-failure"] as const;
type Scenario = typeof scenarios[number];
const choose = process.argv.find(arg => arg.startsWith("--scenario="))?.slice("--scenario=".length);
const selected = scenarios.filter(item => choose === undefined || choose === item);
assert.ok(selected.length, "未知场景，可用 " + scenarios.join(", "));
const repeat = Number(process.argv.find(arg => arg.startsWith("--repeat="))?.slice("--repeat=".length) ?? 1);
assert.ok(Number.isSafeInteger(repeat) && repeat >= 1 && repeat <= 20);
const call = (name: string, args = {}): ModelEvent => ({ type: "tool_call", name, callId: "call-" + name, arguments: args });
function round(events: ModelEvent[]): ModelEvent[] {
  return [...events, { type: "usage", inputTokens: 12, cachedTokens: 2, outputTokens: 4 },
    { type: "completed", stopReason: events.some(item => item.type === "tool_call") ? "tool_calls" : "stop" }];
}
function script(scenario: Scenario) {
  const complete = round([{ type: "text_delta", text: "看过了。" }, { type: "text_delta", text: "已核对。" }]);
  if (scenario === "interrupt") return new GatedChatModel();
  if (scenario === "text") return new ScriptedChatModel([complete]);
  if (scenario === "pause") return new ScriptedChatModel([
    round([call("task_pause", { reason: "请指定目录" }), call("write")]),
    round([{ type: "text_delta", text: "请指定目录。" }]),
  ]);
  return new ScriptedChatModel([round([call("write")]), complete]);
}

async function compare(scenario: Scenario, engine: "node" | "pi") {
  const model = script(scenario);
  const trace: string[] = [];
  const calls: string[] = [];
  const visible: string[] = [];
  const signals: string[] = [];
  const segmentEnds: (string | null)[] = [];
  const usage: unknown[] = [];
  const checkpointOrder: string[] = [];
  const adapter = engine === "pi" ? createPiTurnEngine(trace) : nativeEngine;
  const begin = deferred<void>();
  const release = deferred<void>();
  const returned = deferred<void>();
  const background = scenario === "slow" || scenario === "paused-receipt";
  let resolveCount = 0;
  let firstDeltaMs: number | null = null;
  let replayCount = 0;
  let recovery: { error: string; requests: number; calls: number; repairedBy: string } | null = null;
  const tools: ConversationTool[] = [
    {
      name: "task_pause", source: "task", requiresTask: true, description: "暂停任务",
      inputSchema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
      async execute(_args, ctx) {
        ctx.checkDispatch?.();
        calls.push("pause");
        return { status: "success", adaptedResult: { paused: true } };
      },
    },
    {
      name: "write", source: "extension", recorded: true, description: "仅向本轮内存列表写入一项",
      inputSchema: { type: "object", properties: {} },
      async execute(_args, ctx) {
        ctx.onDispatch?.();
        calls.push("write");
        if (scenario === "cancel") begin.resolve();
        if (background || scenario === "cancel") await release.promise;
        if (scenario === "tool-failure") throw new Error("OFFLINE_TOOL_AFTER_DISPATCH");
        return { status: "success", adaptedResult: { saved: true } };
      },
    },
  ];
  const createTurnEngine: TurnEngineFactory = (host, store) => ({
    async run(input) {
      const checkpoints = Object.create(store) as typeof store;
      const start = performance.now();
      const deps: typeof host = {
        ...host, tools,
        resolveModel() {
          const bound = host.resolveModel();
          resolveCount++;
          // 注入点模拟下一模型轮换绑，不对运行中的用户角色执行设置写入。
          return scenario === "rebind" && resolveCount > 1 ? { ...bound, modelName: "offline-rebound" } : bound;
        },
        onToolBackgrounded() {
          host.onToolBackgrounded?.();
          signals.push("backgrounded");
          begin.resolve();
        },
        onBackgroundToolSettled(result) {
          signals.push("settled:" + result.outcome.status);
          host.onBackgroundToolSettled?.(result);
        },
        emitDelta(delta) {
          firstDeltaMs ??= Number((performance.now() - start).toFixed(2));
          visible.push(delta);
          host.emitDelta(delta);
        },
        onModelCallFinished(event) {
          usage.push({ status: event.status, model: event.modelName, usage: event.usage });
          host.onModelCallFinished?.(event);
        },
      };
      const save = checkpoints.saveCheckpoint.bind(checkpoints);
      const interrupted = new Error("PROBE_STOP_AFTER_SAVE");
      let stop = scenario === "restore-tools" ? "tools" : scenario === "restore-model" ? "model" : null;
      checkpoints.saveCheckpoint = (step, next, state, at) => {
        save(step, next, state, at);
        checkpointOrder.push(next);
        if (stop === next) {
          stop = null;
          throw interrupted;
        }
      };
      try {
        let result: AgentRunResult;
        try {
          result = await adapter(deps, checkpoints).run(input);
        } catch (error) {
          if (error !== interrupted) throw error;
          assert.equal(calls.length, scenario === "restore-model" ? 1 : 0);
          assert.equal(model.requests.length, 1);
          const resume = { ...input, resume: true };
          let resumeEngine = adapter;
          if (scenario === "restore-tools" && engine === "pi") {
            await assert.rejects(adapter(deps, checkpoints).run(resume), (err: Error) => {
              assert.match(err.message, /Cannot continue from message role: assistant/);
              recovery = { error: err.message, requests: model.requests.length, calls: calls.length, repairedBy: "AgentGraphRunner" };
              return true;
            });
            assert.equal(calls.length, 0);
            assert.equal(model.requests.length, 1);
            trace.push("host:explicit-repair");
            resumeEngine = nativeEngine;
          }
          result = await resumeEngine(deps, checkpoints).run(resume);
        }
        segmentEnds.push(result.segment.stopKind);
        const counts = () => [model.requests.length, calls.length, usage.length, visible.length, checkpointOrder.length];
        const before = counts();
        const restored = await adapter(deps, checkpoints).run({ ...input, resume: true });
        assert.deepEqual(restored, result);
        assert.deepEqual(counts(), before);
        replayCount++;
        return result;
      } catch (error) {
        if (error instanceof Error) trace.push(error.message);
        signals.push(error instanceof Error && "code" in error ? String(error.code) : String(error));
        throw error;
      } finally { returned.resolve(); }
    },
  });
  const fixture = createFixtureWithModel(model, {
    createTurnEngine, typingMs: 1, batchDelayMs: 5, toolForegroundWaitMs: background ? 30 : 0,
  });
  const { app, roleId, windowId } = fixture;
  const submit = (content: string) => app.conversation.submitMessage(roleId, windowId,
    { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
  const deadline = new AbortController();
  const wait = (promise: Promise<void>) => Promise.race([
    promise, delay(10_000, undefined, { signal: deadline.signal }).then(() => { throw new Error("PROBE_TIMEOUT " + signals); }),
  ]);
  try {
    submit("核对一项内容");
    if (model instanceof GatedChatModel) {
      await wait(model.started.promise);
      submit("先回应新消息");
      model.release.resolve();
    }
    if (background || scenario === "cancel") {
      await wait(begin.promise);
      const [task] = app.conversation.listTasks(roleId);
      assert.equal(task?.status, "active");
      if (scenario === "cancel") {
        app.conversation.cancelTask({ roleId, taskId: task.taskId });
      } else if (scenario === "paused-receipt") {
        await wait(returned.promise);
        // 模拟宿主在工具退出前台、真实回执到达前暂停任务。
        await delay(0);
        withStorage(fixture, ({ business }) => {
          assert.equal(business.db.prepare("SELECT status FROM executions").pluck().get(), "superseded");
          business.pauseTask({ roleId, taskId: task.taskId, endReason: "USER_WAIT" });
        });
      }
      release.resolve();
      await wait(returned.promise);
    }
    await wait(app.conversation.waitForIdle(roleId));
    const ledger = withStorage(fixture, ({ business: { db } }) => ({
      events: db.prepare("SELECT event_type FROM execution_stream_events ORDER BY stream_event_id").pluck().all(),
      statuses: db.prepare("SELECT trigger_type,status FROM executions ORDER BY rowid").all(),
      metering: db.prepare("SELECT call_kind,counted FROM call_metering ORDER BY rowid").all(),
      tools: db.prepare("SELECT status,diagnostic_code FROM tool_results ORDER BY rowid").all(),
      tasks: db.prepare("SELECT status FROM tasks ORDER BY rowid").pluck().all(),
      models: db.prepare("SELECT status,usage_json FROM model_calls WHERE call_kind='primary_decision' ORDER BY rowid").all(),
    }));
    const page = app.services.messages.list(roleId, windowId, null, 20);
    const messages = page.items.filter(item => item.sender === "assistant").map(({ status, content }) => ({ status, content }));
    const requests = model.requests.map(request => ({
      model: request.modelName, tools: request.tools.map(tool => tool.name),
      messages: request.messages.map(item => ({ role: item.role,
        ...(item.role === "user" && { content: item.content }),
        ...(item.role === "assistant" && { calls: item.toolCalls?.map(tool => tool.name) }),
        ...(item.role === "tool" && { result: item.content, tool: item.toolName }),
      })),
    }));
    const observed = { calls, signals, segmentEnds, visible, requests, messages, ledger, usage, checkpointOrder, replayCount };
    const detail = JSON.stringify({ scenario, engine, ...observed, trace });
    const interrupted = scenario === "cancel" || scenario === "paused-receipt";
    assert.equal(replayCount, interrupted ? 0 : 1, detail);
    assert.equal(requests.length, scenario === "text" || interrupted ? 1 : 2, detail);
    assert.equal(usage.length, requests.length, detail);
    assert.equal(ledger.models.length, requests.length, detail);
    assert.deepEqual(calls, scenario === "text" || scenario === "interrupt" ? [] : scenario === "pause" ? ["pause"] : ["write"], detail);
    if (interrupted) {
      assert.equal(messages.some(item => item.status === "completed"), false, detail);
      assert.deepEqual(ledger.tasks, [scenario === "cancel" ? "failed" : "paused"], detail);
      assert.deepEqual(ledger.tools, [{ status: "success", diagnostic_code: null }], detail);
      assert.deepEqual(checkpointOrder, scenario === "cancel" ? ["tools", "model"] : ["tools"], detail);
      if (scenario === "cancel") assert.ok(ledger.events.includes("task_cancelled"), detail);
    } else {
      assert.equal(messages.at(-1)?.content, scenario === "pause" ? "请指定目录。" : scenario === "interrupt" ? "新回复" : "看过了。已核对。", detail);
    }
    if (scenario === "pause") {
      assert.deepEqual(segmentEnds, ["pause_requested"], detail);
      assert.match(JSON.stringify(requests), /TOOL_SKIPPED_AFTER_PAUSE/, detail);
      if (engine === "pi") assert.ok(trace.includes("blocked:write"), detail);
    }
    if (scenario === "interrupt") assert.ok(signals.includes("EXECUTION_SUPERSEDED"), detail);
    if (scenario === "rebind") assert.equal(requests[1]!.model, "offline-rebound", detail);
    if (scenario === "restore-model") {
      assert.match(JSON.stringify(requests[1]!.messages.at(-1)), /saved/, detail);
      if (engine === "pi") assert.equal(trace.filter(item => item === "pi:agent_start").length, 2);
    }
    if (background) {
      assert.equal(signals[0], "backgrounded", detail);
      assert.deepEqual([...signals].sort(), ["TOOL_BACKGROUNDED", "backgrounded", "settled:success"], detail);
    }
    if (scenario === "tool-failure") assert.match(JSON.stringify(ledger.tools), /unknown/, detail);
    if (calls.includes("write")) {
      assert.equal(ledger.tools.length, 1, detail);
      assert.equal(ledger.metering.filter(row => (row as {call_kind:string}).call_kind === "tool").length, 1, detail);
    }
    return { observed, firstDeltaMs, trace, recovery };
  } finally {
    deadline.abort();
    release.resolve();
    if (model instanceof GatedChatModel) model.release.resolve();
    await fixture.close();
  }
}

const unguarded = await unguardedPause();
assert.deepEqual(unguarded, { actions: ["task_pause", "write"], requests: 2 });
async function comparePair(scenario: Scenario, sample: number) {
  const piFirst = sample % 2 === 0;
  const first = await compare(scenario, piFirst ? "pi" : "node");
  const second = await compare(scenario, piFirst ? "node" : "pi");
  const [node, pi] = piFirst ? [second, first] : [first, second];
  if (scenario === "slow") {
    // 工具一离开前台就放行真实回执。比较两边的结算结果，单独保留其与前台退出之间的先后差异。
    const withoutOrder = ({ signals, ...rest }: typeof node.observed) => rest;
    assert.deepEqual(withoutOrder(pi.observed), withoutOrder(node.observed), scenario);
    assert.deepEqual(node.observed.signals, ["backgrounded", "TOOL_BACKGROUNDED", "settled:success"]);
    assert.deepEqual(pi.observed.signals, ["backgrounded", "settled:success", "TOOL_BACKGROUNDED"]);
    for (const side of [node, pi]) assert.equal(side.observed.ledger.events.filter(event => event === "tool_result_saved").length, 1);
    console.log("slow-boundary", node.observed.signals, pi.observed.signals);
  } else if (scenario === "restore-model") {
    // 原生 runner 的首轮恢复选择会移除旧 assistant。单节点适配器没有继承这一内部状态。
    const [initial, next] = node.observed.requests;
    const [user, receipt] = next!.messages;
    assert.deepEqual(next!.messages.map(item => item.role), ["user", "tool"]);
    assert.deepEqual(pi.observed, { ...node.observed, requests: [
      initial, { ...next, messages: [user, { role: "assistant", calls: ["write"] }, receipt] },
    ] }, scenario);
    console.log("restore-model roles", next!.messages.map(item => item.role), pi.observed.requests[1]!.messages.map(item => item.role));
  } else assert.deepEqual(pi.observed, node.observed, scenario);
  console.log(scenario, pi.observed.calls, pi.observed.checkpointOrder, pi.recovery ?? "", node.firstDeltaMs, pi.firstDeltaMs);
  return { scenario, sample, piFirst, node, pi };
}
const results = [];
for (let sample = 1; sample <= repeat; sample++) {
  for (const scenario of selected) results.push(await comparePair(scenario, sample));
}
function sourceLines(relative: string, before?: string) {
  const code = fs.readFileSync(new URL(relative, import.meta.url), "utf8");
  if (before) assert.ok(code.includes(before));
  return (before ? code.slice(0, code.indexOf(before)) : code).trimEnd().split("\n").length;
}
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify({
  version, repeat, unguarded,
  sourceLines: {
    adapter: sourceLines("./pi-turn-engine.ts", "/** 单独测量"),
    adapterAndRawControl: sourceLines("./pi-turn-engine.ts"),
    harness: sourceLines("./compare-pi-turns.ts"),
    retainedHost: sourceLines("../../src/application/conversation/agent-graph.ts"),
  },
  results,
  limitations: [
    "Pi 在真实脚本模型和内存工具之间调度。模型调用、工具派发、计量、暂停澄清和已完成检查点回读由宿主保留。",
    "未派发检查点的原始 Pi 恢复会被拒绝。该项后半段由 AgentGraphRunner 单独恢复。",
    "真实回执后的 model 检查点可以用 Pi 续跑。但单节点适配器没有复用原循环内部的首轮恢复标记，续跑请求多带一条 assistant 工具调用消息。",
    "慢工具在退到后台后立即结算。Pi 先生成错误工具消息再交还控制权，宿主收到退出信号的时机晚于该结算。",
    "每批至多一个实际调用。换绑在模型解析边界模拟。回执到达前的暂停用任务存储接口设置。首个增量耗时从引擎开始到首次宿主 emitDelta，仅供离线比较。",
    "流式演出由宿主转发，Pi 收到聚合结果。比较各轮模型、工具、会话消息和用量，不包含系统提示、供应商缓存、图片、真实费用与联网模型。",
    "源码行数含空行和注释，适配器仍使用原模型、工具和收尾节点，不能删去宿主文件。",
  ],
}, null, 2) + "\n");
console.log("隔离对照记录", output);
