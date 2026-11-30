import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import {
  TASK_REPLY_REQUESTS_SCHEMA_SQL,
  TaskReplyRequests,
  taskAwaitsUserReply,
} from "../../src/storage/conversation/task-reply-requests.js";

interface Fixture {
  root: string;
  roleId: string;
  windowId: string;
  autonomyWindowId: string;
  storage: RoleStorage;
  store: TaskReplyRequests;
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-dl208-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  const created = storage.business.createRoleRecord({
    roleId,
    displayName: "待回复角色",
    definitionText: "会主动确认安排。",
    definitionPayload: {},
    initialState: {},
  });
  storage.business.db.exec(TASK_REPLY_REQUESTS_SCHEMA_SQL);
  const autonomyWindow = storage.business.getOrCreateWindow({
    roleId,
    kind: "custom",
    source: "nowadays-autonomy",
  });
  return {
    root,
    roleId,
    windowId: created.window.windowId,
    autonomyWindowId: autonomyWindow.windowId,
    storage,
    store: new TaskReplyRequests(storage.business.db, roleId),
  };
}

function insertAssistantMessage(
  fixture: Fixture,
  input: {
    windowId?: string;
    content?: string;
    status?: string;
    deletedAt?: string | null;
    executionId?: string;
  } = {},
): string {
  const windowId = input.windowId ?? fixture.windowId;
  const db = fixture.storage.business.db;
  const sequence = (
    db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM messages WHERE window_id = ?",
      )
      .get(windowId) as { next_sequence: number }
  ).next_sequence;
  const messageId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO messages
       (message_id, window_id, sender, content, source_platform, status,
        sequence, submission_id, submission_hash, created_at, updated_at,
        deleted_at, execution_id)
     VALUES (?, ?, 'assistant', ?, 'nowadays', ?, ?, NULL, NULL, ?, ?, ?, ?)`,
  ).run(
    messageId,
    windowId,
    input.content ?? "你能确认一下这趟行程吗？",
    input.status ?? "completed",
    sequence,
    now,
    now,
    input.deletedAt ?? null,
    input.executionId ?? null,
  );
  return messageId;
}

function insertExecution(fixture: Fixture, windowId: string): string {
  const executionId = randomUUID();
  const now = new Date().toISOString();
  fixture.storage.business.db
    .prepare(
      `INSERT INTO executions
         (execution_id, role_id, window_id, trigger_type, status, created_at, updated_at)
       VALUES (?, ?, ?, 'autonomous', 'completed', ?, ?)`,
    )
    .run(executionId, fixture.roleId, windowId, now, now);
  return executionId;
}

function linkTask(
  fixture: Fixture,
  executionId: string,
  taskId: string,
): void {
  fixture.storage.business.db
    .prepare(
      `INSERT INTO execution_tasks (execution_id, task_id, relation, created_at)
       VALUES (?, ?, 'initiates', ?)`,
    )
    .run(executionId, taskId, new Date().toISOString());
}

function insertMessageCompleted(
  fixture: Fixture,
  input: {
    executionId: string;
    messageId: string;
    windowId: string;
    source?: string;
    proactive?: boolean;
  },
): void {
  fixture.storage.business.db
    .prepare(
      `INSERT INTO execution_stream_events
         (role_id, window_id, execution_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, 'message_completed', ?, ?)`,
    )
    .run(
      fixture.roleId,
      input.windowId,
      input.executionId,
      JSON.stringify({
        executionId: input.executionId,
        replyMessageId: input.messageId,
        proactive: input.proactive ?? true,
        source: input.source ?? "autonomy_share",
      }),
      new Date().toISOString(),
    );
}

function insertProactiveShareDetailed(
  fixture: Fixture,
  taskId: string,
  input: {
    windowId?: string;
    content?: string;
    status?: string;
    source?: string;
    proactive?: boolean;
  } = {},
): { messageId: string; executionId: string; windowId: string } {
  const windowId = input.windowId ?? fixture.windowId;
  const executionId = insertExecution(fixture, windowId);
  linkTask(fixture, executionId, taskId);
  const messageId = insertAssistantMessage(fixture, {
    windowId,
    executionId,
    ...(input.content === undefined ? {} : { content: input.content }),
    ...(input.status === undefined ? {} : { status: input.status }),
  });
  insertMessageCompleted(fixture, {
    executionId,
    messageId,
    windowId,
    ...(input.source === undefined ? {} : { source: input.source }),
    ...(input.proactive === undefined ? {} : { proactive: input.proactive }),
  });
  return { messageId, executionId, windowId };
}

/**
 * 创建一次自主活动。`sharedMessageId` 是这次活动实际保存的分享锚点，
 * 用于区分「同一活动的续行」与「同一任务的其他唤醒」。
 */
function insertActivity(
  fixture: Fixture,
  input: {
    taskId: string;
    executionId: string;
    sharedMessageId?: string | null;
    windowId?: string;
  },
): string {
  const db = fixture.storage.business.db;
  const wakeId = randomUUID();
  const activityId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO autonomy_wakes
       (wake_id, role_id, kind, scheduled_at, intent, status, created_at, updated_at)
     VALUES (?, ?, 'scheduled', ?, ?, 'completed', ?, ?)`,
  ).run(wakeId, fixture.roleId, now, "自主活动", now, now);
  db.prepare(
    `INSERT INTO autonomy_activities
       (activity_id, role_id, wake_id, task_id, execution_id, window_id,
        status, summary, shared_message_id, started_at, finished_at,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?, NULL, ?, ?)`,
  ).run(
    activityId,
    fixture.roleId,
    wakeId,
    input.taskId,
    input.executionId,
    input.windowId ?? fixture.windowId,
    input.sharedMessageId ?? null,
    now,
    now,
    now,
  );
  return activityId;
}

/**
 * 创建一条真正的主动分享锚点：助手消息 + message_completed 主动分享事件 +
 * 关联任务的执行。只有这种锚点才允许登记「等你回复」。
 */
function insertProactiveShare(
  fixture: Fixture,
  taskId: string,
  input: {
    windowId?: string;
    content?: string;
    status?: string;
    source?: string;
    proactive?: boolean;
  } = {},
): string {
  return insertProactiveShareDetailed(fixture, taskId, input).messageId;
}

function submitUser(
  fixture: Fixture,
  content: string,
  windowId = fixture.windowId,
): string {
  return fixture.storage.business.submitMessage(
    fixture.roleId,
    windowId,
    { content, submissionId: randomUUID(), sourcePlatform: "test" },
  ).message.messageId;
}

function createWaitingTask(
  fixture: Fixture,
  waitReason: "AWAITING_USER_INPUT" | "CIRCUIT_BREAKER" = "AWAITING_USER_INPUT",
): string {
  const task = fixture.storage.business.createTask({
    roleId: fixture.roleId,
    goal: "陪用户确认旅行安排",
  });
  fixture.storage.business.pauseTask({
    roleId: fixture.roleId,
    taskId: task.taskId,
    endReason: "等待用户答复",
    waitReason,
  });
  return task.taskId;
}

function messageCount(fixture: Fixture): number {
  return (
    fixture.storage.business.db
      .prepare("SELECT COUNT(*) AS count FROM messages")
      .get() as { count: number }
  ).count;
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof Error &&
    (error as { code?: string }).code === code;
}

function cleanup(fixture: Fixture): void {
  fixture.storage.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

test("only verified proactive shares for waiting tasks register a reply request", () => {
  const fixture = createFixture();
  try {
    const taskId = createWaitingTask(fixture);
    const ordinaryReply = insertAssistantMessage(fixture);
    const userAnchor = submitUser(fixture, "我先说一句");
    const activeTask = fixture.storage.business.createTask({
      roleId: fixture.roleId,
      goal: "仍在执行的任务",
    });

    assert.throws(
      () => fixture.store.register({ taskId, messageId: randomUUID() }),
      hasCode("TASK_REPLY_ANCHOR_NOT_FOUND"),
    );
    assert.throws(
      () => fixture.store.register({ taskId, messageId: userAnchor }),
      hasCode("TASK_REPLY_ANCHOR_INVALID"),
    );
    // 普通助手回复不是角色主动分享，不能登记「等你回复」。
    assert.throws(
      () => fixture.store.register({ taskId, messageId: ordinaryReply }),
      hasCode("TASK_REPLY_ANCHOR_INVALID"),
    );
    assert.throws(
      () =>
        fixture.store.register({
          taskId: activeTask.taskId,
          messageId: insertProactiveShare(fixture, activeTask.taskId),
        }),
      hasCode("TASK_REPLY_TASK_NOT_WAITING"),
    );
    assert.throws(
      () =>
        fixture.store.register({
          taskId,
          messageId: insertProactiveShare(fixture, taskId, { content: "   " }),
        }),
      hasCode("TASK_REPLY_ANCHOR_INVALID"),
    );
    assert.throws(
      () =>
        fixture.store.register({
          taskId,
          messageId: insertProactiveShare(fixture, taskId, {
            status: "generating",
          }),
        }),
      hasCode("TASK_REPLY_ANCHOR_INVALID"),
    );
    // 内部自主窗口里的分享不算发到主对话窗口。
    assert.throws(
      () =>
        fixture.store.register({
          taskId,
          messageId: insertProactiveShare(fixture, taskId, {
            windowId: fixture.autonomyWindowId,
          }),
        }),
      hasCode("TASK_REPLY_ANCHOR_INVALID"),
    );

    const otherRoleId = randomUUID();
    const otherRole = fixture.storage.business.createRoleRecord({
      roleId: otherRoleId,
      displayName: "其他角色",
      definitionText: "",
      definitionPayload: {},
      initialState: {},
    });
    assert.throws(
      () =>
        fixture.store.register({
          taskId,
          messageId: insertAssistantMessage(fixture, {
            windowId: otherRole.window.windowId,
          }),
        }),
      hasCode("TASK_REPLY_ANCHOR_INVALID"),
    );

    const before = messageCount(fixture);
    const anchor = insertProactiveShare(fixture, taskId);
    const registered = fixture.store.register({ taskId, messageId: anchor });
    assert.equal(registered.duplicate, false);
    assert.equal(registered.request.status, "pending");
    assert.equal(registered.request.taskId, taskId);
    assert.equal(registered.request.windowId, fixture.windowId);
    assert.equal(registered.request.messageId, anchor);

    const duplicate = fixture.store.register({ taskId, messageId: anchor });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.request.requestId, registered.request.requestId);
    assert.equal(messageCount(fixture), before + 1, "登记不复制锚点消息");

    assert.equal(fixture.store.findPendingByTask(taskId)?.requestId, registered.request.requestId);
    assert.deepEqual(fixture.store.awaitingReply(taskId), {
      windowId: fixture.windowId,
      messageId: anchor,
    });
    assert.equal(fixture.store.awaitingReply(activeTask.taskId), null);
    assert.equal(fixture.storage.business.getTask(fixture.roleId, taskId).status, "paused");
  } finally {
    cleanup(fixture);
  }
});

test("a newer share closes the old wait while other tasks stay isolated", () => {
  const fixture = createFixture();
  try {
    const taskA = createWaitingTask(fixture);
    const taskB = createWaitingTask(fixture, "CIRCUIT_BREAKER");
    const firstA = insertProactiveShare(fixture, taskA, { content: "先确认第一件事？" });
    const secondA = insertProactiveShare(fixture, taskA, { content: "再确认第二件事？" });
    const anchorB = insertProactiveShare(fixture, taskB, { content: "另一个任务的提问？" });

    fixture.store.register({ taskId: taskA, messageId: firstA });
    fixture.store.register({ taskId: taskB, messageId: anchorB });
    const next = fixture.store.register({ taskId: taskA, messageId: secondA });

    assert.equal(next.duplicate, false);
    const old = fixture.store.findByMessage(firstA);
    assert.equal(old?.status, "closed");
    assert.notEqual(old?.closedAt, null);
    assert.equal(fixture.store.findPendingByTask(taskA)?.messageId, secondA);
    assert.equal(fixture.store.findPendingByTask(taskB)?.messageId, anchorB);
    assert.deepEqual(
      fixture.store
        .listPendingByWindow(fixture.windowId)
        .map((request) => request.messageId),
      [anchorB, secondA],
    );

    const taskC = createWaitingTask(fixture);
    const anchorC = insertProactiveShare(fixture, taskC, { content: "即将结束的任务？" });
    fixture.store.register({ taskId: taskC, messageId: anchorC });
    assert.equal(fixture.store.closePendingForTask(taskC), 1);
    assert.equal(fixture.store.awaitingReply(taskC), null);
    assert.equal(fixture.store.findByMessage(anchorC)?.status, "closed");
    assert.equal(
      taskAwaitsUserReply({
        status: "paused",
        continuable: true,
        waitReason: "AWAITING_USER_INPUT",
      }),
      true,
    );
    assert.equal(
      taskAwaitsUserReply({
        status: "paused",
        continuable: true,
        waitReason: "AWAITING_ENGINEERING_JOB",
      }),
      false,
    );
  } finally {
    cleanup(fixture);
  }
});

test("a saved same-window user message settles one wait once and leaves other tasks pending", () => {
  const fixture = createFixture();
  try {
    const taskA = createWaitingTask(fixture);
    const taskB = createWaitingTask(fixture);
    const anchorA = insertProactiveShare(fixture, taskA, { content: "方案 A 可以吗？" });
    const anchorB = insertProactiveShare(fixture, taskB, { content: "方案 B 可以吗？" });
    fixture.store.register({ taskId: taskA, messageId: anchorA });
    fixture.store.register({ taskId: taskB, messageId: anchorB });

    const replyA = submitUser(fixture, "可以，按方案 A 来");
    const before = messageCount(fixture);
    const settled = fixture.store.settleByMessage({
      anchorMessageId: anchorA,
      replyMessageId: replyA,
      now: "2026-11-30T10:00:00.000Z",
    });
    assert.equal(settled?.duplicate, false);
    assert.equal(settled?.request.status, "settled");
    assert.equal(settled?.request.replyMessageId, replyA);
    assert.equal(settled?.request.settledAt, "2026-11-30T10:00:00.000Z");
    assert.equal(messageCount(fixture), before);
    assert.equal(fixture.store.awaitingReply(taskA), null);
    assert.equal(fixture.store.awaitingReply(taskB)?.messageId, anchorB);
    assert.equal(fixture.storage.business.getTask(fixture.roleId, taskA).status, "paused");

    const retry = fixture.store.settleByMessage({
      anchorMessageId: anchorA,
      replyMessageId: replyA,
      now: "2026-11-30T10:01:00.000Z",
    });
    assert.equal(retry?.duplicate, true);
    assert.equal(retry?.request.settledAt, "2026-11-30T10:00:00.000Z");

    const otherReply = submitUser(fixture, "换一个答案");
    assert.throws(
      () =>
        fixture.store.settleByMessage({
          anchorMessageId: anchorA,
          replyMessageId: otherReply,
        }),
      hasCode("TASK_REPLY_ALREADY_SETTLED"),
    );

    const secondWindow = fixture.storage.business.createWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays",
    });
    const foreignReply = submitUser(fixture, "别的窗口的回复", secondWindow.windowId);
    assert.throws(
      () =>
        fixture.store.settleByMessage({
          anchorMessageId: anchorB,
          replyMessageId: foreignReply,
        }),
      hasCode("TASK_REPLY_REPLY_INVALID"),
    );
    assert.throws(
      () =>
        fixture.store.settleByMessage({
          anchorMessageId: anchorB,
          replyMessageId: anchorA,
        }),
      hasCode("TASK_REPLY_REPLY_INVALID"),
    );
    assert.equal(fixture.store.awaitingReply(taskB)?.messageId, anchorB);

    const replyB = submitUser(fixture, "方案 B 也确认");
    const settledB = fixture.store.settleByRequestId({
      requestId: fixture.store.findPendingByTask(taskB)!.requestId,
      replyMessageId: replyB,
    });
    assert.equal(settledB?.request.status, "settled");
    assert.equal(fixture.store.listPendingByWindow(fixture.windowId).length, 0);
  } finally {
    cleanup(fixture);
  }
});

test("anchor lookup selects only verified autonomy shares from the pause execution", () => {
  const fixture = createFixture();
  try {
    const taskId = createWaitingTask(fixture);
    const circuit = insertProactiveShareDetailed(fixture, taskId, {
      content: "任务熔断的系统说明",
      source: "task_circuit_breaker",
    });
    const share = insertProactiveShareDetailed(fixture, taskId, {
      content: "角色主动分享",
    });

    assert.equal(
      fixture.store.findProactiveShareAnchor({
        taskId,
        executionId: share.executionId,
        activityId: null,
      })?.messageId,
      share.messageId,
    );
    // 系统熔断汇报不是角色主动分享，即使在同一任务链里也不能当锚点。
    assert.equal(
      fixture.store.findProactiveShareAnchor({
        taskId,
        executionId: circuit.executionId,
        activityId: null,
      }),
      null,
    );
    // 当前执行没有分享时，不靠可见文案或时间猜测回退到别的执行。
    assert.equal(
      fixture.store.findProactiveShareAnchor({
        taskId,
        executionId: randomUUID(),
        activityId: null,
      }),
      null,
    );
  } finally {
    cleanup(fixture);
  }
});

test("anchor fallback follows the same activity's saved share instead of any earlier share on the task", () => {
  const fixture = createFixture();
  try {
    const taskId = createWaitingTask(fixture);

    // 上一轮唤醒在同一任务上的有效主动分享。
    const previous = insertProactiveShareDetailed(fixture, taskId, {
      content: "上一轮唤醒的提问？",
    });
    const previousActivity = insertActivity(fixture, {
      taskId,
      executionId: previous.executionId,
      sharedMessageId: previous.messageId,
    });

    // 同一活动跨执行段续行：没有新分享时仍回退到它真实保存的分享。
    const continuation = insertExecution(fixture, fixture.windowId);
    linkTask(fixture, continuation, taskId);
    assert.equal(
      fixture.store.findProactiveShareAnchor({
        taskId,
        executionId: continuation,
        activityId: previousActivity,
      })?.messageId,
      previous.messageId,
    );

    // 同一任务的新活动没有分享：不得把上一轮唤醒的分享当成本次暂停锚点。
    const silent = insertExecution(fixture, fixture.windowId);
    linkTask(fixture, silent, taskId);
    const silentActivity = insertActivity(fixture, {
      taskId,
      executionId: silent,
      sharedMessageId: null,
    });
    assert.equal(
      fixture.store.findProactiveShareAnchor({
        taskId,
        executionId: silent,
        activityId: silentActivity,
      }),
      null,
    );
  } finally {
    cleanup(fixture);
  }
});

test("waits that outlive the task's user pause are hidden and closed without settling", () => {
  const fixture = createFixture();
  try {
    const taskId = createWaitingTask(fixture);
    const anchor = insertProactiveShare(fixture, taskId);
    fixture.store.register({ taskId, messageId: anchor });
    assert.ok(fixture.store.awaitingReply(taskId));

    fixture.storage.business.resumeTask({ roleId: fixture.roleId, taskId });

    assert.equal(fixture.store.awaitingReply(taskId), null);
    assert.equal(fixture.store.findPendingByTask(taskId), null);
    assert.equal(fixture.store.findByMessage(anchor)?.status, "pending");

    const reply = submitUser(fixture, "任务已经恢复，这条只是普通消息");
    const settled = fixture.store.settleByMessage({
      anchorMessageId: anchor,
      replyMessageId: reply,
    });
    assert.equal(settled, null);
    assert.equal(fixture.store.findByMessage(anchor)?.status, "closed");
    assert.notEqual(fixture.store.findByMessage(anchor)?.closedAt, null);
    assert.equal(fixture.storage.business.getTask(fixture.roleId, taskId).status, "active");
  } finally {
    cleanup(fixture);
  }
});

test("stale ordinary-reply anchors never project and never accept new replies", () => {
  const fixture = createFixture();
  try {
    const taskId = createWaitingTask(fixture);
    // 模拟旧版本遗留的普通回复锚点：直接写入 pending 记录，没有主动分享事件。
    const ordinaryAnchor = insertAssistantMessage(fixture, {
      content: "旧版本留下的提问？",
    });
    fixture.storage.business.db
      .prepare(
        `INSERT INTO task_reply_requests
           (request_id, role_id, task_id, window_id, message_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        randomUUID(),
        fixture.roleId,
        taskId,
        fixture.windowId,
        ordinaryAnchor,
        new Date().toISOString(),
        new Date().toISOString(),
      );

    // 读取投影不展示旧锚点，但真实任务暂停保持不变。
    assert.equal(fixture.store.awaitingReply(taskId), null);
    assert.equal(fixture.store.findPendingByTask(taskId), null);
    assert.equal(
      fixture.storage.business.getTask(fixture.roleId, taskId).status,
      "paused",
    );

    // 新答复不会被陈旧锚点接受，记录被关闭。
    const reply = submitUser(fixture, "按旧提问回答");
    const settled = fixture.store.settleByMessage({
      anchorMessageId: ordinaryAnchor,
      replyMessageId: reply,
    });
    assert.equal(settled, null);
    assert.equal(fixture.store.findByMessage(ordinaryAnchor)?.status, "closed");
    assert.equal(
      fixture.storage.business.getTask(fixture.roleId, taskId).status,
      "paused",
    );
  } finally {
    cleanup(fixture);
  }
});
