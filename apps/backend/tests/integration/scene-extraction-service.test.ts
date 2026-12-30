import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { buildSceneExtractionPrompt } from "../../src/application/conversation/roleplay/scene-extraction/index.js";
import { SceneExtractionService } from "../../src/application/conversation/scene-extraction-service.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import { defaultStageCardDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import type { ModelPort } from "../../src/domain/model.js";
import { normalizeWindowSceneState } from "../../src/domain/scene-ledger.js";
import { ModelCallStore } from "../../src/storage/conversation/model-call-store.js";
import { createFixture, deferred, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

function sample() {
  return {
    roleName: "阿澄", userLines: ["我们出发吧。"], reply: "*她走进车站。*",
    scene: normalizeWindowSceneState({}),
    preset: resolveEffectiveRolePreset(defaultStageCardDialoguePresetConfig()),
  };
}

function setup(t: TestContext, model: ModelPort, timeoutMs = 2000) {
  const fixture = createFixture([]);
  const { app, roleId, windowId } = fixture;
  const { resources, tokenUsage } = app.services;
  const { resourceId } = resources.create({
    kind: "model", name: "现场提取", config: {
      protocol: "openai-chat", baseUrl: "http://auxiliary.invalid/v1", provider: "deepseek",
      modelName: "default-only",
    },
  });
  const bindings = new ModelBindingResolver(app.appStore, app.roleAccess);
  const events: string[] = [];
  const allowed = [roleId];
  const config = { mode: "shadow" as const, resourceId, modelName: "deepseek-flash", roleIds: allowed, timeoutMs };
  const service = new SceneExtractionService(config, {
    roleAccess: app.roleAccess, bindings, now: () => new Date(),
    checkCredential: () => {}, canStart: () => true,
    isUnderMaintenance: id => resources.isUnderMaintenance(id),
    modelFactory(binding) {
      events.push(binding.capability, binding.resourceId, binding.modelName);
      return model;
    },
    claimModelCall(id, resource) {
      const claim = resources.claimModelCall(id, resource);
      events.push("claim");
      return { admitted: claim.admitted, release() { events.push("release"); claim.release(); } };
    },
    onModelCallFinished(event) { events.push(event.status); tokenUsage.recordCall(event); },
  });
  t.after(async () => { await service.close(); await fixture.close(); });
  const start = () => app.roleAccess.withStore(roleId, ({ business }) =>
    business.createExecution({ roleId, windowId, triggerType: "user_message" }).executionId);
  const records = () => app.appStore.db.prepare(`SELECT model_name, category, status, input_tokens,
    cached_tokens, output_tokens FROM token_usage_records WHERE resource_id = ? ORDER BY rowid`).all(resourceId);
  return { app, roleId, resources, resourceId, service, bindings, start, records, events, config };
}

test("读取显式的角色范围和型号，提取不执行工具、不落场景，逐调用结算累计用量", async t => {
  const model = new ScriptedChatModel([[
    { type: "usage", inputTokens: 21, cachedTokens: 9 },
    { type: "text_delta", text: '{"changes":[{"field":"location","value":"车站","source":"R1","quote":"她走进车站"}]}' },
    { type: "usage", inputTokens: 21, outputTokens: 13 },
    { type: "completed", stopReason: "stop", rawResponse: "不得副本留存" },
  ]]);
  const { app, roleId, resourceId, service, bindings, start, records, events, config } = setup(t, model);
  const executionId = start();
  config.roleIds.push("not-granted");
  config.modelName = "not-authorized";
  assert.equal(service.forRole("not-granted"), null);
  const route = service.forRole(roleId)!;
  assert.equal(route.mode, "shadow");
  assert.match(route.bindingKey, /^[a-f0-9]+$/);
  assert.equal(bindings.resolveChat(roleId).modelName, "offline-chat");
  const result = await route.extract(executionId, sample(), new AbortController().signal);
  assert.deepEqual(result, { patch: { timeAndScene: { location: "车站" } }, rejected: [] });
  assert.deepEqual(events, ["claim", "scene_extraction", resourceId, "deepseek-flash", "succeeded", "release"]);
  const [request] = model.requests;
  assert.equal(request!.resourceId, resourceId);
  assert.equal(request!.messages.length, 1);
  assert.deepEqual(request!.tools, []);
  assert.deepEqual(request!.sampling, { reasoningEffort: "off" });
  assert.deepEqual(records(), [{ model_name: "deepseek-flash", category: "dialogue", status: "succeeded",
    input_tokens: 21, cached_tokens: 9, output_tokens: 13 }]);
  app.roleAccess.withStore(roleId, ({ business }) => {
    const call = business.db.prepare(`SELECT c.raw_response_json, m.counted FROM model_calls c
      JOIN call_metering m ON c.model_call_id=m.call_id WHERE c.execution_id=? AND c.call_kind='other'`)
      .get(executionId) as { raw_response_json: string; counted: number };
    assert.equal(call.counted, 0);
    const { elapsedMs, ...summary } = JSON.parse(call.raw_response_json).rawResponse;
    assert.ok(elapsedMs >= 0);
    assert.deepEqual(summary, { purpose: "scene_extraction", mode: "shadow", hasPatch: true,
      candidateCount: 1, acceptedCount: 1, rejectedCount: 0, rejectedByCode: {}, rejectedByField: {}, appliedFields: ["location"] });
    assert.equal(business.db.prepare("SELECT COUNT(*) FROM message_scene_snapshots").pluck().get(), 0);
    assert.equal(business.db.prepare("SELECT COUNT(*) FROM pending_model_usage").pluck().get(), 0);
  });
});

test("长文在每个边界只发一次辅助请求，投递原文不超过 8192，末尾反转保留待核标记", async t => {
  const lengths = [8191, 8192, 8193, 16_384, 32_768, 65_536];
  const change = { field: "location", source: "R1", quote: "她走进车站", value: "车站" };
  const model = new ScriptedChatModel(Array.from({ length: lengths.length + 1 }, () => [
    { type: "text_delta", text: JSON.stringify({ changes: [change] }) }, { type: "completed", stopReason: "stop" },
  ]));
  const { roleId, service, start, records } = setup(t, model, 10_000);
  for (const [i, length] of lengths.entries()) {
    const begin = "*她走进车站。*";
    const reply = begin + "风".repeat(length - begin.length);
    const result = await service.forRole(roleId)!.extract(start(), { ...sample(), userLines: [], reply }, new AbortController().signal);
    assert.equal(result.patch?.timeAndScene?.location, "车站", JSON.stringify({ length, result }));
    assert.equal(model.requests.length, i + 1);
    const wire = JSON.parse(model.requests[i]!.messages[0]!.content as string);
    const windows = wire.sources.R1;
    assert.equal(Array.isArray(windows), length > 8192);
    const sent = typeof windows === "string" ? windows.length :
      windows.reduce((n: number, item: { text: string }) => n + item.text.length, 0);
    assert.ok(sent <= 8192 && sent > 0);
    assert.equal(records().length, i + 1);
  }
  const invalid = await service.forRole(roleId)!.extract(start(), {
    ...sample(), reply: "*她走进车站。*" + "路灯亮着。".repeat(4000) + "*她转身离开车站。*",
  }, new AbortController().signal);
  assert.equal(invalid.patch, null);
  assert.ok(invalid.rejectedFields?.includes("location"));
  assert.equal(model.requests.length, lengths.length + 1);
  const refused = await service.forRole(roleId)!.extract(start(), { ...sample(), userLines: Array(33).fill("收到") },
    new AbortController().signal);
  assert.equal(refused.diagnosticReason, "SCENE_EXTRACTION_INPUT_TOO_LONG");
  assert.equal(model.requests.length, lengths.length + 1);
});

test("模型预算收窄后只采信最终实际投递的区间，连最小窗口都超限时不试发", async t => {
  const model = new ScriptedChatModel([[
    { type: "text_delta", text: JSON.stringify({ changes: [
      { field: "location", source: "R1", quote: "她走进车站", value: "车站" },
      { field: "note", source: "R1", quote: "木门边有朵白花", value: "白花" },
    ] }) },
    { type: "completed", stopReason: "stop" },
  ]]);
  const { app, roleId, service, start, resourceId, records } = setup(t, model, 10_000);
  const input = { ...sample(), userLines: [],
    reply: "*她走进车站。*" + "风".repeat(12_000) + "。*木门边有朵白花。*" + "雨".repeat(6900) };
  const limit = (maxInputChars: number) => app.appStore.updateResource({ resourceId, enabled: true, config: {
    protocol: "openai-chat", baseUrl: "http://auxiliary.invalid/v1", provider: "deepseek", modelName: "default-only", maxInputChars,
  } });
  const run = () => service.forRole(roleId)!.extract(start(), input, new AbortController().signal);
  assert.match(buildSceneExtractionPrompt(input)!.user, /木门边有朵白花/u);
  limit(11_000);
  const result = await run();
  assert.equal(result.patch?.timeAndScene?.location, "车站");
  assert.equal(result.patch?.appendNotes, undefined);
  assert.ok(result.rejectedFields?.includes("note"));
  assert.doesNotMatch(model.requests[0]!.messages[0]!.content as string, /木门边有朵白花/u);
  limit(4000);
  assert.equal((await run()).diagnosticReason, "SCENE_EXTRACTION_BUDGET_EXCEEDED");
  assert.equal(model.requests.length, 1);
  assert.equal(records().length, 1);
});

test("提取诊断仅按白名单字段与错误码统计，不能回显未知字段、证据或私密原文", async t => {
  const model = new ScriptedChatModel([[
    { type: "text_delta", text: JSON.stringify({ changes: [
      { field: "location", value: "车站", source: "R1", quote: "她走进车站" },
      { field: "action", value: "私密动作", source: "R1", quote: "私密动作" },
      { field: "私密字段", value: "私密值", source: "R1", quote: "私密值" },
    ] }) }, { type: "completed", stopReason: "stop" },
  ]]);
  const { app, roleId, service, start } = setup(t, model);
  const executionId = start();
  await service.forRole(roleId)!.extract(executionId, sample(), new AbortController().signal);
  const record = app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(
    "SELECT raw_response_json FROM model_calls WHERE execution_id=?").pluck().get(executionId) as string);
  assert.doesNotMatch(record, /私密|车站|我们出发/u);
  const trace = JSON.parse(record).rawResponse;
  assert.deepEqual([trace.candidateCount, trace.acceptedCount, trace.rejectedCount], [3, 1, 2]);
  assert.deepEqual(trace.rejectedByField, { action: 1, unknown: 1 });
  assert.deepEqual(trace.rejectedByCode, { INVALID_EVIDENCE: 1, UNKNOWN_FIELD: 1 });
});

test("选用后维护、停用、服务换站或来信超量均不外发，不回退到对话绑定", async t => {
  const model = new ScriptedChatModel([]);
  const { app, roleId, resources, resourceId, service, start, records, events } = setup(t, model);
  const executionId = start();
  const selected = service.forRole(roleId)!;
  const run = (input = sample()) => selected.extract(executionId, input, new AbortController().signal);
  assert.deepEqual((await run({ ...sample(), userLines: Array(33).fill("甲") })).rejected, ["SCENE_EXTRACTION_INPUT_UNAVAILABLE"]);
  resources.beginMaintenance(resourceId);
  assert.equal(service.forRole(roleId), null);
  assert.equal((await run()).patch, null);
  resources.endMaintenance(resourceId);
  resources.update(resourceId, { enabled: false });
  assert.equal(service.forRole(roleId), null);
  assert.equal((await run()).patch, null);
  app.appStore.updateResource({ resourceId, enabled: true, config: {
    protocol: "openai-chat", baseUrl: "http://another.invalid/v1",
  } });
  assert.notEqual(service.forRole(roleId)!.bindingKey, selected.bindingKey);
  assert.equal((await run()).patch, null);
  assert.deepEqual([model.requests, events, records()], [[], [], []]);
});

test("辅助模型登记失败不发出请求，释放一次，且不计一次未发生的消耗", async t => {
  const model = new ScriptedChatModel([]);
  const { app, service, roleId, start, records, events } = setup(t, model);
  const executionId = start();
  app.roleAccess.withStore(roleId, ({ business }) => business.db.exec(
    "CREATE TRIGGER deny_aux BEFORE INSERT ON model_calls BEGIN SELECT RAISE(ABORT,'blocked'); END;"));
  assert.equal((await service.forRole(roleId)!.extract(executionId, sample(), new AbortController().signal)).patch, null);
  assert.deepEqual(model.requests, []);
  assert.deepEqual(records(), []);
  assert.equal(events.filter(e => e === "release").length, 1);
});

test("拒绝工具、残缺流、无效 JSON，合法空变化单独记成功", async t => {
  const model = new ScriptedChatModel([
    [{ type: "usage", inputTokens: 4 }, { type: "tool_call", callId: "forbidden", name: "action", arguments: {} }],
    [{ type: "text_delta", text: '{"changes":[]}' }],
    [{ type: "text_delta", text: "{}" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: '{"changes":[]}' }, { type: "completed", stopReason: "stop" }],
  ]);
  const { roleId, service, start, records } = setup(t, model);
  const run = () => service.forRole(roleId)!.extract(start(), sample(), new AbortController().signal);
  assert.deepEqual((await run()).rejected, ["SCENE_EXTRACTION_TOOL_REJECTED"]);
  assert.deepEqual((await run()).rejected, ["SCENE_EXTRACTION_INCOMPLETE"]);
  assert.deepEqual((await run()).rejected, ["INVALID_RESPONSE"]);
  assert.deepEqual(await run(), { patch: null, rejected: [] });
  assert.deepEqual(records().map(row => (row as { status: string }).status), ["failed", "failed", "failed", "succeeded"]);
});

for (const interrupt of ["cancel", "timeout", "stop"] as const) {
  test(`辅助提取 ${interrupt} 及时返回，慢流仍受维护保护，结算后才释放`, { timeout: 5000 }, async t => {
    const started = deferred<AbortSignal>();
    const finish = deferred<void>();
    const { roleId, service, start, resources, resourceId, records, events } = setup(t, {
      async *stream(request) {
        yield { type: "usage", inputTokens: 3 };
        started.resolve(request.signal!);
        await finish.promise;
        yield { type: "usage", outputTokens: 2 };
      },
    }, interrupt === "timeout" ? 40 : 2000);
    const parent = new AbortController();
    const executionId = start();
    const route = service.forRole(roleId)!;
    const result = route.extract(executionId, sample(), parent.signal);
    const signal = await started.promise;
    assert.equal(service.forRole(roleId), null);
    assert.equal((await route.extract(executionId, sample(), parent.signal)).patch, null);
    if (interrupt === "cancel") parent.abort();
    if (interrupt === "stop") service.cancelRole(roleId);
    assert.deepEqual((await result).rejected,
      [interrupt === "timeout" ? "SCENE_EXTRACTION_TIMEOUT" : "SCENE_EXTRACTION_CANCELLED"]);
    assert.equal(signal.aborted, true);
    assert.equal(service.isBusy(roleId), true);
    assert.deepEqual(resources.inflightRoleIds(resourceId), [roleId]);
    assert.deepEqual(records(), []);
    finish.resolve();
    assert.equal(await resources.waitForRoleInflightIdle(roleId, 1000), true);
    assert.equal(service.isBusy(roleId), false);
    assert.deepEqual(records(), [{ model_name: "deepseek-flash", category: "dialogue", status: "failed",
      input_tokens: 3, cached_tokens: 0, output_tokens: 2 }]);
    assert.deepEqual(events.slice(-2), ["failed", "release"]);
  });
}

test("宿主关闭中止不配合取消的提取流，只结算已知用量，迟到不二次写库", { timeout: 5000 }, async t => {
  const started = deferred<void>();
  const finish = deferred<void>();
  const drained = deferred<void>();
  const { roleId, service, start, resources, resourceId, records, events } = setup(t, {
    async *stream() {
      try {
        yield { type: "usage", inputTokens: 5 };
        started.resolve();
        await finish.promise;
        yield { type: "usage", outputTokens: 17 };
      } finally { drained.resolve(); }
    },
  });
  const pending = service.forRole(roleId)!.extract(start(), sample(), new AbortController().signal);
  await started.promise;
  await service.close();
  assert.deepEqual((await pending).rejected, ["SCENE_EXTRACTION_CANCELLED"]);
  assert.deepEqual(resources.inflightRoleIds(resourceId), []);
  assert.equal(service.forRole(roleId), null);
  finish.resolve();
  await drained.promise;
  assert.deepEqual(records(), [{ model_name: "deepseek-flash", category: "dialogue", status: "failed",
    input_tokens: 5, cached_tokens: 0, output_tokens: 0 }]);
  assert.equal(events.filter(e => e === "release").length, 1);
});

test("对话与提取共用服务时，任务恢复只解析真正承担主决策的型号", async t => {
  const model = new ScriptedChatModel([[
    { type: "text_delta", text: '{"changes":[]}' }, { type: "completed", stopReason: "stop" },
  ]]);
  const { app, roleId, service, start, bindings, resourceId } = setup(t, model);
  const executionId = start();
  const taskId = app.roleAccess.withStore(roleId, ({ business }) => {
    const { taskId } = business.createTask({ roleId, goal: "继续原任务" });
    business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
    business.grantResourceContinuation({ roleId, taskId, resourceId });
    const calls = new ModelCallStore(business.db, roleId);
    const modelCallId = calls.startModelCall({ executionId, taskId, resourceId, protocol: "openai-chat",
      modelName: "old-primary", callKind: "primary_decision" });
    calls.finishModelCall({ modelCallId, status: "succeeded", errorCode: null });
    return taskId;
  });
  await service.forRole(roleId)!.extract(executionId, sample(), new AbortController().signal);
  assert.equal(model.requests.length, 1);
  assert.equal(bindings.resolveChatForTask(roleId, taskId)?.modelName, "old-primary");
});
