// DL-208：对话页的动态提问锚点筛选与答复提交体。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as target from "../src/conversation/session-types.ts";
import { handleStreamEvent } from "../src/conversation/session-events.ts";
import { conversationStreamTypes, isConversationStreamFrame } from "../../../backend/src/domain/conversation-stream.ts";

test("配置后续接已接收的答复，失败时不覆盖新草稿；首次提交失败仍能恢复纯附件", () => {
  const previous = { content: "上一条答复", submissionId: "s1", startCursor: 1, replyToMessageId: "question" };
  for (const message of [undefined, "连接中断"]) {
    const retry = target.sceneSubmissionError(previous.content, previous, message);
    assert.equal(retry.reason, "error");
    assert.equal(retry.message, message);
    assert.equal(retry.draft, undefined);
    assert.equal(target.sceneSubmissionError("新草稿", undefined, message).draft, "新草稿");
    assert.equal(target.sceneSubmissionError("", undefined, message).draft, "");
  }
});

test("直聊流使用后端判别字段，任务归档事件仅推进游标，不提前结束回复", () => {
  for (const type of conversationStreamTypes) assert.ok(isConversationStreamFrame({ streamEventId:1, type }));
  assert.ok(!isConversationStreamFrame({ streamEventId:1, type:"unknown" }));
  assert.ok(!isConversationStreamFrame({ streamEventId:-1, type:"message_completed" }));
  const current = target.createEmptyState();
  const pending = { ...target.pendingSubmission(), awaitingSubmission:false, executionId:"active" };
  current.pending = pending;
  const ctx = { state:{ current } } as target.SessionContext;
  let cursor = 0;
  for (const type of ["tool_backgrounded", "tool_result_saved", "task_cancelled"] as const) {
    handleStreamEvent(ctx, { type, streamEventId:++cursor, executionId:"active" });
    assert.equal(current.cursor, cursor);
    assert.equal(current.pending, pending);
  }
});

function tasksOf(entries: Array<Record<string, unknown>>): target.TaskReplyProjection[] {
  return entries as unknown as target.TaskReplyProjection[];
}

test("只收集当前窗口里字段完整的待回复锚点，并按消息去重", () => {
  const tasks = tasksOf([
    { awaitingReply: { windowId: "window-1", messageId: "message-1" } },
    { awaitingReply: { windowId: "window-1", messageId: "message-1" } },
    { awaitingReply: { windowId: "window-2", messageId: "message-2" } },
    { awaitingReply: { windowId: "window-1", messageId: "message-3" } },
    { awaitingReply: { windowId: "window-1" } },
    { awaitingReply: { messageId: "message-4" } },
    { awaitingReply: { windowId: "", messageId: "message-5" } },
    { awaitingReply: { windowId: "window-1", messageId: "" } },
    { awaitingReply: null },
    {},
  ]);
  assert.deepEqual(
    [...target.awaitingReplyIdsForWindow(tasks, "window-1")].sort(),
    ["message-1", "message-3"]
  );
  assert.deepEqual([...target.awaitingReplyIdsForWindow(tasks, "window-2")], ["message-2"]);
});

test("没有当前窗口时不凭任务列表伪造待回复", () => {
  const tasks = tasksOf([{ awaitingReply: { windowId: "window-1", messageId: "message-1" } }]);
  assert.equal(target.awaitingReplyIdsForWindow(tasks, null).size, 0);
  assert.equal(target.awaitingReplyIdsForWindow(tasks, "").size, 0);
  assert.equal(target.awaitingReplyIdsForWindow(undefined, "window-1").size, 0);
});

test("普通发送不带原提问，答复同一路径只追加 replyToMessageId", () => {
  const normal = target.submitMessageBody({ content: "随便说说", submissionId: "submission-1" });
  assert.deepEqual(normal, { content: "随便说说", submissionId: "submission-1", source: "nowadays" });
  assert.equal("replyToMessageId" in normal, false);

  const reply = target.submitMessageBody({ content: "按这个来", submissionId: "submission-2", replyToMessageId: "message-1" });
  assert.deepEqual(reply, { content: "按这个来", submissionId: "submission-2", source: "nowadays", replyToMessageId: "message-1" });

  const emptyTarget = target.submitMessageBody({ content: "按这个来", submissionId: "submission-3", replyToMessageId: null });
  assert.equal("replyToMessageId" in emptyTarget, false);
});

test("调用阶段仅更新当前执行，后续执行的旧事件不覆盖等待状态", () => {
  const current = target.createEmptyState();
  const pending = { ...target.pendingSubmission(), awaitingSubmission: false, executionId: "active" };
  current.pending = pending;
  const updates: Array<string | undefined> = [];
  const context = {
    state: { current },
    emit: () => updates.push(current.pending?.stage),
  } as unknown as target.SessionContext;
  handleStreamEvent(context, { type: "model_call_status", stage: "waiting", executionId: "active" });
  handleStreamEvent(context, { type: "model_call_status", stage: "connected", executionId: "other" });
  handleStreamEvent(context, { type: "model_call_status", stage: "connected", executionId: "active" });
  handleStreamEvent(context, { type: "tool_started", executionId: "active" });
  assert.deepEqual(updates, ["waiting", "connected", "tool"]);
});
