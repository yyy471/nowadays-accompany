import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { CheckpointStore } from "../../src/storage/conversation/checkpoint-store.js";
import { AppStore } from "../../src/storage/core/app-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { APP_SCHEMA_VERSION, BUSINESS_SCHEMA_VERSION, openBusinessDatabase, openAppDatabase } from "../../src/storage/core/schema.js";
import { BUSINESS_SCHEMA_V60_SQL, BUSINESS_SCHEMA_V61_SQL, BUSINESS_SCHEMA_V62_SQL, BUSINESS_SCHEMA_V63_SQL, BUSINESS_SCHEMA_V64_SQL, BUSINESS_SCHEMA_V65_SQL, BUSINESS_SCHEMA_V66_SQL, BUSINESS_SCHEMA_V67_SQL, BUSINESS_SCHEMA_V68_SQL, BUSINESS_SCHEMA_V69_SQL, BUSINESS_SCHEMA_V72_SQL, BUSINESS_SCHEMA_V73_SQL, BUSINESS_SCHEMA_V74_SQL } from "../../src/storage/core/schema-business-migrations-v2.js";
import { DiaryWriteJournalStore } from "../../src/storage/memory/diary-write-journal-store.js";

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p1-02-"));
}

test("V75 保留旧约和印象，不补造筹备或误会，重开校验防重复索引", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const file = path.join(root,randomUUID());
  const old = new Database(file);
  try {
    old.exec(BUSINESS_SCHEMA_V74_SQL);
    old.exec(`PRAGMA user_version=74;
      INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
        VALUES ('r','旅人','旧角色','{}',1,'{}',0,'now','now');
      INSERT INTO peer_memories VALUES('a','r','agreed',NULL,'旧约','["r","s"]','["ref"]','fp',NULL,'now');
      INSERT INTO peer_memories VALUES('b','r','impression','有些顾虑','初识','["r","s"]','["ref"]','fp',NULL,'now');`);
  } finally { old.close(); }
  for (let i=0;i<2;i++) {
    const {db} = openBusinessDatabase(file,{create:false});
    try {
      assert.equal(db.pragma("user_version",{simple:true}),BUSINESS_SCHEMA_VERSION);
      assert.deepEqual(db.prepare("SELECT description,preparation_quote,understanding FROM peer_memories ORDER BY id").raw().all(),
        [["旧约",null,null],["初识",null,null]]);
      assert.equal(db.prepare("SELECT COUNT(*) FROM peer_outreach").pluck().get(),0);
      if (i) db.exec("DROP INDEX idx_peer_outreach_once");
    } finally { db.close(); }
  }
  assert.throws(() => openBusinessDatabase(file),/idx_peer_outreach_once/);
});

test("V74 从已发布的 V73 升级，保留原件，不以旧房间成员推断关系，失败时回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const broken of [true,false]) {
    const file = path.join(root,randomUUID());
    const old = new Database(file);
    try {
      old.exec(BUSINESS_SCHEMA_V73_SQL);
      old.exec(`PRAGMA user_version=73;
        INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
          VALUES ('r','旅人','旧角色','{}',1,'{}',0,'now','now');
        INSERT INTO group_turn_mirrors VALUES('turn','room','旧群',1,1,'peer','同伴','早晨好','now');`);
      if (broken) old.exec("DROP INDEX idx_experience_participant");
    } finally { old.close(); }
    if (broken) {
      assert.throws(() => openBusinessDatabase(file),/SCHEMA_MIGRATION_FAILED.*idx_experience_participant/);
      const check = new Database(file);
      try {
        assert.equal(check.pragma("user_version",{simple:true}),73);
        assert.equal(check.prepare("SELECT 1 FROM sqlite_master WHERE name='peer_memories'").get(),undefined);
      } finally { check.close(); }
      continue;
    }
    for (let pass=0;pass<2;pass++) {
      const {db} = openBusinessDatabase(file,{create:false});
      try {
        assert.equal(db.pragma("user_version",{simple:true}),BUSINESS_SCHEMA_VERSION);
        assert.equal(db.prepare("SELECT content FROM group_turn_mirrors").pluck().get(),"早晨好");
        assert.equal(db.prepare("SELECT COUNT(*) FROM peer_memories").pluck().get(),0);
        if (pass) db.exec("DROP INDEX idx_experience_peer");
      } finally { db.close(); }
    }
    assert.throws(() => openBusinessDatabase(file),/idx_experience_peer/);
  }
});

test("V73 单独保存群聊渠道，旧锚不猜渠道，升级失败整笔回滚，重开检验新列", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const broken of [false, true]) {
    const file = path.join(root, randomUUID());
    const old = new Database(file);
    try {
      old.exec(BUSINESS_SCHEMA_V72_SQL);
      old.exec(`PRAGMA user_version=72;
        INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
          VALUES ('r','旅人','旧角色','{}',1,'{}',0,'now','now');
        INSERT INTO experience_references VALUES ('e','r','room','room',NULL,'turn',2,'r','now',NULL,'hash','completed',NULL,'now','now');
        INSERT INTO experience_references VALUES ('d','r','direct','window','phone','msg',1,'r','now',NULL,'hash','completed',NULL,'now','now');
        INSERT INTO experience_participants VALUES ('e','r','witness');`);
      if (broken) old.exec("DROP INDEX idx_experience_scope_time");
    } finally { old.close(); }
    if (broken) {
      assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*idx_experience_scope_time/);
      const db = new Database(file);
      try {
        assert.equal(db.pragma("user_version", { simple: true }), 72);
        assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('experience_references') WHERE name='room_channel'").get(), undefined);
      } finally { db.close(); }
      continue;
    }
    for (let pass = 0; pass < 2; pass++) {
      const { db } = openBusinessDatabase(file, { create: false });
      try {
        assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
        assert.deepEqual(db.prepare("SELECT scope_kind,channel,room_channel FROM experience_references ORDER BY evidence_id").raw().all(),
          [["direct", "phone", null], ["room", null, null]]);
        assert.deepEqual(db.prepare("SELECT participant_id FROM experience_participants").pluck().all(), ["r"]);
        assert.throws(() => db.exec("UPDATE experience_references SET room_channel='scene' WHERE evidence_id='d'"), /CHECK/);
        assert.throws(() => db.exec("UPDATE experience_references SET room_channel='other' WHERE evidence_id='e'"), /CHECK/);
        // V74 的渠道索引依赖此列，构造缺列旧库时要先解除索引依赖。
        if (pass) db.exec("DROP INDEX idx_experience_peer_channel; ALTER TABLE experience_references DROP COLUMN room_channel");
      } finally { db.close(); }
    }
    assert.throws(() => openBusinessDatabase(file), /SCHEMA_COLUMN_MISSING:experience_references.room_channel/);
  }
});

test("真实 V61 逐版升级 V71，保留旧日记，重复打开并按角色级联清理日志", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "business.sqlite");
  const old = new Database(file);
  try {
    old.exec(BUSINESS_SCHEMA_V61_SQL);
    old.exec(`PRAGMA user_version=61;
      INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
        VALUES ('r','阿临','旧角色','{}',1,'{}',0,'now','now');
      INSERT INTO diaries VALUES ('d','r','diaries/old.md','旧日记','old','now','2026-12-01','now','now');`);
    assert.equal(tableNames(old).includes("diary_write_journal"), false);
  } finally { old.close(); }
  for (let pass = 0; pass < 2; pass++) {
    const { db } = openBusinessDatabase(file, { create: false });
    try {
      assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
      assert.equal(db.prepare("SELECT content FROM diaries").pluck().get(), "旧日记");
      assert.equal(db.prepare("SELECT count(*) FROM diary_write_journal").pluck().get(), 0);
      if (!pass) continue;
      const journal = new DiaryWriteJournalStore(db, "r");
      const input = {
        operationId: "a", diaryId: "d", operationKind: "append" as const, relativePath: "diaries/old.md",
        previousHash: "old", targetHash: "new", targetContent: "新日记", eventIds: [],
        metadata: { occurredAt: "now", experienceDate: "2026-12-01" }, createdAt: "now",
      };
      const first = journal.prepare(input);
      assert.deepEqual(journal.prepare({ ...input, targetContent: "不能覆盖" }), first);
      for (const state of ["prepared", "file_committed"]) {
        if (state === "file_committed") journal.markFileCommitted("a", "now");
        assert.throws(() => journal.prepare({ ...input, operationId: "b" }), /UNIQUE constraint failed/);
      }
      journal.markCompleted("a", "now");
      assert.equal(journal.getByOperationId("a")?.targetContent, "");
      journal.prepare({ ...input, operationId: "b" });
      assert.deepEqual(journal.listPending(), [{ operationId: "b", diaryId: "d" }]);
      db.exec("DELETE FROM diaries; DELETE FROM roles");
      assert.equal(db.prepare("SELECT count(*) FROM diary_write_journal").pluck().get(), 0);
    } finally { db.close(); }
  }
});

test("新建 V71 拒绝日志缺表、缺列、错误索引及 V72，V61 损坏升级回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [sql, reason] of [
    ["DROP TABLE diary_write_journal", /SCHEMA_TABLE_MISSING:diary_write_journal/],
    ["ALTER TABLE diary_write_journal DROP COLUMN target_content", /SCHEMA_COLUMN_MISSING:diary_write_journal.target_content/],
    ["DROP INDEX idx_diary_write_pending", /SCHEMA_INDEX_MISSING:idx_diary_write_pending/],
    ["DROP INDEX idx_diary_write_recovery", /SCHEMA_INDEX_MISSING:idx_diary_write_recovery/],
    [`DROP INDEX idx_diary_write_pending; CREATE INDEX idx_diary_write_pending ON diary_write_journal(role_id,diary_id)
      WHERE state IN ('prepared','file_committed')`, /SCHEMA_INDEX_INVALID:idx_diary_write_pending/],
    [`DROP INDEX idx_diary_write_pending; CREATE UNIQUE INDEX idx_diary_write_pending ON diary_write_journal(role_id,diary_id)
      WHERE state='prepared'`, /SCHEMA_INDEX_INVALID:idx_diary_write_pending/],
    [`DROP INDEX idx_diary_write_recovery; CREATE INDEX idx_diary_write_recovery ON diary_write_journal(state,role_id,created_at)`,
      /SCHEMA_INDEX_INVALID:idx_diary_write_recovery/],
    [`PRAGMA user_version=${BUSINESS_SCHEMA_VERSION + 1}`, new RegExp(`SCHEMA_VERSION_UNSUPPORTED:${BUSINESS_SCHEMA_VERSION}:${BUSINESS_SCHEMA_VERSION + 1}`)],
  ] as const) {
    const file = path.join(root, randomUUID());
    const { db } = openBusinessDatabase(file);
    try {
      assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
      db.exec(sql);
    } finally { db.close(); }
    assert.throws(() => openBusinessDatabase(file), reason);
  }
  const file = path.join(root, "broken.sqlite");
  const old = new Database(file);
  try {
    old.exec(BUSINESS_SCHEMA_V61_SQL);
    old.exec("PRAGMA user_version=61; DROP INDEX idx_execution_output_open");
  } finally { old.close(); }
  assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*idx_execution_output_open/);
  const raw = new Database(file);
  try {
    assert.equal(raw.pragma("user_version", { simple: true }), 61);
    assert.equal(tableNames(raw).includes("diary_write_journal"), false);
  } finally { raw.close(); }
});

test("V63 从真实 V62 镜像保守回填，旧原件与见证不因重启改变，损坏时原子回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const broken of [false, true]) {
    const file = path.join(root, randomUUID());
    const old = new Database(file);
    try {
      old.exec(BUSINESS_SCHEMA_V62_SQL);
      old.exec(`PRAGMA user_version=62;
        INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
          VALUES ('r','阿临','原卡','{}',1,'{}',0,'now','now');
        INSERT INTO group_turn_mirrors VALUES('turn','room','车站',2,1,'sender','同伴','旧口令','now');
        INSERT INTO evidence_records(evidence_id,role_id,source_kind,source_id,source_status,occurred_at,local_date,role_sequence,created_at)
          VALUES ('e','r','group_turn','turn','completed','now','2026-12-01',1,'now');
        INSERT INTO evidence_processing(evidence_id,status,updated_at) VALUES ('e','pending','now');`);
      if (broken) old.exec("DROP INDEX idx_diary_write_recovery");
    } finally { old.close(); }
    if (broken) {
      assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*idx_diary_write_recovery/);
      const raw = new Database(file);
      try {
        assert.equal(raw.pragma("user_version", {simple:true}), 62);
        assert.ok(!tableNames(raw).includes("experience_references"));
      } finally { raw.close(); }
      continue;
    }
    for (let pass=0; pass<2; pass++) {
      const {db} = openBusinessDatabase(file, {create:false});
      try {
        assert.equal(db.pragma("user_version", {simple:true}), BUSINESS_SCHEMA_VERSION);
        assert.deepEqual(db.prepare("SELECT scope_kind,scope_id,source_revision,length(content_hash) AS len FROM experience_references").all(),
          [{scope_kind:"room",scope_id:"room",source_revision:2,len:64}]);
        assert.deepEqual(db.prepare("SELECT participant_id FROM experience_participants WHERE relation='witness'").pluck().all(), ["r"]);
        assert.equal(db.prepare("SELECT content FROM group_turn_mirrors").pluck().get(), "旧口令");
        assert.equal(db.prepare("SELECT status FROM evidence_processing").pluck().get(), "pending");
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally { db.close(); }
    }
  }
});

test("新建 V71 必须具备六表全列和六个按指定顺序建立的普通索引", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tables = ["experience_references", "experience_participants", "experience_derivations", "memory_fact_versions", "memory_fact_sources", "memory_derivation_invalidations"];
  const indexes = ["idx_experience_scope_time", "idx_experience_participant", "idx_experience_derivation_target", "idx_memory_fact_lookup", "idx_memory_fact_recorded", "idx_memory_invalidation_pending"];
  for (const [sql, reason] of [
    ...tables.map(table => ["DROP TABLE " + table, "SCHEMA_TABLE_MISSING:" + table] as const),
    ...indexes.map(name => ["DROP INDEX " + name, "SCHEMA_INDEX_MISSING:" + name] as const),
    ["DROP TRIGGER experience_enqueue", "SCHEMA_TRIGGER_MISSING:experience_enqueue"],
    [`DROP TABLE experience_participants;
      CREATE TABLE experience_participants(evidence_id TEXT,participant_id TEXT,relation TEXT,PRIMARY KEY(participant_id,evidence_id,relation));
      CREATE INDEX idx_experience_participant ON experience_participants(participant_id,relation,evidence_id)`,
      "SCHEMA_PRIMARY_KEY_INVALID:experience_participants"],
    ["DROP TRIGGER experience_message_story; ALTER TABLE experience_references DROP COLUMN story_time", "SCHEMA_COLUMN_MISSING:experience_references.story_time"],
    ["ALTER TABLE memory_fact_versions DROP COLUMN object_id", "SCHEMA_COLUMN_MISSING:memory_fact_versions.object_id"],
    ["DROP INDEX idx_memory_fact_recorded; CREATE INDEX idx_memory_fact_recorded ON memory_fact_versions(recorded_from,role_id,recorded_to)",
      "SCHEMA_INDEX_INVALID:idx_memory_fact_recorded"],
  ] as const) {
    const file = path.join(root, randomUUID());
    const {db} = openBusinessDatabase(file);
    try {
      assert.equal(db.pragma("user_version", {simple:true}), BUSINESS_SCHEMA_VERSION);
      for (const table of tables) assert.ok(tableNames(db).includes(table));
      db.exec(sql);
    } finally { db.close(); }
    assert.throws(() => openBusinessDatabase(file), new RegExp(reason));
  }
});

test("真实 V63 升级 V71 保持原快照，重复打开不回填任务，旧结构损坏时整笔回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const broken of [false, true]) {
    const file = path.join(root, randomUUID());
    const old = new Database(file);
    try {
      old.exec(BUSINESS_SCHEMA_V63_SQL);
      old.exec(`PRAGMA user_version=63;
        INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
          VALUES ('r','角色','设定','{}',1,'{}',0,'now','now');
        INSERT INTO windows(window_id,role_id,kind,source,created_at,updated_at) VALUES ('w','r','main','nowadays','now','now');
        INSERT INTO window_scene_states(window_id,role_id,version,state_json,updated_at)
          VALUES ('w','r',7,'{"timeAndScene":{"location":"咖啡馆"}}','now');`);
      if (broken) old.exec("DROP INDEX idx_memory_fact_lookup");
    } finally { old.close(); }
    if (broken) {
      assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*idx_memory_fact_lookup/);
      const raw = new Database(file);
      try {
        assert.equal(raw.pragma("user_version", { simple: true }), 63);
        assert.ok(!tableNames(raw).includes("scene_field_versions"));
      } finally { raw.close(); }
      continue;
    }
    for (let pass = 0; pass < 2; pass++) {
      const { db } = openBusinessDatabase(file);
      try {
        assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
        assert.equal(db.prepare("SELECT json_extract(state_json,'$.timeAndScene.location') FROM window_scene_states").pluck().get(), "咖啡馆");
        for (const name of ["scene_field_versions", "pending_scene_fields", "scene_field_dependencies"]) {
          assert.equal(db.prepare("SELECT count(*) FROM " + name).pluck().get(), 0);
        }
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally { db.close(); }
    }
  }
});

test("新建 V71 严格校验三表、列、主键、索引顺序和待处理谓词", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [sql, reason] of [
    ...["scene_field_versions", "pending_scene_fields", "scene_field_dependencies"]
      .map(table => ["DROP TABLE " + table, "SCHEMA_TABLE_MISSING:" + table] as const),
    ...["idx_scene_field_source", "idx_pending_scene_fields", "idx_scene_field_dependency"]
      .map(index => ["DROP INDEX " + index, "SCHEMA_INDEX_MISSING:" + index] as const),
    ["ALTER TABLE scene_field_versions DROP COLUMN updated_at", "SCHEMA_COLUMN_MISSING:scene_field_versions.updated_at"],
    ["ALTER TABLE pending_scene_fields DROP COLUMN stage_entry_id", "SCHEMA_COLUMN_MISSING:pending_scene_fields.stage_entry_id"],
    [`DROP TABLE scene_field_dependencies;
      CREATE TABLE scene_field_dependencies(message_id TEXT,field_key TEXT,depends_on_key TEXT,PRIMARY KEY(field_key,message_id,depends_on_key));
      CREATE INDEX idx_scene_field_dependency ON scene_field_dependencies(depends_on_key)`, "SCHEMA_PRIMARY_KEY_INVALID:scene_field_dependencies"],
    ["DROP INDEX idx_scene_field_source; CREATE INDEX idx_scene_field_source ON scene_field_versions(source_sequence,window_id)",
      "SCHEMA_INDEX_INVALID:idx_scene_field_source"],
    ...["", " WHERE status='skipped'", " WHERE status='pending' OR status='conflict'"].map(where => [
      "DROP INDEX idx_pending_scene_fields; CREATE INDEX idx_pending_scene_fields ON pending_scene_fields(status,message_id)" + where,
      "SCHEMA_INDEX_INVALID:idx_pending_scene_fields",
    ] as const),
  ] as const) {
    const file = path.join(root, randomUUID());
    const { db } = openBusinessDatabase(file);
    try { db.exec(sql); } finally { db.close(); }
    assert.throws(() => openBusinessDatabase(file), new RegExp(reason));
  }
});

test("V64 → V67 不从历史镜像产生候选，结构损坏时完整回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const damaged of [false, true]) {
    const file = path.join(root, randomUUID());
    const old = new Database(file);
    old.exec(BUSINESS_SCHEMA_V64_SQL);
    old.exec(`PRAGMA user_version=64;
      INSERT INTO group_turn_mirrors VALUES('turn','room','旧房',1,1,NULL,'玩家','旧话','now');`);
    if (damaged) old.exec("DROP INDEX idx_scene_field_source");
    old.close();
    if (damaged) {
      assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*idx_scene_field_source/);
      const raw = new Database(file);
      assert.equal(raw.pragma("user_version", { simple: true }), 64);
      assert.ok(!tableNames(raw).includes("main_stage_evidence_candidates"));
      raw.close();
      continue;
    }
    for (let pass = 0; pass < 2; pass++) {
      const { db } = openBusinessDatabase(file, { create: false });
      try {
        assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
        assert.equal(db.prepare("SELECT content FROM group_turn_mirrors").pluck().get(), "旧话");
        for (const table of ["main_stage_evidence_candidates","main_stage_candidate_sources","stage_evidence_consumptions"])
          assert.equal(db.prepare("SELECT count(*) FROM " + table).pluck().get(), 0);
      } finally { db.close(); }
    }
  }
});

test("V65 新建库拒绝候选、来源、消费记录、反向索引或唯一性损坏", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [sql, reason] of [
    ...["main_stage_evidence_candidates","main_stage_candidate_sources","stage_evidence_consumptions"]
      .map(name => ["DROP TABLE " + name, "SCHEMA_TABLE_MISSING:" + name] as const),
    ...["idx_main_stage_evidence_unique","idx_main_stage_status","idx_main_stage_source"]
      .map(name => ["DROP INDEX " + name, "SCHEMA_INDEX_MISSING:" + name] as const),
    ["ALTER TABLE main_stage_evidence_candidates DROP COLUMN reason", "SCHEMA_COLUMN_MISSING"],
    ["ALTER TABLE stage_evidence_consumptions DROP COLUMN created_at", "SCHEMA_COLUMN_MISSING"],
    ["DROP TRIGGER main_stage_source_revoked", "SCHEMA_TRIGGER_MISSING"],
    [`DROP INDEX idx_main_stage_evidence_unique; CREATE INDEX idx_main_stage_evidence_unique
      ON main_stage_evidence_candidates(role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint)`,
      "SCHEMA_INDEX_INVALID:idx_main_stage_evidence_unique"],
    [`DROP TABLE stage_evidence_consumptions; CREATE TABLE stage_evidence_consumptions(
      role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint,created_at,
      PRIMARY KEY(role_id,target_scope,stage_entry_id,rule_id,card_revision,evidence_fingerprint))`,
      "SCHEMA_PRIMARY_KEY_INVALID:stage_evidence_consumptions"],
  ] as const) {
    const file = path.join(root, randomUUID());
    const { db } = openBusinessDatabase(file);
    try { db.exec(sql); } finally { db.close(); }
    assert.throws(() => openBusinessDatabase(file), new RegExp(reason));
  }
});

test("V65 → V66 → V67 保留旧记录，V66 损坏不能跳过，失败时整笔回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [version, damaged] of [[65,false], [66,false], [66,true]] as const) {
    const file = path.join(root, randomUUID());
    const old = new Database(file);
    old.exec(version === 65 ? BUSINESS_SCHEMA_V65_SQL : BUSINESS_SCHEMA_V66_SQL);
    old.pragma("user_version=" + version);
    old.exec(`INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
      VALUES ('r','旧角色','原稿','{}',1,'{}',0,'x','x')`);
    if (version === 66) old.exec(`INSERT INTO character_threads
      (thread_id,role_id,kind,scope_key,subject_ids_json,description,status,salience,occurred_at,revision,created_at,updated_at)
      VALUES ('t','r','promise','direct','[]','旧承诺','active',1,'x',3,'x','x')`);
    if (damaged) old.exec("DROP INDEX idx_thread_source");
    old.close();
    if (damaged) {
      assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*idx_thread_source/);
      const raw = new Database(file);
      try {
        assert.equal(raw.pragma("user_version", {simple:true}), 66);
        assert.ok(!tableNames(raw).includes("learned_preferences"));
      } finally { raw.close(); }
      continue;
    }
    for (let i=0;i<2;i++) {
      const {db} = openBusinessDatabase(file);
      try {
        assert.equal(db.pragma("user_version", {simple:true}), BUSINESS_SCHEMA_VERSION);
        assert.equal(db.prepare("SELECT definition_text FROM roles").pluck().get(), "原稿");
        assert.equal(db.prepare("SELECT revision FROM character_threads").pluck().get(), version === 66 ? 3 : undefined);
        assert.equal(db.prepare("SELECT count(*) FROM learned_preferences").pluck().get(), 0);
      } finally { db.close(); }
    }
  }
});

test("V67 严查关注线与偏好六表、列、关联键、索引唯一性和部分谓词", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [sql, reason] of [
    ...["character_threads","character_thread_sources","character_thread_transitions","learned_preferences",
      "learned_preference_sources","preference_suppressions"].map(name => ["DROP TABLE " + name, "SCHEMA_TABLE_MISSING:" + name] as const),
    ...["idx_thread_eligible","idx_thread_scope","idx_thread_source","idx_thread_revision","idx_preference_live",
      "idx_preference_source","idx_preference_suppression"].map(name => ["DROP INDEX " + name, "SCHEMA_INDEX_MISSING:" + name] as const),
    ["ALTER TABLE character_threads DROP COLUMN story_deadline", "SCHEMA_COLUMN_MISSING"],
    ["ALTER TABLE learned_preferences DROP COLUMN updated_at", "SCHEMA_COLUMN_MISSING"],
    ["DROP TRIGGER experience_link_preference", "SCHEMA_TRIGGER_MISSING"],
    [`DROP INDEX idx_preference_live; CREATE UNIQUE INDEX idx_preference_live
      ON learned_preferences(role_id,subject_id,scope_key,canonical_key) WHERE status IN ('candidate','active')`,
      "SCHEMA_INDEX_INVALID:idx_preference_live"],
    [`DROP INDEX idx_preference_suppression; CREATE INDEX idx_preference_suppression
      ON preference_suppressions(role_id,scope_key,canonical_key,evidence_fingerprint)`, "SCHEMA_INDEX_INVALID:idx_preference_suppression"],
  ] as const) {
    const file = path.join(root, randomUUID());
    const {db} = openBusinessDatabase(file);
    try { db.exec(sql); } finally { db.close(); }
    assert.throws(() => openBusinessDatabase(file), new RegExp(reason));
  }
});

test("V60 至 V69 各真实旧结构逐版升级 V71，重开、日终唯一约束与旧库损坏回滚", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const schemas = [BUSINESS_SCHEMA_V60_SQL, BUSINESS_SCHEMA_V61_SQL, BUSINESS_SCHEMA_V62_SQL,
    BUSINESS_SCHEMA_V63_SQL, BUSINESS_SCHEMA_V64_SQL, BUSINESS_SCHEMA_V65_SQL, BUSINESS_SCHEMA_V66_SQL,
    BUSINESS_SCHEMA_V67_SQL, BUSINESS_SCHEMA_V68_SQL, BUSINESS_SCHEMA_V69_SQL];
  for (const [i, schema] of schemas.entries()) {
    const file = path.join(root, randomUUID());
    const raw = new Database(file);
    raw.exec(schema);
    raw.pragma("user_version=" + (60 + i));
    raw.exec(`INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
      VALUES ('r','旧角色','原稿','{}',1,'{}',0,'x','x')`);
    raw.close();
    for (let pass = 0; pass < 2; pass++) {
      const {db} = openBusinessDatabase(file);
      try {
        assert.equal(db.pragma("user_version", {simple:true}), BUSINESS_SCHEMA_VERSION);
        assert.equal(db.prepare("SELECT definition_text FROM roles").pluck().get(), "原稿");
        assert.equal(db.prepare("SELECT count(*) FROM reflection_opportunities").pluck().get(), pass);
        const insert = db.prepare(`INSERT INTO reflection_opportunities (opportunity_id,role_id,kind,local_date,eligible_at,expires_at,source_revision,idempotency_key,status,created_at,updated_at) VALUES (?, 'r','evening','2026-12-17','x',NULL,1,?,'claimed','x','x')`);
        if (!pass) insert.run("first","one");
        assert.throws(() => insert.run("second","two"), /UNIQUE/);
      } finally { db.close(); }
    }
  }
  const file = path.join(root, randomUUID());
  const old = new Database(file);
  old.exec(BUSINESS_SCHEMA_V68_SQL + "PRAGMA user_version=68; ALTER TABLE worldbook_activation_states DROP COLUMN activated_count");
  old.close();
  assert.throws(() => openBusinessDatabase(file), /SCHEMA_MIGRATION_FAILED.*activated_count/);
  const raw = new Database(file);
  try {
    assert.equal(raw.pragma("user_version",{simple:true}), 68);
    assert.ok(!tableNames(raw).includes("reflection_opportunities"));
  } finally { raw.close(); }
});

test("新建 V71 拒绝 V68/V69 缺表、缺列、缺索引、非唯一及错误晚间谓词", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  for (const [sql,reason] of [
    ["ALTER TABLE role_scene_image_settings DROP COLUMN art_style_json","SCHEMA_COLUMN_MISSING"],
    ...["worldbook_activation_states","story_progress_projections","reflection_opportunities","proactive_share_candidates"]
      .flatMap(name => [["DROP TABLE " + name,"SCHEMA_TABLE_MISSING"],["ALTER TABLE " + name + " DROP COLUMN updated_at","SCHEMA_COLUMN_MISSING"]] as const),
    ...["idx_reflection_key","idx_reflection_evening","idx_share_pending"]
      .map(name => ["DROP INDEX " + name, "SCHEMA_INDEX_MISSING"] as const),
    [`DROP INDEX idx_reflection_key; CREATE INDEX idx_reflection_key
      ON reflection_opportunities(role_id,idempotency_key)`, "SCHEMA_INDEX_INVALID"],
    [`DROP INDEX idx_reflection_evening; CREATE UNIQUE INDEX idx_reflection_evening
      ON reflection_opportunities(role_id,local_date,kind) WHERE kind='idle'`, "SCHEMA_INDEX_INVALID"],
  ] as const) {
    const file = path.join(root,randomUUID());
    const {db} = openBusinessDatabase(file);
    try {
      assert.equal(db.pragma("user_version",{simple:true}),BUSINESS_SCHEMA_VERSION);
      db.exec(sql);
    } finally { db.close(); }
    assert.throws(() => openBusinessDatabase(file),new RegExp(reason));
  }
});

function tableNames(db: Database.Database): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

async function requestRole(
  app: ReturnType<typeof createBackendApp>,
  roleId: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!app.server.listening) {
    await listen(app.server, 0, app.config.host);
  }
  const address = app.server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("SERVER_ADDRESS_UNAVAILABLE");
  }
  const response = await fetch(
    `http://127.0.0.1:${address.port}/v1/roles/${roleId}`,
    {
    signal: AbortSignal.timeout(5000),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

function errorCode(body: Record<string, unknown>): string {
  return (body.error as { code?: string } | undefined)?.code ?? "";
}

function moveDatabaseFiles(target: string, backup: string): void {
  fs.renameSync(target, backup);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(`${target}${suffix}`)) {
      fs.renameSync(`${target}${suffix}`, `${backup}${suffix}`);
    }
  }
}

function restoreDatabaseFiles(target: string, backup: string): void {
  fs.renameSync(backup, target);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(`${backup}${suffix}`)) {
      fs.renameSync(`${backup}${suffix}`, `${target}${suffix}`);
    }
  }
}

test("app and role stores initialize, persist and reopen", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  let role: RoleStorage | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
    assert.equal(config.appRoot, path.resolve(root));
    assert.equal(config.dataRoot, path.join(path.resolve(root), "data"));

    app = createBackendApp(config);
    assert.equal(app.appStore.schemaVersion, APP_SCHEMA_VERSION);
    assert.equal(app.appStore.db.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(app.appStore.db.pragma("journal_mode", { simple: true }), "wal");
    assert.deepEqual(tableNames(app.appStore.db), [
      "app_meta",
      "builtin_resource_seeds",
      "dialogue_presets",
      "engineering_executors",
      "engineering_settings",
      "group_room_avatars",
      "group_rooms",
      "image_services",
      "mobile_billing_intents",
      "mobile_cognition_invalidations",
      "mobile_cognition_policy_events",
      "mobile_contact_events",
      "mobile_live_calls",
      "mobile_live_note_scopes",
      "mobile_live_notes",
      "model_test_calls",
      "model_test_capabilities",
      "pending_token_usage",
      "resource_deletions",
      "resource_secrets",
      "resources",
      "role_activity",
      "role_deletions",
      "role_media_bindings",
      "role_transfer_publication",
      "role_transfer_selections",
      "role_transfer_snapshots",
      "roles",
      "story_calls",
      "story_library",
      "story_project",
      "story_resource_refs",
      "story_studio_images",
      "token_usage_meta",
      "token_usage_records",
      "vertex_test_routes",
      "voice_services",
    ]);

    const paths = rolePaths(config.dataRoot, randomUUID());
    role = new RoleStorage(paths);
    assert.equal(role.business.schemaVersion, BUSINESS_SCHEMA_VERSION);
    assert.equal(role.checkpoint.schemaVersion, 2);
    assert.ok(fs.existsSync(paths.workspaceDir));
    const businessTables = tableNames(role.business.db);
    assert.ok(businessTables.includes("messages"));
    assert.ok(businessTables.includes("tool_call_mode_events"));
    assert.ok(businessTables.includes("task_resource_continuations"));

    role.close();
    role = undefined;
    await app.close();
    app = undefined;

    const reopenedApp = new AppStore(config.appDatabasePath);
    const reopenedRole = new RoleStorage(paths);
    try {
      assert.equal(reopenedApp.schemaVersion, APP_SCHEMA_VERSION);
      assert.equal(reopenedRole.business.schemaVersion, BUSINESS_SCHEMA_VERSION);
      assert.equal(reopenedRole.checkpoint.schemaVersion, 2);
      assert.ok(fs.existsSync(paths.businessDatabasePath));
      assert.ok(fs.existsSync(paths.executionDatabasePath));
    } finally {
      reopenedRole.close();
      reopenedApp.close();
    }
  } finally {
    role?.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("V20 升级保留工程池与旧 Pi 账本，CLI 默认无授权", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "app.sqlite");
  const old = new AppStore(file);
  try {
    old.db.exec(`DROP TABLE engineering_executors;
      ALTER TABLE engineering_settings DROP COLUMN default_executor_id;
      ALTER TABLE engineering_settings DROP COLUMN revision;
      UPDATE engineering_settings SET mode='round_robin', allow_shell=1, members_json='[{"modelName":"A","maxTokens":4096}]';
      ALTER TABLE token_usage_records DROP COLUMN executor_id;
      ALTER TABLE token_usage_records DROP COLUMN task_id;
      ALTER TABLE token_usage_records DROP COLUMN job_id;
      INSERT INTO token_usage_records (source_call_id,local_date,occurred_at,protocol,model_name,category,status,usage_reported,input_tokens)
        VALUES ('pi:old','2026-12-01','2026-12-01','openai-chat','A','dialogue','succeeded',1,42);
      PRAGMA user_version = 20;`);
  } finally { old.close(); }
  const store = new AppStore(file);
  try {
    assert.equal(store.schemaVersion, APP_SCHEMA_VERSION);
    assert.deepEqual(store.db.prepare("SELECT * FROM engineering_settings").get(), { id: 1, default_executor_id: "pi",
      revision: 0, allow_shell: 1, mode: "round_robin", members_json: '[{"modelName":"A","maxTokens":4096}]' });
    assert.deepEqual(store.db.prepare("SELECT id,enabled,allowed_members_json FROM engineering_executors ORDER BY id").raw().all(),
      [["claude", 0, "[]"], ["codex", 0, "[]"], ["pi", 1, null]]);
    assert.deepEqual(store.db.prepare("SELECT source_call_id,input_tokens,executor_id,job_id,task_id FROM token_usage_records").raw().all(),
      [["pi:old", 42, null, null, null]]);
  } finally { store.close(); }
});

test("V1 execution database keeps legacy rows and only V2 node checkpoints can resume", () => {
  const root = tempRoot();
  const dbPath = path.join(root, "execution.sqlite");
  try {
    const legacy = new Database(dbPath);
    legacy.exec(`CREATE TABLE checkpoints (thread_id TEXT, metadata BLOB);
      INSERT INTO checkpoints VALUES ('running', '{"step":3}');
      PRAGMA user_version = 1;`);
    legacy.close();

    const checkpoints = new CheckpointStore(dbPath, { create: false });
    try {
      assert.equal(checkpoints.db.pragma("user_version", { simple: true }), 2);
      assert.deepEqual(checkpoints.db.prepare("SELECT * FROM checkpoints").get(), {
        thread_id: "running", metadata: '{"step":3}',
      });
      assert.equal(checkpoints.hasCompletedCheckpoint("running"), false);
      assert.equal(checkpoints.loadLatestCheckpoint("running"), null);
      assert.equal(checkpoints.countCheckpoints("running"), 0);
    } finally {
      checkpoints.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("health endpoint uses the shared local HTTP server", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root]);
    app = createBackendApp(config);
    const port = await listen(app.server, 0, config.host);
    const health = await fetch(`http://127.0.0.1:${port}/v1/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", version: "0.1.0" });

    const missing = await fetch(`http://127.0.0.1:${port}/v1/unknown`);
    assert.equal(missing.status, 404);
    const payload = (await missing.json()) as {
      error?: { code?: string };
    };
    assert.equal(payload.error?.code, "NOT_FOUND");
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("应用库 V27 升级保留旧房间，头像按房间独立存储并通过重开校验", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "app.sqlite");
  const db = openAppDatabase(file).db;
  db.exec("DROP TABLE group_room_avatars; PRAGMA user_version=27");
  db.prepare("INSERT INTO group_rooms(roomId,name,createdAt,metadataRevision) VALUES(?,?,?,?)")
    .run("old", "旧房间", "2026-01-01", 7);
  // 模拟升级前已有同名但不兼容的表，失败不能推进版本或丢失旧房间。
  db.exec("CREATE TABLE group_room_avatars(roomId TEXT, avatarId TEXT, data BLOB)");
  db.close();
  assert.throws(() => openAppDatabase(file), { code: "SCHEMA_MIGRATION_FAILED" });
  const legacy = new Database(file);
  assert.equal(legacy.pragma("user_version", { simple: true }), 27);
  legacy.exec("DROP TABLE group_room_avatars");
  legacy.close();
  const upgraded = openAppDatabase(file).db;
  assert.deepEqual(upgraded.prepare("SELECT name,metadataRevision FROM group_rooms").get(), { name: "旧房间", metadataRevision: 7 });
  assert.equal(upgraded.prepare("SELECT count(*) FROM group_room_avatars").pluck().get(), 0);
  upgraded.prepare("INSERT INTO group_room_avatars(roomId,avatarId,data) VALUES(?,?,?)").run("old", "a", Buffer.from("test"));
  upgraded.close();
  const reopened = openAppDatabase(file).db;
  assert.equal(reopened.prepare("SELECT avatarId FROM group_room_avatars WHERE roomId='old'").pluck().get(), "a");
  reopened.exec("DELETE FROM group_rooms WHERE roomId='old'");
  assert.equal(reopened.prepare("SELECT count(*) FROM group_room_avatars").pluck().get(), 0);
  reopened.close();
});

test("unsupported schema version is rejected instead of migrated", () => {
  const root = tempRoot();
  try {
    const dbPath = path.join(root, "app.sqlite");
    const db = new Database(dbPath);
    db.pragma("user_version = 99");
    db.close();
    assert.throws(
      () => openAppDatabase(dbPath),
      /SCHEMA_VERSION_UNSUPPORTED/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ready role with missing storage reports an error without recreating files", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
    app = createBackendApp(config);
    const role = app.services.roles.createRole({
      displayName: "缺失存储",
      definition: { text: "验证" },
    });
    const paths = rolePaths(config.dataRoot, role.roleId);
    await app.close();
    app = undefined;

    const scenarios = [
      { label: "business", target: paths.businessDatabasePath },
      { label: "execution", target: paths.executionDatabasePath },
    ];
    for (const scenario of scenarios) {
      const backup = `${scenario.target}.review-backup`;
      moveDatabaseFiles(scenario.target, backup);
      const reopened = createBackendApp(config);
      try {
        const result = await requestRole(reopened, role.roleId);
        assert.equal(result.status, 500, scenario.label);
        assert.equal(errorCode(result.body), "STORAGE_ERROR", scenario.label);
        assert.equal(fs.existsSync(scenario.target), false, scenario.label);
        assert.equal(fs.existsSync(backup), true, scenario.label);
        assert.equal(
          reopened.appStore.getRoleIndex(role.roleId)?.initStatus,
          "ready",
        );
      } finally {
        await reopened.close();
        restoreDatabaseFiles(scenario.target, backup);
      }
    }

    const healthy = createBackendApp(config);
    try {
      const result = await requestRole(healthy, role.roleId);
      assert.equal(result.status, 200);
    } finally {
      await healthy.close();
    }
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("empty or incomplete role database is not silently initialized", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
    app = createBackendApp(config);
    const role = app.services.roles.createRole({
      displayName: "空库角色",
      definition: { text: "验证" },
    });
    const paths = rolePaths(config.dataRoot, role.roleId);
    await app.close();
    app = undefined;

    const backup = `${paths.businessDatabasePath}.review-backup`;
    moveDatabaseFiles(paths.businessDatabasePath, backup);
    fs.writeFileSync(paths.businessDatabasePath, "");

    const reopened = createBackendApp(config);
    try {
      const result = await requestRole(reopened, role.roleId);
      assert.equal(result.status, 500);
      assert.equal(errorCode(result.body), "STORAGE_ERROR");
      const db = new Database(paths.businessDatabasePath, { readonly: true });
      try {
        assert.equal(db.pragma("user_version", { simple: true }), 0);
        assert.deepEqual(tableNames(db), []);
      } finally {
        db.close();
      }
    } finally {
      await reopened.close();
    }
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("index predicate string literals are compared exactly", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
    app = createBackendApp(config);
    const samples = [
      {
        name: "keyword-format-control",
        predicate: "where CAPABILITY = 'chat_model'",
        expected: 200,
      },
      {
        name: "changed-literal-case",
        predicate: "WHERE capability = 'CHAT_MODEL'",
        expected: 500,
      },
      {
        name: "changed-literal-whitespace",
        predicate: "WHERE capability = 'chat_model '",
        expected: 500,
      },
      {
        name: "changed-literal-parentheses",
        predicate: "WHERE capability = 'chat_(model)'",
        expected: 500,
      },
    ];
    const roles = samples.map((sample) =>
      app?.services.roles.createRole({
        displayName: sample.name,
        definition: { text: "验证" },
      }),
    );
    await app.close();
    app = undefined;

    for (const [index, sample] of samples.entries()) {
      const role = roles[index];
      assert.ok(role);
      const paths = rolePaths(config.dataRoot, role.roleId);
      const store = new RoleStore(paths.businessDatabasePath, {
        create: false,
      });
      store.db.exec(
        `DROP INDEX idx_role_single_chat_model; CREATE UNIQUE INDEX idx_role_single_chat_model ON role_bindings(role_id) ${sample.predicate};`,
      );
      store.close();
    }

    const reopened = createBackendApp(config);
    try {
      for (const [index, sample] of samples.entries()) {
        const role = roles[index];
        assert.ok(role);
        const result = await requestRole(reopened, role.roleId);
        assert.equal(result.status, sample.expected, sample.name);
        if (sample.expected === 500) {
          assert.equal(errorCode(result.body), "STORAGE_ERROR");
        }
      }
    } finally {
      await reopened.close();
    }
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("role database missing required columns is rejected", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
    app = createBackendApp(config);
    const role = app.services.roles.createRole({
      displayName: "缺列角色",
      definition: { text: "验证" },
    });
    const paths = rolePaths(config.dataRoot, role.roleId);
    await app.close();
    app = undefined;

    const db = new Database(paths.businessDatabasePath);
    db.exec("ALTER TABLE tool_results DROP COLUMN reconciled_at");
    db.close();

    const reopened = createBackendApp(config);
    try {
      const result = await requestRole(reopened, role.roleId);
      assert.equal(result.status, 500);
      assert.equal(errorCode(result.body), "STORAGE_ERROR");
    } finally {
      await reopened.close();
    }
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("missing or wrongly defined required indexes are rejected", async () => {
  const root = tempRoot();
  let app: ReturnType<typeof createBackendApp> | undefined;
  try {
    const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
    app = createBackendApp(config);
    const missingIndexRole = app.services.roles.createRole({
      displayName: "缺索引",
      definition: { text: "验证" },
    });
    const wrongIndexRole = app.services.roles.createRole({
      displayName: "错索引",
      definition: { text: "验证" },
    });
    const suffixIndexRole = app.services.roles.createRole({
      displayName: "谓词附加条件",
      definition: { text: "验证" },
    });
    const healthyRole = app.services.roles.createRole({
      displayName: "正常角色",
      definition: { text: "验证" },
    });
    const missingPaths = rolePaths(config.dataRoot, missingIndexRole.roleId);
    const wrongPaths = rolePaths(config.dataRoot, wrongIndexRole.roleId);
    const suffixPaths = rolePaths(config.dataRoot, suffixIndexRole.roleId);
    await app.close();
    app = undefined;

    const missingStore = new RoleStore(missingPaths.businessDatabasePath);
    missingStore.db.exec(
      "DROP INDEX idx_messages_window_submission; DROP INDEX idx_role_single_chat_model;",
    );
    missingStore.close();

    const wrongStore = new RoleStore(wrongPaths.businessDatabasePath);
    wrongStore.db.exec(
      "DROP INDEX idx_messages_window_submission; CREATE INDEX idx_messages_window_submission ON messages(window_id, submission_id);",
    );
    wrongStore.close();

    const suffixStore = new RoleStore(suffixPaths.businessDatabasePath);
    suffixStore.db.exec(
      "DROP INDEX idx_role_single_chat_model; CREATE UNIQUE INDEX idx_role_single_chat_model ON role_bindings(role_id) WHERE capability = 'chat_model' AND 0;",
    );
    suffixStore.close();

    const reopened = createBackendApp(config);
    try {
      const missing = await requestRole(reopened, missingIndexRole.roleId);
      assert.equal(missing.status, 500);
      assert.equal(errorCode(missing.body), "STORAGE_ERROR");

      const wrong = await requestRole(reopened, wrongIndexRole.roleId);
      assert.equal(wrong.status, 500);
      assert.equal(errorCode(wrong.body), "STORAGE_ERROR");

      const suffix = await requestRole(reopened, suffixIndexRole.roleId);
      assert.equal(suffix.status, 500);
      assert.equal(errorCode(suffix.body), "STORAGE_ERROR");

      const healthy = await requestRole(reopened, healthyRole.roleId);
      assert.equal(healthy.status, 200);
    } finally {
      await reopened.close();
    }
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("V57 角色库升级后默认没有待反思，重复打开保留标记", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = rolePaths(root, randomUUID());
  const storage = new RoleStorage(paths);
  try {
    storage.business.createRoleRecord({ roleId: randomUUID(), displayName: "测试", definitionText: "旧角色", definitionPayload: {}, initialState: {} });
    storage.business.db.exec("DROP TABLE pending_model_usage; DROP TABLE engineering_pending_results; ALTER TABLE roles DROP COLUMN pending_reflection_at; ALTER TABLE roles DROP COLUMN pending_reflection_immediate; PRAGMA user_version=57;");
  } finally { storage.close(); }
  const db = openBusinessDatabase(paths.businessDatabasePath, { create: false }).db;
  try {
    assert.ok(tableNames(db).includes("pending_model_usage"));
    assert.ok(tableNames(db).includes("engineering_pending_results"));
    assert.deepEqual(db.prepare("SELECT pending_reflection_at, pending_reflection_immediate FROM roles").raw().get(), [null, 0]);
    db.exec("UPDATE roles SET pending_reflection_at='2026-11-01T10:00:00.000Z', pending_reflection_immediate=1");
  } finally { db.close(); }
  const again = openBusinessDatabase(paths.businessDatabasePath, { create: false }).db;
  try {
    assert.deepEqual(again.prepare("SELECT pending_reflection_at, pending_reflection_immediate FROM roles").raw().get(), ["2026-11-01T10:00:00.000Z", 1]);
  } finally { again.close(); }
});

test("V71 升级 V72 放宽 story 时间域 CHECK 并保留 experience_link_fact 幂等触发器与旧事实", t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = rolePaths(root, randomUUID());
  const roleId = randomUUID();
  const storage = new RoleStorage(paths);
  const now = "2026-12-01T00:00:00.000Z";
  try {
    storage.business.createRoleRecord({ roleId, displayName: "测试", definitionText: "旧角色", definitionPayload: {}, initialState: {} });
    // 还原 V71 旧表约束（不含 time_domain = 'story' 豁免）并写入一条旧事实和来源关联
    storage.business.db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER IF EXISTS experience_link_fact;
      DROP TABLE memory_fact_sources;
      DROP TABLE memory_fact_versions;
      CREATE TABLE memory_fact_versions (
        fact_version_id TEXT PRIMARY KEY NOT NULL,
        role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL, predicate TEXT NOT NULL, object_id TEXT, value TEXT NOT NULL, scope_key TEXT NOT NULL,
        cardinality TEXT NOT NULL CHECK(cardinality IN ('single','multiple')),
        modality TEXT NOT NULL CHECK(modality IN ('fact','plan','transient','speculation','reported','denial')),
        time_domain TEXT NOT NULL CHECK(time_domain IN ('real_utc','story')),
        valid_from TEXT NOT NULL, valid_to TEXT, original_valid_to TEXT, recorded_from TEXT NOT NULL, recorded_to TEXT,
        confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
        status TEXT NOT NULL CHECK(status IN ('candidate','active','superseded','disputed','revoked')),
        locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)),
        authority TEXT NOT NULL CHECK(authority IN ('user','background')), reason TEXT,
        CHECK(valid_to IS NULL OR valid_to >= valid_from),
        CHECK(recorded_to IS NULL OR recorded_to >= recorded_from)
      );
      CREATE TABLE memory_fact_sources (
        fact_version_id TEXT NOT NULL REFERENCES memory_fact_versions(fact_version_id) ON DELETE CASCADE,
        evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
        PRIMARY KEY(fact_version_id, evidence_id)
      );
      CREATE TRIGGER experience_link_fact AFTER INSERT ON memory_fact_sources BEGIN
        INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'fact',NEW.fact_version_id);
      END;
      INSERT INTO experience_references(evidence_id, role_id, scope_kind, scope_id, channel, source_id, source_revision, actor_id, occurred_at, story_time, content_hash, status, revoked_reason, created_at, updated_at)
        VALUES('ev-1', '${roleId}', 'direct', 'w1', 'scene', 'm1', 1, 'player', '${now}', '第2天', 'hash1', 'completed', NULL, '${now}', '${now}');
      INSERT INTO memory_fact_versions VALUES('fv-1', '${roleId}', 'player', '位置', NULL, '车站', 'direct', 'single', 'fact', 'story', '第2天', NULL, NULL, '${now}', NULL, 0.9, 'active', 0, 'background', NULL);
      INSERT INTO memory_fact_sources VALUES('fv-1', 'ev-1');
      PRAGMA user_version = 71;
      PRAGMA foreign_keys = ON;
    `);
  } finally { storage.close(); }
  const db = openBusinessDatabase(paths.businessDatabasePath, { create: false }).db;
  try {
    assert.equal(db.pragma("user_version", { simple: true }), BUSINESS_SCHEMA_VERSION);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    // 旧行完整保留，且现在允许插入 story 自由文本区间（雨停后 -> 天黑前）
    assert.equal(db.prepare("SELECT value FROM memory_fact_versions WHERE fact_version_id='fv-1'").pluck().get(), "车站");
    db.prepare(`INSERT INTO memory_fact_versions VALUES('fv-2', ?, 'player', '避雨', NULL, '回屋', 'direct', 'single', 'fact', 'story', '雨停后', '天黑前', NULL, ?, NULL, 0.9, 'active', 0, 'background', NULL)`).run(roleId, now);
    // 重建后的 experience_link_fact 仍带 INSERT OR IGNORE：解除关联后重新关联不报主键冲突
    db.prepare("DELETE FROM memory_fact_sources WHERE fact_version_id='fv-1' AND evidence_id='ev-1'").run();
    db.prepare("INSERT INTO memory_fact_sources VALUES('fv-1', 'ev-1')").run();
  } finally { db.close(); }
});
