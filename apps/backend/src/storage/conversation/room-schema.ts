import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { STAGE_EVIDENCE_POLICIES } from "../../domain/stage-evidence-scope.js";

// 每个房间独立保存手机回执和已读位置。没有原始文字、设备密钥或跨房间关联。
export const roomV7 = `
  CREATE TABLE room_mobile_requests(
    chat_id TEXT NOT NULL, device_id TEXT NOT NULL, host_id TEXT NOT NULL,
    submission_id TEXT NOT NULL, operation TEXT NOT NULL CHECK(operation IN ('send','nominate','continue')),
    request_hash TEXT NOT NULL, turn_id TEXT,
    CHECK((operation='send')=(turn_id IS NOT NULL)),
    PRIMARY KEY(host_id,device_id,chat_id,submission_id), UNIQUE(turn_id)
  ) WITHOUT ROWID;
  CREATE TABLE room_mobile_reads(
    turn_id TEXT PRIMARY KEY NOT NULL REFERENCES group_turns(turnId) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>0)
  ) WITHOUT ROWID;`;

// 只存含玩家心声的本人原稿。公开棒次、演员回看、导演、阶段证据和角色分库永远只读公开稿。
export const roomV6 = `
  CREATE TABLE room_player_inputs(
    turn_id TEXT PRIMARY KEY NOT NULL REFERENCES group_turns(turnId) ON DELETE CASCADE,
    original_text TEXT NOT NULL CHECK(length(original_text)>0)
  ) WITHOUT ROWID;`;

export const roomV5 = `
  CREATE TABLE room_open_interactions(
    interaction_id TEXT PRIMARY KEY NOT NULL, source_turn_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL CHECK(source_revision>0),
    kind TEXT NOT NULL CHECK(kind IN ('question','invitation','disagreement','handoff')),
    initiator_id TEXT NOT NULL, target_role_id TEXT NOT NULL CHECK(target_role_id<>initiator_id),
    target_ids_json TEXT NOT NULL CHECK(target_ids_json=json_array(target_role_id)),
    created_sequence INTEGER NOT NULL CHECK(created_sequence>0),
    expires_after_sequence INTEGER NOT NULL CHECK(expires_after_sequence>=created_sequence),
    status TEXT NOT NULL CHECK(status IN ('open','answered','declined','expired','revoked')),
    resolved_turn_id TEXT, resolved_revision INTEGER, updated_at TEXT NOT NULL,
    CHECK((resolved_turn_id IS NULL)=(resolved_revision IS NULL))
  );
  CREATE TABLE room_interaction_witnesses(
    interaction_id TEXT NOT NULL REFERENCES room_open_interactions(interaction_id) ON DELETE CASCADE,
    witness_id TEXT NOT NULL, PRIMARY KEY(interaction_id,witness_id)
  ) WITHOUT ROWID;
  CREATE TABLE room_speaker_activity(
    role_id TEXT PRIMARY KEY NOT NULL, last_spoke_sequence INTEGER CHECK(last_spoke_sequence>0),
    consecutive_turns INTEGER NOT NULL CHECK(consecutive_turns>=0),
    recent_turns_count INTEGER NOT NULL CHECK(recent_turns_count>=0),
    activity_band TEXT NOT NULL CHECK(activity_band IN ('quiet','normal','active')), updated_at TEXT NOT NULL
  );
  CREATE INDEX room_interaction_status ON room_open_interactions(status,created_sequence);
  CREATE INDEX room_interaction_target ON room_open_interactions(target_role_id,status);
  CREATE INDEX room_interaction_source ON room_open_interactions(source_turn_id,source_revision);
  CREATE INDEX room_interaction_resolution ON room_open_interactions(resolved_turn_id,resolved_revision);
  CREATE INDEX room_speaker_last ON room_speaker_activity(role_id,last_spoke_sequence);`;

const policies = STAGE_EVIDENCE_POLICIES.map(value => "'" + value + "'").join(",");
export const roomV4 = `
  CREATE TABLE room_stage_policy(
    id INTEGER PRIMARY KEY NOT NULL CHECK(id=1),
    policy TEXT NOT NULL DEFAULT 'isolated' CHECK(policy IN (${policies})),
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0 AND typeof(revision)='integer'),
    updated_at TEXT NOT NULL
  );
  CREATE TABLE room_stage_evidence_outbox(
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), role_id TEXT NOT NULL,
    policy TEXT NOT NULL CHECK(policy IN (${policies})), policy_revision INTEGER NOT NULL CHECK(policy_revision>0),
    scope_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','delivered','cancelled')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(turn_id,revision,role_id)
  ) WITHOUT ROWID;
  CREATE INDEX room_stage_delivery_status ON room_stage_evidence_outbox(status,created_at);`;

const active = "status IN ('queued','generating')";
export const roomV3 = `
  CREATE TABLE IF NOT EXISTS room_published_units(
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
    segment_id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(turn_id,revision,ordinal), UNIQUE(turn_id,revision,segment_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS room_image_jobs(
    job_id TEXT PRIMARY KEY NOT NULL, turn_id TEXT NOT NULL, revision INTEGER NOT NULL,
    layer TEXT NOT NULL CHECK(layer IN ('background','full_scene')), input_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','generating','succeeded','failed','discarded')),
    attempt INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS room_image_status_created ON room_image_jobs(status,created_at);
  CREATE INDEX IF NOT EXISTS room_image_turn ON room_image_jobs(turn_id,revision);
  CREATE UNIQUE INDEX IF NOT EXISTS room_image_active ON room_image_jobs(turn_id,revision,layer,input_hash)
    WHERE ${active};
  CREATE TABLE IF NOT EXISTS room_presentation_acks(
    client_id TEXT NOT NULL, turn_id TEXT NOT NULL, revision INTEGER NOT NULL,
    through_ordinal INTEGER NOT NULL CHECK(through_ordinal>=0), updated_at TEXT NOT NULL,
    PRIMARY KEY(client_id,turn_id,revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS room_effect_candidates(
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL, operation_id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(turn_id,revision,operation_id)
  ) WITHOUT ROWID;`;

function check(valid: boolean) {
  if (!valid) throw new AppError(503, "ROOM_STORAGE_DAMAGED", "房间表或索引损坏，请从备份恢复后重试");
}

function index(db: Database.Database, table: string, name: string, columns: string, unique = false, predicate = "") {
  const row = db.prepare(`SELECT i."unique" AS is_unique,i.partial,m.sql FROM pragma_index_list(?) i
    JOIN sqlite_master m ON m.name=i.name AND m.type='index' WHERE i.name=?`).get(table, name) as
    { is_unique: number; partial: number; sql: string } | undefined;
  check(!!row && row.is_unique === Number(unique) && row.partial === Number(!!predicate) &&
    db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").pluck().all(name).join() === columns);
  if (predicate) check(row!.sql.split(/\bWHERE\b/i)[1]?.replace(/\s/g, "") === predicate.replace(/\s/g, ""));
}

export function verifyRoomV2(db: Database.Database) {
  db.prepare("SELECT roleId,seq,revision FROM room_deliveries");
  check(db.prepare("SELECT name FROM pragma_table_info('room_deliveries') WHERE pk>0 ORDER BY pk")
    .pluck().all().join() === "roleId,seq");
  index(db, "room_deliveries", "room_delivery_turn", "seq,revision");
}

function verifyDeclarations(db: Database.Database, migration: string) {
  for (const sql of migration.split(";").filter(statement => statement.includes("CREATE TABLE"))) {
    const name = /CREATE TABLE (\w+)/u.exec(sql)![1]!;
    const actual = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").pluck().get(name);
    check(typeof actual === "string" && actual.replace(/\s/g, "") === sql.replace(/\s/g, ""));
  }
}

export function verifyRoomV7(db: Database.Database) {
  verifyDeclarations(db, roomV7);
}

export function verifyRoomV6(db: Database.Database) {
  verifyDeclarations(db, roomV6);
}

export function verifyRoomV5(db: Database.Database) {
  verifyDeclarations(db, roomV5);
  index(db, "room_open_interactions", "room_interaction_status", "status,created_sequence");
  index(db, "room_open_interactions", "room_interaction_target", "target_role_id,status");
  index(db, "room_open_interactions", "room_interaction_source", "source_turn_id,source_revision");
  index(db, "room_open_interactions", "room_interaction_resolution", "resolved_turn_id,resolved_revision");
  index(db, "room_speaker_activity", "room_speaker_last", "role_id,last_spoke_sequence");
}

export function verifyRoomV4(db: Database.Database) {
  // V4 的单行约束、策略枚举和修订类型都是授权边界，逐表核对完整声明。
  verifyDeclarations(db, roomV4);
  index(db, "room_stage_evidence_outbox", "room_stage_delivery_status", "status,created_at");
  check(!!db.prepare(`SELECT 1 FROM room_stage_policy WHERE id=1 AND policy IN (${policies})
    AND typeof(revision)='integer' AND revision>0 AND length(updated_at)>0`).get());
}

export function verifyRoomV3(db: Database.Database) {
  // 校验列、主键顺序和唯一约束，不能用重复执行 IF NOT EXISTS 掩盖已发布版本的损坏。
  const table = (name: string, fields: string, pk: string) => {
    const columns = db.prepare(`SELECT name,type,pk,"notnull" AS required FROM pragma_table_info(?) ORDER BY cid`)
      .all(name) as { name: string; type: string; pk: number; required: number }[];
    check(columns.map(c => c.name).join() === fields && columns.every(c => c.required === 1 &&
      c.type === (["revision","ordinal","attempt","through_ordinal"].includes(c.name) ? "INTEGER" : "TEXT")));
    check(columns.filter(c => c.pk).sort((a,b) => a.pk - b.pk).map(c => c.name).join() === pk);
  };
  table("room_published_units", "turn_id,revision,ordinal,segment_id,data", "turn_id,revision,ordinal");
  check(!!db.prepare(`SELECT 1 FROM pragma_index_list('room_published_units') i WHERE i."unique"=1 AND i.partial=0
    AND (SELECT group_concat(name, ',' ORDER BY seqno) FROM pragma_index_info(i.name))='turn_id,revision,segment_id'`).get());
  table("room_image_jobs", "job_id,turn_id,revision,layer,input_hash,status,attempt,created_at,updated_at", "job_id");
  index(db, "room_image_jobs", "room_image_status_created", "status,created_at");
  index(db, "room_image_jobs", "room_image_turn", "turn_id,revision");
  index(db, "room_image_jobs", "room_image_active", "turn_id,revision,layer,input_hash", true, active);
  table("room_presentation_acks", "client_id,turn_id,revision,through_ordinal,updated_at", "client_id,turn_id,revision");
  table("room_effect_candidates", "turn_id,revision,operation_id,data", "turn_id,revision,operation_id");
}

/** 只保存定位和结构化状态。正文始终回到有效版本的原件读取。 */
export const roomV8 = `
  CREATE TABLE room_observation_index(
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
    seq INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('completed','utterance','visible_action')),
    start_offset INTEGER NOT NULL CHECK(start_offset>=0), end_offset INTEGER NOT NULL CHECK(end_offset>start_offset),
    source_hash TEXT NOT NULL, scope_key TEXT NOT NULL, PRIMARY KEY(turn_id,revision,ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX room_observation_sequence ON room_observation_index(seq,ordinal);
  CREATE TABLE room_interaction_parts(
    interaction_id TEXT PRIMARY KEY NOT NULL REFERENCES room_open_interactions(interaction_id) ON DELETE CASCADE,
    clause_ordinal INTEGER NOT NULL CHECK(clause_ordinal>=0), start_offset INTEGER NOT NULL CHECK(start_offset>=0),
    end_offset INTEGER NOT NULL CHECK(end_offset>start_offset), topic_key TEXT NOT NULL, answer_type TEXT NOT NULL,
    source_hash TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE room_interaction_resolutions(
    interaction_id TEXT NOT NULL REFERENCES room_interaction_parts(interaction_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL, ordinal INTEGER NOT NULL, span TEXT NOT NULL,
    resolution TEXT NOT NULL CHECK(resolution IN ('answered','declined')), confidence TEXT NOT NULL,
    source_hash TEXT NOT NULL, PRIMARY KEY(interaction_id,turn_id,revision,ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX room_resolution_source ON room_interaction_resolutions(turn_id,revision);
  CREATE TABLE room_fact_events(
    event_id TEXT PRIMARY KEY NOT NULL, fact_key TEXT NOT NULL, kind TEXT NOT NULL, operation TEXT NOT NULL,
    actor_id TEXT NOT NULL, source_turn_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
    source_ordinal INTEGER NOT NULL, source_span TEXT NOT NULL, previous_event_id TEXT,
    modality TEXT NOT NULL, status TEXT NOT NULL, seq INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX room_fact_sequence ON room_fact_events(seq,source_ordinal);
  CREATE TABLE room_fact_sources(
    event_id TEXT NOT NULL REFERENCES room_fact_events(event_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL, ordinal INTEGER NOT NULL, source_hash TEXT NOT NULL,
    PRIMARY KEY(event_id,turn_id,revision,ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX room_fact_origin ON room_fact_sources(turn_id,revision);
  CREATE TABLE room_audience_events(
    event_id TEXT PRIMARY KEY NOT NULL, after_sequence INTEGER NOT NULL, audience_epoch INTEGER NOT NULL,
    scene_generation INTEGER NOT NULL, kind TEXT NOT NULL, role_id TEXT, zone_id TEXT, source_ref TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX room_audience_epoch ON room_audience_events(audience_epoch,after_sequence);`;

export { roomV9, verifyRoomV9 } from "./room-mobile-schema.js";

export function verifyRoomV8(db: Database.Database) {
  verifyDeclarations(db, roomV8);
  index(db, "room_observation_index", "room_observation_sequence", "seq,ordinal");
  index(db, "room_interaction_resolutions", "room_resolution_source", "turn_id,revision");
  index(db, "room_fact_events", "room_fact_sequence", "seq,source_ordinal");
  index(db, "room_fact_sources", "room_fact_origin", "turn_id,revision");
  index(db, "room_audience_events", "room_audience_epoch", "audience_epoch,after_sequence");
}

/** V10 的投影可以由原件重建。摘要和用户公开定位独立于调度行。 */
export const roomV10 = `
  CREATE TABLE room_public_profiles(
    role_id TEXT PRIMARY KEY NOT NULL, public_role TEXT NOT NULL CHECK(length(public_role)<=48),
    public_interest TEXT NOT NULL CHECK(length(public_interest)<=36),
    visible_style TEXT NOT NULL CHECK(length(visible_style)<=36)
  ) WITHOUT ROWID;
  CREATE TABLE room_relation_pulses(
    turn_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
    from_role_id TEXT NOT NULL, to_role_id TEXT NOT NULL CHECK(from_role_id<>to_role_id),
    seq INTEGER NOT NULL CHECK(seq>0), payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(turn_id,revision,to_role_id)
  ) WITHOUT ROWID;
  CREATE INDEX room_pulse_direction ON room_relation_pulses(from_role_id,to_role_id,seq);
  CREATE TABLE room_continuity_index(
    seq INTEGER PRIMARY KEY, turn_id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL CHECK(revision>0),
    source_hash TEXT NOT NULL, priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 5),
    interaction INTEGER NOT NULL CHECK(interaction IN (0,1)), act_json TEXT CHECK(json_valid(act_json))
  );
  CREATE INDEX room_continuity_priority ON room_continuity_index(priority,seq);
  CREATE INDEX room_continuity_interaction ON room_continuity_index(interaction,seq);
  CREATE TABLE room_continuity_facts(
    seq INTEGER NOT NULL REFERENCES room_continuity_index(seq) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal>=0), domain TEXT NOT NULL CHECK(domain IN ('plan','journey','item')),
    fact_key TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(seq,ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX room_continuity_lookup ON room_continuity_facts(domain,fact_key,seq);
  CREATE TABLE room_summary_checkpoints(
    role_id TEXT NOT NULL, scope_key TEXT NOT NULL, through_seq INTEGER NOT NULL CHECK(through_seq>0),
    summary TEXT NOT NULL CHECK(length(summary)>0), source_hash TEXT NOT NULL,
    witness_ids TEXT NOT NULL CHECK(json_type(witness_ids)='array'), audience_epoch INTEGER NOT NULL,
    PRIMARY KEY(role_id,scope_key)
  ) WITHOUT ROWID;
  CREATE INDEX room_summary_through ON room_summary_checkpoints(through_seq);`;

export function verifyRoomV10(db: Database.Database) {
  verifyDeclarations(db, roomV10);
  index(db, "room_relation_pulses", "room_pulse_direction", "from_role_id,to_role_id,seq");
  index(db, "room_continuity_index", "room_continuity_priority", "priority,seq");
  index(db, "room_continuity_index", "room_continuity_interaction", "interaction,seq");
  index(db, "room_continuity_facts", "room_continuity_lookup", "domain,fact_key,seq");
  index(db, "room_summary_checkpoints", "room_summary_through", "through_seq");
}
