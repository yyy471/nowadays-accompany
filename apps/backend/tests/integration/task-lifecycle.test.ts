import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { ConversationScheduler } from "../../src/application/conversation/conversation-scheduler.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { EngineeringJobs, engineeringWait } from "../../src/storage/conversation/engineering-jobs.js";
import { createTaskPlan } from "../../src/storage/conversation/task-plans.js";
import { createFixtureWithModel, deferred, ScriptedChatModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";
import { seedEngineeringPool } from "../fixtures/engineering-pool.js";

const call = (name: string, args: object): ModelEvent[] => [
  { type: "tool_call", callId: randomUUID(), name, arguments: args }, { type: "completed", stopReason: "tool_calls" },
];
const say = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const ping = () => call("ext_sample__ping", {});
const finish = () => call("task_control", { action: "finish", status: "completed", endReason: "全部完成" });
const now = () => new Date().toISOString();

async function addSample(f: Fixture) {
  await f.app.services.extensions.upsert({
    extId: "sample", manifest: { entry: "entry.mjs", version: "v1" },
    files: { "entry.mjs": 'export default (_ctx, api) => api.tools.register({name:"ping",description:"ping",scope:"all_roles",inputSchema:{type:"object"}}, () => "pong");' },
  });
}

async function send(f: Fixture) {
  f.app.conversation.submitMessage(f.roleId, f.windowId, {
    submissionId: randomUUID(), content: "请按计划处理", sourcePlatform: "nowadays",
  });
  await f.app.conversation.waitForIdle(f.roleId);
}

test("DL-256 取消进行中的写入后只结算晚到回执，不再领取原消息或触发第二次外发", { timeout: 20_000 }, async () => {
  const dispatched = deferred<void>(), release = deferred<void>();
  const writes: unknown[] = [];
  const model = new ScriptedChatModel([call("write", { value: "第一稿" }), call("write", { value: "第二稿" }), say("不应补答")]);
  const f = createFixtureWithModel(model, {
    createTurnEngine: (deps, checkpoints) => new AgentGraphRunner({ ...deps, tools: [{
      name: "write", source: "extension", recorded: true, description: "在本地样本中记录外发",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      async execute(args, ctx) {
        ctx.onDispatch?.();
        writes.push(args.value);
        dispatched.resolve();
        await release.promise;
        return { status: "success", adaptedResult: { saved: true } };
      },
    }] }, checkpoints),
  });
  const { roleId, windowId } = f;
  let app = f.app;
  try {
    app.conversation.submitMessage(roleId, windowId, { content: "保存第一稿", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await dispatched.promise;
    const [task] = app.conversation.listTasks(roleId);
    app.conversation.cancelTask({ roleId, taskId: task!.taskId });
    release.resolve();
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(writes, ["第一稿"]);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(app.conversation.listTasks(roleId).map(row => row.status), ["failed"]);
    withStorage(f, ({ business }) => {
      assert.deepEqual(business.db.prepare("SELECT status FROM tool_calls").all(), [{ status: "success" }]);
      assert.deepEqual(business.db.prepare("SELECT status FROM executions").all(), [{ status: "failed" }]);
      assert.deepEqual(new ConversationStore(business.db, roleId).listPendingWindows(), []);
      assert.equal(business.db.prepare("SELECT count(*) FROM evidence_records WHERE source_kind='message'").pluck().get(), 1);
    });
    await app.close();
    const resumed = new ScriptedChatModel([say("接到新的请求")]);
    app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => resumed });
    await app.conversation.waitForIdle(roleId);
    assert.equal(resumed.requests.length, 0);
    app.conversation.submitMessage(roleId, windowId, { content: "新请求", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    assert.equal(resumed.requests.length, 1);
    assert.deepEqual(resumed.requests[0]!.messages.filter(m => m.source?.currentUserRequest).map(m => m.content), ["新请求"]);
  } finally {
    release.resolve();
    await app.close();
    await f.close();
  }
});

test("续行启动失败时保留队列，下一次唤醒只接续一次", { timeout: 20_000 }, async t => {
  const model = new ScriptedChatModel([
    ping(), call("task_control", { action: "continue", note: "继续第二段" }), say("第一段已记录"), say("第二段完成"),
  ]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await addSample(f);
  const { app, roleId, windowId } = f;
  const rejected = deferred<void>();
  let attempts = 0;
  app.roleAccess.withStore(roleId, ({ business }) => {
    business.db.function("note_rejection", () => { attempts++; rejected.resolve(); });
    business.db.exec(`
      CREATE TRIGGER reject_continuation BEFORE INSERT ON execution_stream_events
      WHEN NEW.event_type='execution_started' AND json_extract(NEW.payload_json,'$.triggerType')='tool_result'
      BEGIN SELECT note_rejection(); SELECT RAISE(ABORT, 'REJECT_START'); END
    `);
  });
  app.conversation.submitMessage(roleId, windowId, {
    submissionId: randomUUID(), content: "请按计划处理", sourcePlatform: "nowadays",
  });
  await rejected.promise;
  await delay(30);
  assert.equal(attempts, 1);
  assert.equal(app.conversation.isRunning(roleId), false);
  app.roleAccess.withStore(roleId, ({ business }) => {
    assert.equal(new ConversationStore(business.db, roleId).getRunningExecution(), null);
    business.db.exec("DROP TRIGGER reject_continuation");
  });
  app.conversation.wakePendingWork(roleId);
  await app.conversation.waitForIdle(roleId);
  assert.deepEqual(app.conversation.listTasks(roleId).map(task => task.status), ["completed"]);
  assert.equal(model.requests.length, 4);
  assert.match(JSON.stringify(model.requests[3]?.messages), /pong/);
});

for (const phase of ["已提交未排队", "已排队未领取", "已领取未回复"]) {
  test("DL-256 " + phase + "时重启两次，原任务只续行一次并复用工具结果", async t => {
    const model = new ScriptedChatModel([ping(), call("task_control", { action: "continue", note: "继续第二段" }), say("第一段已记录")]);
    const f = createFixtureWithModel(model);
    let app = f.app;
    try {
      await addSample(f);
      const queue = ConversationScheduler.prototype.queueTaskContinuation;
      const intercept = t.mock.method(ConversationScheduler.prototype, "queueTaskContinuation",
        function (this: ConversationScheduler, ...args: Parameters<typeof queue>) {
          if (phase !== "已提交未排队") queue.apply(this, args);
        });
      // 只阻止从内存队列领取，保留真实执行、写入与续行决定。
      const stop = t.mock.method(ConversationStore.prototype, "beginTaskContinuation", () => null);
      await send(f);
      assert.equal(intercept.mock.callCount(), 1);
      intercept.mock.restore();
      stop.mock.restore();
      const [task] = app.conversation.listTasks(f.roleId);
      assert.equal(task?.status, "active");
      withStorage(f, ({ business }) => {
        const store = new ConversationStore(business.db, f.roleId);
        assert.equal(store.listCommittedExecutionGaps()[0]?.taskDecision?.action.kind, "continue");
        if (phase === "已领取未回复") {
          assert.ok(store.beginTaskContinuation({ taskId: task.taskId, windowId: f.windowId }));
        }
      });
      const resumed = new ScriptedChatModel([say("第二段完成")]);
      for (let i = 0; i < 2; ++i) {
        await app.close();
        app = createBackendApp(f.app.config, {
          disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => resumed,
        });
        await app.conversation.waitForIdle(f.roleId);
        assert.equal(resumed.requests.length, 1);
        assert.equal(app.conversation.getTask(f.roleId, task.taskId).status, "completed");
        assert.deepEqual(app.conversation.listTasks(f.roleId).map(row => row.taskId), [task.taskId]);
      }
      assert.match(JSON.stringify(resumed.requests[0]?.messages), /pong/);
      withStorage(f, ({ business }) => assert.deepEqual(business.db.prepare("SELECT count(*) n FROM tool_calls").get(), { n: 1 }));
    } finally {
      await app.close();
      await f.close();
    }
  });
}

test("DL-256 运行中的两项工程拦下显式完成，全部返回后只领取一次", async () => {
  const model = new ScriptedChatModel([ping(), () => {
    withStorage(f, ({ business }) => {
      const [task] = business.listTasks(f.roleId);
      for (const jobId of ["a", "b"]) new EngineeringJobs(business.db).register({
        roleId: f.roleId, taskId: task!.taskId, jobId, windowId: f.windowId, origin: "user", extId: "sample",
        title: "测试", startedAt: now(), workDir: f.root, modelResourceId: null, modelName: null,
      });
    });
    return finish();
  }, say("全部完成")]);
  const f = createFixtureWithModel(model);
  try {
    await addSample(f);
    await send(f);
    const [task] = f.app.conversation.listTasks(f.roleId);
    assert.equal(task?.waitReason, engineeringWait);
    assert.throws(() => f.app.conversation.finishTask({ roleId: f.roleId, taskId: task.taskId,
      status: "completed", endReason: "绕过等待" }), { code: "TASK_RESULT_PENDING" });
    withStorage(f, ({ business }) => {
      const jobs = new EngineeringJobs(business.db);
      assert.equal(jobs.settle("a", "completed", "第一项", now()), true);
      assert.equal(jobs.nextDelivery(), undefined);
      assert.equal(jobs.settle("b", "failed", "第二项", now()), true);
      assert.equal(jobs.nextDelivery()?.taskId, task.taskId);
      assert.equal(jobs.settle("b", "completed", "重复", now()), false);
    });
    assert.equal(f.app.services.messages.list(f.roleId, f.windowId, null, 10).items.some(m => m.content === "全部完成"), false);
  } finally {
    await f.close();
  }
});

for (const state of ["只登记计划", "过早的成功决定", "错属的继续决定"]) {
  test("DL-256 重启重新核对验收与归属，" + state, async () => {
    const f = createFixtureWithModel(new ScriptedChatModel([]));
    let app = f.app;
    const { roleId, windowId } = f;
    try {
      const taskId = withStorage(f, ({ business }) => {
        business.submitMessage(roleId, windowId, { content: "复核报告", submissionId: randomUUID(), sourcePlatform: "nowadays" });
        const store = new ConversationStore(business.db, roleId);
        const { executionId } = store.beginExecution({ windowId })!.execution;
        const { taskId } = business.createTask({ roleId, goal: "复核报告", initiatorExecutionId: executionId });
        business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
        createTaskPlan(business.db, taskId, { action: "plan", mode: "reviewed", delivery: "text",
          steps: [{ key: "read", goal: "日期核查", check: "review" }] });
        if (state !== "只登记计划") store.commitConversation({ executionId, content: "初步进展", statePatch: {},
          taskDecision: state === "错属的继续决定"
            ? { taskId: randomUUID(), action: { kind: "continue", reason: "下一步" } }
            : { taskId, action: { kind: "finish", status: "completed", endReason: "已完成" } } });
        return taskId;
      });
      await app.close();
      const model = new ScriptedChatModel([call("task_control", { action: "review", step: "read", candidateText: "12月1日" }),
        say('{"decision":"pass","feedback":"已核对"}'), say("12月2日")]);
      app = createBackendApp(app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => model });
      await app.conversation.waitForIdle(roleId);
      const task = app.conversation.getTask(roleId, taskId);
      assert.equal(app.conversation.listTasks(roleId).length, 1);
      if (state === "错属的继续决定") {
        assert.equal(task.waitReason, "TASK_DECISION_INVALID");
        assert.equal(model.requests.length, 0);
      } else {
        assert.equal(task.status, "completed");
        assert.equal(model.requests.length, 3);
        assert.ok(app.services.messages.list(roleId, windowId, null, 20).items.some(m => m.content === "12月1日"));
      }
    } finally {
      await app.close();
      await f.close();
    }
  });
}

test("DL-256 旧日程和额度唤醒都不能接走正在等工程的任务", async () => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  try {
    withStorage(f, ({ business }) => {
      const { roleId, windowId } = f;
      const store = new AutonomyStore(business.db, roleId);
      const { taskId } = business.createTask({ roleId, goal: "等工程", origin: "autonomous" });
      business.pauseTask({ roleId, taskId, waitReason: engineeringWait, endReason: "等工程" });
      for (const kind of ["scheduled", "budget_resume"] as const) {
        const wake = store.createWake({ taskId, kind, intent: "旧日程", scheduledAt: now() });
        assert.equal(store.beginDueWake({ windowId }), null);
        assert.equal(store.getWake(wake.wakeId).status, "cancelled");
        assert.equal(business.getTask(roleId, taskId).waitReason, engineeringWait);
      }
    });
  } finally {
    await f.close();
  }
});

test("DL-256 房间发言完成不会覆盖角色明确的暂停", async () => {
  const model = new ScriptedChatModel([ping(), call("task_control", { action: "pause", reason: "等确认" }),
    say("等你确认"), say("另一间房"), say("已核对确认")]);
  const f = createFixtureWithModel(model);
  try {
    await addSample(f);
    const rooms = f.app.services.rooms;
    const { roomId } = rooms.create("书店", [f.roleId]);
    rooms.submit(roomId, randomUUID(), "请先停一下");
    for (let i = 0; i < 250 && rooms.view(roomId).turns[1]?.status === "generating"; ++i) await delay(30);
    assert.equal(rooms.view(roomId).turns[1]?.content, "等你确认");
    const [task] = f.app.conversation.listTasks(f.roleId);
    assert.equal(task?.waitReason, "AWAITING_USER_INPUT");
    assert.equal(task.endReason, "等确认");
    withStorage(f, ({ business }) => {
      const store = new AutonomyStore(business.db, f.roleId);
      const wake = store.createWake({ taskId: task.taskId, kind: "scheduled", intent: "过期", scheduledAt: now() });
      assert.equal(store.beginDueWake({ windowId: f.windowId }), null);
      assert.equal(store.getWake(wake.wakeId).status, "cancelled");
    });
    const other = rooms.create("咖啡馆", [f.roleId]);
    rooms.submit(other.roomId, randomUUID(), "已确认");
    for (let i = 0; i < 250 && rooms.view(other.roomId).turns[1]?.status === "generating"; ++i) await delay(30);
    assert.equal(rooms.view(other.roomId).turns[1]?.content, "另一间房");
    assert.equal(f.app.conversation.getTask(f.roleId, task.taskId).status, "paused");
    rooms.submit(roomId, randomUUID(), "已确认");
    for (let i = 0; i < 250 && rooms.view(roomId).turns[3]?.status === "generating"; ++i) await delay(30);
    assert.equal(rooms.view(roomId).turns[3]?.content, "已核对确认");
    assert.equal(f.app.conversation.getTask(f.roleId, task.taskId).status, "completed");
    assert.equal(f.app.conversation.listTasks(f.roleId).length, 1);
  } finally {
    await f.close();
  }
});

test("旧提交不能结算新提问，普通消息失败时同渠道的任务答复仍独立排队", async t => {
  let clock = new Date("2026-11-06T01:00:00.000Z");
  const model = new ScriptedChatModel([
    say("收到。"), call("autonomy_share", { content: "请确认计划" }),
    call("task_control", { action: "pause", reason: "等确认" }), say("暂停。"),
    () => { throw Error("offline interruption"); }, say("先答普通问题。"), say("计划已确认。"),
  ]);
  const f = createFixtureWithModel(model, { now: () => clock, typingMs: 60_000 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const original = { content: "旧问题", sourcePlatform: "nowadays", submissionId: randomUUID() };
  app.conversation.submitMessage(roleId, windowId, original);
  await app.conversation.waitForIdle(roleId);
  const wakeAt = new Date(+clock + 3_600_000).toISOString();
  app.services.autonomy.scheduleWake(roleId, { wakeAt, intent: "确认计划" });
  clock = new Date(wakeAt);
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  const task = app.conversation.listTasks(roleId).find(row => row.awaitingReply);
  assert.ok(task?.awaitingReply);
  const replyToMessageId = task.awaitingReply.messageId;
  assert.throws(() => app.conversation.submitMessage(roleId, windowId, { ...original, replyToMessageId }),
    { code: "SUBMISSION_CONFLICT" });
  assert.equal(app.conversation.getTask(roleId, task.taskId).awaitingReply?.messageId, replyToMessageId);

  const input = { roleId, windowId, clientId: "queue" };
  app.conversation.updateInputState({ ...input, typing: true });
  const first = app.conversation.submitMessage(roleId, windowId, { ...original, submissionId: randomUUID() });
  const reply = { ...original, content: "确认", submissionId: randomUUID(), replyToMessageId };
  const answer = app.conversation.submitMessage(roleId, windowId, reply);
  const duplicate = app.conversation.submitMessage(roleId, windowId, reply);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.message.messageId, answer.message.messageId);
  app.conversation.updateInputState({ ...input, typing: false });
  await app.conversation.waitForIdle(roleId);
  const failed = app.services.messages.list(roleId, windowId, null, 20).failedReply;
  assert.equal(failed?.messageId, first.message.messageId);
  for (const replay of [original, reply]) {
    const result = app.conversation.submitMessage(roleId, windowId, replay);
    assert.equal(result.duplicate, true);
    assert.equal(result.decisionScheduled, false);
    assert.equal(result.waitReason, "WINDOW_BLOCKED");
  }
  app.conversation.retryFailedReply(roleId, windowId, first.message.messageId);
  await app.conversation.waitForIdle(roleId);
  assert.equal(app.conversation.getTask(roleId, task.taskId).status, "completed");
  assert.equal(model.requests.length, 7);
});

for (const claimed of [false, true]) test("DL-256 两个自主任务" + (claimed ? "首次领取后" : "等待领取时") +
    "重启，按每条消息的锚点各接回一次", async t => {
  let clock = new Date("2026-11-06T01:00:00.000Z");
  const model = new ScriptedChatModel([..."甲乙"].flatMap(label => [
    call("autonomy_share", { content: label + "请确认" }),
    call("task_control", { action: "pause", reason: "等回答" }), say(label + "已暂停"),
  ]));
  const options = { disableMemoryRuntime: true, disablePresetAssistant: true, now: () => clock };
  const f = createFixtureWithModel(model, options);
  const { roleId, windowId } = f;
  let app = f.app;
  try {
    for (const label of ["甲", "乙"]) {
      const wakeAt = new Date(+clock + 60_000).toISOString();
      app.services.autonomy.scheduleWake(roleId, { wakeAt, intent: label });
      clock = new Date(wakeAt);
      assert.equal(app.conversation.runDueAutonomy(roleId), true);
      await app.conversation.waitForIdle(roleId);
    }
    const tasks = app.conversation.listTasks(roleId);
    assert.equal(tasks.length, 2);
    const scheduler = t.mock.method(ConversationScheduler.prototype, "schedule", () => false);
    const expected = tasks.map((task, index) => {
      assert.ok(task.awaitingReply);
      const { message } = app.conversation.submitMessage(roleId, windowId, {
        content: "回答" + index, sourcePlatform: "nowadays", submissionId: randomUUID(), replyToMessageId: task.awaitingReply.messageId,
      });
      return { messageId: message.messageId, taskId: task.taskId };
    });
    scheduler.mock.restore();
    if (claimed) withStorage(f, ({ business }) => {
      const first = new ConversationStore(business.db, roleId).beginExecution({ windowId });
      assert.equal(first?.taskId, expected[0]!.taskId);
      assert.deepEqual(first?.messages.map(m => m.messageId), [expected[0]!.messageId]);
    });
    await app.close();
    const resumed = new ScriptedChatModel([say("已收到第一条"), say("已收到第二条")]);
    app = createBackendApp(app.config, { ...options, modelPortFactory: () => resumed });
    await app.conversation.waitForIdle(roleId);
    assert.equal(resumed.requests.length, 2);
    assert.equal(resumed.requests[0]!.messages.some(m => m.content.includes("回答1")), false);
    assert.deepEqual(app.conversation.listTasks(roleId).map(t => t.status), ["completed", "completed"]);
    withStorage(f, ({ business }) => assert.deepEqual(business.db.prepare(`SELECT m.message_id AS messageId, et.task_id AS taskId
      FROM messages m JOIN execution_tasks et ON et.execution_id=m.processed_by_execution_id
      WHERE m.sender='user' ORDER BY m.sequence`).all(), expected));
  } finally {
    await app.close();
    await f.close();
  }
});

for (const channel of ["phone", "room"] as const) test("DL-256 精修正文按核准快照交付，渠道 " + channel, async () => {
  const approved = "（新书通知）请于本月18日来书店。";
  const draft = "（未核准）请于本月19日来书店。";
  const model = new ScriptedChatModel([
    call("task_control", { action: "plan", mode: "reviewed", delivery: "text", steps: [{ key: "read", goal: "通知日期", check: "review" }] }),
    call("task_control", { action: "review", step: "read", candidateText: approved }),
    say('{"decision":"pass","feedback":"日期正确"}'), say(draft),
  ]);
  const f = createFixtureWithModel(model);
  try {
    const { roleId, windowId, app } = f;
    if (channel === "room") {
      const rooms = app.services.rooms;
      const { roomId } = rooms.create("书店", [roleId]);
      rooms.submit(roomId, randomUUID(), "拟定通知");
      for (let i = 0; i < 250 && rooms.view(roomId).turns[1]?.status === "generating"; ++i) await delay(30);
      assert.equal(rooms.view(roomId).turns[1]?.content, approved);
    } else {
      app.conversation.submitMessage(roleId, windowId, {
        submissionId: randomUUID(), content: "拟定通知", sourcePlatform: "nowadays", channel,
      });
      await app.conversation.waitForIdle(roleId);
      const { items } = app.services.messages.list(roleId, windowId, null, 20);
      assert.equal(items.find(m => m.sender === "assistant")?.content, approved);
    }
    assert.deepEqual(app.conversation.listTasks(roleId).map(task => task.status), ["completed"]);
    withStorage(f, ({ business }) => assert.equal(business.db.prepare(`SELECT count(*) FROM execution_stream_events
      WHERE event_type IN ('message_delta','message_completed') AND payload_json LIKE ?`).pluck().get("%" + draft + "%"), 0));
  } finally { await f.close(); }
});

test("DL-256 计划一直缺少验收时屏蔽完成声明，连续三次无进展则暂停", async () => {
  const wrong = "我已全部完成";
  const model = new ScriptedChatModel([ping(), () => {
    withStorage(f, ({ business }) => {
      const [task] = business.listTasks(f.roleId);
      createTaskPlan(business.db, task!.taskId, {
        action: "plan", mode: "reviewed", steps: [{ key: "report", goal: "复核报告", check: "review" }],
      });
    });
    return finish();
  }, ...Array.from({ length: 5 }, () => say(wrong))]);
  const f = createFixtureWithModel(model);
  try {
    await addSample(f);
    await send(f);
    const [task] = f.app.conversation.listTasks(f.roleId);
    assert.equal(task?.waitReason, "CIRCUIT_BREAKER");
    assert.equal(task.consecutiveNoProgress, 3);
    assert.throws(() => f.app.conversation.finishTask({ roleId: f.roleId, taskId: task.taskId,
      status: "completed", endReason: "绕过验收" }), { code: "TASK_RESULT_PENDING" });
    assert.equal(f.app.services.messages.list(f.roleId, f.windowId, null, 20).items.some(m => m.content.includes(wrong)), false);
    withStorage(f, ({ business }) => assert.equal(business.db.prepare(`SELECT count(*) FROM execution_stream_events
      WHERE event_type='message_delta' AND payload_json LIKE ?`).pluck().get("%" + wrong + "%"), 0));
  } finally {
    await f.close();
  }
});

test("DL-256 群聊续行在调度前重启，恢复原发言且不增加轮次", async t => {
  const model = new ScriptedChatModel([ping(), call("task_control", { action: "continue", note: "再核对" }), say("未完成")]);
  const f = createFixtureWithModel(model);
  let app = f.app;
  try {
    await addSample(f);
    const rooms = app.services.rooms;
    t.mock.method(rooms, "resumeTask", () => false);
    const { roomId } = rooms.create("夜读", [f.roleId]);
    rooms.submit(roomId, randomUUID(), "请核对");
    for (let i = 0; i < 250 && rooms.view(roomId).waitReason !== "TOOL_BACKGROUND"; ++i) await delay(30);
    const before = rooms.view(roomId);
    assert.equal(before.waitReason, "TOOL_BACKGROUND");
    assert.equal(before.turns[1]?.status, "generating");
    await app.close();
    const resumed = new ScriptedChatModel([say("原任务已核对")]);
    app = createBackendApp(app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => resumed });
    for (let i = 0; i < 250 && app.services.rooms.view(roomId).turns[1]?.status === "generating"; ++i) await delay(30);
    const after = app.services.rooms.view(roomId);
    assert.equal(after.turns[1]?.turnId, before.turns[1]?.turnId);
    assert.equal(after.turns[1]?.content, "原任务已核对");
    assert.equal(after.used, before.used);
    assert.equal(resumed.requests.length, 1);
    assert.match(JSON.stringify(resumed.requests[0]?.messages), /pong/);
    assert.deepEqual(app.conversation.listTasks(f.roleId).map(task => task.status), ["completed"]);
  } finally {
    await app.close();
    await f.close();
  }
});

test("DL-256 群聊工程等待时被玩家打断，迟到回执不能改投私聊", async () => {
  const model = new ScriptedChatModel([ping(), () => {
    withStorage(f, ({ business }) => {
      const [task] = business.listTasks(f.roleId);
      new EngineeringJobs(business.db).register({
        jobId: "room", roleId: f.roleId, taskId: task!.taskId, windowId: f.windowId, origin: "user", extId: "sample",
        title: "核对", startedAt: now(), workDir: f.root, modelResourceId: null, modelName: null,
      }, task!.initiatorExecutionId!);
    });
    return say("尚未收到结果");
  }, say("好的")]);
  const f = createFixtureWithModel(model);
  try {
    await addSample(f);
    const rooms = f.app.services.rooms;
    const { roomId } = rooms.create("书店", [f.roleId]);
    rooms.submit(roomId, randomUUID(), "先核对");
    for (let i = 0; i < 250 && rooms.view(roomId).waitReason !== "TOOL_BACKGROUND"; ++i) await delay(30);
    assert.equal(rooms.view(roomId).waitReason, "TOOL_BACKGROUND");
    const [task] = f.app.conversation.listTasks(f.roleId);
    assert.equal(task?.waitReason, engineeringWait);
    rooms.submit(roomId, randomUUID(), "先说别的");
    for (let i = 0; i < 250 && rooms.view(roomId).turns[3]?.status === "generating"; ++i) await delay(30);
    assert.equal(rooms.view(roomId).turns[1]?.status, "interrupted");
    assert.equal(rooms.view(roomId).turns[3]?.content, "好的");
    assert.equal(f.app.conversation.getTask(f.roleId, task.taskId).waitReason, "ROOM_TURN_CHANGED");
    withStorage(f, ({ business }) => {
      const jobs = new EngineeringJobs(business.db);
      assert.equal(jobs.find("room")?.windowId, null);
      jobs.settle("room", "completed", "迟到结果", now());
      assert.equal(jobs.nextDelivery(), undefined);
      const { executionId } = business.createExecution({ roleId: f.roleId, windowId: f.windowId, triggerType: "tool_result" });
      assert.equal(jobs.claim(task.taskId, executionId), 0);
      business.commitExecution({ roleId: f.roleId, executionId, stateVersionCommitted: 1 });
    });
    assert.equal(model.requests.length, 3);
    assert.equal(f.app.services.messages.list(f.roleId, f.windowId, null, 20).items.length, 0);
  } finally { await f.close(); }
});

test("DL-256 v54 工程升级同时保留原窗口、回执与外键", async () => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  const { roleId, windowId } = f;
  try {
    const taskId = withStorage(f, ({ business }) => {
      const { taskId } = business.createTask({ roleId, goal: "核对存档" });
      const jobs = new EngineeringJobs(business.db);
      jobs.register({ taskId, roleId, windowId, jobId: "old", origin: "user", extId: "sample", workDir: f.root,
        startedAt: now(), title: "旧任务", modelResourceId: "local", modelName: "offline" });
      assert.equal(jobs.settle("old", "completed", "旧工程已完成", now()), true);
      business.pauseTask({ roleId, taskId, waitReason: engineeringWait, endReason: "等结果" });
      return taskId;
    });
    await f.app.close();
    const db = new Database(rolePaths(f.app.config.dataRoot, roleId).businessDatabasePath);
    try {
      const original = db.prepare("SELECT sql FROM sqlite_schema WHERE name='engineering_jobs'").pluck().get() as string;
      const legacy = original.replace("engineering_jobs", "v54_jobs").replace("window_id TEXT REFERENCES", "window_id TEXT NOT NULL REFERENCES");
      assert.match(legacy, /window_id TEXT NOT NULL/);
      db.exec(`PRAGMA foreign_keys=OFF;
        DROP TABLE task_step_attempts;
        DROP TABLE task_plans;
        ${legacy};
        INSERT INTO v54_jobs SELECT * FROM engineering_jobs;
        DROP TABLE engineering_jobs;
        ALTER TABLE v54_jobs RENAME TO engineering_jobs;
        CREATE INDEX engineering_jobs_task ON engineering_jobs(task_id,status);
        PRAGMA user_version=54;`);
    } finally { db.close(); }
    withStorage(f, ({ business }) => {
      const jobs = new EngineeringJobs(business.db);
      assert.deepEqual(jobs.nextDelivery(), { taskId, windowId });
      assert.equal(jobs.find("old")?.modelResourceId, "local");
      assert.deepEqual(business.db.pragma("foreign_key_check"), []);
      assert.equal(business.db.prepare(`SELECT "notnull" FROM pragma_table_info('engineering_jobs')
        WHERE name='window_id'`).pluck().get(), 0);
    });
  } finally {
    await f.close();
  }
});

test("DL-256 主角色在群聊派发真实离线 Pi 工程，在原房间接回一次", { timeout: 60_000 }, async () => {
  const model = new ScriptedChatModel([
    say("就绪"), call("pi_task_start", { extId: "sample", prompt: "核对样例" }), say("已交办"), say("已经收到工程回执"),
  ]);
  const f = createFixtureWithModel(model, { disablePresetAssistant: false, presetAssetsDir: "tests/fixtures",
    autonomyReflection: { startupDelayBaseMs: 0, startupJitterMaxMs: 0 } });
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ id: "offline", model: "offline", choices: [{ index: 0,
      delta: { role: "assistant", content: "核查完成" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    const { app } = f;
    const port = await listen(upstream, 0, "127.0.0.1");
    await listen(app.server, 0, "127.0.0.1");
    const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
    const windowId = app.services.roles.initializeRole(roleId).defaultWindowId;
    const resource = app.services.resources.create({ kind: "model", name: "离线", config: {
      protocol: "openai-chat", baseUrl: "http://127.0.0.1:" + port,
    } });
    const [pi] = app.services.resources.listBindings(roleId);
    seedEngineeringPool(app, resource.resourceId);
    app.services.resources.replaceBindings(roleId, [{ resourceId: pi!.resourceId, capability: "mcp" },
      { resourceId: resource.resourceId, capability: "chat_model", modelName: "offline" }]);
    app.services.activity.resume(roleId);
    await app.conversation.waitForIdle(roleId);
    const rooms = app.services.rooms;
    const { roomId } = rooms.create("候车室", [roleId]);
    rooms.submit(roomId, randomUUID(), "请核对样例");
    for (let i = 0; i < 600 && rooms.view(roomId).turns[1]?.status === "generating"; ++i) await delay(30);
    const job = app.roleAccess.withStore(roleId, s => new EngineeringJobs(s.business.db).listRecent()[0]);
    assert.ok(job);
    assert.equal(job.windowId, null);
    const turns = rooms.view(roomId).turns;
    assert.equal(turns.length, 2);
    assert.equal(turns[1]?.content, "已经收到工程回执");
    assert.equal(turns[1]?.speakerRoleId, roleId);
    assert.equal(turns[1]?.replyToTurnId, turns[0]?.turnId);
    assert.equal(rooms.view(roomId).used, 1);
    assert.ok(model.requests.at(-1)?.turnContext?.includes(job.jobId));
    assert.equal(app.conversation.getTask(roleId, job.taskId).status, "completed");
    assert.ok(!app.services.messages.list(roleId, windowId, null, 20).items.some(m => m.content.includes("工程回执")));
    assert.equal(model.requests.length, 4);
  } finally {
    await f.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});
