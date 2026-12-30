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
  BUSINESS_V21_SQL,
  BUSINESS_V22_SQL,
} from "./schema-business-migrations.js";

export const BUSINESS_SCHEMA_VERSION = 84;

export const BUSINESS_TABLES = [
  "autonomy_rhythm", "daily_outfit_reviews", "memory_surface_receipts",
  "mobile_cognition_sources",
  "mobile_cognition_items",
  "mobile_cognition_dependencies",
  "mobile_cognition_links",
  "mobile_cognition_deliveries",
  "mobile_reply_batches",
  "mobile_bursts",
  "mobile_reply_batch_inputs",
  "mobile_reply_attempts",
  "task_plans", "task_step_attempts",
  "material_revisions", "material_sources", "material_previews", "material_applications",
  "pending_model_usage", "engineering_pending_results",
  "engineering_jobs", "engineering_wakes",
  "window_context_states",
  "window_scene_states",
  "message_scene_snapshots",
  "scene_extraction_jobs", "story_player_choices",
  "scene_field_versions", "pending_scene_fields", "scene_field_dependencies",
  "window_stage_verification_scopes",
  "stage_verification_candidates",
  "main_stage_evidence_candidates", "main_stage_candidate_sources", "stage_evidence_consumptions",
  "role_dialogue_presets",
  "role_dialogue_preset_versions",
  "story_continue_intents",
  "task_reply_requests",
  "roles",
  "windows",
  "messages",
  "mobile_message_versions", "mobile_submissions", "mobile_execution_inputs",
  "mobile_read_marks", "mobile_window_sync",
  "message_attachments",
  "message_references",
  "tasks",
  "executions",
  "execution_outputs",
  "execution_drafts",
  "published_output_units",
  "conversation_stream_cursors",
  "presentation_acks",
  "execution_tasks",
  "tool_calls",
  "tool_call_mode_events",
  "tool_results",
  "role_bindings",
  "task_resource_continuations",
  "memory_batches",
  "memory_triggers",
  "group_turn_mirrors",
  "evidence_records",
  "experience_references",
  "experience_participants",
  "peer_memories",
  "peer_outreach",
  "experience_derivations",
  "memory_fact_versions",
  "memory_fact_sources",
  "worldbook_activation_states",
  "story_progress_projections",
  "reflection_inputs",
  "autonomy_schedules",
  "autonomy_schedule_commands",
  "reminder_deliveries",
  "autonomy_records",
  "autonomy_evidence_policy",
  "memory_formation_units",
  "memory_formation_effects",
  "concern_signals",
  "reflection_opportunities",
  "proactive_share_candidates",
  "character_threads",
  "thread_delivery_observations",
  "life_projects",
  "life_project_steps",
  "relationship_episode_versions",
  "projection_dependencies",
  "learned_preference_versions",
  "worldbook_autonomy_turns",
  "character_thread_sources",
  "character_thread_transitions",
  "learned_preferences",
  "learned_preference_sources",
  "preference_suppressions",
  "memory_derivation_invalidations",
  "evidence_processing",
  "memory_evidence_segments",
  "daily_summaries",
  "daily_summary_sources",
  "memory_events",
  "memory_event_tags",
  "memory_event_sources",
  "diaries",
  "diary_events",
  "diary_write_journal",
  "memory_revisions",
  "retrieval_queries",
  "retrieval_results",
  "memory_recalls",
  "execution_stream_events",
  "model_calls",
  "call_metering",
  "memory_search_documents",
  "memory_search_fts",
  "memory_search_embeddings",
  "autonomy_budget",
  "autonomy_wakes",
  "autonomy_activities",
  "autonomy_tool_reservations",
  "task_notes",
  "outfits",
  "outfit_assets",
  "message_segments",
  "voice_assets",
  "role_voice_settings",
  "scene_image_tasks",
  "scene_image_assets",
  "role_scene_image_settings",
  "role_scene_references",
  "web_reading_deliveries",
  "role_worldbooks",
  "worldbook_images",
  "worldbook_usage",
  "role_exchange_sessions",
  "role_exchange_turns",
  "observed_dialogue_batches",
  "observed_dialogue_members",
] as const;

export const BUSINESS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS roles (
  role_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  definition_text TEXT NOT NULL,
  definition_payload_json TEXT NOT NULL,
  definition_revision INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  state_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS windows (
  window_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  kind TEXT NOT NULL CHECK (kind IN ('main', 'custom')),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  sender TEXT NOT NULL CHECK (sender IN ('user', 'assistant')),
  content TEXT NOT NULL,
  source_platform TEXT NOT NULL,
  status TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  submission_id TEXT,
  submission_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (window_id, sequence)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_window_submission
  ON messages (window_id, submission_id)
  WHERE submission_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'failed')),
  end_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS executions (
  execution_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT REFERENCES windows(window_id),
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('user_message', 'autonomous', 'tool_result', 'recovery')),
  trigger_message_id TEXT REFERENCES messages(message_id),
  status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'completed', 'superseded', 'failed')),
  state_version_loaded INTEGER,
  state_version_committed INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_tasks (
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  relation TEXT NOT NULL CHECK (relation IN ('initiates', 'continues', 'references')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (execution_id, task_id)
);

CREATE TABLE IF NOT EXISTS tool_calls (
  tool_call_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  step_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'success', 'failed', 'unknown')),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (execution_id, step_key)
);

CREATE TABLE IF NOT EXISTS tool_call_mode_events (
  event_id TEXT PRIMARY KEY,
  tool_call_id TEXT NOT NULL REFERENCES tool_calls(tool_call_id),
  mode TEXT NOT NULL CHECK (mode IN ('foreground', 'background')),
  changed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_results (
  tool_call_id TEXT PRIMARY KEY REFERENCES tool_calls(tool_call_id),
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'unknown')),
  raw_response_json TEXT,
  adapted_result_json TEXT,
  diagnostic_code TEXT,
  error_json TEXT,
  saved_at TEXT NOT NULL,
  previous_status TEXT CHECK (previous_status IN ('unknown')),
  previous_diagnostic_code TEXT,
  previous_raw_response_json TEXT,
  previous_adapted_result_json TEXT,
  previous_error_json TEXT,
  reconciled_at TEXT
);

CREATE TABLE IF NOT EXISTS role_bindings (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  capability TEXT NOT NULL CHECK (capability IN ('chat_model', 'memory_model', 'mcp', 'skill')),
  resource_id TEXT NOT NULL,
  model_name TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (role_id, capability, resource_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_role_single_chat_model
  ON role_bindings (role_id)
  WHERE capability = 'chat_model';

CREATE UNIQUE INDEX IF NOT EXISTS idx_role_single_memory_model
  ON role_bindings (role_id)
  WHERE capability = 'memory_model';

CREATE TABLE IF NOT EXISTS task_resource_continuations (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  resource_id TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (task_id, resource_id)
);
`;

export const BUSINESS_SCHEMA_V1_SQL = BUSINESS_SCHEMA_SQL;

export const MEMORY_REVISIONS_SQL = `CREATE TABLE IF NOT EXISTS memory_revisions (
  revision_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  target_type TEXT NOT NULL CHECK (target_type IN ('event', 'daily_summary')),
  target_id TEXT NOT NULL,
  revision_number INTEGER NOT NULL,
  base_revision INTEGER NOT NULL,
  change_source TEXT NOT NULL CHECK (change_source IN ('memory_batch', 'agent_correction', 'user_correction')),
  content_json TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (target_type, target_id, revision_number)
);`;

export const BUSINESS_V2_SQL = `
ALTER TABLE messages ADD COLUMN execution_id TEXT REFERENCES executions(execution_id);
ALTER TABLE messages ADD COLUMN claimed_by_execution_id TEXT REFERENCES executions(execution_id);
ALTER TABLE messages ADD COLUMN processed_by_execution_id TEXT REFERENCES executions(execution_id);

ALTER TABLE executions ADD COLUMN decision_round INTEGER;
ALTER TABLE executions ADD COLUMN superseded_by_execution_id TEXT REFERENCES executions(execution_id);

ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'
  CHECK (origin IN ('user', 'autonomous', 'memory'));
ALTER TABLE tasks ADD COLUMN initiator_execution_id TEXT REFERENCES executions(execution_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_executions_role_round
  ON executions (role_id, decision_round)
  WHERE decision_round IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_pending_decision
  ON messages (window_id, sequence)
  WHERE sender = 'user'
    AND processed_by_execution_id IS NULL
    AND claimed_by_execution_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_execution
  ON messages (execution_id)
  WHERE execution_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory_batches (
  batch_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'partial')),
  input_from_sequence INTEGER NOT NULL,
  input_to_sequence INTEGER NOT NULL,
  context_budget_chars INTEGER NOT NULL,
  output_reserve_chars INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_batch_single_running
  ON memory_batches (role_id)
  WHERE status = 'running';

CREATE TABLE IF NOT EXISTS memory_triggers (
  trigger_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  kind TEXT NOT NULL CHECK (kind IN ('message_threshold', 'idle', 'task_end', 'manual', 'retry')),
  window_id TEXT REFERENCES windows(window_id),
  task_id TEXT REFERENCES tasks(task_id),
  consumed_at TEXT,
  batch_id TEXT REFERENCES memory_batches(batch_id),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_triggers_pending
  ON memory_triggers (role_id, created_at)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS evidence_records (
  evidence_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('message', 'tool_result')),
  source_id TEXT NOT NULL,
  window_id TEXT REFERENCES windows(window_id),
  task_id TEXT REFERENCES tasks(task_id),
  execution_id TEXT REFERENCES executions(execution_id),
  source_status TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  local_date TEXT NOT NULL,
  role_sequence INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_role_sequence
  ON evidence_records (role_id, role_sequence);

CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_source
  ON evidence_records (role_id, source_kind, source_id);

CREATE INDEX IF NOT EXISTS idx_evidence_window_occurred
  ON evidence_records (window_id, occurred_at);

CREATE TABLE IF NOT EXISTS evidence_processing (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence_records(evidence_id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'deferred', 'failed')),
  last_batch_id TEXT REFERENCES memory_batches(batch_id),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  deferred_after_sequence INTEGER,
  last_error_code TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_processing_ready
  ON evidence_processing (status, next_retry_at);

CREATE TABLE IF NOT EXISTS memory_evidence_segments (
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id),
  segment_index INTEGER NOT NULL,
  from_char INTEGER NOT NULL,
  to_char INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'failed')),
  batch_id TEXT REFERENCES memory_batches(batch_id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (evidence_id, segment_index)
);

CREATE INDEX IF NOT EXISTS idx_memory_segments_batch
  ON memory_evidence_segments (batch_id, status);

CREATE TABLE IF NOT EXISTS daily_summaries (
  summary_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  experience_date TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_daily_summaries_role_date
  ON daily_summaries (role_id, experience_date);

CREATE TABLE IF NOT EXISTS daily_summary_sources (
  summary_source_id TEXT PRIMARY KEY,
  summary_id TEXT NOT NULL REFERENCES daily_summaries(summary_id),
  window_id TEXT REFERENCES windows(window_id),
  from_sequence INTEGER,
  to_sequence INTEGER,
  occurred_from TEXT NOT NULL,
  occurred_to TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_summary_sources_summary
  ON daily_summary_sources (summary_id);

CREATE TABLE IF NOT EXISTS memory_events (
  event_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  subjective_experience TEXT NOT NULL DEFAULT '',
  occurred_at_start TEXT NOT NULL,
  occurred_at_end TEXT,
  experience_date TEXT NOT NULL,
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN ('active', 'refined')),
  refined_summary_id TEXT REFERENCES daily_summaries(summary_id),
  version INTEGER NOT NULL,
  last_supplemented_round INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_events_role_date
  ON memory_events (role_id, experience_date);

CREATE INDEX IF NOT EXISTS idx_memory_events_refine_candidates
  ON memory_events (role_id, lifecycle_status, last_supplemented_round);

CREATE TABLE IF NOT EXISTS memory_event_tags (
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  dimension TEXT NOT NULL CHECK (dimension IN ('person', 'topic', 'place', 'emotion', 'source')),
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  PRIMARY KEY (event_id, dimension, normalized_value)
);

CREATE INDEX IF NOT EXISTS idx_memory_event_tags_lookup
  ON memory_event_tags (dimension, normalized_value);

CREATE TABLE IF NOT EXISTS memory_event_sources (
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (event_id, evidence_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_event_sources_evidence
  ON memory_event_sources (evidence_id);

CREATE TABLE IF NOT EXISTS diaries (
  diary_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  relative_path TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  experience_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diaries_role_date
  ON diaries (role_id, experience_date);

CREATE TABLE IF NOT EXISTS diary_events (
  diary_id TEXT NOT NULL REFERENCES diaries(diary_id),
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (diary_id, event_id)
);

${MEMORY_REVISIONS_SQL}

CREATE TABLE IF NOT EXISTS retrieval_queries (
  retrieval_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT REFERENCES executions(execution_id),
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'agent', 'manual')),
  query_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_retrieval_queries_role_time
  ON retrieval_queries (role_id, created_at);

CREATE TABLE IF NOT EXISTS retrieval_results (
  retrieval_id TEXT NOT NULL REFERENCES retrieval_queries(retrieval_id),
  rank INTEGER NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type IN ('event', 'daily_summary', 'diary')),
  record_id TEXT NOT NULL,
  delivered INTEGER NOT NULL CHECK (delivered IN (0, 1)),
  PRIMARY KEY (retrieval_id, record_type, record_id)
);

CREATE TABLE IF NOT EXISTS memory_recalls (
  recall_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  record_type TEXT NOT NULL CHECK (record_type IN ('event', 'daily_summary', 'diary')),
  record_id TEXT NOT NULL,
  recalled_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_recalls_execution_record
  ON memory_recalls (execution_id, record_type, record_id);

CREATE INDEX IF NOT EXISTS idx_memory_recalls_record
  ON memory_recalls (record_type, record_id);

CREATE TABLE IF NOT EXISTS execution_stream_events (
  stream_event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT REFERENCES windows(window_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'execution_started', 'message_delta', 'tool_started', 'tool_result_saved',
    'message_completed', 'message_interrupted', 'execution_superseded',
    'execution_paused', 'execution_failed'
  )),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_execution_stream_window
  ON execution_stream_events (window_id, stream_event_id);

CREATE INDEX IF NOT EXISTS idx_execution_stream_execution
  ON execution_stream_events (execution_id, stream_event_id);

CREATE TABLE IF NOT EXISTS model_calls (
  model_call_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT REFERENCES executions(execution_id),
  batch_id TEXT REFERENCES memory_batches(batch_id),
  purpose TEXT NOT NULL CHECK (purpose IN (
    'user_chat', 'user_task', 'memory_maintenance', 'autonomous', 'connection_test'
  )),
  resource_id TEXT,
  model_name TEXT NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN (
    'openai-chat', 'openai-responses', 'anthropic-messages'
  )),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'unknown')),
  error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  usage_json TEXT,
  raw_response_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_model_calls_role_time
  ON model_calls (role_id, started_at);

CREATE TABLE IF NOT EXISTS call_metering (
  metering_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT REFERENCES executions(execution_id),
  task_id TEXT REFERENCES tasks(task_id),
  batch_id TEXT REFERENCES memory_batches(batch_id),
  call_kind TEXT NOT NULL CHECK (call_kind IN ('model', 'tool')),
  call_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN (
    'user_chat', 'user_task', 'memory_maintenance', 'autonomous', 'connection_test'
  )),
  counted INTEGER NOT NULL CHECK (counted IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (call_kind, call_id)
);

CREATE TABLE IF NOT EXISTS memory_search_documents (
  document_id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  record_type TEXT NOT NULL CHECK (record_type IN ('event', 'daily_summary', 'diary')),
  record_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  related_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE (role_id, record_type, record_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_search_fts USING fts5(
  title,
  body,
  content='memory_search_documents',
  content_rowid='document_id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS memory_search_documents_ai AFTER INSERT ON memory_search_documents BEGIN
  INSERT INTO memory_search_fts(rowid, title, body)
  VALUES (new.document_id, new.title, new.body);
END;

CREATE TRIGGER IF NOT EXISTS memory_search_documents_ad AFTER DELETE ON memory_search_documents BEGIN
  INSERT INTO memory_search_fts(memory_search_fts, rowid, title, body)
  VALUES ('delete', old.document_id, old.title, old.body);
END;

CREATE TRIGGER IF NOT EXISTS memory_search_documents_au AFTER UPDATE ON memory_search_documents BEGIN
  INSERT INTO memory_search_fts(memory_search_fts, rowid, title, body)
  VALUES ('delete', old.document_id, old.title, old.body);
  INSERT INTO memory_search_fts(rowid, title, body)
  VALUES (new.document_id, new.title, new.body);
END;
`;

export const BUSINESS_SCHEMA_V22_SQL = BUSINESS_SCHEMA_SQL +
      BUSINESS_V2_SQL +
      BUSINESS_V3_SQL +
      BUSINESS_V4_SQL +
      BUSINESS_V5_SQL +
      BUSINESS_V6_SQL +
      BUSINESS_V7_SQL +
      BUSINESS_V8_SQL +
      BUSINESS_V9_SQL +
      BUSINESS_V10_SQL +
      BUSINESS_V11_SQL +
      BUSINESS_V12_SQL +
      BUSINESS_V13_TABLES_SQL + BUSINESS_V13_STREAM_SQL +
      BUSINESS_V14_SQL +
      BUSINESS_V15_SQL +
      BUSINESS_V16_SQL +
      BUSINESS_V17_SQL +
      BUSINESS_V18_SQL +
      BUSINESS_V19_SQL +
      BUSINESS_V20_SQL +
      BUSINESS_V21_SQL +
      BUSINESS_V22_SQL;

// 新建库与升级共用列定义。旧版本的快照仍保持原状。
export const V79_COLUMNS = {
  "roles": {
    "pending_reflection_seq": "INTEGER NOT NULL DEFAULT 0",
    "consumed_reflection_seq": "INTEGER NOT NULL DEFAULT 0",
    "last_opportunity_at": "TEXT",
    "last_meaningful_at": "TEXT"
  },
  "reflection_opportunities": {
    "claimed_through_seq": "INTEGER",
    "active_wake_id": "TEXT",
    "attempt_count": "INTEGER NOT NULL DEFAULT 0",
    "next_retry_at": "TEXT",
    "last_error_code": "TEXT"
  },
  "autonomy_wakes": {
    "schedule_id": "TEXT",
    "schedule_revision": "INTEGER",
    "attempt_no": "INTEGER",
    "reflection_opportunity_id": "TEXT"
  },
  "proactive_share_candidates": {
    "schedule_id": "TEXT",
    "schedule_revision": "INTEGER",
    "defer_until": "TEXT",
    "delivery_channel": "TEXT",
    "clock_fingerprint": "TEXT",
    "proof_version": "INTEGER"
  }
} as const;
export const V79_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS reflection_inputs (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  formation_key TEXT NOT NULL,
  formed_at TEXT NOT NULL,
  immediate INTEGER NOT NULL,
  source_ids_json TEXT NOT NULL,
  consumed_by TEXT,
  consumed_at TEXT,
  PRIMARY KEY (role_id, generation)
);
CREATE TABLE IF NOT EXISTS autonomy_schedules (
  schedule_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  intent TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  due_at TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  source_execution_id TEXT,
  source_message_id TEXT,
  source_revision INTEGER,
  source_hash TEXT,
  quiet_policy TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  active_wake_id TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (schedule_id)
);
CREATE TABLE IF NOT EXISTS autonomy_schedule_commands (
  command_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  operation TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  schedule_id TEXT,
  expected_revision INTEGER,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (command_id)
);
CREATE TABLE IF NOT EXISTS reminder_deliveries (
  schedule_id TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  due_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  candidate_id TEXT,
  message_id TEXT,
  delivered_at TEXT,
  terminal_reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (schedule_id, schedule_revision)
);
CREATE TABLE IF NOT EXISTS autonomy_records (
  execution_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  digest TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  policy_version INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (execution_id)
);
CREATE TABLE IF NOT EXISTS autonomy_evidence_policy (
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL,
  disposition TEXT NOT NULL,
  proof_kind TEXT NOT NULL,
  priority INTEGER NOT NULL,
  eligible_at TEXT,
  reason_code TEXT NOT NULL,
  policy_version INTEGER NOT NULL,
  PRIMARY KEY (evidence_id)
);
CREATE TABLE IF NOT EXISTS memory_formation_units (
  unit_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id) ON DELETE CASCADE,
  source_revision INTEGER NOT NULL,
  span_start INTEGER NOT NULL,
  span_end INTEGER NOT NULL,
  domain TEXT NOT NULL,
  clue_key TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  batch_id TEXT,
  error_code TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (unit_id)
);
CREATE TABLE IF NOT EXISTS memory_formation_effects (
  effect_key TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  unit_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_version INTEGER NOT NULL,
  effect_kind TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  PRIMARY KEY (effect_key)
);
CREATE TABLE IF NOT EXISTS concern_signals (
  signal_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id) ON DELETE CASCADE,
  source_revision INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  eligible_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  event_at TEXT,
  time_domain TEXT NOT NULL,
  thread_id TEXT,
  revision INTEGER NOT NULL,
  PRIMARY KEY (signal_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reflection_formation ON reflection_inputs (role_id, formation_key);
CREATE INDEX IF NOT EXISTS idx_schedule_due ON autonomy_schedules (role_id, status, due_at);
CREATE INDEX IF NOT EXISTS idx_schedule_topic ON autonomy_schedules (role_id, topic_key, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_step ON autonomy_schedule_commands (role_id, execution_id, step_key);
CREATE INDEX IF NOT EXISTS idx_reminder_retry ON reminder_deliveries (role_id, status, next_retry_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reminder_message ON reminder_deliveries (message_id) WHERE message_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_delivered_schedule ON proactive_share_candidates (schedule_id, schedule_revision) WHERE status = 'delivered' AND schedule_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_autonomy_policy_ready ON autonomy_evidence_policy (role_id, disposition, eligible_at);
CREATE INDEX IF NOT EXISTS idx_formation_ready ON memory_formation_units (role_id, status, next_retry_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_formation_clue ON memory_formation_units (role_id, evidence_id, source_revision, span_start, span_end, domain, clue_key);
CREATE INDEX IF NOT EXISTS idx_concern_ready ON concern_signals (role_id, scope_key, status, eligible_at);
CREATE INDEX IF NOT EXISTS idx_autonomy_record_time ON autonomy_records (role_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_formation_effect_unit ON memory_formation_effects (unit_id);
`;
export const BUSINESS_V79_SQL = Object.entries(V79_COLUMNS).flatMap(([table, fields]) =>
  Object.entries(fields).map(([name, type]) => `ALTER TABLE ${table} ADD COLUMN ${name} ${type};`)
).join("\n") + V79_TABLES_SQL;

// V81 只增加派生状态。旧队列保持原有的跨轮结算语义。
export const EXTRACTION_STRATEGY_COLUMN = "TEXT NOT NULL DEFAULT 'deferred' CHECK(strategy IN ('deferred','assisted_once'))";
export const BUSINESS_V81_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS story_player_choices (
  choice_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  source_message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  source_sequence INTEGER NOT NULL, question TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','resolved','declined','deferred','skipped','invalidated')),
  evidence_message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  evidence TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_story_choices_window ON story_player_choices(role_id,window_id,status,source_sequence);
CREATE INDEX IF NOT EXISTS idx_scene_once_open ON scene_extraction_jobs(role_id,window_id,strategy)
  WHERE status IN ('pending', 'running');
`;

// V82 新建库和迁移共享结构，运行态只保存在本机。
export const V82_THREAD_COLUMNS = {
  "topic_key": "TEXT",
  "time_domain": "TEXT NOT NULL DEFAULT 'real_utc' CHECK(time_domain IN ('real_utc','story'))",
  "timeline_key": "TEXT NOT NULL DEFAULT 'real'",
  "event_at": "TEXT",
  "last_confirmed_at": "TEXT"
} as const;
export const BUSINESS_V82_TABLES_SQL = `
DROP TRIGGER IF EXISTS experience_message_story;
CREATE TRIGGER experience_message_story AFTER INSERT ON message_scene_snapshots
WHEN json_extract(NEW.snapshot_json,'$.timeAndScene.clockMode')='story' BEGIN
  UPDATE experience_references SET story_time=coalesce(json_extract(NEW.snapshot_json,'$.timeAndScene.storyTime'),'')
    WHERE role_id=NEW.role_id AND scope_kind='direct' AND scope_id=NEW.window_id AND channel='scene'
      AND (source_id=NEW.message_id OR source_id IN (
        SELECT u.message_id FROM messages u JOIN messages reply ON u.processed_by_execution_id=reply.execution_id
        WHERE reply.message_id=NEW.message_id AND u.sender='user' AND u.window_id=NEW.window_id))
      AND status<>'revoked' AND coalesce(story_time,'')='';
END;
UPDATE experience_references AS r SET story_time=coalesce(json_extract(s.snapshot_json,'$.timeAndScene.storyTime'),'')
  FROM messages m JOIN executions x ON x.execution_id=coalesce(m.processed_by_execution_id,m.execution_id)
    LEFT JOIN messages reply ON reply.execution_id=x.execution_id AND reply.sender='assistant' AND reply.window_id=m.window_id
    LEFT JOIN message_scene_snapshots s ON s.message_id=coalesce(reply.message_id,m.message_id)
  WHERE r.scope_kind='direct' AND r.source_id=m.message_id AND r.story_time IS NULL AND r.channel='scene'
    AND (json_extract(s.snapshot_json,'$.timeAndScene.clockMode')='story' OR s.message_id IS NULL AND x.dialogue_mode='story');
UPDATE experience_references AS r SET story_time='' WHERE r.scope_kind='direct' AND r.story_time IS NULL AND r.channel='scene'
  AND EXISTS (SELECT 1 FROM message_scene_snapshots s WHERE s.message_id=r.source_id AND s.window_id=r.scope_id
    AND json_extract(s.snapshot_json,'$.timeAndScene.clockMode')='story');
CREATE TABLE IF NOT EXISTS thread_delivery_observations (
  observation_id TEXT PRIMARY KEY NOT NULL, role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES character_threads(thread_id) ON DELETE CASCADE,
  thread_revision INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE, scope_key TEXT NOT NULL,
  raised_at TEXT NOT NULL, observe_until TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('awaiting_response','engaged','declined','unanswered','unobserved','revoked')),
  response_evidence_id TEXT, settled_at TEXT, UNIQUE(thread_id,thread_revision)
);
CREATE INDEX IF NOT EXISTS idx_observation_pending ON thread_delivery_observations(role_id,status,observe_until);
CREATE TABLE IF NOT EXISTS life_projects (
  project_id TEXT PRIMARY KEY NOT NULL, role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  topic_key TEXT NOT NULL, title TEXT NOT NULL, motivation TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('seed','exploring','working','completed','paused','blocked','reconsidered','resumed','abandoned')),
  next_question TEXT NOT NULL, next_review_at TEXT, revision INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(role_id,topic_key)
);
CREATE TABLE IF NOT EXISTS life_project_steps (
  step_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES life_projects(project_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE, execution_id TEXT NOT NULL,
  step_kind TEXT NOT NULL CHECK(step_kind IN ('thought','draft','read','attempt','blocked','revision','decision')),
  description TEXT NOT NULL, result_state TEXT NOT NULL CHECK(result_state IN ('planned','attempted','observed','produced')),
  occurred_at TEXT NOT NULL, revision INTEGER NOT NULL, UNIQUE(project_id,revision), UNIQUE(role_id,execution_id)
);
CREATE TABLE IF NOT EXISTS relationship_episode_versions (
  episode_version_id TEXT PRIMARY KEY NOT NULL, episode_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE, subject_id TEXT NOT NULL,
  scope_key TEXT NOT NULL, time_domain TEXT NOT NULL CHECK(time_domain IN ('real_utc','story')),
  timeline_key TEXT NOT NULL, theme_key TEXT NOT NULL,
  episode_kind TEXT NOT NULL CHECK(episode_kind IN ('shared_ritual','communication_pattern','boundary_adjustment','trust_change','misunderstanding','repair','shared_meaning')),
  before_text TEXT NOT NULL, change_text TEXT NOT NULL, current_guidance TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('candidate','active','superseded','disputed','revoked')),
  valid_from TEXT NOT NULL, valid_to TEXT, revision INTEGER NOT NULL, previous_version_id TEXT,
  updated_at TEXT NOT NULL, UNIQUE(episode_id,revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_episode_current ON relationship_episode_versions(role_id,subject_id,scope_key,timeline_key,theme_key)
  WHERE status='active';
CREATE TABLE IF NOT EXISTS projection_dependencies (
  target_kind TEXT NOT NULL, target_id TEXT NOT NULL, dependency_kind TEXT NOT NULL, dependency_id TEXT NOT NULL,
  dependency_revision INTEGER NOT NULL, PRIMARY KEY(target_kind,target_id,dependency_kind,dependency_id,dependency_revision)
);
CREATE INDEX IF NOT EXISTS idx_projection_source ON projection_dependencies(dependency_kind,dependency_id,dependency_revision);
CREATE TABLE IF NOT EXISTS learned_preference_versions (
  version_id TEXT PRIMARY KEY NOT NULL, preference_id TEXT NOT NULL REFERENCES learned_preferences(preference_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE, revision INTEGER NOT NULL,
  description TEXT NOT NULL, confidence REAL NOT NULL, value_key TEXT NOT NULL,
  effective_from TEXT NOT NULL, effective_to TEXT, status TEXT NOT NULL, reason TEXT NOT NULL,
  UNIQUE(preference_id,revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_preference_current ON learned_preference_versions(preference_id) WHERE effective_to IS NULL;
CREATE TABLE IF NOT EXISTS worldbook_autonomy_turns (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE, scope_key TEXT NOT NULL, logical_turn_id TEXT NOT NULL,
  turn_no INTEGER NOT NULL, entry_version INTEGER NOT NULL, execution_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('reserved','committed')), committed_at TEXT,
  PRIMARY KEY(role_id,scope_key,logical_turn_id), UNIQUE(role_id,scope_key,turn_no)
);

INSERT OR IGNORE INTO learned_preference_versions
  SELECT lower(hex(randomblob(16))),preference_id,role_id,revision,description,confidence,description,
    created_at,CASE WHEN status='deleted' THEN updated_at END,status,'migration'
  FROM learned_preferences;
INSERT OR IGNORE INTO experience_derivations
  SELECT s.evidence_id,'preference_version',v.version_id FROM learned_preference_sources s
    JOIN learned_preference_versions v USING(preference_id) WHERE v.reason='migration' AND v.effective_to IS NULL;
UPDATE character_threads SET topic_key=description,event_at=occurred_at,last_confirmed_at=occurred_at
  WHERE topic_key IS NULL;
UPDATE character_threads AS t SET time_domain='story', timeline_key='story:' || (
  SELECT r.scope_id FROM character_thread_sources s JOIN experience_references r USING(evidence_id)
  WHERE s.thread_id=t.thread_id AND r.story_time IS NOT NULL LIMIT 1)
  WHERE EXISTS (SELECT 1 FROM character_thread_sources s JOIN experience_references r USING(evidence_id)
    WHERE s.thread_id=t.thread_id AND r.story_time IS NOT NULL);
`;
export const BUSINESS_V82_SQL = Object.entries(V82_THREAD_COLUMNS).map(([key, type]) =>
  "ALTER TABLE character_threads ADD COLUMN " + key + " " + type + ";").join("") + BUSINESS_V82_TABLES_SQL;
