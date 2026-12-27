// 两端共享消息及修订的已读事实。窗口记录只标记桌面旧游标已迁移，不把顺序号当成身份。
export const MOBILE_SYNC_SCHEMA = `
CREATE TABLE IF NOT EXISTS mobile_read_marks (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0)
);
CREATE TABLE IF NOT EXISTS mobile_window_sync (
  window_id TEXT PRIMARY KEY NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  initialized INTEGER NOT NULL DEFAULT 1 CHECK(initialized=1)
);
CREATE INDEX IF NOT EXISTS idx_mobile_delivered_message ON proactive_share_candidates(delivered_message_id)
  WHERE delivered_message_id IS NOT NULL;
`;
