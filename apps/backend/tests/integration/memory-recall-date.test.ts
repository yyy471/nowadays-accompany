import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { extractDateRange } from "../../src/application/conversation/conversation-prompt-builder.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixtureWithModel, ScriptedChatModel, seedEvent, withStorage } from "../fixtures/conversation-fixture.js";

const now = new Date("2026-12-14T17:00:00Z");
const zone = "Asia/Shanghai";

test("决定的日期不限制经历日期，追问具体经历仍按当地日期召回", () => {
  const date = (text: string, story = false) => extractDateRange(text, now, zone, story);
  for (const line of [
    "今天能再借我看一眼那份手稿吗？",
    "今天我把手机留在家了。手稿还愿意借给我吗？",
    "展览今天截止，海报署名你来定。",
    "一起去看演出吧，就今天。",
    "今天你选哪一班车？",
    "你今天愿意把它借给我了吗？",
    "今天能不能过来一趟？",
  ]) assert.deepEqual(date(line), {}, line);

  for (const line of [
    "今天借了什么？", "还记得今天的约定吗？", "今天的手稿是谁拿走的？", "回顾一下今天的经历。",
    "“今天你把样书交给谁了？”", "「今天把样书交给谁了？」",
    "\"今天交了稿？\"", "‘今天交了稿？’",
    "你记得今天见到谁吗？", "你今天见过他吗？", "今天你说过可以借我手稿吗？",
  ]) assert.deepEqual(date(line), { dateFrom: "2026-12-15", dateTo: "2026-12-15" }, line);
  assert.deepEqual(date("昨天借了什么？"), { dateFrom: "2026-12-14", dateTo: "2026-12-14" });
  assert.deepEqual(date("你还记得 2026-10-07 的约定吗？"), { dateFrom: "2026-10-07", dateTo: "2026-10-07" });
  assert.deepEqual(date("今天借了什么？", true), {});
  assert.deepEqual(date("今天和昨天借的书一样吗？"), {});
});

test("主窗跨午夜才领取消息，昨天按提问时刻检索，角色仍看到实际当前时间", async t => {
  let instant = "2033-06-01T23:59:57+08:00";
  const model = new ScriptedChatModel([[
    { type: "text_delta", text: "我看看。" }, { type: "completed", stopReason: "stop" },
  ]]);
  const f = createFixtureWithModel(model, { now: () => new Date(instant), timeZone: zone });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  // 在另一窗口留下经历，防止主窗已有原话导致重复的召回材料被省去。
  const archive = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" });
  const record = (day: string, place: string) => seedEvent({ ...f, windowId: archive.windowId }, {
    content: "灯架搬去了" + place, title: "灯架去向", summary: "灯架搬去了" + place,
    occurredAt: day + "T09:20:00Z",
  });
  const previous = record("2033-05-31", "西仓");
  const later = record("2033-06-01", "演播厅");
  const input = (typing: boolean) => app.conversation.updateInputState({ roleId, windowId, clientId: "queue", typing });
  input(true);
  app.conversation.submitMessage(roleId, windowId, {
    content: "昨天灯架搬去了哪里？", channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  instant = "2033-06-02T00:00:04+08:00";
  input(false);
  await app.conversation.waitForQuiescent(roleId);
  assert.equal(model.requests.length, 1);
  const prompt = model.requests[0]!.turnContext!;
  assert.match(prompt, /当前时间：2033-06-02.*00:00/u);
  assert.ok(prompt.includes(previous.eventId));
  assert.ok(!prompt.includes(later.eventId));
});

test("合并领取跨午夜时按日期词所在的消息取日，两天各问一次今天则保留全文检索", () => {
  const first = { content: "今天收到了几份样品？", createdAt: "2032-02-29T23:57:00+08:00" };
  const second = { content: "还记得样品的编号吗？", createdAt: "2032-03-01T00:03:00+08:00" };
  const clock = new Date(second.createdAt);
  assert.deepEqual(extractDateRange([first, second], clock, zone), { dateFrom: "2032-02-29", dateTo: "2032-02-29" });
  assert.deepEqual(extractDateRange([first, { ...second, content: "今天又收到了几份？" }], clock, zone), {});
  assert.deepEqual(extractDateRange([first, second], clock, zone, true), {});
});

test("新窗口中的当下选择可收到早前经历，明确的当天查询不混入旧事", async () => {
  const reply: ModelEvent[] = [{ type: "text_delta", text: "知道了。" }, { type: "completed", stopReason: "stop" }];
  const model = new ScriptedChatModel([reply, reply, reply, reply]);
  const fixture = createFixtureWithModel(model, { now: () => now, timeZone: zone });
  const { app, roleId } = fixture;
  try {
    const old = seedEvent(fixture, {
      content: "我没征得你的同意就转发了手稿。",
      title: "手稿被转发", summary: "用户未经允许把手稿转给了同事。", occurredAt: "2026-12-07T17:00:00Z",
    });
    const today = seedEvent(fixture, {
      content: "我把手稿送去装订了。",
      title: "送手稿去装订", summary: "用户把手稿送去装订。", occurredAt: "2026-12-14T16:15:00Z",
    });
    const ask = async (channel: "scene" | "phone", content: string) => {
      // 分开窗口，避免从近史或上一轮提示得到相同线索。
      const { windowId } = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" });
      const { message } = app.conversation.submitMessage(roleId, windowId, {
        content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      await app.conversation.waitForQuiescent(roleId);
      const request = model.requests.at(-1)!;
      assert.doesNotMatch(JSON.stringify(request.messages), /转发|装订/u);
      const delivered = withStorage(fixture, ({ business: { db } }) => db.prepare(
        "SELECT r.record_id FROM retrieval_results r JOIN retrieval_queries q USING(retrieval_id) " +
        "JOIN executions e ON e.execution_id = q.execution_id " +
        "WHERE e.trigger_message_id = ? AND q.mode = 'auto' AND r.delivered = 1",
      ).pluck().all(message.messageId));
      return { prompt: request.turnContext ?? "", delivered };
    };
    const control = await ask("scene", "能再借我看一眼那份手稿吗？");
    assert.ok(control.delivered.includes(old.eventId));
    for (const channel of ["scene", "phone"] as const) {
      const choice = await ask(channel, "今天能再借我看一眼那份手稿吗？");
      assert.ok(choice.prompt.includes(old.eventId), channel);
      assert.ok(choice.delivered.includes(old.eventId), channel);
    }
    const recall = await ask("scene", "今天谁拿走了手稿？");
    assert.ok(recall.prompt.includes(today.eventId));
    assert.ok(!recall.prompt.includes(old.eventId));
    assert.deepEqual(recall.delivered, [today.eventId]);
    const manual = app.services.memory.search(roleId, {
      query: "手稿", types: ["event"], dateFrom: "2026-12-08", dateTo: "2026-12-09",
    });
    assert.deepEqual(manual.items.map(item => item.id), [old.eventId]);
  } finally {
    await fixture.close();
  }
});
