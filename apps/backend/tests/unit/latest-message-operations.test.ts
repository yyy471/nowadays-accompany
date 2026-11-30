import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import {
  LATEST_MESSAGE_ERROR_CODES,
  LatestMessageOperations,
} from "../../src/storage/conversation/latest-message-operations.js";

interface Fixture {
  root: string;
  roleId: string;
  windowId: string;
  storage: RoleStorage;
  store: ConversationStore;
  ops: LatestMessageOperations;
}

interface RawMessageRow {
  message_id: string;
  sequence: number;
  submission_id: string | null;
  submission_hash: string | null;
  status: string;
  deleted_at: string | null;
  updated_at: string;
  content: string;
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-dl204-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  const created = storage.business.createRoleRecord({
    roleId,
    displayName: "末轮操作角色",
    definitionText: "用于验证最后一轮消息操作。",
    definitionPayload: {},
    initialState: {},
  });
  const store = new ConversationStore(storage.business.db, roleId);
  return {
    root,
    roleId,
    windowId: created.window.windowId,
    storage,
    store,
    ops: new LatestMessageOperations(storage.business.db, roleId),
  };
}

function cleanup(fixture: Fixture): void {
  fixture.storage.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

function rawMessage(fixture: Fixture, messageId: string): RawMessageRow {
  return fixture.storage.business.db
    .prepare(
      `SELECT message_id, sequence, submission_id, submission_hash, status,
              deleted_at, updated_at, content
         FROM messages WHERE message_id = ?`,
    )
    .get(messageId) as RawMessageRow;
}

function evidenceCount(fixture: Fixture): number {
  return (
    fixture.storage.business.db
      .prepare("SELECT COUNT(*) AS count FROM evidence_records WHERE role_id = ?")
      .get(fixture.roleId) as { count: number }
  ).count;
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof Error && (error as { code?: string }).code === code;
}

function submit(
  fixture: Fixture,
  content: string,
  windowId = fixture.windowId,
): string {
  return fixture.storage.business.submitMessage(fixture.roleId, windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "test",
  }).message.messageId;
}

/** 走真实提交、领取、流式占位与提交链路，得到同一执行的用户消息与助手回复。 */
function runUserRound(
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

/** 走真实故事续写意图与执行链路；该轮没有用户消息，也不伪造用户。 */
function runStoryRound(
  fixture: Fixture,
  reply: string,
): { executionId: string; replyMessageId: string } {
  fixture.storage.business.updateWindowSettings({
    roleId: fixture.roleId,
    windowId: fixture.windowId,
    dialogueMode: "story",
  });
  const created = fixture.store.createStoryContinueIntent({
    windowId: fixture.windowId,
    submissionId: randomUUID(),
  });
  const begun = fixture.store.beginStoryContinuation({
    intentId: created.intent.intentId,
  });
  if (begun === null) {
    throw new Error("fixture: expected story continuation to start");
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
    executionId: begun.execution.executionId,
    replyMessageId: committed.replyMessage.messageId,
  };
}

test("edits each user message of the latest merged round and preserves submission identity", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["第一句", "第二句"], "角色的回复");
    const firstId = round.messageIds[0]!;
    const secondId = round.messageIds[1]!;
    const beforeEvidence = evidenceCount(fixture);
    const firstBefore = rawMessage(fixture, firstId);

    const resolved = fixture.ops.resolveLatestRound(firstId);
    assert.equal(resolved.state, "writable");
    assert.equal(resolved.isLatestRound, true);
    assert.equal(resolved.targetExecutionId, round.executionId);
    assert.equal(resolved.latestExecutionId, round.executionId);
    assert.deepEqual(
      resolved.roundMessages.map((message) => message.messageId),
      [firstId, secondId, round.replyMessageId],
    );

    const edited = fixture.ops.editLatestUserMessage({
      messageId: firstId,
      content: "改过的第一句",
      now: "2030-01-01T00:00:00.000Z",
    });
    assert.equal(edited.previousContent, "第一句");
    assert.equal(edited.message.content, "改过的第一句");
    assert.equal(edited.message.sequence, firstBefore.sequence);
    assert.equal(edited.message.submissionId, firstBefore.submission_id);
    const firstAfter = rawMessage(fixture, firstId);
    assert.equal(firstAfter.submission_id, firstBefore.submission_id);
    assert.equal(firstAfter.submission_hash, firstBefore.submission_hash);
    assert.equal(firstAfter.sequence, firstBefore.sequence);
    assert.equal(firstAfter.status, firstBefore.status);
    assert.equal(firstAfter.deleted_at, null);
    assert.equal(firstAfter.updated_at, "2030-01-01T00:00:00.000Z");

    const second = fixture.ops.editLatestUserMessage({
      messageId: secondId,
      content: "改过的第二句",
    });
    assert.equal(second.message.content, "改过的第二句");
    assert.equal(rawMessage(fixture, round.replyMessageId).content, "角色的回复");
    assert.equal(evidenceCount(fixture), beforeEvidence);

    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: round.replyMessageId,
          content: "不能编辑助手",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.NOT_USER_MESSAGE),
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: firstId,
          content: "   ",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.CONTENT_REQUIRED),
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: firstId,
          content: "错窗",
          windowId: randomUUID(),
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.WINDOW_MISMATCH),
    );
  } finally {
    cleanup(fixture);
  }
});

test("soft deletes messages independently and keeps tombstones in latest-round resolution", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["第一句", "第二句"], "角色的回复");
    const firstId = round.messageIds[0]!;
    const secondId = round.messageIds[1]!;
    const beforeEvidence = evidenceCount(fixture);
    const firstBefore = rawMessage(fixture, firstId);

    const deleted = fixture.ops.softDeleteLatestMessage({
      messageId: firstId,
      now: "2030-02-01T00:00:00.000Z",
    });
    assert.equal(deleted.alreadyDeleted, false);
    assert.equal(deleted.message.deletedAt, "2030-02-01T00:00:00.000Z");
    const firstAfter = rawMessage(fixture, firstId);
    assert.equal(firstAfter.sequence, firstBefore.sequence);
    assert.equal(firstAfter.submission_id, firstBefore.submission_id);
    assert.equal(firstAfter.submission_hash, firstBefore.submission_hash);
    assert.equal(firstAfter.status, firstBefore.status);
    assert.equal(rawMessage(fixture, secondId).deleted_at, null);
    assert.equal(rawMessage(fixture, round.replyMessageId).deleted_at, null);

    const resolved = fixture.ops.resolveLatestRound(secondId);
    assert.equal(resolved.state, "writable");
    assert.deepEqual(
      resolved.roundMessages.map((message) => message.messageId),
      [firstId, secondId, round.replyMessageId],
    );
    assert.equal(
      resolved.roundMessages[0]?.deletedAt,
      "2030-02-01T00:00:00.000Z",
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: firstId,
          content: "已删除后不能编辑",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.MESSAGE_DELETED),
    );

    const again = fixture.ops.softDeleteLatestMessage({
      messageId: firstId,
      now: "2031-02-01T00:00:00.000Z",
    });
    assert.equal(again.alreadyDeleted, true);
    assert.equal(again.message.deletedAt, "2030-02-01T00:00:00.000Z");

    const deleteReply = fixture.ops.softDeleteLatestMessage({
      messageId: round.replyMessageId,
    });
    assert.equal(deleteReply.alreadyDeleted, false);
    const userEdit = fixture.ops.editLatestUserMessage({
      messageId: secondId,
      content: "回复删掉后仍可编辑用户消息",
    });
    assert.equal(userEdit.message.content, "回复删掉后仍可编辑用户消息");

    fixture.ops.softDeleteLatestMessage({ messageId: firstId });
    fixture.ops.softDeleteLatestMessage({ messageId: secondId });
    const windowRound = fixture.ops.latestRoundForWindow(fixture.windowId);
    assert.ok(windowRound);
    assert.equal(windowRound.executionId, round.executionId);
    assert.equal(windowRound.latestMessageId, round.replyMessageId);
    assert.equal(windowRound.messages.length, 3);
    assert.ok(windowRound.messages.every((message) => message.deletedAt !== null));
    assert.equal(evidenceCount(fixture), beforeEvidence);
  } finally {
    cleanup(fixture);
  }
});

test("a deleted latest round never authorizes the previous round and a new accepted round locks the old one", () => {
  const fixture = createFixture();
  try {
    const oldRound = runUserRound(fixture, ["旧轮"], "旧回复");
    const newRound = runUserRound(fixture, ["新轮"], "新回复");
    const oldUserId = oldRound.messageIds[0]!;
    const newUserId = newRound.messageIds[0]!;

    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: oldUserId,
          content: "旧轮不能改",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );

    fixture.ops.softDeleteLatestMessage({ messageId: newUserId });
    fixture.ops.softDeleteLatestMessage({ messageId: newRound.replyMessageId });
    const windowRound = fixture.ops.latestRoundForWindow(fixture.windowId);
    assert.ok(windowRound);
    assert.equal(windowRound.executionId, newRound.executionId);
    assert.ok(windowRound.messages.every((message) => message.deletedAt !== null));

    // 删光末轮后仍停在原轮，上一轮继续只读。
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: oldUserId,
          content: "仍然不能改旧轮",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: newUserId,
          content: "tombstone 不能编辑",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.MESSAGE_DELETED),
    );

    // 新一轮真实用户消息刚被接受、尚未执行时，上一轮立即失效。
    const pending = submit(fixture, "刚发的新一轮");
    const pendingSecond = submit(fixture, "同一轮又发一条");
    const pendingRound = fixture.ops.resolveLatestRound(pendingSecond);
    assert.equal(pendingRound.latestExecutionId, null);
    assert.equal(pendingRound.state, "in_progress");
    assert.equal(
      fixture.ops.resolveLatestRound(pending).state,
      "in_progress",
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: newUserId,
          content: "已不是最后一轮",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: pending,
          content: "尚未执行不能改",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.ROUND_IN_PROGRESS),
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: pendingSecond,
          content: "尚未执行也不能改",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.ROUND_IN_PROGRESS),
    );

    const begun = fixture.store.beginExecution({ windowId: fixture.windowId });
    if (begun === null) {
      throw new Error("fixture: expected execution to start");
    }
    fixture.store.appendMessageDelta({
      executionId: begun.execution.executionId,
      windowId: fixture.windowId,
      text: "新新回复",
      fullText: "新新回复",
    });
    fixture.store.commitConversation({
      executionId: begun.execution.executionId,
      content: "新新回复",
      statePatch: {},
    });
    const edited = fixture.ops.editLatestUserMessage({
      messageId: pending,
      content: "执行完成后可编辑",
    });
    assert.equal(edited.message.content, "执行完成后可编辑");
    assert.deepEqual(
      edited.round.roundMessages
        .slice(0, 2)
        .map((message) => message.messageId),
      [pending, pendingSecond],
    );
    assert.equal(edited.round.roundMessages.length, 3);
    const editedSecond = fixture.ops.editLatestUserMessage({
      messageId: pendingSecond,
      content: "同轮第二条也可单独编辑",
    });
    assert.equal(editedSecond.message.content, "同轮第二条也可单独编辑");
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: oldUserId,
          content: "历史轮始终只读",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );
  } finally {
    cleanup(fixture);
  }
});

test("rejects the latest round while execution or generation is still in flight", () => {
  const fixture = createFixture();
  try {
    const first = runUserRound(fixture, ["第一轮"], "第一回复");
    const pending = submit(fixture, "第二轮");
    const begun = fixture.store.beginExecution({ windowId: fixture.windowId });
    if (begun === null) {
      throw new Error("fixture: expected execution to start");
    }
    fixture.store.appendMessageDelta({
      executionId: begun.execution.executionId,
      windowId: fixture.windowId,
      text: "正在生成",
      fullText: "正在生成",
    });

    const inFlight = fixture.ops.latestRoundForWindow(fixture.windowId);
    assert.ok(inFlight);
    assert.equal(inFlight.state, "in_progress");
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: pending,
          content: "生成中不能改",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.ROUND_IN_PROGRESS),
    );
    assert.throws(
      () =>
        fixture.ops.softDeleteLatestMessage({ messageId: pending }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.ROUND_IN_PROGRESS),
    );
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: first.messageIds[0]!,
          content: "旧轮也不能改",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );

    fixture.store.commitConversation({
      executionId: begun.execution.executionId,
      content: "生成完成",
      statePatch: {},
    });
    const edited = fixture.ops.editLatestUserMessage({
      messageId: pending,
      content: "完成后可编辑",
    });
    assert.equal(edited.message.content, "完成后可编辑");
  } finally {
    cleanup(fixture);
  }
});

test("story auto-continue is a real assistant-only latest round without fabricated users", () => {
  const fixture = createFixture();
  try {
    const userRound = runUserRound(fixture, ["故事开始前"], "角色回复");
    const storyRound = runStoryRound(fixture, "故事自动续写的一段");
    const execution = fixture.storage.business.db
      .prepare(
        "SELECT story_intent_id, trigger_message_id FROM executions WHERE execution_id = ?",
      )
      .get(storyRound.executionId) as {
      story_intent_id: string | null;
      trigger_message_id: string | null;
    };
    assert.ok(execution.story_intent_id);
    assert.equal(execution.trigger_message_id, null);
    const storyUsers = fixture.storage.business.db
      .prepare(
        `SELECT COUNT(*) AS count FROM messages
          WHERE window_id = ? AND sender = 'user'
            AND (execution_id = ? OR claimed_by_execution_id = ? OR processed_by_execution_id = ?)`,
      )
      .get(
        fixture.windowId,
        storyRound.executionId,
        storyRound.executionId,
        storyRound.executionId,
      ) as { count: number };
    assert.equal(storyUsers.count, 0);

    const resolved = fixture.ops.resolveLatestRound(storyRound.replyMessageId);
    assert.equal(resolved.state, "writable");
    assert.equal(resolved.roundMessages.length, 1);
    assert.equal(resolved.roundMessages[0]?.sender, "assistant");
    assert.equal(resolved.roundMessages[0]?.messageId, storyRound.replyMessageId);

    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: userRound.messageIds[0]!,
          content: "故事续写后上一轮只读",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );

    fixture.ops.softDeleteLatestMessage({
      messageId: storyRound.replyMessageId,
    });
    assert.throws(
      () =>
        fixture.ops.editLatestUserMessage({
          messageId: userRound.messageIds[0]!,
          content: "删光故事轮也不回退",
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );
    const windowRound = fixture.ops.latestRoundForWindow(fixture.windowId);
    assert.ok(windowRound);
    assert.equal(windowRound.executionId, storyRound.executionId);
    assert.ok(windowRound.messages.every((message) => message.deletedAt !== null));
  } finally {
    cleanup(fixture);
  }
});

test("refuses messages outside the role's direct chat windows", () => {
  const fixture = createFixture();
  try {
    const autonomyWindow = fixture.storage.business.getOrCreateWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays-autonomy",
    });
    const autonomyMessage = submit(fixture, "内部活动", autonomyWindow.windowId);
    assert.throws(
      () => fixture.ops.resolveLatestRound(autonomyMessage),
      hasCode(LATEST_MESSAGE_ERROR_CODES.WINDOW_NOT_DIRECT),
    );
    assert.throws(
      () => fixture.ops.softDeleteLatestMessage({ messageId: autonomyMessage }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.WINDOW_NOT_DIRECT),
    );

    const otherRoleId = randomUUID();
    const otherRole = fixture.storage.business.createRoleRecord({
      roleId: otherRoleId,
      displayName: "其他角色",
      definitionText: "",
      definitionPayload: {},
      initialState: {},
    });
    const otherMessage = fixture.storage.business.submitMessage(
      otherRoleId,
      otherRole.window.windowId,
      {
        content: "别的角色的消息",
        submissionId: randomUUID(),
        sourcePlatform: "test",
      },
    ).message.messageId;
    assert.throws(
      () => fixture.ops.resolveLatestRound(otherMessage),
      hasCode(LATEST_MESSAGE_ERROR_CODES.NOT_FOUND),
    );

    const secondWindow = fixture.storage.business.createWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays",
    });
    const secondWindowMessage = submit(
      fixture,
      "第二个直接窗口的待执行消息",
      secondWindow.windowId,
    );
    const mainRound = runUserRound(fixture, ["主窗口"], "主窗口回复");

    assert.equal(
      fixture.ops.resolveLatestRound(mainRound.messageIds[0]!).state,
      "writable",
    );
    assert.equal(
      fixture.ops.resolveLatestRound(secondWindowMessage).state,
      "in_progress",
    );
    assert.throws(
      () =>
        fixture.ops.resolveLatestRound(
          mainRound.messageIds[0]!,
          secondWindow.windowId,
        ),
      hasCode(LATEST_MESSAGE_ERROR_CODES.WINDOW_MISMATCH),
    );
  } finally {
    cleanup(fixture);
  }
});

function messageCount(fixture: Fixture): number {
  return (
    fixture.storage.business.db
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE window_id = ?")
      .get(fixture.windowId) as { count: number }
  ).count;
}

test("regeneration reuses the retained user messages without creating a new user bubble", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["第一句", "第二句"], "角色的回复");
    const firstId = round.messageIds[0]!;
    const secondId = round.messageIds[1]!;
    fixture.ops.editLatestUserMessage({
      messageId: firstId,
      content: "编辑后的第一句",
    });
    // 用户先删掉 AI 回复，仍可从本轮用户消息触发重新生成。
    fixture.ops.softDeleteLatestMessage({ messageId: round.replyMessageId });
    const beforeCount = messageCount(fixture);

    const prepared = fixture.ops.prepareRegenerateLatestRound({
      messageId: secondId,
      now: "2030-03-01T00:00:00.000Z",
    });
    assert.equal(prepared.previousExecutionId, round.executionId);
    assert.deepEqual(prepared.userMessageIds, [firstId, secondId]);
    assert.equal(messageCount(fixture), beforeCount);

    const first = rawMessage(fixture, firstId);
    assert.equal(first.content, "编辑后的第一句");
    assert.equal(first.status, "received");
    assert.equal(first.deleted_at, null);
    assert.deepEqual(
      fixture.storage.business.db
        .prepare(
          "SELECT processed_by_execution_id, claimed_by_execution_id, execution_id FROM messages WHERE message_id = ?",
        )
        .get(firstId),
      {
        processed_by_execution_id: null,
        claimed_by_execution_id: null,
        execution_id: round.executionId,
      },
    );

    const marker = fixture.ops.findPendingRegeneration(fixture.windowId);
    assert.ok(marker);
    assert.equal(marker.previousExecutionId, round.executionId);
    assert.equal(marker.replyMessageId, round.replyMessageId);
    assert.equal(marker.alreadyDeleted, true);
    assert.deepEqual(
      fixture.store
        .listPendingWindows()
        .map((window) => window.windowId),
      [fixture.windowId],
    );

    // 原回复已被用户删除，开始时不再收起、失败也不会复活。
    assert.equal(
      fixture.ops.markRegenerationStarted(
        fixture.windowId,
        round.executionId,
        "2030-03-01T00:00:01.000Z",
      ),
      false,
    );
    fixture.ops.finalizeRegeneration(
      fixture.windowId,
      round.executionId,
      false,
      "2030-03-01T00:00:02.000Z",
    );
    const restoredFirst = rawMessage(fixture, firstId);
    assert.equal(restoredFirst.status, "received");
    assert.notEqual(
      rawMessage(fixture, round.replyMessageId).deleted_at,
      null,
    );
  } finally {
    cleanup(fixture);
  }
});

test("a regenerated reply is retired only on success and restored on failure", () => {
  const success = createFixture();
  try {
    const round = runUserRound(success, ["重新生成的输入"], "旧回复");
    const prepared = success.ops.prepareRegenerateLatestRound({
      messageId: round.replyMessageId,
    });
    assert.equal(prepared.previousExecutionId, round.executionId);
    const hidden = success.ops.markRegenerationStarted(
      success.windowId,
      round.executionId,
      "2030-04-01T00:00:00.000Z",
    );
    assert.equal(hidden, true);
    const hiddenReply = rawMessage(success, round.replyMessageId);
    assert.equal(hiddenReply.deleted_at, "2030-04-01T00:00:00.000Z");
    assert.equal(hiddenReply.status, "regenerating");

    success.ops.finalizeRegeneration(
      success.windowId,
      round.executionId,
      true,
      "2030-04-01T00:00:01.000Z",
    );
    const retired = rawMessage(success, round.replyMessageId);
    assert.equal(retired.deleted_at, "2030-04-01T00:00:00.000Z");
    assert.equal(retired.status, "completed");
    assert.equal(rawMessage(success, round.messageIds[0]!).status, "received");
  } finally {
    cleanup(success);
  }

  const failure = createFixture();
  try {
    const round = runUserRound(failure, ["重新生成的输入"], "旧回复");
    failure.ops.prepareRegenerateLatestRound({
      messageId: round.messageIds[0]!,
    });
    failure.ops.markRegenerationStarted(
      failure.windowId,
      round.executionId,
      "2030-05-01T00:00:00.000Z",
    );
    assert.notEqual(rawMessage(failure, round.replyMessageId).deleted_at, null);

    failure.ops.finalizeRegeneration(
      failure.windowId,
      round.executionId,
      false,
      "2030-05-01T00:00:01.000Z",
    );
    const restored = rawMessage(failure, round.replyMessageId);
    assert.equal(restored.deleted_at, null);
    assert.equal(restored.status, "completed");
    assert.equal(restored.content, "旧回复");
    const user = failure.storage.business.db
      .prepare(
        "SELECT status, processed_by_execution_id, claimed_by_execution_id, execution_id FROM messages WHERE message_id = ?",
      )
      .get(round.messageIds[0]!);
    assert.deepEqual(user, {
      status: "received",
      processed_by_execution_id: round.executionId,
      claimed_by_execution_id: null,
      execution_id: round.executionId,
    });
    assert.equal(failure.ops.findPendingRegeneration(failure.windowId), null);
    assert.deepEqual(failure.store.listPendingWindows(), []);
  } finally {
    cleanup(failure);
  }
});

test("recovery settles a completed replacement and keeps the old reply retired", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["重新生成的输入"], "旧回复");
    fixture.ops.prepareRegenerateLatestRound({
      messageId: round.replyMessageId,
    });
    const attempt = fixture.store.beginExecution({
      windowId: fixture.windowId,
    });
    assert.ok(attempt);
    fixture.ops.markRegenerationStarted(
      fixture.windowId,
      round.executionId,
      "2030-06-01T00:00:00.000Z",
    );
    fixture.store.appendMessageDelta({
      executionId: attempt.execution.executionId,
      windowId: fixture.windowId,
      text: "新回复",
      fullText: "新回复",
    });
    fixture.store.commitConversation({
      executionId: attempt.execution.executionId,
      content: "新回复",
      statePatch: {},
    });

    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        now: "2030-06-01T00:00:01.000Z",
      }),
      1,
    );
    const retired = rawMessage(fixture, round.replyMessageId);
    assert.equal(retired.status, "completed");
    assert.notEqual(retired.deleted_at, null);
    assert.equal(fixture.ops.findPendingRegeneration(fixture.windowId), null);
    // 重复恢复幂等，不重复改写状态。
    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        now: "2030-06-01T00:00:02.000Z",
      }),
      0,
    );
    const latest = fixture.ops.latestRoundForWindow(fixture.windowId);
    assert.equal(latest?.state, "writable");
    const replies = latest?.messages.filter(
      (message) => message.sender === "assistant",
    );
    assert.deepEqual(
      replies?.map((message) => message.content),
      ["新回复"],
    );
  } finally {
    cleanup(fixture);
  }
});

test("recovery restores the old reply, discards the replacement fragment and retries", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["重新生成的输入"], "旧回复");
    fixture.ops.prepareRegenerateLatestRound({
      messageId: round.replyMessageId,
    });
    const attempt = fixture.store.beginExecution({
      windowId: fixture.windowId,
    });
    assert.ok(attempt);
    fixture.ops.markRegenerationStarted(
      fixture.windowId,
      round.executionId,
      "2030-07-01T00:00:00.000Z",
    );
    fixture.store.appendMessageDelta({
      executionId: attempt.execution.executionId,
      windowId: fixture.windowId,
      text: "失败的半句",
      fullText: "失败的半句",
    });
    fixture.store.interruptExecution({
      executionId: attempt.execution.executionId,
      partialText: "失败的半句",
      status: "failed",
      reason: "EXECUTION_FAILED",
      errorCode: "EXECUTION_FAILED",
      now: "2030-07-01T00:00:01.000Z",
    });

    // 同窗口守卫：指定其他窗口不会误结算本窗口的标记。
    const other = fixture.storage.business.getOrCreateWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays",
    });
    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        windowId: other.windowId,
        now: "2030-07-01T00:00:02.000Z",
      }),
      0,
    );
    assert.ok(fixture.ops.findPendingRegeneration(fixture.windowId));

    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        now: "2030-07-01T00:00:03.000Z",
      }),
      1,
    );
    const restored = rawMessage(fixture, round.replyMessageId);
    assert.equal(restored.status, "completed");
    assert.equal(restored.deleted_at, null);
    assert.equal(restored.content, "旧回复");
    const fragment = fixture.storage.business.db
      .prepare(
        "SELECT status, deleted_at FROM messages WHERE execution_id = ? AND sender = 'assistant'",
      )
      .get(attempt.execution.executionId) as {
      status: string;
      deleted_at: string | null;
    };
    assert.equal(fragment.status, "regenerate_discarded");
    assert.notEqual(fragment.deleted_at, null);
    const user = fixture.storage.business.db
      .prepare(
        "SELECT processed_by_execution_id, claimed_by_execution_id, execution_id FROM messages WHERE message_id = ?",
      )
      .get(round.messageIds[0]!);
    assert.deepEqual(user, {
      processed_by_execution_id: round.executionId,
      claimed_by_execution_id: null,
      execution_id: round.executionId,
    });
    assert.equal(fixture.ops.findPendingRegeneration(fixture.windowId), null);
    // 失败后不自动重跑，避免重复派发；用户仍可显式再次触发。
    assert.deepEqual(fixture.store.listPendingWindows(), []);
    const retried = fixture.ops.prepareRegenerateLatestRound({
      messageId: round.replyMessageId,
    });
    assert.equal(retried.previousExecutionId, round.executionId);
  } finally {
    cleanup(fixture);
  }
});

test("recovery keeps an explicitly deleted old reply deleted after failure", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["重新生成的输入"], "旧回复");
    fixture.ops.softDeleteLatestMessage({ messageId: round.replyMessageId });
    fixture.ops.prepareRegenerateLatestRound({
      messageId: round.messageIds[0]!,
    });
    assert.equal(
      fixture.ops.findPendingRegeneration(fixture.windowId)?.alreadyDeleted,
      true,
    );
    const attempt = fixture.store.beginExecution({
      windowId: fixture.windowId,
    });
    assert.ok(attempt);
    fixture.store.interruptExecution({
      executionId: attempt.execution.executionId,
      partialText: "",
      status: "failed",
      reason: "EXECUTION_FAILED",
      errorCode: "EXECUTION_FAILED",
      now: "2030-08-01T00:00:00.000Z",
    });
    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        now: "2030-08-01T00:00:01.000Z",
      }),
      1,
    );
    const kept = rawMessage(fixture, round.replyMessageId);
    assert.equal(kept.status, "completed");
    assert.notEqual(kept.deleted_at, null);
    assert.equal(fixture.ops.findPendingRegeneration(fixture.windowId), null);
  } finally {
    cleanup(fixture);
  }
});

test("recovery only settles a paused replacement when explicitly resuming", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["重新生成的输入"], "旧回复");
    fixture.ops.prepareRegenerateLatestRound({
      messageId: round.replyMessageId,
    });
    const attempt = fixture.store.beginExecution({
      windowId: fixture.windowId,
    });
    assert.ok(attempt);
    fixture.ops.markRegenerationStarted(
      fixture.windowId,
      round.executionId,
      "2030-09-01T00:00:00.000Z",
    );
    fixture.store.appendMessageDelta({
      executionId: attempt.execution.executionId,
      windowId: fixture.windowId,
      text: "暂停的半句",
      fullText: "暂停的半句",
    });
    fixture.store.interruptExecution({
      executionId: attempt.execution.executionId,
      partialText: "暂停的半句",
      status: "paused",
      reason: "ROLE_STOP_REQUESTED",
      errorCode: "ROLE_STOP_REQUESTED",
      keepClaimedMessages: true,
      now: "2030-09-01T00:00:01.000Z",
    });

    // 正常调度不抢跑暂停中的替换执行。
    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        now: "2030-09-01T00:00:02.000Z",
      }),
      0,
    );
    assert.ok(fixture.ops.findPendingRegeneration(fixture.windowId));

    // 显式恢复活动时才按失败结算，窗口不再停留在处理中。
    assert.equal(
      fixture.ops.reconcilePendingRegenerations({
        settlePaused: true,
        now: "2030-09-01T00:00:03.000Z",
      }),
      1,
    );
    assert.equal(
      rawMessage(fixture, round.replyMessageId).deleted_at,
      null,
    );
    assert.equal(
      fixture.ops.latestRoundForWindow(fixture.windowId)?.state,
      "writable",
    );
  } finally {
    cleanup(fixture);
  }
});

test("regeneration refuses unsupported rounds and rounds without user messages", () => {
  const fixture = createFixture();
  try {
    const round = runUserRound(fixture, ["唯一用户消息"], "回复");
    fixture.ops.softDeleteLatestMessage({ messageId: round.messageIds[0]! });
    assert.throws(
      () =>
        fixture.ops.prepareRegenerateLatestRound({
          messageId: round.replyMessageId,
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.REGENERATE_NO_USER_MESSAGE),
    );

    const story = runStoryRound(fixture, "故事自动续写");
    assert.throws(
      () =>
        fixture.ops.prepareRegenerateLatestRound({
          messageId: story.replyMessageId,
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.REGENERATE_UNSUPPORTED),
    );

    const oldRound = runUserRound(fixture, ["旧轮"], "旧回复");
    const newRound = runUserRound(fixture, ["新轮"], "新回复");
    assert.throws(
      () =>
        fixture.ops.prepareRegenerateLatestRound({
          messageId: oldRound.messageIds[0]!,
        }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND),
    );

    const pending = submit(fixture, "尚未执行的新一轮");
    assert.throws(
      () =>
        fixture.ops.prepareRegenerateLatestRound({ messageId: pending }),
      hasCode(LATEST_MESSAGE_ERROR_CODES.ROUND_IN_PROGRESS),
    );
    assert.equal(
      fixture.ops.resolveLatestRound(newRound.messageIds[0]!).state,
      "earlier",
    );
  } finally {
    cleanup(fixture);
  }
});
