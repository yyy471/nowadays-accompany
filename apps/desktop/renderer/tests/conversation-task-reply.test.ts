// DL-208：对话页的动态提问锚点筛选与答复提交体。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as target from "../src/conversation/session-types.ts";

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
