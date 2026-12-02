import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { AppError } from "../../src/domain/errors.js";
import {
  createEmptyWindowSceneState,
  isSceneLedgerEmpty,
  type SceneChangeFlags,
  type WindowSceneState,
} from "../../src/domain/scene-ledger.js";
import { BUSINESS_SCHEMA_VERSION, openBusinessDatabase } from "../../src/storage/core/schema.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";

const NOW = "2026-12-01T00:00:00.000Z";

function tempDatabase(t: import("node:test").TestContext): {
  root: string;
  dbPath: string;
  db: Database.Database;
  roleId: string;
  windowId: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-scene-ledger-"));
  const dbPath = path.join(root, "business.sqlite");
  const opened = openBusinessDatabase(dbPath);
  const db = opened.db;
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const roleId = randomUUID();
  const windowId = randomUUID();
  db.prepare(
    `INSERT INTO roles
       (role_id, display_name, definition_text, definition_payload_json,
        definition_revision, state_json, state_version, created_at, updated_at)
     VALUES (?, '角色', '设定', '{}', 1, '{}', 0, ?, ?)`,
  ).run(roleId, NOW, NOW);
  db.prepare(
    `INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
     VALUES (?, ?, 'main', 'nowadays', ?, ?)`,
  ).run(windowId, roleId, NOW, NOW);
  return { root, dbPath, db, roleId, windowId };
}

function insertMessage(
  db: Database.Database,
  windowId: string,
  sequence: number,
  status = "completed",
): string {
  const messageId = randomUUID();
  db.prepare(
    `INSERT INTO messages
       (message_id, window_id, sender, content, source_platform, status,
        sequence, created_at, updated_at)
     VALUES (?, ?, 'assistant', ?, 'nowadays', ?, ?, ?, ?)`,
  ).run(messageId, windowId, `回复 ${sequence}`, status, sequence, NOW, NOW);
  return messageId;
}

function stateAt(location: string): WindowSceneState {
  const state = createEmptyWindowSceneState("story");
  state.timeAndScene.location = location;
  return state;
}

const FLAGS: SceneChangeFlags = {
  locationChanged: true,
  charactersChanged: false,
  outfitChanged: false,
  lightingChanged: false,
  majorBeat: false,
  summary: "地点变化",
};

test("无记录时返回空状态与版本 0", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const record = store.getWindowState(windowId, "story");
  assert.equal(record.version, 0);
  assert.equal(record.lastMessageId, null);
  assert.equal(record.updatedAt, null);
  assert.equal(record.state.timeAndScene.clockMode, "story");
  assert.equal(isSceneLedgerEmpty(record.state), true);
});

test("保存账本递增版本，乐观锁冲突返回 409", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);

  const first = store.saveWindowState({
    windowId,
    state: stateAt("书房"),
    lastMessageId: "m1",
    expectedVersion: 0,
    now: NOW,
  });
  assert.equal(first.version, 1);
  assert.equal(first.lastMessageId, "m1");

  assert.throws(
    () =>
      store.saveWindowState({
        windowId,
        state: stateAt("庭院"),
        expectedVersion: 0,
        now: NOW,
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "SCENE_STATE_VERSION_CONFLICT");
      return true;
    },
  );
  // 冲突写入没有落库，版本仍是 1。
  assert.equal(store.getWindowState(windowId, "story").version, 1);

  // 不传 lastMessageId 时保留既有锚点。
  const second = store.saveWindowState({
    windowId,
    state: stateAt("庭院"),
    expectedVersion: 1,
    now: NOW,
  });
  assert.equal(second.version, 2);
  assert.equal(second.lastMessageId, "m1");
});

test("重置账本可保留或清空用户锁定区", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const state = stateAt("书房");
  state.userLocked = {
    windowRules: ["保持第一人称"],
    protagonistAppearance: "灰色风衣",
  };
  store.saveWindowState({ windowId, state, expectedVersion: 0, now: NOW });

  const preserved = store.resetWindowState({
    windowId,
    dialogueMode: "story",
    preserveUserLocked: true,
    now: NOW,
  });
  assert.equal(preserved.version, 2);
  assert.equal(isSceneLedgerEmpty(preserved.state), true);
  assert.deepEqual(preserved.state.userLocked, state.userLocked);

  const cleared = store.resetWindowState({
    windowId,
    dialogueMode: "story",
    preserveUserLocked: false,
    now: NOW,
  });
  assert.equal(cleared.version, 3);
  assert.deepEqual(cleared.state.userLocked, {
    windowRules: [],
    protagonistAppearance: "",
  });
});

test("消息快照保存读取，末轮软删除后回退上一条并保留用户锁定区", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const message1 = insertMessage(db, windowId, 1);
  const message2 = insertMessage(db, windowId, 2);

  const snapshot1 = stateAt("书房");
  const snapshot2 = stateAt("庭院");
  store.saveMessageSnapshot({
    messageId: message1,
    windowId,
    sequence: 1,
    snapshot: snapshot1,
    changeFlags: FLAGS,
    now: NOW,
  });
  store.saveMessageSnapshot({
    messageId: message2,
    windowId,
    sequence: 2,
    snapshot: snapshot2,
    changeFlags: { ...FLAGS, summary: "移动到庭院" },
    now: NOW,
  });

  const stored = store.getMessageSnapshot(message1);
  assert.ok(stored);
  assert.equal(stored.windowId, windowId);
  assert.equal(stored.sequence, 1);
  assert.equal(stored.snapshot.timeAndScene.location, "书房");
  assert.deepEqual(stored.changeFlags, FLAGS);
  assert.equal(store.getMessageSnapshot(randomUUID()), null);

  // 当前用户锁定区由用户手动维护，回退不能覆盖。
  const locked = {
    windowRules: ["不要替主角说话"],
    protagonistAppearance: "黑色短发",
  };
  const live = stateAt("庭院");
  live.userLocked = locked;
  store.saveWindowState({
    windowId,
    state: live,
    lastMessageId: message2,
    expectedVersion: 0,
    now: NOW,
  });

  // 末轮消息被软删除：回退到上一条仍有效的助手消息快照。
  db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(
    NOW,
    message2,
  );
  const rolledBack = store.rollbackToLatestActiveMessage(windowId, "story", NOW);
  assert.equal(rolledBack.state.timeAndScene.location, "书房");
  assert.deepEqual(rolledBack.state.userLocked, locked);
  assert.equal(rolledBack.version, 2);
  // 锚点指向实际回退到的上一条有效助手消息，而非固定清空。
  assert.equal(rolledBack.lastMessageId, message1);
  assert.equal(
    store.getWindowState(windowId, "story").lastMessageId,
    message1,
  );

  // 连第一条也被删除：回到空状态，但锁定区仍保留。
  db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(
    NOW,
    message1,
  );
  const empty = store.rollbackToLatestActiveMessage(windowId, "story", NOW);
  assert.equal(isSceneLedgerEmpty(empty.state), true);
  assert.deepEqual(empty.state.userLocked, locked);
  assert.equal(empty.version, 3);
  assert.equal(empty.lastMessageId, null);
});

test("V37 业务库升级后补齐场景账本、索引与窗口预设列", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-scene-v38-"));
  const dbPath = path.join(root, "business.sqlite");
  t.after(() =>
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  );

  const roleId = randomUUID();
  const windowId = randomUUID();
  const initial = openBusinessDatabase(dbPath);
  try {
    initial.db
      .prepare(
        `INSERT INTO roles
           (role_id, display_name, definition_text, definition_payload_json,
            definition_revision, state_json, state_version, created_at, updated_at)
         VALUES (?, '角色', '设定', '{}', 1, '{}', 0, ?, ?)`,
      )
      .run(roleId, NOW, NOW);
    initial.db
      .prepare(
        `INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
         VALUES (?, ?, 'main', 'nowadays', ?, ?)`,
      )
      .run(windowId, roleId, NOW, NOW);
  } finally {
    initial.db.close();
  }

  // 回退到 V37 形态，再升级验证两个版本新增列。
  const legacy = new Database(dbPath);
  try {
    legacy.exec(`
      DROP TABLE message_scene_snapshots;
      DROP TABLE window_scene_states;
      ALTER TABLE windows DROP COLUMN scene_ledger_enabled;
      ALTER TABLE windows DROP COLUMN dialogue_preset_json;
      PRAGMA user_version = 37;
    `);
  } finally {
    legacy.close();
  }

  const upgraded = openBusinessDatabase(dbPath);
  try {
    assert.equal(upgraded.schemaVersion, BUSINESS_SCHEMA_VERSION);
    const windowColumns = (
      upgraded.db.pragma(`table_info("windows")`) as Array<{ name: string }>
    ).map((column) => column.name);
    assert.ok(windowColumns.includes("scene_ledger_enabled"));
    assert.ok(windowColumns.includes("dialogue_preset_json"));

    const tables = (
      upgraded.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    assert.ok(tables.includes("window_scene_states"));
    assert.ok(tables.includes("message_scene_snapshots"));

    const indexes = (
      upgraded.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    assert.ok(indexes.includes("idx_window_scene_states_role"));
    assert.ok(indexes.includes("idx_message_scene_snapshots_window_seq"));

    // 既有窗口数据保留，新列默认 NULL。
    const window = upgraded.db
      .prepare(
        "SELECT window_id, scene_ledger_enabled FROM windows WHERE window_id = ?",
      )
      .get(windowId) as
      | { window_id: string; scene_ledger_enabled: number | null }
      | undefined;
    assert.equal(window?.window_id, windowId);
    assert.equal(window?.scene_ledger_enabled, null);
  } finally {
    upgraded.db.close();
  }
});
