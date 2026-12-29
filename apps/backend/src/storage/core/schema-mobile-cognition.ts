// 只保存本机派生索引与出站依赖。绑定及权限仍以加密的 mobile-link:v1 为准。
export const BUSINESS_V80_SQL = `
CREATE TABLE IF NOT EXISTS mobile_cognition_sources (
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
CREATE TABLE IF NOT EXISTS mobile_cognition_items (
  item_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  category TEXT NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mobile_cognition_dependencies (
  item_id TEXT NOT NULL REFERENCES mobile_cognition_items(item_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES mobile_cognition_sources(source_id) ON DELETE CASCADE,
  PRIMARY KEY(item_id,source_id)
);
CREATE TABLE IF NOT EXISTS mobile_cognition_links (
  item_id TEXT NOT NULL REFERENCES mobile_cognition_items(item_id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY(item_id,target_id,kind)
);
CREATE TABLE IF NOT EXISTS mobile_cognition_deliveries (
  execution_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  policy_version INTEGER NOT NULL,
  channel TEXT NOT NULL,
  source_refs TEXT NOT NULL,
  invalidated_at INTEGER,
  PRIMARY KEY(execution_id,grant_id)
);
CREATE TABLE IF NOT EXISTS mobile_reply_batches (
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
CREATE TABLE IF NOT EXISTS mobile_reply_batch_inputs (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL REFERENCES mobile_reply_batches(batch_id) ON DELETE CASCADE,
  submission_id TEXT NOT NULL,
  revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mobile_reply_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL REFERENCES mobile_reply_batches(batch_id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  token_consumed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mobile_sources_scope ON mobile_cognition_sources(chat_id,grant_id,ordinal);
CREATE INDEX IF NOT EXISTS idx_mobile_items_scope ON mobile_cognition_items(chat_id,grant_id,state);
CREATE INDEX IF NOT EXISTS idx_mobile_delivery_grant ON mobile_cognition_deliveries(grant_id,invalidated_at);
CREATE INDEX IF NOT EXISTS idx_mobile_reply_chat ON mobile_reply_batches(chat_id,updated_at);
CREATE INDEX IF NOT EXISTS idx_mobile_reply_attempt ON mobile_reply_attempts(batch_id,created_at);
`;
