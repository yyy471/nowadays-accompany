import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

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
