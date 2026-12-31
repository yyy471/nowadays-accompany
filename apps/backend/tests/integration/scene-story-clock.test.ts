import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

type Turn = [content: string, reply: string, storyTime: string, expected: string, weather?: string];

async function checkClock(t: TestContext, turns: Turn[]) {
  const fixture = createFixture(turns.map(([, reply, storyTime, , weather]): ModelEvent[] => [
    { type: "text_delta", text: reply + "[[nd:scene]]" +
      JSON.stringify({ timeAndScene: { storyTime, weather } }) + "[[/nd:scene]]" },
    { type: "completed", stopReason: "stop" },
  ]));
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story" });
  for (const [content, , , expected, weather] of turns) {
    app.conversation.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId, 5000);
    const { state } = app.conversation.getWindowSceneState(roleId, windowId);
    assert.equal(state.timeAndScene.storyTime, expected, content);
    if (weather) assert.equal(state.timeAndScene.weather, weather);
  }
}

test("单聊场记区分预约与当前时刻，接续钟点并尊重玩家换日", t => checkClock(t, [
    ["【场景：周三下午 15:34，玻璃工坊】这只杯子还有救吗？", "“拿来看看。”", "晚上", "周三下午15:34"],
    ["周五晚上八点送货如何？", "“看师傅的意思。”", "晚上八点", "周三下午15:34", "阴"],
    ["先把架子推过来。", "*她踩下刹车。*", "中午", "周三下午15:34"],
    ["成了？", "*她摘下护镜。*", "15:39", "周三15:39"],
    ["【场景：次日清晨，货场】我扶住了。", "“慢一点。”", "周三晚上", "周四清晨"],
]));

test("双方换算成数字的未来约定不能快进到那个钟点，现场直接报时仍然有效", t => checkClock(t, [
    ["【场景：07:35，食堂】我想多煮一锅。", "“水还没开。”", "07:35", "07:35"],
    ["明天下午四点备菜来得及吗？", "“人手不够。”", "16:00", "07:35"],
    ["那你说呢？", "“后天晚上六点再来一趟吧。”", "18:00", "07:35"],
    ["先把锅盖打开。", "*她掀开盖子。*", "07:41", "07:41"],
    ["现在已经十一点了。", "“我去开门。”", "十一点", "十一点"],
]));

test("同一小时内的预约也要核对中文原话，换算后的当前时刻可以接续原日期", t => checkClock(t, [
    ["【场景：周日14:11，泳馆】“先热身。”", "*她活动了一下肩膀。*", "14:11", "周日14:11"],
    ["明天下午两点半再游一回？", "“看水温。”", "14:30", "周日14:11"],
    ["“我这就下水。”", "“后天下午两点四十分的课取消了。”", "14:40", "周日14:11"],
    ["现在是下午三点半。", "*她擦干头发。*", "15:30", "周日15:30"],
]));

test("现实跨日后接连追问仍读当地时钟，旧地点与第三人不复活，玩家明示新现场仍可接续", async t => {
  let now = "2035-07-03T23:42:00+08:00";
  const model = new ScriptedChatModel([
    '*修表匠举着目镜。*[[nd:scene]]{"timeAndScene":{"location":"小巷钟行"},"upsertPresent":[{"name":"修表匠","kind":"npc","holding":"目镜"}]}[[/nd:scene]]',
    '“昨晚没赶上车？”[[nd:scene]]{}[[/nd:scene]]',
    '“我也是。”[[nd:scene]]{"timeAndScene":{"clockMode":"story","storyTime":"2035-07-04 09:06"}}[[/nd:scene]]',
    '“喔。”[[nd:scene]]{}[[/nd:scene]]',
    '*她走进竹林。*[[nd:scene]]{"timeAndScene":{"location":"竹林"}}[[/nd:scene]]',
    '“坐一坐。”[[nd:scene]]{}[[/nd:scene]]',
    "醒了。",
    '“吃早饭了吗？”[[nd:scene]]{}[[/nd:scene]]',
    '“不急。”[[nd:scene]]{}[[/nd:scene]]',
  ].map((text): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]));
  const f = createFixtureWithModel(model, { now: () => new Date(now), batchDelayMs: 1 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "chat", sceneLedgerEnabled: true });
  const state = () => app.conversation.getWindowSceneState(roleId, windowId).state;
  async function send(content: string, channel: "scene" | "phone" = "scene") {
    app.conversation.submitMessage(roleId, windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    return model.requests.at(-1)!.turnContext!;
  }
  await send("【场景：深夜，小巷钟行】修表匠来上夜班了。");
  assert.equal(state().timeAndScene.storyTime, "深夜");
  assert.equal(state().present[0]?.holding, "目镜");
  now = "2035-07-04T09:06:00+08:00";
  for (const line of ["早，我睡过头了。", "人有点多。", "你呢？"]) {
    const context = await send(line);
    assert.match(context, /当前时间：2035-07-04.*09:06/u);
    assert.doesNotMatch(context, /剧情推进时钟|【时空与场景】.*小巷钟行|【在场人物】.*修表匠/u);
  }
  assert.equal(state().timeAndScene.clockMode, "realtime");
  assert.equal(state().timeAndScene.location, "");
  assert.equal(state().present.some(p => p.kind === "npc"), false);
  assert.match(JSON.stringify(model.requests.at(-1)!.messages), /修表匠来上夜班/u);
  await send("【场景：午后，竹林】（我把包往石凳上一搁。）");
  const same = await send("喝点水。");
  assert.match(same, /午后.*竹林/u);
  assert.doesNotMatch(same, /当前时间：2035/u);
  now = "2035-07-05T08:20:00+08:00";
  await send("醒了吗？", "phone");
  assert.equal(state().timeAndScene.location, "竹林");
  await send("我起来了。");
  assert.equal(state().timeAndScene.location, "");
  assert.match(await send("还没。"), /当前时间：2035-07-05.*08:20/u);
});
