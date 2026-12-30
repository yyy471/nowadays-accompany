import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

for (const step of [
  { title:"已提交接着做的决定", start:"2031-09-04T06:09:00Z", intent:"提醒我封存底片", text:"记得封存底片。", note:"还有一盒没标日期。" },
  { title:"刚领到任务且尚无检查点", start:"2032-12-12T04:41:00Z", intent:"提醒我提交名单", text:"到提交名单的时间了。" },
]) test("宿主重启后沿同一份委托继续，" + step.title, async t => {
  let ms = Date.parse(step.start);
  const opts = { now: () => new Date(ms), timeZone:"Asia/Shanghai", disableMemoryRuntime:true,
    disablePresetAssistant:true, autonomyReflection:{enabled:false} };
  const f = createFixture([[
    { type:"tool_call", name:"autonomy_share", arguments:{ content:step.text }, callId:randomUUID() },
    { type:"completed", stopReason:"tool_calls" }
  ], [{type:"text_delta",text:"先歇一会儿。"}, {type:"completed",stopReason:"stop"}]], opts);
  let app = f.app;
  const { roleId:id, windowId:win } = f;
  t.after(async () => { await app.close(); await f.close(); });
  const a = app.services.autonomy;
  const { wakeId, scheduleId } = a.scheduleWake(id, {
    wakeAt:new Date(ms + 480_000).toISOString(), intent:step.intent }, "desktop-user");
  ms += 480_000;
  const { execution,taskId,activity } = a.beginDueWake(id,a.ensureAutonomyWindow(id),undefined,wakeId)!;
  if (step.note) app.roleAccess.withStore(id, ({business:{db}}) => new ConversationStore(db,id,opts.timeZone)
    .commitConversation({executionId:execution.executionId,content:step.note!,statePatch:{},countsAsConversationRound:false,
      now:new Date(ms).toISOString(),taskDecision:{taskId,action:{kind:"continue",reason:"再核对一项"}}}));
  await app.close();
  ms += 64_000;
  app = createBackendApp(f.app.config, { ...opts, modelPortFactory:()=>f.model });
  await app.conversation.waitForIdle(id);
  assert.deepEqual(app.services.messages.list(id,win,0,15).items.map(m=>m.content),[step.text]);
  const rows = app.roleAccess.withStore(id,({business:{db}})=>db.prepare(`
    SELECT d.status, d.attempt_count attempts, a.activity_id activity, w.wake_id wake, t.status task
      FROM reminder_deliveries d JOIN autonomy_wakes w USING(schedule_id)
      JOIN autonomy_activities a ON a.activity_id=w.activity_id JOIN tasks t ON t.task_id=a.task_id
      JOIN messages m ON m.message_id=d.message_id AND m.execution_id=a.execution_id
      WHERE d.schedule_id=? AND w.status='completed' AND a.status='completed' AND t.task_id=?`).all(scheduleId,taskId));
  assert.deepEqual(rows,[{status:"delivered",attempts:1,activity:activity.activityId,wake:wakeId,task:"completed"}]);
});
