import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { compareFactTime, factTime } from "../../src/domain/memory-fact.js";
import type { MessageReferenceInput } from "../../src/domain/message-reference.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

function story(t: TestContext, replies: (string | ModelEvent[])[]) {
  const model = new ScriptedChatModel(replies.map((text): ModelEvent[] => typeof text === "string" ? [
    { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
  ] : text));
  const f = createFixtureWithModel(model, { batchDelayMs: 1, typingMs: 1, now: () => new Date("2030-09-11T04:00:00Z") });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story" });
  const ledger = () => app.conversation.getWindowSceneState(roleId, windowId);
  return {
    fixture: f,
    clock: () => ledger().state.timeAndScene.storyTime,
    setClock(storyTime: string) {
      const { state, version } = ledger();
      app.conversation.updateWindowSceneState(roleId, windowId, { expectedVersion: version,
        state: { ...state, timeAndScene: { ...state.timeAndScene, storyTime } } });
    },
    async send(content: string, references: MessageReferenceInput[] = []) {
      const count = model.requests.length;
      const { message } = app.conversation.submitMessage(roleId, windowId, {
        content, references, submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      await app.conversation.waitForIdle(roleId);
      const requests = model.requests.slice(count);
      assert.ok(requests.length > 0);
      return { requests, id: message.messageId, history: requests[0]!.messages.map(m => m.content).join("\n"),
        edit: (text: string) => app.conversation.editLatestUserMessage(roleId, windowId, message.messageId, text),
        remove: () => app.conversation.softDeleteLatestMessage(roleId, windowId, message.messageId) };
    },
  };
}

test("两次跨月重逢和幕内续时仍能读到原话，手动回拨隔离后来两幕", async t => {
  const { send, clock, setClock } = story(t, [
    "“别走最短那条线。”", "“这回从哪儿起笔？”", "“纸镇给我。”", "“好久不见。”", "“快八点了。”", "“要重画一张吗？”", "“还差一笔。”",
  ]);
  await send("【场景：周五晚上 21:43，测绘室】（我在海图上圈出一片暗礁。）");
  await send("【场景：几个月后清晨，测绘室】（我展开一卷新纸。）");
  assert.equal(clock(), "几个月后清晨");
  const next = await send("【场景：07:04】你上次怎么说来着？");
  assert.match(next.history, /圈出一片暗礁.*别走最短那条线.*一卷新纸/su);
  assert.equal(clock(), "几个月后07:04");
  await send("（两年后，我又走进了测绘室。）");
  assert.equal(clock(), "两年后");
  await send("【场景：07:50】我把卷尺搁到窗台上。");
  const later = await send("那张图呢？");
  assert.match(later.history, /暗礁.*最短那条线.*纸镇.*好久不见.*卷尺/su);
  setClock("周五晚上21:45");
  const earlier = await send("铅笔还有吗？");
  assert.match(earlier.history, /暗礁.*最短那条线/su);
  assert.doesNotMatch(earlier.history, /一卷新纸|纸镇|好久不见|重画/u);
});

test("玩家回拨的首轮请求、引用与工具共用场记，走到原时刻可再读原文", async t => {
  const { send, clock } = story(t, ["“这批得阴干。”", "“窑砖都裂了。”", [
    { type: "tool_call", callId: "log", name: "history_lookup", arguments: { scope: "user_quote", query: "泥坯" } },
    { type: "completed", stopReason: "tool_calls" },
  ], "“先翻翻架子。”", "“开门吧。”", "“我去拿扫帚。”"]);
  const early = await send("【场景：周一晚，陶坊】泥坯摞在木架上。");
  const late = await send("【场景：周五上午 09:14，陶坊】泥坯炸开了。");
  const { requests } = await send("【场景：周三下午，陶坊】今天轮到哪一步？", [
    { targetKind: "message", messageId: early.id, excerpt: "木架" },
    { targetKind: "message", messageId: late.id, excerpt: "炸开" },
  ]);
  assert.equal(clock(), "周三下午");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.match(JSON.stringify(request.messages), /木架.*阴干/u);
    assert.ok(JSON.stringify(request.messages).includes(early.id));
    assert.ok(!JSON.stringify(request).includes(late.id));
    assert.doesNotMatch(JSON.stringify(request), /炸开|窑砖/u);
  }
  const receipt = requests[1]!.messages.find(m => m.role === "tool");
  assert.deepEqual(JSON.parse(receipt!.content).result.entries.map((m: { id: string }) => m.id), [early.id]);
  const restored = await send("【场景：周五 09:14】听见什么了吗？");
  assert.match(restored.history, /炸开.*窑砖/su);
  const before = await send("【场景：09:13】地上干净吗？");
  assert.equal(clock(), "周五09:13");
  assert.match(before.history, /先翻翻架子/u);
  assert.doesNotMatch(before.history, /炸开|窑砖|开门吧/u);
});

test("无时区日期用空格或 T 分隔，早晚与同刻可见性一致，跨日保留日期", async t => {
  const { setClock, send } = story(t, ["“我剪掉缝线。”", "“领口收窄了。”", "“卷尺在柜里。”", "“要试穿吗？”"]);
  setClock("2034-07-26T06:12:00");
  await send("我把领样画在衣料上。");
  setClock("2034-07-26 17:03");
  await send("袖子短了两寸。");
  setClock("2034-07-26T11:34");
  const middle = await send("还要量哪些？");
  assert.match(middle.history, /领样.*缝线/su);
  assert.doesNotMatch(middle.history, /袖子|收窄/u);
  setClock("2034-07-26 06:12");
  const first = await send("我能进来吗？");
  assert.match(first.history, /领样.*缝线/su);
  assert.doesNotMatch(first.history, /卷尺|袖子/u);
  const compare = (a: string, b: string) => compareFactTime("story", factTime("story", a), factTime("story", b));
  assert.equal(compare("2034-07-26 23:57", "2034-07-27T00:02"), -1);
  assert.equal(compare("2034-07-26 06:12", "2034-07-26T06:12:00"), 0);
  assert.equal(compare("2034-07-26 06:12", "2034-07-26T06:12:00Z"), null);
});

test("年月日场记只续报时分，原话与落账仍在当日，不提前带出隔天清晨的事", async t => {
  const { setClock, send, clock } = story(t, ["“鸟笼还空着。”", "“白鹭回来了。”", "“再走一段。”", "“我带了干粮。”"]);
  setClock("2037-05-18 06:22");
  await send("堤上只有羽毛。");
  setClock("2037-05-19T05:41");
  await send("快看那只长嘴鸟。");
  setClock("2037-05-18T06:23");
  const morning = await send("【场景：08:19】沿堤往北吧。");
  assert.equal(clock(), "2037-05-18 08:19");
  const afternoon = await send("【场景：下午三点】歇会儿。");
  assert.equal(clock(), "2037-05-18 下午三点");
  for (const turn of [morning, afternoon]) {
    assert.match(turn.history, /鸟笼还空着/u);
    assert.doesNotMatch(JSON.stringify(turn.requests), /白鹭|长嘴鸟/u);
  }
});

test("同一场记里的年月日和时分一起生效，回拨后仍能接住当天先前的原文", async t => {
  const { send, clock } = story(t, ["“车票夹好了。”", "“检票口换了。”", "“没看见。”"]);
  await send("【场景：2038-11-23 13:46，客运中心】坐最后一排。");
  assert.equal(clock(), "2038-11-23 13:46");
  await send("【场景：2038-11-23T16:54，候车区】大巴来了。");
  assert.equal(clock(), "2038-11-23T16:54");
  const earlier = await send("【场景：2038-11-23 14:35，客运中心】你看见站务员了吗？");
  assert.equal(clock(), "2038-11-23 14:35");
  assert.match(earlier.history, /车票夹好了/u);
  assert.doesNotMatch(JSON.stringify(earlier.requests), /大巴来了|检票口换了/u);
});

test("同一日期的重复报时保留在场者，次日才重新确认", async t => {
  const { send, fixture, clock } = story(t, [
    '*领队靠在护栏边。*\n[[nd:scene]]{"upsertPresent":[{"name":"领队","kind":"npc","position":"护栏边"}]}[[/nd:scene]]',
    '“再等会儿。”\n[[nd:scene]]{}[[/nd:scene]]',
    '“还早。”\n[[nd:scene]]{}[[/nd:scene]]',
  ]);
  const present = () => fixture.app.conversation.getWindowSceneState(fixture.roleId, fixture.windowId)
    .state.present.some(person => person.name === "领队");
  await send("【场景：2039-08-06 17:23，冰场】咱们队的领队来了。");
  assert.ok(present());
  const same = await send("【场景：2039-08-06T17:26，冰场】快轮到咱们了吧？");
  assert.doesNotMatch(same.requests[0]!.turnContext ?? "", /已切到另一日/u);
  assert.equal(clock(), "2039-08-06T17:26");
  assert.ok(present());
  const tomorrow = await send("【场景：2039-08-07 09:21，冰场】今儿第一场几点？");
  assert.match(tomorrow.requests[0]!.turnContext ?? "", /已切到另一日/u);
  assert.ok(!present());
});

test("普通方括号报时与跨月换幕贯穿本轮和后续请求，旧配角的动作不随场地重现", async t => {
  const { send, fixture, clock } = story(t, [
    '*司闸员提着风灯。*[[nd:scene]]{"upsertPresent":[{"name":"司闸员","kind":"npc","holding":"风灯"}]}[[/nd:scene]]',
    '“水浅了。”[[nd:scene]]{}[[/nd:scene]]',
    '“堤顶高了不少。”[[nd:scene]]{"timeAndScene":{"storyTime":"三个月后，星期一早晨"}}[[/nd:scene]]',
    '“去上游看看？”[[nd:scene]]{}[[/nd:scene]]',
  ]);
  const state = () => fixture.app.conversation.getWindowSceneState(fixture.roleId, fixture.windowId).state;
  const first = await send("【周四傍晚六点半，塘河船闸】（我把吃水线描在纸上。）");
  assert.equal(clock(), "周四傍晚六点半");
  assert.match(first.requests[0]!.turnContext!, /周四傍晚六点半/u);
  await send("【周四傍晚六点四十分，塘河船闸】再量一次。");
  assert.equal(clock(), "周四傍晚六点四十分");
  assert.equal(state().present.find(p => p.kind === "npc")?.holding, "风灯");
  const back = await send("【三个月后，星期一早晨，塘河船闸】我翻出原来的图。");
  assert.equal(clock(), "三个月后星期一早晨");
  const next = await send("沿着堤坝走吧。");
  assert.match(next.history, /把吃水线描在纸上/u);
  for (const turn of [back, next]) {
    assert.match(turn.requests[0]!.turnContext!, /三个月后星期一早晨/u);
    assert.doesNotMatch(turn.requests[0]!.turnContext!, /手持风灯/u);
  }
  assert.equal(state().present.some(p => p.kind === "npc"), false);
});

test("环境、星期与钟点分栏，数周后同一星期重返时保留之前的可见原话", async t => {
  const { send, clock } = story(t, [
    '“我先量。”[[nd:scene]]{"timeAndScene":{"storyTime":"薄雾星期五上午九点半"}}[[/nd:scene]]',
    '“还差一截。”[[nd:scene]]{}[[/nd:scene]]',
    '“这回长高了。”[[nd:scene]]{"timeAndScene":{"storyTime":"两周以后，星期五傍晚"}}[[/nd:scene]]',
    '“长了两寸。”[[nd:scene]]{}[[/nd:scene]]',
  ]);
  await send("【薄雾，星期五，上午，九点半，育苗圃】我给这株苗绑了红线。");
  assert.equal(clock(), "星期五上午九点半");
  assert.match((await send("到哪儿了？")).requests[0]!.turnContext!, /星期五上午九点半/u);
  const back = await send("【两周以后，星期五，傍晚，育苗圃】我把尺子递给你。");
  assert.equal(clock(), "两周以后星期五傍晚");
  assert.match(back.history, /绑了红线/u);
  const next = await send("高了多少？");
  assert.match(next.requests[0]!.turnContext!, /两周以后星期五傍晚/u);
  assert.match(next.history, /绑了红线.*把尺子递给你/su);
});

test("回拨时中断，已发布原话记下本幕时刻，未完成回复不改账本", async t => {
  const { fixture, send, clock } = story(t, ["“把炉门关上。”",
    [{ type: "text_delta", text: "*她拿起铁钳。*\n*她把铁钳" }]]);
  await send("【场景：第8天傍晚】火苗蹿上来了。");
  await send("【场景：第4天清晨】炉子在哪边？");
  assert.equal(clock(), "第8天傍晚");
  const { app, roleId, windowId } = fixture;
  const last = app.services.messages.list(roleId, windowId, null, 10).items.at(-1)!;
  assert.equal(last.status, "interrupted");
  assert.match(last.content, /拿起铁钳/u);
  const at = app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(
    "SELECT story_time FROM experience_references WHERE role_id=? AND source_id=?",
  ).pluck().get(roleId, last.messageId));
  assert.equal(at, "第4天清晨");
});

test("跨年前的可见范围取手改后时刻，未来预约不换幕，旧消息沿用编辑与撤回结果", async t => {
  const { send, clock, setClock } = story(t, [
    "“这张票没盖章。”", "“我来补。”", "“让我查查。”", "“那要等通知。”", "“请进。”", "“我认得。”",
  ]);
  const early = await send("【场景：第2天上午，尘封剧院】我坐红绒椅。");
  early.edit("【场景：第2天上午，尘封剧院】我坐藤编椅。");
  const gone = await send("我带了一只铜铃。");
  gone.remove();
  setClock("第9天晚上");
  await send("后台有人送来一箱橙子。");
  setClock("第2天下午");
  await send("三年后，我们再来这里看一场吧。");
  assert.equal(clock(), "第2天下午");
  await send("三年后，我推开剧院的大门。");
  const next = await send("你还记得我坐在哪儿吗？");
  assert.match(next.history, /藤编椅.*没盖章.*等通知/su);
  assert.doesNotMatch(next.history, /红绒椅|铜铃|橙子|让我查查/u);
});
