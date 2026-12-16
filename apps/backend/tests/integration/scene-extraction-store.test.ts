import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { TRANSFER_TABLES } from "../../src/application/transfer/role-transfer-data.js";
import { withReadableTransferSource } from "../../src/application/transfer/role-transfer-source.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { SceneExtractionStore } from "../../src/storage/conversation/scene-extraction-store.js";
import { BUSINESS_SCHEMA_VERSION, openBusinessDatabase } from "../../src/storage/core/schema.js";

const now = "2026-12-16T10:00:00.000Z";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-extraction-"));
  const roleId = randomUUID();
  const dbPath = path.join(root, "data", "roles", roleId, "business.sqlite");
  const handles: Database.Database[] = [];
  t.after(() => {
    for (const handle of handles) if (handle.open) handle.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const open = (raw = false) => {
    const db = raw ? new Database(dbPath, { fileMustExist: true }) : openBusinessDatabase(dbPath).db;
    handles.push(db);
    return db;
  };
  const db = open();
  const makeWindow = (role = roleId) => {
    const windowId = randomUUID();
    db.prepare(`INSERT OR IGNORE INTO roles (role_id, display_name, definition_text, definition_payload_json,
      definition_revision, state_json, state_version, created_at, updated_at)
      VALUES (?, '角色', '设定', '{}', 1, '{}', 0, ?, ?)`).run(role, now, now);
    db.prepare(`INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
      VALUES (?, ?, 'custom', 'nowadays', ?, ?)`).run(windowId, role, now, now);
    return windowId;
  };
  const windowId = makeWindow();
  const turn = (version: number, window = windowId, role = roleId) => {
    const executionId = randomUUID(), messageId = randomUUID();
    const sequence = version * 3;
    db.prepare(`INSERT INTO executions (execution_id, role_id, window_id, trigger_type, status, dialogue_mode,
      dialogue_preset_version, created_at, updated_at) VALUES (?, ?, ?, 'user_message', 'completed', 'chat', 1, ?, ?)`)
      .run(executionId, role, window, now, now);
    const insert = db.prepare(`INSERT INTO messages
      (message_id, window_id, sender, channel, content, source_platform, status, sequence,
        execution_id, processed_by_execution_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'nowadays', ?, ?, ?, ?, ?, ?)`);
    insert.run(randomUUID(), window, "user", "scene", "第二条原话", "received", sequence - 1, executionId, executionId, now, now);
    insert.run(randomUUID(), window, "user", "phone", "第一条原话", "received", sequence - 2, executionId, executionId, now, now);
    insert.run(messageId, window, "assistant", "scene", "正式回复", "completed", sequence, executionId, null, now, now);
    return {
      messageId, executionId, sequence, windowId: window, dialogueMode: "chat" as const, now, version,
      stageEntryId: "initial", presetVersion: 1, definitionRevision: 1, resetScene: true, protectPlace: false,
      bindingKey: "a".repeat(32), sourceKey: "b".repeat(64), replyKey: "c".repeat(64),
    };
  };
  return { db, dbPath, open, makeWindow, turn, roleId, windowId, root, store: new SceneExtractionStore(db, roleId) };
}

test("原事务回滚不会留下任务，重复入队不覆盖已冻结的角色、锚点及策略", t => {
  const { db, store, turn, makeWindow } = fixture(t);
  assert.throws(db.transaction(() => {
    assert.equal(store.enqueue(turn(1)), true);
    throw new Error("COMMIT_REJECTED");
  }), /COMMIT_REJECTED/);
  assert.equal(store.hasOpen(), false);
  assert.equal(db.prepare("SELECT count(*) FROM messages").pluck().get(), 0);
  const first = turn(1);
  const another = turn(2);
  assert.equal(store.enqueue({ ...first, sequence: first.sequence + 1 }), false);
  assert.equal(store.enqueue({ ...first, windowId: makeWindow() }), false);
  assert.equal(store.enqueue({ ...first, executionId: another.executionId }), false);
  assert.equal(new SceneExtractionStore(db, randomUUID()).enqueue(first), false);
  assert.throws(() => store.enqueue({ ...first, bindingKey: "越权明文" }), /CHECK constraint/u);
  assert.equal(store.enqueue(first), true);
  assert.equal(store.enqueue({ ...first, version: 99, bindingKey: "d".repeat(32) }), false);
  const original = store.get(first.messageId)!;
  assert.equal(original.bindingKey, first.bindingKey);
  assert.equal(original.version, 1);
  assert.equal(original.resetScene, true);
  assert.equal(original.protectPlace, false);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM scene_extraction_jobs").all()), /原话|正式回复|越权明文/u);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  assert.equal(TRANSFER_TABLES.some(table => String(table) === "scene_extraction_jobs"), false);
});

test("同窗按序领取，跨窗互不阻塞，只有连续前台提交和后台写回才推进版本", t => {
  const { db, store, turn, makeWindow, windowId } = fixture(t);
  const a = turn(1), b = turn(2), c = turn(3);
  const sibling = turn(1, makeWindow());
  assert.ok(store.enqueue(a));
  const executing = store.claim(now)!;
  assert.equal(executing.messageId, a.messageId);
  assert.equal(executing.status, "running");
  assert.ok(store.enqueue(b));
  assert.ok(store.enqueue(c));
  assert.ok(store.enqueue(sibling));
  assert.deepEqual(store.listOpen(windowId).map(j => [j.sequence, j.expectedVersion]), [[3, 3], [6, 3], [9, 3]]);
  assert.equal(store.claim(now)?.messageId, sibling.messageId);
  assert.equal(store.claim(now), null);
  assert.equal(store.finish(sibling.messageId, "empty", now), true);
  assert.equal(store.hasOpen(sibling.windowId), false);
  assert.equal(store.finish(b.messageId, "failed", now), false);
  assert.equal(store.finish(a.messageId, "applied", now, 2), false);
  assert.throws(db.transaction(() => {
    assert.ok(store.finish(a.messageId, "applied", now, 4));
    throw new Error("AMENDMENT_ROLLBACK");
  }), /AMENDMENT_ROLLBACK/);
  assert.equal(store.get(a.messageId)?.status, "running");
  assert.equal(store.get(b.messageId)?.expectedVersion, 3);
  assert.equal(store.isOnlyAmendments(windowId, 3, 4), false);
  assert.ok(store.finish(a.messageId, "applied", now, 4));
  assert.equal(store.finish(a.messageId, "applied", now, 4), false);
  assert.equal(store.get(a.messageId)?.appliedVersion, 4);
  assert.equal(store.claim(now)?.expectedVersion, 4);
  assert.ok(store.finish(b.messageId, "applied", now, 5));
  assert.equal(store.isOnlyAmendments(windowId, 3, 5), true);
  assert.equal(store.isOnlyAmendments(windowId, 2, 5), false);
  assert.equal(store.isOnlyAmendments(sibling.windowId, 3, 5), false);
  assert.equal(store.isOnlyAmendments(windowId, 5, 3), false);
  // 第六版来自手改，不能把未结算的第三轮提升到第七版。
  const d = turn(7);
  assert.ok(store.enqueue(d));
  assert.equal(store.claim(now)?.expectedVersion, 5);
  assert.ok(store.finish(c.messageId, "stale", now));
  assert.equal(store.claim(now)?.expectedVersion, 7);
  assert.ok(store.finish(d.messageId, "failed", now));
  assert.equal(store.hasOpen(), false);
  assert.equal(store.enqueue(a), false);
});

test("重启只恢复未结算领取，旧尝试不能改写重领结果，撤销授权只处理本角色", t => {
  const { db, open, roleId, store, turn, makeWindow, windowId } = fixture(t);
  const otherId = randomUUID();
  const peer = new SceneExtractionStore(db, otherId);
  const other = turn(1, makeWindow(otherId), otherId);
  assert.ok(peer.enqueue(other));
  const a = turn(1), b = turn(2);
  assert.ok(store.enqueue(a));
  assert.ok(store.enqueue(b));
  const abandoned = store.claim(now)!;
  assert.equal(abandoned.attempt, 1);
  db.close();
  const reopened = open();
  const queue = new SceneExtractionStore(reopened, roleId);
  assert.equal(queue.claim(now), null);
  queue.recover(now);
  queue.recover(now);
  assert.equal(queue.sources(abandoned), null);
  const fresh = queue.claim(now)!;
  assert.equal(fresh.messageId, abandoned.messageId);
  assert.equal(fresh.attempt, 2);
  assert.equal(queue.sources(abandoned), null);
  assert.equal(queue.finish(a.messageId, "failed", now, undefined, abandoned.attempt), false);
  assert.equal(queue.get(other.messageId), null);
  assert.equal(queue.finish(other.messageId, "failed", now), false);
  assert.deepEqual(queue.discardOpen(now), [windowId]);
  assert.deepEqual(queue.discardOpen(now), []);
  assert.equal(queue.get(a.messageId)?.status, "stale");
  assert.equal(queue.get(b.messageId)?.status, "stale");
  assert.equal(queue.finish(a.messageId, "applied", now, 3, fresh.attempt), false);
  assert.equal(queue.sources(fresh), null);
  assert.equal(new SceneExtractionStore(reopened, otherId).claim(now)?.messageId, other.messageId);
});

test("按最终处理执行恢复多条原话，拒绝删改中的旧回复、被删来信、跨窗及错误序号", t => {
  const { db, store, turn, makeWindow } = fixture(t);
  const a = turn(1);
  assert.ok(store.enqueue(a));
  const job = store.claim(now)!;
  const sources = store.sources(job)!;
  assert.deepEqual(sources.userLines.map(m => [m.channel, m.content, m.sequence]),
    [["phone", "第一条原话", 1], ["scene", "第二条原话", 2]]);
  assert.equal(sources.reply.content, "正式回复");
  assert.equal(sources.reply.messageId, job.messageId);
  assert.equal(store.sources({ ...job, bindingKey: "d".repeat(32) }), null);
  assert.equal(store.sources({ ...job, replyKey: "e".repeat(64) }), null);
  assert.equal(store.sources({ ...job, sequence: 9 }), null);
  assert.equal(store.sources({ ...job, windowId: makeWindow() }), null);
  assert.equal(new SceneExtractionStore(db, randomUUID()).sources(job), null);
  const updateReply = db.prepare("UPDATE messages SET status=?, deleted_at=? WHERE message_id=?");
  updateReply.run("regenerating", null, job.messageId);
  assert.equal(store.sources(job), null);
  updateReply.run("completed", now, job.messageId);
  assert.equal(store.sources(job), null);
  updateReply.run("completed", null, job.messageId);
  db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(now, sources.userLines[0]!.messageId);
  assert.equal(store.sources(job), null);
  db.prepare("UPDATE messages SET deleted_at=NULL, processed_by_execution_id=NULL WHERE sender='user'").run();
  assert.equal(store.sources(job), null);
});

/** V60 仅增加表和索引。去掉本轮全部新增对象，得到带真实旧消息的 V59 库。 */
function legacy(t: TestContext) {
  const f = fixture(t);
  f.turn(1);
  f.db.exec("DROP TABLE scene_extraction_jobs; DROP INDEX idx_messages_processed_users; PRAGMA user_version=59;");
  f.db.close();
  return f;
}

test("V59 迁移只在角色包副本上升级，正式升级不回填旧任务且重复打开保持原消息", t => {
  const { open, root, roleId } = legacy(t);
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  withReadableTransferSource(config, roleId, db => {
    assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
    assert.equal(new SceneExtractionStore(db, roleId).hasOpen(), false);
  });
  const original = open(true);
  assert.equal(original.pragma("user_version", { simple: true }), 59);
  original.close();
  for (let i = 0; i < 2; i++) {
    const db = open();
    assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
    assert.equal(db.prepare("SELECT count(*) FROM scene_extraction_jobs").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM messages").pluck().get(), 3);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    db.close();
  }
});

test("升级结构校验失败回滚全部新增对象，当前版本缺失或伪造局部索引时拒绝启动", t => {
  const { open } = legacy(t);
  const broken = open(true);
  broken.exec("DROP INDEX idx_messages_window_submission;");
  broken.close();
  assert.throws(() => open(), /SCHEMA_MIGRATION_FAILED.*idx_messages_window_submission/);
  const rolledBack = open(true);
  assert.equal(rolledBack.pragma("user_version", { simple: true }), 59);
  assert.equal(rolledBack.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('scene_extraction_jobs','idx_messages_processed_users')").pluck().get(), 0);
  rolledBack.exec("CREATE UNIQUE INDEX idx_messages_window_submission ON messages (window_id, submission_id) WHERE submission_id IS NOT NULL;");
  rolledBack.close();
  const upgraded = open();
  upgraded.exec(`DROP INDEX idx_scene_extraction_open;
    CREATE INDEX idx_scene_extraction_open ON scene_extraction_jobs (role_id, window_id, sequence) WHERE status='pending';`);
  upgraded.close();
  assert.throws(() => open(), /SCHEMA_INDEX_INVALID:idx_scene_extraction_open/);
});
