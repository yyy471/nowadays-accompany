import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { toolDispatchPolicy } from "../../src/application/conversation/tool-dispatcher.js";
import { createAdminTools } from "../../src/application/role/admin-tools.js";
import { taskPlanSchema, type TaskStep } from "../../src/domain/task-plan.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { turnCheckpoints, turnHost } from "../../src/application/conversation/turn-host.js";
import { createTaskPlan, getTaskPlan } from "../../src/storage/conversation/task-plans.js";
import { createFixture, type Fixture } from "../fixtures/conversation-fixture.js";

function withPlan(f: Fixture, steps: TaskStep[], run: (
  call: (name: string, args: Record<string, unknown>) => Promise<import("../../src/domain/conversation.js").ConversationToolOutcome>,
  plan: () => NonNullable<ReturnType<typeof getTaskPlan>>,
) => Promise<void>) {
  const { app, roleId, windowId } = f;
  return app.roleAccess.withStoreAsync(roleId, async ({ business, checkpoint }) => {
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "autonomous", stateVersionLoaded: 1 });
    const { taskId } = business.createTask({ roleId, goal: "核查配置", origin: "autonomous", initiatorExecutionId: executionId });
    business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
    createTaskPlan(business.db, taskId, taskPlanSchema.parse({ action: "plan", mode: "planned", steps }));
    const tools = createAdminTools({ ...app.services, builtinRoleId: roleId, now: () => new Date() });
    const runner = new AgentGraphRunner({
      ...turnHost(new ConversationStore(business.db, roleId), business), tools,
      resolveModel: () => { throw new Error("MODEL_NOT_EXPECTED"); },
      systemPrompt: () => "", signal: new AbortController().signal, checkRunning: () => {}, emitDelta: () => {},
      ensureTask: () => taskId, now: () => new Date(), purpose: "user_chat", meter: null,
    }, turnCheckpoints(checkpoint));
    let round = 0;
    return run(async (name, args) => {
      const result = await runner.toolsNode({
        roleId, windowId, executionId, taskId, round: ++round, messages: [], text: "",
        pendingCalls: [{ wireCallId: "call-" + round, name, arguments: args }], statePatch: {}, rounds: [],
        taskAction: null, modelCallId: null, wireMapping: {}, stopKind: null, successfulToolCalls: 0,
        progressNotes: 0, lastRoundEchoOnly: false,
      });
      return result.rounds![0]!.toolCalls[0]!.result;
    }, () => getTaskPlan(business.db, taskId)!);
  });
}

for (const check of ["result", "probe"] as const) {
  test("模型探测失败不通过 " + check + "，保留脱敏诊断，重测成功后可验收", async t => {
    const f = createFixture([]);
    t.after(() => f.close());
    let attempts = 0;
    f.app.services.modelServices.testForResource = async () => ({
      ok: ++attempts > 1, fingerprint: "offline", elapsedMs: 5, testCallId: "test-" + attempts,
      ...(attempts === 1 && { error: { code: "MODEL_REQUEST_FAILED", message: "PRIVATE_DIAGNOSTIC" } }),
    });
    const target = { resourceId: "offline", model: "small" };
    await withPlan(f, [{
      key: "model", goal: "连通", tool: "app_model_test", target, check, ...(check === "probe" && { expected: { ok: true } }),
    }], async (call, plan) => {
      const first = await call("app_model_test", target);
      assert.equal(first.status, "failed");
      assert.equal(first.diagnosticCode, "MODEL_REQUEST_FAILED");
      assert.doesNotMatch(JSON.stringify(first), /PRIVATE_DIAGNOSTIC/);
      assert.deepEqual(first.adaptedResult, {
        ok: false, elapsedMs: 5, testCallId: "test-1", error: { code: "MODEL_REQUEST_FAILED", message: "模型测试失败，请在设置中检查连接和凭据" },
      });
      assert.equal(plan().current?.status, "failed");
      assert.equal((await call("app_settings", { action: "proxy_save", config: { mode: "off" } })).diagnosticCode, "TASK_STEP_UNVERIFIED");
      assert.equal((await call("app_model_test", target)).status, "success");
      assert.equal(plan().verified, true);
      assert.equal(attempts, 2);
    });
  });
}

test("MCP 探测可按返回工具数验收，资源配置和预置模型清单仅作回读", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { resourceId } = f.app.services.resources.create({
    kind: "mcp", name: "本地回声",
    config: { command: process.execPath, args: [path.resolve("tests/fixtures/pi-shared-mcp.mjs"), "sample", path.join(f.root, "echo.log")], env: {} },
  });
  const target = { action: "mcp_probe", resourceId };
  const modelList = { action: "model_list", resourceId: "sample" };
  const settings = createAdminTools({ ...f.app.services, now: () => new Date() }).find(tool => tool.name === "app_settings")!;
  assert.equal(toolDispatchPolicy(settings, target).readOnly, true);
  assert.equal(toolDispatchPolicy(settings, { action: "voice_save" }).readOnly, false);
  assert.equal(toolDispatchPolicy(settings, modelList).kinds.includes("probe"), false);
  f.app.services.modelServices.listModelsForResource = async () => ({ source: "preset", models: ["sample"] });
  await withPlan(f, [
    { key: "service", goal: "核实服务", tool: "app_resource_inspect", target: { resourceId }, check: "readback", expected: { enabled: true } },
    { key: "probe", goal: "读取工具", tool: "app_settings", target, check: "probe", expected: { ok: true, toolCount: 10 } },
    { key: "catalog", goal: "核实预置", tool: "app_settings", target: modelList, check: "readback", expected: { source: "preset", modelCount: 1 } },
  ], async (call, plan) => {
    await call("app_resource_inspect", { resourceId });
    const result = await call("app_settings", target);
    assert.equal(result.status, "success");
    assert.ok((result.adaptedResult as { tools: string[] }).tools.includes("echo"));
    assert.equal(plan().current?.key, "catalog");
    await call("app_settings", modelList);
    assert.equal(plan().verified, true);
  });
});

test("媒体连接可达但未就绪时保留具体探测信息，重试核对语音模型和生图工作流", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  let ready = false;
  f.app.services.voice.probe = async () => ({ probe: {
    protocol: "nowadays-tts-v1", model: "sample", service: "offline", ready, voices: null,
    capabilities: { referenceModes: [], presetVoices: false, languages: [], speed: null },
  } });
  f.app.services.sceneImageSettings.probe = async () => ({ elapsedMs: 5, probe: {
    reachable: true, workflowReady: ready, missingNodes: ready ? [] : ["missing"], comfyuiVersion: null, devices: [], models: [],
  } });
  const voice = { action: "voice_probe", roleId: f.roleId, resourceId: "voice" };
  const image = { action: "image_probe", roleId: f.roleId, resourceId: "image" };
  await withPlan(f, [
    { key: "voice", goal: "语音就绪", tool: "app_settings", target: voice, check: "probe", expected: { ready: true } },
    { key: "image", goal: "工作流齐全", tool: "app_settings", target: image, check: "probe", expected: { reachable: true, workflowReady: true } },
  ], async (call, plan) => {
    for (const target of [voice, image]) {
      ready = false;
      const outcome = await call("app_settings", target);
      assert.equal(outcome.status, "failed");
      assert.equal((outcome.adaptedResult as { ok: boolean }).ok, false);
      assert.ok((outcome.adaptedResult as { probe: unknown }).probe);
      assert.equal(plan().current?.status, "failed");
      ready = true;
      assert.equal((await call("app_settings", target)).status, "success");
    }
    assert.equal(plan().verified, true);
  });
});
