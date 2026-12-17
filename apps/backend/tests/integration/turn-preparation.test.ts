import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { TurnPreparation, type PreparationContext, type PreparationSteps } from "../../src/application/conversation/turn-preparation.js";
import type { AgentToolCatalog } from "../../src/application/conversation/tool-catalog-types.js";
import { McpToolClient } from "../../src/mcp/client.js";
import { addBinding, createFixture, createFixtureWithModel, deferred, disableResourceDirect, GatedChatModel,
  ScriptedChatModel, seedEvent, withStorage } from "../fixtures/conversation-fixture.js";

function context(controller = new AbortController()): PreparationContext {
  return { roleId: "r", windowId: "w", executionId: "e", signal: controller.signal,
    deadline: 45_000, inputRevision: "私有消息编号" };
}

function steps(close = async () => {}): PreparationSteps<string> {
  return {
    waitForStage: async () => {},
    freeze: () => "当前卡",
    attachments: async () => new Map(),
    tools: async () => ({ tools: [], warnings: [], skillBriefs: [], close }),
    authorize: () => {},
    recall: { kind: "independent", run: async () => ({ briefs: [], warning: null }) },
  };
}

test("四个独立闸门同刻启动，冻结后才复核工具，耗时接近最慢分支", { timeout: 5000 }, async () => {
  let now = 0, closed = 0;
  const gates = Array.from({ length: 4 }, () => deferred<void>());
  const timeline: string[] = [];
  const enter = async (i: number) => { timeline.push(i + "@" + now); await gates[i]!.promise; };
  const plan = steps(async () => { closed++; });
  const run = new TurnPreparation(() => now).prepare(context(), {
    waitForStage: () => enter(0),
    freeze: () => { timeline.push("冻结@" + now); return "冻结卡"; },
    attachments: async () => { await enter(1); return new Map(); },
    tools: async (signal, register) => { await enter(2); return plan.tools(signal, register); },
    recall: { kind: "independent", run: async () => { await enter(3); return { briefs: [], warning: null }; } },
    authorize: snapshot => { timeline.push(snapshot + "授权@" + now); },
  });
  await tick();
  assert.deepEqual([...timeline].sort(), ["0@0", "1@0", "2@0", "3@0"]);
  for (const i of [1, 0, 3, 2]) { now += 10; gates[i]!.resolve(); await tick(); }
  const prepared = await run;
  assert.deepEqual(timeline.slice(4), ["冻结@20", "冻结卡授权@40"]);
  const { attachmentsReadyAt, stageReadyAt, recallReadyAt, toolsReadyAt, readyAt } = prepared.metrics;
  assert.deepEqual([attachmentsReadyAt, stageReadyAt, recallReadyAt, toolsReadyAt], [10, 20, 30, 40]);
  assert.ok(readyAt < (attachmentsReadyAt + stageReadyAt + recallReadyAt + toolsReadyAt) / 2);
  assert.doesNotMatch(JSON.stringify(prepared.metrics), /私有消息编号|冻结卡/);
  await Promise.all([prepared.dispose(), prepared.dispose()]);
  assert.equal(closed, 1);
});

test("剧情日期检索等到冻结，召回超时降级，迟到的卡与检索结果不改写请求", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stage = deferred<void>(), recall = deferred<void>(), started = deferred<AbortSignal>();
  let card = "旧阶段", calls = 0;
  const run = new TurnPreparation(() => 0, 100).prepare(context(), {
    ...steps(), waitForStage: () => stage.promise, freeze: () => card,
    recall: { kind: "afterFreeze", run: async (snapshot, signal) => {
      assert.equal(snapshot, "过渡阶段");
      calls++;
      started.resolve(signal);
      await recall.promise;
      return { briefs: [], warning: "迟到原文" };
    } },
  });
  await tick();
  assert.equal(calls, 0);
  card = "过渡阶段";
  stage.resolve();
  const signal = await started.promise;
  t.mock.timers.tick(100);
  const prepared = await run;
  assert.equal(signal.aborted, true);
  card = "迟到阶段";
  recall.resolve();
  await tick();
  assert.equal(prepared.snapshot, "过渡阶段");
  assert.deepEqual(prepared.recall, { briefs: [], warning: "MEMORY_RECALL_TIMEOUT" });
  assert.equal(calls, 1);
  await prepared.dispose();
});

test("自动召回超时后主模型只请求一次，迟到向量不改提示也不产生检索记录", { timeout: 10000 }, async t => {
  const model = new GatedChatModel();
  const started = deferred<AbortSignal>(), release = deferred<void>();
  const f = createFixtureWithModel(model, {
    embeddingQueryTimeoutMs: 30_000,
    embeddingPort: {
      modelKey: "offline:late-recall",
      async embed(texts, signal) {
        assert.ok(signal);
        started.resolve(signal);
        await release.promise;
        return texts.map(() => new Float32Array([1, 0]));
      },
    },
  });
  t.after(async () => { release.resolve(); model.release.resolve(); await f.close(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.app.conversation.submitMessage(f.roleId, f.windowId, { content: "还记得灯塔吗？",
    submissionId: randomUUID(), sourcePlatform: "nowadays" });
  t.mock.timers.tick(0);
  const signal = await started.promise;
  assert.equal(model.requests.length, 0);
  t.mock.timers.tick(6_500);
  await model.started.promise;
  t.mock.timers.reset();
  assert.ok(signal.aborted);
  const sent = JSON.stringify(model.requests);
  assert.doesNotMatch(sent, /灯塔的私有回忆|这条回忆不应出现/);
  seedEvent(f, { title: "灯塔", content: "灯塔的私有回忆", summary: "这条回忆不应出现", occurredAt: "2026-11-03T01:00:00.000Z" });
  release.resolve();
  await tick();
  assert.equal(JSON.stringify(model.requests), sent);
  model.release.resolve();
  await f.app.conversation.waitForIdle(f.roleId);
  assert.equal(model.requests.length, 1);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM model_calls").pluck().get(), 1);
    assert.equal(db.prepare("SELECT count(*) FROM retrieval_queries").pluck().get(), 0);
  });
});

test("目录初始化半途失败会撤销附件与复核等待，释放临时句柄", async () => {
  const pending = deferred<void>();
  let closed = 0, frozen = 0;
  const signals: AbortSignal[] = [];
  const run = new TurnPreparation(() => 0).prepare(context(), {
    ...steps(), waitForStage: signal => { signals.push(signal); return pending.promise; },
    freeze: () => { frozen++; return "卡"; },
    attachments: async signal => { signals.push(signal); await pending.promise; return new Map(); },
    tools: async (_, register) => {
      register(async () => { closed++; });
      throw new Error("CATALOG_INITIALIZATION_FAILED");
    },
  });
  await assert.rejects(run, /CATALOG_INITIALIZATION_FAILED/);
  assert.equal(closed, 1);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  pending.resolve();
  await tick();
  assert.equal(frozen, 0);
});

for (const cause of ["cancel", "timeout", "attachment", "lateCatalog", "authorization"] as const) {
  test("失败或取消只关闭本轮新建目录一次 " + cause, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const parent = new AbortController();
    const gate = deferred<void>();
    let closed = 0;
    const catalog: AgentToolCatalog = { tools: [], warnings: [], skillBriefs: [], close: async () => { closed++; } };
    const run = new TurnPreparation(() => 0).prepare(context(parent), {
      ...steps(),
      tools: async () => { if (cause === "lateCatalog") await gate.promise; return catalog; },
      attachments: async () => {
        if (cause !== "authorization") await gate.promise;
        if (cause === "attachment") throw new Error("ATTACHMENT_FILE_MISSING");
        return new Map();
      },
      authorize: () => { throw new Error("TURN_TOOL_AUTHORIZATION_CHANGED"); },
    });
    if (cause !== "authorization") await tick();
    if (cause === "timeout") t.mock.timers.tick(45_000);
    else if (cause === "attachment") gate.resolve();
    else if (cause !== "authorization") parent.abort(new Error("CANCELLED"));
    await assert.rejects(run, (error: Error & { code?: string }) =>
      (error.code ?? error.message) === ({ timeout: "TURN_PREPARATION_TIMEOUT", authorization: "TURN_TOOL_AUTHORIZATION_CHANGED",
        attachment: "ATTACHMENT_FILE_MISSING", cancel: "CANCELLED", lateCatalog: "CANCELLED" })[cause]);
    gate.resolve();
    await tick();
    assert.equal(closed, 1);
  });
}

test("真实领取的图片文件丢失时阻止主模型请求，保留失败原因", { timeout: 10000 }, async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const [image] = await f.app.services.attachments.upload(f.roleId, [{ fileName: "photo.png",
    data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") }]);
  await unlink(withStorage(f, storage => path.join(storage.paths.attachmentsDir, image!.attachmentId + ".png")));
  f.app.conversation.submitMessage(f.roleId, f.windowId, { content: "图上有什么？", attachmentIds: [image!.attachmentId],
    submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await f.app.conversation.waitForIdle(f.roleId);
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
  assert.equal(withStorage(f, ({ business: { db } }) => db.prepare(
    "SELECT json_extract(payload_json, '$.errorCode') FROM execution_stream_events WHERE event_type='execution_failed'"
  ).pluck().get()), "ATTACHMENT_FILE_MISSING");
});

for (const cancel of [true, false]) {
  test("真实目录发现只列工具，" + (cancel ? "中途取消立即关闭连接" : "授权撤销后阻止请求"), { timeout: 10000 }, async t => {
    const f = createFixture([], { typingMs: 30_000 });
    const listing = deferred<void>(), release = deferred<void>(), closed = deferred<void>();
    t.after(async () => { release.resolve(); await f.close(); });
    const resource = f.app.services.resources.create({ kind: "mcp", name: "离线目录",
      config: { command: process.execPath, args: ["--version"], env: {} } });
    addBinding(f, "mcp", resource.resourceId);
    const callTool = t.mock.fn();
    const close = t.mock.fn(async () => { closed.resolve(); });
    t.mock.method(McpToolClient, "connect", async () => ({
      listTools: async () => {
        listing.resolve();
        await release.promise;
        return [{ name: "offline", description: "离线工具", inputSchema: {} }];
      },
      callTool, close,
    }));
    const submit = (content: string) => f.app.conversation.submitMessage(f.roleId, f.windowId,
      { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    submit("查看目录");
    await listing.promise;
    if (cancel) {
      f.app.conversation.updateInputState({ roleId: f.roleId, windowId: f.windowId, clientId: "test", typing: true });
      submit("先停一下");
      await closed.promise;
    } else {
      disableResourceDirect(f, resource.resourceId);
    }
    release.resolve();
    await f.app.conversation.waitForQuiescent(f.roleId);
    await tick();
    assert.equal(close.mock.callCount(), 1);
    assert.equal(callTool.mock.callCount(), 0);
    assert.equal((f.model as ScriptedChatModel).requests.length, 0);
    if (!cancel) assert.equal(withStorage(f, ({ business: { db } }) =>
      db.prepare("SELECT json_extract(payload_json, '$.errorCode') FROM execution_stream_events WHERE event_type='execution_failed'")
        .pluck().get()), "TURN_TOOL_AUTHORIZATION_CHANGED");
  });
}
