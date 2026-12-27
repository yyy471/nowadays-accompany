import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { BUSINESS_SCHEMA_VERSION } from "../../src/storage/core/schema-business-base.js";
import { BUSINESS_SCHEMA_V75_SQL, openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";
import { nextMobileOrdinal } from "../../src/storage/role/mobile-history.js";
import { MOBILE_MESSAGE_SCHEMA } from "../../src/storage/core/schema-mobile.js";
import { MOBILE_SYNC_SCHEMA } from "../../src/storage/core/schema-mobile-sync.js";

test("V75 主库升级为手机投影建水位，保留历史原文但不猜测旧执行授权", t => {
  const root = mkdtempDisposableSync(join(tmpdir(), "nowadays-mobile-schema-"));
  t.after(() => root.remove());
  const file = join(root.path, "business.db");
  const initial = new Database(file);
  try {
    initial.exec(BUSINESS_SCHEMA_V75_SQL);
    initial.exec(`
      PRAGMA user_version=75;
      INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
        VALUES('r','测试','旧角色','{}',1,'{}',0,'now','now');
      INSERT INTO windows(window_id,role_id,kind,source,created_at,updated_at) VALUES('w','r','main','nowadays','now','now');
      INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,channel,created_at,updated_at)
        VALUES ('a','w','user','先前的原话','nowadays','received',1,'phone','now','now'),
               ('b','w','assistant','先前的回复','nowadays','completed',2,'phone','now','now');
    `);
  } finally { initial.close(); }
  for (let n = 0; n < 2; n++) {
    const db = openBusinessDatabase(file).db;
    try {
      assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
      assert.equal(nextMobileOrdinal(db), 3);
      assert.equal(db.prepare("SELECT count(*) FROM mobile_execution_inputs").pluck().get(), 0);
      assert.equal(db.prepare("SELECT count(*) FROM mobile_submissions").pluck().get(), 0);
      assert.equal(db.prepare("SELECT content FROM messages WHERE message_id='b'").pluck().get(), "先前的回复");
      assert.deepEqual(db.pragma("foreign_key_check"), []);
    } finally { db.close(); }
  }
});

test("V77 有历史提交时升级保留幂等摘要与已读进度，不推断图片或引用权限，重复打开正常", t => {
  const root = mkdtempDisposableSync(join(tmpdir(), "nowadays-mobile-media-"));
  t.after(() => root.remove());
  const file = join(root.path, "business.db");
  const initial = new Database(file);
  try {
    initial.exec(BUSINESS_SCHEMA_V75_SQL + MOBILE_MESSAGE_SCHEMA + MOBILE_SYNC_SCHEMA);
    initial.exec(`
      PRAGMA user_version=77;
      INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
        VALUES('r','测试','旧角色','{}',1,'{}',0,'now','now');
      INSERT INTO windows(window_id,role_id,kind,source,created_at,updated_at) VALUES('w','r','main','nowadays','now','now');
      INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,channel,created_at,updated_at)
        VALUES ('a','w','user','文本','nowadays','received',1,'phone','now','now'),
               ('b','w','assistant','回复','nowadays','completed',2,'phone','now','now');
      INSERT INTO mobile_submissions VALUES('a','h','d','c','s','existing',1,1);
      INSERT INTO mobile_read_marks(message_id,revision) VALUES('b',1);
    `);
  } finally { initial.close(); }
  for (let n = 0; n < 2; n++) {
    const db = openBusinessDatabase(file).db;
    try {
      assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
      const result = db.prepare("SELECT submission_hash,attachment_id,image_hash,reply_message_id,reply_revision,image_scope FROM mobile_submissions").raw().get();
      assert.deepEqual(result, ["existing", null, null, null, null, 0]);
      assert.equal(db.prepare("SELECT revision FROM mobile_read_marks WHERE message_id='b'").pluck().get(), 1);
      assert.deepEqual(db.pragma("foreign_key_check"), []);
    } finally { db.close(); }
  }
});
