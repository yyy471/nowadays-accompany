import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import {
  MessageNotFoundError,
  MessageSegmentNotFoundError,
} from "../../src/domain/errors.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LatestMessageOperations } from "../../src/storage/conversation/latest-message-operations.js";

interface Fixture {
  root: string;
  roleId: string;
  windowId: string;
  storage: RoleStorage;
  store: ConversationStore;
  ops: LatestMessageOperations;
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-dl204-reads-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  const created = storage.business.createRoleRecord({
    roleId,
    displayName: "软删可见性角色",
    definitionText: "用于验证软删消息在读取路径中的可见性。",
    definitionPayload: {},
    initialState: {},
  });
  return {
    root,
    roleId,
    windowId: created.window.windowId,
    storage,
    store: new ConversationStore(storage.business.db, roleId),
    ops: new LatestMessageOperations(storage.business.db, roleId),
  };
}

function cleanup(fixture: Fixture): void {
  fixture.storage.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

function submit(fixture: Fixture, content: string): string {
  return fixture.storage.business.submitMessage(
    fixture.roleId,
    fixture.windowId,
    {
      content,
      submissionId: randomUUID(),
      sourcePlatform: "test",
    },
  ).message.messageId;
}

/** 走真实提交、领取、流式占位与提交链路，得到同一执行的用户消息与助手回复。 */
function runRound(
  fixture: Fixture,
  contents: string[],
  reply: string,
): { messageIds: string[]; executionId: string; replyMessageId: string } {
  const messageIds = contents.map((content) => submit(fixture, content));
  const begun = fixture.store.beginExecution({ windowId: fixture.windowId });
  if (begun === null) {
    throw new Error("fixture: expected execution to start");
  }
  fixture.store.appendMessageDelta({
    executionId: begun.execution.executionId,
    windowId: fixture.windowId,
    text: reply,
    fullText: reply,
  });
  const committed = fixture.store.commitConversation({
    executionId: begun.execution.executionId,
    content: reply,
    statePatch: {},
  });
  return {
    messageIds,
    executionId: begun.execution.executionId,
    replyMessageId: committed.replyMessage.messageId,
  };
}

function softDelete(fixture: Fixture, messageId: string): void {
  fixture.ops.softDeleteLatestMessage({ messageId });
}

function rawSequence(fixture: Fixture, messageId: string): number {
  return (
    fixture.storage.business.db
      .prepare("SELECT sequence FROM messages WHERE message_id = ?")
      .get(messageId) as { sequence: number }
  ).sequence;
}

test("page detail and segment reads hide tombstones while technical reads keep the row", () => {
  const fixture = createFixture();
  try {
    const round = runRound(
      fixture,
      ["第一句用户文字", "第二句用户文字"],
      "今天天气很好。\n我们去散步吧。",
    );
    const firstUser = round.messageIds[0]!;
    const secondUser = round.messageIds[1]!;
    const segments = fixture.store.listMessageSegments(round.replyMessageId);
    assert.ok(segments.length >= 2);
    const firstSegment = segments[0]!;

    softDelete(fixture, firstUser);

    // 页面列表与详情不再显示已删消息，但按编号读取的内部技术路径仍可拿到证据行。
    assert.deepEqual(
      fixture.store.listRecentMessages(fixture.windowId, 20).map((m) => m.messageId),
      [secondUser, round.replyMessageId],
    );
    assert.throws(
      () => fixture.store.getMessageDetail(fixture.windowId, firstUser),
      MessageNotFoundError,
    );
    assert.equal(fixture.store.getMessage(firstUser).messageId, firstUser);

    assert.ok(
      !fixture.store
        .listRecentContextBefore(fixture.windowId, round.replyMessageId, 4)
        .some((turn) => turn.content === "第一句用户文字"),
    );

    softDelete(fixture, round.replyMessageId);
    assert.deepEqual(fixture.store.listMessageSegments(round.replyMessageId), []);
    assert.throws(
      () => fixture.store.getSegment(fixture.windowId, firstSegment.segmentId),
      MessageSegmentNotFoundError,
    );
    assert.throws(
      () => fixture.store.getMessageDetail(fixture.windowId, round.replyMessageId),
      MessageNotFoundError,
    );
    assert.deepEqual(
      fixture.store.listMessageSegmentsForMessages(fixture.windowId, [
        round.replyMessageId,
        secondUser,
      ]),
      [],
    );

    // 证据／内部恢复口径仍按编号读取原始行。
    assert.equal(
      fixture.store.getMessage(round.replyMessageId).messageId,
      round.replyMessageId,
    );
    assert.ok(
      fixture.store
        .getExecutionDetail(round.executionId)
        .triggerMessages.some((message) => message.messageId === firstUser),
    );
  } finally {
    cleanup(fixture);
  }
});

test("failed latest-round tombstones stop retry, pending listing and claiming", () => {
  const fixture = createFixture();
  try {
    const userId = submit(fixture, "会失败的消息");
    const begun = fixture.store.beginExecution({ windowId: fixture.windowId });
    if (begun === null) {
      throw new Error("fixture: expected execution to start");
    }
    fixture.store.interruptExecution({
      executionId: begun.execution.executionId,
      partialText: "",
      status: "failed",
      reason: "MODEL_FAILED",
      errorCode: "MODEL_FAILED",
    });

    assert.equal(fixture.store.getFailedReply(fixture.windowId)?.messageId, userId);
    assert.deepEqual(
      fixture.store.listPendingWindows().map((window) => window.windowId),
      [fixture.windowId],
    );
    assert.deepEqual(
      fixture.store.listClaimedMessages(begun.execution.executionId),
      [],
    );

    softDelete(fixture, userId);

    assert.equal(fixture.store.getFailedReply(fixture.windowId), null);
    assert.deepEqual(fixture.store.listPendingWindows(), []);
    assert.equal(fixture.store.beginExecution({ windowId: fixture.windowId }), null);
  } finally {
    cleanup(fixture);
  }
});

test("claim recovery read excludes a tombstone even if a claimed row is marked deleted", () => {
  const fixture = createFixture();
  try {
    const userId = submit(fixture, "已领取消息");
    const begun = fixture.store.beginExecution({ windowId: fixture.windowId });
    if (begun === null) {
      throw new Error("fixture: expected execution to start");
    }
    assert.equal(
      fixture.store.listClaimedMessages(begun.execution.executionId).length,
      1,
    );

    // 正常操作不会删除在途领取的消息；这里直接落 tombstone 验证恢复读取的防御性过滤。
    fixture.storage.business.db
      .prepare(
        "UPDATE messages SET deleted_at = ?, updated_at = ? WHERE message_id = ?",
      )
      .run("2030-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z", userId);

    assert.deepEqual(
      fixture.store.listClaimedMessages(begun.execution.executionId),
      [],
    );
    assert.throws(
      () => fixture.store.getMessageDetail(fixture.windowId, userId),
      MessageNotFoundError,
    );
  } finally {
    cleanup(fixture);
  }
});

test("sequence allocation advances past tombstones instead of reusing them", () => {
  const fixture = createFixture();
  try {
    const first = runRound(fixture, ["第一轮用户"], "第一轮回复。");
    softDelete(fixture, first.messageIds[0]!);
    softDelete(fixture, first.replyMessageId);

    const second = runRound(fixture, ["第二轮用户"], "第二轮回复。");
    const secondUserSequence = rawSequence(fixture, second.messageIds[0]!);
    const secondReplySequence = rawSequence(fixture, second.replyMessageId);
    assert.ok(secondUserSequence > rawSequence(fixture, first.replyMessageId));
    assert.ok(secondReplySequence > secondUserSequence);

    assert.deepEqual(
      fixture.store.listRecentMessages(fixture.windowId, 20).map((m) => m.messageId),
      [second.messageIds[0], second.replyMessageId],
    );
  } finally {
    cleanup(fixture);
  }
});

test("committed execution gap recovery skips a soft-deleted assistant reply", () => {
  const fixture = createFixture();
  try {
    const round = runRound(fixture, ["任务轮用户"], "任务轮回复。");
    const task = fixture.storage.business.createTask({
      roleId: fixture.roleId,
      goal: "恢复缺口的软删可见性验证",
    });
    fixture.storage.business.db
      .prepare(
        `INSERT INTO execution_tasks (execution_id, task_id, relation, created_at)
         VALUES (?, ?, 'initiates', ?)`,
      )
      .run(round.executionId, task.taskId, "2030-01-01T00:00:00.000Z");

    const gaps = fixture.store.listCommittedExecutionGaps();
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0]?.replyMessageId, round.replyMessageId);

    softDelete(fixture, round.replyMessageId);
    assert.deepEqual(fixture.store.listCommittedExecutionGaps(), []);
  } finally {
    cleanup(fixture);
  }
});
