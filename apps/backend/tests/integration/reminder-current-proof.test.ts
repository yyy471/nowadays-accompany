import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type:"tool_call", name, callId:randomUUID(), arguments:args }, { type:"completed", stopReason:"tool_calls" }];
const say = (text: string): ModelEvent[] => [{type:"text_delta",text},{type:"completed",stopReason:"stop"}];
async function tell(f: Fixture, content: string) {
  f.app.conversation.submitMessage(f.roleId,f.windowId,{sourcePlatform:"nowadays",submissionId:randomUUID(),content});
  await f.app.conversation.waitForIdle(f.roleId);
}
const delivery = (f: Fixture) => withStorage(f, ({business:{db}}) =>
  db.prepare(`SELECT d.status,d.terminal_reason reason,m.content FROM reminder_deliveries d
    LEFT JOIN messages m ON m.message_id=d.message_id`).get());

test("同一句话里报完另一项进度，不会取消还在等待的凌晨委托", async t => {
  let clock = "2033-07-02T15:55:00.000Z";
  const due = "2033-07-02T16:10:00.000Z";
  const body = "该把面团冷藏了。";
  const f = createFixture([
    call("autonomy_schedule",{wakeAt:due,intent:"提醒我冷藏面团"}), say("一刻钟，记着呢。"),
    say("行，时间还够。"), call("autonomy_share",{content:body}), say("我去睡了。")
  ], {now:()=>new Date(clock),timeZone:"Asia/Shanghai",autonomyReflection:{enabled:false}});
  t.after(()=>f.close());
  await tell(f,"一刻钟后提醒我冷藏面团。");
  clock="2033-07-02T15:58:00.000Z";
  await tell(f,"我已经收拾好料理台了，等你提醒我冷藏面团。");
  clock=due;
  assert.ok(f.app.conversation.runDueAutonomy(f.roleId));
  await f.app.conversation.waitForIdle(f.roleId);
  assert.deepEqual(delivery(f),{status:"delivered",reason:null,content:body});
});

test("玩家本人明确报完委托后，旁边的问句也不能触发补发", async t => {
  let clock="2032-06-01T10:11:00.000Z";
  const due="2032-06-01T10:27:00.000Z";
  const f = createFixture([say("我再想想。"),call("autonomy_share",{content:"去确认开场时间吧。"}),say("那就不问了。")],
    {now:()=>new Date(clock),timeZone:"Asia/Shanghai",autonomyReflection:{enabled:false}});
  t.after(()=>f.close());
  const {app,roleId:id}=f;
  app.services.autonomy.scheduleWake(id,{wakeAt:due,intent:"确认开场时间"},"desktop-user");
  clock="2032-06-01T10:16:00.000Z";
  await tell(f,"我已经确认开场时间了。你在考虑坐哪一排吗？");
  clock=due;
  assert.ok(app.conversation.runDueAutonomy(id));
  await app.conversation.waitForIdle(id);
  assert.deepEqual(delivery(f),{status:"cancelled",reason:"TOPIC_RESOLVED",content:null});
});

test("旧版排队候选的标签和委托吻合，实际短信未提及该事，拒发并保留原委托", async t => {
  let clock="2035-03-06T04:18:01.000Z";
  const due="2035-03-06T04:28:00.000Z";
  const f=createFixture([call("autonomy_share",{content:"别忘了换值班卡。"}),say("等一会儿。")],
    {now:()=>new Date(clock), timeZone:"UTC",autonomyReflection:{enabled:false}});
  t.after(()=>f.close());
  const {app,roleId:id}=f;
  const a=app.services.autonomy;
  a.scheduleWake(id,{wakeAt:due,intent:"换值班卡"},"desktop-user");
  a.setShareTypingProbe(()=>true);
  clock=due;
  assert.ok(app.conversation.runDueAutonomy(id));
  await app.conversation.waitForIdle(id);
  // 旧版以执行编号直接关联整条草稿。只改草稿，保留原版本、来源、频道和待发状态。
  const result=withStorage(f,({business:{db}})=>db.prepare(
    "UPDATE proactive_share_candidates SET content=? WHERE schedule_id IS NOT NULL AND status='pending'"
  ).run("<action>把换值班卡的便签压好</action>新来的小狗已经在岗亭睡熟了。"));
  assert.equal(result.changes,1);
  clock="2035-03-06T04:28:15.000Z";
  a.setShareTypingProbe(()=>false);
  a.flushShares(id);
  assert.equal(app.services.messages.list(id,f.windowId,0,10).items.length,0);
  assert.deepEqual(delivery(f),{status:"pending",reason:"REMINDER_SUBJECT_MISMATCH",content:null});
  assert.equal(a.listWakes(id).filter(w=>w.status==="pending" && w.scheduleId).length,1);
});
