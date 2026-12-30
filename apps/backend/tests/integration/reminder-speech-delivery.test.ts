import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", name, arguments: args, callId: randomUUID() }, { type: "completed", stopReason: "tool_calls" }];
const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const delivery = (f: Fixture) => withStorage(f, ({ business: { db } }) =>
  db.prepare("SELECT status,attempt_count,message_id,next_retry_at FROM reminder_deliveries").get() as
    { status: string; attempt_count: number; message_id: string | null; next_retry_at: string | null });

async function wake(f: Fixture) {
  assert.ok(f.app.conversation.runDueAutonomy(f.roleId));
  await f.app.conversation.waitForIdle(f.roleId);
}

test("明确凌晨委托不授权只在动作与标签中命中的闲聊，次轮按实际短信结算", async t => {
  let clock = "2029-05-12T15:38:00.000Z";
  const due = "2029-05-12T16:08:00.000Z";
  const f = createFixture([
    call("autonomy_schedule", { wakeAt: due, intent: "提醒我锁侧门" }), reply("嗯，到点我叫你。"),
    call("autonomy_share", { topicKey: "锁侧门", content: "<action>翻出锁侧门的记录</action>我的耳环找着了。" }),
    reply("先收进盒子里。"),
    call("autonomy_share", { topicKey: "值班", content: "到点啦，记得把侧门锁上。" }), reply("我也收工。"),
  ], { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.conversation.submitMessage(roleId, windowId, {
    content: "半小时后提醒我锁侧门。", sourcePlatform: "nowadays", submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  clock = due;
  await wake(f);
  assert.deepEqual(delivery(f), { status: "pending", attempt_count: 1, message_id: null, next_retry_at: "2029-05-12T16:09:00.000Z" });
  assert.equal(withStorage(f, ({ business: { db } }) => db.prepare("SELECT count(*) FROM proactive_share_candidates").pluck().get()), 0);
  assert.equal(app.services.messages.list(roleId, windowId, 0, 20).items.length, 2);
  clock = "2029-05-12T16:09:03.000Z";
  await wake(f);
  const messages = app.services.messages.list(roleId, windowId, 0, 20).items;
  assert.equal(messages.length, 3);
  const sent = messages.find(m => m.content === "到点啦，记得把侧门锁上。");
  assert.equal(sent?.channel, "phone");
  assert.deepEqual(delivery(f), { status: "delivered", attempt_count: 2, message_id: sent!.messageId, next_retry_at: null });
});

test("白天同场活动能送达自己的消息，未提及的委托仍独立保留", async t => {
  let clock = "2031-08-06T03:32:00.000Z";
  const f = createFixture([
    call("autonomy_share", { topicKey: "续借展柜", content: "楼下剧院在招人，我想去问问。" }), reply("还有点犹豫。")
  ], { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const due = "2031-08-06T03:57:00.000Z";
  app.services.autonomy.scheduleWake(roleId, { wakeAt: due, intent: "续借展柜" }, "desktop-user");
  clock = due;
  await wake(f);
  assert.deepEqual(app.services.messages.list(roleId, windowId, 0, 20).items.map(m => m.content), ["楼下剧院在招人，我想去问问。"]);
  assert.deepEqual(withStorage(f, ({ business: { db } }) =>
    db.prepare("SELECT status,schedule_id FROM proactive_share_candidates").all()), [{ status: "delivered", schedule_id: null }]);
  assert.deepEqual(delivery(f), { status: "pending", attempt_count: 1, message_id: null, next_retry_at: "2031-08-06T03:58:00.000Z" });
});
