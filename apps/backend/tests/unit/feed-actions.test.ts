import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import {
  hasExecutionVisibleAction,
  listFeedDialogueActions,
} from "../../src/storage/conversation/feed-actions.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";

function createRoleStorage(): {
  root: string;
  roleId: string;
  otherRoleId: string;
  mainWindowId: string;
  autonomyWindowId: string;
  storage: RoleStorage;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-feed-actions-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const roleId = randomUUID();
  const otherRoleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  const created = storage.business.createRoleRecord({
    roleId,
    displayName: "夏澄",
    definitionText: "喜欢记录与思考。",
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
    otherRoleId,
    mainWindowId: created.window.windowId,
    autonomyWindowId: autonomyWindow.windowId,
    storage,
  };
}

function createDirectExecution(
  storage: RoleStorage,
  roleId: string,
  windowId: string,
  goal: string,
): { executionId: string; taskId: string } {
  const execution = storage.business.createExecution({
    roleId,
    windowId,
    triggerType: "user_message",
  });
  const task = storage.business.createTask({
    roleId,
    goal,
    origin: "user",
    initiatorExecutionId: execution.executionId,
  });
  storage.business.linkExecutionTask({
    roleId,
    executionId: execution.executionId,
    taskId: task.taskId,
    relation: "initiates",
  });
  return { executionId: execution.executionId, taskId: task.taskId };
}

test("自主反思与共玩行动在无分享时也投影结构化动作，纯排程反思与互聊保持去重", () => {
  const fixture = createRoleStorage();
  try {
    const { roleId, otherRoleId, mainWindowId, autonomyWindowId, storage } = fixture;
    const { db } = storage.business;
    const autonomy = new AutonomyStore(db, roleId);
    const conversation = new ConversationStore(db, roleId);

    const resolveRoleName = (targetId: string) =>
      targetId === otherRoleId ? "林汐" : targetId === roleId ? "夏澄" : null;

    // 1. 独处反思（reflection:idle:*）：无分享，但写了日记、更新近况与换装、修正记忆、读技能并操作工作空间
    db.prepare(
      `INSERT INTO diaries (diary_id, role_id, relative_path, content, content_hash, occurred_at, experience_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "diary-1",
      roleId,
      "2026-12-03/01.md",
      "# 雨夜随笔\n窗外下起了小雨。",
      "hash-1",
      "2026-12-03T10:00:00.000Z",
      "2026-12-03",
      "2026-12-03T10:00:00.000Z",
      "2026-12-03T10:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO outfits (outfit_id, role_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "outfit-pajama",
      roleId,
      "棉质睡衣",
      "居家常服",
      "2026-12-03T10:00:00.000Z",
      "2026-12-03T10:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO memory_events (event_id, role_id, title, summary, subjective_experience, occurred_at_start, occurred_at_end, experience_date, lifecycle_status, refined_summary_id, version, last_supplemented_round, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, 1, 0, ?, ?)`,
    ).run(
      "event-1",
      roleId,
      "傍晚散步",
      "在河边散步",
      "心情放松",
      "2026-12-03T09:00:00.000Z",
      null,
      "2026-12-03",
      "2026-12-03T09:05:00.000Z",
      "2026-12-03T09:05:00.000Z",
    );

    autonomy.createWake({
      wakeId: "reflection:idle:1",
      kind: "scheduled",
      scheduledAt: "2026-12-03T10:00:00.000Z",
      intent: "内部反思引导词不应泄漏",
      now: "2026-12-03T09:59:00.000Z",
    });
    const idleBegun = autonomy.beginDueWake({
      windowId: autonomyWindowId,
      now: "2026-12-03T10:00:00.000Z",
    });
    assert.ok(idleBegun);

    const wsCall = storage.business.beginToolCall({
      roleId,
      taskId: idleBegun.taskId,
      executionId: idleBegun.execution.executionId,
      stepKey: "step-ws",
      toolName: "mcp_local_0_workspace_write",
      args: { path: "notes/todo.md", append: false },
    }).toolCall;
    storage.business.markToolCallRunning(roleId, wsCall.toolCallId);
    storage.business.saveToolResult({
      roleId,
      toolCallId: wsCall.toolCallId,
      status: "success",
      adaptedResult: { ok: true },
    });

    conversation.saveInternalToolReceipt({
      executionId: idleBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: idleBegun.taskId,
      stepKey: "step-diary",
      toolName: "diary_write",
      purpose: "autonomous",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { diaryId: "diary-1", mode: "create" },
      },
      now: "2026-12-03T10:00:05.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: idleBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: idleBegun.taskId,
      stepKey: "step-state",
      toolName: "state_update",
      purpose: "autonomous",
      counted: false,
      outcome: {
        status: "success",
        statePatch: {
          mood: "雨夜很安静",
          systemStatus: "normal",
          outfitDecision: "穿着棉质睡衣",
          debugInternalId: "private technical data",
          关注: { nested: "不可读数据" },
          目标: "system_ready",
          outfitId: "outfit-pajama",
          outfitReviewedOn: "2026-12-03",
        },
        adaptedResult: { ok: true },
      },
      now: "2026-12-03T10:00:06.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: idleBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: idleBegun.taskId,
      stepKey: "step-mem-fix",
      toolName: "memory_correct_event",
      purpose: "autonomous",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { eventId: "event-1" },
      },
      now: "2026-12-03T10:00:07.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: idleBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: idleBegun.taskId,
      stepKey: "step-skill-read",
      toolName: "skill_read",
      purpose: "autonomous",
      counted: true,
      outcome: {
        status: "success",
        rawResponse: { name: "weather-guide" },
        adaptedResult: { name: "weather-guide" },
      },
      now: "2026-12-03T10:00:08.000Z",
    });
    // 纯内部检索调用应被忽略，不出现在 Feed 行为里
    conversation.saveInternalToolReceipt({
      executionId: idleBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: idleBegun.taskId,
      stepKey: "step-mem-search",
      toolName: "memory_search",
      purpose: "autonomous",
      counted: true,
      outcome: { status: "success", adaptedResult: { items: [] } },
      now: "2026-12-03T10:00:09.000Z",
    });

    const roleState = storage.business.getRole(roleId);
    storage.business.commitExecution({
      roleId,
      executionId: idleBegun.execution.executionId,
      stateVersionCommitted: roleState.stateVersion,
    });
    autonomy.updateActivity({
      activityId: idleBegun.activity.activityId,
      status: "completed",
      summary: "绝不能泄露到Feed的系统反思小结",
    });

    // 2. 纯日程排程且无分享/无其他动作的内部唤醒：应因去重被隐藏
    autonomy.createWake({
      wakeId: "reflection:memory:only-schedule",
      kind: "scheduled",
      scheduledAt: "2026-12-03T10:10:00.000Z",
      intent: "记忆触发反思",
      now: "2026-12-03T10:09:00.000Z",
    });
    const scheduleOnlyBegun = autonomy.beginDueWake({
      windowId: autonomyWindowId,
      now: "2026-12-03T10:10:00.000Z",
    });
    assert.ok(scheduleOnlyBegun);
    conversation.saveInternalToolReceipt({
      executionId: scheduleOnlyBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: scheduleOnlyBegun.taskId,
      stepKey: "step-sched-only",
      toolName: "autonomy_schedule",
      purpose: "autonomous",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { wakeId: "planned-wake-1" },
        rawResponse: { intent: "晚上给用户写回信" },
      },
      now: "2026-12-03T10:10:05.000Z",
    });
    storage.business.commitExecution({
      roleId,
      executionId: scheduleOnlyBegun.execution.executionId,
      stateVersionCommitted: storage.business.getRole(roleId).stateVersion,
    });
    autonomy.updateActivity({
      activityId: scheduleOnlyBegun.activity.activityId,
      status: "completed",
      summary: "仅排程结束",
    });

    // 3. 共玩唤醒：包含扩展调用与额外排程，两个动作都应显示
    autonomy.createWake({
      wakeId: "coplay/demo-ext/session-1",
      kind: "scheduled",
      scheduledAt: "2026-12-03T10:20:00.000Z",
      intent: "内部共玩刺激提示",
      now: "2026-12-03T10:19:00.000Z",
    });
    const coplayBegun = autonomy.beginDueWake({
      windowId: autonomyWindowId,
      now: "2026-12-03T10:20:00.000Z",
    });
    assert.ok(coplayBegun);
    const extCall = storage.business.beginToolCall({
      roleId,
      taskId: coplayBegun.taskId,
      executionId: coplayBegun.execution.executionId,
      stepKey: "step-ext",
      toolName: "ext_chess__make_move",
      args: { move: "e4" },
    }).toolCall;
    storage.business.markToolCallRunning(roleId, extCall.toolCallId);
    storage.business.saveToolResult({
      roleId,
      toolCallId: extCall.toolCallId,
      status: "success",
      adaptedResult: { ok: true },
    });
    db.prepare(
      "UPDATE tool_calls SET created_at = ?, started_at = ?, finished_at = ? WHERE tool_call_id = ?",
    ).run(
      "2026-12-03T10:20:01.000Z",
      "2026-12-03T10:20:01.000Z",
      "2026-12-03T10:20:02.000Z",
      extCall.toolCallId,
    );
    conversation.saveInternalToolReceipt({
      executionId: coplayBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: coplayBegun.taskId,
      stepKey: "step-coplay-sched",
      toolName: "autonomy_schedule",
      purpose: "autonomous",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { wakeId: "planned-wake-2" },
        rawResponse: { intent: "复盘刚才的棋局" },
      },
      now: "2026-12-03T10:20:06.000Z",
    });
    storage.business.commitExecution({
      roleId,
      executionId: coplayBegun.execution.executionId,
      stateVersionCommitted: storage.business.getRole(roleId).stateVersion,
    });
    autonomy.updateActivity({
      activityId: coplayBegun.activity.activityId,
      status: "completed",
      summary: "共玩结束",
    });

    // 4. 互聊唤醒（role-exchange:*）即使调过工具也只展示 exchange 卡片，不进 feed activities
    autonomy.createWake({
      wakeId: "role-exchange:sess-1:1",
      kind: "scheduled",
      scheduledAt: "2026-12-03T10:30:00.000Z",
      intent: "角色互聊",
      now: "2026-12-03T10:29:00.000Z",
    });
    const exBegun = autonomy.beginDueWake({
      windowId: autonomyWindowId,
      now: "2026-12-03T10:30:00.000Z",
    });
    assert.ok(exBegun);
    const adminCall = storage.business.beginToolCall({
      roleId,
      taskId: exBegun.taskId,
      executionId: exBegun.execution.executionId,
      stepKey: "step-ex-admin",
      toolName: "app_role_records_query",
      args: { roleId: otherRoleId, kind: "messages" },
    }).toolCall;
    storage.business.markToolCallRunning(roleId, adminCall.toolCallId);
    storage.business.saveToolResult({
      roleId,
      toolCallId: adminCall.toolCallId,
      status: "success",
      adaptedResult: { items: [] },
    });
    storage.business.commitExecution({
      roleId,
      executionId: exBegun.execution.executionId,
      stateVersionCommitted: storage.business.getRole(roleId).stateVersion,
    });
    autonomy.updateActivity({
      activityId: exBegun.activity.activityId,
      status: "completed",
    });
    autonomy.completeWake({
      wakeId: exBegun.wake.wakeId,
      now: "2026-12-03T10:30:05.000Z",
    });

    // 5. 未完成（paused/failed）执行中的 state_update 不应展示给用户（状态未提交）
    autonomy.createWake({
      wakeId: "reflection:evening:failed-state",
      kind: "scheduled",
      scheduledAt: "2026-12-03T10:40:00.000Z",
      intent: "晚间回顾",
      now: "2026-12-03T10:39:00.000Z",
    });
    const failedStateBegun = autonomy.beginDueWake({
      windowId: autonomyWindowId,
      now: "2026-12-03T10:40:00.000Z",
    });
    assert.ok(failedStateBegun);
    conversation.saveInternalToolReceipt({
      executionId: failedStateBegun.execution.executionId,
      windowId: autonomyWindowId,
      taskId: failedStateBegun.taskId,
      stepKey: "step-uncommitted-state",
      toolName: "state_update",
      purpose: "autonomous",
      counted: false,
      outcome: {
        status: "success",
        statePatch: { mood: "未提交心情不应出现" },
        adaptedResult: { ok: true },
      },
      now: "2026-12-03T10:40:05.000Z",
    });
    conversation.interruptExecution({
      executionId: failedStateBegun.execution.executionId,
      partialText: "",
      status: "failed",
      reason: "MODEL_FAILED",
      errorCode: "MODEL_FAILED",
      keepClaimedMessages: false,
      now: "2026-12-03T10:40:06.000Z",
    });
    autonomy.updateActivity({
      activityId: failedStateBegun.activity.activityId,
      status: "failed",
    });
    autonomy.completeWake({
      wakeId: failedStateBegun.wake.wakeId,
      errorCode: "MODEL_FAILED",
      now: "2026-12-03T10:40:06.000Z",
    });

    const activities = autonomy.listFeedActivities(50, 0, resolveRoleName);
    const wakeIds = activities.map((item) => item.wakeId);
    assert.deepEqual(wakeIds, ["coplay/demo-ext/session-1", "reflection:idle:1"]);

    const coplayAct = activities[0]!;
    assert.equal(coplayAct.origin, "coplay");
    assert.deepEqual(
      coplayAct.actions.map((a) => [a.kind, a.label]),
      [
        ["extension", "使用了扩展「chess」（make_move）"],
        ["schedule", "安排了稍后：「复盘刚才的棋局」"],
      ],
    );

    const idleAct = activities[1]!;
    assert.equal(idleAct.origin, "reflection_idle");
    assert.equal(Object.hasOwn(idleAct, "summary"), false);
    const idleLabels = idleAct.actions.map((a) => a.label);
    assert.ok(idleLabels.includes("写入了工作空间文件「notes/todo.md」"));
    assert.ok(idleLabels.includes("写了日记《雨夜随笔》"));
    assert.ok(idleLabels.includes("换上了「棉质睡衣」"));
    assert.ok(idleLabels.includes("近况 · 雨夜很安静"));
    assert.ok(idleLabels.includes("系统状态正常"));
    assert.equal(idleLabels.filter(label => label === "更新了内部状态").length, 1);
    assert.deepEqual(idleAct.actions.filter(item => item.kind === "state" && item.dailyText).map(item => item.dailyText), ["雨夜很安静"]);
    assert.deepEqual(idleAct.actions.filter(item => item.kind === "outfit").map(item => item.outfitDescription), ["穿着棉质睡衣"]);
    assert.doesNotMatch(JSON.stringify(idleAct.actions), /outfitDecision|systemStatus|normal|debugInternalId|private technical data|不可读数据|system_ready/);
    assert.ok(idleLabels.includes("修正了记忆事件「傍晚散步」"));
    assert.ok(idleLabels.includes("查阅了技能「weather-guide」"));
    assert.ok(!idleLabels.some((label) => label.includes("outfitReviewedOn")));
    assert.ok(!idleLabels.some((label) => label.includes("记忆") && label.includes("search")));
    assert.equal(
      JSON.stringify(activities).includes("绝不能泄露到Feed的系统反思小结"),
      false,
    );

    // 直接对话（mainWindowId）即使执行了动作也不该出现在自主活动列表中，且 FeedActivity 不暴露 executionId
    assert.equal(Object.hasOwn(idleAct, "executionId"), false);
    const directExec = createDirectExecution(storage, roleId, mainWindowId, "普通对话");
    conversation.saveInternalToolReceipt({
      executionId: directExec.executionId,
      windowId: mainWindowId,
      taskId: directExec.taskId,
      stepKey: "step-direct-in-act-test",
      toolName: "skill_read",
      purpose: "user_chat",
      counted: true,
      outcome: { status: "success", rawResponse: { name: "direct-skill" } },
      now: "2026-12-03T10:50:00.000Z",
    });
    assert.deepEqual(
      autonomy.listFeedActivities(50, 0, resolveRoleName).map((item) => item.wakeId),
      ["coplay/demo-ext/session-1", "reflection:idle:1"],
    );
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("直接对话行动投影：过滤纯聊天/只读查询/纯排程，正确追踪后台工具、管理端 feedMeta 与分页", () => {
  const fixture = createRoleStorage();
  try {
    const { roleId, otherRoleId, mainWindowId, autonomyWindowId, storage } = fixture;
    const { db } = storage.business;
    const conversation = new ConversationStore(db, roleId);

    const resolveRoleName = (targetId: string) =>
      targetId === otherRoleId ? "林汐" : targetId === roleId ? "夏澄" : null;

    // 1. 纯文本对话与纯内部检索（memory_search + web_reading positions）-> 不产出对话行动
    const plainChat = createDirectExecution(storage, roleId, mainWindowId, "你好");
    conversation.saveInternalToolReceipt({
      executionId: plainChat.executionId,
      windowId: mainWindowId,
      taskId: plainChat.taskId,
      stepKey: "step-search",
      toolName: "memory_search",
      purpose: "user_chat",
      counted: true,
      outcome: { status: "success", adaptedResult: { items: [] } },
      now: "2026-12-03T11:00:01.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: plainChat.executionId,
      windowId: mainWindowId,
      taskId: plainChat.taskId,
      stepKey: "step-web-pos",
      toolName: "web_reading",
      purpose: "user_chat",
      counted: false,
      outcome: {
        status: "success",
        adaptedResult: { kind: "web_reading_positions", url: "https://example.com" },
      },
      now: "2026-12-03T11:00:02.000Z",
    });
    assert.equal(hasExecutionVisibleAction(db, roleId, plainChat.executionId), false);

    // 2. 纯日程排程对话 -> 不另起「对话行动」卡（避免与安排卡重复）
    const schedOnlyChat = createDirectExecution(storage, roleId, mainWindowId, "定个闹钟");
    conversation.saveInternalToolReceipt({
      executionId: schedOnlyChat.executionId,
      windowId: mainWindowId,
      taskId: schedOnlyChat.taskId,
      stepKey: "step-sched",
      toolName: "autonomy_schedule",
      purpose: "user_chat",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { wakeId: "wake-chat-1" },
        rawResponse: { intent: "一小时后提醒喝水" },
      },
      now: "2026-12-03T11:05:00.000Z",
    });
    assert.equal(hasExecutionVisibleAction(db, roleId, schedOnlyChat.executionId), false);

    // 2b. 对话期间仅更新状态或「状态+排程」均不进入动态
    const stateOnlyChat = createDirectExecution(storage, roleId, mainWindowId, "仅改状态");
    conversation.saveInternalToolReceipt({
      executionId: stateOnlyChat.executionId,
      windowId: mainWindowId,
      taskId: stateOnlyChat.taskId,
      stepKey: "step-state-only",
      toolName: "state_update",
      purpose: "user_chat",
      counted: false,
      outcome: {
        status: "success",
        statePatch: { mood: "对话心情不应入动态", outfitId: "outfit-pajama" },
        adaptedResult: { ok: true },
      },
      now: "2026-12-03T11:06:00.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: stateOnlyChat.executionId,
      windowId: mainWindowId,
      taskId: stateOnlyChat.taskId,
      stepKey: "step-state-plus-sched",
      toolName: "autonomy_schedule",
      purpose: "user_chat",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { wakeId: "wake-chat-state" },
        rawResponse: { intent: "稍后再问" },
      },
      now: "2026-12-03T11:06:01.000Z",
    });
    storage.business.commitExecution({
      roleId,
      executionId: stateOnlyChat.executionId,
      stateVersionCommitted: storage.business.getRole(roleId).stateVersion,
    });
    assert.equal(hasExecutionVisibleAction(db, roleId, stateOnlyChat.executionId), false);

    // 3. 自主窗口触发器（autonomous）不进 dialogueActions
    const autonomousExec = storage.business.createExecution({
      roleId,
      windowId: autonomyWindowId,
      triggerType: "autonomous",
    });
    const autoTask = storage.business.createTask({
      roleId,
      goal: "自主任务",
      origin: "autonomous",
      initiatorExecutionId: autonomousExec.executionId,
    });
    storage.business.linkExecutionTask({
      roleId,
      executionId: autonomousExec.executionId,
      taskId: autoTask.taskId,
      relation: "initiates",
    });
    conversation.saveInternalToolReceipt({
      executionId: autonomousExec.executionId,
      windowId: autonomyWindowId,
      taskId: autoTask.taskId,
      stepKey: "step-auto",
      toolName: "skill_read",
      purpose: "autonomous",
      counted: true,
      outcome: { status: "success", rawResponse: { name: "x" } },
      now: "2026-12-03T11:08:00.000Z",
    });

    // 4. 真实对话行动（带回复消息、admin cross-role、feedMeta、skill_run + 被中断跳过不计入）
    const activeChat = createDirectExecution(storage, roleId, mainWindowId, "帮我看看设置和资料");
    db.prepare(
      `INSERT INTO messages (message_id, window_id, sequence, sender, source_platform, status, content, execution_id, created_at, updated_at)
       VALUES (?, ?, ?, 'assistant', 'nowadays', 'completed', ?, ?, ?, ?)`,
    ).run(
      "reply-msg-1",
      mainWindowId,
      1,
      "我查完并调整好了。",
      activeChat.executionId,
      "2026-12-03T11:10:09.000Z",
      "2026-12-03T11:10:09.000Z",
    );
    const recordsCall = storage.business.beginToolCall({
      roleId,
      taskId: activeChat.taskId,
      executionId: activeChat.executionId,
      stepKey: "step-records",
      toolName: "app_role_records_query",
      args: { roleId: otherRoleId, kind: "messages" },
    }).toolCall;
    storage.business.markToolCallRunning(roleId, recordsCall.toolCallId);
    storage.business.saveToolResult({
      roleId,
      toolCallId: recordsCall.toolCallId,
      status: "success",
      adaptedResult: { items: [] },
    });

    const skippedCall = storage.business.beginToolCall({
      roleId,
      taskId: activeChat.taskId,
      executionId: activeChat.executionId,
      stepKey: "step-skipped",
      toolName: "skill_run",
      args: { skill: "should-hide" },
    }).toolCall;
    storage.business.markToolCallRunning(roleId, skippedCall.toolCallId);
    storage.business.saveToolResult({
      roleId,
      toolCallId: skippedCall.toolCallId,
      status: "failed",
      diagnosticCode: "TOOL_SKIPPED_AFTER_STOP",
      error: { code: "TOOL_SKIPPED_AFTER_STOP", message: "stopped" },
    });

    conversation.saveInternalToolReceipt({
      executionId: activeChat.executionId,
      windowId: mainWindowId,
      taskId: activeChat.taskId,
      stepKey: "step-del",
      toolName: "app_resource_delete",
      purpose: "user_chat",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { deleted: true, resourceId: "res-old" },
        feedMeta: { name: "旧本地检索MCP" },
      },
      now: "2026-12-03T11:10:04.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: activeChat.executionId,
      windowId: mainWindowId,
      taskId: activeChat.taskId,
      stepKey: "step-voice",
      toolName: "app_role_voice_toggle",
      purpose: "user_chat",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { voice: { enabled: true } },
        feedMeta: { targetRoleId: otherRoleId, enabled: true },
      },
      now: "2026-12-03T11:10:05.000Z",
    });
    conversation.saveInternalToolReceipt({
      executionId: activeChat.executionId,
      windowId: mainWindowId,
      taskId: activeChat.taskId,
      stepKey: "step-test",
      toolName: "app_model_test",
      purpose: "user_chat",
      counted: true,
      outcome: {
        status: "success",
        adaptedResult: { ok: true },
        feedMeta: { model: "gpt-test-mini" },
      },
      now: "2026-12-03T11:10:06.000Z",
    });
    // 对话同轮附带的 state_update 应从对话行动中剔除
    conversation.saveInternalToolReceipt({
      executionId: activeChat.executionId,
      windowId: mainWindowId,
      taskId: activeChat.taskId,
      stepKey: "step-chat-state-ignored",
      toolName: "state_update",
      purpose: "user_chat",
      counted: false,
      outcome: {
        status: "success",
        statePatch: { mood: "同轮状态变化不入动态" },
        adaptedResult: { ok: true },
      },
      now: "2026-12-03T11:10:07.000Z",
    });
    storage.business.commitExecution({
      roleId,
      executionId: activeChat.executionId,
      stateVersionCommitted: storage.business.getRole(roleId).stateVersion,
    });
    assert.equal(hasExecutionVisibleAction(db, roleId, activeChat.executionId), true);

    // 5. 后台工具进行中 -> status 为 running；结算后 -> completed
    const bgChat = createDirectExecution(storage, roleId, mainWindowId, "跑扩展工程");
    const piCall = storage.business.beginToolCall({
      roleId,
      taskId: bgChat.taskId,
      executionId: bgChat.executionId,
      stepKey: "step-pi",
      toolName: "pi_task_start",
      args: { extId: "notes-sync" },
    }).toolCall;
    storage.business.markToolCallRunning(roleId, piCall.toolCallId);
    conversation.interruptExecution({
      executionId: bgChat.executionId,
      partialText: "",
      status: "superseded",
      reason: "TOOL_BACKGROUNDED",
      errorCode: "TOOL_BACKGROUNDED",
      keepClaimedMessages: true,
      now: "2026-12-03T11:20:01.000Z",
    });
    // 让两条对话时间戳可预期地有序，检验分页顺序
    db.prepare("UPDATE executions SET created_at = ? WHERE execution_id = ?").run(
      "2026-12-03T11:10:00.000Z",
      activeChat.executionId,
    );
    db.prepare("UPDATE executions SET created_at = ? WHERE execution_id = ?").run(
      "2026-12-03T11:20:00.000Z",
      bgChat.executionId,
    );

    const page1 = listFeedDialogueActions(db, roleId, {
      limit: 1,
      offset: 0,
      resolveRoleName,
    });
    const page2 = listFeedDialogueActions(db, roleId, {
      limit: 1,
      offset: 1,
      resolveRoleName,
    });
    assert.equal(page1.length, 1);
    assert.equal(page2.length, 1);

    const runningCard = page1[0]!;
    assert.equal(runningCard.executionId, bgChat.executionId);
    assert.equal(runningCard.status, "running");
    assert.equal(runningCard.finishedAt, null);
    assert.deepEqual(
      runningCard.actions.map((a) => [a.status, a.label]),
      [["running", "正在发起扩展工程「notes-sync」"]],
    );

    const completedCard = page2[0]!;
    assert.equal(completedCard.executionId, activeChat.executionId);
    assert.equal(completedCard.status, "completed");
    assert.equal(completedCard.replyMessageId, "reply-msg-1");
    const completedLabels = completedCard.actions.map((a) => a.label);
    assert.ok(completedLabels.includes("查阅了「林汐」的对话记录"));
    assert.ok(completedLabels.includes("删除了资源「旧本地检索MCP」"));
    assert.ok(completedLabels.includes("开启了「林汐」的语音功能"));
    assert.ok(completedLabels.includes("测试了模型连接（gpt-test-mini）"));
    assert.ok(!completedLabels.some((l) => l.includes("should-hide")));
    assert.ok(!completedLabels.some((l) => l.includes("同轮状态变化不入动态")));

    // 后台工具完成后状态切为 completed
    storage.business.saveToolResult({
      roleId,
      toolCallId: piCall.toolCallId,
      status: "success",
      adaptedResult: { jobId: "job-1" },
    });
    const settled = listFeedDialogueActions(db, roleId, { limit: 1, offset: 0, resolveRoleName })[0]!;
    assert.equal(settled.status, "completed");
    assert.ok(settled.finishedAt !== null);
    assert.deepEqual(
      settled.actions.map((a) => [a.status, a.label]),
      [["completed", "发起了扩展工程「notes-sync」"]],
    );
  } finally {
    fixture.storage.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
