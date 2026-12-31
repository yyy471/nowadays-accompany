import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createFixtureWithModel, seedEvent } from "../fixtures/conversation-fixture.js";

function reunion(t: TestContext, content: string, replies: string[], channel: "scene" | "phone") {
  let clock = Date.parse("2031-08-14T05:20:00.000Z");
  const prompts: string[] = [];
  const f = createFixtureWithModel({
    async *stream(q) {
      prompts.push([q.turnContext, ...q.messages.map(m => m.content)].join("\n"));
      yield { type: "text_delta", text: replies[prompts.length - 1]! };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { roleId, app, windowId } = f;
  seedEvent(f, { content, channel, title: "初夏", summary: content, occurredAt: "2031-06-23T04:15:00Z" });
  return {
    async send(line: string, delay = 100_000) {
      clock += delay;
      const before = prompts.length;
      app.conversation.submitMessage(roleId, windowId, { content: line, channel, sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForIdle(roleId, 15_000);
      assert.equal(prompts.length, before + 1);
      return prompts[before]!;
    },
    receipts: () => app.roleAccess.withStore(roleId, ({ business }) =>
      business.db.prepare("SELECT status FROM memory_surface_receipts ORDER BY rowid").pluck().all()),
  };
}

test("同日仍在谈同一地点，没接旧话只算看过材料，明确回问仍可取证", async t => {
  const { send, receipts } = reunion(t, "我们以前在江南茶馆一起听过一段评弹。",
    ["客人多么？", "这回赶得早。", "噢。", "上次江南茶馆那段评弹。"], "phone");
  const first = await send("今天又到江南茶馆了。");
  assert.match(first, /旧日片段/u);
  assert.match(first, /评弹/u);
  assert.doesNotMatch(await send("江南茶馆今天换了个年轻掌柜。"), /旧日片段/u);
  assert.doesNotMatch(await send("江南茶馆今天的点心换成了糕。"), /旧日片段/u);
  assert.deepEqual(receipts(), ["retained"]);
  const asked = await send("你还记得江南茶馆吗？");
  assert.match(asked, /旧日片段/u);
  assert.match(asked, /评弹/u);
  assert.deepEqual(receipts(), ["retained", "mentioned"]);
});

test("转述、内心和明确收住话题不触发旧事，另日自己提及仍有选择", async t => {
  const { send, receipts } = reunion(t, "我们每次从海洋博物馆回来都买几张帆船明信片。",
    ["“雨小了。”", "*她扣好袖口。*", "“走。”", "“我也去瞧瞧。”"], "scene");
  assert.doesNotMatch(await send("朋友说：“今天又到海洋博物馆了。”"), /旧日片段/u);
  assert.doesNotMatch(await send("（心想今天又到海洋博物馆了。）“还有封信。”"), /旧日片段/u);
  assert.doesNotMatch(await send("今天又到海洋博物馆了，不用再说从前那些事。"), /旧日片段/u);
  assert.deepEqual(receipts(), []);
  const own = await send("我今天又到海洋博物馆了。", 86_400_000);
  assert.match(own, /旧日片段/u);
  assert.match(own, /买几张帆船明信片/u);
});

test("旧话原件已随消息或记忆送达时保留时效说明，避免再引一遍", async t => {
  const { send, receipts } = reunion(t, "我们每次去沙漠植物园都给仙人掌画像。", ["我想吃个冰。"], "phone");
  const text = await send("今天又到沙漠植物园了。");
  assert.match(text, /旧日片段.*2031-06-23/u);
  assert.equal(text.split("仙人掌").length - 1, 1);
  assert.deepEqual(receipts(), ["retained"]);
});

test("从寒暄转到具体旧话可以继续，原句最后的限制不能被节选截掉", async t => {
  const detail = "我们每次路过晨星剧院都去后台帮那个嗓门最大的场务师傅把上次散场后没来得及装箱的旧戏衣数一遍，只限我们有空的周三";
  const { send, receipts } = reunion(t, detail + "。", ["有阵子没见了。", "挂海报了吗？", "嗯。"], "phone");
  assert.ok((await send("好久不见！")).includes(detail));
  assert.ok((await send("今天又路过晨星剧院了。")).includes(detail));
  assert.ok((await send("今天路过晨星剧院，今年修屋顶。", 86_400_000)).includes(detail));
  assert.deepEqual(receipts(), ["retained", "retained", "retained"]);
});
