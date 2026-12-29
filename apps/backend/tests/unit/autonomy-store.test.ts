import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { AutonomyStore, isUserReminderWake, restoreAutonomyShareLinks } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";

function createRoleStorage(): {
  root: string;
  roleId: string;
  mainWindowId: string;
  autonomyWindowId: string;
  storage: RoleStorage;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p3-01-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  const created = storage.business.createRoleRecord({
    roleId,
    displayName: "自主角色",
    definitionText: "喜欢阅读和记录。",
    definitionPayload: {},
    initialState: {},
  });
  const autonomyWindow = storage.business.getOrCreateWindow({
    roleId,
    kind: "custom",
    source: "nowadays-autonomy",
  });
  return {
    root,
    roleId,
    mainWindowId: created.window.windowId,
    autonomyWindowId: autonomyWindow.windowId,
    storage,
  };
}

test("autonomy budget resets by local date, supports unlimited and counts points", () => {
  const fixture = createRoleStorage();
  try {
    const store = new AutonomyStore(
      fixture.storage.business.db,
      fixture.roleId,
      "Asia/Shanghai",
    );
    const first = store.getBudget("2026-11-04T02:00:00.000Z");
    assert.equal(first.localDate, "2026-11-04");
    assert.equal(first.usedPoints, 0);
    assert.equal(first.dailyLimit, 200);
    assert.equal(first.unlimited, false);

    const limited = store.setBudget({
      dailyLimit: 2,
      unlimited: false,
      now: "2026-11-04T02:00:00.000Z",
    });
    assert.equal(limited.dailyLimit, 2);
    assert.deepEqual(
      store.consumePoint({ now: "2026-11-04T02:01:00.000Z" }),
      {
        budget: store.getBudget("2026-11-04T02:01:00.000Z"),
        counted: true,
        exhausted: false,
      },
    );
    const second = store.consumePoint({
      now: "2026-11-04T02:02:00.000Z",
    });
    assert.equal(second.counted, true);
    assert.equal(second.exhausted, false);
    const exhausted = store.consumePoint({
      now: "2026-11-04T02:03:00.000Z",
    });
    assert.equal(exhausted.counted, false);
    assert.equal(exhausted.exhausted, true);
    assert.equal(exhausted.budget.usedPoints, 2);

    const nextDay = store.getBudget("2026-11-04T16:00:00.000Z");
    assert.equal(nextDay.localDate, "2026-11-05");
    assert.equal(nextDay.usedPoints, 0);
    assert.equal(
      store.consumePoint({ now: "2026-11-04T16:01:00.000Z" }).counted,
      true,
    );

    store.setBudget({
      dailyLimit: 1,
      unlimited: true,
      now: "2026-11-04T16:02:00.000Z",
    });
    const unlimited = store.consumePoint({
      now: "2026-11-04T16:03:00.000Z",
    });
    assert.equal(unlimited.counted, false);
    assert.equal(unlimited.exhausted, false);
    assert.equal(unlimited.budget.unlimited, true);
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("autonomy wakes persist, claim into tasks and activities, and resume paused tasks", () => {
  const fixture = createRoleStorage();
  try {
    const store = new AutonomyStore(
      fixture.storage.business.db,
      fixture.roleId,
      "Asia/Shanghai",
    );
    const wake = store.createWake({
      kind: "scheduled",
      scheduledAt: "2026-11-04T03:00:00.000Z",
      intent: "稍后阅读本地资料并写笔记",
      now: "2026-11-04T02:00:00.000Z",
    });
    assert.equal(store.nextPendingWake()?.wakeId, wake.wakeId);
    assert.equal(store.beginDueWake({ windowId: fixture.autonomyWindowId, now: "2026-11-04T02:30:00.000Z" }), null);
    assert.equal(store.pendingWakes().length, 1);

    const begun = store.beginDueWake({
      windowId: fixture.autonomyWindowId,
      now: "2026-11-04T03:00:00.000Z",
    });
    assert.ok(begun);
    assert.equal(begun.wake.status, "claimed");
    assert.equal(begun.activity.status, "running");
    assert.equal(begun.activity.wakeId, wake.wakeId);
    const task = fixture.storage.business.getTask(
      fixture.roleId,
      begun.taskId,
    );
    assert.equal(task.origin, "autonomous");
    assert.equal(task.goal, "稍后阅读本地资料并写笔记");
    const relation = fixture.storage.business.db
      .prepare(
        "SELECT relation FROM execution_tasks WHERE execution_id = ? AND task_id = ?",
      )
      .get(begun.execution.executionId, begun.taskId) as {
      relation: string;
    };
    assert.equal(relation.relation, "initiates");

    store.updateActivity({
      activityId: begun.activity.activityId,
      status: "completed",
      summary: "读完并写下笔记。",
      now: "2026-11-04T03:05:00.000Z",
    });
    store.completeWake({
      wakeId: wake.wakeId,
      now: "2026-11-04T03:05:00.000Z",
    });
    assert.equal(store.listActivities()[0]?.summary, "读完并写下笔记。");
    assert.equal(store.listWakes()[0]?.status, "completed");

    const roleRow = fixture.storage.business.db
      .prepare("SELECT state_version FROM roles WHERE role_id = ?")
      .get(fixture.roleId) as { state_version: number };
    fixture.storage.business.commitExecution({
      roleId: fixture.roleId,
      executionId: begun.execution.executionId,
      stateVersionCommitted: roleRow.state_version,
    });

    fixture.storage.business.pauseTask({
      roleId: fixture.roleId,
      taskId: begun.taskId,
      endReason: "AUTONOMY_BUDGET_EXHAUSTED",
    });
    const resumeWake = store.createWake({
      kind: "budget_resume",
      scheduledAt: "2026-11-04T16:00:00.000Z",
      intent: "额度恢复后重新评估暂停的阅读活动",
      taskId: begun.taskId,
      now: "2026-11-04T03:06:00.000Z",
    });
    const continuation = store.createWake({ kind: "scheduled", scheduledAt: "2026-11-05T16:00:00.000Z",
      intent: "明天继续", taskId: begun.taskId });
    assert.equal(store.listFeedWakes().find(row => row.wakeId === continuation.wakeId)?.canCancel, false);
    assert.throws(() => store.cancelWake(continuation.wakeId), { code: "AUTONOMY_WAKE_NOT_CANCELLABLE" });
    const resumed = store.beginDueWake({
      windowId: fixture.autonomyWindowId,
      now: "2026-11-04T16:00:00.000Z",
    });
    assert.ok(resumed);
    assert.equal(resumed.wake.wakeId, resumeWake.wakeId);
    assert.equal(resumed.taskId, begun.taskId);
    const resumedTask = fixture.storage.business.getTask(
      fixture.roleId,
      begun.taskId,
    );
    assert.equal(resumedTask.status, "active");
    const resumedRelation = fixture.storage.business.db
      .prepare(
        "SELECT relation FROM execution_tasks WHERE execution_id = ? AND task_id = ?",
      )
      .get(resumed.execution.executionId, begun.taskId) as {
      relation: string;
    };
    assert.equal(resumedRelation.relation, "continues");
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("cancelling a claimed or finished wake is rejected", () => {
  const fixture = createRoleStorage();
  try {
    const store = new AutonomyStore(fixture.storage.business.db, fixture.roleId);
    const wake = store.createWake({
      kind: "scheduled",
      scheduledAt: "2026-11-04T03:00:00.000Z",
      intent: "稍后整理书桌",
      now: "2026-11-04T02:00:00.000Z",
    });
    const begun = store.beginDueWake({
      windowId: fixture.autonomyWindowId,
      now: "2026-11-04T03:00:00.000Z",
    });
    assert.ok(begun);
    assert.throws(
      () => store.cancelWake(wake.wakeId, "2026-11-04T03:01:00.000Z"),
      (error: unknown) =>
        (error as { code?: string }).code === "AUTONOMY_WAKE_NOT_PENDING",
    );
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("wake times with offsets are normalized before ordering and due checks", () => {
  const fixture = createRoleStorage();
  try {
    const store = new AutonomyStore(
      fixture.storage.business.db,
      fixture.roleId,
      "Asia/Shanghai",
    );
    const first = store.createWake({
      kind: "scheduled",
      scheduledAt: "2026-11-04T11:00:01+08:00",
      intent: "带正时区偏移的安排",
      now: "2026-11-04T02:00:01.000Z",
    });
    assert.equal(first.scheduledAt, "2026-11-04T03:00:01.000Z");
    const sameInstant = store.createWake({
      kind: "scheduled",
      scheduledAt: "2026-11-03T22:00:01-05:00",
      intent: "同一瞬间的负时区写法",
      now: "2026-11-04T02:00:02.000Z",
    });
    assert.equal(sameInstant.scheduledAt, "2026-11-04T03:00:01.000Z");
    const crossDay = store.createWake({
      kind: "scheduled",
      scheduledAt: "2026-11-04T23:30:00-05:00",
      intent: "跨日安排",
      now: "2026-11-04T02:00:03.000Z",
    });
    assert.equal(crossDay.scheduledAt, "2026-11-05T04:30:00.000Z");

    assert.equal(store.beginDueWake({ windowId: fixture.autonomyWindowId, now: "2026-11-04T03:00:00.999Z" }), null);
    assert.deepEqual(store.pendingWakes().map(w => w.wakeId), [first.wakeId, sameInstant.wakeId, crossDay.wakeId]);
    assert.equal(store.nextPendingWake()?.wakeId, first.wakeId);
    const claim = (now: string) => store.beginDueWake({
      windowId: fixture.autonomyWindowId, selectedWakeId: crossDay.wakeId, now });
    assert.equal(claim("2026-11-05T04:29:59.999Z"), null);
    assert.equal(claim("2026-11-05T04:30:00.000Z")?.wake.wakeId, crossDay.wakeId);
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a due budget resume is cancelled instead of creating a task after the origin task ended", () => {
  const fixture = createRoleStorage();
  try {
    const store = new AutonomyStore(
      fixture.storage.business.db,
      fixture.roleId,
      "Asia/Shanghai",
    );
    store.createWake({
      kind: "scheduled",
      scheduledAt: "2026-11-04T03:00:00.000Z",
      intent: "原自主任务",
      now: "2026-11-04T02:00:00.000Z",
    });
    const begun = store.beginDueWake({
      windowId: fixture.autonomyWindowId,
      now: "2026-11-04T03:00:00.000Z",
    });
    assert.ok(begun);
    const roleRow = fixture.storage.business.db
      .prepare("SELECT state_version FROM roles WHERE role_id = ?")
      .get(fixture.roleId) as { state_version: number };
    fixture.storage.business.commitExecution({
      roleId: fixture.roleId,
      executionId: begun.execution.executionId,
      stateVersionCommitted: roleRow.state_version,
    });
    fixture.storage.business.pauseTask({
      roleId: fixture.roleId,
      taskId: begun.taskId,
      endReason: "AUTONOMY_BUDGET_EXHAUSTED",
    });
    const resume = store.createWake({
      kind: "budget_resume",
      scheduledAt: "2026-11-04T16:00:00.000Z",
      intent: "额度恢复后重新评估",
      taskId: begun.taskId,
      now: "2026-11-04T03:05:00.000Z",
    });
    fixture.storage.business.finishTask({
      roleId: fixture.roleId,
      taskId: begun.taskId,
      status: "completed",
      endReason: "用户明确结束原任务",
    });

    const next = store.beginDueWake({
      windowId: fixture.autonomyWindowId,
      now: "2026-11-04T16:00:00.000Z",
    });
    assert.equal(next, null);
    const cancelled = store.getWake(resume.wakeId);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.lastErrorCode, "AUTONOMY_RESUME_TASK_ENDED");
    assert.equal(fixture.storage.business.listTasks(fixture.roleId).length, 1);
    assert.equal(cancelled.activityId, null);
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("带来源的桌面提醒作为普通安排展示和执行，其他内部或异常编号不能进入动态和取消", () => {
  const { storage, roleId, root, autonomyWindowId } = createRoleStorage();
  try {
    const store = new AutonomyStore(storage.business.db, roleId);
    const now = "2026-12-02T09:00:00.000Z";
    const scheduled = (wakeId: string, intent = "内部唤醒") =>
      store.createWake({ kind: "scheduled", intent, scheduledAt: now, now, wakeId });
    const id = randomUUID();
    const reminder = scheduled("user-reminder:" + id, "记得查看书签");
    assert.equal(isUserReminderWake(reminder.wakeId), true);
    assert.equal(isUserReminderWake(id), false);
    assert.equal(isUserReminderWake(undefined), false);
    const begun = store.beginDueWake({ windowId: autonomyWindowId, now });
    assert.equal(begun?.activity.wakeId, reminder.wakeId);
    assert.equal(store.listFeedActivities()[0]?.origin, "schedule");
    for (const internal of ["user-reminder:", "user-reminder:bad", "user-reminder:user-reminder:" + id,
      "reflection:memory:" + id, "user-reminder:" + id.slice(0, -1) + "g", "user-reminder:" + id + ":extra"]) {
      scheduled(internal);
      assert.equal(isUserReminderWake(internal), false);
      assert.throws(() => store.cancelWake(internal), { code: "AUTONOMY_WAKE_NOT_CANCELLABLE" });
    }
    assert.deepEqual(store.listFeedWakes().map(w => [w.wakeId, w.displayIntent, w.canCancel]),
      [[reminder.wakeId, reminder.intent, false]]);
  } finally {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("动态安排仅投影明确安排、首次活动和额度续接，分页不受内部唤醒影响", () => {
  const { storage, roleId, root } = createRoleStorage();
  try {
    const store = new AutonomyStore(storage.business.db, roleId);
    const now = "2026-12-02T09:00:00.000Z";
    const wake = (intent: string, wakeId?: string, kind: "scheduled" | "budget_resume" = "scheduled") =>
      store.createWake({ kind, intent, scheduledAt: now, now, ...(wakeId ? { wakeId } : {}) });
    const actual = wake("角色约好稍后整理书签");
    const first = wake("首次启动内部指令", `first-activation:${roleId}`);
    const budget = wake("内部任务目标", undefined, "budget_resume");
    for (const id of ["reflection:idle:1", "reflection:memory:2", "reflection:evening:3", "coplay/demo", "dialogue-1", "role-exchange:1", "unknown-internal"]) {
      wake("内部唤醒指令", id);
    }
    const projected = [...store.listFeedWakes(2), ...store.listFeedWakes(2, 2)];
    assert.deepEqual(projected.map(w => [w.wakeId, w.displayIntent]), [
      [budget.wakeId, null], [first.wakeId, null], [actual.wakeId, actual.intent],
    ]);
    assert.equal(store.listWakes().length, 10);
    assert.deepEqual(projected.map(w => w.canCancel), [false, false, true]);
    for (const id of [first.wakeId, budget.wakeId, "reflection:memory:2", "coplay/demo"]) {
      assert.throws(() => store.cancelWake(id), { code: "AUTONOMY_WAKE_NOT_CANCELLABLE" });
      assert.equal(store.getWake(id).status, "pending");
    }
    assert.equal(store.cancelWake(actual.wakeId).status, "cancelled");
    assert.equal(store.listFeedWakes().find(row => row.wakeId === actual.wakeId)?.canCancel, false);
    assert.throws(() => store.cancelWake(actual.wakeId), { code: "AUTONOMY_WAKE_NOT_PENDING" });
  } finally {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("动态和迁移只关联实际发出的主动分享，软删除后不回显旧正文", () => {
  const { storage, roleId, root, mainWindowId, autonomyWindowId } = createRoleStorage();
  try {
    const { db } = storage.business;
    const store = new AutonomyStore(db, roleId);
    const conversation = new ConversationStore(db, roleId);
    const startedAt = "2026-12-02T09:00:00.000Z";
    const creation = { kind: "scheduled" as const, scheduledAt: startedAt, now: startedAt };
    const wake = store.createWake({ ...creation, intent: "内部回顾指令", wakeId: "reflection:evening:example" });
    const begun = store.beginDueWake({ windowId: autonomyWindowId, now: startedAt });
    assert.ok(begun);
    const activityId = begun.activity.activityId;
    store.updateActivity({ activityId, status: "paused", summary: "内部回顾收尾" });
    assert.deepEqual(store.listFeedActivities(), []);

    const share = conversation.appendProactiveMessage({ source: "autonomy_share", executionId: begun.execution.executionId, windowId: mainWindowId, content: "真正发出的提问" });
    const system = conversation.appendProactiveMessage({ source: "task_circuit_breaker", executionId: begun.execution.executionId, windowId: mainWindowId, content: "系统熔断及内部进度" });
    store.updateActivity({ activityId, status: "paused", sharedMessageId: system.messageId });
    // 续行更新当前执行编号后，首轮真实分享仍能回到同一活动。
    const continuation = storage.business.createExecution({ roleId, windowId: mainWindowId, triggerType: "tool_result" });
    storage.business.linkExecutionTask({ roleId, executionId: continuation.executionId, taskId: begun.taskId, relation: "continues" });
    store.updateActivity({ activityId, executionId: continuation.executionId, status: "paused" });
    const [visible] = store.listFeedActivities();
    assert.ok(visible);
    assert.equal(visible.sharedMessageId, share.messageId);
    assert.equal(visible.sharedMessage?.content, share.content);
    db.prepare("UPDATE messages SET channel = 'phone' WHERE message_id = ?").run(share.messageId);
    const phone = store.listFeedActivities()[0]!.sharedMessage;
    assert.equal(phone?.channel, "phone");
    assert.equal(phone?.content, "收到新短信");
    assert.equal(phone?.messageId, share.messageId);
    assert.doesNotMatch(JSON.stringify(store.listFeedActivities()), /真正发出的提问/);
    assert.equal(Object.hasOwn(visible, "summary"), false);
    assert.equal(store.getActivity(activityId).sharedMessageId, system.messageId);

    restoreAutonomyShareLinks(db);
    restoreAutonomyShareLinks(db);
    assert.equal(store.getActivity(activityId).sharedMessageId, share.messageId);
    db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(startedAt, share.messageId);
    assert.deepEqual(store.listFeedActivities(), []);
    assert.equal(store.listActivitiesWithShares()[0]?.sharedMessage, null);
    assert.equal(store.getWake(wake.wakeId).intent, "内部回顾指令");
  } finally {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
