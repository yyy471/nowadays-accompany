import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ModelCallStore } from "../../src/storage/conversation/model-call-store.js";

const now = "2026-12-11T04:00:00.000Z";
function fixture(t: TestContext) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nd-conversation-repositories-"));
  const config = parseBackendConfig(["--app-root", root.path, "--port", "0"]);
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  t.after(() => { storage.close(); root.remove(); });
  const { business } = storage;
  const { window: { windowId } } = business.createRoleRecord({
    roleId, displayName: "回执测试", definitionText: "储存测试", definitionPayload: {}, initialState: {},
  });
  business.submitMessage(roleId, windowId, { content: "回读", submissionId: randomUUID(), sourcePlatform: "test" });
  const db = business.db;
  const store = new ConversationStore(db, roleId);
  const { execution: { executionId } } = store.beginExecution({ windowId })!;
  const model = { executionId, resourceId: randomUUID(), modelName: "offline", protocol: "openai-chat" as const, counted: true, now };
  return { store, db, roleId, executionId, windowId, model, business };
}

test("模型登记和计量原子写入，模型原文、续接、用量及追加的调用编号可独立回读", t => {
  const { store, db, model, roleId } = fixture(t);
  db.exec("CREATE TEMP TRIGGER stop_meter BEFORE INSERT ON call_metering BEGIN SELECT RAISE(ABORT,'METER_FAULT'); END");
  assert.throws(() => store.startModelCall(model), /METER_FAULT/);
  assert.equal(db.prepare("SELECT 1 FROM model_calls").get(), undefined);
  db.exec("DROP TRIGGER stop_meter");
  const modelCallId = store.modelCalls.startModelCall(model);
  const usage = { inputTokens: 13, cachedTokens: 3, outputTokens: 5, reasoningTokens: 2, costUsd: 0.125 };
  const rawResponse = { items: [{ value: "原始回包" }] }, continuation = { id: "previous" };
  store.finishModelCall({ modelCallId, status: "succeeded", errorCode: null, rawResponse, continuation,
    wireCallIds: { a: "first" }, usage, now });
  store.modelCalls.attachWireCallIds(modelCallId, { b: "second" });
  const other = new ModelCallStore(db, randomUUID());
  other.attachWireCallIds(modelCallId, { b: "wrong" });
  assert.equal(other.matchesResource(modelCallId, model.resourceId), false);
  assert.equal(store.modelCalls.matchesResource(modelCallId, randomUUID()), false);
  assert.equal(store.modelCalls.matchesResource(modelCallId, model.resourceId), true);
  const row = db.prepare("SELECT raw_response_json, usage_json FROM model_calls WHERE model_call_id=?")
    .get(modelCallId) as { raw_response_json: string; usage_json: string };
  assert.deepEqual(JSON.parse(row.raw_response_json), { rawResponse, continuation, wireCallIds: { a: "first", b: "second" } });
  assert.deepEqual(JSON.parse(row.usage_json), usage);
  assert.deepEqual(db.prepare("SELECT role_id, call_kind, counted FROM call_metering WHERE call_id=?").all(modelCallId),
    [{ role_id: roleId, call_kind: "model", counted: 1 }]);
});

test("调用和内部步骤共用外层事务，回滚后只补交一次未知结果及原派发时间", t => {
  const { store, db, model, business, roleId, executionId, windowId } = fixture(t);
  const { taskId } = business.createTask({ roleId, goal: "回读", origin: "autonomous", initiatorExecutionId: executionId });
  business.linkExecutionTask({ roleId, executionId, taskId, relation: "initiates" });
  const input = { executionId, windowId, taskId, stepKey: "phase-1", toolName: "diary_write",
    purpose: "autonomous" as const, counted: true, now };
  store.saveInternalToolReceipt(input);
  assert.throws(db.transaction(() => {
    store.modelCalls.startModelCall(model);
    store.toolReceipts.saveInternalToolReceipt({ ...input, outcome: { status: "success", adaptedResult: "已保存" } });
    assert.equal(store.getInternalToolReceipt(executionId, input.stepKey)?.outcome?.status, "success");
    throw Error("ROLLBACK_BOTH");
  }), /ROLLBACK_BOTH/);
  assert.equal(store.toolReceipts.getInternalToolReceipt(executionId, input.stepKey)?.outcome, null);
  assert.equal(db.prepare("SELECT 1 FROM model_calls").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM call_metering").get(), undefined);
  assert.deepEqual(store.recoverInterruptedExecutions(now, [executionId]), []);
  assert.equal(store.recovery.listInterruptedExecutions()[0]?.execution_id, executionId);
  assert.equal(store.recoverInterruptedExecutions(now)[0]?.taskId, taskId);
  assert.equal(store.toolReceipts.reconcileInterruptedInternalTools(), 1);
  assert.equal(store.reconcileInterruptedInternalTools(), 0);
  assert.equal(store.listTaskInternalToolFacts(taskId)[0]?.outcome.status, "unknown");
  assert.deepEqual(db.prepare("SELECT created_at, counted FROM call_metering WHERE call_id=?").all(input.stepKey),
    [{ created_at: now, counted: 1 }]);
});

test("直聊保留窗口，房间内部步骤与重启补交均沿用入口的事件写入策略", t => {
  const { store, db, roleId, executionId, windowId, business } = fixture(t);
  class RoomStore extends ConversationStore {
    override appendStreamEvent(input: Parameters<ConversationStore["appendStreamEvent"]>[0]) {
      return super.appendStreamEvent({ ...input, windowId: null });
    }
  }
  const room = new RoomStore(db, roleId);
  const message = { executionId, windowId, stepKey: "direct", toolName: "diary_write",
    taskId: null, purpose: "user_chat" as const, counted: false, now };
  const outcome = { status: "success" as const, adaptedResult: "已保存" };
  store.saveInternalToolReceipt(message);
  store.saveInternalToolReceipt({ ...message, outcome });
  const roomExecution = business.createExecution({ roleId, windowId: null, triggerType: "user_message" });
  const group = { ...message, executionId: roomExecution.executionId, windowId: randomUUID(), stepKey: "room" };
  room.saveInternalToolReceipt(group);
  room.saveInternalToolReceipt({ ...group, outcome });
  room.saveInternalToolReceipt({ ...group, stepKey: "interrupted" });
  db.prepare("UPDATE executions SET status='failed' WHERE execution_id=?").run(group.executionId);
  assert.equal(store.reconcileInterruptedInternalTools(), 1);
  const events = db.prepare(`SELECT window_id, json_extract(payload_json,'$.windowId') AS payload_window
    FROM execution_stream_events WHERE execution_id=? AND event_type IN ('tool_started','tool_result_saved')
    ORDER BY stream_event_id`);
  assert.deepEqual(events.all(executionId), Array(2).fill({ window_id: windowId, payload_window: windowId }));
  assert.deepEqual(events.all(group.executionId), Array(4).fill({ window_id: null, payload_window: null }));
  assert.equal(room.getInternalToolReceipt(group.executionId, "interrupted")?.outcome?.status, "unknown");
});

test("中断事件失败时模型状态、部分回复和分段共同回滚，重试后分段可按窗口读取", t => {
  const { store, db, model, executionId, windowId } = fixture(t);
  const modelCallId = store.startModelCall(model);
  const text = "还没说完。";
  store.appendMessageDelta({ executionId, windowId, text });
  const { message_id: messageId } = db.prepare("SELECT message_id FROM messages WHERE sender='assistant' AND execution_id=?")
    .get(executionId) as { message_id: string };
  db.exec("CREATE TEMP TRIGGER stop_event BEFORE INSERT ON execution_stream_events WHEN NEW.event_type='message_interrupted' BEGIN SELECT RAISE(ABORT,'EVENT_FAULT'); END");
  assert.throws(() => store.failRunningModelCalls(executionId), /EVENT_FAULT/);
  assert.equal(db.prepare("SELECT status FROM model_calls WHERE model_call_id=?").pluck().get(modelCallId), "running");
  assert.equal(store.getMessage(messageId).status, "generating");
  assert.deepEqual(store.segments.listMessageSegments(messageId), []);
  assert.equal(store.recovery.partialText(executionId), text);
  db.exec("DROP TRIGGER stop_event");
  assert.equal(store.failRunningModelCalls(executionId), 1);
  assert.equal(store.failRunningModelCalls(executionId), 0);
  assert.equal(store.partialText(executionId), "");
  assert.equal(store.recovery.hasInterruptedOutput(executionId), true);
  const [segment] = store.segments.listMessageSegmentsForMessages(windowId, [messageId]);
  assert.ok(segment);
  assert.equal(segment.text, text);
  assert.deepEqual(store.getSegment(windowId, segment.segmentId), { ...segment, coversMessage: true });
});
