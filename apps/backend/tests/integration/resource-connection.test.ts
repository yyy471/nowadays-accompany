import assert from "node:assert/strict";
import { createServer } from "node:http";
import { toolDispatchPolicy } from "../../src/application/conversation/tool-dispatcher.js";
import type { WorkflowCheck } from "../../src/domain/scene-image-settings.js";
import test from "node:test";
import { createAdminTools } from "../../src/application/role/admin-tools.js";
import { listen } from "../../src/bootstrap/app.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

function setup() {
  const f = createFixtureWithModel(new ScriptedChatModel([]), { disablePresetAssistant: false, presetAssetsDir: "tests/fixtures" });
  const seat = f.app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const { activity, resources } = f.app.services;
  const tools = createAdminTools({ ...f.app.services, builtinRoleId: seat, now: () => new Date() });
  const resourceId = resources.listBindings(f.roleId).find(binding => binding.capability === "chat_model")!.resourceId;
  const config = { ...resources.get(resourceId).config, baseUrl: "http://updated.invalid/v1" };
  const invoke = (name: string, args: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(args, {
    roleId: seat, windowId: "test", executionId: "test", taskId: "test", signal: new AbortController().signal,
  });
  const update = () => invoke("app_resource_update", { resourceId, config, resumeRoles: true });
  return { ...f, activity, resources, resourceId, config, invoke, update };
}

for (const scenario of ["已停机", "用户接管", "代办恢复", "并发修改", "新增依赖"] as const) {
  test("主角色维护连接等待在途调用，复查版本与暂停归属：" + scenario, async () => {
    const f = setup();
    const { resources, resourceId, activity, roleId } = f;
    const claim = resources.claimModelCall(roleId, resourceId);
    try {
      if (scenario === "已停机") activity.requestStop(roleId);
      const before = resources.get(resourceId);
      const update = f.update();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(resources.isUnderMaintenance(resourceId), true);
      assert.equal(activity.view(roleId).state, "stopped");
      assert.deepEqual(resources.get(resourceId), before);
      assert.equal((await f.update()).diagnosticCode, "RESOURCE_MAINTENANCE");
      if (scenario === "用户接管") activity.requestStop(roleId);
      if (scenario === "并发修改") resources.update(resourceId, { name: "另一笔变更" });
      if (scenario === "新增依赖") {
        const plan = resources.maintenancePlan.bind(resources);
        resources.maintenancePlan = (id, input) => ({ ...plan(id, input), pauseRoleIds: ["new-role"] });
      }
      claim.release();
      const result = await update;
      assert.equal(resources.isUnderMaintenance(resourceId), false);
      if (scenario === "并发修改" || scenario === "新增依赖") {
        assert.equal(result.diagnosticCode, scenario === "并发修改" ? "RESOURCE_REVISION_CONFLICT" : "RESOURCE_MAINTENANCE");
        assert.deepEqual(resources.get(resourceId).config, before.config);
      } else {
        assert.equal(result.status, "success");
        assert.equal(resources.get(resourceId).config.baseUrl, f.config.baseUrl);
      }
      assert.equal(activity.view(roleId).state, ["已停机", "用户接管"].includes(scenario) ? "stopped" : "active");
    } finally {
      claim.release();
      await f.close();
    }
  });
}

test("生图代办查目录、按版本局部绑定和逐用途探测，不转交原图与路径", async t => {
  const f = setup();
  const { roleId, invoke } = f;
  let contents = "PRIVATE_INPUT";
  let onFetch: (() => void) | undefined;
  const upstream = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/userdata?")) return res.end(JSON.stringify(["private-dir/test.json"]));
    if (req.url?.startsWith("/userdata/")) {
      onFetch?.();
      return res.end(JSON.stringify({
        "1": { class_type: "Draw", inputs: { text: contents } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
        "7": { class_type: "BackgroundOnlyNode", inputs: { text: contents } },
        "8": { class_type: "SaveImage", inputs: { images: ["7", 0] } },
      }));
    }
    if (req.url === "/object_info") return res.end(JSON.stringify({
      Draw: { input: { required: { text: ["STRING"] } }, output: ["IMAGE"] },
      SaveImage: { input: { required: { images: ["IMAGE"] } }, output_node: true },
    }));
    if (req.url === "/system_stats") return res.end("{}");
    res.writeHead(404).end();
  });
  t.after(async () => { upstream.closeAllConnections(); upstream.close(); await f.close(); });
  const port = await listen(upstream, 0, "127.0.0.1");
  const { serviceId } = f.app.services.imageServices.create({ name: "测试",
    config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:" + port } });
  const catalog = { action: "image_workflows", resourceId: serviceId };
  const settings = createAdminTools({ ...f.app.services, now: () => new Date() }).find(tool => tool.name === "app_settings")!;
  assert.equal(toolDispatchPolicy(settings, catalog).readOnly, true);
  assert.ok(!toolDispatchPolicy(settings, catalog).kinds.includes("probe"));
  const list = await invoke("app_settings", catalog);
  const { id } = (list.adaptedResult as { items: {id: string}[] }).items[0]!;
  const info = await invoke("app_settings", { ...catalog, config: { id } });
  const { hash } = info.adaptedResult as {hash: string};
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.match(JSON.stringify(info), /1\.text/);
  const set = (patch: object) => invoke("app_role_scene_image_set", { roleId, ...patch });
  const person = { id, hash, output: "2", mapping: { prompt: "1.text" }, negativeMode: "keep" };
  const background = { ...person, output: "8", mapping: { prompt: "7.text" } };
  const first = await set({ serviceId, modelType: "text2img", modelPath: "private-dir/model", workflows: { person } });
  assert.equal(first.status, "success", JSON.stringify(first.adaptedResult));
  const second = await set({ workflows: { background } });
  assert.equal(second.status, "success");
  const query = await invoke("app_role_records_query", { roleId, kind: "scene_image" });
  assert.equal((query.adaptedResult as { settings: { workflows: { person: { hash: string } } } }).settings.workflows.person.hash, hash);
  const probe = { action: "image_probe", roleId, resourceId: serviceId };
  const all = await invoke("app_settings", probe);
  assert.equal(all.status, "failed");
  const checks = (all.adaptedResult as {probe: {workflowChecks: WorkflowCheck[]}}).probe.workflowChecks;
  assert.deepEqual(checks.map(c => [c.kind, c.status, c.outputNodeId]), [
    ["person", "ready", "2"], ["background", "invalid", "8"], ["reference", "unbound", null],
  ]);
  assert.deepEqual(checks[1]?.missingNodes, ["BackgroundOnlyNode"]);
  const one = await invoke("app_settings", { ...probe, config: { kind: "person" } });
  assert.equal(one.status, "success");
  assert.doesNotMatch(JSON.stringify([list, info, first, second, query, all, one]), /PRIVATE_INPUT|private-dir|class_type|127\.0\.0\.1/);
  assert.equal((await set({ workflow: {} })).diagnosticCode, "SCENE_WORKFLOW_MODE_CONFLICT");
  assert.equal((await set({ secret: "test" })).diagnosticCode, "CREDENTIALS_VIA_SETTINGS_ONLY");
  assert.equal((await invoke("app_settings", { ...catalog, config: { path: "private-dir/test.json" } })).status, "failed");
  contents = "CHANGED";
  assert.equal((await set({ workflows: { person } })).diagnosticCode, "IMAGE_WORKFLOW_CHANGED");
  contents = "PRIVATE_INPUT";
  onFetch = () => f.app.services.sceneImageSettings.patch(roleId, { width: 784 });
  assert.equal((await set({ workflows: { person } })).diagnosticCode, "IMAGE_SETTINGS_CHANGED");
  assert.equal(f.app.services.sceneImageSettings.get(roleId).settings?.width, 784);
  const cleared = await set({ workflows: null, workflow: null });
  assert.equal((cleared.adaptedResult as {modeChanged: boolean}).modeChanged, true);
});

test("设置页与角色工具局部修改过场图，保留其他参数并允许显式清空", async () => {
  const f = setup();
  try {
    const port = await listen(f.app.server, 0, "127.0.0.1");
    const url = "http://127.0.0.1:" + port + "/v1/roles/" + f.roleId + "/scene-image";
    const put = (changes: object) => fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(changes) });
    const { serviceId } = f.app.services.imageServices.create({ name: "样例", config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:1" } });
    const initial = { serviceId, modelType: "text2img", modelPath: "test.safetensors", basePrompt: "金发",
      negativePrompt: "自定义", width: 800, height: 960, seed: 123, autoGenerateEnabled: true, outfitPrompts: { daily: "白裙" } };
    assert.equal((await put(initial)).status, 200);
    const result = await f.invoke("app_role_scene_image_set", { roleId: f.roleId, width: 768 });
    assert.equal(result.status, "success");
    assert.equal((await put({ autoGenerateEnabled: false, seed: null })).status, 200);
    const settings = f.app.services.sceneImageSettings.get(f.roleId).settings!;
    assert.deepEqual({ ...settings, ...initial, width: 768, seed: null, autoGenerateEnabled: false }, settings);
  } finally { await f.close(); }
});
