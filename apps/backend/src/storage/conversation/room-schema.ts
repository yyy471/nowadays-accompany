import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { STAGE_EVIDENCE_POLICIES } from "../../domain/stage-evidence-scope.js";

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

export function verifyRoomV4(db: Database.Database) {
  // V4 的单行约束、策略枚举和修订类型都是授权边界，逐表核对完整声明。
  for (const sql of roomV4.split(";").slice(0, 2)) {
    const name = /CREATE TABLE (\w+)/u.exec(sql)![1]!;
    const actual = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").pluck().get(name);
    check(typeof actual === "string" && actual.replace(/\s/g, "") === sql.replace(/\s/g, ""));
  }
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
