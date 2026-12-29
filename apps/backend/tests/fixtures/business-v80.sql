-- Frozen Business V80, accompany 2b34710 (sqlite_master, excluding SQLite internal and FTS shadow tables)
CREATE TABLE roles (
  role_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  definition_text TEXT NOT NULL,
  definition_payload_json TEXT NOT NULL,
  definition_revision INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  state_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, builtin_key TEXT, bio_text TEXT NOT NULL DEFAULT '', first_activation_pending INTEGER NOT NULL DEFAULT 0
  CHECK (first_activation_pending IN (0, 1)), pending_reflection_at TEXT, pending_reflection_immediate INTEGER NOT NULL DEFAULT 0 CHECK (pending_reflection_immediate IN (0,1)), pending_reflection_seq INTEGER NOT NULL DEFAULT 0, consumed_reflection_seq INTEGER NOT NULL DEFAULT 0, last_opportunity_at TEXT, last_meaningful_at TEXT);
CREATE TABLE windows (
  window_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  kind TEXT NOT NULL CHECK (kind IN ('main', 'custom')),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, dialogue_mode TEXT NOT NULL DEFAULT 'chat'
  CHECK (dialogue_mode IN ('chat', 'story')), story_auto_continue INTEGER NOT NULL DEFAULT 0
  CHECK (story_auto_continue IN (0, 1)), scene_ledger_enabled INTEGER
  CHECK (scene_ledger_enabled IS NULL OR scene_ledger_enabled IN (0, 1)), dialogue_preset_json TEXT);
CREATE TABLE messages (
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
  updated_at TEXT NOT NULL, execution_id TEXT REFERENCES executions(execution_id), claimed_by_execution_id TEXT REFERENCES executions(execution_id), processed_by_execution_id TEXT REFERENCES executions(execution_id), deleted_at TEXT, is_opening INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1)), channel TEXT NOT NULL DEFAULT 'scene' CHECK (channel IN ('scene', 'phone')),
  UNIQUE (window_id, sequence)
);
CREATE UNIQUE INDEX idx_messages_window_submission
  ON messages (window_id, submission_id)
  WHERE submission_id IS NOT NULL;
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'failed')),
  end_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, origin TEXT NOT NULL DEFAULT 'user'
  CHECK (origin IN ('user', 'autonomous', 'memory')), initiator_execution_id TEXT REFERENCES executions(execution_id), continuable INTEGER NOT NULL DEFAULT 0 CHECK (continuable IN (0, 1)), wait_reason TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0), consecutive_no_progress INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_no_progress >= 0));
CREATE TABLE executions (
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
, decision_round INTEGER, superseded_by_execution_id TEXT REFERENCES executions(execution_id), task_decision_json TEXT, dialogue_mode TEXT NOT NULL DEFAULT 'chat'
  CHECK (dialogue_mode IN ('chat', 'story')), story_intent_id TEXT, dialogue_preset_version INTEGER, room_id TEXT, room_turn_id TEXT, room_turn_revision INTEGER, room_result_json TEXT);
CREATE TABLE execution_tasks (
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  relation TEXT NOT NULL CHECK (relation IN ('initiates', 'continues', 'references')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (execution_id, task_id)
);
CREATE TABLE tool_calls (
  tool_call_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  step_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'success', 'failed', 'unknown')),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT, effect TEXT NOT NULL DEFAULT 'unknown' CHECK (effect IN ('unknown', 'read', 'action')), dialogue_scope_id TEXT REFERENCES messages(message_id), dialogue_occurrence INTEGER NOT NULL DEFAULT 1 CHECK (dialogue_occurrence > 0), dialogue_source_json TEXT CHECK (json_valid(dialogue_source_json)),
  UNIQUE (execution_id, step_key)
);
CREATE TABLE tool_call_mode_events (
  event_id TEXT PRIMARY KEY,
  tool_call_id TEXT NOT NULL REFERENCES tool_calls(tool_call_id),
  mode TEXT NOT NULL CHECK (mode IN ('foreground', 'background')),
  changed_at TEXT NOT NULL
);
CREATE TABLE tool_results (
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
, reconciled_by_call_id TEXT REFERENCES tool_calls(tool_call_id));
CREATE TABLE role_bindings (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  capability TEXT NOT NULL CHECK (capability IN ('chat_model', 'memory_model', 'mcp', 'skill')),
  resource_id TEXT NOT NULL,
  model_name TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (role_id, capability, resource_id)
);
CREATE UNIQUE INDEX idx_role_single_chat_model
  ON role_bindings (role_id)
  WHERE capability = 'chat_model';
CREATE UNIQUE INDEX idx_role_single_memory_model
  ON role_bindings (role_id)
  WHERE capability = 'memory_model';
CREATE TABLE task_resource_continuations (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  resource_id TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (task_id, resource_id)
);
CREATE UNIQUE INDEX idx_executions_role_round
  ON executions (role_id, decision_round)
  WHERE decision_round IS NOT NULL;
CREATE INDEX idx_messages_pending_decision
  ON messages (window_id, sequence)
  WHERE sender = 'user'
    AND processed_by_execution_id IS NULL
    AND claimed_by_execution_id IS NULL;
CREATE INDEX idx_messages_execution
  ON messages (execution_id)
  WHERE execution_id IS NOT NULL;
CREATE TABLE memory_batches (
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
CREATE UNIQUE INDEX idx_memory_batch_single_running
  ON memory_batches (role_id)
  WHERE status = 'running';
CREATE TABLE memory_triggers (
  trigger_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  kind TEXT NOT NULL CHECK (kind IN ('message_threshold', 'idle', 'task_end', 'manual', 'retry')),
  window_id TEXT REFERENCES windows(window_id),
  task_id TEXT REFERENCES tasks(task_id),
  consumed_at TEXT,
  batch_id TEXT REFERENCES memory_batches(batch_id),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_memory_triggers_pending
  ON memory_triggers (role_id, created_at)
  WHERE consumed_at IS NULL;
CREATE TABLE evidence_records (
  evidence_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  source_id TEXT NOT NULL,
  window_id TEXT REFERENCES windows(window_id),
  task_id TEXT REFERENCES tasks(task_id),
  execution_id TEXT REFERENCES executions(execution_id),
  source_status TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  local_date TEXT NOT NULL,
  role_sequence INTEGER NOT NULL,
  created_at TEXT NOT NULL
, source_kind TEXT NOT NULL DEFAULT 'message'
    CHECK(source_kind IN ('message','tool_result','role_exchange','group_turn')));
CREATE UNIQUE INDEX idx_evidence_role_sequence
  ON evidence_records (role_id, role_sequence);
CREATE INDEX idx_evidence_window_occurred
  ON evidence_records (window_id, occurred_at);
CREATE TABLE evidence_processing (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence_records(evidence_id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'deferred', 'failed')),
  last_batch_id TEXT REFERENCES memory_batches(batch_id),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  deferred_after_sequence INTEGER,
  last_error_code TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_evidence_processing_ready
  ON evidence_processing (status, next_retry_at);
CREATE TABLE memory_evidence_segments (
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id),
  segment_index INTEGER NOT NULL,
  from_char INTEGER NOT NULL,
  to_char INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'failed')),
  batch_id TEXT REFERENCES memory_batches(batch_id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (evidence_id, segment_index)
);
CREATE INDEX idx_memory_segments_batch
  ON memory_evidence_segments (batch_id, status);
CREATE TABLE daily_summaries (
  summary_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  experience_date TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_daily_summaries_role_date
  ON daily_summaries (role_id, experience_date);
CREATE TABLE daily_summary_sources (
  summary_source_id TEXT PRIMARY KEY,
  summary_id TEXT NOT NULL REFERENCES daily_summaries(summary_id),
  window_id TEXT REFERENCES windows(window_id),
  from_sequence INTEGER,
  to_sequence INTEGER,
  occurred_from TEXT NOT NULL,
  occurred_to TEXT NOT NULL
);
CREATE INDEX idx_summary_sources_summary
  ON daily_summary_sources (summary_id);
CREATE TABLE memory_events (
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
CREATE INDEX idx_memory_events_role_date
  ON memory_events (role_id, experience_date);
CREATE INDEX idx_memory_events_refine_candidates
  ON memory_events (role_id, lifecycle_status, last_supplemented_round);
CREATE TABLE memory_event_tags (
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  dimension TEXT NOT NULL CHECK (dimension IN ('person', 'topic', 'place', 'emotion', 'source')),
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  PRIMARY KEY (event_id, dimension, normalized_value)
);
CREATE INDEX idx_memory_event_tags_lookup
  ON memory_event_tags (dimension, normalized_value);
CREATE TABLE memory_event_sources (
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  evidence_id TEXT NOT NULL REFERENCES evidence_records(evidence_id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (event_id, evidence_id)
);
CREATE INDEX idx_memory_event_sources_evidence
  ON memory_event_sources (evidence_id);
CREATE TABLE diaries (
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
CREATE INDEX idx_diaries_role_date
  ON diaries (role_id, experience_date);
CREATE TABLE diary_events (
  diary_id TEXT NOT NULL REFERENCES diaries(diary_id),
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (diary_id, event_id)
);
CREATE TABLE memory_revisions (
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
);
CREATE TABLE retrieval_queries (
  retrieval_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT REFERENCES executions(execution_id),
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'agent', 'manual')),
  query_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  error_code TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_retrieval_queries_role_time
  ON retrieval_queries (role_id, created_at);
CREATE TABLE retrieval_results (
  retrieval_id TEXT NOT NULL REFERENCES retrieval_queries(retrieval_id),
  rank INTEGER NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type IN ('event', 'daily_summary', 'diary')),
  record_id TEXT NOT NULL,
  delivered INTEGER NOT NULL CHECK (delivered IN (0, 1)),
  PRIMARY KEY (retrieval_id, record_type, record_id)
);
CREATE TABLE memory_recalls (
  recall_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  record_type TEXT NOT NULL CHECK (record_type IN ('event', 'daily_summary', 'diary')),
  record_id TEXT NOT NULL,
  recalled_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_memory_recalls_execution_record
  ON memory_recalls (execution_id, record_type, record_id);
CREATE INDEX idx_memory_recalls_record
  ON memory_recalls (record_type, record_id);
CREATE TABLE call_metering (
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
CREATE TABLE memory_search_documents (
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
CREATE VIRTUAL TABLE memory_search_fts USING fts5(
  title,
  body,
  content='memory_search_documents',
  content_rowid='document_id',
  tokenize='trigram'
);
CREATE TRIGGER memory_search_documents_ai AFTER INSERT ON memory_search_documents BEGIN
  INSERT INTO memory_search_fts(rowid, title, body)
  VALUES (new.document_id, new.title, new.body);
END;
CREATE TRIGGER memory_search_documents_ad AFTER DELETE ON memory_search_documents BEGIN
  INSERT INTO memory_search_fts(memory_search_fts, rowid, title, body)
  VALUES ('delete', old.document_id, old.title, old.body);
END;
CREATE TRIGGER memory_search_documents_au AFTER UPDATE ON memory_search_documents BEGIN
  INSERT INTO memory_search_fts(memory_search_fts, rowid, title, body)
  VALUES ('delete', old.document_id, old.title, old.body);
  INSERT INTO memory_search_fts(rowid, title, body)
  VALUES (new.document_id, new.title, new.body);
END;
CREATE TABLE autonomy_budget (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id),
  local_date TEXT NOT NULL,
  used_points INTEGER NOT NULL CHECK (used_points >= 0),
  daily_limit INTEGER NOT NULL CHECK (daily_limit > 0),
  unlimited INTEGER NOT NULL CHECK (unlimited IN (0, 1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE autonomy_wakes (
  wake_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'budget_resume')),
  scheduled_at TEXT NOT NULL,
  intent TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'completed', 'cancelled')),
  source_execution_id TEXT REFERENCES executions(execution_id),
  task_id TEXT REFERENCES tasks(task_id),
  activity_id TEXT,
  claimed_at TEXT,
  completed_at TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, schedule_id TEXT, schedule_revision INTEGER, attempt_no INTEGER, reflection_opportunity_id TEXT);
CREATE INDEX idx_autonomy_wakes_due
  ON autonomy_wakes (role_id, status, scheduled_at);
CREATE INDEX idx_autonomy_wakes_task
  ON autonomy_wakes (task_id)
  WHERE task_id IS NOT NULL;
CREATE TABLE autonomy_activities (
  activity_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  wake_id TEXT NOT NULL REFERENCES autonomy_wakes(wake_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'paused')),
  summary TEXT,
  shared_message_id TEXT REFERENCES messages(message_id),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_autonomy_activity_wake
  ON autonomy_activities (wake_id);
CREATE INDEX idx_autonomy_activity_role_time
  ON autonomy_activities (role_id, created_at);
CREATE INDEX idx_autonomy_activity_task
  ON autonomy_activities (task_id);
CREATE TABLE autonomy_tool_reservations (
  tool_call_id TEXT PRIMARY KEY REFERENCES tool_calls(tool_call_id),
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  local_date TEXT NOT NULL,
  counted INTEGER NOT NULL CHECK (counted IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'released')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_autonomy_tool_reservations_status
  ON autonomy_tool_reservations (role_id, status);
CREATE TABLE task_notes (
  note_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_task_notes_task
  ON task_notes (task_id, created_at);
CREATE TABLE outfits (
  outfit_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, deleted_at TEXT, is_preset INTEGER NOT NULL DEFAULT 0 CHECK (is_preset IN (0, 1)), preset_key TEXT, pending_image_prompt TEXT);
CREATE TABLE outfit_assets (
  asset_id TEXT PRIMARY KEY,
  outfit_id TEXT NOT NULL REFERENCES outfits(outfit_id),
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  usage TEXT NOT NULL CHECK (usage IN ('home', 'sprite')),
  file_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  created_at TEXT NOT NULL
, deleted_at TEXT, is_preset INTEGER NOT NULL DEFAULT 0 CHECK (is_preset IN (0, 1)), performance_json TEXT CHECK (performance_json IS NULL OR (usage = 'sprite' AND json_valid(performance_json))));
CREATE INDEX idx_outfit_assets_outfit
  ON outfit_assets (outfit_id, usage, created_at);
CREATE TABLE message_segments (
  segment_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('speech', 'narration')),
  text TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  outfit_id TEXT REFERENCES outfits(outfit_id),
  sprite_asset_id TEXT REFERENCES outfit_assets(asset_id),
  annotated_at TEXT,
  created_at TEXT NOT NULL, home_asset_id TEXT REFERENCES outfit_assets(asset_id), voice_emotion TEXT, background_json TEXT CHECK (background_json IS NULL OR json_valid(background_json)), other_speaker TEXT, sprite_motion TEXT,
  UNIQUE (message_id, ordinal)
);
CREATE INDEX idx_message_segments_window
  ON message_segments (window_id, message_id, ordinal);
CREATE TABLE voice_assets (
  asset_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  file_name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_voice_assets_role
  ON voice_assets (role_id, created_at);
CREATE TABLE role_voice_settings (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id),
  engine TEXT NOT NULL,
  base_url TEXT NOT NULL,
  reference_asset_id TEXT REFERENCES voice_assets(asset_id),
  language TEXT NOT NULL,
  speed REAL NOT NULL,
  emo_alpha REAL NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, protocol TEXT NOT NULL DEFAULT 'indextts', voice_source TEXT NOT NULL DEFAULT 'reference', reference_mode TEXT, reference_text TEXT, preset_voice_id TEXT, capabilities_json TEXT, reference_mode_confirmed INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, tts_engine TEXT, engines_json TEXT, default_engine TEXT, service_id TEXT);
CREATE TABLE scene_image_tasks (
  task_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('manual', 'auto')),
  layer_mode TEXT NOT NULL CHECK (layer_mode IN ('background', 'full_scene')),
  start_segment_id TEXT NOT NULL REFERENCES message_segments(segment_id),
  end_segment_id TEXT NOT NULL REFERENCES message_segments(segment_id),
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'planning', 'generating', 'succeeded', 'skipped', 'failed'
  )),
  idempotency_key TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  plan_json TEXT,
  error_code TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, config_json TEXT);
CREATE UNIQUE INDEX idx_scene_image_manual_key
  ON scene_image_tasks (role_id, window_id, message_id, idempotency_key)
  WHERE trigger_source = 'manual' AND idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX idx_scene_image_auto_attempt
  ON scene_image_tasks (message_id, attempt_no)
  WHERE trigger_source = 'auto';
CREATE INDEX idx_scene_image_window
  ON scene_image_tasks (window_id, message_id, created_at);
CREATE INDEX idx_scene_image_status
  ON scene_image_tasks (status, updated_at);
CREATE TABLE scene_image_assets (
  asset_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES scene_image_tasks(task_id),
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  media_type TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_scene_image_assets_task
  ON scene_image_assets (task_id);
CREATE INDEX idx_scene_image_assets_role
  ON scene_image_assets (role_id, created_at);
CREATE UNIQUE INDEX idx_outfits_role_name
  ON outfits(role_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX idx_outfit_assets_single_home
  ON outfit_assets(outfit_id)
  WHERE usage = 'home' AND deleted_at IS NULL;
CREATE TABLE model_calls (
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
    'openai-chat', 'openai-responses', 'anthropic-messages', 'google-gemini'
  )),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'unknown')),
  error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  usage_json TEXT,
  raw_response_json TEXT
, task_id TEXT REFERENCES tasks(task_id), call_kind TEXT NOT NULL DEFAULT 'other'
  CHECK (call_kind IN ('primary_decision', 'segment_annotation', 'scene_plan', 'memory_maintenance', 'other')));
CREATE INDEX idx_model_calls_role_time
  ON model_calls (role_id, started_at);
CREATE INDEX idx_model_calls_task
  ON model_calls (role_id, task_id, call_kind);
CREATE UNIQUE INDEX idx_outfits_role_preset_key
  ON outfits (role_id, preset_key)
  WHERE preset_key IS NOT NULL AND deleted_at IS NULL;
CREATE TABLE web_reading_deliveries (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  url TEXT NOT NULL,
  page_version TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  original_text TEXT NOT NULL,
  tool_call_id TEXT NOT NULL REFERENCES tool_calls(tool_call_id),
  model_call_id TEXT NOT NULL REFERENCES model_calls(model_call_id),
  window_id TEXT REFERENCES windows(window_id),
  task_id TEXT REFERENCES tasks(task_id),
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (model_call_id, tool_call_id, url, page_version, start_offset, end_offset)
) STRICT;
CREATE INDEX idx_web_reading_role_page
  ON web_reading_deliveries (role_id, url, page_version, start_offset);
CREATE INDEX idx_web_reading_role_tool
  ON web_reading_deliveries (role_id, tool_call_id, url, page_version, start_offset);
CREATE TABLE role_worldbooks (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  books_json TEXT NOT NULL CHECK (json_valid(books_json) AND json_type(books_json) = 'array')
);
CREATE TABLE worldbook_usage (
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
CREATE INDEX idx_worldbook_usage_execution ON worldbook_usage (role_id, execution_id);
CREATE TABLE "role_scene_image_settings" (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id), service_id TEXT NOT NULL,
  model_type TEXT NOT NULL CHECK (model_type IN ('text2img','img2img')), model_path TEXT NOT NULL,
  base_prompt TEXT NOT NULL, negative_prompt TEXT NOT NULL, outfit_prompts_json TEXT NOT NULL,
  width INTEGER NOT NULL, height INTEGER NOT NULL, steps INTEGER NOT NULL, cfg REAL NOT NULL,
  sampler TEXT NOT NULL, scheduler TEXT NOT NULL, seed INTEGER, workflow_json TEXT, output_node_id TEXT,
  updated_at TEXT NOT NULL, auto_generate_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_generate_enabled IN (0,1)),
  auto_cooldown_minutes INTEGER NOT NULL DEFAULT 30 CHECK (auto_cooldown_minutes BETWEEN 0 AND 10080)
, art_style_json TEXT, use_visual_director INTEGER NOT NULL DEFAULT 0 CHECK (use_visual_director IN (0,1)));
CREATE TABLE role_scene_references (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  outfit_id TEXT PRIMARY KEY REFERENCES outfits(outfit_id),
  asset_id TEXT NOT NULL UNIQUE, relative_path TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE observed_dialogue_batches (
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
CREATE INDEX observed_batches_pending ON observed_dialogue_batches(due_at) WHERE delivered_at IS NULL;
CREATE TABLE observed_dialogue_members (
  message_id TEXT PRIMARY KEY REFERENCES messages(message_id),
  batch_id TEXT NOT NULL REFERENCES observed_dialogue_batches(batch_id)
);
CREATE INDEX observed_members_by_batch ON observed_dialogue_members(batch_id);
CREATE TABLE role_exchange_sessions (
  sessionId TEXT PRIMARY KEY, initiatorRoleId TEXT NOT NULL, targetRoleId TEXT NOT NULL,
  initiatorName TEXT NOT NULL, targetName TEXT NOT NULL, topic TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','completed','failed','cancelled')),
  maxTurns INTEGER NOT NULL CHECK(maxTurns BETWEEN 2 AND 12),
  turnCount INTEGER NOT NULL CHECK(turnCount BETWEEN 1 AND maxTurns),
  startedAt TEXT NOT NULL, endedAt TEXT, reason TEXT, mirrorPending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_role_exchange_time ON role_exchange_sessions(startedAt DESC, sessionId DESC);
CREATE TABLE role_exchange_turns (
  sessionId TEXT NOT NULL REFERENCES role_exchange_sessions(sessionId), turnIndex INTEGER NOT NULL,
  exchangeId TEXT NOT NULL UNIQUE, speakerRoleId TEXT NOT NULL, speakerName TEXT NOT NULL,
  content TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(sessionId, turnIndex)
);
CREATE TABLE engineering_jobs (
  job_id TEXT PRIMARY KEY, role_id TEXT NOT NULL REFERENCES roles(role_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id), window_id TEXT REFERENCES windows(window_id),
  origin TEXT NOT NULL CHECK(origin IN ('user','autonomous')), ext_id TEXT NOT NULL,
  title TEXT NOT NULL, work_dir TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','timed_out','interrupted_unknown')),
  summary TEXT NOT NULL DEFAULT ''
, model_resource_id TEXT, model_name TEXT, executor_id TEXT NOT NULL DEFAULT 'pi', executor_version TEXT, dispatch_key TEXT, dispatch_digest TEXT, parent_job_id TEXT, review_job_id TEXT, purpose TEXT NOT NULL DEFAULT 'build' CHECK(purpose IN ('build','review','revise')), continuation_mode TEXT NOT NULL DEFAULT 'fresh' CHECK(continuation_mode IN ('fresh','artifact','native')), input_digest TEXT, output_digest TEXT, verification TEXT NOT NULL DEFAULT 'not_run' CHECK(verification IN ('not_run','passed','failed','unknown')), acceptance_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(acceptance_json)), binding_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(binding_json)), checks_json TEXT CHECK(checks_json IS NULL OR json_valid(checks_json)), check_sequence INTEGER);
CREATE INDEX engineering_jobs_task ON engineering_jobs(task_id, status);
CREATE TABLE engineering_wakes (
  wake_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE REFERENCES engineering_jobs(job_id),
  execution_id TEXT REFERENCES executions(execution_id)
);
CREATE TABLE memory_search_embeddings (
  document_id INTEGER PRIMARY KEY REFERENCES memory_search_documents(document_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  model_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_memory_search_embeddings_role_model
  ON memory_search_embeddings(role_id, model_key);
CREATE TABLE window_context_states (
  window_id TEXT PRIMARY KEY REFERENCES windows(window_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  summary_version INTEGER NOT NULL DEFAULT 0 CHECK (summary_version >= 0),
  summary_text TEXT NOT NULL DEFAULT '',
  covered_until_sequence INTEGER NOT NULL DEFAULT 0 CHECK (covered_until_sequence >= 0),
  history_left_sequence INTEGER NOT NULL DEFAULT 0 CHECK (history_left_sequence >= 0),
  cycle_start_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cycle_start_sequence >= 0),
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_window_context_states_role
  ON window_context_states(role_id);
CREATE TABLE story_continue_intents (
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
CREATE INDEX idx_story_continue_pending
  ON story_continue_intents (window_id, status, created_at);
CREATE TABLE task_reply_requests (
  request_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'closed')),
  reply_message_id TEXT REFERENCES messages(message_id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT,
  closed_at TEXT,
  UNIQUE (message_id)
);
CREATE UNIQUE INDEX idx_task_reply_requests_pending_task
  ON task_reply_requests (task_id)
  WHERE status = 'pending';
CREATE INDEX idx_task_reply_requests_role_status
  ON task_reply_requests (role_id, status, created_at);
CREATE INDEX idx_task_reply_requests_window
  ON task_reply_requests (window_id, status);
CREATE TABLE window_scene_states (
  window_id TEXT PRIMARY KEY REFERENCES windows(window_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  state_json TEXT NOT NULL CHECK (json_valid(state_json)),
  last_message_id TEXT,
  updated_at TEXT NOT NULL
, section_meta_json TEXT);
CREATE INDEX idx_window_scene_states_role
  ON window_scene_states(role_id);
CREATE TABLE message_scene_snapshots (
  message_id TEXT PRIMARY KEY REFERENCES messages(message_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  change_flags_json TEXT NOT NULL CHECK (json_valid(change_flags_json)),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_message_scene_snapshots_window_seq
  ON message_scene_snapshots(window_id, sequence DESC);
CREATE TABLE role_dialogue_presets (
  role_id TEXT PRIMARY KEY REFERENCES roles(role_id),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  updated_at TEXT NOT NULL
);
CREATE TABLE role_dialogue_preset_versions (
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  version INTEGER NOT NULL CHECK (version >= 1),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (role_id, version)
);
CREATE TABLE message_attachments (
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
, execution_id TEXT REFERENCES executions(execution_id));
CREATE UNIQUE INDEX idx_message_attachments_message_ordinal
  ON message_attachments (message_id, ordinal)
  WHERE message_id IS NOT NULL;
CREATE INDEX idx_message_attachments_message
  ON message_attachments (message_id)
  WHERE message_id IS NOT NULL;
CREATE INDEX idx_message_attachments_role_status
  ON message_attachments (role_id, status, created_at);
CREATE INDEX idx_message_attachments_execution_staged
  ON message_attachments (execution_id, sender, status)
  WHERE execution_id IS NOT NULL;
CREATE TABLE message_references (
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
CREATE UNIQUE INDEX idx_message_references_source_ordinal
  ON message_references (source_message_id, ordinal);
CREATE INDEX idx_message_references_target_message
  ON message_references (target_message_id);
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
    'task_cancelled', 'turn_mutated', 'model_call_status'
  )),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_execution_stream_window
  ON execution_stream_events (window_id, stream_event_id);
CREATE INDEX idx_execution_stream_execution
  ON execution_stream_events (execution_id, stream_event_id);
CREATE TABLE window_stage_verification_scopes (
  window_id TEXT PRIMARY KEY REFERENCES windows(window_id) ON DELETE CASCADE,
  evidence_version INTEGER NOT NULL DEFAULT 0,
  stage_entry_id TEXT NOT NULL DEFAULT 'initial',
  stage_entered_after_sequence INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE stage_verification_candidates (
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
CREATE INDEX idx_stage_verification_pending
  ON stage_verification_candidates(role_id, window_id)
  WHERE status IN ('pending', 'running', 'retry');
CREATE TRIGGER messages_stage_evidence_insert AFTER INSERT ON messages
WHEN (NEW.deleted_at IS NULL AND NEW.is_opening = 0
    AND (NEW.sender = 'user' OR NEW.status IN ('completed', 'interrupted', 'receipt_delivered')))
BEGIN
  INSERT INTO window_stage_verification_scopes (window_id, evidence_version)
    SELECT window_id, 1 FROM windows WHERE window_id = NEW.window_id
    ON CONFLICT(window_id) DO UPDATE SET evidence_version = evidence_version + 1;
END;
CREATE TRIGGER messages_stage_evidence_update
AFTER UPDATE OF content, status, deleted_at, channel, sequence, is_opening ON messages
WHEN ((OLD.deleted_at IS NULL AND OLD.is_opening = 0
    AND (OLD.sender = 'user' OR OLD.status IN ('completed', 'interrupted', 'receipt_delivered'))) != (NEW.deleted_at IS NULL AND NEW.is_opening = 0
    AND (NEW.sender = 'user' OR NEW.status IN ('completed', 'interrupted', 'receipt_delivered'))))
  OR ((NEW.deleted_at IS NULL AND NEW.is_opening = 0
    AND (NEW.sender = 'user' OR NEW.status IN ('completed', 'interrupted', 'receipt_delivered'))) AND (
    OLD.content IS NOT NEW.content OR OLD.channel IS NOT NEW.channel OR OLD.sequence IS NOT NEW.sequence
  ))
BEGIN
  INSERT INTO window_stage_verification_scopes (window_id, evidence_version)
    SELECT window_id, 1 FROM windows WHERE window_id = NEW.window_id
    ON CONFLICT(window_id) DO UPDATE SET evidence_version = evidence_version + 1;
  UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = NEW.updated_at
   WHERE window_id = NEW.window_id AND status IN ('pending', 'running', 'retry')
     AND (OLD.deleted_at IS NULL AND OLD.is_opening = 0
    AND (OLD.sender = 'user' OR OLD.status IN ('completed', 'interrupted', 'receipt_delivered'))) AND NOT (NEW.deleted_at IS NULL AND NEW.is_opening = 0
    AND (NEW.sender = 'user' OR NEW.status IN ('completed', 'interrupted', 'receipt_delivered')));
END;
CREATE TRIGGER messages_stage_evidence_delete AFTER DELETE ON messages
WHEN (OLD.deleted_at IS NULL AND OLD.is_opening = 0
    AND (OLD.sender = 'user' OR OLD.status IN ('completed', 'interrupted', 'receipt_delivered')))
BEGIN
  INSERT INTO window_stage_verification_scopes (window_id, evidence_version)
    SELECT window_id, 1 FROM windows WHERE window_id = OLD.window_id
    ON CONFLICT(window_id) DO UPDATE SET evidence_version = evidence_version + 1;
  UPDATE stage_verification_candidates SET status = 'invalidated', updated_at = OLD.updated_at
   WHERE window_id = OLD.window_id AND status IN ('pending', 'running', 'retry');
END;
CREATE TRIGGER roles_invalidate_stage_verification AFTER UPDATE OF definition_revision ON roles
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
CREATE UNIQUE INDEX idx_tool_calls_dialogue_action
  ON tool_calls(dialogue_scope_id, tool_name, dialogue_occurrence, args_json)
  WHERE dialogue_scope_id IS NOT NULL;
CREATE TABLE worldbook_images (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  image_id TEXT NOT NULL CHECK (length(image_id) = 64),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp')),
  data_base64 TEXT NOT NULL CHECK (length(data_base64) BETWEEN 1 AND 2796204),
  PRIMARY KEY (role_id, image_id)
);
CREATE UNIQUE INDEX idx_evidence_source ON evidence_records(role_id, source_kind, source_id);
CREATE TABLE group_turn_mirrors(turnId TEXT PRIMARY KEY, roomId TEXT NOT NULL, roomName TEXT NOT NULL,
    revision INTEGER NOT NULL, seq INTEGER NOT NULL, speakerRoleId TEXT, speakerName TEXT NOT NULL, content TEXT NOT NULL, occurredAt TEXT NOT NULL);
CREATE TABLE material_revisions (
  project_id TEXT NOT NULL, revision INTEGER NOT NULL, plan_json TEXT NOT NULL, files_json TEXT NOT NULL,
  release_digest TEXT, execution_id TEXT NOT NULL, created_at TEXT NOT NULL, review_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(review_json)),
  PRIMARY KEY(project_id,revision)
);
CREATE TABLE material_sources (digest TEXT PRIMARY KEY, content TEXT NOT NULL);
CREATE TABLE material_deliveries (
  attachment_id TEXT PRIMARY KEY REFERENCES message_attachments(attachment_id) ON DELETE CASCADE,
  project_id TEXT NOT NULL, revision INTEGER NOT NULL,
  FOREIGN KEY(project_id,revision) REFERENCES material_revisions(project_id,revision) ON DELETE CASCADE
);
CREATE TABLE material_previews (
  preview_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, window_id TEXT NOT NULL,
  execution_id TEXT NOT NULL, target_role_id TEXT, summary TEXT NOT NULL, result_json TEXT
);
CREATE TABLE material_applications (
  preview_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL
);
CREATE INDEX idx_material_revisions_execution ON material_revisions(execution_id);
CREATE TABLE task_plans (
  task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
  created_at TEXT NOT NULL
);
CREATE TABLE task_step_attempts (
  task_id TEXT NOT NULL REFERENCES task_plans(task_id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  execution_id TEXT NOT NULL REFERENCES executions(execution_id),
  receipt_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('internal','external','review')),
  digest TEXT NOT NULL,
  candidate TEXT,
  review_json TEXT CHECK(review_json IS NULL OR json_valid(review_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,step_key,attempt),
  UNIQUE(execution_id,receipt_key)
);
CREATE UNIQUE INDEX engineering_dispatch ON engineering_jobs(role_id, dispatch_key) WHERE dispatch_key IS NOT NULL;
CREATE INDEX idx_execution_tasks_task ON execution_tasks(task_id, execution_id);
CREATE TABLE engineering_pending_results (
  job_id TEXT PRIMARY KEY REFERENCES engineering_jobs(job_id) ON DELETE CASCADE,
  result_json TEXT NOT NULL CHECK(json_valid(result_json))
);
CREATE TABLE pending_model_usage (
  model_call_id TEXT PRIMARY KEY REFERENCES model_calls(model_call_id)
);
CREATE TABLE scene_extraction_jobs (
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
CREATE INDEX idx_scene_extraction_open ON scene_extraction_jobs (role_id, window_id, sequence)
  WHERE status IN ('pending', 'running');
CREATE UNIQUE INDEX idx_scene_extraction_applied ON scene_extraction_jobs (role_id, window_id, applied_version)
  WHERE applied_version IS NOT NULL;
CREATE INDEX idx_messages_processed_users ON messages (processed_by_execution_id, sequence)
  WHERE sender = 'user' AND processed_by_execution_id IS NOT NULL;
CREATE TABLE execution_outputs (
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
CREATE UNIQUE INDEX idx_execution_output_open
ON execution_outputs(execution_id)
WHERE state = 'open';
CREATE INDEX idx_execution_output_message
ON execution_outputs(message_id, output_epoch);
CREATE INDEX idx_execution_output_window
ON execution_outputs(role_id, window_id, updated_at);
CREATE TABLE execution_drafts (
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
CREATE TABLE published_output_units (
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
CREATE UNIQUE INDEX idx_published_unit_segment
ON published_output_units(segment_id)
WHERE segment_id IS NOT NULL;
CREATE TABLE conversation_stream_cursors (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  stream_epoch INTEGER NOT NULL CHECK(stream_epoch > 0),
  high_watermark INTEGER NOT NULL DEFAULT 0 CHECK(high_watermark >= 0),
  retained_after INTEGER NOT NULL DEFAULT 0 CHECK(retained_after >= 0),
  updated_at TEXT NOT NULL,
  CHECK(retained_after <= high_watermark),
  PRIMARY KEY(role_id, window_id)
);
CREATE TABLE presentation_acks (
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
CREATE TABLE diary_write_journal (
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
CREATE UNIQUE INDEX idx_diary_write_pending
  ON diary_write_journal(role_id, diary_id) WHERE state IN ('prepared','file_committed');
CREATE INDEX idx_diary_write_recovery
  ON diary_write_journal(role_id, state, created_at);
CREATE TABLE experience_references (
  evidence_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('direct','room','exchange','autonomy')),
  scope_id TEXT NOT NULL, channel TEXT CHECK(channel IN ('scene','phone')),
  source_id TEXT NOT NULL, source_revision INTEGER NOT NULL CHECK(source_revision > 0),
  actor_id TEXT, occurred_at TEXT NOT NULL, story_time TEXT, content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('completed','interrupted','revoked')),
  revoked_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, room_channel TEXT CHECK(room_channel IS NULL OR (scope_kind='room' AND room_channel IN ('scene','phone'))),
  CHECK((scope_kind='direct') = (channel IS NOT NULL))
);
CREATE TABLE experience_participants (
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL, relation TEXT NOT NULL CHECK(relation IN ('actor','recipient','witness')),
  PRIMARY KEY(evidence_id, participant_id, relation)
);
CREATE TABLE experience_derivations (
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
  PRIMARY KEY(evidence_id, target_kind, target_id)
);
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
CREATE TABLE memory_derivation_invalidations (
  invalidation_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  evidence_id TEXT REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  reason TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','done')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_experience_scope_time ON experience_references(role_id, scope_kind, scope_id, occurred_at);
CREATE INDEX idx_experience_participant ON experience_participants(participant_id, relation, evidence_id);
CREATE INDEX idx_experience_derivation_target ON experience_derivations(target_kind, target_id);
CREATE INDEX idx_memory_fact_lookup ON memory_fact_versions(role_id, subject_id, predicate, valid_from);
CREATE INDEX idx_memory_fact_recorded ON memory_fact_versions(role_id, recorded_from, recorded_to);
CREATE INDEX idx_memory_invalidation_pending ON memory_derivation_invalidations(role_id, state, created_at);
CREATE TRIGGER experience_link_event AFTER INSERT ON memory_event_sources BEGIN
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
CREATE TRIGGER experience_link_summary AFTER UPDATE OF refined_summary_id ON memory_events
WHEN NEW.refined_summary_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'daily_summary',NEW.refined_summary_id
    FROM experience_derivations WHERE target_kind='event' AND target_id=NEW.event_id;
END;
CREATE TRIGGER experience_link_diary AFTER INSERT ON diary_events BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'diary',NEW.diary_id
    FROM experience_derivations WHERE target_kind='event' AND target_id=NEW.event_id;
END;
CREATE TRIGGER experience_link_fact AFTER INSERT ON memory_fact_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'fact',NEW.fact_version_id);
END;
CREATE TRIGGER experience_stage_anchor AFTER INSERT ON stage_verification_candidates BEGIN
  INSERT OR IGNORE INTO experience_derivations SELECT r.evidence_id,'stage',NEW.anchor_message_id
    FROM experience_references r WHERE r.role_id=NEW.role_id AND r.scope_kind='direct' AND r.scope_id=NEW.window_id
      AND r.source_id=NEW.anchor_message_id AND r.status<>'revoked';
END;
CREATE TRIGGER experience_stage_changed AFTER UPDATE OF status ON stage_verification_candidates
WHEN NEW.status='invalidated' AND OLD.status<>'invalidated' BEGIN
  INSERT INTO memory_derivation_invalidations
    SELECT lower(hex(randomblob(16))),NEW.role_id,d.evidence_id,
      CASE WHEN NEW.card_revision<>(SELECT definition_revision FROM roles WHERE role_id=NEW.role_id)
        THEN 'card_revised' ELSE 'stage_changed' END,'stage',NEW.anchor_message_id,'pending',NEW.updated_at,NEW.updated_at
      FROM (SELECT 1) LEFT JOIN experience_derivations d ON d.target_kind='stage' AND d.target_id=NEW.anchor_message_id;
END;
CREATE TRIGGER experience_enqueue AFTER UPDATE OF status ON experience_references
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
CREATE TRIGGER experience_message_change AFTER UPDATE OF content,channel,deleted_at,status ON messages
WHEN OLD.content<>NEW.content OR OLD.channel<>NEW.channel OR NEW.deleted_at IS NOT NULL
  OR (OLD.sender='assistant' AND OLD.status IN ('completed','interrupted') AND NEW.status NOT IN ('completed','interrupted'))
BEGIN
  UPDATE experience_references SET status='revoked', updated_at=NEW.updated_at,
    revoked_reason=CASE WHEN NEW.deleted_at IS NOT NULL THEN 'message_deleted'
      WHEN OLD.content<>NEW.content OR OLD.channel<>NEW.channel THEN 'message_revised' ELSE 'message_regenerated' END
    WHERE scope_kind IN ('direct','autonomy') AND source_id=OLD.message_id AND status<>'revoked';
END;
CREATE TRIGGER experience_message_delete BEFORE DELETE ON messages BEGIN
  UPDATE experience_references SET status='revoked', revoked_reason='message_deleted', updated_at=OLD.updated_at
    WHERE scope_kind IN ('direct','autonomy') AND source_id=OLD.message_id AND status<>'revoked';
END;
CREATE TRIGGER experience_message_story AFTER INSERT ON message_scene_snapshots
WHEN json_extract(NEW.snapshot_json,'$.timeAndScene.clockMode')='story' BEGIN
  UPDATE experience_references SET story_time=nullif(json_extract(NEW.snapshot_json,'$.timeAndScene.storyTime'),'')
    WHERE role_id=NEW.role_id AND scope_kind='direct' AND scope_id=NEW.window_id AND source_id=NEW.message_id AND status<>'revoked' AND story_time IS NULL;
END;
CREATE TRIGGER experience_room_change BEFORE UPDATE OF revision,content ON group_turn_mirrors
WHEN NEW.revision<>OLD.revision OR NEW.content<>OLD.content BEGIN
  UPDATE experience_references SET status='revoked', revoked_reason='room_revised', updated_at=NEW.occurredAt
    WHERE scope_kind='room' AND scope_id=OLD.roomId AND source_id=OLD.turnId AND status<>'revoked';
END;
CREATE TRIGGER experience_room_delete BEFORE DELETE ON group_turn_mirrors BEGIN
  UPDATE experience_references SET status='revoked', revoked_reason='room_deleted', updated_at=OLD.occurredAt
    WHERE scope_kind='room' AND scope_id=OLD.roomId AND source_id=OLD.turnId AND status<>'revoked';
END;
CREATE TABLE scene_field_versions (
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
CREATE INDEX idx_scene_field_source ON scene_field_versions(window_id, source_sequence);
CREATE TABLE pending_scene_fields (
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
CREATE INDEX idx_pending_scene_fields ON pending_scene_fields(status, message_id)
  WHERE status = 'pending';
CREATE TABLE scene_field_dependencies (
  message_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  depends_on_key TEXT NOT NULL CHECK(depends_on_key<>field_key),
  PRIMARY KEY(message_id, field_key, depends_on_key),
  FOREIGN KEY(message_id, field_key) REFERENCES pending_scene_fields(message_id, field_key) ON DELETE CASCADE
);
CREATE INDEX idx_scene_field_dependency ON scene_field_dependencies(depends_on_key);
CREATE TABLE main_stage_evidence_candidates (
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
CREATE UNIQUE INDEX idx_main_stage_evidence_unique ON main_stage_evidence_candidates
  (role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint);
CREATE INDEX idx_main_stage_status ON main_stage_evidence_candidates(role_id,status,created_at);
CREATE TABLE main_stage_candidate_sources (
  candidate_id TEXT NOT NULL REFERENCES main_stage_evidence_candidates(candidate_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(candidate_id,evidence_id)
);
CREATE INDEX idx_main_stage_source ON main_stage_candidate_sources(evidence_id);
CREATE TABLE stage_evidence_consumptions (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  target_scope TEXT NOT NULL, stage_entry_id TEXT NOT NULL, card_revision INTEGER NOT NULL,
  rule_id TEXT NOT NULL, evidence_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(role_id,target_scope,stage_entry_id,card_revision,rule_id,evidence_fingerprint)
) WITHOUT ROWID;
CREATE TRIGGER main_stage_source_revoked AFTER UPDATE OF status ON experience_references
WHEN NEW.status='revoked' BEGIN
  UPDATE main_stage_evidence_candidates SET status='stale',reason='SOURCE_REVOKED',updated_at=NEW.updated_at
    WHERE candidate_id IN (SELECT candidate_id FROM main_stage_candidate_sources WHERE evidence_id=NEW.evidence_id)
      AND status IN ('pending','review_required','approved');
END;
CREATE TRIGGER main_stage_source_deleted BEFORE DELETE ON main_stage_candidate_sources BEGIN
  UPDATE main_stage_evidence_candidates SET status='stale',reason='SOURCE_REMOVED',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE candidate_id=OLD.candidate_id AND status IN ('pending','review_required','approved');
END;
CREATE TRIGGER main_stage_card_changed AFTER UPDATE OF definition_revision ON roles
WHEN NEW.definition_revision<>OLD.definition_revision BEGIN
  UPDATE main_stage_evidence_candidates SET status='stale',reason='CARD_CHANGED',updated_at=NEW.updated_at
    WHERE role_id=NEW.role_id AND card_revision<>NEW.definition_revision AND status IN ('pending','review_required','approved');
END;
CREATE TABLE character_threads (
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
CREATE TABLE character_thread_sources (
  thread_id TEXT NOT NULL REFERENCES character_threads(thread_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(thread_id,evidence_id)
);
CREATE TABLE character_thread_transitions (
  transition_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES character_threads(thread_id) ON DELETE CASCADE,
  from_status TEXT, to_status TEXT NOT NULL, reason TEXT NOT NULL, evidence_id TEXT,
  revision INTEGER NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY(thread_id,evidence_id) REFERENCES character_thread_sources(thread_id,evidence_id) ON DELETE CASCADE
);
CREATE INDEX idx_thread_eligible ON character_threads(role_id,status,next_eligible_at);
CREATE INDEX idx_thread_scope ON character_threads(role_id,scope_key,status);
CREATE INDEX idx_thread_source ON character_thread_sources(evidence_id,thread_id);
CREATE UNIQUE INDEX idx_thread_revision ON character_thread_transitions(thread_id,revision);
CREATE TRIGGER experience_link_thread AFTER INSERT ON character_thread_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'thread',NEW.thread_id);
END;
CREATE TABLE learned_preferences (
  preference_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL, canonical_key TEXT NOT NULL, description TEXT NOT NULL, scope_key TEXT NOT NULL,
  confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
  status TEXT NOT NULL CHECK(status IN ('candidate','active','locked','deleted')),
  revision INTEGER NOT NULL CHECK(revision>0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE learned_preference_sources (
  preference_id TEXT NOT NULL REFERENCES learned_preferences(preference_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES experience_references(evidence_id) ON DELETE CASCADE,
  PRIMARY KEY(preference_id,evidence_id)
);
CREATE TABLE preference_suppressions (
  suppression_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  canonical_key TEXT NOT NULL, scope_key TEXT NOT NULL, evidence_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_preference_live ON learned_preferences(role_id,subject_id,scope_key,canonical_key)
  WHERE status IN ('candidate','active','locked');
CREATE UNIQUE INDEX idx_preference_suppression
  ON preference_suppressions(role_id,scope_key,canonical_key,evidence_fingerprint);
CREATE INDEX idx_preference_source ON learned_preference_sources(evidence_id,preference_id);
CREATE TRIGGER experience_link_preference AFTER INSERT ON learned_preference_sources BEGIN
  INSERT OR IGNORE INTO experience_derivations VALUES(NEW.evidence_id,'preference',NEW.preference_id);
END;
CREATE TABLE worldbook_activation_states (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL, entry_version INTEGER NOT NULL, entry_id TEXT NOT NULL,
  last_matched_turn INTEGER, last_injected_turn INTEGER, sticky_until_turn INTEGER,
  cooldown_until_turn INTEGER, delay_until_turn INTEGER, activated_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, PRIMARY KEY(role_id,scope_key,entry_version,entry_id)
);
CREATE TABLE story_progress_projections (
  window_id TEXT PRIMARY KEY NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  source_sequence INTEGER NOT NULL, scene_generation INTEGER NOT NULL,
  recent_changes_json TEXT NOT NULL, active_thread_ids_json TEXT NOT NULL,
  pending_player_choices_json TEXT NOT NULL, recent_narrative_patterns_json TEXT NOT NULL,
  last_meaningful_change_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE reflection_opportunities (
  opportunity_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('post_memory','idle','evening')),
  local_date TEXT NOT NULL, eligible_at TEXT NOT NULL, expires_at TEXT,
  source_revision INTEGER NOT NULL, idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed','expired','skipped')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
, claimed_through_seq INTEGER, active_wake_id TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error_code TEXT);
CREATE UNIQUE INDEX idx_reflection_key ON reflection_opportunities(role_id,idempotency_key);
CREATE UNIQUE INDEX idx_reflection_evening ON reflection_opportunities(role_id,local_date,kind) WHERE kind = 'evening';
CREATE TABLE proactive_share_candidates (
  candidate_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL, source_evidence_ids_json TEXT NOT NULL, thread_id TEXT,
  preferred_channel TEXT NOT NULL CHECK(preferred_channel IN ('scene','phone')),
  content TEXT NOT NULL, topic_key TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT,
  conversation_revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','delivered','superseded','expired','cancelled')),
  delivered_message_id TEXT, resolved_reason TEXT, updated_at TEXT NOT NULL
, schedule_id TEXT, schedule_revision INTEGER, defer_until TEXT, delivery_channel TEXT, clock_fingerprint TEXT, proof_version INTEGER);
CREATE INDEX idx_share_pending ON proactive_share_candidates(role_id,status,created_at);
CREATE INDEX idx_experience_peer ON experience_references(role_id,scope_kind,actor_id,occurred_at);
CREATE INDEX idx_experience_peer_channel ON experience_references(role_id,scope_kind,actor_id,room_channel,occurred_at)
  WHERE room_channel IS NOT NULL;
CREATE TABLE peer_memories (
  id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('impression','proposed','agreed','declined','fulfilled','cancelled')),
  stance TEXT CHECK(stance IS NULL OR (kind='impression' AND stance IN ('相处自在','愿意靠近','仍在观察','有些顾虑','希望保持距离'))),
  description TEXT NOT NULL, participants TEXT NOT NULL CHECK(json_valid(participants)),
  sources TEXT NOT NULL CHECK(json_valid(sources)), fingerprint TEXT NOT NULL,
  previous_id TEXT UNIQUE, occurred_at TEXT NOT NULL
, preparation_quote TEXT CHECK(preparation_quote IS NULL OR kind='agreed'), understanding TEXT CHECK(understanding IS NULL OR (kind='impression' AND understanding IN ('uncertain','clarified','reconciled'))));
CREATE INDEX idx_peer_recent ON peer_memories(role_id,occurred_at);
CREATE TABLE peer_outreach (
  wake_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  peer_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('plan','reconnect')),
  basis TEXT NOT NULL,
  session_id TEXT UNIQUE,
  preparation_chars INTEGER NOT NULL DEFAULT 0 CHECK(preparation_chars BETWEEN 0 AND 400)
);
CREATE UNIQUE INDEX idx_peer_outreach_once ON peer_outreach(role_id,peer_id,reason,basis);
CREATE TABLE mobile_message_versions (
  ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
);
CREATE TABLE mobile_submissions (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  submission_hash TEXT NOT NULL,
  from_sequence INTEGER NOT NULL,
  from_ordinal INTEGER NOT NULL, attachment_id TEXT, image_hash TEXT, reply_message_id TEXT, reply_revision INTEGER, image_scope INTEGER NOT NULL DEFAULT 0,
  UNIQUE (host_id, device_id, chat_id, submission_id)
);
CREATE TABLE mobile_execution_inputs (
  execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (execution_id, message_id)
);
CREATE TRIGGER mobile_message_insert AFTER INSERT ON messages
WHEN NEW.channel = 'phone' BEGIN
  INSERT INTO mobile_message_versions(message_id) VALUES (NEW.message_id);
END;
CREATE TRIGGER mobile_message_change
AFTER UPDATE OF content, status, deleted_at, channel, source_platform, is_opening ON messages
WHEN (NEW.channel = 'phone' OR OLD.channel = 'phone') AND
 (NEW.content IS NOT OLD.content OR NEW.status IS NOT OLD.status OR NEW.deleted_at IS NOT OLD.deleted_at
  OR NEW.channel IS NOT OLD.channel OR NEW.source_platform IS NOT OLD.source_platform OR NEW.is_opening IS NOT OLD.is_opening)
BEGIN
  INSERT INTO mobile_message_versions(message_id) VALUES (NEW.message_id)
    ON CONFLICT(message_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER mobile_capture_input AFTER UPDATE OF claimed_by_execution_id ON messages
WHEN NEW.claimed_by_execution_id IS NOT NULL AND NEW.sender = 'user' AND NEW.channel = 'phone'
 AND NEW.claimed_by_execution_id IS NOT OLD.claimed_by_execution_id
BEGIN
  INSERT OR IGNORE INTO mobile_execution_inputs(execution_id, message_id, revision)
    VALUES (NEW.claimed_by_execution_id, NEW.message_id,
     COALESCE((SELECT revision FROM mobile_message_versions WHERE message_id = NEW.message_id), 0));
END;
CREATE TABLE mobile_read_marks (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0)
);
CREATE TABLE mobile_window_sync (
  window_id TEXT PRIMARY KEY NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  initialized INTEGER NOT NULL DEFAULT 1 CHECK(initialized=1)
);
CREATE INDEX idx_mobile_delivered_message ON proactive_share_candidates(delivered_message_id)
  WHERE delivered_message_id IS NOT NULL;
CREATE TRIGGER mobile_image_change
AFTER UPDATE OF status,message_id,role_id,window_id,sha256,media_type,width,height,ordinal,sender,kind,byte_size,relative_path ON message_attachments
WHEN (OLD.kind='image' AND OLD.status='committed' OR NEW.kind='image' AND NEW.status='committed')
BEGIN
  UPDATE mobile_message_versions SET revision=revision + 1
    WHERE message_id IN (OLD.message_id, NEW.message_id);
END;
CREATE TRIGGER mobile_image_insert AFTER INSERT ON message_attachments
WHEN NEW.status='committed' AND NEW.kind='image' BEGIN
  UPDATE mobile_message_versions SET revision=revision + 1 WHERE message_id=NEW.message_id;
END;
CREATE TRIGGER mobile_image_delete AFTER DELETE ON message_attachments
WHEN OLD.status='committed' AND OLD.kind='image' BEGIN
  UPDATE mobile_message_versions SET revision=revision + 1 WHERE message_id=OLD.message_id;
END;
CREATE TABLE reflection_inputs (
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
CREATE TABLE autonomy_schedules (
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
CREATE TABLE autonomy_schedule_commands (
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
CREATE TABLE reminder_deliveries (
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
CREATE TABLE autonomy_records (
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
CREATE TABLE autonomy_evidence_policy (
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
CREATE TABLE memory_formation_units (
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
CREATE TABLE memory_formation_effects (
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
CREATE TABLE concern_signals (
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
CREATE UNIQUE INDEX idx_reflection_formation ON reflection_inputs (role_id, formation_key);
CREATE INDEX idx_schedule_due ON autonomy_schedules (role_id, status, due_at);
CREATE INDEX idx_schedule_topic ON autonomy_schedules (role_id, topic_key, status);
CREATE UNIQUE INDEX idx_schedule_step ON autonomy_schedule_commands (role_id, execution_id, step_key);
CREATE INDEX idx_reminder_retry ON reminder_deliveries (role_id, status, next_retry_at);
CREATE UNIQUE INDEX idx_reminder_message ON reminder_deliveries (message_id) WHERE message_id IS NOT NULL;
CREATE UNIQUE INDEX idx_share_delivered_schedule ON proactive_share_candidates (schedule_id, schedule_revision) WHERE status = 'delivered' AND schedule_id IS NOT NULL;
CREATE INDEX idx_autonomy_policy_ready ON autonomy_evidence_policy (role_id, disposition, eligible_at);
CREATE INDEX idx_formation_ready ON memory_formation_units (role_id, status, next_retry_at);
CREATE UNIQUE INDEX idx_formation_clue ON memory_formation_units (role_id, evidence_id, source_revision, span_start, span_end, domain, clue_key);
CREATE INDEX idx_concern_ready ON concern_signals (role_id, scope_key, status, eligible_at);
CREATE INDEX idx_autonomy_record_time ON autonomy_records (role_id, occurred_at);
CREATE INDEX idx_formation_effect_unit ON memory_formation_effects (unit_id);
CREATE TABLE mobile_cognition_sources (
  source_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  source_epoch TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE mobile_cognition_items (
  item_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  category TEXT NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE mobile_cognition_dependencies (
  item_id TEXT NOT NULL REFERENCES mobile_cognition_items(item_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES mobile_cognition_sources(source_id) ON DELETE CASCADE,
  PRIMARY KEY(item_id,source_id)
);
CREATE TABLE mobile_cognition_links (
  item_id TEXT NOT NULL REFERENCES mobile_cognition_items(item_id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY(item_id,target_id,kind)
);
CREATE TABLE mobile_cognition_deliveries (
  execution_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  policy_version INTEGER NOT NULL,
  channel TEXT NOT NULL,
  source_refs TEXT NOT NULL,
  invalidated_at INTEGER,
  PRIMARY KEY(execution_id,grant_id)
);
CREATE TABLE mobile_reply_batches (
  batch_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL,
  state TEXT NOT NULL,
  state_version INTEGER NOT NULL,
  reason_code TEXT,
  retention TEXT,
  expires_at INTEGER,
  caption_only INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE mobile_reply_batch_inputs (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL REFERENCES mobile_reply_batches(batch_id) ON DELETE CASCADE,
  submission_id TEXT NOT NULL,
  revision INTEGER NOT NULL
);
CREATE TABLE mobile_reply_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL REFERENCES mobile_reply_batches(batch_id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  token_consumed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_mobile_sources_scope ON mobile_cognition_sources(chat_id,grant_id,ordinal);
CREATE INDEX idx_mobile_items_scope ON mobile_cognition_items(chat_id,grant_id,state);
CREATE INDEX idx_mobile_delivery_grant ON mobile_cognition_deliveries(grant_id,invalidated_at);
CREATE INDEX idx_mobile_reply_chat ON mobile_reply_batches(chat_id,updated_at);
CREATE INDEX idx_mobile_reply_attempt ON mobile_reply_attempts(batch_id,created_at);
PRAGMA user_version=80;
