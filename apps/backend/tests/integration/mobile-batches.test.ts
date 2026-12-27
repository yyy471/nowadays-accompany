import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ModelRequestFailedError, ModelRequestTimeoutError } from "../../src/domain/errors.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../src/domain/mobile.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { storeMobileInput } from "../../src/storage/role/mobile-history.js";
import {
  createFixtureWithModel, GatedChatModel, ScriptedChatModel, withStorage, type Fixture,
} from "../fixtures/conversation-fixture.js";

const reply = (text: string): ModelEvent[] => [
  { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
];

const desktop = (content: string) => ({
  content, submissionId: randomUUID(), sourcePlatform: "nowadays", channel: "phone" as const,
});

function queueMobile(f: Fixture, text: string): string {
  return withStorage(f, ({ business }) => business.db.transaction(() => storeMobileInput(business, {
    kind: "direct", windowId: f.windowId, chatId: "chat", fromSequence: 1, canSend: true,
    peer: { roleId: f.roleId, name: "阿澄", memberId: "role" },
  }, { hostId: "host", deviceId: "device", chatId: "chat", submissionId: randomUUID(), text },
  () => true).source.messageId)());
}

function authorize(f: Fixture): void {
  f.app.conversation.setMobileAuthorization((roleId, windowId, submissionId) =>
    roleId === f.roleId && windowId === f.windowId && submissionId.startsWith(MOBILE_SUBMISSION_PREFIX));
}

function executions(f: Fixture) {
  return withStorage(f, ({ business }) => business.db.prepare(`SELECT m.content, e.status, m.processed_by_execution_id = e.execution_id AS settled
    FROM messages m JOIN executions e ON m.execution_id=e.execution_id
    WHERE m.sender='user' ORDER BY m.sequence`).all());
}

test("同一窗口的短信按平台分批，手机逐条领取，队首判定和实际领取一致", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  t.after(() => f.close());
  const { roleId, windowId } = f;
  const push = (content: string, sourcePlatform = "nowadays") => withStorage(f, ({ business }) =>
    business.submitMessage(roleId, windowId, { ...desktop(content), sourcePlatform }).message.messageId);
  const batches = [
    [push("桌面甲"), push("桌面乙")], [push("QQ", "qq")], [push("桌面丙")],
    [queueMobile(f, "手机甲")], [queueMobile(f, "手机乙")], [push("桌面丁")],
  ];
  withStorage(f, ({ business }) => {
    const store = new ConversationStore(business.db, roleId);
    for (const ids of batches) {
      const batch = store.pendingBatch(windowId);
      assert.ok(batch);
      assert.equal(batch.messageId, ids[0]);
      assert.deepEqual(batches.flat().filter(id => store.isInFirstPendingBatch(windowId, id)), ids);
      const started = store.beginExecution({ windowId, expectedBatch: batch });
      assert.ok(started);
      const { executionId } = started.execution;
      assert.deepEqual(started.messages.map(m => m.messageId), ids);
      assert.deepEqual(store.listClaimedMessages(executionId).map(m => m.messageId), ids);
      store.commitConversation({ executionId, content: "收到。", statePatch: {} });
    }
    assert.deepEqual(store.listPendingWindows(), []);
  });
  assert.throws(() => f.app.conversation.submitMessage(roleId, windowId, {
    ...desktop("冒用手机提交"), submissionId: MOBILE_SUBMISSION_PREFIX + randomUUID(),
  }), { code: "SUBMISSION_ID_RESERVED" });
});

test("手机不会接回桌面暂停的任务，后续桌面答复仍按原任务继续", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  t.after(() => f.close());
  const { roleId, windowId } = f;
  const taskId = withStorage(f, ({ business }) => {
    const store = new ConversationStore(business.db, roleId);
    business.submitMessage(roleId, windowId, desktop("桌面任务"));
    const { executionId } = store.beginExecution({ windowId })!.execution;
    const task = business.createTask({ roleId, origin: "user", goal: "等桌面确认", initiatorExecutionId: executionId });
    business.linkExecutionTask({ roleId, executionId, taskId: task.taskId, relation: "initiates" });
    store.commitConversation({ executionId, content: "确认吗？", statePatch: {} });
    business.pauseTask({ roleId, taskId: task.taskId, endReason: "等确认", waitReason: "AWAITING_USER_INPUT" });
    return task.taskId;
  });
  queueMobile(f, "普通短信");
  withStorage(f, ({ business }) => {
    const store = new ConversationStore(business.db, roleId);
    business.submitMessage(roleId, windowId, desktop("确认"));
    const batch = store.pendingBatch(windowId);
    assert.ok(batch);
    assert.equal(batch.taskId, null);
    const mobile = store.beginExecution({ windowId, expectedBatch: batch });
    assert.ok(mobile);
    assert.equal(mobile.taskId, null);
    assert.equal(store.getPrimaryExecutionTask(mobile.execution.executionId), null);
    assert.equal(business.getTask(roleId, taskId).status, "paused");
    store.commitConversation({ executionId: mobile.execution.executionId, content: "短信已收。", statePatch: {} });
    assert.equal(store.pendingBatch(windowId)?.taskId, taskId);
    assert.equal(store.beginExecution({ windowId })?.taskId, taskId);
  });
});

test("旧执行误关联了手机输入时，任务续行和普通重试都不能接手手机短信", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  t.after(() => f.close());
  const { roleId, windowId } = f;
  const message = queueMobile(f, "独立短信");
  withStorage(f, ({ business }) => {
    const store = new ConversationStore(business.db, roleId);
    const { executionId } = store.beginExecution({ windowId })!.execution;
    const { taskId } = business.createTask({ roleId, goal: "旧任务", initiatorExecutionId: executionId });
    business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
    store.interruptExecution({ executionId, status: "failed", reason: "PROCESS_INTERRUPTED", keepClaimedMessages: true });
    assert.equal(store.beginTaskContinuation({ taskId, windowId, sourceExecutionId: executionId }), null);
    assert.deepEqual(store.pendingBatch(windowId), {
      messageId: message, taskId: null, mobileSubmissionId: store.getMessage(message).submissionId,
    });
    assert.equal(store.getFailedReply(windowId, true), null);
  });
});

for (const first of ["手机", "桌面"]) {
  test(first + "正在生成时另一端发来短信，原执行不被抢占", { timeout: 15_000 }, async t => {
    const model = new GatedChatModel("先到的");
    const f = createFixtureWithModel(model);
    t.after(async () => { model.release.resolve(); await f.close(); });
    authorize(f);
    const { app, roleId, windowId } = f;
    const phone = () => {
      queueMobile(f, "手机");
      app.conversation.notifyMobileMessage(roleId, windowId);
    };
    const local = () => app.conversation.submitMessage(roleId, windowId, desktop("桌面"));
    const [send, next] = first === "手机" ? [phone, local] as const : [local, phone] as const;
    send();
    await model.started.promise;
    next();
    assert.equal(model.requests.length, 1);
    model.release.resolve();
    await app.conversation.waitForIdle(roleId);
    assert.equal(model.requests.length, 2);
    assert.deepEqual(executions(f), [first, first === "手机" ? "桌面" : "手机"].map(content =>
      ({ content, status: "completed", settled: 1 })));
  });
}

test("桌面失败维持原重试目标，手机单独答复，手机超时不重发也不妨碍桌面", async t => {
  const model = new ScriptedChatModel([
    () => { throw new ModelRequestFailedError("离线拒绝", { httpStatus: 400 }); },
    reply("手机回复。"), () => { throw new ModelRequestTimeoutError(1, "headers"); }, reply("桌面重试成功。"),
  ]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  authorize(f);
  const { app, roleId, windowId } = f;
  app.conversation.submitMessage(roleId, windowId, desktop("桌面"));
  await app.conversation.waitForIdle(roleId);
  const failed = () => app.services.messages.list(roleId, windowId, null, 20).failedReply;
  const target = failed();
  assert.ok(target);
  for (const text of ["手机", "超时"]) {
    queueMobile(f, text);
    app.conversation.notifyMobileMessage(roleId, windowId);
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(failed(), target);
    if (text === "手机") {
      const replyId = withStorage(f, ({ business }) =>
        business.db.prepare("SELECT message_id FROM messages WHERE sender='assistant' AND content=?")
          .pluck().get("手机回复。")) as string;
      assert.ok(replyId);
      assert.throws(() => app.conversation.regenerateLatestReply(roleId, windowId, replyId),
        { code: "LATEST_MESSAGE_REGENERATE_UNSUPPORTED" });
      await app.conversation.waitForIdle(roleId);
      assert.deepEqual(failed(), target);
      assert.equal(model.requests.length, 2);
    }
  }
  assert.equal(model.requests.length, 3);
  app.conversation.retryFailedReply(roleId, windowId, target.messageId, target.executionId);
  await app.conversation.waitForIdle(roleId);
  assert.equal(model.requests.length, 4);
  assert.equal(failed(), null);
  assert.deepEqual(executions(f), [
    { content: "桌面", status: "completed", settled: 1 },
    { content: "手机", status: "completed", settled: 1 },
    { content: "超时", status: "failed", settled: 1 },
  ]);
});

for (const state of ["未派发", "已派发", "已撤权"]) {
  test("手机短信重启恢复只重排仍获准且未派发的输入，" + state, async t => {
    const model = new ScriptedChatModel([reply("收到。"), reply("桌面收到。")]);
    const f = createFixtureWithModel(model);
    t.after(() => f.close());
    const { app, roleId, windowId } = f;
    if (state !== "已撤权") authorize(f);
    queueMobile(f, "手机");
    withStorage(f, ({ business }) => {
      const store = new ConversationStore(business.db, roleId);
      const { executionId } = store.beginExecution({ windowId })!.execution;
      if (state === "已派发") store.startModelCall({
        executionId, resourceId: business.listRoleBindings(roleId)[0]!.resourceId,
        modelName: "offline-chat", protocol: "openai-chat",
      });
      business.submitMessage(roleId, windowId, desktop("桌面"));
    });
    app.conversation.recoverOnStartup();
    await app.conversation.waitForIdle(roleId);
    app.conversation.recoverOnStartup();
    await app.conversation.waitForIdle(roleId);
    assert.equal(model.requests.length, state === "未派发" ? 2 : 1);
    if (state !== "未派发") {
      const hasFailedInput = model.requests[0]!.messages.some(m => m.role === "user" && m.content.trim() === "手机");
      assert.equal(hasFailedInput, false, "未结算成功的手机原话不得进入桌面模型历史");
    }
    assert.deepEqual(executions(f), [
      { content: "手机", status: state === "未派发" ? "completed" : "failed", settled: 1 },
      { content: "桌面", status: "completed", settled: 1 },
    ]);
  });
}
