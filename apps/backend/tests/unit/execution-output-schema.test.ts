import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { BUSINESS_SCHEMA_VERSION } from "../../src/storage/core/schema-business-base.js";
import { BUSINESS_SCHEMA_V60_SQL, openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";

const tables = ["execution_outputs", "execution_drafts", "published_output_units", "conversation_stream_cursors", "presentation_acks"];
function database(t: TestContext) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nd-output-schema-"));
  const file = path.join(root.path, "business.sqlite");
  const opened: Database.Database[] = [];
  t.after(() => { for (const db of opened) if (db.open) db.close(); root.remove(); });
  return (raw = false) => {
    const db = raw ? new Database(file) : openBusinessDatabase(file).db;
    opened.push(db);
    return db;
  };
}

function v60(t: TestContext) {
  const open = database(t);
  const db = open(true);
  db.exec(BUSINESS_SCHEMA_V60_SQL);
  db.exec(`PRAGMA user_version=60;
    INSERT INTO roles (role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
      VALUES ('r','旅人','旧角色','{}',1,'{}',0,'now','now');
    INSERT INTO windows (window_id,role_id,kind,source,created_at,updated_at) VALUES ('w','r','custom','nowadays','now','now');
    INSERT INTO executions (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at) VALUES
      ('a','r','w','user_message','failed','now','now'),('b','r','w','user_message','completed','now','now');
    INSERT INTO messages (message_id,window_id,sender,content,source_platform,status,sequence,execution_id,created_at,updated_at) VALUES
      ('old','w','assistant','旧半句','nowadays','interrupted',1,'a','now','now'),
      ('new','w','assistant','等提取。','nowadays','completed',2,'b','now','now');
    INSERT INTO execution_stream_events (role_id,window_id,execution_id,event_type,payload_json,created_at)
      VALUES ('r','w','a','message_interrupted','{"replyMessageId":"old"}','now');
    INSERT INTO group_turn_mirrors VALUES ('turn','room','车站',1,1,'r','旅人','集合。','now');
    INSERT INTO scene_extraction_jobs (message_id,execution_id,role_id,window_id,sequence,dialogue_mode,binding_key,
      source_key,reply_key,stage_entry_id,definition_revision,preset_version,version,expected_version,reset_scene,protect_place,created_at,updated_at)
      VALUES ('new','b','r','w',2,'chat',lower(hex(zeroblob(16))),lower(hex(zeroblob(32))),lower(hex(zeroblob(32))),
        'initial',1,1,1,1,0,0,'now','now');`);
  assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name='execution_outputs'").pluck().get(), 0);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  db.close();
  return open;
}

test("空库与带中断消息、待提取任务和群房镜像的真实 V60 库均可重复打开 V71，不回填历史", t => {
  for (const legacy of [false, true]) {
    const open = legacy ? v60(t) : database(t);
    for (let pass = 0; pass < 2; pass++) {
      const db = open();
      assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
      for (const table of tables) assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0);
      assert.equal(db.prepare(`SELECT on_delete FROM pragma_foreign_key_list('execution_outputs')
        WHERE "from"='message_id' AND "table"='messages'`).pluck().get(), "SET NULL");
      if (legacy) {
        assert.equal(db.prepare("SELECT content FROM messages WHERE status='interrupted'").pluck().get(), "旧半句");
        assert.equal(db.prepare("SELECT event_type FROM execution_stream_events").pluck().get(), "message_interrupted");
        assert.equal(db.prepare("SELECT status FROM scene_extraction_jobs").pluck().get(), "pending");
        assert.equal(db.prepare("SELECT content FROM group_turn_mirrors").pluck().get(), "集合。");
      }
      assert.deepEqual(db.pragma("foreign_key_check"), []);
      db.close();
    }
  }
});

test("V60 升级校验失败回滚新表、索引和版本号", t => {
  const open = v60(t);
  const db = open(true);
  db.exec("DROP INDEX idx_scene_extraction_open");
  db.close();
  assert.throws(() => open(), /SCHEMA_MIGRATION_FAILED.*idx_scene_extraction_open/);
  const raw = open(true);
  assert.equal(raw.pragma("user_version", { simple: true }), 60);
  for (const table of tables) assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table), undefined);
  assert.equal(raw.prepare("SELECT status FROM scene_extraction_jobs").pluck().get(), "pending");
});

test("V71 拒绝 V61 发布表缺表、缺列、缺索引、伪造的部分唯一索引与未来版本", t => {
  for (const [sql, expected] of [
    ["DROP TABLE presentation_acks", /SCHEMA_TABLE_MISSING:presentation_acks/],
    ["ALTER TABLE published_output_units DROP COLUMN performance_json", /SCHEMA_COLUMN_MISSING:published_output_units.performance_json/],
    ["DROP INDEX idx_execution_output_open", /SCHEMA_INDEX_MISSING:idx_execution_output_open/],
    [`DROP INDEX idx_execution_output_open; CREATE UNIQUE INDEX idx_execution_output_open
      ON execution_outputs(execution_id) WHERE state='failed'`, /SCHEMA_INDEX_INVALID:idx_execution_output_open/],
    [`DROP INDEX idx_published_unit_segment; CREATE INDEX idx_published_unit_segment
      ON published_output_units(segment_id) WHERE segment_id IS NOT NULL`, /SCHEMA_INDEX_INVALID:idx_published_unit_segment/],
    [`DROP INDEX idx_published_unit_segment; CREATE UNIQUE INDEX idx_published_unit_segment
      ON published_output_units(segment_id) WHERE segment_id IS NULL`, /SCHEMA_INDEX_INVALID:idx_published_unit_segment/],
    [`PRAGMA user_version=${BUSINESS_SCHEMA_VERSION + 1}`, new RegExp(`SCHEMA_VERSION_UNSUPPORTED:${BUSINESS_SCHEMA_VERSION}:${BUSINESS_SCHEMA_VERSION + 1}`)],
  ] as const) {
    const open = database(t);
    const db = open();
    db.exec(sql);
    db.close();
    assert.throws(() => open(), expected);
  }
});
