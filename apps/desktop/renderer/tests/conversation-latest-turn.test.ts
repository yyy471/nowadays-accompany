// DL-204 / DL-208：最新轮能力投影、只读边界与等待锚点丢失判定。
// 运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as target from "../src/conversation/latest-turn.ts";
import type { LatestTurnCapability } from "../src/conversation/api-types.ts";
import { ApiError } from "../src/api.ts";

const message = (
  messageId: string,
  sender: "user" | "assistant",
  sequence: number,
  status = "completed"
) => ({ messageId, sender, sequence, status, submissionId: null });

const capability = (overrides: Partial<LatestTurnCapability> = {}): LatestTurnCapability => ({
  windowId: "window-1",
  executionId: "execution-1",
  latestMessageId: "assistant-1",
  state: "writable",
  messageIds: ["user-1", "assistant-1"],
  deletedMessageIds: [],
  messages: [
    { messageId: "user-1", sender: "user", canEdit: true, canDelete: true, canRegenerate: false },
    { messageId: "assistant-1", sender: "assistant", canEdit: false, canDelete: true, canRegenerate: true }
  ],
  ...overrides
});

test("服务端能力保留逐条资格，主动分享/工具回复可由服务端关闭重生成", () => {
  const view = target.normalizeLatestTurn(capability({
    messages: [
      { messageId: "user-1", sender: "user", canEdit: true, canDelete: true, canRegenerate: false },
      { messageId: "assistant-1", sender: "assistant", canEdit: false, canDelete: true, canRegenerate: false }
    ]
  }));
  assert.ok(view);
  assert.equal(view.source, "server");
  assert.deepEqual(target.operationFor(view, "user-1"), { canEdit: true, canDelete: true, canRegenerate: false });
  assert.deepEqual(target.operationFor(view, "assistant-1"), { canEdit: false, canDelete: true, canRegenerate: false });
  assert.equal(target.operationFor(view, "older-1"), null);
});

test("字段不完整的能力不可信，解析为空", () => {
  assert.equal(target.normalizeLatestTurn(undefined), null);
  assert.equal(target.normalizeLatestTurn(null), null);
  assert.equal(target.normalizeLatestTurn({ ...capability(), messages: undefined as never }), null);
  assert.equal(target.normalizeLatestTurn({ ...capability(), latestMessageId: "" }), null);
});

test("同轮连续发送的多条用户消息与后续助手回复归入最后一轮，历史轮只读", () => {
  const messages = [
    message("user-old", "user", 1),
    message("assistant-old", "assistant", 2),
    message("user-1", "user", 3),
    message("user-2", "user", 4),
    message("assistant-new", "assistant", 5)
  ];
  assert.deepEqual(
    target.latestRoundMessages(messages).map(item => item.messageId),
    ["user-1", "user-2", "assistant-new"]
  );
  const derived = target.deriveLatestTurn(messages, false);
  assert.ok(derived);
  assert.equal(derived.messageIds.has("user-old"), false);
  assert.equal(derived.messageIds.has("user-1"), true);
  assert.equal(derived.messageIds.has("user-2"), true);
  assert.equal(derived.messageIds.has("assistant-new"), true);
  assert.deepEqual(target.operationFor(derived, "user-1"), { canEdit: true, canDelete: true, canRegenerate: false });
  assert.deepEqual(target.operationFor(derived, "assistant-new"), { canEdit: false, canDelete: true, canRegenerate: true });
  assert.equal(target.operationFor(derived, "assistant-old"), null);
});

test("没有用户消息时只取末尾助手回复；处理中关闭所有操作", () => {
  const messages = [
    message("assistant-old", "assistant", 1),
    message("assistant-story", "assistant", 2)
  ];
  // 连续助手回复可能来自不同轮（故事续写/主动回复），兜底不把它们并成一轮。
  assert.deepEqual(target.latestRoundMessages(messages).map(item => item.messageId), ["assistant-story"]);
  const idle = target.deriveLatestTurn(messages, false);
  // 旧服务端无法区分「删空用户消息」与主动分享，最后一轮无用户消息时不猜可重生成。
  assert.deepEqual(target.operationFor(idle, "assistant-story"), { canEdit: false, canDelete: true, canRegenerate: false });
  const busy = target.deriveLatestTurn(messages, true);
  assert.ok(busy);
  assert.equal(busy.state, "in_progress");
  assert.deepEqual(target.operationFor(busy, "assistant-story"), { canEdit: false, canDelete: false, canRegenerate: false });
});

test("删掉本轮用户消息后兜底不会跨过助手回复开放上一轮用户消息", () => {
  // 模拟 user-1 已被软删除：本地只剩两条助手回复。
  const messages = [
    message("assistant-old", "assistant", 2),
    message("assistant-current", "assistant", 4)
  ];
  const derived = target.deriveLatestTurn(messages, false);
  assert.equal(derived?.messageIds.has("assistant-current"), true);
  assert.equal(derived?.messageIds.size, 1);
  assert.deepEqual(target.operationFor(derived, "assistant-current"), { canEdit: false, canDelete: true, canRegenerate: false });
});

test("发送新消息后服务端能力过期时退回本地推导，不误开放上一轮", () => {
  const stale = capability();
  const withNewUser = [
    message("user-1", "user", 1),
    message("assistant-1", "assistant", 2),
    message("user-2", "user", 3)
  ];
  const view = target.resolveLatestTurn(stale, withNewUser, true);
  assert.ok(view);
  assert.equal(view.source, "derived");
  assert.equal(view.messageIds.has("assistant-1"), false);
  assert.equal(view.messageIds.has("user-2"), true);
  assert.equal(view.state, "in_progress");
});

test("capability 覆盖最新消息时以服务端为准，并按本地在途状态关闭操作", () => {
  const messages = [message("user-1", "user", 1), message("assistant-1", "assistant", 2)];
  const idle = target.resolveLatestTurn(capability(), messages, false);
  assert.equal(idle?.source, "server");
  assert.deepEqual(target.operationFor(idle, "assistant-1"), { canEdit: false, canDelete: true, canRegenerate: true });
  const busy = target.resolveLatestTurn(capability(), messages, true);
  assert.equal(busy?.state, "in_progress");
  assert.deepEqual(target.operationFor(busy, "assistant-1"), { canEdit: false, canDelete: false, canRegenerate: false });
});

test("删空末轮后仍停留在该轮，不回退授权上一轮", () => {
  const empty = capability({
    messageIds: [],
    deletedMessageIds: ["user-1", "assistant-1"],
    latestMessageId: "assistant-1",
    messages: []
  });
  const older = [message("user-old", "user", 1), message("assistant-old", "assistant", 2)];
  const view = target.resolveLatestTurn(empty, older, false);
  assert.ok(view);
  assert.equal(view.source, "server");
  assert.equal(view.messageIds.size, 0);
  assert.equal(view.deletedMessageIds.has("assistant-1"), true);
  assert.equal(target.operationFor(view, "assistant-old"), null);
});

test("编辑/删除后的紧凑轮次快照保留已知资格并关闭新消息的猜测", () => {
  const previous = target.normalizeLatestTurn(capability());
  const messages = [message("user-1", "user", 1), message("assistant-1", "assistant", 2), message("user-2", "user", 3)];
  const next = target.applyLatestRoundSnapshot(previous, {
    roleId: "role-1",
    windowId: "window-1",
    executionId: "execution-1",
    latestMessageId: "user-2",
    state: "writable",
    messageIds: ["user-1", "assistant-1", "user-2"],
    deletedMessageIds: []
  }, messages);
  assert.ok(next);
  assert.deepEqual(target.operationFor(next, "assistant-1"), { canEdit: false, canDelete: true, canRegenerate: true });
  assert.deepEqual(target.operationFor(next, "user-2"), { canEdit: true, canDelete: true, canRegenerate: false });
});

test("DL-208 等待锚点消失区分本页提交与另一处结算", () => {
  const awaiting = new Set(["message-1", "message-2"]);
  assert.equal(target.replyTargetLoss(null, awaiting, new Set()), "none");
  assert.equal(target.replyTargetLoss("message-1", awaiting, new Set()), "none");
  assert.equal(target.replyTargetLoss("message-1", new Set(["message-2"]), new Set(["message-1"])), "ours");
  assert.equal(target.replyTargetLoss("message-1", new Set(["message-2"]), new Set()), "external");
});

test("DL-204 错误码转为可读提示", () => {
  assert.match(
    target.latestTurnErrorText(new ApiError("x", 409, "LATEST_MESSAGE_ROUND_IN_PROGRESS")),
    /处理中/
  );
  assert.match(
    target.latestTurnErrorText(new ApiError("x", 409, "LATEST_MESSAGE_REGENERATE_UNSUPPORTED")),
    /主动分享/
  );
  assert.match(
    target.latestTurnErrorText(new ApiError("x", 409, "LATEST_MESSAGE_REGENERATE_NO_USER")),
    /没有用户消息/
  );
});
