import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture, ScriptedChatModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", callId: randomUUID(), name, arguments: args }, { type: "completed", stopReason: "tool_calls" }];
const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

async function send(f: Fixture, content: string) {
  f.app.conversation.submitMessage(f.roleId, f.windowId, {
    content, channel:"phone", sourcePlatform:"nowadays", submissionId:randomUUID() });
  await f.app.conversation.waitForQuiescent(f.roleId);
}

test("只改变玩家联系意愿，写下的私人经历跨日仍在，主窗只记实际收到的话", async () => {
  const note = "羽毛球筒。里面剩下三根散羽，我打算夹进那本掉页的菜谱。";
  const news = "你猜怎么着，球筒里那三根毛，颜色还都不一样。";
  const day = ["我回来拿车了。", "你昨天找的羽毛球筒呢？", "菜谱是装订线松了吧？"];
  async function branch(request: string) {
    let clock = "2033-01-24T11:46:00.000Z";
    const opts = { now: () => new Date(clock), timeZone:"Asia/Shanghai", autonomyReflection:{ enabled:false },
      disableMemoryRuntime:true, disablePresetAssistant:true };
    const f = createFixture([reply("行，我到楼下翻翻库房。"),
      call("memory_write", {action:"diary",mode:"create",content:note}),
      call("autonomy_share", {content:news,topicKey:"储物间"}), reply("我想学装帧。"),
      reply("停车棚的灯又亮了？"), reply("找到了，拿来当书签正好。"), reply("我想先拆两针看看。")], opts);
    let app = f.app;
    const { roleId:id, windowId:win } = f;
    const history = () => app.services.messages.list(id, win, 0, 30).items.map(m => m.content);
    const query = (sql: string) => withStorage({ ...f,app }, ({business}) => business.db.prepare(sql).all());
    try {
      app.services.roles.updateDefinition(id, { displayName:"陈杉",
        definition:{text:"陈杉，街道活动中心管理员，和玩家住在同一栋楼。\n爱好：插花、围棋、长跑"} });
      await send(f, "我去替夜班。" + request);
      const wakeAt = "2033-01-24T13:07:00.000Z";
      app.services.autonomy.scheduleWake(id, { wakeAt, intent:"找找旧的运动器材" });
      clock = wakeAt;
      assert.ok(app.conversation.runDueAutonomy(id));
      await app.conversation.waitForQuiescent(id);
      const before = history();
      await app.close();
      clock = "2033-01-25T00:33:00.000Z";
      app = createBackendApp(f.app.config, { ...opts, modelPortFactory: () => f.model });
      assert.deepEqual(history(), before);
      const checks = [];
      assert.ok(f.model instanceof ScriptedChatModel);
      for (const text of day) {
        await send({ ...f,app }, text);
        const req = f.model.requests.at(-1)!;
        const requestText = [req.system, req.turnContext, ...req.messages.map(m=>m.content)].join("\n");
        checks.push({diary:requestText.includes(note),private:requestText.includes("不能推断对方知情"),
          shared:requestText.includes(news)});
        clock = new Date(Date.parse(clock)+100_000).toISOString();
      }
      assert.deepEqual(query("SELECT content FROM diaries"), [{content:note}]);
      assert.deepEqual(query("SELECT status FROM autonomy_activities"), [{status:"completed"}]);
      assert.ok(!history().includes(note));
      assert.equal(history().length, before.length + 6);
      assert.ok(checks[1]?.diary && checks[1]?.private);
      return { checks, received:before.includes(news),
        receipts:query("SELECT status,resolved_reason FROM proactive_share_candidates") };
    } finally {
      if (app !== f.app) await app.close();
      await f.close();
    }
  }
  const restricted = await branch("今晚不要联系我。");
  const invited = await branch("今晚可以联系我。");
  assert.deepEqual(restricted.receipts, [{status:"cancelled", resolved_reason:"USER_STOPPED"}]);
  assert.deepEqual(invited.receipts, [{status:"delivered", resolved_reason:"DELIVERED"}]);
  assert.ok(!restricted.received && restricted.checks.every(row => !row.shared));
  assert.ok(invited.received && invited.checks.every(row => row.shared));
});

test("委托已排队，玩家在午夜前改口，进入静默时不把取消改写成延后投递", async t => {
  let clock = "2034-04-13T14:43:00.000Z";
  const due = "2034-04-13T15:29:00.000Z";
  const f = createFixture([call("autonomy_schedule", {wakeAt:due,intent:"提醒我查车次"}),reply("我来叫你。"),
    call("autonomy_share",{content:"查车次的时间到了。"}),reply("我留在站前。"),reply("听你的。")],
    {now:()=>new Date(clock),timeZone:"Asia/Shanghai",autonomyReflection:{enabled:false}});
  t.after(()=>f.close());
  const {app,roleId:id}=f;
  await send(f,"今晚十一点二十九分提醒我查车次。");
  clock=due;
  const {autonomy}=app.services;
  autonomy.setShareTypingProbe(()=>true);
  assert.ok(app.conversation.runDueAutonomy(id));
  await app.conversation.waitForIdle(id);
  const state=()=>withStorage(f,({business:{db}})=>db.prepare(
    "SELECT status,terminal_reason,message_id FROM reminder_deliveries").get());
  assert.deepEqual(state(),{status:"candidate_pending",terminal_reason:"USER_TYPING",message_id:null});
  clock="2034-04-13T15:49:00.000Z";
  await send(f,"今晚不用再提醒我查车次了。");
  clock="2034-04-13T16:03:00.000Z";
  autonomy.setShareTypingProbe(()=>false);
  autonomy.flushShares(id);
  assert.deepEqual(state(),{status:"cancelled",terminal_reason:"USER_STOPPED",message_id:null});
  assert.equal(autonomy.hasPendingShares(id),false);
});
