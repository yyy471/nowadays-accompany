// 授权、设备私钥与网络配置不进入角色库。这里仅记录发送归属、稳定水位和执行快照。
export const MOBILE_MESSAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS mobile_message_versions (
  ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
);
INSERT OR IGNORE INTO mobile_message_versions(message_id)
  SELECT message_id FROM messages WHERE channel = 'phone' ORDER BY rowid;
CREATE TABLE IF NOT EXISTS mobile_submissions (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  submission_hash TEXT NOT NULL,
  from_sequence INTEGER NOT NULL,
  from_ordinal INTEGER NOT NULL,
  UNIQUE (host_id, device_id, chat_id, submission_id)
);
CREATE TABLE IF NOT EXISTS mobile_execution_inputs (
  execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (execution_id, message_id)
);
CREATE TRIGGER IF NOT EXISTS mobile_message_insert AFTER INSERT ON messages
WHEN NEW.channel = 'phone' BEGIN
  INSERT INTO mobile_message_versions(message_id) VALUES (NEW.message_id);
END;
CREATE TRIGGER IF NOT EXISTS mobile_message_change
AFTER UPDATE OF content, status, deleted_at, channel, source_platform, is_opening ON messages
WHEN (NEW.channel = 'phone' OR OLD.channel = 'phone') AND
 (NEW.content IS NOT OLD.content OR NEW.status IS NOT OLD.status OR NEW.deleted_at IS NOT OLD.deleted_at
  OR NEW.channel IS NOT OLD.channel OR NEW.source_platform IS NOT OLD.source_platform OR NEW.is_opening IS NOT OLD.is_opening)
BEGIN
  INSERT INTO mobile_message_versions(message_id) VALUES (NEW.message_id)
    ON CONFLICT(message_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS mobile_capture_input AFTER UPDATE OF claimed_by_execution_id ON messages
WHEN NEW.claimed_by_execution_id IS NOT NULL AND NEW.sender = 'user' AND NEW.channel = 'phone'
 AND NEW.claimed_by_execution_id IS NOT OLD.claimed_by_execution_id
BEGIN
  INSERT OR IGNORE INTO mobile_execution_inputs(execution_id, message_id, revision)
    VALUES (NEW.claimed_by_execution_id, NEW.message_id,
     COALESCE((SELECT revision FROM mobile_message_versions WHERE message_id = NEW.message_id), 0));
END;
`;
