import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

function share(callId: string, content: string): ModelEvent[] {
  return [{ type: "tool_call", callId, name: "autonomy_share", arguments: { content } },
    { type: "completed", stopReason: "tool_calls" }];
}

function end(text: string): ModelEvent[] {
  return [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
}

function session(t: TestContext, start: string, scripts: Parameters<typeof createFixture>[0]) {
  let now = Date.parse(start);
  const f = createFixture(scripts, { now: () => new Date(now), timeZone: "UTC" });
  t.after(() => f.close());
  const { roleId: id, app: { conversation, services: { activity, autonomy } } } = f;
  const after = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  const advance = (seconds: number) => { now += seconds * 1000; };
  const idle = () => conversation.waitForIdle(id);
  const rows = (sql: string) => withStorage(f, ({business}) => business.db.prepare(sql).all());
  const receipts = () => rows(`SELECT d.status,d.attempt_count attempts,d.terminal_reason reason,
    c.schedule_revision revision,m.content FROM reminder_deliveries d
    LEFT JOIN proactive_share_candidates c ON c.candidate_id=d.candidate_id AND c.schedule_id=d.schedule_id
    LEFT JOIN messages m ON m.message_id=d.message_id AND m.message_id=c.delivered_message_id ORDER BY d.rowid`);
  const states = () => rows(`SELECT a.status activity,e.status execution,w.status wake,t.status task
    FROM autonomy_activities a JOIN executions e USING(execution_id) JOIN tasks t USING(task_id)
    JOIN autonomy_wakes w ON w.wake_id=a.wake_id AND w.activity_id=a.activity_id`);
  return { f, id, activity, autonomy, conversation, after, advance, idle, rows, states, receipts };
}

test("改期后在工具派发前停下，续行遇输入让路，主窗收件后不再补发", async t => {
  const content = "该去取陶坯了。";
  const s = session(t, "2027-06-10T14:21:00Z", [
    () => { s.activity.requestStop(s.id); return share("kiln-first", "取陶坯时带个盒子。"); },
    share("kiln-resumed", content), end("等她看完再收拾工作台。"),
  ]);
  const { id, autonomy, activity, conversation } = s;
  const original = autonomy.scheduleWake(id, { wakeAt: s.after(80), intent: "提醒我取陶坯" }, "desktop-user");
  autonomy.reviseSchedule(id, original.scheduleId!, { expectedRevision: 1, wakeAt: s.after(180), intent: original.intent });
  s.advance(182);
  assert.ok(conversation.runDueAutonomy(id));
  await s.idle();
  assert.deepEqual(s.states(), [{ activity: "paused", execution: "paused", wake: "claimed", task: "paused" }]);
  assert.deepEqual(s.rows("SELECT status FROM proactive_share_candidates"), []);
  s.advance(31);
  autonomy.setShareTypingProbe(() => true);
  activity.resume(id);
  conversation.rescheduleAfterStop(id);
  await s.idle();
  assert.deepEqual(s.receipts().at(-1), { status: "candidate_pending", attempts: 1, reason: "USER_TYPING", revision: 2, content: null });
  assert.deepEqual(s.states(), [{ activity: "completed", execution: "completed", wake: "completed", task: "completed" }]);
  s.advance(13);
  autonomy.setShareTypingProbe(() => false);
  autonomy.flushShares(id);
  s.advance(90);
  assert.equal(conversation.runDueAutonomy(id), false);
  assert.deepEqual(s.receipts().at(-1), { status: "delivered", attempts: 1, reason: null, revision: 2, content });
  assert.deepEqual(s.rows("SELECT status FROM proactive_share_candidates"), [{ status: "delivered" }]);
});

test("正式发布后停止，重复发送意图和遗留未结算状态均不影响另一条同名委托", async t => {
  const content = "到时间还钥匙了。";
  const s = session(t, "2027-07-16T09:03:00Z", [
    share("north", content), share("north-repeat", "还钥匙的时间到了。"), end("北边的值班结束。"),
    share("south", content), end("南边的值班也结束了。"),
  ]);
  const { id, autonomy, activity, conversation } = s;
  for (const delay of [130, 440]) autonomy.scheduleWake(id, { wakeAt: s.after(delay), intent: "提醒我还钥匙" }, "desktop-user");
  const unsubscribe = autonomy.subscribeShares(() => activity.requestStop(id));
  s.advance(130);
  assert.ok(conversation.runDueAutonomy(id));
  await s.idle();
  unsubscribe();
  assert.equal(activity.view(id).state, "stopped");
  assert.deepEqual(s.states(), [{ activity: "paused", execution: "paused", wake: "claimed", task: "paused" }]);
  const delivered = { status: "delivered", attempts: 1, reason: null, revision: 1, content };
  assert.deepEqual(s.receipts()[0], delivered);
  s.advance(55);
  activity.resume(id);
  await s.idle();
  assert.deepEqual(s.rows("SELECT status FROM proactive_share_candidates"), [{ status: "delivered" }]);
  // 构造旧库的结算缺口，保留正式发布记录，检查重审只认原修订。
  withStorage(s.f, ({ business: { db } }) => db.exec(`
    UPDATE autonomy_schedules SET status='executing' WHERE status='completed';
    UPDATE reminder_deliveries SET status='executing',message_id=NULL,delivered_at=NULL,candidate_id=NULL WHERE status='delivered';
  `));
  autonomy.reconcileReminders(id);
  autonomy.reconcileReminders(id);
  assert.deepEqual(s.receipts()[0], delivered);
  s.advance(255);
  assert.ok(conversation.runDueAutonomy(id));
  await s.idle();
  assert.deepEqual(s.receipts(), [delivered, delivered]);
  assert.deepEqual(s.rows("SELECT count(DISTINCT message_id) n FROM reminder_deliveries"), [{ n: 2 }]);
});

test("旧版活动仍在运行时也能接回，普通分享不替未送达的提醒结算", async t => {
  const s = session(t, "2027-08-27T16:17:00Z", [
    () => { s.activity.requestStop(s.id); return share("gate", "仓门别忘关。"); },
    share("cloud", "云散了，雨应该停了。"), end("等下一班车。"),
    share("gate-retry", "该关仓门了。"), end("清点完了。"),
  ]);
  const { id, autonomy, activity, conversation } = s;
  autonomy.scheduleWake(id, { wakeAt: s.after(206), intent: "提醒我关仓门" }, "desktop-user");
  s.advance(210);
  assert.ok(conversation.runDueAutonomy(id));
  await s.idle();
  withStorage(s.f, ({ business }) => business.db.exec("UPDATE autonomy_activities SET status='running' WHERE status='paused'"));
  s.advance(29);
  activity.resume(id);
  await s.idle();
  assert.deepEqual(s.receipts(), [{ status: "pending", attempts: 1, reason: "REMINDER_NO_DELIVERY", revision: null, content: null }]);
  assert.deepEqual(s.rows("SELECT schedule_id FROM proactive_share_candidates WHERE status='delivered'"), [{ schedule_id: null }]);
  s.advance(61);
  assert.ok(conversation.runDueAutonomy(id));
  await s.idle();
  assert.deepEqual(s.receipts(), [{ status: "delivered", attempts: 2, reason: null, revision: 1, content: "该关仓门了。" }]);
});

test("独立活动恢复后仍可选择安静结束，不生成主窗消息", async t => {
  const quiet: ModelEvent[] = [{ type: "tool_call", name: "autonomy_finish", callId: "hush", arguments: { outcome: "quiet" } },
    { type: "completed", stopReason: "tool_calls" }];
  const s = session(t, "2027-03-24T12:00:00Z", [
    () => { s.activity.requestStop(s.id); return share("before", "我想试试新的茶盏。"); }, quiet,
  ]);
  const { id, autonomy, activity, conversation } = s;
  autonomy.scheduleWake(id, { wakeAt: s.after(160), intent: "歇一会儿，看看阳台上的茶盏" });
  s.advance(160);
  assert.ok(conversation.runDueAutonomy(id));
  await s.idle();
  s.advance(720);
  activity.resume(id);
  await s.idle();
  assert.deepEqual(s.states(), [{ activity: "completed", execution: "completed", wake: "completed", task: "completed" }]);
  assert.deepEqual(s.rows("SELECT message_id FROM messages"), []);
  assert.equal(s.rows("SELECT execution_id FROM autonomy_records").length, 1);
});
