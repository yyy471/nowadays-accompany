import assert from "node:assert/strict";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

test("动态所需的安排、活动与记忆批次可逐页读取，默认顺序保持一致", async () => {
  const fixture = createFixtureWithModel(new ScriptedChatModel([]));
  try {
    const storage = RoleStorage.openExisting(rolePaths(fixture.app.config.dataRoot, fixture.roleId));
    try {
      const db = storage.business.db;
      // 只测试列表读取，活动的关联记录在此隔离夹具中无需调度执行。
      db.pragma("foreign_keys = OFF");
      for (let index = 0; index < 3; index += 1) {
        const time = `2026-11-0${index + 1}T00:00:00.000Z`;
        db.prepare(`INSERT INTO autonomy_wakes
          (wake_id,role_id,kind,scheduled_at,intent,status,created_at,updated_at)
          VALUES (?,?, 'scheduled',?,?,'completed',?,?)`)
          .run(`wake-${index}`, fixture.roleId, time, `安排 ${index}`, time, time);
        db.prepare(`INSERT INTO autonomy_activities
          (activity_id,role_id,wake_id,task_id,execution_id,window_id,status,started_at,finished_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'completed',?,?,?,?)`)
          .run(`activity-${index}`, fixture.roleId, `wake-${index}`, `task-${index}`, `execution-${index}`, fixture.windowId, time, time, time, time);
        db.prepare(`INSERT INTO memory_batches
          (batch_id,role_id,status,input_from_sequence,input_to_sequence,context_budget_chars,output_reserve_chars,attempt_count,started_at,finished_at,created_at)
          VALUES (?,?,'completed',1,2,1000,100,1,?,?,?)`)
          .run(`batch-${index}`, fixture.roleId, time, time, time);
      }
    } finally { storage.close(); }
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}/v1/roles/${fixture.roleId}`;
    for (const endpoint of ["autonomy/wakes", "autonomy/activities", "memory/batches"]) {
      const read = async (query = "") => {
        const response = await fetch(`${base}/${endpoint}${query}`);
        assert.equal(response.status, 200);
        return (await response.json() as { items: unknown[] }).items;
      };
      const all = await read();
      assert.ok(all.length >= 3);
      const first = await read("?limit=1&offset=0");
      const second = await read("?limit=1&offset=1");
      assert.deepEqual([...first, ...second], all.slice(0, 2));
      assert.notDeepEqual(first, second);
      assert.equal((await fetch(`${base}/${endpoint}?offset=-1`)).status, 400);
    }
  } finally { await fixture.close(); }
});

test("分享投影只关联实际发送的主窗口分享，分页及时反映原文更新、软删除与恢复", async () => {
  const fixture = createFixtureWithModel(new ScriptedChatModel([]));
  const storage = RoleStorage.openExisting(rolePaths(fixture.app.config.dataRoot, fixture.roleId));
  try {
    const db = storage.business.db;
    db.pragma("foreign_keys = OFF");
    const time = "2026-11-01T00:00:00.000Z";
    const store = new AutonomyStore(db, fixture.roleId);
    const conversation = new ConversationStore(db, fixture.roleId);
    const other = storage.business.getOrCreateWindow({ roleId: fixture.roleId, kind: "custom", source: "nowadays-autonomy" });
    store.createWake({ kind: "scheduled", scheduledAt: time, now: time, intent: "读取笔记" });
    const begun = store.beginDueWake({ windowId: other.windowId, now: time });
    assert.ok(begun);
    const publish = (windowId: string, content: string, source?: "autonomy_share") => conversation.appendProactiveMessage({
      windowId, content, executionId: begun.execution.executionId, now: time, ...(source ? { source } : {}),
    }).messageId;
    const share = publish(fixture.windowId, "原文", "autonomy_share");
    const otherMessage = publish(other.windowId, "其他窗口", "autonomy_share");
    const ordinaryNotice = publish(fixture.windowId, "主窗口系统消息");
    store.updateActivity({ activityId: begun.activity.activityId, status: "completed", sharedMessageId: share, summary: "内部记录" });
    const insertActivity = db.prepare(`INSERT INTO autonomy_activities
      (activity_id,role_id,wake_id,task_id,execution_id,window_id,status,shared_message_id,started_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'completed',?,?,?,?)`);
    [otherMessage, ordinaryNotice, "missing"].forEach((id, index) => insertActivity.run(
      `projection-${index}`, fixture.roleId, `wake-${index}`, `task-${index}`, `exec-${index}`, fixture.windowId, id, time, time, time,
    ));
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}/v1/roles/${fixture.roleId}/autonomy/activities`;
    const read = async (query: string) => {
      const response = await fetch(`${url}${query}`);
      assert.equal(response.status, 200);
      return (await response.json() as { items: Array<{ sharedMessageId: string; sharedMessage?: { content: string; windowId: string } | null }> }).items;
    };
    assert.ok((await read("" )).every(item => !("sharedMessage" in item)));
    const projected = [...await read("?includeSharedMessage=1&limit=2&offset=0"), ...await read("?includeSharedMessage=1&limit=2&offset=2")];
    const byId = (items: typeof projected, id: string) => items.find(item => item.sharedMessageId === id)?.sharedMessage;
    assert.equal(byId(projected, share)?.content, "原文");
    assert.equal(byId(projected, share)?.windowId, fixture.windowId);
    assert.equal(byId(projected, otherMessage), null);
    assert.equal(byId(projected, ordinaryNotice), null);
    assert.equal(byId(projected, "missing"), null);
    const feed = await read("?view=feed&limit=1");
    assert.equal(feed.length, 1);
    assert.equal(byId(feed, share)?.content, "原文");
    assert.equal(Object.hasOwn(feed[0]!, "summary"), false);
    db.prepare("UPDATE messages SET content = ? WHERE message_id = ?").run("更新后", share);
    assert.equal(byId(await read("?view=feed"), share)?.content, "更新后");
    db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(time, share);
    assert.equal(byId(await read("?view=feed"), share), null);
    db.prepare("UPDATE messages SET deleted_at = NULL WHERE message_id = ?").run(share);
    assert.equal(byId(await read("?view=feed"), share)?.content, "更新后");
  } finally { storage.close(); await fixture.close(); }
});

test("反思活动与直接对话行动通过 HTTP 正确投影、解析跨角色姓名并分页", async () => {
  const fixture = createFixtureWithModel(new ScriptedChatModel([]));
  try {
    const peer = fixture.app.services.roles.createRole({
      displayName: "林汐",
      definition: { text: "测试伙伴角色" },
    });
    const storage = RoleStorage.openExisting(rolePaths(fixture.app.config.dataRoot, fixture.roleId));
    try {
      const db = storage.business.db;
      const autonomy = new AutonomyStore(db, fixture.roleId);
      const conversation = new ConversationStore(db, fixture.roleId);
      const autonomyWin = storage.business.getOrCreateWindow({
        roleId: fixture.roleId,
        kind: "custom",
        source: "nowadays-autonomy",
      });
      const t1 = "2026-12-03T12:00:00.000Z";
      autonomy.createWake({
        wakeId: "reflection:idle:http-1",
        kind: "scheduled",
        scheduledAt: t1,
        intent: "内部提示词不应该显示",
        now: t1,
      });
      const refl = autonomy.beginDueWake({ windowId: autonomyWin.windowId, now: t1 });
      assert.ok(refl);
      db.prepare(
        `INSERT INTO diaries (diary_id, role_id, relative_path, content, content_hash, occurred_at, experience_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("diary-http-1", fixture.roleId, "2026-12-03/http.md", "# 午后整理\n记下几条待办。", "h1", t1, "2026-12-03", t1, t1);
      conversation.saveInternalToolReceipt({
        executionId: refl.execution.executionId,
        windowId: autonomyWin.windowId,
        taskId: refl.taskId,
        stepKey: "s-diary",
        toolName: "diary_write",
        purpose: "autonomous",
        counted: true,
        outcome: { status: "success", adaptedResult: { diaryId: "diary-http-1", mode: "create" } },
        now: t1,
      });
      conversation.saveInternalToolReceipt({
        executionId: refl.execution.executionId,
        windowId: autonomyWin.windowId,
        taskId: refl.taskId,
        stepKey: "s-state",
        toolName: "state_update",
        purpose: "autonomous",
        counted: false,
        outcome: { status: "success", statePatch: { mood: "踏实不少", systemStatus: "normal",
          outfitDecision: "穿着系统预置日常常服（米白橙条纹短款外套搭配深蓝百褶半裙与运动鞋）" }, adaptedResult: { ok: true } },
        now: t1,
      });
      storage.business.commitExecution({
        roleId: fixture.roleId,
        executionId: refl.execution.executionId,
        stateVersionCommitted: storage.business.getRole(fixture.roleId).stateVersion,
      });
      autonomy.updateActivity({ activityId: refl.activity.activityId, status: "completed", summary: "内部总结保密" });
      autonomy.completeWake({ wakeId: refl.wake.wakeId, now: t1 });

      // 纯排程反思应被去重
      const t2 = "2026-12-03T12:10:00.000Z";
      autonomy.createWake({ wakeId: "reflection:memory:http-2", kind: "scheduled", scheduledAt: t2, intent: "记忆触发", now: t2 });
      const schedOnly = autonomy.beginDueWake({ windowId: autonomyWin.windowId, now: t2 });
      assert.ok(schedOnly);
      conversation.saveInternalToolReceipt({
        executionId: schedOnly.execution.executionId,
        windowId: autonomyWin.windowId,
        taskId: schedOnly.taskId,
        stepKey: "s-only-sched",
        toolName: "autonomy_schedule",
        purpose: "autonomous",
        counted: true,
        outcome: { status: "success", adaptedResult: { wakeId: "w-x" }, rawResponse: { intent: "稍后散步" } },
        now: t2,
      });
      storage.business.commitExecution({
        roleId: fixture.roleId,
        executionId: schedOnly.execution.executionId,
        stateVersionCommitted: storage.business.getRole(fixture.roleId).stateVersion,
      });
      autonomy.updateActivity({ activityId: schedOnly.activity.activityId, status: "completed", summary: "排程结束" });
      autonomy.completeWake({ wakeId: schedOnly.wake.wakeId, now: t2 });

      // 直接对话：1 条无工具普通聊天（应过滤），2 条包含跨角色记录读取与扩展工程（分页可见）
      const makeDirect = (goal: string, createdAt: string) => {
        const exec = storage.business.createExecution({ roleId: fixture.roleId, windowId: fixture.windowId, triggerType: "user_message" });
        const task = storage.business.createTask({ roleId: fixture.roleId, goal, origin: "user", initiatorExecutionId: exec.executionId });
        storage.business.linkExecutionTask({ roleId: fixture.roleId, executionId: exec.executionId, taskId: task.taskId, relation: "initiates" });
        db.prepare("UPDATE executions SET created_at = ? WHERE execution_id = ?").run(createdAt, exec.executionId);
        return { exec, task };
      };
      makeDirect("闲聊问好", "2026-12-03T12:20:00.000Z");

      const chatStateOnly = makeDirect("仅在对话中调整心情", "2026-12-03T12:22:00.000Z");
      conversation.saveInternalToolReceipt({
        executionId: chatStateOnly.exec.executionId,
        windowId: fixture.windowId,
        taskId: chatStateOnly.task.taskId,
        stepKey: "s-chat-state",
        toolName: "state_update",
        purpose: "user_chat",
        counted: false,
        outcome: { status: "success", statePatch: { mood: "对话状态不应入动态" }, adaptedResult: { ok: true } },
        now: "2026-12-03T12:22:01.000Z",
      });
      storage.business.commitExecution({
        roleId: fixture.roleId,
        executionId: chatStateOnly.exec.executionId,
        stateVersionCommitted: storage.business.getRole(fixture.roleId).stateVersion,
      });

      const d1 = makeDirect("帮我查查林汐的消息", "2026-12-03T12:25:00.000Z");
      const tc1 = storage.business.beginToolCall({
        roleId: fixture.roleId,
        taskId: d1.task.taskId,
        executionId: d1.exec.executionId,
        stepKey: "q1",
        toolName: "app_role_records_query",
        args: { roleId: peer.roleId, kind: "messages" },
      }).toolCall;
      storage.business.markToolCallRunning(fixture.roleId, tc1.toolCallId);
      storage.business.saveToolResult({ roleId: fixture.roleId, toolCallId: tc1.toolCallId, status: "success", adaptedResult: { items: [] } });
      storage.business.commitExecution({
        roleId: fixture.roleId,
        executionId: d1.exec.executionId,
        stateVersionCommitted: storage.business.getRole(fixture.roleId).stateVersion,
      });

      const d2 = makeDirect("发起扩展任务", "2026-12-03T12:30:00.000Z");
      const tc2 = storage.business.beginToolCall({
        roleId: fixture.roleId,
        taskId: d2.task.taskId,
        executionId: d2.exec.executionId,
        stepKey: "p1",
        toolName: "pi_task_start",
        args: { extId: "sync-notes" },
      }).toolCall;
      storage.business.markToolCallRunning(fixture.roleId, tc2.toolCallId);
      storage.business.saveToolResult({ roleId: fixture.roleId, toolCallId: tc2.toolCallId, status: "success", adaptedResult: { jobId: "j1" } });
      storage.business.commitExecution({
        roleId: fixture.roleId,
        executionId: d2.exec.executionId,
        stateVersionCommitted: storage.business.getRole(fixture.roleId).stateVersion,
      });
    } finally {
      storage.close();
    }

    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}/v1/roles/${fixture.roleId}`;

    const actRes = await fetch(`${base}/autonomy/activities?view=feed`);
    assert.equal(actRes.status, 200);
    const { items: feedActivities } = (await actRes.json()) as {
      items: Array<{ wakeId: string; origin: string; actions: Array<{ label: string; dailyText?: string; outfitDescription?: string }> }>;
    };
    assert.equal(feedActivities.length, 1);
    assert.equal(feedActivities[0]?.wakeId, "reflection:idle:http-1");
    assert.equal(feedActivities[0]?.origin, "reflection_idle");
    assert.equal(Object.hasOwn(feedActivities[0]!, "summary"), false);
    assert.deepEqual(
      feedActivities[0]?.actions.map((a) => a.label),
      ["写了日记《午后整理》", "记录了日常穿搭", "近况 · 踏实不少", "系统状态正常"],
    );
    const outfit = feedActivities[0]?.actions[1];
    assert.equal(outfit?.dailyText, "穿着米白橙条纹短款外套，搭配深蓝百褶半裙与运动鞋。");
    assert.equal(outfit?.outfitDescription, "米白橙条纹短款外套搭配深蓝百褶半裙与运动鞋");
    assert.doesNotMatch(JSON.stringify(feedActivities), /outfitDecision|系统预置|systemStatus|normal/);

    const p0 = await (await fetch(`${base}/feed/actions?limit=1&offset=0`)).json() as {
      items: Array<{ executionId: string; actions: Array<{ label: string }> }>;
    };
    const p1 = await (await fetch(`${base}/feed/actions?limit=1&offset=1`)).json() as {
      items: Array<{ executionId: string; actions: Array<{ label: string }> }>;
    };
    const allActions = await (await fetch(`${base}/feed/actions?limit=10`)).json() as {
      items: Array<{ executionId: string }>;
    };
    assert.equal(p0.items.length, 1);
    assert.equal(p1.items.length, 1);
    assert.equal(allActions.items.length, 2);
    assert.deepEqual(p0.items[0]?.actions.map((a) => a.label), ["发起了扩展工程「sync-notes」"]);
    assert.deepEqual(p1.items[0]?.actions.map((a) => a.label), ["查阅了「林汐」的对话记录"]);
    assert.equal((await fetch(`${base}/feed/actions?offset=-1`)).status, 400);
  } finally {
    await fixture.close();
  }
});
