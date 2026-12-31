import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { rebuildStoryProgress } from "../../src/application/conversation/story-progress.js";
import { listRecommendedDialoguePresets } from "../../src/domain/recommended-dialogue-presets.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";
import { compareFactTime, factTime } from "../../src/domain/memory-fact.js";
import { classifyUserChoiceResolution } from "../../src/domain/story-progress.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

function scene(t: TestContext, lines: [string, object][]) {
  const model = new ScriptedChatModel(lines.map(([text, patch]) => [
    { type: "text_delta", text: text + "[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]" },
    { type: "completed", stopReason: "stop" },
  ]));
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const preset = listRecommendedDialoguePresets().find(p => p.name === "沉浸故事")!;
  const card = builtinWritingStyles.find(style => style.id === "world")!;
  app.services.roles.saveRoleDialoguePreset(roleId, {
    presetId: preset.id, applyTemplateDefaults: true, writing: { card, extra: "" },
  });
  const send = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, {
      channel: "scene", sourcePlatform: "nowadays", content, submissionId: randomUUID(),
    });
    await app.conversation.waitForIdle(roleId);
    return model.requests.at(-1)!;
  };
  const state = () => app.conversation.getWindowSceneState(roleId, windowId).state;
  return { ...f, state, send, card };
}

test("短答保留说话人，只由玩家自己的表态结算", () => {
  const invitation = [{ text: "你愿意领唱吗？", sequence: 6 }];
  const answer = (text: string) => classifyUserChoiceResolution(invitation, text, 7).map(hit => hit.status);
  assert.deepEqual(answer("她说，‘不行。’"), []);
  assert.deepEqual(answer("班长说：“我愿意。”"), []);
  assert.deepEqual(answer("“我愿意。”"), ["resolved"]);
  assert.deepEqual(answer("“不行。”"), ["declined"]);
});

test("同日报时接着演，换日后不默认配角随行，返场沿用档案和前夜记忆", async t => {
  const f = scene(t, [
    ["*助教在镜筒边记录星等。*", {
      timeAndScene: { location: "天文台" },
      upsertPresent: [{ name: "助教", kind: "npc", holding: "红灯", action: "记录星等", actionOngoing: true }],
      characterProfiles: [{ name: "助教", appearance: "左臂缠着绷带", status: "present" }],
    }],
    ["“还差北边那两颗。”", {}],
    ["*阿澄弯腰捡了个松果。*", {}],
    ["*助教背着个旧包从林子里钻出来。*", { upsertPresent: [{ name: "助教", kind: "npc", position: "林边" }] }],
    ["“那边有条近路。”", {}],
  ]);
  await f.send("【场景：周日晚上22:36，天文台】*我挂好借来的防风衣。*");
  const next = await f.send("【场景：周日晚上22:45，天文台】“看清了？”");
  assert.ok(next.turnContext!.includes("记录星等"));
  assert.ok((next.system + next.turnContext).includes(f.card.core));
  await f.send("【场景：翌日凌晨04:50，木栈道】*我在路边等你。*");
  assert.equal(f.state().timeAndScene.storyTime, "下周一凌晨04:50");
  assert.ok(!f.state().present.some(p => p.kind === "npc"));
  assert.equal(f.state().characterProfiles[0]?.status, "offscreen");
  const morning = await f.send("*松枝上落了一团雪。*");
  assert.doesNotMatch(morning.turnContext!, /助教（在场）|手持红灯/u);
  assert.ok(morning.messages.some(m => m.content.includes("借来的防风衣")));
  const back = await f.send("“他从哪儿上来的？”");
  assert.match(back.turnContext!, /助教（在场）[^\n]*左臂缠着绷带/u);
  assert.equal(f.state().present.find(p => p.name === "助教")?.position, "林边");
});

test("旁人之间的问话留在演出里，不挤掉玩家自己的未决选择", async t => {
  const aside = "黎姨：“你要领早班还是夜班？”";
  const f = scene(t, [
    ["*黎姨拉着学徒去排班。*\n" + aside + "\n阿澄：“你想先挑哪匹布？”", {}],
    ["*阿澄抖开花布。*", {}],
  ]);
  await f.send("*我把布票搁在柜台上。*");
  const progress = () => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    rebuildStoryProgress(business.db, f.roleId, f.windowId, new Date().toISOString()));
  const result = progress();
  assert.ok(result.recentChanges.some(s => s.includes(aside)));
  assert.equal(result.pendingPlayerChoices.length, 1);
  assert.match(result.pendingPlayerChoices[0]!, /哪匹布/u);
  const next = await f.send("“我想先看看花色。”");
  assert.ok(next.messages.some(m => m.content.includes(aside)));
  assert.ok(!progress().pendingPlayerChoices.some(q => q.includes("早班")));
});

test("跨幕报出地点后，首镜和归档都从新地点开始，之后仍可移动", async t => {
  const f = scene(t, [
    ["*阿澄把画箱靠在墙上。*", { timeAndScene: { location: "美院", fixedAppearance: "墙角有一排石膏像" } }],
    ["*风把头发吹到了脸上。*", {}],
    ["*阿澄走进展厅。*", { timeAndScene: { location: "展厅" } }],
  ]);
  await f.send("【场景：周一下午，美院】“明早再画。”");
  await f.send("【场景：周二上午08:12，风车岭】*我迎着风竖起画架。*");
  const page = f.app.services.messages.list(f.roleId, f.windowId, 0, 20);
  assert.equal(page.segments.at(-1)?.background?.location, "风车岭");
  assert.equal(f.state().timeAndScene.location, "风车岭");
  assert.equal(f.state().timeAndScene.fixedAppearance, "");
  await f.send("*我收好画，往展厅走去。*");
  assert.equal(f.state().timeAndScene.location, "展厅");
});

test("角色重问不会取消玩家拒绝，玩家明确改变原决定后续写不再沿用旧拒绝", async t => {
  const f = scene(t, [
    ["“你愿意交出旗帜吗？”", {}], ["“那就自己收着。”", {}],
    ["“你愿意交出旗帜吗？”", {}], ["*阿澄伸出了手。*", {}],
  ]);
  const progress = () => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    rebuildStoryProgress(business.db, f.roleId, f.windowId, new Date().toISOString()));
  await f.send("*我站在队伍前面。*");
  await f.send("不了。");
  await f.send("如果到了城门，我愿意交出旗帜。");
  assert.match(JSON.stringify(progress().choiceBoundaries), /不了/u);
  await f.send("我想好了，我愿意交出旗帜。");
  assert.deepEqual(progress().choiceBoundaries, []);
  assert.deepEqual(progress().pendingPlayerChoices, []);
});

test("简短拒绝同行后其他人仍能出发，换个话题和旁人答应都不能替玩家改口", async t => {
  const f = scene(t, [
    ["“你要不要去盐场？”", {}],
    ["*赶车的扬起了鞭子。*", {}],
    ["*车轮声远了。*", {}],
  ]);
  await f.send("“他们在等谁？”");
  await f.send("不去。");
  await f.send("阿良说：“我决定去盐场。”");
  const progress = f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    rebuildStoryProgress(business.db, f.roleId, f.windowId, new Date().toISOString()));
  assert.deepEqual(progress.pendingPlayerChoices, []);
  assert.deepEqual(progress.choiceBoundaries, [["你要不要去盐场？", "不去"]]);
});

test("隔日清晨仍见前晚原话和未决项，回拨后隐藏后来的人和事", async t => {
  const f = scene(t, [
    ["“你要不要去勘探营？”", {}], ["*新人把矿样搬上台。*", {}],
    ["*阿澄推开沙盘。*", {}], ["“我知道了。”", {}], ["*她合上地图。*", {}],
  ]);
  await f.send("【场景：星期二晚上20:42，指挥室】“沙盘上少了那条干河。”");
  await f.send("【场景：周三上午07:00，测绘室】*我看了看交接簿。*");
  const current = await f.send("同事说，‘不去。’");
  assert.ok(current.messages.some(m => m.content.includes("干河")));
  const progress = () => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    rebuildStoryProgress(business.db, f.roleId, f.windowId, new Date().toISOString()));
  assert.deepEqual(progress().pendingPlayerChoices, ["你要不要去勘探营？"]);
  await f.send("我不去勘探营。");
  assert.deepEqual(progress().choiceBoundaries, [["你要不要去勘探营？", "我不去勘探营"]]);
  const record = f.app.conversation.getWindowSceneState(f.roleId, f.windowId);
  const timeAndScene = { ...record.state.timeAndScene, storyTime: "周二晚上21:03" };
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, {
    state: { ...record.state, timeAndScene }, expectedVersion: record.version,
  });
  const rewind = await f.send("“地图呢？”");
  assert.match(JSON.stringify(rewind.messages), /干河/u);
  assert.doesNotMatch(JSON.stringify(rewind.messages), /矿样|交接簿|不去勘探营/u);
  assert.equal(compareFactTime("story", factTime("story", "星期二晚上20:42"), factTime("story", "周三上午07:00")), -1);
});
