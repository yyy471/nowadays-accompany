import assert from "node:assert/strict";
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
