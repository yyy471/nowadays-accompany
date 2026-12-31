import type Database from "better-sqlite3";
import { AUTO_BRIEF_CHARS } from "../../domain/memory.js";
import { activityForExecution } from "./autonomy-execution.js";
import { sha256 } from "../memory/evidence.js";

/** 最近一次独处亲笔写下的单篇日记。只从创建回执定位，不能拿旧导入、补写或手工维护的正文替代。 */
export function latestSoloDiary(db: Database.Database, roleId: string, since: string, until: string) {
  // 先取最近一次，再核验。改写、撤销或已经看过时，不顺着往前翻找另一篇。
  const row = db.prepare(`WITH latest AS (
      SELECT j.*, json_extract(j.metadata_json,'$.soloEntry.executionId') execution_id
      FROM diary_write_journal j WHERE j.role_id=? AND j.operation_kind='create'
        AND j.state='completed' AND j.created_at>? AND j.created_at<=?
        AND CASE WHEN json_valid(j.metadata_json) THEN json_type(j.metadata_json,'$.soloEntry.executionId')='text' END
      ORDER BY j.created_at DESC,j.rowid DESC LIMIT 1
    )
    SELECT d.diary_id id,d.content body,d.content_hash hash,d.relative_path path,d.experience_date day,
      d.created_at createdAt, a.wake_id wake
    FROM latest j JOIN diaries d USING(role_id,diary_id)
    JOIN executions x USING(role_id,execution_id)
    JOIN execution_tasks et ON et.execution_id=x.execution_id AND et.relation IN ('initiates','continues')
    JOIN autonomy_activities a ON a.role_id=x.role_id AND a.window_id=x.window_id AND a.task_id=et.task_id
      AND a.activity_id=(${activityForExecution})
    JOIN autonomy_wakes w USING(role_id,activity_id,wake_id)
    JOIN windows win USING(role_id,window_id)
    JOIN call_metering c ON c.role_id=x.role_id AND c.execution_id=x.execution_id AND c.task_id=a.task_id
      AND c.call_kind='tool' AND c.purpose='autonomous' AND 'diary:'||c.call_id=j.operation_id
    WHERE d.created_at=j.created_at AND d.occurred_at=j.created_at AND d.updated_at=d.created_at
      AND j.target_hash=d.content_hash AND j.relative_path=d.relative_path AND j.event_ids_json='[]'
      AND x.trigger_type IN ('autonomous','tool_result') AND x.dialogue_mode='chat' AND x.status='completed'
      AND x.state_version_committed IS NOT NULL AND win.source='nowadays-autonomy'
      AND a.status='completed' AND w.status='completed' AND w.kind='scheduled' AND w.task_id IS NULL
      AND a.started_at<=j.created_at AND a.finished_at>=j.created_at AND a.finished_at<=?
      AND NOT EXISTS(SELECT 1 FROM diary_events WHERE diary_id=d.diary_id)
      AND NOT EXISTS(SELECT 1 FROM evidence_records e JOIN experience_references r USING(evidence_id)
        WHERE e.role_id=x.role_id AND e.execution_id=x.execution_id AND r.status='revoked')
      AND NOT EXISTS(SELECT 1 FROM diary_write_journal z WHERE z.role_id=j.role_id AND z.diary_id=d.diary_id
        AND z.operation_id<>j.operation_id AND z.state NOT IN ('failed','conflict'))
      AND NOT EXISTS(SELECT 1 FROM memory_recalls r JOIN executions seen USING(role_id,execution_id)
        JOIN windows dest USING(role_id,window_id) WHERE r.role_id=j.role_id AND r.record_type='diary'
          AND r.record_id=j.diary_id AND dest.kind='main')
      AND EXISTS(SELECT 1 FROM execution_stream_events e
        WHERE e.execution_id=x.execution_id AND e.role_id=x.role_id AND e.window_id=x.window_id
          AND e.event_type='tool_result_saved' AND CASE WHEN json_valid(e.payload_json) THEN
            json_extract(e.payload_json,'$.internalStepKey')=c.call_id
            AND json_extract(e.payload_json,'$.taskId')=a.task_id
            AND json_extract(e.payload_json,'$.executionId')=x.execution_id
            AND json_extract(e.payload_json,'$.toolName')='memory_write'
            AND json_extract(e.payload_json,'$.status')='success'
            AND json_extract(e.payload_json,'$.outcome.status')='success'
            AND json_extract(e.payload_json,'$.outcome.adaptedResult.diaryId')=d.diary_id
            AND json_extract(e.payload_json,'$.outcome.adaptedResult.mode')='create' END)`)
    .get(roleId, since, until, until) as {
      id: string; body: string; hash: string; path: string; day: string; createdAt: string; wake: string;
    } | undefined;
  if (!row || /^(?:first-activation:|role-exchange:|coplay\/|dialogue-)/u.test(row.wake) ||
      row.path !== "diaries/" + row.day + "/" + row.id + ".md" || !row.body.trim() ||
      row.body.length > AUTO_BRIEF_CHARS || sha256(row.body) !== row.hash) return;
  return row;
}
