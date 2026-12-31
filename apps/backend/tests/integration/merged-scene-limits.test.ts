import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { normalizeWindowSceneState } from "../../src/domain/scene-ledger.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const respond = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

async function mergedTurn(t: TestContext, mode: "inline" | "assisted" | "deferred",
  first: string, quote: string, reply: string, previous = "") {
  const f = createFixture([]);
  const { roleId, windowId } = f;
  const resourceId = f.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
  f.app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  await f.app.close();
  const agreement = { source: "U2", quote, reply };
  const tag = mode === "inline" ? "[[nd:scene]]" + JSON.stringify({ agreement }) + "[[/nd:scene]]" : "";
  const primary = new ScriptedChatModel([respond("“" + reply + "”" + tag)]);
  const auxiliary = new ScriptedChatModel([respond(JSON.stringify({ changes: [], agreement }))]);
  const app = createBackendApp(f.app.config, {
    disableMemoryRuntime: true, disablePresetAssistant: true,
    ...(mode !== "inline" && { sceneExtraction: { mode, resourceId, modelName: "offline-ledger", roleIds: [roleId] } }),
    modelPortFactory: binding => binding.capability === "scene_extraction" ? auxiliary : primary,
  });
  t.after(async () => { await app.close(); await f.close(); });
  if (previous) app.conversation.updateWindowSceneState(roleId, windowId, {
    expectedVersion: 0, state: normalizeWindowSceneState({ relationshipAndTone: { relationshipDynamics: previous } }),
  });
  for (const content of [first, quote]) {
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", submissionId: randomUUID(), sourcePlatform: "nowadays" });
  }
  await app.conversation.waitForQuiescent(roleId, 6000);
  assert.equal(primary.requests.length, 1);
  assert.equal(auxiliary.requests.length, mode === "inline" ? 0 : 1);
  assert.deepEqual(app.services.messages.list(roleId, windowId, 0, 10).items.filter(m => m.sender === "assistant")
    .map(m => m.content), ["“" + reply + "”"]);
  return app.conversation.getWindowSceneState(roleId, windowId).state.relationshipAndTone.relationshipDynamics;
}

test("染坊合批先记拒寄染样，再记双方敲梆的约定", async t => {
  const terms = await mergedTurn(t, "inline", "（我拉上遮布。）“别把染样寄给行会。”", "以后开染缸先敲两下木梆。", "说定了。");
  assert.equal(terms, "用户单方边界「别把染样寄给行会。」\n双方说定（用户提议「以后开染缸先敲两下木梆。」，角色应允「说定了。」）");
});

test("口述史合批撤回唯一的公开许可后，辅助场记仍可确认磁带编号流程", async t => {
  const terms = await mergedTurn(t, "assisted", "我撤回同意。", "今后每次换磁带都报个编号。", "行啊。", "双方约好允许公开口述录音。");
  assert.equal(terms, "用户撤回同意「我撤回同意。」\n双方说定（用户提议「今后每次换磁带都报个编号。」，角色应允「行啊。」）");
});

test("蚝场合批中角色可以拒绝，玩家两句限制都不升级为双方承诺", async t => {
  const terms = await mergedTurn(t, "inline", "别把牡蛎架的位置告诉外人。", "以后不要再碰我的浮标。", "我不答应。");
  assert.equal(terms, "用户单方边界「别把牡蛎架的位置告诉外人。」\n用户单方边界「以后不要再碰我的浮标。」");
});

test("祠堂合批延迟复核仅把末条拓片限制升为约定，族谱限制不丢失也不重复", async t => {
  const terms = await mergedTurn(t, "deferred", "我不允许公开族谱。", "以后别把拓片带出祠堂。", "没问题。");
  assert.equal(terms, "用户单方边界「我不允许公开族谱。」\n双方说定（用户提议「以后别把拓片带出祠堂。」，角色应允「没问题。」）");
});

test("船坞合批取消试航旧约不撤掉玩家对该约定的保密要求", async t => {
  const terms = await mergedTurn(t, "inline", "别把试航的约定告诉商会", "取消试航的约定。", "行。", "双方约好黎明试航。");
  assert.equal(terms, "用户单方边界「别把试航的约定告诉商会」\n双方说定（用户提议「取消试航的约定。」，角色应允「行。」）");
});

test("茶摊重新获准公开配方后，同一句撤回仍能生效并且不影响碰面约定", async t => {
  const meet = "以后收摊在石桥碰面。", permit = "以后可以公开凉茶配方。", revoke = "我撤回同意。";
  const agree = (quote: string, reply: string) => respond("“" + reply + "”[[nd:scene]]" +
    JSON.stringify({ agreement: { source: "U1", quote, reply } }) + "[[/nd:scene]]");
  const f = createFixture([agree(meet, "我同意。"), agree(permit, "行。"), respond("“知道了。”[[nd:scene]]{}[[/nd:scene]]"),
    agree(permit, "没问题。"), respond("“那我先收起来。”[[nd:scene]]{}[[/nd:scene]]")]);
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  const send = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForQuiescent(roleId);
    return app.conversation.getWindowSceneState(roleId, windowId).state.relationshipAndTone.relationshipDynamics;
  };
  const standing = await send(meet);
  assert.ok(standing.includes(meet));
  assert.ok((await send(permit)).includes(permit));
  const withdrawn = standing + "\n用户撤回同意「我撤回同意。」";
  assert.equal(await send(revoke), withdrawn);
  assert.equal(await send(permit), withdrawn + "\n双方说定（用户提议「以后可以公开凉茶配方。」，角色应允「没问题。」）");
  assert.equal(await send(revoke), withdrawn);
});

test("育种站同词撤回重授的图谱许可后，延迟合入试种约定不重复记账", async t => {
  const revoke = "我撤回公开幼苗图谱的许可。";
  const marker = "用户撤回同意「" + revoke + "」";
  const terms = await mergedTurn(t, "deferred", revoke, "以后每次试种留三盆作对照。", "好呀。",
    marker + "\n双方约好可以公开幼苗图谱。");
  assert.equal(terms, marker + "\n双方说定（用户提议「以后每次试种留三盆作对照。」，角色应允「好呀。」）");
});

test("剧场两项许可并存时不猜测同词撤回的对象", async t => {
  const previous = "用户撤回同意「我现在撤回同意。」\n双方约好允许发布座位图。\n双方约好可以转发节目单。";
  const terms = await mergedTurn(t, "inline", "我现在撤回同意。", "以后开演前先试帷幕。", "好的。", previous);
  assert.equal(terms, previous + "\n双方说定（用户提议「以后开演前先试帷幕。」，角色应允「好的。」）");
});
