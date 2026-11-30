import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type Database from "better-sqlite3";
import {
  TURN_MUTATED_PAYLOAD_VERSION,
  type ConversationStreamType,
  type TurnMutatedPayload,
} from "../../src/domain/conversation.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { BUSINESS_SCHEMA_VERSION } from "../../src/storage/core/schema.js";

interface Fixture {
  root: string;
  store: RoleStore;
  roleId: string;
  windowId: string;
  executionId: string;
}

const NOW = "2026-11-30T10:00:00.000Z";

function openStore(root: string, create = true): RoleStore {
  return new RoleStore(path.join(root, "business.sqlite"), { create });
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-dl204-schema-"));
  const store = openStore(root);
  const created = store.createRoleRecord({
    roleId: randomUUID(),
    displayName: "轮次变更同步角色",
    definitionText: "用于验证 turn_mutated 迁移与游标。",
    definitionPayload: {},
    initialState: {},
  });
  const execution = store.createExecution({
    roleId: created.role.roleId,
    windowId: created.window.windowId,
    triggerType: "user_message",
  });
  return {
    root,
    store,
    roleId: created.role.roleId,
    windowId: created.window.windowId,
    executionId: execution.executionId,
  };
}

function cleanup(fixture: Fixture): void {
  closeQuietly(fixture.store);
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

function closeQuietly(store: RoleStore): void {
  try {
    store.close();
  } catch {
    // 已在模拟重启时关闭。
  }
}

function insertEvent(
  db: Database.Database,
  fixture: Fixture,
  type: ConversationStreamType,
  payload: unknown = {},
): number {
  const result = db
    .prepare(
      `INSERT INTO execution_stream_events
         (role_id, window_id, execution_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      fixture.roleId,
      fixture.windowId,
      fixture.executionId,
      type,
      JSON.stringify(payload),
      NOW,
    );
  return Number(result.lastInsertRowid);
}

function streamEventSql(db: Database.Database): string {
  return (
    (
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'execution_stream_events'",
        )
        .get() as { sql: string | null } | undefined
    )?.sql ?? ""
  );
}

function streamCursor(db: Database.Database): number | null {
  const row = db
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'execution_stream_events'")
    .get() as { seq: number } | undefined;
  return row === undefined ? null : Number(row.seq);
}

/**
 * 把已是最新版本的角色库还原成 V36 形态：事件类型白名单不含 turn_mutated，
 * 同时显式保留原事件编号。用于模拟真实旧库升级路径。
 */
const V36_STREAM_SQL = `
ALTER TABLE execution_stream_events RENAME TO execution_stream_events_v36_old;
DROP INDEX IF EXISTS idx_execution_stream_window;
DROP INDEX IF EXISTS idx_execution_stream_execution;

CREATE TABLE execution_stream_events (
  stream_event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT REFERENCES windows(window_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'execution_started', 'message_delta', 'tool_started', 'tool_result_saved',
    'tool_backgrounded', 'message_segments', 'segment_annotations',
    'scene_image_task', 'message_completed', 'message_interrupted',
    'execution_superseded', 'execution_paused', 'execution_failed',
    'task_cancelled'
  )),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO execution_stream_events
  (stream_event_id, role_id, window_id, execution_id, event_type, payload_json, created_at)
SELECT stream_event_id, role_id, window_id, execution_id, event_type, payload_json, created_at
  FROM execution_stream_events_v36_old;

DROP TABLE execution_stream_events_v36_old;

CREATE INDEX idx_execution_stream_window
  ON execution_stream_events (window_id, stream_event_id);
CREATE INDEX idx_execution_stream_execution
  ON execution_stream_events (execution_id, stream_event_id);
`;

function downgradeToV36(fixture: Fixture, cursor: number): void {
  fixture.store.db.exec(V36_STREAM_SQL);
  // 显式回填会重置 AUTOINCREMENT 序列；恢复由调用方指定的原游标。
  fixture.store.db
    .prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'execution_stream_events'")
    .run(cursor);
  fixture.store.db.pragma("user_version = 36");
}

test("V37 升级旧库：追加 turn_mutated 白名单并保留原事件编号", () => {
  const fixture = createFixture();
  try {
    const started = insertEvent(fixture.store.db, fixture, "execution_started");
    const completed = insertEvent(fixture.store.db, fixture, "message_completed", {
      messageId: "assistant-1",
    });
    assert.match(streamEventSql(fixture.store.db), /'turn_mutated'/);

    downgradeToV36(fixture, completed);
    assert.doesNotMatch(streamEventSql(fixture.store.db), /turn_mutated/);
    fixture.store.close();

    const reopened = openStore(fixture.root, false);
    try {
      assert.equal(reopened.schemaVersion, BUSINESS_SCHEMA_VERSION);
      assert.match(streamEventSql(reopened.db), /'turn_mutated'/);

      const rows = reopened.db
        .prepare(
          "SELECT stream_event_id, event_type, payload_json FROM execution_stream_events ORDER BY stream_event_id",
        )
        .all() as Array<{
        stream_event_id: number;
        event_type: string;
        payload_json: string;
      }>;
      assert.deepEqual(
        rows.map((row) => [row.stream_event_id, row.event_type]),
        [
          [started, "execution_started"],
          [completed, "message_completed"],
        ],
      );
      assert.equal(JSON.parse(rows[1]!.payload_json).messageId, "assistant-1");

      const payload: TurnMutatedPayload = {
        messageId: "assistant-1",
        operation: "delete",
        seq: completed,
      };
      const mutated = insertEvent(
        reopened.db,
        { ...fixture, store: reopened },
        "turn_mutated",
        payload,
      );
      assert.equal(mutated, completed + 1);
      const saved = reopened.db
        .prepare(
          "SELECT event_type, payload_json FROM execution_stream_events WHERE stream_event_id = ?",
        )
        .get(mutated) as { event_type: string; payload_json: string };
      assert.equal(saved.event_type, "turn_mutated");
      assert.deepEqual(JSON.parse(saved.payload_json), payload);
    } finally {
      reopened.close();
    }
  } finally {
    cleanup(fixture);
  }
});

test("V37 重建保留 AUTOINCREMENT 游标，已删除事件编号不复用", () => {
  const fixture = createFixture();
  try {
    insertEvent(fixture.store.db, fixture, "execution_started");
    insertEvent(fixture.store.db, fixture, "message_completed");
    const removed = insertEvent(fixture.store.db, fixture, "message_interrupted");
    // 删除最高编号事件：游标仍停留在被删编号，后续编号不得复用。
    fixture.store.db
      .prepare("DELETE FROM execution_stream_events WHERE stream_event_id = ?")
      .run(removed);
    assert.equal(streamCursor(fixture.store.db), removed);

    downgradeToV36(fixture, removed);
    fixture.store.close();

    const reopened = openStore(fixture.root, false);
    try {
      assert.match(streamEventSql(reopened.db), /'turn_mutated'/);
      const highest = reopened.db
        .prepare("SELECT MAX(stream_event_id) AS id FROM execution_stream_events")
        .get() as { id: number };
      assert.equal(highest.id, removed - 1);
      assert.equal(streamCursor(reopened.db), removed);

      const nextId = insertEvent(reopened.db, { ...fixture, store: reopened }, "turn_mutated", {
        messageId: "assistant-1",
        operation: "regenerate",
      });
      assert.equal(nextId, removed + 1);
    } finally {
      reopened.close();
    }
  } finally {
    cleanup(fixture);
  }
});

test("回退 user_version 的已升级库保持数据、列与游标不变", () => {
  const fixture = createFixture();
  try {
    const first = insertEvent(fixture.store.db, fixture, "execution_started");
    const second = insertEvent(fixture.store.db, fixture, "message_completed");
    assert.match(streamEventSql(fixture.store.db), /'turn_mutated'/);
    fixture.store.db.pragma("user_version = 36");
    fixture.store.close();

    const reopened = openStore(fixture.root, false);
    try {
      assert.equal(reopened.schemaVersion, BUSINESS_SCHEMA_VERSION);
      assert.match(streamEventSql(reopened.db), /'turn_mutated'/);
      assert.deepEqual(
        (
          reopened.db.pragma("table_info(\"execution_stream_events\")") as Array<{
            name: string;
          }>
        ).map((column) => column.name),
        [
          "stream_event_id",
          "role_id",
          "window_id",
          "execution_id",
          "event_type",
          "payload_json",
          "created_at",
        ],
      );
      const ids = reopened.db
        .prepare(
          "SELECT stream_event_id FROM execution_stream_events ORDER BY stream_event_id",
        )
        .all() as Array<{ stream_event_id: number }>;
      assert.deepEqual(
        ids.map((row) => row.stream_event_id),
        [first, second],
      );
      assert.equal(streamCursor(reopened.db), second);
      assert.equal(
        insertEvent(reopened.db, { ...fixture, store: reopened }, "turn_mutated", {
          messageId: "assistant-1",
          operation: "edit",
        }),
        second + 1,
      );
    } finally {
      reopened.close();
    }
  } finally {
    cleanup(fixture);
  }
});

test("turn_mutated 载荷 v1 契约字段与操作白名单稳定", () => {
  assert.equal(TURN_MUTATED_PAYLOAD_VERSION, 1);
  const operations: TurnMutatedPayload["operation"][] = [
    "edit",
    "delete",
    "regenerate",
  ];
  assert.deepEqual(operations, ["edit", "delete", "regenerate"]);
  const streamType: ConversationStreamType = "turn_mutated";
  assert.equal(streamType, "turn_mutated");
  const payload: TurnMutatedPayload = {
    messageId: "message-1",
    operation: "edit",
    seq: 2,
  };
  assert.deepEqual(payload, { messageId: "message-1", operation: "edit", seq: 2 });
});
