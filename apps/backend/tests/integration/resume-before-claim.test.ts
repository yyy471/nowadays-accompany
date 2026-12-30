import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", callId: randomUUID(), name, arguments: args }, { type: "completed", stopReason: "tool_calls" }];
const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

test("恢复后尚未领到原活动就重启，沿原委托继续，未恢复的重启保持停止", async t => {
  let now = Date.parse("2030-11-12T13:16:03Z");
  const options = { now: () => new Date(now), timeZone: "Asia/Shanghai", disableMemoryRuntime: true,
    disablePresetAssistant: true, autonomyReflection: { enabled: false } };
  let stop: () => void;
  const f = createFixture([
    () => { stop(); return call("autonomy_share", { content: "别忘了交胸牌。" }); },
    call("autonomy_share", { content: "到点啦，胸牌记得交回去。" }), reply("换岗后我想歇会儿。"),
  ], options);
  let app = f.app;
  const id = f.roleId;
  t.after(async () => { await app.close(); await f.close(); });
  const restart = async () => {
    await app.close();
    now += 90_000;
    app = createBackendApp(f.app.config, { ...options, modelPortFactory: () => f.model });
  };
  stop = () => app.services.activity.requestStop(id);
  const { scheduleId } = app.services.autonomy.scheduleWake(id, {
    wakeAt: new Date(now + 70_000).toISOString(), intent: "提醒我交胸牌" }, "desktop-user");
  now += 72_000;
  assert.ok(app.conversation.runDueAutonomy(id));
  await app.conversation.waitForIdle(id);
  await restart();
  assert.equal(app.services.activity.view(id).state, "stopped");
  assert.equal(app.services.messages.list(id, f.windowId, 0, 30).items.length, 0);
  // 在活动已持久化为 active、调度即将启动时进入资源维护，模拟迟迟没有领取就退出。
  const { resources, activity } = app.services;
  activity.attachRuntime({ isRunning: () => false, resumeWork(roleId) {
    resources.beginMaintenance(resources.listBindings(roleId)[0]!.resourceId);
    app.conversation.rescheduleAfterStop(roleId);
  } });
  activity.resume(id);
  assert.equal(activity.view(id).state, "active");
  assert.equal(withStorage({ ...f, app }, ({ business: { db } }) =>
    db.prepare("SELECT status FROM tasks").pluck().get()), "paused");
  await restart();
  await app.conversation.waitForIdle(id);
  const rows = withStorage({ ...f, app }, ({ business: { db } }) => db.prepare(`
    SELECT d.status,d.attempt_count,m.content,a.status activity,w.status wake FROM reminder_deliveries d
    JOIN messages m ON m.message_id=d.message_id JOIN autonomy_wakes w USING(schedule_id)
    JOIN autonomy_activities a ON a.activity_id=w.activity_id AND a.execution_id=m.execution_id
    WHERE d.schedule_id=?`).all(scheduleId));
  assert.deepEqual(rows, [{ status:"delivered", attempt_count:1, content:"到点啦，胸牌记得交回去。", activity:"completed", wake:"completed" }]);
  assert.equal(app.services.messages.list(id, f.windowId, 0, 30).items.length, 1);
});

test("旧版已把用户任务恢复为 active，只有上次角色停止的回执才允许启动续行", async t => {
  let now = Date.parse("2031-01-13T13:12:00Z");
  const options = { now: () => new Date(now), timeZone: "Asia/Tokyo", disableMemoryRuntime: true, disablePresetAssistant: true };
  let stop: () => void;
  const f = createFixture([
    call("memory_query", { action:"search", query:"车站广播" }),
    () => { stop(); return call("memory_query", { action:"search", query:"终点站" }); },
    reply("我没找到上次那份录音。"),
  ], options);
  const { roleId: id, windowId: win } = f;
  let app = f.app;
  t.after(async () => { await app.close(); await f.close(); });
  stop = () => app.services.activity.requestStop(id);
  const { message } = app.conversation.submitMessage(id, win, {
    submissionId:randomUUID(), sourcePlatform:"nowadays", content:"之前聊过的那段车站广播，你还找得到吗？" });
  await app.conversation.waitForIdle(id);
  const { activity } = app.services;
  assert.equal(activity.view(id).state, "stopped");
  activity.attachRuntime({ isRunning: () => false, resumeWork() {
    withStorage(f, ({ business }) => {
      const taskId = business.db.prepare("SELECT task_id FROM tasks WHERE status='paused'").pluck().get() as string;
      business.resumeTask({roleId:id,taskId});
    });
  } });
  activity.resume(id);
  assert.equal(withStorage(f, ({business})=>business.db.prepare("SELECT status FROM tasks").pluck().get()), "active");
  await app.close();
  now += 10 * 3600_000;
  app = createBackendApp(f.app.config, { ...options, modelPortFactory: () => f.model });
  await app.conversation.waitForIdle(id);
  const result = withStorage({ ...f,app }, ({business:{db}}) => db.prepare(`
    SELECT e.status,t.status task FROM messages m JOIN executions e ON e.execution_id=m.processed_by_execution_id
    JOIN execution_tasks r ON r.execution_id=e.execution_id JOIN tasks t USING(task_id)
    WHERE m.message_id=? AND r.relation='continues'`).all(message.messageId));
  assert.deepEqual(result, [{status:"completed",task:"completed"}]);
  assert.equal(app.services.messages.list(id,win,0,20).items.at(-1)?.content,"我没找到上次那份录音。");
});
