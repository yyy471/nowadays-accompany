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
