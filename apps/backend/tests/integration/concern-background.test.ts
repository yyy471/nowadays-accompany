import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ModelRequest } from "../../src/domain/model.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

function conversation(t: TestContext, summarize = true, reflection = false) {
  let clock = Date.parse("2035-07-05T06:48:00Z");
  let reply = "";
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      const summary = request.system.startsWith("输出纯文本中文滚动摘要");
      if (!summary) requests.push(request);
      if (request.tools.some(tool => tool.name === "autonomy_finish")) {
        yield { type: "tool_call", name: "autonomy_finish", callId: randomUUID(), arguments: { outcome: "quiet" } };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: summary ? "#3 用户说屋顶换了新瓦。" : reply };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date(clock), timeZone: "Asia/Shanghai",
    ...(summarize && { windowCycle: { baseMessages: 4, triggerNewMessages: 4 } }),
    autonomyReflection: { enabled: reflection, idleBaseMs: 9 * 3_600_000, idleJitterMaxMs: 0 } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const state = () => app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    db.prepare("SELECT topic_key, status FROM concern_signals ORDER BY rowid").all());
  const send = async (content: string, response: string, delay = 1, channel: "scene" | "phone" = "scene") => {
    const before = requests.length;
    clock += delay * 60_000;
    reply = response;
    app.conversation.submitMessage(roleId, windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForQuiescent(roleId);
    await app.conversation.waitForWindowCompactions(roleId);
    assert.equal(requests.length, before + 1);
    return requests[before]!;
  };
  return { ...f, state, send, requests, advance: (at: number) => { clock = at; } };
}

test("隔天当面重逢仍听清夹在动作中的叫停，不把旧事重新递给角色", async t => {
  const { send, state } = conversation(t);
  await send("我一直头痛，今晚不看样片了。", "别忘了关灯。");
  await send("屋顶换了新瓦。", "谁请的工人？");
  await send("制片人自己请的。", "舍得花钱了？");
  await send("我给他留张字条。", "笔在抽屉。");
  const request = await send("*我拉开一把椅子。*“头痛就别再提了，帮我看看这张表。”", "“少了一列。”", 20 * 60);
  assert.doesNotMatch(request.turnContext ?? "", /提过头疼/u);
  assert.deepEqual(state(), [{ topic_key: "头疼", status: "resolved" }]);
});

test("换日当面有动作时只带身体近况，角色能默默让座，日程仍留待以后", async t => {
  const { send, state } = conversation(t);
  await send("我明天得出差。今天身体不适，先收摊。", "碗我来收。");
  await send("屋顶换了新瓦。", "怪不得停了雨声。");
  await send("院子里的碗我洗过了。", "我去擦干。");
  await send("那我先走了。", "路滑。");
  const request = await send("*我提着两只竹篮进了灶屋。*“来了个大主顾。”", "*他往里挪了挪，把靠门的长凳腾出来。*", 19 * 60);
  assert.match(request.turnContext ?? "", /身体不适/u);
  assert.doesNotMatch(request.turnContext ?? "", /出差/u);
  assert.deepEqual(state(), [{ topic_key: "出差", status: "provisional" }, { topic_key: "身体不适", status: "evaluated" }]);
});

test("旧事离开原文窗口后，接连的现场与短信都有自己的话头，留到空下来的招呼再交给角色", async t => {
  const { send, state } = conversation(t);
  await send("我今天胃疼，没上屋顶。", "瓦匠也没上去。");
  await send("屋顶换了新瓦。", "听见了，敲得当当的。");
  await send("我把那把长梯子收了。", "门给你留着。");
  await send("有个麻烦。", "嗯？");
  const busy = await send("*我用鞋尖踩了踩松动的地板。*“你往后退一步。”", "“别使劲。”", 59);
  const call = await send("在吗？我想跟你核对个尺寸。", "多大？", 2, "phone");
  for (const request of [busy, call]) assert.doesNotMatch(request.turnContext ?? "", /胃疼/u);
  assert.deepEqual(state(), [{ topic_key: "胃疼", status: "provisional" }]);
  const idle = await send("我忙完啦！", "我还没呢。", 42, "phone");
  assert.match(idle.turnContext ?? "", /胃疼/u);
  assert.deepEqual(state(), [{ topic_key: "胃疼", status: "evaluated" }]);
  const later = await send("哈喽。", "又怎么了？", 3, "phone");
  assert.doesNotMatch(later.turnContext ?? "", /胃疼/u);
});

test("原话已经在同窗历史中时不额外催问，系统推算的时段中点不能变成玩家给出的时刻", async t => {
  const { send, state } = conversation(t, false);
  const original = "我明天下午要出差，车票还没订。";
  await send(original, "又轮到你了。");
  const request = await send("“我来了。”", "“晒衣绳歪了，帮个忙。”", 24 * 60);
  assert.ok(request.messages.some(m => m.content.includes(original)));
  assert.doesNotMatch(request.turnContext ?? "", /07:00:00\.000Z|出差/u);
  assert.deepEqual(state(), [{ topic_key: "出差", status: "provisional" }]);
});

test("现场切到故事时间，现实近况不借归来台词进入演出", async t => {
  const { app, roleId, windowId, send, state } = conversation(t, false);
  await send("我今天发热了。", "你坐这儿。");
  const scene = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, { expectedVersion: scene.version,
    state: { ...scene.state, timeAndScene: { ...scene.state.timeAndScene, clockMode: "story", storyTime: "松沼开埠元年" } } });
  const request = await send("我到家了。", "门口系着谁的马？", 80);
  assert.doesNotMatch(request.turnContext ?? "", /发烧|发热/u);
  assert.deepEqual(state(), [{ topic_key: "发烧", status: "provisional" }]);
});

test("角色在独处中看过近况，仍可什么都不做；私下考虑与真正送达分别记账", async t => {
  const { app, roleId, windowId, send, advance, state, requests } = conversation(t, false, true);
  await send("我今天有点感冒。", "毯子在凳子上。");
  const wake = app.conversation.reflection.nextCandidate(roleId);
  assert.ok(wake && wake.due.wakeId.includes("concern:"));
  advance(wake.wakeAtMs + 1000);
  app.conversation.clearInputState({ roleId, windowId, clientId: randomUUID() });
  await app.conversation.waitForQuiescent(roleId);
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.turnContext ?? "", /感冒/u);
  assert.deepEqual(state(), [{ topic_key: "感冒", status: "evaluated" }]);
  assert.equal(app.services.messages.list(roleId, windowId, 0, 20).items.length, 2);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT status, shared_message_id FROM autonomy_activities").all(),
      [{ status: "completed", shared_message_id: null }]);
  });
});
