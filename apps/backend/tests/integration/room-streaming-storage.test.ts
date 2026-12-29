import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { RoomStore } from "../../src/storage/conversation/room-store.js";

const info = { roomId: "station", name: "站台", directorModelName: null, directorResourceId: null, metadataRevision: 0, createdAt: "2026-12-17" };
const state = { version: 12, ready: false, pending: null, used: 0, presented: null, waitReason: null, seats: [] };
const v10Tables = ["room_continuity_facts", "room_continuity_index", "room_public_profiles", "room_relation_pulses", "room_summary_checkpoints"];
const v9Tables = ["room_mobile_run_steps", "room_mobile_runs", "room_mobile_exports", "room_mobile_topics",
  "room_mobile_activity", "room_mobile_interactions", "room_mobile_witnesses", "room_mobile_cognition"];
const v8Tables = ["room_interaction_resolutions", "room_interaction_parts", "room_fact_sources",
  "room_fact_events", "room_observation_index", "room_audience_events"];
const tables = ["room_published_units", "room_image_jobs", "room_effect_candidates", "room_presentation_acks"];
const indexes = ["room_image_active", "room_image_status_created", "room_image_turn"];
const interactionTables = ["room_interaction_witnesses", "room_open_interactions", "room_speaker_activity"];
const interactionIndexes = ["room_interaction_status", "room_interaction_target", "room_interaction_source", "room_interaction_resolution", "room_speaker_last"];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "room-v3-"));
  const path = join(root, "room.sqlite");
  const stores: RoomStore[] = [];
  t.after(() => {
    for (const room of stores) if (room.db.open) room.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  function open(create = false) {
    const room = new RoomStore(path, info, create ? state : undefined);
    stores.push(room);
    return room;
  }
  function prepare(version: number, damage = "") {
    const room = open(true);
    room.record("key", "send:等车");
    room.insert({ seq: 0, turnId: "t", revision: 1, speakerRoleId: null, kind: "user", trigger: "user",
      name: "我", content: "等车", segments: [], status: "completed", assetId: null, sealed: true,
      deliveryPending: true, witnesses: ["a", "b"], createdAt: info.createdAt });
    if (version < 10) for (const table of v10Tables) room.db.exec("DROP TABLE " + table);
    if (version < 9) for (const table of v9Tables) room.db.exec("DROP TABLE " + table);
    if (version < 8) for (const table of v8Tables) room.db.exec("DROP TABLE " + table);
    if (version < 7) room.db.exec("DROP TABLE room_mobile_requests; DROP TABLE room_mobile_reads");
    if (version < 6) room.db.exec("DROP TABLE room_player_inputs");
    if (version < 5) for (const table of interactionTables) room.db.exec("DROP TABLE " + table);
    if (version < 4) room.db.exec("DROP TABLE room_stage_policy; DROP TABLE room_stage_evidence_outbox");
    if (version < 3) for (const table of tables) room.db.exec("DROP TABLE " + table);
    if (version < 2) room.db.exec("DROP TABLE room_deliveries");
    else room.db.exec("INSERT INTO room_deliveries VALUES('b',1,1)");
    if (!version) room.db.exec("DROP TABLE room_scene_images");
    room.db.pragma("user_version=" + version);
    if (damage) room.db.exec(damage);
    room.db.close();
  }
  return { open, prepare, path };
}

for (const version of [0,1,2,3,4,5,6,7,8,9,10]) test("群房 V" + version + " 升级并重开，保留回执、时间线和未确认投递", t => {
  const { open, prepare } = fixture(t);
  prepare(version);
  for (let i = 0; i < 2; i++) {
    const room = open();
    assert.equal(room.db.pragma("user_version", { simple: true }), 10);
    assert.ok(room.db.prepare("SELECT turn_id,revision FROM room_mobile_reads"));
    assert.ok(room.db.prepare("SELECT chat_id,host_id,device_id,submission_id,request_hash FROM room_mobile_requests"));
    assert.ok(room.db.prepare("SELECT turn_id,original_text FROM room_player_inputs"));
    for (const table of [...interactionTables, ...v8Tables, ...v9Tables, ...v10Tables]) assert.ok(room.db.prepare("SELECT 1 FROM " + table));
    assert.equal(room.stagePolicy().policy, "isolated");
    assert.equal(room.stagePolicy().revision, 1);
    assert.deepEqual(room.pendingStageDeliveries(), []);
    assert.equal(room.read().version, 12);
    assert.deepEqual(room.operation("key"), { operation: "send:等车" });
    assert.equal(room.latest()?.content, "等车");
    assert.deepEqual(room.pendingRoles().sort(), version < 2 ? ["a", "b"] : ["b"]);
    assert.deepEqual(room.db.pragma("foreign_key_check"), []);
    assert.deepEqual(room.db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
    room.db.close();
  }
});

test("旧房间重开忽略手选单聊引用，正常保存时只清理过期字段", t => {
  const { open, prepare } = fixture(t);
  prepare(6);
  const prior = open();
  const current = { ...state, channel: "phone", premise: "约好在站台碰面。",
    seats: [{ roleId: "a", name: "小雨", present: true, assetId: null }],
    sharedWorldbook: { roleId: "a", bookId: "city", revision: 2, name: "城", entryCount: 1 } };
  const legacy = { ...current, memoryGrants: [{ roleId: "a", items: [{ evidenceId: "private-id", sourceRevision: 1 }] }] };
  prior.db.prepare("UPDATE room_scheduler_state SET data=? WHERE id=1").run(JSON.stringify(legacy));
  prior.db.close();
  const room = open();
  const loaded = room.read();
  assert.deepEqual(loaded, current);
  room.save(loaded);
  assert.deepEqual(JSON.parse(room.db.prepare("SELECT data FROM room_scheduler_state WHERE id=1").pluck().get() as string), current);
  assert.equal(room.latest()?.content, "等车");
});

test("新建 V10 校验策略约束、发布双键、图片仅活跃任务排重和进度单调性", t => {
  const room = fixture(t).open(true);
  assert.equal(room.db.pragma("user_version", { simple: true }), 10);
  for (const update of ["id=2", "policy='other'", "revision=0", "revision=1.5"])
    assert.throws(() => room.db.exec("UPDATE room_stage_policy SET " + update), /CHECK/);
  const point = { turnId: "t", revision: 2, throughOrdinal: 3 };
  room.progress("a", point, "1");
  room.progress("a", { ...point, throughOrdinal: 1 }, "2");
  room.progress("b", { ...point, throughOrdinal: 2 }, "3");
  assert.deepEqual(room.db.prepare("SELECT through_ordinal,updated_at FROM room_presentation_acks ORDER BY client_id").all(),
    [{ through_ordinal: 3, updated_at: "1" }, { through_ordinal: 2, updated_at: "3" }]);
  const insert = room.db.prepare("INSERT INTO room_published_units VALUES('t',1,?,?,'{}')");
  insert.run(0, "s");
  assert.throws(() => insert.run(0, "other"), /UNIQUE/);
  assert.throws(() => insert.run(1, "s"), /UNIQUE/);
  const anchor = { roomId: info.roomId, turnId: "t", revision: 2, layer: "background" as const, inputHash: "h" };
  room.queueImage("a", anchor, "1");
  assert.throws(() => room.queueImage("b", anchor, "1"), /UNIQUE/);
  assert.ok(room.transitionImage("a", anchor, "generating", "2"));
  assert.throws(() => room.queueImage("b", anchor, "2"), /UNIQUE/);
  for (const change of [{ roomId: "x" }, { turnId: "x" }, { revision: 3 }, { layer: "full_scene" as const }, { inputHash: "x" }])
    assert.equal(room.transitionImage("a", { ...anchor, ...change }, "succeeded", "3"), false);
  assert.ok(room.transitionImage("a", anchor, "failed", "4"));
  room.queueImage("b", anchor, "5");
  assert.equal(room.abandonImages("6"), 1);
  assert.equal(room.imageJob(point)?.status, "failed");
});

for (const [version, damage] of [
  [1, "DROP TABLE room_scene_images"],
  ...[2,3,4,5].flatMap(v => [[v, "DROP TABLE room_deliveries"], [v, "DROP INDEX room_delivery_turn"]] as const),
  ...tables.map(name => [3, "DROP TABLE " + name] as const),
  ...indexes.map(name => [3, "DROP INDEX " + name] as const),
  [3, "ALTER TABLE room_effect_candidates RENAME COLUMN data TO broken"],
  [3, "DROP INDEX room_image_active; CREATE UNIQUE INDEX room_image_active ON room_image_jobs(turn_id,revision,layer,input_hash) WHERE status='queued'"],
  [3, "DROP INDEX room_image_status_created; CREATE INDEX room_image_status_created ON room_image_jobs(created_at,status)"],
  [4, "DROP TABLE room_published_units"],
  [4, "DROP TABLE room_stage_policy"],
  [4, "DELETE FROM room_stage_policy"],
  [4, "DROP TABLE room_stage_evidence_outbox"],
  [4, "ALTER TABLE room_stage_evidence_outbox DROP COLUMN scope_json"],
  [4, "DROP INDEX room_stage_delivery_status"],
  [4, "DROP INDEX room_stage_delivery_status; CREATE INDEX room_stage_delivery_status ON room_stage_evidence_outbox(created_at,status)"],
  [5, "DROP TABLE room_published_units"],
  [5, "DROP TABLE room_stage_policy"],
  ...interactionTables.map(name => [5, "DROP TABLE " + name] as const),
  ...interactionIndexes.map(name => [5, "DROP INDEX " + name] as const),
  [5, "ALTER TABLE room_open_interactions RENAME COLUMN initiator_id TO broken"],
  [5, "ALTER TABLE room_interaction_witnesses RENAME COLUMN witness_id TO broken"],
  [5, "ALTER TABLE room_speaker_activity DROP COLUMN updated_at"],
  [5, "DROP INDEX room_interaction_target; CREATE INDEX room_interaction_target ON room_open_interactions(status,target_role_id)"],
  [6, "DROP TABLE room_player_inputs"],
  [6, "ALTER TABLE room_player_inputs RENAME COLUMN original_text TO broken"],
  [7, "DROP TABLE room_mobile_reads"],
  [7, "ALTER TABLE room_mobile_requests RENAME COLUMN request_hash TO broken"],
  ...v8Tables.map(name => [8, "DROP TABLE " + name] as const),
  [8, "DROP INDEX room_fact_origin"],
  ...v9Tables.map(name => [9, "DROP TABLE " + name] as const),
  [9, "DROP INDEX room_mobile_scope"],
  [11, ""],
] as const) test("拒绝损坏或未来群房 V" + version + " " + damage, t => {
  const { open, prepare } = fixture(t);
  prepare(version, damage);
  assert.throws(() => open(), { code: version > 10 ? "ROOM_VERSION_UNSUPPORTED" : "ROOM_STORAGE_DAMAGED" });
});

test("V4 升级冲突回滚，保留既有策略和修订，排障后可重开", t => {
  const { path, prepare, open } = fixture(t);
  prepare(4, `UPDATE room_stage_policy SET policy='allow_main_review',revision=9;
    CREATE INDEX room_speaker_last ON group_turns(seq)`);
  assert.throws(() => open(), { code: "ROOM_STORAGE_DAMAGED" });
  const db = new Database(path);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), 4);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='room_open_interactions'").pluck().get(), undefined);
    db.exec("DROP INDEX room_speaker_last");
  } finally { db.close(); }
  const room = open();
  assert.equal(room.stagePolicy().policy, "allow_main_review");
  assert.equal(room.stagePolicy().revision, 9);
});

test("V2 升级中遇到错误索引，回滚新增结构和版本", t => {
  const { path, prepare, open } = fixture(t);
  prepare(2, "CREATE INDEX room_image_active ON group_turns(seq)");
  assert.throws(() => open(), { code: "ROOM_STORAGE_DAMAGED" });
  const db = new Database(path);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), 2);
    assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name='room_published_units'").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM room_deliveries").pluck().get(), 1);
  } finally { db.close(); }
});

test("V7 升 V8 原样保留旧消息，首次访问按见证回填，重开不重复登记或重新派发", t => {
  const { open, prepare, path } = fixture(t);
  prepare(7);
  const old = new Database(path);
  old.prepare("UPDATE group_turns SET data=json_set(data,'$.content',?)").run("我们说好晚上六点出发。");
  const snapshot = old.prepare("SELECT * FROM group_turns").all();
  old.close();
  for (let pass = 0; pass < 2; pass++) {
    const next = open();
    assert.equal(next.db.prepare("SELECT count(*) FROM room_observation_index").pluck().get(), pass);
    assert.deepEqual(next.personalHistory("a", 5).facts.map(f => f.operation), ["agreed"]);
    assert.deepEqual(next.personalHistory("c", 5).facts, []);
    assert.equal(next.db.prepare("SELECT count(*) FROM room_fact_sources").pluck().get(), 1);
    assert.deepEqual(next.db.prepare("SELECT * FROM group_turns").all(), snapshot);
    assert.equal(next.db.prepare("SELECT count(*) FROM room_open_interactions").pluck().get(), 0);
    assert.deepEqual(next.pendingRoles(), ["b"]);
    assert.deepEqual(next.db.pragma("foreign_key_check"), []);
    next.db.close();
  }
});

for (const damage of ["DROP TABLE room_public_profiles", "DROP INDEX room_summary_through",
  "DROP INDEX room_pulse_direction", "DROP INDEX room_continuity_lookup", "DROP TABLE room_continuity_index"]) {
  test("V10 拒绝损坏投影 " + damage, t => {
    const { open, prepare } = fixture(t);
    prepare(10, damage);
    assert.throws(() => open(), { code: "ROOM_STORAGE_DAMAGED" });
  });
}
