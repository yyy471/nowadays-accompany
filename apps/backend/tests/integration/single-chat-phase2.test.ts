import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { captureRoleTransfer } from "../../src/application/transfer/role-transfer-package.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { api, start } from "../fixtures/fixture-http.js";

test("新角色不指定通用文风，旧角色保存的 writing 只可由带版本的显式恢复清除", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const presets = new RoleDialoguePresetStore(business.db, f.roleId);
    const initial = presets.getConfig();
    assert.equal(initial.writing, undefined);
    const writing = { card: builtinWritingStyles[0]!, extra: "多用短句" };
    const first = presets.saveConfig({ expectedVersion: initial.version, writing }, null);
    const other = presets.saveConfig({ expectedVersion: first.version, replyPacing: "concise" }, null);
    assert.deepEqual(other.writing, writing);
    assert.throws(() => presets.saveConfig({ expectedVersion: first.version, writing: null }, null),
      { code: "ROLE_DIALOGUE_PRESET_VERSION_CONFLICT" });
    const restored = presets.saveConfig({ expectedVersion: other.version, writing: null }, null);
    assert.equal(restored.writing, undefined);
    assert.equal(restored.replyPacing, "concise");
    assert.equal(restored.version, other.version + 1);
  });
});

const script = (text: string) => [{ type: "text_delta" as const, text }, { type: "completed" as const, stopReason: "stop" as const }];

test("同场手动场记也按已完成回复自然衰减，余韵不携带潜台词", async t => {
  const f = createFixture(Array.from({ length: 3 }, () => script("“听见了。”[[nd:scene]]{}[[/nd:scene]]")));
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  const state = windowSceneStateSchema.parse({
    present: [{ kind: "role", name: "阿澄", mood: "失落", subtext: "在想一封旧信" }],
  });
  app.conversation.updateWindowSceneState(roleId, windowId, { state, expectedVersion: 0 });
  for (let i = 0; i < 3; i++) {
    app.conversation.submitMessage(roleId, windowId, { content: "窗边有风。", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
  }
  const prompts = (f.model as ScriptedChatModel).requests.map(r => r.turnContext ?? "");
  assert.equal(prompts.length, 3);
  for (const prompt of prompts.slice(0, 2)) {
    assert.match(prompt, /失落/u);
    assert.match(prompt, /在想一封旧信/u);
  }
  assert.match(prompts[2]!, /先前情绪余韵.*失落/u);
  assert.doesNotMatch(prompts[2]!, /在想一封旧信/u);
});

test("故事选择跨十二条原件、换日、重启仍在，暂缓后下一次续写不得代拆", { timeout: 25_000 }, async t => {
  const f = createFixture([script("你要不要拆开那封信？"), ...Array.from({ length: 16 }, (_, i) => script("树影移到了第" + i + "扇窗。"))]);
  const { roleId, windowId } = f;
  let app = f.app;
  t.after(async () => { if (app !== f.app) await app.close(); await f.close(); });
  const endpoint = "/v1/roles/" + roleId + "/windows/" + windowId + "/settings";
  assert.equal((await api(await start(f), "PATCH", endpoint, { dialogueMode: "story", storyAutoContinue: true })).status, 200);
  const submit = async (line?: string) => {
    if (line) app.conversation.submitMessage(roleId, windowId, { content: line, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    else app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
  };
  const status = () => app.roleAccess.withStore(roleId, ({ business }) =>
    business.db.prepare("SELECT status FROM story_player_choices WHERE window_id=?").pluck().all(windowId));
  await submit();
  assert.deepEqual(status(), ["open"]);
  for (let n = 0; n < 13; n++) await submit(n === 6 ? "次日回家。" : undefined);
  assert.deepEqual(status(), ["open"]);
  await app.close();
  const snapshot = captureRoleTransfer(app.config, roleId);
  assert.deepEqual(snapshot.tables.story_player_choices.map(row => row.status), ["open"]);
  assert.equal(Object.hasOwn(snapshot.tables, "scene_extraction_jobs"), false);
  app = createBackendApp(f.app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => f.model });
  await submit();
  const requests = (f.model as ScriptedChatModel).requests;
  assert.match(requests.at(-1)!.turnContext!, /待玩家决定.*拆开那封信/u);
  await submit("先别拆。");
  assert.deepEqual(status(), ["deferred"]);
  await submit();
  assert.match(requests.at(-1)!.turnContext!, /仍不得擅自执行.*先别拆/u);
  assert.deepEqual(status(), ["deferred"]);
});

test("删除最新故事问句时同事务失效，重新续写不恢复已撤的决定", async t => {
  const f = createFixture([script("你愿意接受这份委托吗？"), script("店门外下起小雨。")]);
  t.after(() => f.close());
  const { roleId, windowId, app } = f;
  const endpoint = "/v1/roles/" + roleId + "/windows/" + windowId + "/settings";
  assert.equal((await api(await start(f), "PATCH", endpoint, { dialogueMode: "story", storyAutoContinue: true })).status, 200);
  app.conversation.submitMessage(roleId, windowId, { content: "把信给我看看。", submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await app.conversation.waitForIdle(roleId);
  const reply = app.services.messages.list(roleId, windowId, null, 5).items.find(m => m.sender === "assistant")!;
  app.conversation.softDeleteLatestMessage(roleId, windowId, reply.messageId);
  app.roleAccess.withStore(roleId, ({ business }) => {
    assert.equal(business.db.prepare("SELECT status FROM story_player_choices").pluck().get(), "invalidated");
  });
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  assert.doesNotMatch((f.model as ScriptedChatModel).requests.at(-1)!.turnContext ?? "", /接受这份委托/u);
});

test("首次增量前补建旧窗口问题，新增问题不遮蔽旧选择", async t => {
  const f = createFixture([script("你要不要拆开那封信？"),script("你要不要喝杯茶？")]);
  const { roleId, windowId, app } = f;
  t.after(() => f.close());
  const endpoint = "/v1/roles/" + roleId + "/windows/" + windowId + "/settings";
  await api(await start(f),"PATCH",endpoint,{dialogueMode:"story",storyAutoContinue:true});
  const say = async (content:string) => {
    app.conversation.submitMessage(roleId,windowId,{content,submissionId:randomUUID(),sourcePlatform:"nowadays"});
    await app.conversation.waitForIdle(roleId);
  };
  await say("看看窗外。");
  app.roleAccess.withStore(roleId,({business:{db}}) => db.exec("DELETE FROM story_player_choices; DROP TABLE IF EXISTS temp.rebuilt_choices"));
  await say("我还没有拆开信。");
  app.roleAccess.withStore(roleId,({business:{db}}) => assert.deepEqual(
    db.prepare("SELECT question FROM story_player_choices WHERE status='open' ORDER BY source_sequence").pluck().all(),
    ["你要不要拆开那封信？","你要不要喝杯茶？"]));
});
