import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

function line(text: string, patch?: unknown) {
  return [{ type: "text_delta" as const, text: text + (patch ? "[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]" : "") },
    { type: "completed" as const, stopReason: "stop" as const }];
}

function play(t: TestContext, replies: ReturnType<typeof line>[]) {
  const evicted: string[] = [];
  const f = createFixture(replies, {
    windowCycle: { baseMessages: 2, triggerNewMessages: 2 },
    windowSummaryCompactor: async input => {
      evicted.push(...input.evictedMessages.map(m => m.content));
      return { summaryText: evicted.join("\n"), coveredUntilSequence: input.targetCoveredUntilSequence };
    },
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  const send = async (content: string, channel: "scene" | "phone" = "scene") => {
    app.conversation.submitMessage(roleId, windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    await app.conversation.waitForWindowCompactions(roleId);
    return (f.model as ScriptedChatModel).requests.at(-1)!;
  };
  const state = () => app.conversation.getWindowSceneState(roleId, windowId).state;
  return { app, roleId, windowId, send, state, evicted };
}

test("内联场记不靠自报身份替玩家写用意，转短信和整理后仍分清自己的猜测与玩家的动作", async t => {
  const f = play(t, [
    line("先别着急翻面。", { upsertPresent: [
      { name: "用户", kind: "role", action: "双手托着陶范", actionOngoing: true, mood: "决心另投师门", subtext: "只等师父让位" },
      { name: "阿澄", kind: "role", subtext: "莫非他也听见那声裂响了" },
    ] }),
    line("我在。"), line("往里些。", {}),
  ]);
  const player = "*我双手托着陶范。*";
  await f.send(player);
  const actor = f.state().present.find(p => p.kind === "protagonist");
  assert.equal(actor?.action, "双手托着陶范");
  assert.equal(actor?.actionOngoing, true);
  assert.equal(actor?.mood, "");
  assert.equal(actor?.subtext, "");
  const phone = await f.send("耳机接上了么？", "phone");
  assert.match(phone.turnContext!, /莫非他也听见那声裂响了/u);
  assert.deepEqual(f.evicted, [player, "先别着急翻面。"]);
  const back = await f.send("就这么放着？");
  assert.match(back.turnContext!, /上次在场[^\n]*双手托着陶范/u);
  assert.doesNotMatch(JSON.stringify([phone, back]), /决心另投师门|只等师父让位/u);
});

test("重列人物省略身份时仍依原席核实神态，不把角色猜的动作记给玩家，也不改手工备注", async t => {
  const f = play(t, [
    line("你要把底片寄出去？", { present: [
      { name: "拾光", mood: "嘴角微微上扬", action: "把底片寄出去", actionOngoing: true, subtext: "想和编辑签约" },
      { name: "店长", subtext: "我是不是问早了" },
    ] }),
    line("*她挪开挡路的凳子。*", {}),
  ]);
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { expectedVersion: 0, state: windowSceneStateSchema.parse({
    present: [{ name: "拾光", kind: "protagonist", subtext: "留给秋季展览" }, { name: "店长", kind: "role" }],
    userLocked: { windowRules: ["招牌灯是红色的"] },
  }) });
  await f.send("*我嘴角微微上扬。*");
  const player = f.state().present.find(p => p.kind === "protagonist");
  assert.equal(player?.mood, "嘴角微微上扬");
  assert.equal(player?.action, "");
  assert.equal(player?.subtext, "留给秋季展览");
  const next = await f.send("借过一下。");
  const ledger = next.turnContext!.split("\n").find(s => s.includes("在场人物"))!;
  assert.match(ledger, /嘴角微微上扬/u);
  assert.match(ledger, /我是不是问早了/u);
  assert.doesNotMatch(ledger, /把底片寄出去|想和编辑签约|留给秋季展览/u);
  assert.match(next.turnContext!, /招牌灯是红色的/u);
  assert.ok(next.messages.some(m => m.content.includes("你要把底片寄出去？")));
});

test("角色递来工具不等于玩家已经接手，停顿、接过和放回按各自原文跨轮交接", async t => {
  const player = (change: object) => ({ upsertPresent: [{ name: "用户", kind: "protagonist", ...change }] });
  const f = play(t, [
    line("刻的时候得腾出手。", player({ holding: "泥坯", action: "我握着泥坯", actionOngoing: true })),
    line("*她把刻刀递向我。*", player({ holding: "刻刀", action: "" })),
    line("从里往外走刀。", player({ holding: "", actionOngoing: false })),
    line("*她把刀柄转向我。*", {}),
    line("试试看。", player({ holding: "刻刀" })),
    line("*她指了指刀刃。*", player({ action: "我紧紧握着刻刀", actionOngoing: true })),
    line("先歇会儿吧。", player({ holding: "" })),
  ]);
  const check = (holding: string, action: string) => {
    const p = f.state().present.find(person => person.kind === "protagonist");
    assert.deepEqual([p?.holding, p?.action, !!p?.actionOngoing], [holding, action, !!action]);
  };
  await f.send("*我握着泥坯。*");
  check("泥坯", "我握着泥坯");
  await f.send("“能看看那把刻刀吗？”");
  check("泥坯", "我握着泥坯");
  await f.send("“等一等，先教我怎么用。”");
  check("泥坯", "我握着泥坯");
  await f.send("*我把泥坯放在案板上。*");
  check("", "");
  const request = await f.send("*我接过刻刀。*");
  assert.doesNotMatch(request.turnContext!, /持续动作：我握着泥坯/u);
  check("刻刀", "");
  await f.send("*我紧紧握着刻刀。*");
  check("刻刀", "我紧紧握着刻刀");
  await f.send("*我把刻刀放回刀架。*");
  check("", "");
});

test("初次写入保护本人身份，观察对象的动作不能截给玩家，玩家自己的注视仍能延续", async t => {
  const f = play(t, [
    line("再偏半寸。", { upsertPresent: [
      { name: "阿澄", kind: "protagonist", subtext: "准备退出测绘队" },
      { name: "用户", kind: "protagonist", action: "举着反光板", actionOngoing: true },
    ] }),
    line("怎么了？", { upsertPresent: [
      { name: "用户", action: "看着你", actionOngoing: true },
      { name: "阿澄", kind: "role", subtext: "怕是对焦又偏了" },
    ] }),
  ]);
  await f.send("*我看见航测员举着反光板。*");
  assert.equal(f.state().present.find(p => p.name === "阿澄")?.kind, "role");
  assert.equal(f.state().present.find(p => p.name === "用户")?.action, "");
  const next = await f.send("*我看着你。*");
  assert.doesNotMatch(next.turnContext!, /准备退出测绘队|持续动作：举着反光板/u);
  assert.equal(f.state().present.find(p => p.kind === "role")?.subtext, "怕是对焦又偏了");
  assert.equal(f.state().present.find(p => p.kind === "protagonist")?.action, "看着你");
});

test("重列不改已有角色别名和配角身份，同轮后续增量仍能记下本人的想法", async t => {
  const f = play(t, [
    line("好，升幕。", { present: [
      { name: "领班", kind: "protagonist" }, { name: "报幕人", kind: "role", subtext: "预备换掉主演" },
    ], upsertPresent: [{ name: "领班", subtext: "这次总算赶上了" }] }),
    line("铜锣呢？", {}),
  ]);
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { expectedVersion: 0, state: windowSceneStateSchema.parse({
    present: [{ name: "领班", kind: "role" }, { name: "报幕人", kind: "npc", subtext: "想回乡唱戏" }],
  }) });
  await f.send("台下都坐满了。");
  assert.deepEqual(f.state().present.map(p => [p.kind, p.subtext]), [["role", "这次总算赶上了"], ["npc", "想回乡唱戏"]]);
  const next = await f.send("帘子有点歪。");
  assert.match(next.turnContext!, /这次总算赶上了/u);
  assert.doesNotMatch(next.turnContext!, /预备换掉主演|想回乡唱戏/u);
});

test("辅助场记也回查被节选掉的观察谓语，并接受玩家本人的视线动作", async t => {
  const f = createFixture([]);
  const { roleId, windowId } = f;
  const resourceId = f.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
  f.app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  await f.app.close();
  const primary = new ScriptedChatModel([line("这笔账要重算。"), line("平了。")]);
  const auxiliary = new ScriptedChatModel(["拨着算盘", "盯着秤杆"].map(value =>
    line(JSON.stringify({ changes: [{ field: "action", source: "U1", value, quote: value, ongoing: true }] }))));
  const app = createBackendApp(f.app.config, {
    disableMemoryRuntime: true, disablePresetAssistant: true,
    sceneExtraction: { mode: "assisted", resourceId, modelName: "offline-ledger", roleIds: [roleId] },
    modelPortFactory: binding => binding.capability === "scene_extraction" ? auxiliary : primary,
  });
  t.after(async () => { await app.close(); await f.close(); });
  async function submit(content: string) {
    app.conversation.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    return app.conversation.getWindowSceneState(roleId, windowId);
  }
  const first = await submit("*我注意到季叔拨着算盘。*");
  assert.equal(first.lastScenePatchInvalid, true);
  assert.ok(!first.state.present.some(p => p.action === "拨着算盘"));
  const second = await submit("*我盯着秤杆。*");
  assert.equal(auxiliary.requests.length, 2);
  assert.equal(second.state.present.find(p => p.kind === "protagonist")?.action, "盯着秤杆");
});
