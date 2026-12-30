import type Database from "better-sqlite3";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import { sha256 } from "./evidence.js";

/** 只沿作者写下的明确关联回看。旧版重写保留了 diary_events，不能据此猜测新正文还和旧事有关。 */
export function linkedDiary(db: Database.Database, roleId: string, windowId: string, eventId: string, now: string) {
  const latest = db.prepare(`SELECT d.diary_id id,d.content body,d.content_hash hash,d.experience_date experienceDate,
      d.updated_at updatedAt,s.title,j.operation_id operationId,json_extract(j.metadata_json,'$.soloEntry.executionId') executionId,
      (SELECT max(r.recalled_at) FROM memory_recalls r JOIN executions x USING(execution_id)
        WHERE r.role_id=d.role_id AND r.record_type='diary' AND r.record_id=d.diary_id
          AND x.role_id=d.role_id AND x.window_id=?) lastRecall
    FROM diary_events l JOIN diaries d USING(diary_id)
    JOIN memory_search_documents s ON s.role_id=d.role_id AND s.record_type='diary' AND s.record_id=d.diary_id
    LEFT JOIN diary_write_journal j ON j.role_id=d.role_id AND j.diary_id=d.diary_id
      AND json_extract(j.metadata_json,'$.soloEntry.eventId')=l.event_id
      AND j.state='completed' AND j.operation_kind='create' AND j.target_hash=d.content_hash
      AND j.created_at=l.linked_at AND j.created_at=d.updated_at
    WHERE d.role_id=? AND l.event_id=? AND d.occurred_at<=? AND d.updated_at<=? AND d.content=s.body
    ORDER BY d.occurred_at DESC,d.rowid DESC LIMIT 1`).get(windowId,roleId,eventId,now,now) as
    { id:string; body:string; hash:string; experienceDate:string; updatedAt:string; title:string;
      operationId:string|null; executionId:string|null; lastRecall:string|null } | undefined;
  if (!latest?.executionId || sha256(latest.body) !== latest.hash) return;
  // 只认内部创作回执。唤醒意图、同天发生或调用者指定的操作号都不能拿来作证。
  if (!db.prepare(`SELECT 1 FROM executions x JOIN autonomy_activities a
      ON a.role_id=x.role_id AND a.execution_id=x.execution_id AND a.window_id=x.window_id
      JOIN windows w ON w.role_id=x.role_id AND w.window_id=x.window_id
      JOIN autonomy_wakes u ON u.role_id=a.role_id AND u.wake_id=a.wake_id AND u.activity_id=a.activity_id
    WHERE x.role_id=? AND x.execution_id=? AND x.trigger_type='autonomous' AND x.dialogue_mode='chat'
      AND x.status='completed' AND a.status='completed' AND u.status='completed'
      AND w.source='nowadays-autonomy' AND a.finished_at<=? AND a.started_at<=? AND a.finished_at>=?
      AND NOT EXISTS(SELECT 1 FROM diary_events WHERE diary_id=? AND event_id<>?)
      AND NOT EXISTS(SELECT 1 FROM diary_write_journal WHERE role_id=x.role_id AND diary_id=?
        AND operation_id<>? AND state NOT IN ('failed','conflict'))`)
    .get(roleId,latest.executionId,now,latest.updatedAt,latest.updatedAt,latest.id,eventId,latest.id,latest.operationId)) return;

  const originals = db.prepare(`SELECT r.content_hash hash,m.content FROM memory_event_sources es
      LEFT JOIN evidence_records e ON e.evidence_id=es.evidence_id AND e.role_id=? AND e.source_kind='message'
      LEFT JOIN experience_references r ON r.evidence_id=e.evidence_id AND r.role_id=e.role_id
        AND r.scope_kind='direct' AND r.scope_id=? AND r.status='completed' AND r.story_time IS NULL
      LEFT JOIN messages m ON m.message_id=r.source_id AND m.window_id=r.scope_id AND m.deleted_at IS NULL
        AND m.source_platform='nowadays' AND m.status IN ('received','completed') AND ${DESKTOP_MODEL_MESSAGE_SQL}
    WHERE es.event_id=?`).all(roleId,windowId,eventId) as { hash:string|null; content:string|null }[];
  if (!originals.length || originals.some(row => !row.content || sha256(row.content) !== row.hash)) return;
  return { ...latest, originals: originals.map(row => row.content!) };
}
