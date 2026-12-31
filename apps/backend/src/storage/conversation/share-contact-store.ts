import type Database from "better-sqlite3";
import type { ContactSource } from "../../domain/share-contact.js";
import { sha256 } from "../memory/evidence.js";
import { precedingConcern } from "../memory/concern-signal-store.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";

/** 仅索引可能相关的原件编号。游标和原件在同一事务，重连或游标被替换时可从登记表重建。 */
function indexSources(db: Database.Database, roleId: string, windowId: string) {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS share_contact_sources (
      window_id TEXT, evidence_id TEXT, PRIMARY KEY(window_id,evidence_id));
    CREATE TEMP TABLE IF NOT EXISTS share_contact_cursor (window_id TEXT PRIMARY KEY, evidence_id TEXT);`);
  const cursor = db.prepare(`SELECT e.role_sequence FROM temp.share_contact_cursor c
    JOIN evidence_records e USING(evidence_id) WHERE c.window_id=? AND e.role_id=?`)
    .pluck().get(windowId, roleId) ?? 0;
  // 主窗首次查找只在 SQLite 内粗筛。后续按已登记的证据序号增量读取，编辑会登记新锚。
  db.prepare(`INSERT OR IGNORE INTO temp.share_contact_sources
    SELECT m.window_id,e.evidence_id FROM evidence_records e CROSS JOIN messages m ON m.message_id=e.source_id
    WHERE e.role_id=? AND e.role_sequence>? AND e.source_kind='message'
      AND m.window_id=? AND m.sender='user' AND (m.content GLOB '*[扰联找发息信提催通知叫问聊谈跟心说听]*'
        OR EXISTS (SELECT 1 FROM experience_derivations d WHERE d.evidence_id=e.evidence_id AND d.target_kind='concern_signal'))`)
    .run(roleId, cursor, windowId);
  db.prepare(`INSERT OR REPLACE INTO temp.share_contact_cursor
    SELECT ?,evidence_id FROM evidence_records WHERE role_id=? ORDER BY role_sequence DESC LIMIT 1`)
    .run(windowId, roleId);
}

/** 投递时核验当前主窗、玩家、真实时钟和原件版本。索引本身不代表授权。 */
export function contactSources(db: Database.Database, roleId: string, windowId: string, after?: string) {
  indexSources(db, roleId, windowId);
  const rows = db.prepare(`SELECT m.content,m.sequence,m.created_at AS createdAt,x.content_hash AS hash
    FROM temp.share_contact_sources i CROSS JOIN evidence_records e USING(evidence_id)
    JOIN experience_references x ON x.evidence_id=e.evidence_id AND x.role_id=e.role_id
    JOIN messages m ON m.message_id=e.source_id AND m.window_id=i.window_id
    JOIN windows w ON w.window_id=m.window_id AND w.role_id=e.role_id
    JOIN executions t ON t.execution_id=m.processed_by_execution_id AND t.window_id=m.window_id AND t.role_id=w.role_id
    WHERE i.window_id=? AND e.role_id=? AND w.kind='main' AND w.source='nowadays'
      AND m.sender='user' AND m.source_platform='nowadays' AND m.submission_id IS NOT NULL
      AND m.status='received' AND m.deleted_at IS NULL AND m.is_opening=0 AND ${DESKTOP_MODEL_MESSAGE_SQL}
      AND e.source_kind='message' AND e.window_id=m.window_id AND x.source_id=m.message_id
      AND x.scope_kind='direct' AND x.scope_id=m.window_id AND x.channel=m.channel
      AND x.actor_id='player' AND x.status='completed' AND x.story_time IS NULL
      AND t.trigger_type='user_message' AND t.room_id IS NULL AND t.dialogue_mode='chat'
      AND m.created_at>? ORDER BY m.sequence DESC`).all(windowId, roleId, after ?? "") as (ContactSource & {hash: string; sequence: number})[];
  return rows.filter(row => row.hash === sha256(row.content)).map(({ content, createdAt, sequence }) => ({
    content, createdAt, previousConcern: () => precedingConcern(db, roleId, windowId, sequence)?.topicKey,
  }));
}
