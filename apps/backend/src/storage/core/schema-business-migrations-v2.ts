import { preferenceValue } from "../../domain/learned-preference.js";
import { BUSINESS_V80_SQL } from "./schema-mobile-cognition.js";
import { migrateAutonomyV79 } from "./business-v79-backfill.js";
import { engineeringPendingSql } from "./schema-engineering-pending.js";
import { MOBILE_MESSAGE_SCHEMA } from "./schema-mobile.js";
import { MOBILE_SYNC_SCHEMA } from "./schema-mobile-sync.js";
import { MOBILE_MEDIA_COLUMNS, MOBILE_MEDIA_SCHEMA, MOBILE_MEDIA_TRIGGERS } from "./schema-mobile-media.js";
import type Database from "better-sqlite3";
import { legacySpeakerCorrections } from "../../domain/message-segments.js";
import {
  createDefaultRoleDialoguePresetConfig,
  readWindowDialoguePreset,
  type RoleDialoguePresetConfig,
} from "../../domain/dialogue-preset.js";
import { MemoryStore } from "../memory/memory-store.js";
import { backfillExperienceReferences } from "../memory/experience-reference-store.js";
import { backfillEvidence } from "../memory/evidence.js";
import { restoreAutonomyShareLinks } from "../conversation/autonomy-store.js";
import { TASK_REPLY_REQUESTS_SCHEMA_SQL } from "../conversation/task-reply-requests.js";
import { TASK_PLAN_SCHEMA_SQL } from "../conversation/task-plans.js";
import {
  retireLegacyWebPrefetchEvidence,
  WEB_READING_SCHEMA_SQL,
} from "../conversation/web-reading.js";
import {
  addColumnIfMissing,
  assertFtsIndex,
  openVersionedDatabase,
  type DatabaseOpenOptions,
  type OpenedDatabase,
} from "./schema-verify.js";
import {
  BUSINESS_V81_TABLES_SQL, EXTRACTION_STRATEGY_COLUMN, V82_THREAD_COLUMNS, BUSINESS_V82_SQL, BUSINESS_V82_TABLES_SQL,
  BUSINESS_V79_SQL, V79_COLUMNS, V79_TABLES_SQL,
  BUSINESS_SCHEMA_V22_SQL,
  BUSINESS_SCHEMA_VERSION,
  BUSINESS_TABLES,
  BUSINESS_V2_SQL,
  MEMORY_REVISIONS_SQL,
} from "./schema-business-base.js";
import {
  BUSINESS_V3_SQL,
  BUSINESS_V4_SQL,
  BUSINESS_V5_SQL,
  BUSINESS_V6_SQL,
  BUSINESS_V7_SQL,
  BUSINESS_V8_SQL,
  BUSINESS_V9_SQL,
  BUSINESS_V10_SQL,
  BUSINESS_V11_SQL,
  BUSINESS_V12_SQL,
  BUSINESS_V13_TABLES_SQL,
  BUSINESS_V13_STREAM_SQL,
  BUSINESS_V14_SQL,
  BUSINESS_V15_SQL,
  BUSINESS_V16_SQL,
  BUSINESS_V17_SQL,
  BUSINESS_V18_SQL,
  BUSINESS_V19_SQL,
  BUSINESS_V20_SQL,
  migrateBusinessV21,
  migrateBusinessV22,
} from "./schema-business-migrations.js";
import {
  BUSINESS_TRIGGERS,
  BUSINESS_COLUMNS,
  BUSINESS_INDEXES,
} from "./schema-business-verify.js";

const BUSINESS_V23_SQL = `
ALTER TABLE roles ADD COLUMN first_activation_pending INTEGER NOT NULL DEFAULT 0
  CHECK (first_activation_pending IN (0, 1));
` + WEB_READING_SCHEMA_SQL;

const BUSINESS_V24_SQL = `
CREATE TABLE IF NOT EXISTS role_worldbooks (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  books_json TEXT NOT NULL CHECK (json_valid(books_json) AND json_type(books_json) = 'array')
);
CREATE TABLE IF NOT EXISTS worldbook_usage (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  model_call_id TEXT NOT NULL REFERENCES model_calls(model_call_id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  book_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('included','budget_omitted')),
  matched_message_ids_json TEXT NOT NULL CHECK (json_valid(matched_message_ids_json) AND json_type(matched_message_ids_json) = 'array'),
  PRIMARY KEY (model_call_id, book_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_worldbook_usage_execution ON worldbook_usage (role_id, execution_id);
`;

const BUSINESS_V27_SQL = `
CREATE TABLE IF NOT EXISTS role_scene_references (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  outfit_id TEXT PRIMARY KEY REFERENCES outfits(outfit_id),
  asset_id TEXT NOT NULL UNIQUE, relative_path TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL, updated_at TEXT NOT NULL
);`;

const BUSINESS_V26_SQL = `
CREATE TABLE role_scene_image_settings_v26 (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id), service_id TEXT NOT NULL,
  model_type TEXT NOT NULL CHECK (model_type IN ('text2img','img2img')), model_path TEXT NOT NULL,
  base_prompt TEXT NOT NULL, negative_prompt TEXT NOT NULL, outfit_prompts_json TEXT NOT NULL,
  width INTEGER NOT NULL, height INTEGER NOT NULL, steps INTEGER NOT NULL, cfg REAL NOT NULL,
  sampler TEXT NOT NULL, scheduler TEXT NOT NULL, seed INTEGER, workflow_json TEXT, output_node_id TEXT,
  updated_at TEXT NOT NULL, auto_generate_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_generate_enabled IN (0,1)),
  auto_cooldown_minutes INTEGER NOT NULL DEFAULT 30 CHECK (auto_cooldown_minutes BETWEEN 0 AND 10080)
);
INSERT INTO role_scene_image_settings_v26
  (role_id,service_id,model_type,model_path,base_prompt,negative_prompt,outfit_prompts_json,width,height,
   steps,cfg,sampler,scheduler,seed,workflow_json,output_node_id,updated_at)
  SELECT role_id,service_id,model_type,model_path,base_prompt,negative_prompt,outfit_prompts_json,width,height,
   steps,cfg,sampler,scheduler,seed,workflow_json,output_node_id,updated_at FROM role_scene_image_settings;
DROP TABLE role_scene_image_settings;
ALTER TABLE role_scene_image_settings_v26 RENAME TO role_scene_image_settings;
`;

const BUSINESS_V28_SQL = `
CREATE TABLE IF NOT EXISTS observed_dialogue_batches (
  batch_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  after_seq INTEGER NOT NULL,
  up_to_seq INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  completed_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS observed_batches_pending ON observed_dialogue_batches(due_at) WHERE delivered_at IS NULL;
CREATE TABLE IF NOT EXISTS observed_dialogue_members (
  message_id TEXT PRIMARY KEY REFERENCES messages(message_id),
  batch_id TEXT NOT NULL REFERENCES observed_dialogue_batches(batch_id)
);
CREATE INDEX IF NOT EXISTS observed_members_by_batch ON observed_dialogue_members(batch_id);
`;

const EXCHANGE_SOURCE_SQL = `
CREATE TABLE IF NOT EXISTS role_exchange_sessions (
  sessionId TEXT PRIMARY KEY, initiatorRoleId TEXT NOT NULL, targetRoleId TEXT NOT NULL,
  initiatorName TEXT NOT NULL, targetName TEXT NOT NULL, topic TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','completed','failed','cancelled')),
  maxTurns INTEGER NOT NULL CHECK(maxTurns BETWEEN 2 AND 12),
  turnCount INTEGER NOT NULL CHECK(turnCount BETWEEN 1 AND maxTurns),
  startedAt TEXT NOT NULL, endedAt TEXT, reason TEXT, mirrorPending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_role_exchange_time ON role_exchange_sessions(startedAt DESC, sessionId DESC);
CREATE TABLE IF NOT EXISTS role_exchange_turns (
  sessionId TEXT NOT NULL REFERENCES role_exchange_sessions(sessionId), turnIndex INTEGER NOT NULL,
  exchangeId TEXT NOT NULL UNIQUE, speakerRoleId TEXT NOT NULL, speakerName TEXT NOT NULL,
  content TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(sessionId, turnIndex)
);
`;

// 保留证据主键及其所有外键引用，只替换带来源枚举约束的一列。
const BUSINESS_V29_SQL = `DROP INDEX idx_evidence_source;
    ALTER TABLE evidence_records RENAME COLUMN source_kind TO previous_kind;
    ALTER TABLE evidence_records ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'message'
      CHECK(source_kind IN ('message','tool_result','role_exchange'));
    UPDATE evidence_records SET source_kind = previous_kind;
    ALTER TABLE evidence_records DROP COLUMN previous_kind;
    CREATE UNIQUE INDEX idx_evidence_source ON evidence_records(role_id, source_kind, source_id);
    ${EXCHANGE_SOURCE_SQL}`;

const BUSINESS_V50_SQL = `DROP INDEX idx_evidence_source;
  ALTER TABLE evidence_records RENAME COLUMN source_kind TO previous_kind;
  ALTER TABLE evidence_records ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'message'
    CHECK(source_kind IN ('message','tool_result','role_exchange','group_turn'));
  UPDATE evidence_records SET source_kind=previous_kind;
  ALTER TABLE evidence_records DROP COLUMN previous_kind;
  CREATE UNIQUE INDEX idx_evidence_source ON evidence_records(role_id, source_kind, source_id);
  CREATE TABLE IF NOT EXISTS group_turn_mirrors(turnId TEXT PRIMARY KEY, roomId TEXT NOT NULL, roomName TEXT NOT NULL,
    revision INTEGER NOT NULL, seq INTEGER NOT NULL, speakerRoleId TEXT, speakerName TEXT NOT NULL, content TEXT NOT NULL, occurredAt TEXT NOT NULL);
  ALTER TABLE executions ADD COLUMN room_id TEXT;
  ALTER TABLE executions ADD COLUMN room_turn_id TEXT;
  ALTER TABLE executions ADD COLUMN room_turn_revision INTEGER;
  ALTER TABLE executions ADD COLUMN room_result_json TEXT;`;

const BUSINESS_V30_SQL = `
CREATE TABLE IF NOT EXISTS engineering_jobs (
  job_id TEXT PRIMARY KEY, role_id TEXT NOT NULL REFERENCES roles(role_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id), window_id TEXT REFERENCES windows(window_id),
  origin TEXT NOT NULL CHECK(origin IN ('user','autonomous')), ext_id TEXT NOT NULL,
  title TEXT NOT NULL, work_dir TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','timed_out','interrupted_unknown')),
  summary TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS engineering_jobs_task ON engineering_jobs(task_id, status);
CREATE TABLE IF NOT EXISTS engineering_wakes (
  wake_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE REFERENCES engineering_jobs(job_id),
  execution_id TEXT REFERENCES executions(execution_id)
);`;

const BUSINESS_V31_SQL = `
ALTER TABLE engineering_jobs ADD COLUMN model_resource_id TEXT;
ALTER TABLE engineering_jobs ADD COLUMN model_name TEXT;
`;

// 新库与旧库共享列声明。部分恢复库可能已经带有其中几列。
const engineeringColumns = {
  executor_id: "TEXT NOT NULL DEFAULT 'pi'", executor_version: "TEXT",
  dispatch_key: "TEXT", dispatch_digest: "TEXT", parent_job_id: "TEXT", review_job_id: "TEXT",
  purpose: "TEXT NOT NULL DEFAULT 'build' CHECK(purpose IN ('build','review','revise'))",
  continuation_mode: "TEXT NOT NULL DEFAULT 'fresh' CHECK(continuation_mode IN ('fresh','artifact','native'))",
  input_digest: "TEXT", output_digest: "TEXT",
  verification: "TEXT NOT NULL DEFAULT 'not_run' CHECK(verification IN ('not_run','passed','failed','unknown'))",
  acceptance_json: "TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(acceptance_json))",
  binding_json: "TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(binding_json))",
};
const dispatchIndex = "CREATE UNIQUE INDEX IF NOT EXISTS engineering_dispatch ON engineering_jobs(role_id, dispatch_key) WHERE dispatch_key IS NOT NULL;";
const BUSINESS_V56_SQL = Object.entries(engineeringColumns)
  .map(([name, type]) => `ALTER TABLE engineering_jobs ADD COLUMN ${name} ${type};`).join("\n") + dispatchIndex;
const checkColumns = {
  checks_json: "TEXT CHECK(checks_json IS NULL OR json_valid(checks_json))",
  check_sequence: "INTEGER",
};
// 主键按 execution_id 开头，任务验收从 task_id 反查该链的全部执行。
const taskExecutionsIndex = "CREATE INDEX IF NOT EXISTS idx_execution_tasks_task ON execution_tasks(task_id, execution_id);";
const BUSINESS_V57_SQL = Object.entries(checkColumns)
  .map(([name, type]) => `ALTER TABLE engineering_jobs ADD COLUMN ${name} ${type};`).join("\n") + taskExecutionsIndex;

// 待反思只随本机角色库恢复，不随角色包移交自动执行意图。
// 仅结算本机调用时写入，身份迁移包不含待入账标记。
const BUSINESS_V59_SQL = engineeringPendingSql + `;
CREATE TABLE IF NOT EXISTS pending_model_usage (
  model_call_id TEXT PRIMARY KEY REFERENCES model_calls(model_call_id)
);
`;

// V60：只保留本机提取任务的锚点与版本，不复制原文、模型输出或服务凭据。旧消息不补建任务。
const BUSINESS_V60_SQL = `
CREATE TABLE IF NOT EXISTS scene_extraction_jobs (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL UNIQUE REFERENCES executions(execution_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  dialogue_mode TEXT NOT NULL CHECK (dialogue_mode IN ('chat', 'story')),
  binding_key TEXT NOT NULL CHECK (length(binding_key) = 32 AND binding_key NOT GLOB '*[^0-9a-f]*'),
  source_key TEXT NOT NULL CHECK (length(source_key) = 64 AND source_key NOT GLOB '*[^0-9a-f]*'),
  reply_key TEXT NOT NULL CHECK (length(reply_key) = 64 AND reply_key NOT GLOB '*[^0-9a-f]*'),
  stage_entry_id TEXT NOT NULL,
  definition_revision INTEGER NOT NULL CHECK (definition_revision >= 0),
  preset_version INTEGER NOT NULL CHECK (preset_version >= 0),
  version INTEGER NOT NULL CHECK (version > 0),
  expected_version INTEGER NOT NULL CHECK (expected_version >= version),
  applied_version INTEGER,
  reset_scene INTEGER NOT NULL CHECK (reset_scene IN (0, 1)),
  protect_place INTEGER NOT NULL CHECK (protect_place IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'applied', 'empty', 'failed', 'stale')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'applied' AND applied_version IS NOT NULL AND applied_version = expected_version + 1)
      OR (status <> 'applied' AND applied_version IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_scene_extraction_open ON scene_extraction_jobs (role_id, window_id, sequence)
  WHERE status IN ('pending', 'running');
CREATE UNIQUE INDEX IF NOT EXISTS idx_scene_extraction_applied ON scene_extraction_jobs (role_id, window_id, applied_version)
  WHERE applied_version IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_processed_users ON messages (processed_by_execution_id, sequence)
  WHERE sender = 'user' AND processed_by_execution_id IS NOT NULL;
`;

const BUSINESS_V58_SQL = "ALTER TABLE roles ADD COLUMN pending_reflection_at TEXT;" +
  "ALTER TABLE roles ADD COLUMN pending_reflection_immediate INTEGER NOT NULL DEFAULT 0 CHECK (pending_reflection_immediate IN (0,1));";

function migrateBusinessV55(db: Database.Database): void {
  // 房间来源由任务的发起执行定位，不伪造私聊窗口。连同引用工程的待领取回执一起迁移。
  if (db.prepare(`SELECT 1 FROM pragma_table_info('engineering_jobs') WHERE name='window_id' AND "notnull"=1`).get()) {
    db.exec(`
      ALTER TABLE engineering_jobs RENAME TO legacy_engineering_jobs;
      ALTER TABLE engineering_wakes RENAME TO legacy_engineering_wakes;
      DROP INDEX IF EXISTS engineering_jobs_task;
      ${BUSINESS_V30_SQL}
      ${BUSINESS_V31_SQL}
      INSERT INTO engineering_jobs SELECT job_id,role_id,task_id,window_id,origin,ext_id,title,work_dir,
        started_at,finished_at,status,summary,model_resource_id,model_name FROM legacy_engineering_jobs;
      INSERT INTO engineering_wakes SELECT wake_id,job_id,execution_id FROM legacy_engineering_wakes;
      DROP TABLE legacy_engineering_wakes;
      DROP TABLE legacy_engineering_jobs;
    `);
  }
  db.exec(TASK_PLAN_SCHEMA_SQL);
}

/**
 * V32：可选混合记忆检索的向量缓存（409 ARCH-03 / DL-51 方案 A）。
 * 本表是与 memory_search_fts 同类的本机派生缓存：不进入角色迁移数据，
 * 目标机按需重建；文档删除时向量随外键级联清理。
 */
const BUSINESS_V32_SQL = `
CREATE TABLE IF NOT EXISTS memory_search_embeddings (
  document_id INTEGER PRIMARY KEY REFERENCES memory_search_documents(document_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  model_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_search_embeddings_role_model
  ON memory_search_embeddings(role_id, model_key);
`;

/**
 * V33：主对话窗口级滚动摘要与 30+n 历史周期边界状态（410 R2-14 / DL-202）。
 * 按 window_id 独立维护，与跨窗口长期记忆整理职责解耦；属于本机可重建派生状态，
 * 不纳入角色迁移包必填表，窗口删除时随外键级联清理。
 */
const BUSINESS_V33_SQL = `
CREATE TABLE IF NOT EXISTS window_context_states (
  window_id TEXT PRIMARY KEY REFERENCES windows(window_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  summary_version INTEGER NOT NULL DEFAULT 0 CHECK (summary_version >= 0),
  summary_text TEXT NOT NULL DEFAULT '',
  covered_until_sequence INTEGER NOT NULL DEFAULT 0 CHECK (covered_until_sequence >= 0),
  history_left_sequence INTEGER NOT NULL DEFAULT 0 CHECK (history_left_sequence >= 0),
  cycle_start_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cycle_start_sequence >= 0),
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_window_context_states_role
  ON window_context_states(role_id);
`;

/**
 * V34：窗口对话模式与故事续写开关持久化，消息支持逻辑删除（V34 第一步）。
 * windows 记录本窗口是普通聊天还是故事模式，以及故事模式是否自动续写；
 * executions 快照触发时的对话模式便于回溯；messages.deleted_at 非空表示已逻辑删除，
 * 保留行与序号，不物理清理。
 */
const BUSINESS_V34_SQL = `
ALTER TABLE windows ADD COLUMN dialogue_mode TEXT NOT NULL DEFAULT 'chat'
  CHECK (dialogue_mode IN ('chat', 'story'));
ALTER TABLE windows ADD COLUMN story_auto_continue INTEGER NOT NULL DEFAULT 0
  CHECK (story_auto_continue IN (0, 1));
ALTER TABLE executions ADD COLUMN dialogue_mode TEXT NOT NULL DEFAULT 'chat'
  CHECK (dialogue_mode IN ('chat', 'story'));
ALTER TABLE messages ADD COLUMN deleted_at TEXT;
`;

/**
 * V34 升级按仓库既有幂等加列模式逐列补齐。
 *
 * 全新库仍直接执行 BUSINESS_V34_SQL；而旧库可能已存在其中部分列
 * （例如完整初始化后回退 user_version 的回归夹具），整体 exec 会触发
 * duplicate column name。逐列 addColumnIfMissing 既保留真实旧库升级，
 * 也不放宽任何列约束。
 */
function migrateBusinessV34(db: Database.Database): void {
  addColumnIfMissing(
    db,
    "windows",
    "dialogue_mode",
    "TEXT NOT NULL DEFAULT 'chat' CHECK (dialogue_mode IN ('chat', 'story'))",
  );
  addColumnIfMissing(
    db,
    "windows",
    "story_auto_continue",
    "INTEGER NOT NULL DEFAULT 0 CHECK (story_auto_continue IN (0, 1))",
  );
  addColumnIfMissing(
    db,
    "executions",
    "dialogue_mode",
    "TEXT NOT NULL DEFAULT 'chat' CHECK (dialogue_mode IN ('chat', 'story'))",
  );
  addColumnIfMissing(db, "messages", "deleted_at", "TEXT");
}

/**
 * V35：无用户消息的故事自动推进续写意图（DL-203）。
 *
 * 续写触发以 `submission_id` 幂等持久化，领取后关联执行以便崩溃恢复、
 * 重启后重新调度与 SSE 终态关联；不写入任何用户消息行。
 * `executions.story_intent_id` 指向产生该执行的意图，普通发送保持为空。
 */
const STORY_CONTINUE_INTENTS_SQL = `
CREATE TABLE IF NOT EXISTS story_continue_intents (
  intent_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  submission_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','claimed','completed','failed','superseded','paused')),
  execution_id TEXT REFERENCES executions(execution_id),
  error_code TEXT,
  dialogue_mode TEXT NOT NULL CHECK (dialogue_mode IN ('chat', 'story')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (window_id, submission_id)
);
CREATE INDEX IF NOT EXISTS idx_story_continue_pending
  ON story_continue_intents (window_id, status, created_at);
`;

const BUSINESS_V35_SQL = `${STORY_CONTINUE_INTENTS_SQL}
ALTER TABLE executions ADD COLUMN story_intent_id TEXT;
`;

/** 与 BUSINESS_V35_SQL 等价，但 story_intent_id 按缺失幂等补加，避免旧库重复列。 */
function migrateBusinessV35(db: Database.Database): void {
  db.exec(STORY_CONTINUE_INTENTS_SQL);
  addColumnIfMissing(db, "executions", "story_intent_id", "TEXT");
}

/**
 * V36：「等你回复」待回复登记（DL-208）。
 *
 * 只引用角色在直接对话窗口中实际保存的助手消息作为锚点，关联原任务与窗口；
 * 同一任务至多一条 pending，结算后保留记录供幂等重试与并发判断。
 */
const BUSINESS_V36_SQL = TASK_REPLY_REQUESTS_SCHEMA_SQL;

/**
 * V37：轮次变更同步事件 `turn_mutated`（DL-204）。
 *
 * 只把 `turn_mutated` 追加进 `execution_stream_events.event_type` 白名单，
 * 不改动任何既有事件、正文或游标语义。CHECK 约束无法原地修改，因此重建表：
 * - 保留原外键指向（roles/windows/executions）；
 * - 以原 `stream_event_id` 显式回填，原事件编号与历史全部保留；
 * - 重建后恢复 AUTOINCREMENT 序列，已删除过的编号永不复用。
 * 该事件仅用于通知各页面同步刷新，不伪造成任何执行的终态事件。
 */
const BUSINESS_V37_STREAM_SQL = `
ALTER TABLE execution_stream_events RENAME TO execution_stream_events_v37_old;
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
    'task_cancelled', 'turn_mutated'
  )),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO execution_stream_events
  (stream_event_id, role_id, window_id, execution_id, event_type, payload_json, created_at)
SELECT stream_event_id, role_id, window_id, execution_id, event_type, payload_json, created_at
  FROM execution_stream_events_v37_old;

DROP TABLE execution_stream_events_v37_old;

CREATE INDEX idx_execution_stream_window
  ON execution_stream_events (window_id, stream_event_id);
CREATE INDEX idx_execution_stream_execution
  ON execution_stream_events (execution_id, stream_event_id);
`;

function eventTypeWhitelisted(
  db: Database.Database,
  table: string,
  eventType: string,
): boolean {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(table) as { sql: string | null } | undefined;
  return (row?.sql ?? "").includes(`'${eventType}'`);
}

function readAutoincrementCursor(
  db: Database.Database,
  table: string,
): number | null {
  const hasSequence = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
    )
    .get();
  if (!hasSequence) return null;
  const row = db
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = ?")
    .get(table) as { seq: number } | undefined;
  return row === undefined ? null : Number(row.seq);
}

function restoreAutoincrementCursor(
  db: Database.Database,
  table: string,
  cursor: number | null,
): void {
  if (cursor === null) return;
  const current = readAutoincrementCursor(db, table);
  const target = current === null ? cursor : Math.max(cursor, current);
  if (current === null) {
    db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(
      table,
      target,
    );
  } else if (current < target) {
    db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(
      target,
      table,
    );
  }
}

/**
 * 幂等：库若已支持 `turn_mutated`（例如完整初始化后回退 user_version 的回归夹具），
 * 直接跳过重建，保留全部列与数据。
 */
function migrateBusinessV37(db: Database.Database): void {
  if (eventTypeWhitelisted(db, "execution_stream_events", "turn_mutated")) {
    return;
  }
  const cursor = readAutoincrementCursor(db, "execution_stream_events");
  db.exec(BUSINESS_V37_STREAM_SQL);
  restoreAutoincrementCursor(db, "execution_stream_events", cursor);
}


/**
 * V38：窗口级实时场景与故事账本（DL-210）。
 *
 * `windows.scene_ledger_enabled` 为 `NULL` 时跟随 `dialogue_mode === 'story'`，
 * `0`/`1` 为用户显式覆写；`window_scene_states` 保存每窗口最新合并状态与乐观锁；
 * `message_scene_snapshots` 保存每轮助手消息提交后的快照与变化标记，
 * 供历史过场图重画及末轮删改回退。两表均为本机可重建的窗口级派生状态，
 * 窗口／消息删除时随外键级联清理。
 */
const BUSINESS_V38_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS window_scene_states (
  window_id TEXT PRIMARY KEY REFERENCES windows(window_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  state_json TEXT NOT NULL CHECK (json_valid(state_json)),
  last_message_id TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_window_scene_states_role
  ON window_scene_states(role_id);

CREATE TABLE IF NOT EXISTS message_scene_snapshots (
  message_id TEXT PRIMARY KEY REFERENCES messages(message_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  change_flags_json TEXT NOT NULL CHECK (json_valid(change_flags_json)),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_scene_snapshots_window_seq
  ON message_scene_snapshots(window_id, sequence DESC);
`;

/**
 * 全新库直接执行完整 SQL；真实旧库可能已存在其中部分列／表，
 * 迁移函数按仓库既有幂等模式逐项补齐，避免 duplicate column 名。
 */
export const BUSINESS_V38_SQL = `
ALTER TABLE windows ADD COLUMN scene_ledger_enabled INTEGER
  CHECK (scene_ledger_enabled IS NULL OR scene_ledger_enabled IN (0, 1));
${BUSINESS_V38_TABLES_SQL}
`;

function migrateBusinessV38(db: Database.Database): void {
  addColumnIfMissing(
    db,
    "windows",
    "scene_ledger_enabled",
    "INTEGER CHECK (scene_ledger_enabled IS NULL OR scene_ledger_enabled IN (0, 1))",
  );
  db.exec(BUSINESS_V38_TABLES_SQL);
}

const BUSINESS_V39_SQL = "ALTER TABLE windows ADD COLUMN dialogue_preset_json TEXT;";

const BUSINESS_V40_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS role_dialogue_presets (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_dialogue_preset_versions (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  version INTEGER NOT NULL CHECK (version >= 1),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (role_id, version)
);
`;

const BUSINESS_V40_STREAM_SQL = `
ALTER TABLE execution_stream_events RENAME TO execution_stream_events_v40_old;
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
    'scene_image_task', 'scene_state_updated', 'message_completed', 'message_interrupted',
    'execution_superseded', 'execution_paused', 'execution_failed',
    'task_cancelled', 'turn_mutated'
  )),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO execution_stream_events
  (stream_event_id, role_id, window_id, execution_id, event_type, payload_json, created_at)
SELECT stream_event_id, role_id, window_id, execution_id, event_type, payload_json, created_at
  FROM execution_stream_events_v40_old;

DROP TABLE execution_stream_events_v40_old;

CREATE INDEX idx_execution_stream_window
  ON execution_stream_events (window_id, stream_event_id);
CREATE INDEX idx_execution_stream_execution
  ON execution_stream_events (execution_id, stream_event_id);
`;

const BUSINESS_V40_SQL = `
${BUSINESS_V40_TABLES_SQL}
${BUSINESS_V40_STREAM_SQL}
ALTER TABLE executions ADD COLUMN dialogue_preset_version INTEGER;
ALTER TABLE window_scene_states ADD COLUMN section_meta_json TEXT;
`;

function migrateBusinessV40(db: Database.Database): void {
  if (!eventTypeWhitelisted(db, "execution_stream_events", "scene_state_updated")) {
    const cursor = readAutoincrementCursor(db, "execution_stream_events");
    db.exec(BUSINESS_V40_STREAM_SQL);
    restoreAutoincrementCursor(db, "execution_stream_events", cursor);
  }
  db.exec(BUSINESS_V40_TABLES_SQL);
  addColumnIfMissing(db, "executions", "dialogue_preset_version", "INTEGER");
  addColumnIfMissing(db, "window_scene_states", "section_meta_json", "TEXT");

  const roles = db
    .prepare("SELECT role_id, updated_at FROM roles")
    .all() as Array<{ role_id: string; updated_at: string }>;
  for (const role of roles) {
    const exists = db
      .prepare("SELECT 1 FROM role_dialogue_presets WHERE role_id = ?")
      .get(role.role_id);
    if (exists) continue;
    const windows = db
      .prepare(
        `SELECT window_id, kind, dialogue_mode, story_auto_continue,
                scene_ledger_enabled, dialogue_preset_json
           FROM windows
          WHERE role_id = ?
          ORDER BY CASE WHEN kind = 'main' THEN 0 ELSE 1 END, rowid ASC`,
      )
      .all(role.role_id) as Array<{
      window_id: string;
      kind: string;
      dialogue_mode: "chat" | "story";
      story_auto_continue: number;
      scene_ledger_enabled: number | null;
      dialogue_preset_json: string | null;
    }>;
    if (windows.length === 0) continue;
    const main = windows[0]!;
    const explicit =
      main.scene_ledger_enabled === null
        ? null
        : main.scene_ledger_enabled === 1;
    let parsedV39 = null;
    try {
      parsedV39 = main.dialogue_preset_json
        ? readWindowDialoguePreset(main.dialogue_preset_json)
        : null;
    } catch {
      parsedV39 = null;
    }

    const mixedWindows = windows.slice(1).some(
      (win) =>
        win.dialogue_mode !== main.dialogue_mode ||
        win.story_auto_continue !== main.story_auto_continue ||
        win.scene_ledger_enabled !== main.scene_ledger_enabled ||
        win.dialogue_preset_json !== main.dialogue_preset_json,
    );

    const hasCustomMain =
      main.dialogue_mode !== "chat" ||
      main.story_auto_continue !== 0 ||
      main.scene_ledger_enabled !== null ||
      parsedV39?.preset !== null ||
      mixedWindows;
    if (!hasCustomMain) continue;

    const base: RoleDialoguePresetConfig = createDefaultRoleDialoguePresetConfig(
      role.updated_at,
      {
        dialogueMode: main.dialogue_mode,
        storyAutoContinue: main.story_auto_continue === 1,
        explicitSceneLedgerEnabled: explicit,
      },
    );
    if (parsedV39?.preset) {
      base.presetId = parsedV39.preset.id;
      base.presetName = parsedV39.preset.name;
      base.sourceKind = parsedV39.preset.sourceKind;
      base.templateVersion = parsedV39.preset.templateVersion;
      base.presetSnapshot = parsedV39.preset;
      base.itemOverrides = parsedV39.overrides.map((ov) => ({
        presetId: ov.presetId,
        itemId: ov.itemId,
        enabled: ov.enabled,
      }));
    }
    base.migratedFromMixedWindows = mixedWindows;
    const encoded = JSON.stringify(base);
    db.prepare(
      `INSERT INTO role_dialogue_presets (role_id, version, config_json, updated_at)
       VALUES (?, 1, ?, ?)`,
    ).run(role.role_id, encoded, role.updated_at);
    db.prepare(
      `INSERT INTO role_dialogue_preset_versions (role_id, version, config_json, created_at)
       VALUES (?, 1, ?, ?)`,
    ).run(role.role_id, encoded, role.updated_at);
  }
}

const BUSINESS_V41_SQL = "ALTER TABLE outfits ADD COLUMN pending_image_prompt TEXT;";

/**
 * V42：对话附件（DL-232）。
 *
 * 上传先落 `staged` 行，用户正式发送时与消息同一事务提交并写入 ordinal；
 * 助手交付沿用同一表，sender 区分方向。文件本体在角色受管目录
 * `attachments/<attachmentId>.<扩展名>`，行内只保存相对路径与摘要。
 */
const BUSINESS_V42_SQL = `
CREATE TABLE IF NOT EXISTS message_attachments (
  attachment_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  message_id TEXT REFERENCES messages(message_id),
  window_id TEXT REFERENCES windows(window_id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  sender TEXT NOT NULL CHECK (sender IN ('user', 'assistant')),
  kind TEXT NOT NULL CHECK (kind IN ('image', 'document', 'other')),
  file_name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  sha256 TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  status TEXT NOT NULL CHECK (status IN ('staged', 'committed', 'deleted')),
  created_at TEXT NOT NULL,
  committed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_message_attachments_message_ordinal
  ON message_attachments (message_id, ordinal)
  WHERE message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_message_attachments_message
  ON message_attachments (message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_message_attachments_role_status
  ON message_attachments (role_id, status, created_at);
`;

/**
 * V43：对话普通引用与助手交付执行关联（DL-232 第一阶段收尾）。
 *
 * - `message_attachments.execution_id` 关联执行中暂存交付的产物，待助手回复
 *   成功保存后再同事务提交；重试或重生成按摘要防重复。
 * - `message_references` 独立保存用户对消息、附件与文档页码/行号的引用，
 *   与 DL-208 的 `replyToMessageId`（结算动态提问等待）完全解耦。
 */
const BUSINESS_V43_SQL = `
ALTER TABLE message_attachments ADD COLUMN execution_id TEXT REFERENCES executions(execution_id);

CREATE INDEX IF NOT EXISTS idx_message_attachments_execution_staged
  ON message_attachments (execution_id, sender, status)
  WHERE execution_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS message_references (
  reference_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  source_message_id TEXT NOT NULL REFERENCES messages(message_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('message', 'attachment')),
  target_message_id TEXT NOT NULL REFERENCES messages(message_id),
  target_attachment_id TEXT REFERENCES message_attachments(attachment_id),
  locator_json TEXT,
  excerpt TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_message_references_source_ordinal
  ON message_references (source_message_id, ordinal);

CREATE INDEX IF NOT EXISTS idx_message_references_target_message
  ON message_references (target_message_id);
`;

function migrateBusinessV43(db: Database.Database): void {
  addColumnIfMissing(db, "message_attachments", "execution_id", "TEXT REFERENCES executions(execution_id)");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_message_attachments_execution_staged
      ON message_attachments (execution_id, sender, status)
      WHERE execution_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS message_references (
      reference_id TEXT PRIMARY KEY,
      role_id TEXT NOT NULL REFERENCES roles(role_id),
      source_message_id TEXT NOT NULL REFERENCES messages(message_id),
      window_id TEXT NOT NULL REFERENCES windows(window_id),
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('message', 'attachment')),
      target_message_id TEXT NOT NULL REFERENCES messages(message_id),
      target_attachment_id TEXT REFERENCES message_attachments(attachment_id),
      locator_json TEXT,
      excerpt TEXT,
      created_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_references_source_ordinal
      ON message_references (source_message_id, ordinal);

    CREATE INDEX IF NOT EXISTS idx_message_references_target_message
      ON message_references (target_message_id);
  `);
}

const BUSINESS_V44_SQL = BUSINESS_V40_STREAM_SQL.replace(
  "'task_cancelled', 'turn_mutated'", "'task_cancelled', 'turn_mutated', 'model_call_status'",
);

/** V45：消息表补充开场白标记（仅用于首聊前种子开场白，不写入记忆证据与反思）。 */
const MESSAGE_CHANNEL_COLUMN = "TEXT NOT NULL DEFAULT 'scene' CHECK (channel IN ('scene', 'phone'))";
const BUSINESS_V46_SQL = `ALTER TABLE messages ADD COLUMN channel ${MESSAGE_CHANNEL_COLUMN};`;

function activeStageEvidence(row: "OLD" | "NEW"): string {
  return `(${row}.deleted_at IS NULL AND ${row}.is_opening = 0
    AND (${row}.sender = 'user' OR ${row}.status IN ('completed', 'interrupted', 'receipt_delivered')))`;
}

function advanceStageEvidence(row: "OLD" | "NEW"): string {
  return `INSERT INTO window_stage_verification_scopes (window_id, evidence_version)
    SELECT window_id, 1 FROM windows WHERE window_id = ${row}.window_id
    ON CONFLICT(window_id) DO UPDATE SET evidence_version = evidence_version + 1;`;
}

const BUSINESS_V47_SQL = `
CREATE TABLE IF NOT EXISTS window_stage_verification_scopes (
  window_id TEXT PRIMARY KEY REFERENCES windows(window_id) ON DELETE CASCADE,
  evidence_version INTEGER NOT NULL DEFAULT 0,
  stage_entry_id TEXT NOT NULL DEFAULT 'initial',
  stage_entered_after_sequence INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stage_verification_candidates (
  anchor_message_id TEXT PRIMARY KEY REFERENCES messages(message_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  dialogue_mode TEXT NOT NULL CHECK (dialogue_mode IN ('chat', 'story')),
  from_stage_id TEXT NOT NULL,
  card_revision INTEGER NOT NULL,
  stage_entry_id TEXT NOT NULL,
  proposal_json TEXT CHECK (json_valid(proposal_json)),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'retry', 'insufficient', 'invalidated', 'applied', 'failed')),
  evidence_version INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  rule_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(rule_ids_json)),
  applied_rule_id TEXT,
  evidence_message_ids_json TEXT CHECK (json_valid(evidence_message_ids_json)),
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stage_verification_pending
  ON stage_verification_candidates(role_id, window_id)
  WHERE status IN ('pending', 'running', 'retry');

CREATE TRIGGER IF NOT EXISTS messages_stage_evidence_insert AFTER INSERT ON messages
WHEN ${activeStageEvidence("NEW")}
BEGIN
  ${advanceStageEvidence("NEW")}
END;

CREATE TRIGGER IF NOT EXISTS messages_stage_evidence_update
AFTER UPDATE OF content, status, deleted_at, channel, sequence, is_opening ON messages
WHEN (${activeStageEvidence("OLD")} != ${activeStageEvidence("NEW")})
  OR (${activeStageEvidence("NEW")} AND (
    OLD.content IS NOT NEW.content OR OLD.channel IS NOT NEW.channel OR OLD.sequence IS NOT NEW.sequence
  ))
BEGIN
  ${advanceStageEvidence("NEW")}
  UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = NEW.updated_at
   WHERE window_id = NEW.window_id AND status IN ('pending', 'running', 'retry')
     AND ${activeStageEvidence("OLD")} AND NOT ${activeStageEvidence("NEW")};
END;

CREATE TRIGGER IF NOT EXISTS messages_stage_evidence_delete AFTER DELETE ON messages
WHEN ${activeStageEvidence("OLD")}
BEGIN
  ${advanceStageEvidence("OLD")}
  UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = OLD.updated_at
   WHERE window_id = OLD.window_id AND status IN ('pending', 'running', 'retry');
END;

CREATE TRIGGER IF NOT EXISTS roles_invalidate_stage_verification AFTER UPDATE OF definition_revision ON roles
WHEN OLD.definition_revision IS NOT NEW.definition_revision
BEGIN
  UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = NEW.updated_at
   WHERE role_id = NEW.role_id AND status IN ('pending', 'running', 'retry');
  UPDATE window_stage_verification_scopes
     SET stage_entry_id = lower(hex(randomblob(16))),
         stage_entered_after_sequence = COALESCE((SELECT MAX(sequence) FROM messages m
           WHERE m.window_id = window_stage_verification_scopes.window_id AND m.deleted_at IS NULL
             AND m.is_opening = 0 AND (m.sender = 'user' OR m.status IN ('completed', 'interrupted', 'receipt_delivered'))), 0)
   WHERE window_id IN (SELECT window_id FROM windows WHERE role_id = NEW.role_id);
END;
`;

const ACTION_TOOL_COLUMNS = {
  effect: "TEXT NOT NULL DEFAULT 'unknown' CHECK (effect IN ('unknown', 'read', 'action'))",
  dialogue_scope_id: "TEXT REFERENCES messages(message_id)",
  dialogue_occurrence: "INTEGER NOT NULL DEFAULT 1 CHECK (dialogue_occurrence > 0)",
  dialogue_source_json: "TEXT CHECK (json_valid(dialogue_source_json))",
};
const ACTION_TOOL_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_calls_dialogue_action
  ON tool_calls(dialogue_scope_id, tool_name, dialogue_occurrence, args_json)
  WHERE dialogue_scope_id IS NOT NULL;`;
const BUSINESS_V48_SQL = Object.entries(ACTION_TOOL_COLUMNS)
  .map(([name, definition]) => `ALTER TABLE tool_calls ADD COLUMN ${name} ${definition};`).join("\n") + ACTION_TOOL_INDEX;

function migrateBusinessV48(db: Database.Database): void {
  for (const [name, definition] of Object.entries(ACTION_TOOL_COLUMNS)) {
    addColumnIfMissing(db, "tool_calls", name, definition);
  }
  db.exec(ACTION_TOOL_INDEX);
}

const SEGMENT_BACKGROUND_COLUMN = "TEXT CHECK (background_json IS NULL OR json_valid(background_json))";
const WORLDBOOK_IMAGES_SQL = `
CREATE TABLE IF NOT EXISTS worldbook_images (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  image_id TEXT NOT NULL CHECK (length(image_id) = 64),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp')),
  data_base64 TEXT NOT NULL CHECK (length(data_base64) BETWEEN 1 AND 2796204),
  PRIMARY KEY (role_id, image_id)
);`;
const BUSINESS_V49_SQL = WORLDBOOK_IMAGES_SQL + `ALTER TABLE message_segments ADD COLUMN background_json ${SEGMENT_BACKGROUND_COLUMN};`;

function migrateBusinessV49(db: Database.Database): void {
  db.exec(WORLDBOOK_IMAGES_SQL);
  addColumnIfMissing(db, "message_segments", "background_json", SEGMENT_BACKGROUND_COLUMN);
}

const SPRITE_PERFORMANCE_COLUMN = "TEXT CHECK (performance_json IS NULL OR (usage = 'sprite' AND json_valid(performance_json)))";
// 作品按角色分库。每次只存新内容，其余单元引用上一稿的摘要。
const BUSINESS_V53_SQL = `
CREATE TABLE IF NOT EXISTS material_revisions (
  project_id TEXT NOT NULL, revision INTEGER NOT NULL, plan_json TEXT NOT NULL, files_json TEXT NOT NULL,
  release_digest TEXT, execution_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,revision)
);
CREATE TABLE IF NOT EXISTS material_sources (digest TEXT PRIMARY KEY, content TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS material_deliveries (
  attachment_id TEXT PRIMARY KEY REFERENCES message_attachments(attachment_id) ON DELETE CASCADE,
  project_id TEXT NOT NULL, revision INTEGER NOT NULL,
  FOREIGN KEY(project_id,revision) REFERENCES material_revisions(project_id,revision) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS material_previews (
  preview_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, window_id TEXT NOT NULL,
  execution_id TEXT NOT NULL, target_role_id TEXT, summary TEXT NOT NULL, result_json TEXT
);
CREATE TABLE IF NOT EXISTS material_applications (
  preview_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL
);`;
const BUSINESS_V54_SQL = `
ALTER TABLE material_revisions ADD COLUMN review_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(review_json));
CREATE INDEX IF NOT EXISTS idx_material_revisions_execution ON material_revisions(execution_id);`;

const BUSINESS_V52_SQL = `
ALTER TABLE outfit_assets ADD COLUMN performance_json ${SPRITE_PERFORMANCE_COLUMN};
ALTER TABLE message_segments ADD COLUMN sprite_motion TEXT;`;

function migrateBusinessV52(db: Database.Database): void {
  addColumnIfMissing(db, "outfit_assets", "performance_json", SPRITE_PERFORMANCE_COLUMN);
  addColumnIfMissing(db, "message_segments", "sprite_motion", "TEXT");
}

const BUSINESS_V51_SQL = "ALTER TABLE message_segments ADD COLUMN other_speaker TEXT;";

function migrateBusinessV51(db: Database.Database): void {
  addColumnIfMissing(db, "message_segments", "other_speaker", "TEXT");
  const messages = db.prepare(`
    SELECT m.rowid AS id, m.message_id, m.content, r.display_name, COALESCE(e.dialogue_mode, 'chat') AS mode
    FROM messages m JOIN windows w USING (window_id) JOIN roles r ON r.role_id=w.role_id
    LEFT JOIN executions e ON e.execution_id=m.execution_id
    WHERE m.rowid>? AND m.sender='assistant' AND m.channel='scene' AND m.content GLOB '*[“「『]*'
    ORDER BY m.rowid LIMIT 100`);
  const segments = db.prepare(`SELECT segment_id, kind, start_offset AS startOffset, end_offset AS endOffset
    FROM message_segments WHERE message_id=? ORDER BY ordinal`);
  const update = db.prepare("UPDATE message_segments SET kind=?, other_speaker=?, voice_emotion=NULL WHERE segment_id=?");
  let position = 0;
  for (;;) {
    const batch = messages.all(position) as Array<{
      id: number; message_id: string; content: string; display_name: string; mode: "story" | "chat";
    }>;
    if (!batch.length) break;
    for (const message of batch) {
      const rows = segments.all(message.message_id) as Array<{
        segment_id: string; kind: "speech" | "narration"; startOffset: number; endOffset: number;
      }>;
      for (const change of legacySpeakerCorrections(message.content, message.mode, message.display_name, rows)) {
        update.run(change.kind, change.otherSpeaker ?? null, rows[change.index]!.segment_id);
      }
      position = message.id;
    }
  }
}

const BUSINESS_V45_SQL =
  "ALTER TABLE messages ADD COLUMN is_opening INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1));";

function migrateBusinessV44(db: Database.Database): void {
  if (eventTypeWhitelisted(db, "execution_stream_events", "model_call_status")) return;
  const cursor = readAutoincrementCursor(db, "execution_stream_events");
  db.exec(BUSINESS_V44_SQL);
  restoreAutoincrementCursor(db, "execution_stream_events", cursor);
}

// 保留发布过的完整建库语句，迁移回归可直接建立真实的旧库。
export const BUSINESS_SCHEMA_V60_SQL =
  BUSINESS_SCHEMA_V22_SQL + BUSINESS_V23_SQL + BUSINESS_V24_SQL + BUSINESS_V26_SQL + BUSINESS_V27_SQL + BUSINESS_V28_SQL + BUSINESS_V29_SQL + BUSINESS_V30_SQL + BUSINESS_V31_SQL + BUSINESS_V32_SQL + BUSINESS_V33_SQL + BUSINESS_V34_SQL + BUSINESS_V35_SQL + BUSINESS_V36_SQL + BUSINESS_V37_STREAM_SQL + BUSINESS_V38_SQL + BUSINESS_V39_SQL + BUSINESS_V40_SQL + BUSINESS_V41_SQL + BUSINESS_V42_SQL + BUSINESS_V43_SQL + BUSINESS_V44_SQL + BUSINESS_V45_SQL + BUSINESS_V46_SQL + BUSINESS_V47_SQL + BUSINESS_V48_SQL + BUSINESS_V49_SQL + BUSINESS_V50_SQL + BUSINESS_V51_SQL + BUSINESS_V52_SQL + BUSINESS_V53_SQL + BUSINESS_V54_SQL + TASK_PLAN_SCHEMA_SQL + BUSINESS_V56_SQL + BUSINESS_V57_SQL + BUSINESS_V58_SQL + BUSINESS_V59_SQL + BUSINESS_V60_SQL;

// 清理零发布占位时保留代际与终态，发布事件编号不依赖事件行的保留周期。
const BUSINESS_V61_SQL = `
CREATE TABLE IF NOT EXISTS execution_outputs (
  execution_id TEXT NOT NULL
    REFERENCES executions(execution_id) ON DELETE CASCADE,
  output_epoch INTEGER NOT NULL CHECK(output_epoch > 0),
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  channel TEXT NOT NULL CHECK(channel IN ('scene','phone')),
  state TEXT NOT NULL CHECK(
    state IN ('open','completed','interrupted','failed','discarded')
  ),
  published_text TEXT NOT NULL DEFAULT '',
  published_end INTEGER NOT NULL DEFAULT 0 CHECK(published_end >= 0),
  published_ordinal INTEGER NOT NULL DEFAULT 0 CHECK(published_ordinal >= 0),
  parser_version INTEGER NOT NULL CHECK(parser_version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(execution_id, output_epoch)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_execution_output_open
ON execution_outputs(execution_id)
WHERE state = 'open';

CREATE INDEX IF NOT EXISTS idx_execution_output_message
ON execution_outputs(message_id, output_epoch);

CREATE INDEX IF NOT EXISTS idx_execution_output_window
ON execution_outputs(role_id, window_id, updated_at);

CREATE TABLE IF NOT EXISTS execution_drafts (
  execution_id TEXT NOT NULL,
  output_epoch INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  clean_text TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(execution_id, output_epoch),
  FOREIGN KEY(execution_id, output_epoch)
    REFERENCES execution_outputs(execution_id, output_epoch)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS published_output_units (
  execution_id TEXT NOT NULL,
  output_epoch INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal > 0),
  segment_id TEXT,
  start_offset INTEGER NOT NULL CHECK(start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK(end_offset > start_offset),
  kind TEXT NOT NULL CHECK(
    kind IN ('speech','narration','bubble','literal')
  ),
  publication_event_id INTEGER NOT NULL CHECK(publication_event_id > 0),
  performance_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(execution_id, output_epoch, ordinal),
  FOREIGN KEY(execution_id, output_epoch)
    REFERENCES execution_outputs(execution_id, output_epoch)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_published_unit_segment
ON published_output_units(segment_id)
WHERE segment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversation_stream_cursors (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  stream_epoch INTEGER NOT NULL CHECK(stream_epoch > 0),
  high_watermark INTEGER NOT NULL DEFAULT 0 CHECK(high_watermark >= 0),
  retained_after INTEGER NOT NULL DEFAULT 0 CHECK(retained_after >= 0),
  updated_at TEXT NOT NULL,
  CHECK(retained_after <= high_watermark),
  PRIMARY KEY(role_id, window_id)
);

CREATE TABLE IF NOT EXISTS presentation_acks (
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  output_epoch INTEGER NOT NULL,
  through_ordinal INTEGER NOT NULL DEFAULT 0 CHECK(through_ordinal >= 0),
  last_audio_ordinal INTEGER CHECK(last_audio_ordinal >= 0 AND last_audio_ordinal <= through_ordinal),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(window_id, client_id, execution_id, output_epoch),
  FOREIGN KEY(execution_id, output_epoch)
    REFERENCES execution_outputs(execution_id, output_epoch)
    ON DELETE CASCADE
);
`;

export const BUSINESS_SCHEMA_V61_SQL = BUSINESS_SCHEMA_V60_SQL + BUSINESS_V61_SQL;

// V62：创建日记时快照尚不存在，日志只引用所属角色，完成后仅保留幂等回执。
const BUSINESS_V62_SQL = `
CREATE TABLE IF NOT EXISTS diary_write_journal (
  operation_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  diary_id TEXT NOT NULL,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('create','append','rewrite')),
  relative_path TEXT NOT NULL,
  previous_hash TEXT,
  target_hash TEXT NOT NULL,
  target_content TEXT NOT NULL,
  event_ids_json TEXT NOT NULL CHECK (json_valid(event_ids_json)),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  state TEXT NOT NULL CHECK (state IN ('prepared','file_committed','completed','conflict','failed')),
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_diary_write_pending
  ON diary_write_journal(role_id, diary_id) WHERE state IN ('prepared','file_committed');
CREATE INDEX IF NOT EXISTS idx_diary_write_recovery
  ON diary_write_journal(role_id, state, created_at);
`;

export const BUSINESS_SCHEMA_V62_SQL = BUSINESS_SCHEMA_V61_SQL + BUSINESS_V62_SQL;

// 每个修订独立留锚。末轮编辑会替换待整理记录，历史锚不能级联指向新原话。
const BUSINESS_V63_SQL = `
CREATE TABLE IF NOT EXISTS experience_references (
  evidence_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('direct','room','exchange','autonomy')),
  scope_id TEXT NOT NULL, channel TEXT CHECK(channel IN ('scene','phone')),
  source_id TEXT NOT NULL, source_revision INTEGER NOT NULL CHECK(source_revision > 0),
  actor_id TEXT, occurred_at TEXT NOT NULL, story_time TEXT, content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('completed','interrupted','revoked')),
  revoked_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK((scope_kind='direct') = (channel IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS experience_participants (
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL, relation TEXT NOT NULL CHECK(relation IN ('actor','recipient','witness')),
  PRIMARY KEY(evidence_id, participant_id, relation)
);
CREATE TABLE IF NOT EXISTS experience_derivations (
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
  PRIMARY KEY(evidence_id, target_kind, target_id)
);
CREATE TABLE IF NOT EXISTS memory_fact_versions (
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
  CHECK(valid_to IS NULL OR time_domain = 'story' OR valid_to >= valid_from),
  CHECK(recorded_to IS NULL OR recorded_to >= recorded_from)
);
CREATE TABLE IF NOT EXISTS memory_fact_sources (
  fact_version_id TEXT NOT NULL REFERENCES memory_fact_versions(fact_version_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(fact_version_id, evidence_id)
);
CREATE TABLE IF NOT EXISTS memory_derivation_invalidations (
  invalidation_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  evidence_id TEXT REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  reason TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','done')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_experience_scope_time ON experience_references(role_id, scope_kind, scope_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_experience_participant ON experience_participants(participant_id, relation, evidence_id);
CREATE INDEX IF NOT EXISTS idx_experience_derivation_target ON experience_derivations(target_kind, target_id);
CREATE INDEX IF NOT EXISTS idx_memory_fact_lookup ON memory_fact_versions(role_id, subject_id, predicate, valid_from);
CREATE INDEX IF NOT EXISTS idx_memory_fact_recorded ON memory_fact_versions(role_id, recorded_from, recorded_to);
CREATE INDEX IF NOT EXISTS idx_memory_invalidation_pending ON memory_derivation_invalidations(role_id, state, created_at);

-- 只链接原子来源。聚合、追加和重放都不能把摘要或日记提升为新证据。
CREATE TRIGGER IF NOT EXISTS experience_link_event AFTER INSERT ON memory_event_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'event',NEW.event_id
    FROM experience_references WHERE evidence_id=NEW.evidence_id;
  INSERT OR IGNORE INTO experience_derivations SELECT d.evidence_id,'diary',de.diary_id
    FROM experience_derivations d JOIN diary_events de ON de.event_id=d.target_id
    WHERE d.target_kind='event' AND d.target_id=NEW.event_id AND d.evidence_id=NEW.evidence_id;
  INSERT OR IGNORE INTO experience_derivations SELECT d.evidence_id,'daily_summary',e.refined_summary_id
    FROM experience_derivations d JOIN memory_events e ON e.event_id=d.target_id
    WHERE d.target_kind='event' AND d.target_id=NEW.event_id AND d.evidence_id=NEW.evidence_id
      AND e.refined_summary_id IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS experience_link_summary AFTER UPDATE OF refined_summary_id ON memory_events
WHEN NEW.refined_summary_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'daily_summary',NEW.refined_summary_id
    FROM experience_derivations WHERE target_kind='event' AND target_id=NEW.event_id;
END;
CREATE TRIGGER IF NOT EXISTS experience_link_diary AFTER INSERT ON diary_events BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'diary',NEW.diary_id
    FROM experience_derivations WHERE target_kind='event' AND target_id=NEW.event_id;
END;
CREATE TRIGGER IF NOT EXISTS experience_link_fact AFTER INSERT ON memory_fact_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'fact',NEW.fact_version_id);
END;

-- 阶段或角色卡修订只废止旧候选的授权，不抹去独立发生的对话。
CREATE TRIGGER IF NOT EXISTS experience_stage_anchor AFTER INSERT ON stage_verification_candidates BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT r.evidence_id,'stage',NEW.anchor_message_id
    FROM experience_references r WHERE r.role_id=NEW.role_id AND r.scope_kind='direct' AND r.scope_id=NEW.window_id
      AND r.source_id=NEW.anchor_message_id AND r.status<>'revoked';
END;
CREATE TRIGGER IF NOT EXISTS experience_stage_changed AFTER UPDATE OF status ON stage_verification_candidates
WHEN NEW.status='invalidated' AND OLD.status<>'invalidated' BEGIN
  INSERT INTO memory_derivation_invalidations
    SELECT lower(hex(randomblob(16))),NEW.role_id,d.evidence_id,
      CASE WHEN NEW.card_revision<>(SELECT definition_revision FROM roles WHERE role_id=NEW.role_id)
        THEN 'card_revised' ELSE 'stage_changed' END,'stage',NEW.anchor_message_id,'pending',NEW.updated_at,NEW.updated_at
      FROM (SELECT 1) LEFT JOIN experience_derivations d ON d.target_kind='stage' AND d.target_id=NEW.anchor_message_id;
END;

-- 原话失效和逐目标待办由同一次写入触发，事务回滚时一起消失。无衍生项时仍留下来源回执。
CREATE TRIGGER IF NOT EXISTS experience_enqueue AFTER UPDATE OF status ON experience_references
WHEN NEW.status='revoked' AND OLD.status<>'revoked' BEGIN
  -- 被压缩过的原话无法靠过滤近期消息移除。清空旧投影并让在途摘要的版本校验失败。
  UPDATE window_context_states SET summary_text='',summary_version=summary_version+1,
    covered_until_sequence=0,updated_at=NEW.updated_at
    WHERE window_id=NEW.scope_id AND NEW.scope_kind='direct' AND role_id=NEW.role_id
      AND covered_until_sequence >= (SELECT sequence FROM messages WHERE message_id=NEW.source_id);
  INSERT INTO memory_derivation_invalidations
    SELECT lower(hex(randomblob(16))),NEW.role_id,NEW.evidence_id,COALESCE(NEW.revoked_reason,'source_revoked'),
      COALESCE(d.target_kind,'source'),COALESCE(d.target_id,NEW.source_id),'pending',NEW.updated_at,NEW.updated_at
    FROM (SELECT 1) LEFT JOIN experience_derivations d ON d.evidence_id=NEW.evidence_id;
END;
CREATE TRIGGER IF NOT EXISTS experience_message_change AFTER UPDATE OF content,channel,deleted_at,status ON messages
WHEN OLD.content<>NEW.content OR OLD.channel<>NEW.channel OR NEW.deleted_at IS NOT NULL
  OR (OLD.sender='assistant' AND OLD.status IN ('completed','interrupted') AND NEW.status NOT IN ('completed','interrupted'))
BEGIN
  UPDATE experience_references SET status='revoked', updated_at=NEW.updated_at,
    revoked_reason=CASE WHEN NEW.deleted_at IS NOT NULL THEN 'message_deleted'
      WHEN OLD.content<>NEW.content OR OLD.channel<>NEW.channel THEN 'message_revised' ELSE 'message_regenerated' END
    WHERE scope_kind IN ('direct','autonomy') AND source_id=OLD.message_id AND status<>'revoked';
END;
CREATE TRIGGER IF NOT EXISTS experience_message_delete BEFORE DELETE ON messages BEGIN
  UPDATE experience_references SET status='revoked', revoked_reason='message_deleted', updated_at=OLD.updated_at
    WHERE scope_kind IN ('direct','autonomy') AND source_id=OLD.message_id AND status<>'revoked';
END;
CREATE TRIGGER IF NOT EXISTS experience_message_story AFTER INSERT ON message_scene_snapshots
WHEN json_extract(NEW.snapshot_json,'$.timeAndScene.clockMode')='story' BEGIN
  UPDATE experience_references SET story_time=nullif(json_extract(NEW.snapshot_json,'$.timeAndScene.storyTime'),'')
    WHERE role_id=NEW.role_id AND scope_kind='direct' AND scope_id=NEW.window_id AND source_id=NEW.message_id AND status<>'revoked' AND story_time IS NULL;
END;
CREATE TRIGGER IF NOT EXISTS experience_room_change BEFORE UPDATE OF revision,content ON group_turn_mirrors
WHEN NEW.revision<>OLD.revision OR NEW.content<>OLD.content BEGIN
  UPDATE experience_references SET status='revoked', revoked_reason='room_revised', updated_at=NEW.occurredAt
    WHERE scope_kind='room' AND scope_id=OLD.roomId AND source_id=OLD.turnId AND status<>'revoked';
END;
CREATE TRIGGER IF NOT EXISTS experience_room_delete BEFORE DELETE ON group_turn_mirrors BEGIN
  UPDATE experience_references SET status='revoked', revoked_reason='room_deleted', updated_at=OLD.occurredAt
    WHERE scope_kind='room' AND scope_id=OLD.roomId AND source_id=OLD.turnId AND status<>'revoked';
END;
`;

export const BUSINESS_SCHEMA_V63_SQL = BUSINESS_SCHEMA_V62_SQL + BUSINESS_V63_SQL;

// V64 只记录冲突单元与出处。正文和已确认值仍分别由消息与场景快照持有。
const BUSINESS_V64_SQL = `
CREATE TABLE IF NOT EXISTS scene_field_versions (
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  field_key TEXT NOT NULL CHECK(length(field_key)>0),
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=0),
  manual_revision INTEGER NOT NULL CHECK(manual_revision BETWEEN 0 AND revision),
  source_sequence INTEGER NOT NULL CHECK(source_sequence>=0),
  source_message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK(status IN ('confirmed','pending','uncertain','locked')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(window_id, field_key)
);
CREATE INDEX IF NOT EXISTS idx_scene_field_source ON scene_field_versions(window_id, source_sequence);

CREATE TABLE IF NOT EXISTS pending_scene_fields (
  message_id TEXT NOT NULL REFERENCES scene_extraction_jobs(message_id) ON DELETE CASCADE,
  field_key TEXT NOT NULL CHECK(length(field_key)>0),
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK(sequence>0),
  stage_entry_id TEXT NOT NULL,
  definition_revision INTEGER NOT NULL CHECK(definition_revision>=0),
  preset_version INTEGER NOT NULL CHECK(preset_version>=0),
  base_revision INTEGER NOT NULL CHECK(base_revision>=0),
  base_manual_revision INTEGER NOT NULL CHECK(base_manual_revision BETWEEN 0 AND base_revision),
  operation TEXT NOT NULL CHECK(operation IN ('verify','replace','clear')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','skipped','conflict','invalidated')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(message_id, field_key)
);
CREATE INDEX IF NOT EXISTS idx_pending_scene_fields ON pending_scene_fields(status, message_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS scene_field_dependencies (
  message_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  depends_on_key TEXT NOT NULL CHECK(depends_on_key<>field_key),
  PRIMARY KEY(message_id, field_key, depends_on_key),
  FOREIGN KEY(message_id, field_key) REFERENCES pending_scene_fields(message_id, field_key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scene_field_dependency ON scene_field_dependencies(depends_on_key);
`;

export const BUSINESS_SCHEMA_V64_SQL = BUSINESS_SCHEMA_V63_SQL + BUSINESS_V64_SQL;

const BUSINESS_V65_SQL = `
CREATE TABLE IF NOT EXISTS main_stage_evidence_candidates (
  candidate_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  target_scope TEXT NOT NULL CHECK(target_scope='main'), room_id TEXT NOT NULL,
  stage_entry_id TEXT NOT NULL, card_revision INTEGER NOT NULL, rule_id TEXT NOT NULL,
  evidence_fingerprint TEXT NOT NULL, ledger_version INTEGER NOT NULL, evidence_version INTEGER NOT NULL,
  policy TEXT NOT NULL CHECK(policy IN ('isolated','allow_main_review','allow_main_auto_apply')),
  policy_revision INTEGER NOT NULL CHECK(policy_revision>0),
  current_stage_id TEXT NOT NULL, proposed_stage_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','review_required','approved','rejected','applied','stale')),
  reason TEXT NOT NULL, applied_entry_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_main_stage_evidence_unique ON main_stage_evidence_candidates
  (role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint);
CREATE INDEX IF NOT EXISTS idx_main_stage_status ON main_stage_evidence_candidates(role_id,status,created_at);
CREATE TABLE IF NOT EXISTS main_stage_candidate_sources (
  candidate_id TEXT NOT NULL REFERENCES main_stage_evidence_candidates(candidate_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(candidate_id,evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_main_stage_source ON main_stage_candidate_sources(evidence_id);
CREATE TABLE IF NOT EXISTS stage_evidence_consumptions (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  target_scope TEXT NOT NULL, stage_entry_id TEXT NOT NULL, card_revision INTEGER NOT NULL,
  rule_id TEXT NOT NULL, evidence_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint)
) WITHOUT ROWID;

-- 与 V63 撤销在同一事务撤下未提交建议，包含改写镜像及删除原件的路径。
CREATE TRIGGER IF NOT EXISTS main_stage_source_revoked AFTER UPDATE OF status ON experience_references
WHEN NEW.status='revoked' BEGIN
  UPDATE main_stage_evidence_candidates SET status='stale',reason='SOURCE_REVOKED',updated_at=NEW.updated_at
    WHERE candidate_id IN (SELECT candidate_id FROM main_stage_candidate_sources WHERE evidence_id=NEW.evidence_id)
      AND status IN ('pending','review_required','approved');
END;
CREATE TRIGGER IF NOT EXISTS main_stage_source_deleted BEFORE DELETE ON main_stage_candidate_sources BEGIN
  UPDATE main_stage_evidence_candidates SET status='stale',reason='SOURCE_REMOVED',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE candidate_id=OLD.candidate_id AND status IN ('pending','review_required','approved');
END;
CREATE TRIGGER IF NOT EXISTS main_stage_card_changed AFTER UPDATE OF definition_revision ON roles
WHEN NEW.definition_revision<>OLD.definition_revision BEGIN
  UPDATE main_stage_evidence_candidates SET status='stale',reason='CARD_CHANGED',updated_at=NEW.updated_at
    WHERE role_id=NEW.role_id AND card_revision<>NEW.definition_revision AND status IN ('pending','review_required','approved');
END;
`;

export const BUSINESS_SCHEMA_V65_SQL = BUSINESS_SCHEMA_V64_SQL + BUSINESS_V65_SQL;

const BUSINESS_V66_SQL = `
CREATE TABLE IF NOT EXISTS character_threads (
  thread_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('promise','open_loop','personal_wish','concern')),
  scope_key TEXT NOT NULL, subject_ids_json TEXT NOT NULL CHECK(json_type(subject_ids_json)='array'),
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('candidate','active','resolved','drifted','cooled_off','abandoned','revoked')),
  salience REAL NOT NULL CHECK(salience BETWEEN 0 AND 1),
  occurred_at TEXT NOT NULL, story_deadline TEXT, next_eligible_at TEXT, expires_at TEXT,
  half_life_hours REAL CHECK(half_life_hours>0), last_raised_at TEXT,
  ignored_count INTEGER NOT NULL DEFAULT 0 CHECK(ignored_count>=0),
  revision INTEGER NOT NULL CHECK(revision>0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS character_thread_sources (
  thread_id TEXT NOT NULL REFERENCES character_threads(thread_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(thread_id,evidence_id)
);
CREATE TABLE IF NOT EXISTS character_thread_transitions (
  transition_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES character_threads(thread_id) ON DELETE CASCADE,
  from_status TEXT, to_status TEXT NOT NULL, reason TEXT NOT NULL, evidence_id TEXT,
  revision INTEGER NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY(thread_id,evidence_id) REFERENCES character_thread_sources(thread_id,evidence_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_thread_eligible ON character_threads(role_id,status,next_eligible_at);
CREATE INDEX IF NOT EXISTS idx_thread_scope ON character_threads(role_id,scope_key,status);
CREATE INDEX IF NOT EXISTS idx_thread_source ON character_thread_sources(evidence_id,thread_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_revision ON character_thread_transitions(thread_id,revision);
CREATE TRIGGER IF NOT EXISTS experience_link_thread AFTER INSERT ON character_thread_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'thread',NEW.thread_id);
END;
`;

export const BUSINESS_SCHEMA_V66_SQL = BUSINESS_SCHEMA_V65_SQL + BUSINESS_V66_SQL;

const BUSINESS_V67_SQL = `
CREATE TABLE IF NOT EXISTS learned_preferences (
  preference_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL, canonical_key TEXT NOT NULL, description TEXT NOT NULL, scope_key TEXT NOT NULL,
  confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
  status TEXT NOT NULL CHECK(status IN ('candidate','active','locked','deleted')),
  revision INTEGER NOT NULL CHECK(revision>0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS learned_preference_sources (
  preference_id TEXT NOT NULL REFERENCES learned_preferences(preference_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(preference_id,evidence_id)
);
CREATE TABLE IF NOT EXISTS preference_suppressions (
  suppression_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  canonical_key TEXT NOT NULL, scope_key TEXT NOT NULL, evidence_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_preference_live ON learned_preferences(role_id,subject_id,scope_key,canonical_key)
  WHERE status IN ('candidate','active','locked');
CREATE UNIQUE INDEX IF NOT EXISTS idx_preference_suppression
  ON preference_suppressions(role_id,scope_key,canonical_key,evidence_fingerprint);
CREATE INDEX IF NOT EXISTS idx_preference_source ON learned_preference_sources(evidence_id,preference_id);
CREATE TRIGGER IF NOT EXISTS experience_link_preference AFTER INSERT ON learned_preference_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'preference',NEW.preference_id);
END;
`;

export const BUSINESS_SCHEMA_V67_SQL = BUSINESS_SCHEMA_V66_SQL + BUSINESS_V67_SQL;

const BUSINESS_V68_SQL = `
CREATE TABLE IF NOT EXISTS worldbook_activation_states (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL, entry_version INTEGER NOT NULL, entry_id TEXT NOT NULL,
  last_matched_turn INTEGER, last_injected_turn INTEGER, sticky_until_turn INTEGER,
  cooldown_until_turn INTEGER, delay_until_turn INTEGER, activated_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, PRIMARY KEY(role_id,scope_key,entry_version,entry_id)
);
CREATE TABLE IF NOT EXISTS story_progress_projections (
  window_id TEXT PRIMARY KEY NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  source_sequence INTEGER NOT NULL, scene_generation INTEGER NOT NULL,
  recent_changes_json TEXT NOT NULL, active_thread_ids_json TEXT NOT NULL,
  pending_player_choices_json TEXT NOT NULL, recent_narrative_patterns_json TEXT NOT NULL,
  last_meaningful_change_at TEXT, updated_at TEXT NOT NULL
);
`;
export const BUSINESS_SCHEMA_V68_SQL = BUSINESS_SCHEMA_V67_SQL + BUSINESS_V68_SQL;

const BUSINESS_V69_SQL = `
CREATE TABLE IF NOT EXISTS reflection_opportunities (
  opportunity_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('post_memory','idle','evening')),
  local_date TEXT NOT NULL, eligible_at TEXT NOT NULL, expires_at TEXT,
  source_revision INTEGER NOT NULL, idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed','expired','skipped')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reflection_key ON reflection_opportunities(role_id,idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reflection_evening ON reflection_opportunities(role_id,local_date,kind) WHERE kind = 'evening';
CREATE TABLE IF NOT EXISTS proactive_share_candidates (
  candidate_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL, source_evidence_ids_json TEXT NOT NULL, thread_id TEXT,
  preferred_channel TEXT NOT NULL CHECK(preferred_channel IN ('scene','phone')),
  content TEXT NOT NULL, topic_key TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT,
  conversation_revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','delivered','superseded','expired','cancelled')),
  delivered_message_id TEXT, resolved_reason TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_pending ON proactive_share_candidates(role_id,status,created_at);
`;

export const BUSINESS_SCHEMA_V69_SQL = BUSINESS_SCHEMA_V68_SQL + BUSINESS_V69_SQL;
const BUSINESS_V71_SQL = "ALTER TABLE role_scene_image_settings ADD COLUMN use_visual_director INTEGER NOT NULL DEFAULT 0 CHECK (use_visual_director IN (0,1));";
const BUSINESS_V70_SQL = "ALTER TABLE role_scene_image_settings ADD COLUMN art_style_json TEXT;";

/** V72：放宽 memory_fact_versions 在 story 时间域的字典序 CHECK 约束（保留 real_utc 约束），兼容自由文本剧情时间。 */
function migrateBusinessV72(db: Database.Database): void {
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_fact_versions'").pluck().get() as string | undefined;
  if (!ddl || ddl.includes("time_domain = 'story'")) return;
  db.exec(`
    DROP TRIGGER IF EXISTS experience_link_fact;
    DROP INDEX IF EXISTS idx_memory_fact_lookup;
    DROP INDEX IF EXISTS idx_memory_fact_recorded;
    ALTER TABLE memory_fact_sources RENAME TO legacy_memory_fact_sources;
    ALTER TABLE memory_fact_versions RENAME TO legacy_memory_fact_versions;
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
      CHECK(valid_to IS NULL OR time_domain = 'story' OR valid_to >= valid_from),
      CHECK(recorded_to IS NULL OR recorded_to >= recorded_from)
    );
    CREATE TABLE memory_fact_sources (
      fact_version_id TEXT NOT NULL REFERENCES memory_fact_versions(fact_version_id) ON DELETE CASCADE,
      evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
      PRIMARY KEY(fact_version_id, evidence_id)
    );
    INSERT INTO memory_fact_versions SELECT fact_version_id, role_id, subject_id, predicate, object_id, value, scope_key,
      cardinality, modality, time_domain, valid_from, valid_to, original_valid_to, recorded_from, recorded_to,
      confidence, status, locked, authority, reason FROM legacy_memory_fact_versions;
    INSERT INTO memory_fact_sources SELECT fact_version_id, evidence_id FROM legacy_memory_fact_sources;
    DROP TABLE legacy_memory_fact_sources;
    DROP TABLE legacy_memory_fact_versions;
    CREATE INDEX idx_memory_fact_lookup ON memory_fact_versions(role_id, subject_id, predicate, valid_from);
    CREATE INDEX idx_memory_fact_recorded ON memory_fact_versions(role_id, recorded_from, recorded_to);
    CREATE TRIGGER experience_link_fact AFTER INSERT ON memory_fact_sources BEGIN
      INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'fact',NEW.fact_version_id);
    END;
  `);
}

// V63 的 channel 专属直聊。旧群聊锚没有可靠的渠道快照，不用当前房间状态补写。
export const BUSINESS_SCHEMA_V72_SQL = BUSINESS_SCHEMA_V69_SQL + BUSINESS_V70_SQL + BUSINESS_V71_SQL;
const roomChannelColumn = "TEXT CHECK(room_channel IS NULL OR (scope_kind='room' AND room_channel IN ('scene','phone')))";
export const BUSINESS_SCHEMA_V73_SQL = BUSINESS_SCHEMA_V72_SQL + `ALTER TABLE experience_references ADD COLUMN room_channel ${roomChannelColumn};`;

// 相识直接取自有效的发言锚。每个角色保留自己的理解，后续变化只能接续一个现行版本。
const BUSINESS_V74_SQL = `
CREATE INDEX IF NOT EXISTS idx_experience_peer ON experience_references(role_id,scope_kind,actor_id,occurred_at);
CREATE INDEX IF NOT EXISTS idx_experience_peer_channel ON experience_references(role_id,scope_kind,actor_id,room_channel,occurred_at)
  WHERE room_channel IS NOT NULL;
CREATE TABLE IF NOT EXISTS peer_memories (
  id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('impression','proposed','agreed','declined','fulfilled','cancelled')),
  stance TEXT CHECK(stance IS NULL OR (kind='impression' AND stance IN ('相处自在','愿意靠近','仍在观察','有些顾虑','希望保持距离'))),
  description TEXT NOT NULL, participants TEXT NOT NULL CHECK(json_valid(participants)),
  sources TEXT NOT NULL CHECK(json_valid(sources)), fingerprint TEXT NOT NULL,
  previous_id TEXT UNIQUE, occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_recent ON peer_memories(role_id,occurred_at);
`;

export const BUSINESS_SCHEMA_V74_SQL = BUSINESS_SCHEMA_V73_SQL + BUSINESS_V74_SQL;
// 旧约定没有本人认领分工的原话，不因升级就开始自主筹备。机会与唤醒一并登记，沉默也只消耗一次。
const partColumn = "TEXT CHECK(preparation_quote IS NULL OR kind='agreed')";
const understandingColumn = "TEXT CHECK(understanding IS NULL OR (kind='impression' AND understanding IN ('uncertain','clarified','reconciled')))";
const BUSINESS_V75_SQL = `
CREATE TABLE IF NOT EXISTS peer_outreach (
  wake_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  peer_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('plan','reconnect')),
  basis TEXT NOT NULL,
  session_id TEXT UNIQUE,
  preparation_chars INTEGER NOT NULL DEFAULT 0 CHECK(preparation_chars BETWEEN 0 AND 400)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_outreach_once ON peer_outreach(role_id,peer_id,reason,basis);
`;

export const BUSINESS_SCHEMA_V75_SQL = BUSINESS_SCHEMA_V74_SQL +
  `ALTER TABLE peer_memories ADD COLUMN preparation_quote ${partColumn};
   ALTER TABLE peer_memories ADD COLUMN understanding ${understandingColumn};` + BUSINESS_V75_SQL;

// V83 仅为协商了连续短消息的提交建立时限。旧批次不补造许可。
const expireImageTopic = `
  UPDATE mobile_cognition_items SET state='revoked',summary=''
    WHERE category='imageTopic' AND item_id='topic:' || OLD.message_id;
  UPDATE mobile_cognition_sources SET revoked_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE kind='imageTopic' AND source_id='topic:' || OLD.message_id AND revoked_at IS NULL;`;
export const BUSINESS_V83_SQL = `
CREATE TRIGGER IF NOT EXISTS invalidate_mobile_image_topic AFTER UPDATE OF revision ON mobile_message_versions
WHEN OLD.revision<>NEW.revision BEGIN ${expireImageTopic} END;
CREATE TRIGGER IF NOT EXISTS delete_mobile_image_topic AFTER DELETE ON mobile_message_versions
BEGIN ${expireImageTopic} END;
CREATE TABLE IF NOT EXISTS mobile_bursts (
  batch_id TEXT PRIMARY KEY REFERENCES mobile_reply_batches(batch_id) ON DELETE CASCADE,
  scope_version INTEGER NOT NULL, policy_key TEXT NOT NULL, started_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL, input_count INTEGER NOT NULL CHECK(input_count BETWEEN 1 AND 6),
  characters INTEGER NOT NULL CHECK(characters BETWEEN 1 AND 4000),
  phase TEXT NOT NULL CHECK(phase IN ('collecting','frozen','claimed','dispatched','committed',
    'cancelled','interrupted','failed','unconfirmed'))
);
CREATE INDEX IF NOT EXISTS idx_mobile_batch_inputs ON mobile_reply_batch_inputs(batch_id);
`;

export const BUSINESS_V84_SQL = `
CREATE TABLE IF NOT EXISTS autonomy_rhythm (
  role_id TEXT NOT NULL PRIMARY KEY REFERENCES roles(role_id) ON DELETE CASCADE,
  cycle_seq INTEGER NOT NULL DEFAULT 0 CHECK(typeof(cycle_seq)='integer' AND cycle_seq>=0),
  local_date TEXT NOT NULL CHECK(date(local_date) IS local_date),
  last_event_key TEXT NOT NULL CHECK(length(last_event_key)>0),
  next_idle_at TEXT NOT NULL CHECK(julianday(next_idle_at) IS NOT NULL),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_outfit_reviews (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  local_date TEXT NOT NULL CHECK(date(local_date) IS local_date),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','charged','selected','applied','interrupted','failed','stale')),
  expected_state_version INTEGER NOT NULL CHECK(typeof(expected_state_version)='integer' AND expected_state_version>=0),
  model_call_id TEXT UNIQUE REFERENCES model_calls(model_call_id),
  counted INTEGER NOT NULL DEFAULT 0 CHECK(counted IN (0,1)),
  outfit_id TEXT REFERENCES outfits(outfit_id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(role_id,local_date),
  CHECK(model_call_id IS NOT NULL OR (counted=0 AND status IN ('pending','selected','applied','stale'))),
  CHECK(status<>'pending' OR model_call_id IS NULL),
  CHECK(status NOT IN ('selected','applied') OR outfit_id IS NOT NULL),
  CHECK(status IN ('selected','applied','stale') OR outfit_id IS NULL)
);
CREATE TABLE IF NOT EXISTS memory_surface_receipts (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES memory_events(event_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'recalled' CHECK(status IN ('recalled','retained','mentioned')),
  recalled_at TEXT NOT NULL, retained_at TEXT, mentioned_at TEXT,
  message_id TEXT REFERENCES messages(message_id) ON DELETE CASCADE,
  PRIMARY KEY(role_id,execution_id),
  CHECK((status='recalled')=(retained_at IS NULL)),
  CHECK((status='mentioned')=(mentioned_at IS NOT NULL)),
  CHECK((status='mentioned')=(message_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_surface_cooldown ON memory_surface_receipts(role_id,event_id,mentioned_at);
`;

export function openBusinessDatabase(
  dbPath: string,
  options: DatabaseOpenOptions = {},
): OpenedDatabase {
  return openVersionedDatabase(
    dbPath,
    BUSINESS_SCHEMA_VERSION,
    BUSINESS_SCHEMA_V75_SQL + MOBILE_MESSAGE_SCHEMA + MOBILE_SYNC_SCHEMA + MOBILE_MEDIA_SCHEMA + MOBILE_MEDIA_TRIGGERS + BUSINESS_V79_SQL + BUSINESS_V80_SQL +
      "ALTER TABLE scene_extraction_jobs ADD COLUMN strategy " + EXTRACTION_STRATEGY_COLUMN + ";" + BUSINESS_V81_TABLES_SQL + BUSINESS_V82_SQL + BUSINESS_V83_SQL + BUSINESS_V84_SQL,
    {
      1: (db) => {
        db.exec(BUSINESS_V2_SQL);
        backfillEvidence(db, options.timeZone);
      },
      2: (db) => db.exec(BUSINESS_V3_SQL),
      3: (db) => db.exec(BUSINESS_V4_SQL),
      4: (db) => db.exec(BUSINESS_V5_SQL),
      5: (db) => db.exec(BUSINESS_V6_SQL),
      6: (db) => db.exec(BUSINESS_V7_SQL),
      7: (db) => db.exec(BUSINESS_V8_SQL),
      8: (db) => db.exec(BUSINESS_V9_SQL),
      9: (db) => db.exec(BUSINESS_V10_SQL),
      10: (db) => db.exec(BUSINESS_V11_SQL),
      11: (db) => db.exec(BUSINESS_V12_SQL),
      12: (db) => {
        db.exec(BUSINESS_V13_TABLES_SQL);
        if (!eventTypeWhitelisted(db, "execution_stream_events", "scene_image_task")) {
          const cursor = readAutoincrementCursor(db, "execution_stream_events");
          db.exec(BUSINESS_V13_STREAM_SQL);
          restoreAutoincrementCursor(db, "execution_stream_events", cursor);
        }
      },
      13: (db) => db.exec(BUSINESS_V14_SQL),
      14: (db) => db.exec(BUSINESS_V15_SQL),
      15: (db) => db.exec(BUSINESS_V16_SQL),
      16: (db) => db.exec(BUSINESS_V17_SQL),
      17: (db) => db.exec(BUSINESS_V18_SQL),
      18: (db) => db.exec(BUSINESS_V19_SQL),
      19: (db) => db.exec(BUSINESS_V20_SQL),
      20: migrateBusinessV21,
      21: migrateBusinessV22,
      22: (db) => {
        db.exec(BUSINESS_V23_SQL);
        retireLegacyWebPrefetchEvidence(db);
      },
      23: (db) => db.exec(BUSINESS_V24_SQL),
      24: (db) => {
        assertFtsIndex(db);
        db.exec(`ALTER TABLE memory_revisions RENAME TO memory_revisions_v24;
          ${MEMORY_REVISIONS_SQL}
          INSERT INTO memory_revisions SELECT * FROM memory_revisions_v24;
          DROP TABLE memory_revisions_v24;`);
        if (!(db.pragma("table_info(memory_search_documents)") as Array<{ name: string }>).some(column => column.name === "related_text")) {
          db.exec("ALTER TABLE memory_search_documents ADD COLUMN related_text TEXT NOT NULL DEFAULT ''");
        }
        const memory = new MemoryStore(db);
        memory.rebuildEventSearch();
        memory.rebuildSummarySearch();
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_activities'").get()) {
          restoreAutonomyShareLinks(db);
        }
      },
      25: (db) => db.exec(BUSINESS_V26_SQL),
      26: (db) => db.exec(BUSINESS_V27_SQL),
      27: (db) => db.exec(BUSINESS_V28_SQL),
      28: (db) => db.exec(BUSINESS_V29_SQL),
      29: (db) => db.exec(BUSINESS_V30_SQL),
      30: (db) => {
        addColumnIfMissing(db, "engineering_jobs", "model_resource_id", "TEXT");
        addColumnIfMissing(db, "engineering_jobs", "model_name", "TEXT");
      },
      31: (db) => db.exec(BUSINESS_V32_SQL),
      32: (db) => db.exec(BUSINESS_V33_SQL),
      33: migrateBusinessV34,
      34: migrateBusinessV35,
      35: (db) => db.exec(BUSINESS_V36_SQL),
      36: migrateBusinessV37,
      37: migrateBusinessV38,
      38: (db) => addColumnIfMissing(db, "windows", "dialogue_preset_json", "TEXT"),
      39: migrateBusinessV40,
      40: (db) => addColumnIfMissing(db, "outfits", "pending_image_prompt", "TEXT"),
      41: (db) => db.exec(BUSINESS_V42_SQL),
      42: migrateBusinessV43,
      43: migrateBusinessV44,
      44: (db) =>
        addColumnIfMissing(
          db,
          "messages",
          "is_opening",
          "INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1))",
        ),
      45: (db) => addColumnIfMissing(db, "messages", "channel", MESSAGE_CHANNEL_COLUMN),
      46: (db) => db.exec(BUSINESS_V47_SQL),
      47: migrateBusinessV48,
      48: migrateBusinessV49,
      49: (db) => { if (!db.prepare("SELECT 1 FROM pragma_table_info('executions') WHERE name='room_turn_id'").get()) db.exec(BUSINESS_V50_SQL); },
      50: migrateBusinessV51,
      51: migrateBusinessV52,
      52: (db) => db.exec(BUSINESS_V53_SQL),
      53: (db) => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('material_revisions') WHERE name='review_json'").get())
          db.exec(BUSINESS_V54_SQL);
      },
      54: migrateBusinessV55,
      55: db => {
        for (const [name, type] of Object.entries(engineeringColumns)) addColumnIfMissing(db, "engineering_jobs", name, type);
        db.exec(dispatchIndex);
      },
      56: db => {
        for (const [name, type] of Object.entries(checkColumns)) addColumnIfMissing(db, "engineering_jobs", name, type);
        db.exec(taskExecutionsIndex);
      },
      58: db => db.exec(BUSINESS_V59_SQL),
      59: db => db.exec(BUSINESS_V60_SQL),
      60: db => db.exec(BUSINESS_V61_SQL),
      61: db => db.exec(BUSINESS_V62_SQL),
      62: db => {
        db.exec(BUSINESS_V63_SQL);
        backfillExperienceReferences(db);
      },
      63: db => db.exec(BUSINESS_V64_SQL),
      64: db => db.exec(BUSINESS_V65_SQL),
      65: db => db.exec(BUSINESS_V66_SQL),
      66: db => db.exec(BUSINESS_V67_SQL),
      67: db => db.exec(BUSINESS_V68_SQL),
      68: db => db.exec(BUSINESS_V69_SQL),
      69: db => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('role_scene_image_settings') WHERE name='art_style_json'").get()) {
          db.exec(BUSINESS_V70_SQL);
        }
      },
      70: db => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('role_scene_image_settings') WHERE name='use_visual_director'").get()) {
          db.exec(BUSINESS_V71_SQL);
        }
      },
      71: migrateBusinessV72,
      72: db => addColumnIfMissing(db, "experience_references", "room_channel", roomChannelColumn),
      73: db => db.exec(BUSINESS_V74_SQL),
      74: db => {
        addColumnIfMissing(db,"peer_memories","preparation_quote",partColumn);
        addColumnIfMissing(db,"peer_memories","understanding",understandingColumn);
        db.exec(BUSINESS_V75_SQL);
      },
      75: db => db.exec(MOBILE_MESSAGE_SCHEMA),
      76: db => db.exec(MOBILE_SYNC_SCHEMA),
      79: db => db.exec(BUSINESS_V80_SQL),
      82: db => db.exec(BUSINESS_V83_SQL),
      83: db => db.exec(BUSINESS_V84_SQL),
      81: db => {
        for (const [name, type] of Object.entries(V82_THREAD_COLUMNS)) addColumnIfMissing(db,"character_threads",name,type);
        db.exec(BUSINESS_V82_TABLES_SQL);
        const initial = db.prepare("SELECT version_id,description FROM learned_preference_versions WHERE reason='migration'")
          .all() as {version_id:string;description:string}[];
        const setValue = db.prepare("UPDATE learned_preference_versions SET value_key=? WHERE version_id=?");
        for (const row of initial) setValue.run(preferenceValue(row.description),row.version_id);
      },
      80: db => {
        addColumnIfMissing(db, "scene_extraction_jobs", "strategy", EXTRACTION_STRATEGY_COLUMN);
        db.exec(BUSINESS_V81_TABLES_SQL);
        // 旧合并键保留供历史快照回查。两条新锚点分别继承其版本、原件与锁定状态。
        for (const [old, key] of [["relationship","relationship:tone"], ["relationship","relationship:agreement"],
          ["mood:role","subtext:role"]] as const) {
          // 旧版情绪字段同时承载潜台词，保留计龄、人工修订与可信状态。
          db.prepare(`INSERT OR IGNORE INTO scene_field_versions
            (window_id,field_key,role_id,revision,manual_revision,source_sequence,source_message_id,status,updated_at)
            SELECT window_id,?,role_id,revision,manual_revision,source_sequence,source_message_id,status,updated_at
            FROM scene_field_versions WHERE field_key=?`).run(key, old);
        }
        db.exec(`INSERT OR IGNORE INTO pending_scene_fields
          (message_id,field_key,role_id,window_id,sequence,stage_entry_id,definition_revision,preset_version,
           base_revision,base_manual_revision,operation,status,created_at,updated_at)
          SELECT message_id,'subtext:role',role_id,window_id,sequence,stage_entry_id,definition_revision,preset_version,
            base_revision,base_manual_revision,operation,status,created_at,updated_at
          FROM pending_scene_fields WHERE field_key='mood:role' AND status='pending'`);
      },
      78: db => {
        for (const [table, fields] of Object.entries(V79_COLUMNS))
          for (const [name,type] of Object.entries(fields)) addColumnIfMissing(db,table,name,type);
        db.exec(V79_TABLES_SQL);
        migrateAutonomyV79(db,options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
      },
      77: db => {
        for (const [key, type] of Object.entries(MOBILE_MEDIA_COLUMNS)) addColumnIfMissing(db, "mobile_submissions", key, type);
        db.exec(MOBILE_MEDIA_TRIGGERS);
      },
      57: db => {
        addColumnIfMissing(db, "roles", "pending_reflection_at", "TEXT");
        addColumnIfMissing(db, "roles", "pending_reflection_immediate", "INTEGER NOT NULL DEFAULT 0 CHECK (pending_reflection_immediate IN (0,1))");
      },
    },
    BUSINESS_TABLES,
    BUSINESS_INDEXES,
    BUSINESS_COLUMNS,
    options,
    BUSINESS_TRIGGERS,
  );
}
