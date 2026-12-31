import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ConcernSignalStore } from "../../src/storage/memory/concern-signal-store.js";
import { concernTopics } from "../../src/domain/concern-signal.js";
import { classifyAutonomyOutcome } from "../../src/application/conversation/autonomy-outcome-classifier.js";
import { parseFormationResponse } from "../../src/application/memory/memory-formation-parser.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { BUSINESS_SCHEMA_V75_SQL, openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";
import { MOBILE_MESSAGE_SCHEMA } from "../../src/storage/core/schema-mobile.js";
import { MOBILE_SYNC_SCHEMA } from "../../src/storage/core/schema-mobile-sync.js";
import { MOBILE_MEDIA_SCHEMA, MOBILE_MEDIA_TRIGGERS } from "../../src/storage/core/schema-mobile-media.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { AutonomyArbitrationStore } from "../../src/storage/conversation/autonomy-arbitration-store.js";
import { ReflectionOpportunityStore } from "../../src/storage/conversation/reflection-opportunity-store.js";
import { AutonomyScheduleService, schedulePermitsContact } from "../../src/application/conversation/autonomy-schedule-service.js";
import { scheduleTopic } from "../../src/storage/conversation/autonomy-schedule-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import type { ModelEvent } from "../../src/domain/model.js";

const now = "2026-12-08T02:00:00.000Z";
const after = (minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();
function roleFixture(t: TestContext) {
  const root = mkdtempDisposableSync(join(tmpdir(), "nowadays-autonomy79-"));
  const role = new RoleStore(join(root.path, "role.db"), { timeZone: "Asia/Shanghai" });
  t.after(() => { role.close(); root.remove(); });
  const roleId = randomUUID();
  const { window } = role.createRoleRecord({ roleId, displayName: "离线测试", definitionText: "测试", definitionPayload: {}, initialState: {} });
  const db = role.db;
  const memory = new MemoryStore(db);
  function message(content: string) {
    const m = role.submitMessage(roleId, window.windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() }).message;
    registerMessageEvidence(db, { roleId, messageIds: [m.messageId], executionId: null, now });
    return memory.listEvidence(roleId).find(e => e.sourceId === m.messageId)!.evidenceId;
  }
  return { db, roleId, windowId: window.windowId, memory, message, role };
}

test("V78 原库无损升级，两次打开不重复，兼容旧预约且不提升普通 UUID 权限", t => {
  const root = mkdtempDisposableSync(join(tmpdir(), "nowadays-migrate79-"));
  t.after(() => root.remove());
  const path = join(root.path, "business.sqlite");
  const old = new Database(path);
  const standalone = randomUUID(), reminder = "user-reminder:" + randomUUID();
  try {
    old.exec(BUSINESS_SCHEMA_V75_SQL + MOBILE_MESSAGE_SCHEMA + MOBILE_SYNC_SCHEMA + MOBILE_MEDIA_SCHEMA + MOBILE_MEDIA_TRIGGERS);
    old.exec(`PRAGMA user_version=78;
      INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,
        created_at,updated_at,pending_reflection_at,pending_reflection_immediate)
        VALUES ('r','原名','保留原件','{}',1,'{}',9,'old','old','${now}',1);
      INSERT INTO evidence_records(evidence_id,role_id,source_kind,source_id,window_id,task_id,execution_id,source_status,occurred_at,local_date,role_sequence,created_at) VALUES ('e','r','tool_result','old',NULL,NULL,NULL,'success','${now}','2026-12-08',1,'old');
      INSERT INTO evidence_processing VALUES ('e','failed',NULL,2,'later',NULL,'OLD_ERROR','old');`);
    for (const id of [standalone, reminder, "first-activation:r", "coplay/r", "role-exchange:contact:x", "reflection:idle:1", "budget"]) {
      old.prepare(`INSERT INTO autonomy_wakes(wake_id,role_id,kind,scheduled_at,intent,status,created_at,updated_at)
        VALUES (?,'r',?,?,'去取书','pending',?,?)`).run(id, id === "budget" ? "budget_resume" : "scheduled", after(60), now, now);
    }
  } finally { old.close(); }
  for (let i = 0; i < 2; i++) {
    const { db, schemaVersion } = openBusinessDatabase(path, { create: false, timeZone: "Asia/Shanghai" });
    try {
      assert.equal(schemaVersion, 84);
      assert.equal(db.prepare("SELECT definition_text FROM roles").pluck().get(), "保留原件");
      assert.deepEqual(db.prepare("SELECT origin FROM autonomy_schedules ORDER BY origin").pluck().all(), ["desktop_user", "legacy_independent"]);
      assert.equal(db.prepare("SELECT schedule_id FROM reminder_deliveries").pluck().get(), reminder);
      assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes").pluck().get(), 7);
      assert.deepEqual(db.prepare("SELECT status,attempt_count,last_error_code FROM evidence_processing").get(),
        { status: "failed", attempt_count: 2, last_error_code: "OLD_ERROR" });
      assert.deepEqual(db.prepare("SELECT generation,immediate FROM reflection_inputs").all(), [{ generation: 1, immediate: 1 }]);
      assert.deepEqual(db.pragma("foreign_key_check"), []);
    } finally { db.close(); }
  }
});

test("保护窗按候选时刻比较，异步形成只消费已领取代际，失败后使用新回执", t => {
  const { db, roleId } = roleFixture(t);
  const store = new AutonomyStore(db, roleId), arb = new AutonomyArbitrationStore(db);
  const far = store.createWake({ kind: "scheduled", scheduledAt: after(7 * 1440), intent: "下周", now });
  for (const kind of ["idle", "post_memory", "evening", "peer"] as const) assert.equal(arb.findBlockingWake(roleId, now, kind), undefined);
  const near = store.createWake({ kind: "scheduled", scheduledAt: after(10), intent: "马上", now });
  assert.equal(arb.findBlockingWake(roleId, now, "evening"), undefined);
  assert.equal(arb.findBlockingWake(roleId, now, "idle")?.wakeId, near.wakeId);
  assert.equal(arb.findBlockingWake(roleId, now, "peer", near.wakeId), undefined);
  store.cancelWake(near.wakeId, now);
  store.markMemoryReflection(now, false, "batch-a");
  store.markMemoryReflection(after(1), true, "batch-a");
  const o = new ReflectionOpportunityStore(db, roleId);
  const id = "reflection:memory:test";
  o.plan({ roleId, opportunityId: id, idempotencyKey: id, kind: "post_memory", eligibleAt: now, sourceRevision: 1, localDate: "2026-12-08" }, now);
  assert.ok(o.claim(id, now));
  store.markMemoryReflection(after(1), false, "batch-b");
  assert.deepEqual(db.prepare("SELECT pending_reflection_at,pending_reflection_seq,pending_reflection_immediate FROM roles").get(),
    { pending_reflection_at: now, pending_reflection_seq: 2, pending_reflection_immediate: 1 });
  o.finish(id, after(2), false);
  assert.deepEqual(db.prepare("SELECT consumed_reflection_seq,pending_reflection_at,pending_reflection_immediate FROM roles").get(),
    { consumed_reflection_seq: 1, pending_reflection_at: after(1), pending_reflection_immediate: 0 });
  const second = id + "2";
  o.plan({ roleId, opportunityId: second, idempotencyKey: second, kind: "post_memory", eligibleAt: now, sourceRevision: 2, localDate: "2026-12-08" }, now);
  assert.ok(o.claim(second, after(3)));
  o.finish(second, after(3), true);
  assert.equal(o.claim(second, after(4)), false);
  assert.ok(o.claim(second, after(8), second + ":retry:1"));
  o.finish(second + ":retry:1", after(8), false);
  assert.equal(db.prepare("SELECT consumed_reflection_seq FROM roles").pluck().get(), 2);
  assert.equal(store.getWake(far.wakeId).status, "pending");
});

test("日程命令步骤幂等，版本、时间、去重、限额和群聊投影隔离", t => {
  const { db, roleId } = roleFixture(t);
  const schedule = new AutonomyScheduleService(db, roleId);
  const create = { operation: "create" as const, executionId: "x", stepKey: "1", wakeAt: after(80), intent: "整理书架" };
  db.prepare(`INSERT INTO executions(execution_id,role_id,trigger_type,status,created_at,updated_at)
    VALUES ('x',?,'autonomous','running',?,?)`).run(roleId, now, now);
  const first = schedule.command(create, now);
  assert.deepEqual(schedule.command(create, now), first);
  const code = (value: string) => (error: unknown) => (error as { code: string }).code === value;
  assert.throws(() => schedule.command({ ...create, stepKey: "2", wakeAt: after(85) }, now), code("AUTONOMY_SCHEDULE_DUPLICATE"));
  assert.throws(() => schedule.command({ ...create, stepKey: "2", wakeAt: "明天" }, now), code("AUTONOMY_SCHEDULE_TIME_AMBIGUOUS"));
  assert.throws(() => schedule.command({ ...create, stepKey: "2", wakeAt: after(8) }, now), code("AUTONOMY_SCHEDULE_LIMIT"));
  schedule.command({ ...create, stepKey: "2", wakeAt: after(35), intent: "整理信件" }, now);
  assert.throws(() => schedule.command({ ...create, stepKey: "3", intent: "试试新主题" }, now), code("AUTONOMY_SCHEDULE_LIMIT"));
  assert.deepEqual(schedule.projection(now, "room", "日程"), []);
  assert.deepEqual(schedule.projection(now, "direct", "你好"), []);
  const items = schedule.projection(now, "direct", "你有空吗");
  assert.deepEqual(items.map(i => i.intent), ["整理信件", "整理书架"]);
  const edit = { operation: "update" as const, executionId: "x", stepKey: "rev", scheduleId: items[1]!.scheduleId, expectedRevision: 1, wakeAt: after(100) };
  schedule.command(edit, now);
  assert.throws(() => schedule.command({ ...edit, stepKey: "conflict" }, now), code("AUTONOMY_SCHEDULE_REVISION_CONFLICT"));
  assert.equal(schedule.store.get(edit.scheduleId)?.revision, 2);
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes WHERE status='cancelled'").pluck().get(), 1);
});

const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", name, arguments: args, callId: randomUUID() }, { type: "completed", stopReason: "tool_calls" }];
const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

test("日程主题去掉连续时间和委托前缀，保留事项里的数量", () => {
  for (const prefix of ["半小时后", "一刻钟后", "十五分钟后", "两小时后", "3天后", "一周后",
    "明天上午9点30分", "后天下午三点半", "今天中午", "今晚", "明早", "晚上8点"]) {
    assert.equal(scheduleTopic("请" + prefix + "，到时记得帮我提醒我取书"), scheduleTopic("提醒我取书"), prefix);
  }
  assert.notEqual(scheduleTopic("半小时后提醒我买十一朵花"), scheduleTopic("提醒我买一朵花"));
});

test("同一委托跨步骤和提交重放只留一条日程、一个物理唤醒", t => {
  const { role, roleId, db, windowId } = roleFixture(t);
  role.submitMessage(roleId, windowId, { content: "半小时后提醒我取书。", sourcePlatform: "nowadays", submissionId: randomUUID() });
  const turns = new ConversationStore(db, roleId);
  const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
  const schedules = new AutonomyScheduleService(db, roleId);
  const create = { operation: "create" as const, executionId, stepKey: "first", wakeAt: after(30), intent: "提醒我取书" };
  const first = schedules.command(create, now);
  assert.ok("scheduleId" in first);
  assert.deepEqual(schedules.command({ ...create, stepKey: "timed", intent: "半小时后提醒我取书" }, now), first);
  assert.deepEqual(schedules.command({ ...create, stepKey: "second", wakeAt: after(32), intent: "请提醒我取书！" }, now), first);
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes WHERE schedule_id IS NOT NULL").pluck().get(), 0);
  turns.commitConversation({ executionId, content: "好。", statePatch: {}, now });
  schedules.store.activate(executionId, now);
  assert.deepEqual(db.prepare("SELECT topic_key FROM autonomy_schedules").pluck().all(), ["取书"]);
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes WHERE schedule_id IS NOT NULL").pluck().get(), 1);
  for (const table of ["autonomy_schedules", "autonomy_wakes", "reminder_deliveries"]) {
    assert.equal(db.prepare("SELECT count(*) FROM " + table + " WHERE status='pending' AND schedule_id=?")
      .pluck().get(first.scheduleId), 1, table);
  }
});

test("同一批用户先委托再明确取消时，不回落成独立计划", t => {
  for (const lines of [["半小时后提醒我取书", "取消取书提醒"], ["半小时后提醒我取书。算了，取消取书提醒。"],
    ["半小时后提醒我取书。算了，取消刚才那个提醒。"],
    ["半小时后提醒我取书。", "不用再提醒我取书了。"], ["半小时后提醒我取书。", "取消提醒。"]]) {
    const { role, roleId, db, windowId } = roleFixture(t);
    for (const content of lines) role.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    const turns = new ConversationStore(db, roleId);
    const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
    const service = new AutonomyScheduleService(db, roleId);
    assert.throws(() => service.command({ operation: "create", executionId, stepKey: "first",
      wakeAt: after(30), intent: "提醒我取书" }, now), { code: "AUTONOMY_SCHEDULE_PROTECTED" });
    assert.throws(() => service.command({ operation: "create", executionId, stepKey: "timed",
      wakeAt: after(30), intent: "半小时后提醒我取书" }, now), { code: "AUTONOMY_SCHEDULE_PROTECTED" });
    turns.commitConversation({ executionId, content: "知道了。", statePatch: {}, now });
    assert.equal(service.store.list().length, 0);
    assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes WHERE schedule_id IS NOT NULL").pluck().get(), 0);
  }
});

test("同一原件取消后又重新明确委托，以最后有效分句为准", t => {
  const { role, roleId, db, windowId } = roleFixture(t);
  role.submitMessage(roleId, windowId, { content: "取消取书提醒。想了想，还是半小时后提醒我取书。", sourcePlatform: "nowadays", submissionId: randomUUID() });
  const turns = new ConversationStore(db, roleId);
  const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
  const service = new AutonomyScheduleService(db, roleId);
  const create = service.command({ operation: "create", executionId, stepKey: "first",
    wakeAt: after(30), intent: "提醒我取书" }, now);
  assert.ok("status" in create);
  assert.equal(create.status, "awaiting_commit");
  turns.commitConversation({ executionId, content: "知道了。", statePatch: {}, now });
  assert.equal(service.store.list()[0]?.origin, "direct_user");
});

test("长篇 RP 直聊仅登记本人牵挂，复诊和面试保留各自的本地时段", async t => {
  const messages = [
    "*揉了揉太阳穴，靠在椅背上* “我今天胃疼得不行，明天上午还要去复诊，如果雨下太大我就打车过去。”",
    "……我今天偏头疼得厉害，太阳穴一跳一跳的……偏偏明天下午还有一场重要面试，我其实已经准备了好几天……对了，刚才还听说我同事昨天感冒了但跟我没关系……",
    "老板发消息说“明天准时到”，同事说「我今天发烧，明天还有考试」。假如我明天头疼，我就请假，明天就不去比赛了。",
  ];
  const model = new ScriptedChatModel(messages.map(() => reply("听到了。")));
  const f = createFixtureWithModel(model, { now: () => new Date(now), timeZone: "Asia/Shanghai" });
  t.after(() => f.close());
  for (const content of messages) {
    f.app.conversation.submitMessage(f.roleId, f.windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await f.app.conversation.waitForIdle(f.roleId);
  }
  assert.equal(model.requests.length, messages.length);
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT topic_key, event_at, status FROM concern_signals ORDER BY rowid").all(), [
      { topic_key: "胃疼", event_at: null, status: "provisional" },
      { topic_key: "复诊", event_at: "2026-12-09T01:00:00.000Z", status: "provisional" },
      { topic_key: "头疼", event_at: null, status: "provisional" },
      { topic_key: "面试", event_at: "2026-12-09T07:00:00.000Z", status: "provisional" },
    ]);
  });
});

test("RP 委托按本人同一分句授权，转述、假设、跨句拼接和反悔不能取得委托权限", async t => {
  const rejected = [
    "老板发消息说“明天准时到，十分钟后提醒我取书。”", "“十分钟后提醒我取书”是朋友说的。",
    "*拿起手机* 「朋友说『十分钟后提醒我取书』。」", "朋友说提醒他取书", "同事说十分钟后提醒我取书", "朋友说，提醒我取书。",
    "如果明天有空再提醒我取书", "假如有空，就提醒我取书", "打个比方，十分钟后提醒我取书。",
    "先提醒我喝水，我待会儿取书。", "我打算取书，如果我忙忘了你叫我一声。",
    "“十分钟后提醒我取书，算了别设提醒。”", "提醒我取书。不要提醒了。", "提醒我取书，如果下雨就别再提醒了。",
  ];
  const intent = "提醒我去江北美术馆取装裱好的样张";
  const model = new ScriptedChatModel([
    ...rejected.flatMap(() => [call("autonomy_schedule", { wakeAt: after(10), intent: "提醒我取书" }), reply("好。")]),
    call("autonomy_schedule", { wakeAt: after(30), intent }), reply("好。"),
    call("autonomy_schedule", { wakeAt: after(30), intent: "提醒我取样张" }), reply("好。"),
  ]);
  const f = createFixtureWithModel(model, { now: () => new Date(now) });
  t.after(() => f.close());
  const send = async (content: string) => {
    const { message } = f.app.conversation.submitMessage(f.roleId, f.windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await f.app.conversation.waitForIdle(f.roleId);
    return message.messageId;
  };
  // 十分钟低于独立安排下限，伪委托既不能提权，也不能留下物理唤醒。
  for (const content of rejected) {
    await send(content);
    assert.equal(f.app.services.autonomy.listWakes(f.roleId).length, 0, content);
  }
  const first = await send("*放下画册* “半小时后提醒我去江北美术馆取装裱好的样张吧，如果我忙忘了你叫我一声。”");
  const second = await send("我同事刚才说他要去美术馆，你半小时后提醒我取样张。");
  assert.equal(model.requests.length, 2 * (rejected.length + 2));
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT origin, intent, source_message_id FROM autonomy_schedules ORDER BY rowid").all(), [
      { origin: "direct_user", intent, source_message_id: first },
      { origin: "direct_user", intent: "提醒我取样张", source_message_id: second },
    ]);
    assert.equal(db.prepare("SELECT count(*) FROM reminder_deliveries").pluck().get(), 2);
  });
});

test("RP 改期和取消只接受同主题本人指令，整条消息中的明确反悔优先", async t => {
  let scheduleId = "";
  const change = () => call("autonomy_schedule_update", { scheduleId, expectedRevision: 1, wakeAt: after(55) });
  const cancel = () => call("autonomy_schedule_cancel", { scheduleId, expectedRevision: 2 });
  const model = new ScriptedChatModel([
    change, reply("没改。"), change, reply("没改。"), change, reply("改好了。"),
    cancel, reply("保留。"), cancel, reply("保留。"), cancel, reply("取消了。"),
  ]);
  const f = createFixtureWithModel(model, { now: () => new Date(now) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  scheduleId = app.services.autonomy.scheduleWake(roleId, { wakeAt: after(40), intent: "提醒我取书" }, "desktop-user").scheduleId!;
  const send = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    return withStorage(f, ({ business: { db } }) => new AutonomyScheduleService(db, roleId).store.get(scheduleId)!);
  };
  assert.equal((await send("同事说“把取书提醒推迟到十点五十五。”")).revision, 1);
  assert.equal((await send("把取书提醒改到十点五十五，算了，别改。")).revision, 1);
  assert.equal((await send("*看表* 「把取书提醒推迟到十点五十五，如果堵车我就跑过去。」")).dueAt, after(55));
  assert.equal((await send("如果书店关门，就取消取书提醒。")).status, "pending");
  assert.equal((await send("取消取书提醒。等等，不用取消。")).status, "pending");
  assert.equal((await send("*收起书* 『取消取书提醒，如果需要我再找你。』")).status, "cancelled");
  assert.equal(model.requests.length, 12);
});

test("现实日程可回查，同窗切到剧情后不得从旧回执、按编号或自动取证带回", async t => {
  let stepId = "";
  const name = "autonomy_schedule_list";
  const intent = "整理院子里的风信子种球";
  const lookup = () => call("history_lookup", { kind: "internal", query: name });
  const model = new ScriptedChatModel([
    call(name, {}), reply("看看再说。"),
    lookup(), reply("嗯。"),
    lookup(), () => call("history_lookup", { kind: "internal", id: stepId }), reply("出了城再说。"),
  ]);
  const f = createFixtureWithModel(model, { now: () => new Date(now) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const send = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
  };
  app.services.autonomy.scheduleWake(roleId, { wakeAt: after(45), intent });
  await send("你今天忙么？");
  stepId = withStorage(f, ({ business }) => business.db.prepare(`SELECT json_extract(payload_json,'$.internalStepKey')
    FROM execution_stream_events WHERE event_type='tool_result_saved' AND json_extract(payload_json,'$.toolName')=?`)
    .pluck().get(name)) as string;
  assert.ok(stepId);
  await send("你刚才看了什么？");
  assert.ok(model.requests[3]!.messages.some(m => m.role === "tool" && m.content.includes(intent)));
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story" });
  await send("【城楼下，清晨】院子里那些风信子要怎么办？");
  assert.equal(model.requests.length, 7);
  for (const request of model.requests.slice(4)) assert.ok(!JSON.stringify(request).includes(intent));
});

test("自主 quiet 没有用户或助手正文，没有完成消息事件，仍保留工具计量", async t => {
  let clock = now;
  const model = new ScriptedChatModel([call("autonomy_finish", { outcome: "quiet" })]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId } = f;
  app.services.autonomy.scheduleWake(roleId, { wakeAt: after(30), intent: "想一想" });
  clock = after(30);
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  assert.equal(model.requests.length, 1);
  const request = model.requests[0]!;
  const finish = request.tools.find(tool => tool.name === "autonomy_finish");
  assert.ok(finish);
  assert.match(JSON.stringify(finish.inputSchema), /"quiet"/u);
  assert.match(JSON.stringify(finish.inputSchema), /"lived"/u);
  // 安静收尾只需工具目录说明。行动资格随本轮变化，不能把同一目标同时作为任务和唤醒指令重复交给模型。
  assert.doesNotMatch(request.turnContext ?? "", /\bquiet\b/u);
  assert.equal(request.turnContext?.match(/想一想/gu)?.length, 1);
  assert.match(request.turnContext ?? "", /"current":true/u);
  assert.equal(request.turnContext?.match(/\blived\b/gu)?.length, 1);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT record_kind FROM autonomy_records").pluck().get(), "blank");
    assert.equal(db.prepare("SELECT count(*) FROM messages").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM execution_stream_events WHERE event_type='message_completed'").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM execution_stream_events WHERE event_type='tool_result_saved'").pluck().get(), 1);
    assert.equal(db.prepare("SELECT status FROM autonomy_wakes").pluck().get(), "completed");
    assert.equal(db.prepare("SELECT count(*) FROM evidence_processing").pluck().get(), 0);
    assert.equal(db.prepare("SELECT last_meaningful_at FROM roles").pluck().get(), null);
    assert.equal(db.prepare("SELECT last_opportunity_at FROM roles").pluck().get(), clock);
  });
});

test("直聊授权在原件提交后生效，未投递新建物理唤醒，重放不重复投递", async t => {
  let clock = now;
  const model = new ScriptedChatModel([call("autonomy_schedule", { wakeAt: after(30), intent: "提醒我取快递" }), reply("好，半小时后提醒你。"),
  reply("想起来了。"), call("autonomy_share", { content: "该取快递了。" }), reply("已提醒。")]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.conversation.submitMessage(roleId, windowId, { content: "请半小时后提醒我取快递。", sourcePlatform: "nowadays", submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  const get = (sql: string) => withStorage(f, ({ business: { db } }) => db.prepare(sql).pluck().get());
  assert.equal(get("SELECT origin FROM autonomy_schedules"), "direct_user");
  assert.equal(get("SELECT count(*) FROM experience_derivations WHERE target_kind='schedule'"), 1);
  clock = after(30);
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  assert.equal(get("SELECT terminal_reason FROM reminder_deliveries"), "REMINDER_NO_DELIVERY");
  assert.equal(get("SELECT next_retry_at FROM reminder_deliveries"), after(31));
  clock = after(31);
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  assert.equal(get("SELECT status FROM reminder_deliveries"), "delivered");
  for (const request of model.requests.slice(2, 4)) {
    assert.doesNotMatch(JSON.stringify(request), /autonomy_finish/u);
    assert.ok(request.tools.some(tool => tool.name === "autonomy_share"));
  }
  const finish = model.requests[4]!.tools.find(tool => tool.name === "autonomy_finish");
  assert.ok(finish);
  assert.doesNotMatch(JSON.stringify(finish), /quiet/u);
  assert.match(JSON.stringify(finish.inputSchema), /"noted"/u);
  assert.equal(get("SELECT count(DISTINCT wake_id) FROM autonomy_activities"), 2);
  app.services.autonomy.flushShares(roleId);
  assert.equal(get("SELECT count(*) FROM proactive_share_candidates WHERE status='delivered'"), 1);
  assert.equal(get("SELECT count(*) FROM messages WHERE content='该取快递了。'"), 1);
});

test("独处优先通道只领取已核验证据，手动整理仍跳过内部回执与短期笔记", async t => {
  const { db, roleId, memory, role, message } = roleFixture(t);
  const direct = message("普通话题。");
  const win = role.getOrCreateWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
  const ids: string[] = [];
  for (const disposition of ["priority", "context_only", "excluded", "review_required"]) {
    const m = role.submitMessage(roleId, win.windowId, { content: "独处摘记" + disposition, sourcePlatform: "nowadays", submissionId: randomUUID() }).message;
    registerMessageEvidence(db, { roleId, messageIds: [m.messageId], executionId: null, now });
    const id = memory.listEvidence(roleId).find(e => e.sourceId === m.messageId)!.evidenceId;
    ids.push(id);
    db.prepare("INSERT INTO autonomy_evidence_policy VALUES (?,?,?,?,?,?,?,?,1)").run(id, roleId, randomUUID(), disposition, "fixture", Number(!ids.slice(1).length), now, "TEST");
  }
  const seen: string[] = [];
  const svc = new MemoryService(memory, {
    async form(input) {
      seen.push(...input.evidence.map(e => e.evidenceId));
      const first = input.evidence[0]!;
      return {
        operations: [{
          op: "create_event", localKey: "work", title: "草稿", summary: "有原件的记录", evidenceIds: [first.evidenceId],
          occurredAtStart: first.occurredAt, experienceDate: first.localDate
        }]
      };
    }
  }, { now: () => new Date(now), retainWindowBaseMessages: 60 });
  const result = await svc.runPending(roleId, { priorityOnly: true });
  assert.equal(result.evidenceProcessed, 1);
  assert.equal(result.batches[0]?.hasDirectInput, false);
  assert.deepEqual(seen, [ids[0]]);
  assert.equal(memory.hasMaterializedDirectMemory(roleId), false);
  assert.equal((await svc.runPending(roleId)).evidenceProcessed, 0);
  svc.enqueueManual(roleId);
  await svc.runPending(roleId);
  assert.deepEqual(seen, [ids[0], direct]);
  assert.equal(memory.hasMaterializedDirectMemory(roleId), true);
  const proof = { reading: false, attempt: false, artifact: false, changed: false, shared: false };
  assert.equal(classifyAutonomyOutcome("我去林中散步了", proof, "produced").meaningful, false);
  assert.equal(classifyAutonomyOutcome("读完了", { ...proof, reading: true }).kind, "grounded_experience");
});

test("直聊本人多主题按原件登记，编辑阻断待发关怀，旧锚与失效队列保留", async t => {
  let clock = now;
  const model = new ScriptedChatModel([reply("先歇一会儿。"), reply("那就好。")]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock), timeZone: "Asia/Shanghai" });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const send = async (content: string) => {
    const m = app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    return m.message.messageId;
  };
  const original = await send("我头疼，而且明天下午还要面试。");
  const q = (sql: string) => withStorage(f, ({ business: { db } }) => db.prepare(sql).pluck().all());
  assert.equal(model.requests.length, 1);
  assert.deepEqual(q("SELECT topic_key FROM concern_signals ORDER BY rowid"), ["头疼", "面试"]);
  assert.deepEqual(q("SELECT DISTINCT status FROM evidence_processing"), ["pending"]);
  assert.deepEqual(q("SELECT event_at FROM concern_signals WHERE kind='event'"), ["2026-12-09T07:00:00.000Z"]);
  clock = after(50);
  const { concern, executionId } = withStorage(f, ({ business }) => {
    const concern = new ConcernSignalStore(business.db, roleId).next(clock, windowId)!;
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return { concern, executionId };
  });
  app.services.autonomy.setShareTypingProbe(() => true);
  const receipt = app.services.autonomy.shareMessage(roleId, { executionId, content: "头还疼吗？", concern });
  assert.equal(receipt.status, "scheduled");
  app.conversation.editLatestUserMessage(roleId, windowId, original, "我胃疼，明天下午还要面试。");
  app.services.autonomy.setShareTypingProbe(() => false);
  app.services.autonomy.flushShares(roleId);
  assert.deepEqual(q("SELECT count(*) FROM messages WHERE content='头还疼吗？'"), [0]);
  assert.deepEqual(q("SELECT count(*) FROM concern_signals WHERE status='revoked'"), [2]);
  assert.deepEqual(q("SELECT count(*) FROM experience_references WHERE status='revoked'"), [1]);
  withStorage(f, ({ business: { db } }) => new MemoryInvalidationService(db, roleId).drain(clock));
  await send("胃不疼了。");
  assert.deepEqual(q("SELECT topic_key FROM concern_signals WHERE status='provisional'"), ["面试"]);
  assert.equal(model.requests.length, 2);
  for (const text of ["同事不舒服", "如果我头疼", "朋友说他头痛", "我头疼，不用关心我"]) {
    assert.ok(!concernTopics(text).some(item => !item.closed));
  }
  assert.deepEqual(concernTopics("头不疼了").map(i => [i.topicKey, i.closed]), [["头疼", true]]);
});

test("分域校验保留合法事件，越界项回滚，覆盖核验使用实际落库效果", async t => {
  const { roleId, db, memory, message } = roleFixture(t);
  const id = message("我明天下午面试。");
  assert.throws(() => parseFormationResponse("截断"));
  assert.throws(() => parseFormationResponse({ operations: [] }, 2));
  const service = new MemoryService(memory, {
    async form(input) {
      const first = input.evidence[0]!;
      return {
        operations: [
          {
            op: "create_event", localKey: "valid", title: "面试", summary: "用户明天面试", occurredAtStart: first.occurredAt,
            experienceDate: first.localDate, evidenceIds: [id]
          },
          {
            op: "create_event", localKey: "bad", title: "无权", summary: "无权", occurredAtStart: first.occurredAt,
            experienceDate: first.localDate, evidenceIds: [randomUUID()]
          }],
        decisions: "bad", peerUpdates: [{}], learnedPreferences: [{ subjectId: "nobody" }]
      };
    }
  }, { now: () => new Date(now) });
  const res = await service.runBatch(roleId);
  assert.equal(res.status, "partial");
  assert.equal(res.operations, 1);
  assert.ok(["operations.1", "decisions", "peerUpdates.0", "learnedPreferences.0"].every(p => res.issues?.some(i => i.path.startsWith(p))));
  assert.deepEqual(db.prepare("SELECT title FROM memory_events").pluck().all(), ["面试"]);
  assert.equal(db.prepare("SELECT status FROM memory_formation_units").pluck().get(), "already_covered");
  assert.equal(db.prepare("SELECT count(*) FROM memory_formation_effects").pluck().get(), 1);
  assert.equal(memory.hasMaterializedDirectMemory(roleId), true);
});

test("关键漏存 30 秒、2 分钟各补一次，不越过缺口，普通空批不消耗冷启动", async t => {
  const { roleId, db, memory, message } = roleFixture(t);
  const key = message("我明天下午有面试。");
  message("普通问候。");
  let ms = Date.parse(now), calls = 0;
  const service = new MemoryService(memory, {
    async form(input) {
      calls++;
      if (calls > 1) {
        assert.deepEqual(input.evidence.map(e => e.evidenceId), [key]);
        assert.equal(input.repairClues?.[0]?.clue, "面试");
      }
      return { operations: [] };
    }
  }, { now: () => new Date(ms) });
  const drain = () => service.runPending(roleId);
  assert.deepEqual((await drain()).organizedWindows, []);
  assert.equal(calls, 1);
  ms += 29_999; await drain(); assert.equal(calls, 1);
  ms++; await drain(); assert.equal(calls, 2);
  ms += 119_999; await drain(); assert.equal(calls, 2);
  ms++;
  const result = await drain();
  assert.equal(calls, 3);
  assert.equal(result.batches[0]?.errorCode, "MEMORY_HIGH_VALUE_UNCOVERED");
  ms += 86400_000; await drain(); assert.equal(calls, 3);
  assert.deepEqual(db.prepare("SELECT status,attempt_count FROM memory_formation_units WHERE evidence_id=?").get(key),
    { status: "needs_review", attempt_count: 2 });
  assert.equal(memory.hasMaterializedDirectMemory(roleId), false);
});

test("直聊不能伪造委托来源，失败轮已预记的用户指令不能激活", async t => {
  const model = new ScriptedChatModel([
    call("autonomy_schedule", { source: "user", wakeAt: after(3), intent: "提醒我喝水" }), reply("先聊会儿。"),
    call("autonomy_schedule", { wakeAt: after(10), intent: "提醒我取书" }), [],
  ]);
  const f = createFixtureWithModel(model, { now: () => new Date(now) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  for (const content of ["聊聊天", "十分钟后提醒我取书。"]) {
    app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
  }
  assert.match(JSON.stringify(model.requests[1]?.messages), /AUTONOMY_SCHEDULE_PROTECTED/u);
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT status FROM autonomy_schedule_commands").pluck().all(), ["revoked"]);
    assert.equal(db.prepare("SELECT count(*) FROM autonomy_schedules").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM reminder_deliveries").pluck().get(), 0);
  });
});

test("桌面改期使旧版本失效，停用暂挂，模型连续无交付只补发三次", async t => {
  let clock = now;
  const model = new ScriptedChatModel(Array.from({ length: 4 }, () => reply("我想了想。")));
  const f = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId } = f;
  const a = app.services.autonomy;
  a.setBudget(roleId, { unlimited: true });
  const first = a.scheduleWake(roleId, { wakeAt: after(1), intent: "提醒我拿书" }, "desktop-user");
  const change = { expectedRevision: 1, wakeAt: after(5), intent: "提醒我取书" };
  const second = a.reviseSchedule(roleId, first.scheduleId!, change);
  assert.equal(second.revision, 2);
  assert.throws(() => a.reviseSchedule(roleId, first.scheduleId!, change), { code: "AUTONOMY_SCHEDULE_REVISION_CONFLICT" });
  const read = () => withStorage(f, ({ business: { db } }) => db.prepare(
    "SELECT status,attempt_count,next_retry_at,terminal_reason FROM reminder_deliveries WHERE schedule_revision=2").get());
  clock = after(5); a.reconcileReminders(roleId, true);
  assert.deepEqual(read(), { status: "paused", attempt_count: 0, next_retry_at: null, terminal_reason: "ROLE_STOPPED" });
  for (const [i, minute] of [5, 6, 11, 26].entries()) {
    clock = after(minute);
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForIdle(roleId);
    const retry = [6, 11, 26][i];
    assert.deepEqual(read(), {
      status: retry ? "pending" : "failed", attempt_count: i + 1,
      next_retry_at: retry ? after(retry) : null, terminal_reason: "REMINDER_NO_DELIVERY"
    });
  }
  assert.equal(model.requests.length, 4);
  assert.deepEqual(a.listWakes(roleId).map(w => w.status).sort(), ["cancelled", "completed", "completed", "completed", "completed"]);
  assert.deepEqual(withStorage(f, ({ business: { db } }) => db.pragma("foreign_key_check")), []);
});

test("未过期委托让路于输入，复核无关来信，正式消息保持单版本唯一", async t => {
  let clock = now;
  const model = new ScriptedChatModel([call("autonomy_share", { content: "现在该取书了。" }), reply("记下了。"), reply("好。")]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const a = app.services.autonomy;
  const wake = a.scheduleWake(roleId, { wakeAt: after(2), intent: "提醒我取书" }, "desktop-user");
  a.setShareTypingProbe(() => true);
  clock = after(2);
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  const status = () => withStorage(f, ({ business: { db } }) => db.prepare("SELECT status FROM reminder_deliveries").pluck().get());
  assert.equal(status(), "candidate_pending");
  clock = after(3);
  app.conversation.submitMessage(roleId, windowId, { content: "吃完饭了。", sourcePlatform: "nowadays", submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  a.setShareTypingProbe(() => false);
  a.flushShares(roleId); a.flushShares(roleId);
  assert.equal(status(), "delivered");
  withStorage(f, ({ business: { db } }) => {
    const delivery = db.prepare("SELECT message_id FROM reminder_deliveries WHERE schedule_id=?").pluck().get(wake.scheduleId);
    assert.deepEqual(db.prepare("SELECT message_id FROM messages WHERE content='现在该取书了。'").pluck().all(), [delivery]);
    assert.equal(db.prepare("SELECT count(*) FROM proactive_share_candidates WHERE status='delivered'").pluck().get(), 1);
  });
});

test("关怀候选在深夜继续静默，原件过期后不再补发", async t => {
  let clock = now;
  const model = new ScriptedChatModel([reply("先休息。")]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock), timeZone: "Asia/Shanghai" });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.conversation.submitMessage(roleId, windowId, { content: "我头疼。", sourcePlatform: "nowadays", submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  clock = after(13 * 60 + 30);
  const { executionId, concern } = withStorage(f, ({ business }) => {
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return { executionId, concern: new ConcernSignalStore(business.db, roleId).next(clock, windowId)! };
  });
  const a = app.services.autonomy;
  assert.equal(a.shareMessage(roleId, { executionId, concern, content: "头还疼吗？" }).status, "scheduled");
  clock = after(25 * 60);
  a.flushShares(roleId);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT status FROM proactive_share_candidates").pluck().get(), "cancelled");
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE content='头还疼吗？'").pluck().get(), 0);
  });
});

test("委托只能凭同主题原话修改或取消，撤改原件后旧日程立即失效", async t => {
  let clock = now, id = "";
  const model = new ScriptedChatModel([
    call("autonomy_schedule", { wakeAt: after(40), intent: "提醒我取书" }), reply("好。"),
    () => call("autonomy_schedule_cancel", { scheduleId: id, expectedRevision: 1 }), reply("没有更改。"),
    () => call("autonomy_schedule_update", { scheduleId: id, expectedRevision: 1, wakeAt: after(55) }), reply("好，改了。"),
  ]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  async function send(content: string) {
    const { message } = app.conversation.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    return message.messageId;
  }
  const get = () => withStorage(f, ({ business: { db } }) => new AutonomyScheduleService(db, roleId).store.get(id)!);
  await send("四十分钟后提醒我取书。");
  id = app.services.autonomy.listWakes(roleId)[0]!.scheduleId!;
  clock = after(1); await send("我今天不喝咖啡了。");
  assert.equal(get().status, "pending");
  assert.equal(get().revision, 1);
  assert.match(JSON.stringify(model.requests[3]!.messages), /AUTONOMY_SCHEDULE_PROTECTED/);
  clock = after(2);
  const changed = await send("把取书提醒推迟到十点五十五。");
  assert.equal(get().revision, 2);
  assert.equal(get().dueAt, after(55));
  app.conversation.editLatestUserMessage(roleId, windowId, changed, "算了，今天没有其他事。");
  clock = after(55);
  assert.equal(app.conversation.runDueAutonomy(roleId), false);
  assert.equal(get().status, "cancelled");
  assert.equal(model.requests.length, 6);
});

test("领取前输入让路不耗次数，重启重审过期委托不发消息", async t => {
  let clock = now;
  const model = new ScriptedChatModel([]);
  const f = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId } = f;
  const a = app.services.autonomy;
  a.scheduleWake(roleId, { wakeAt: after(5), intent: "提醒我取报纸" }, "desktop-user");
  clock = after(5);
  a.reconcileReminders(roleId, false, true);
  const row = () => withStorage(f, ({ business: { db } }) => db.prepare(
    "SELECT status,attempt_count,terminal_reason FROM reminder_deliveries").get());
  assert.deepEqual(row(), { status: "pending", attempt_count: 0, terminal_reason: "USER_TYPING" });
  clock = after(1446);
  a.reconcileReminders(roleId);
  assert.deepEqual(row(), { status: "expired", attempt_count: 0, terminal_reason: "REMINDER_EXPIRED" });
  assert.equal(app.conversation.runDueAutonomy(roleId), false);
  assert.equal(model.requests.length, 0);
});

test("夜间投递只认同一委托句的时刻和未修改原件", t => {
  const zone = "Asia/Shanghai", dueAt = "2026-12-08T17:00:00.000Z";
  for (const [content, expected] of [["明天凌晨一点提醒我取书。", true], ["明早九点提醒我取书。", false],
    ["一点也不着急，记得提醒我取书。", false], ["凌晨一点提醒我喝水。明早九点提醒我取书。", false]] as const) {
    const { role, roleId, db, windowId } = roleFixture(t);
    const msg = role.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() }).message;
    db.prepare("UPDATE messages SET created_at=? WHERE message_id=?").run(now, msg.messageId);
    const turns = new ConversationStore(db, roleId);
    const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
    const schedules = new AutonomyScheduleService(db, roleId, zone);
    const cmd = schedules.command({ operation: "create", executionId, stepKey: "test", wakeAt: dueAt, intent: "提醒我取书" }, now);
    turns.commitConversation({ executionId, content: "好。", statePatch: {}, now });
    schedules.store.activate(executionId, now);
    assert.ok("scheduleId" in cmd);
    const schedule = schedules.store.get(String(cmd.scheduleId))!;
    assert.equal(schedule.origin, "direct_user");
    assert.equal(schedulePermitsContact(db, dueAt, zone, schedule), expected, content);
    db.prepare("UPDATE messages SET content=content||'已编辑' WHERE message_id=?").run(msg.messageId);
    assert.equal(schedulePermitsContact(db, dueAt, zone, schedule), false);
  }
});
