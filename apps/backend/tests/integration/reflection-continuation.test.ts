import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { AutonomyRecordStore } from "../../src/storage/conversation/autonomy-record-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel, type Fixture } from "../fixtures/conversation-fixture.js";

const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", callId: randomUUID(), name, arguments: args },
  { type: "completed", stopReason: "tool_calls" },
];
const say = (text: string): ModelEvent[] => [
  { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
];

test("整理后主动分段时保留原反思，最后一段可以留下经回执核实的本人决定", async t => {
  const digest = "我决定先把这把旧伞留着，等有空再学着换伞面。";
  let during: unknown;
  const f: Fixture = createFixture([
    call("task_control", { action: "continue", note: "还想想那把伞该怎么办。" }),
    say("先不急着扔。"),
    () => {
      during = f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => db.prepare(`
        SELECT o.status opportunity, w.status wake, a.status activity, x.trigger_type current_segment, i.consumed_by
        FROM reflection_opportunities o JOIN autonomy_wakes w ON w.wake_id=o.active_wake_id
        JOIN autonomy_activities a ON a.activity_id=w.activity_id JOIN executions x ON x.execution_id=a.execution_id
        JOIN reflection_inputs i ON i.generation=o.claimed_through_seq WHERE x.status='running'`).all());
      return call("autonomy_finish", { outcome: "noted", digest });
    },
  ], { now: () => new Date("2034-08-14T07:12:00Z") });
  t.after(() => f.close());
  const { app, roleId } = f;
  app.conversation.notifyMemoryFormed(roleId, { immediate: true });
  await app.conversation.waitForIdle(roleId);
  assert.deepEqual(during, [{ opportunity: "claimed", wake: "claimed", activity: "running",
    current_segment: "tool_result", consumed_by: null }]);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const [wake] = app.services.autonomy.listWakes(roleId);
    assert.ok(wake && !wake.lastErrorCode);
    assert.deepEqual(db.prepare(`SELECT o.status, o.attempt_count, o.next_retry_at FROM reflection_opportunities o
      JOIN reflection_inputs i ON i.consumed_by=o.opportunity_id`).all(),
      [{ status: "completed", attempt_count: 1, next_retry_at: null }]);
    const last = db.prepare("SELECT execution_id FROM autonomy_activities WHERE wake_id=?").pluck().get(wake.wakeId);
    assert.ok(typeof last === "string" && new AutonomyRecordStore(db, roleId).verifiedNote(last, digest));
  });
  assert.equal(app.services.messages.list(roleId, f.windowId, 0, 10).items.length, 0);
});

test("空闲反思碰到工具轮数上限，后段独白与前段同属一次活动，均只作上下文", async t => {
  let ms = Date.parse("2036-10-21T00:16:00Z");
  const f = createFixture([
    say("等你下课。"),
    call("task_control", { action: "progress", note: "想到小剧场的演出。" }),
    call("memory_query", { action: "search", query: "小剧场" }),
    say("演出日期还没核对。"),
    say("如果能去，我想坐在第一排。"),
  ], { now: () => new Date(ms), maxToolRounds: 2, autonomyReflection: { idleBaseMs: 3 * 3600_000, idleJitterMaxMs: 0 } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays", content: "我去上课了。" });
  await app.conversation.waitForIdle(roleId);
  ms += 4 * 3600_000;
  assert.equal(app.conversation.reflection.dueReflection(roleId)?.kind, "idle");
  app.conversation.wakePendingWork(roleId);
  await app.conversation.waitForIdle(roleId);
  const rows = app.roleAccess.withStore(roleId, ({ business: { db } }) => db.prepare(`
    SELECT x.trigger_type segment, json_extract(x.task_decision_json,'$.action.kind') action,
           p.disposition, m.content, r.activity_id=a.activity_id same_activity
      FROM executions x JOIN autonomy_records r USING(execution_id)
      JOIN autonomy_evidence_policy p USING(execution_id) JOIN evidence_records e USING(evidence_id)
      JOIN messages m ON m.message_id=e.source_id JOIN autonomy_activities a ON a.task_id=json_extract(x.task_decision_json,'$.taskId')
      WHERE e.source_kind='message' AND a.status='completed' ORDER BY x.rowid`).all());
  assert.deepEqual(rows, [
    { segment: "autonomous", action: "continue", disposition: "context_only", content: "演出日期还没核对。", same_activity: 1 },
    { segment: "tool_result", action: "finish", disposition: "context_only", content: "如果能去，我想坐在第一排。", same_activity: 1 },
  ]);
});

test("前段日记已落盘，后段模型中断仍标明活动失败，原代际不因续行换号再写一遍", async t => {
  const content = "潮声又让我想起那台坏掉的录音机。";
  const f = createFixture([
    call("memory_write", { action: "diary", mode: "create", content }),
    call("task_control", { action: "continue", note: "还想找找旧磁带的线索。" }),
    say("先记下一句。"),
    () => { throw new ModelRequestFailedError("离线模拟续行断流"); },
  ], { now: () => new Date("2038-03-03T06:34:00Z") });
  t.after(() => f.close());
  const { app, roleId } = f;
  app.conversation.notifyMemoryFormed(roleId, { immediate: true });
  await app.conversation.waitForIdle(roleId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const id = db.prepare("SELECT diary_id FROM diary_write_journal WHERE state='completed'").pluck().get();
    assert.ok(typeof id === "string" && app.services.memory.getDiary(roleId, id).content.includes(content));
    assert.deepEqual(db.prepare(`SELECT x.trigger_type segment, a.status activity, o.status opportunity, o.next_retry_at
      FROM autonomy_activities a JOIN executions x USING(execution_id) JOIN autonomy_wakes w USING(wake_id)
      JOIN reflection_opportunities o ON o.opportunity_id=w.reflection_opportunity_id
      JOIN reflection_inputs i ON i.consumed_by=o.opportunity_id WHERE x.status='failed'`).all(),
      [{ segment: "tool_result", activity: "failed", opportunity: "completed", next_retry_at: null }]);
  });
});

test("重启读到旧版已结束活动的续行决定，拒绝新执行并允许随后直聊", async t => {
  const options = { now: () => new Date("2033-12-17T05:08:00Z"), timeZone: "Asia/Shanghai",
    disableMemoryRuntime: true, disablePresetAssistant: true };
  const model = new ScriptedChatModel([say("我在，怎么啦？")]);
  const f = createFixtureWithModel(model, options);
  let app = f.app;
  const { roleId, windowId } = f;
  t.after(async () => { await app.close(); await f.close(); });
  const autonomy = app.services.autonomy;
  app.conversation.reflection.notifyMemoryFormed(roleId, { immediate: true });
  const due = app.conversation.reflection.dueReflection(roleId)!;
  const begun = autonomy.beginDueWake(roleId, autonomy.ensureAutonomyWindow(roleId), due)!;
  const { execution, activity, taskId } = begun;
  app.roleAccess.withStore(roleId, ({ business: { db } }) => new ConversationStore(db, roleId, options.timeZone)
    .commitConversation({ executionId: execution.executionId, content: "我还没想好怎么装订。", statePatch: {},
      now: options.now().toISOString(), countsAsConversationRound: false,
      taskDecision: { taskId, action: { kind: "continue", reason: "核对装订方式" } } }));
  autonomy.updateActivity(roleId, { activityId: activity.activityId, status: "completed" });
  autonomy.completeWake(roleId, begun.wake.wakeId, "REFLECTION_INCOMPLETE");
  await app.close();
  app = createBackendApp(f.app.config, { ...options, modelPortFactory: () => model });
  await app.conversation.waitForIdle(roleId);
  assert.equal(model.requests.length, 0);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM executions WHERE trigger_type='tool_result'").pluck().get(), 0);
    assert.equal(db.prepare("SELECT execution_id FROM autonomy_activities WHERE status='completed'").pluck().get(), execution.executionId);
  });
  app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays", content: "在吗？" });
  await app.conversation.waitForIdle(roleId);
  assert.equal(app.services.messages.list(roleId, windowId, 0, 10).items.at(-1)?.content, "我在，怎么啦？");
});
