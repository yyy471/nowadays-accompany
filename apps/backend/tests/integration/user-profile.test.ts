import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { HttpClient } from "../../src/cli/client.js";
import { runCli } from "../../src/cli/commands.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";

const profile = { callName: "林远", persona: "收集古代地图\n喜欢纸艺。" };
const custom = { callName: "沈公子", persona: "来自山间书院。" };
const globalUrl = "/v1/user-profile";
const settings = { source: "custom", knowledge: "known", profile: custom } as const;

test("用户资料 HTTP 校验、并发冲突、独立保存、重启和删除隔离", async () => {
  const f = createFixture([]);
  try {
    const base = await start(f);
    const url = "/v1/roles/" + f.roleId + "/user-profile";
    const get = (path: string) => api(base, "GET", path);
    const put = (path: string, body: object) => api(base, "PUT", path, { expectedRevision: 0, ...body });
    assert.deepEqual((await get(globalUrl)).body, { revision: 0, profile: { callName: "", persona: "" } });
    assert.deepEqual((await get(url)).body, { revision: 0, source: "global", knowledge: "natural",
      profile: { callName: "", persona: "" }, globalCallName: "" });
    assert.equal((await put(globalUrl, { profile: { ...profile, age: 30 } })).status, 400);
    assert.equal((await put(url, { ...settings, source: "other" })).status, 400);
    assert.equal((await put(url, { ...settings, profile: { ...custom, callName: "甲\n乙" } })).status, 400);
    assert.equal((await put("/v1/roles/" + randomUUID() + "/user-profile", settings)).status, 404);
    assert.equal((await put(globalUrl, { profile })).status, 200);
    assert.equal(errorCode(await put(globalUrl, { profile: custom })), "USER_PROFILE_REVISION_CONFLICT");
    assert.deepEqual(f.app.roleAccess.userProfile(f.roleId), { userCallName: profile.callName });
    const other = f.app.services.roles.createRole({ displayName: "另一位", definition: { text: "路人" } });
    const client = new HttpClient(base);
    assert.deepEqual(await runCli(["user-profile", "get"], client), { revision: 1, profile });
    await runCli(["user-profile", "put", "--role", f.roleId, "--json", JSON.stringify({ expectedRevision: 0, ...settings })], client);
    assert.deepEqual(await runCli(["user-profile", "get", "--role", f.roleId], client), (await get(url)).body);
    assert.equal(errorCode(await put(url, { ...settings, source: "off" })), "USER_PROFILE_REVISION_CONFLICT");
    assert.deepEqual((await get(url)).body, { ...settings, revision: 1, globalCallName: profile.callName });
    assert.deepEqual(f.app.roleAccess.userProfile(other.roleId), { userCallName: profile.callName });
    assert.doesNotMatch((await get("/v1/roles/" + f.roleId)).raw, /山间书院|纸艺/);
    const config = f.app.config;
    await f.app.close();
    const reopened = createBackendApp(config, { disableMemoryRuntime: true, disablePresetAssistant: true });
    try {
      assert.deepEqual(reopened.roleAccess.userProfile(f.roleId), { userCallName: custom.callName, userPersona: custom.persona });
      assert.deepEqual(reopened.services.roles.globalUserProfile().profile, profile);
      reopened.services.activity.requestStop(f.roleId);
      await reopened.services.roleDeletion.remove(f.roleId, true);
      assert.equal(reopened.appStore.getMeta("user-profile:" + f.roleId), null);
      assert.deepEqual(reopened.roleAccess.userProfile(other.roleId), { userCallName: profile.callName });
    } finally { await reopened.close(); }
  } finally { await f.close(); }
});

test("运行中切换资料，直聊与手机下次执行取新值，不改写用户原话或旧消息", async () => {
  const model = new ScriptedChatModel(Array.from({ length: 5 }, () => [
    { type: "text_delta" as const, text: "好。" }, { type: "completed" as const, stopReason: "stop" as const },
  ]));
  const f = createFixtureWithModel(model);
  try {
    const { app, roleId, windowId } = f;
    const roles = app.services.roles;
    roles.updateDefinition(roleId, { definition: { text: "在等((user))和{{user}}。" } });
    roles.globalUserProfile({ expectedRevision: 0, profile });
    const ask = async (channel: "scene" | "phone", name: string, persona?: string) => {
      const before = model.requests.length;
      app.conversation.submitMessage(roleId, windowId, { channel, content: "原话((user))", sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForQuiescent(roleId);
      assert.equal(model.requests.length, before + 1);
      const wire = serializeModelRequest("openai-chat", "https://offline.invalid/v1", model.requests.at(-1)!);
      assert.ok(wire.includes(`在等${name}和${name}。`));
      assert.ok(wire.includes("原话((user))"));
      assert.equal(wire.includes("山间书院"), persona === custom.persona);
      assert.equal(wire.includes("古代地图"), persona === profile.persona);
    };
    await ask("scene", profile.callName);
    roles.roleUserProfile(roleId, { ...settings, expectedRevision: 0, source: "global" });
    await ask("phone", profile.callName, profile.persona);
    roles.roleUserProfile(roleId, { ...settings, expectedRevision: 1 });
    await ask("scene", custom.callName, custom.persona);
    roles.roleUserProfile(roleId, { ...settings, expectedRevision: 2, source: "off" });
    await ask("phone", "你");
    roles.globalUserProfile({ expectedRevision: 1, profile: { callName: "", persona: "" } });
    roles.roleUserProfile(roleId, { ...settings, expectedRevision: 3, source: "global" });
    await ask("scene", "你");
    assert.equal(roles.getRole(roleId).definition.text, "在等((user))和{{user}}。");
  } finally { await f.close(); }
});

test("导入酒馆卡和手动更换开场白使用同一称呼规则，卡内保留模板", async () => {
  const f = createFixture([]);
  try {
    const base = await start(f);
    f.app.services.roles.globalUserProfile({ expectedRevision: 0, profile });
    const form = new FormData();
    form.append("files", new Blob([JSON.stringify({ spec: "chara_card_v3", data: {
      name: "叶舟", description: "等候((user))", first_mes: "{{char}}看向((user))。", alternate_greetings: ["晚安，{{user}}。"],
    } })], { type: "application/json" }), "leaf.json");
    const response = await fetch(base + "/v1/roles/import-card", { method: "POST", body: form });
    assert.equal(response.status, 201);
    const { role } = await response.json() as { role: { roleId: string; defaultWindowId: string } };
    const opening = () => f.app.services.messages.list(role.roleId, role.defaultWindowId, null, 10).items[0]?.content;
    assert.equal(opening(), "叶舟看向林远。");
    f.app.services.roles.roleUserProfile(role.roleId, { ...settings, expectedRevision: 0 });
    assert.equal(opening(), "叶舟看向林远。");
    const url = "/v1/roles/" + role.roleId + "/windows/" + role.defaultWindowId + "/opening-greeting";
    assert.equal((await api(base, "PUT", url, { content: "你好，{{user}}。再见，((user))。" })).status, 200);
    assert.equal(opening(), "你好，沈公子。再见，沈公子。");
    assert.ok(JSON.stringify(f.app.services.roles.getRole(role.roleId)).includes("{{char}}看向((user))。"));
  } finally { await f.close(); }
});
