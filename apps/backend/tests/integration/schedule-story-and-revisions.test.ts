import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AutonomyScheduleService } from "../../src/application/conversation/autonomy-schedule-service.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const schedules = (r: ModelRequest) => r.tools.filter(tool => tool.name.startsWith("autonomy_schedule"));
const line = (content: string) => ({ content, submissionId: randomUUID(), sourcePlatform: "nowadays" as const });

test("现场使用故事时钟时不透露实际安排，现实独处仍能按时读取自己的计划", async t => {
  let clock = Date.parse("2028-09-02T11:31:00Z");
  const model = new ScriptedChatModel([reply("女王的仪仗会在日落前到。"), reply("我把木版按顺序排好了。")]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock), timeZone: "UTC" });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const intent = "核验槐木版画批次";
  app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(clock + 460_000).toISOString(), intent });
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, {
    state: { ...state, timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime: "暮冬祭典第七日" } },
    expectedVersion: version,
  });
  app.conversation.submitMessage(roleId, windowId, line("神官，明日的巡礼有什么安排？"));
  await app.conversation.waitForIdle(roleId);
  assert.deepEqual(schedules(model.requests[0]!), []);
  assert.ok(!JSON.stringify(model.requests[0]).includes(intent));
  clock += 462_000;
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  assert.equal(schedules(model.requests[1]!).length, 4);
  assert.ok(JSON.stringify(model.requests[1]).includes(intent));
});

test("普通直聊暂停后切换剧情，复用任务目录时删除真实日程工具", async t => {
  const model = new ScriptedChatModel([
    () => {
      f.app.services.activity.requestStop(f.roleId);
      return [{ type: "tool_call", name: "autonomy_schedule_list", callId: "lighthouse", arguments: {} },
        { type: "completed", stopReason: "tool_calls" }];
    }, reply("守灯人把值班簿合上了。"),
  ]);
  const f = createFixtureWithModel(model, { now: () => new Date("2028-03-03T07:43:00Z") });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.conversation.submitMessage(roleId, windowId, line("你下周有空一起出门吗？"));
  await app.conversation.waitForIdle(roleId);
  assert.equal(schedules(model.requests[0]!).length, 4);
  withStorage(f, ({ business }) => business.updateWindowSettings({ roleId, windowId, dialogueMode: "story" }));
  app.services.activity.resume(roleId);
  await app.conversation.waitForIdle(roleId);
  assert.deepEqual(schedules(model.requests[1]!), []);
});

test("执行的剧情身份独立于当前窗口，历史列表回执、变更和创建都不放行", async t => {
  const now = "2028-01-06T08:11:00.000Z";
  const f = createFixture([], { now: () => new Date(now) });
  t.after(() => f.close());
  withStorage(f, ({ business: b }) => {
    const { roleId, windowId } = f;
    const svc = new AutonomyScheduleService(b.db, roleId);
    const turns = new ConversationStore(b.db, roleId);
    const scheduleId = randomUUID();
    svc.store.create({ id: scheduleId, origin: "independent", intent: "替换调音台推子", dueAt: "2028-01-06T10:00:00Z", executionId: null, now });
    b.submitMessage(roleId, windowId, line("电台里只剩一张节目表。"));
    const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
    const list = { executionId, stepKey: "saved-list", operation: "list" as const };
    assert.ok(svc.command(list, now));
    b.db.prepare("UPDATE executions SET dialogue_mode='story' WHERE execution_id=?").run(executionId);
    assert.throws(() => svc.command(list, now), { code: "STORY_CLOCK_SCHEDULE" });
    for (const operation of ["list", "cancel", "update", "create"] as const) {
      assert.throws(() => svc.command({ executionId, operation, stepKey: randomUUID(), scheduleId,
        expectedRevision: 1, intent: "剪辑广告", wakeAt: "2028-01-06T11:27:00Z" }, now), { code: "STORY_CLOCK_SCHEDULE" });
    }
    assert.equal(svc.store.get(scheduleId)?.status, "pending");
    assert.equal(svc.store.list().length, 1);
  });
});

test("改口和问句不能授权，明确改期或取消不被同批其他事项的否定覆盖", async t => {
  const now = "2028-02-01T01:04:00.000Z";
  const f = createFixture([], { now: () => new Date(now) });
  t.after(() => f.close());
  withStorage(f, ({ business: b }) => {
    const { roleId, windowId } = f;
    const svc = new AutonomyScheduleService(b.db, roleId);
    const turns = new ConversationStore(b.db, roleId);
    for (const [topic, operation, messages, allowed] of [
      ["取底片", "cancel", ["取消取底片的提醒。", "等等，还是不要取消。"], false],
      ["浇薄荷", "update", ["把浇薄荷的提醒提前。", "还是按原来的时间。"], false],
      ["寄围巾", "cancel", ["要不要取消寄围巾提醒？"], false],
      ["送唱片", "update", ["你把送唱片的提醒推迟了吗"], false],
      ["领餐券", "cancel", ["别取消领餐券提醒。", "我决定了，取消领餐券提醒。", "别取消修鞋提醒。"], true],
      ["复印图纸", "update", ["复印图纸的提醒改到三点。别改装裱的时间。"], true],
    ] as const) {
      const scheduleId = randomUUID();
      svc.store.create({ id: scheduleId, origin: "desktop_user", intent: "提醒我" + topic, dueAt: "2028-02-01T08:00:00Z", now, executionId: null });
      for (const content of messages) b.submitMessage(roleId, windowId, line(content));
      const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
      const change = () => svc.command({ operation, scheduleId, executionId, stepKey: randomUUID(),
        expectedRevision: 1, wakeAt: "2028-02-01T07:00:00Z" }, now);
      if (allowed) {
        const result = change();
        assert.ok("status" in result && result.status === "awaiting_commit");
      }
      else assert.throws(change, { code: "AUTONOMY_SCHEDULE_PROTECTED" });
      turns.commitConversation({ executionId, content: "收到。", statePatch: {}, now });
      const result = svc.store.get(scheduleId)!;
      assert.equal(result.revision, allowed && operation === "update" ? 2 : 1, topic);
      assert.equal(result.status, allowed && operation === "cancel" ? "cancelled" : "pending", topic);
    }
  });
});

test("预记命令提交时再次核对最新意思和原件的故事时间", async t => {
  const now = "2028-12-15T02:43:00.000Z";
  const f = createFixture([], { now: () => new Date(now) });
  t.after(() => f.close());
  withStorage(f, ({ business: b }) => {
    const { roleId, windowId } = f;
    const svc = new AutonomyScheduleService(b.db, roleId);
    const turns = new ConversationStore(b.db, roleId);
    for (const [operation, intent, request, later] of [
      ["update", "提醒我交胶卷", "把交胶卷提醒推迟半小时。", "不用推迟交胶卷提醒了。"],
      ["cancel", "提醒我取邮包", "请删掉取邮包的提醒。", "这条提醒保留吧。"],
      ["cancel", "提醒我洗墨碟", "取消洗墨碟提醒。", null],
    ] as const) {
      const scheduleId = randomUUID();
      svc.store.create({ id: scheduleId, origin: "desktop_user", intent, dueAt: "2028-12-15T07:00:00Z", now, executionId: null });
      b.submitMessage(roleId, windowId, line(request));
      const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
      svc.command({ operation, scheduleId, expectedRevision: 1, executionId, stepKey: randomUUID(), wakeAt: "2028-12-15T07:30:00Z" }, now);
      if (later) {
        const { message } = b.submitMessage(roleId, windowId, line(later));
        b.db.prepare("UPDATE messages SET claimed_by_execution_id=? WHERE message_id=?").run(executionId, message.messageId);
      } else {
        b.db.exec(`CREATE TEMP TRIGGER late_story AFTER INSERT ON experience_references WHEN NEW.actor_id='player'
          BEGIN UPDATE experience_references SET story_time='' WHERE evidence_id=NEW.evidence_id; END`);
      }
      turns.commitConversation({ executionId, content: "已核对。", statePatch: {}, now });
      assert.equal(b.db.prepare("SELECT status FROM autonomy_schedule_commands WHERE execution_id=?").pluck().get(executionId), "revoked", request);
      assert.equal(svc.store.get(scheduleId)?.revision, 1);
      assert.equal(svc.store.get(scheduleId)?.status, "pending");
    }
  });
});
