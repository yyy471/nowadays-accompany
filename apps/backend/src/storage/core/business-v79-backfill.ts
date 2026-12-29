import type Database from "better-sqlite3";

// 只认原始标识和存储回执。没有凭据的旧独白既不升级为经历，也不重置整理进度。
export function backfillAutonomyHistory(db: Database.Database) {
  db.exec(`
    INSERT OR IGNORE INTO autonomy_records
    SELECT a.execution_id,a.role_id,a.activity_id,
      CASE WHEN a.wake_id LIKE 'role-exchange:%' OR a.summary IN ('本轮角色间发言已送达。','暂不联系。') THEN 'peer_receipt'
           WHEN a.status<>'completed' THEN 'operational'
           WHEN EXISTS (SELECT 1 FROM web_reading_deliveries r WHERE r.execution_id=a.execution_id AND r.accepted_at IS NOT NULL)
             THEN 'grounded_experience' ELSE 'legacy_unclassified' END,
      substr(coalesce(a.summary,''),1,320),'LEGACY_ACTIVITY',1,coalesce(a.finished_at,a.started_at),a.created_at
    FROM autonomy_activities a WHERE a.status<>'running';
    INSERT OR IGNORE INTO autonomy_evidence_policy
    SELECT e.evidence_id,e.role_id,r.execution_id,
      CASE WHEN r.record_kind IN ('peer_receipt','operational') THEN 'excluded'
           WHEN r.record_kind='grounded_experience' AND e.source_id LIKE 'web-reading:%' THEN 'normal'
           ELSE 'review_required' END,r.record_kind,0,NULL,'LEGACY_ACTIVITY',1
    FROM evidence_records e JOIN autonomy_records r USING(execution_id,role_id)
    JOIN windows w ON w.window_id=e.window_id WHERE w.source='nowadays-autonomy';
    UPDATE roles SET last_opportunity_at=coalesce(last_opportunity_at,
        (SELECT max(a.started_at) FROM autonomy_activities a WHERE a.role_id=roles.role_id)),
      last_meaningful_at=coalesce(last_meaningful_at,(SELECT max(r.occurred_at) FROM autonomy_records r
        WHERE r.role_id=roles.role_id AND r.record_kind IN ('grounded_experience','authored_artifact','meaningful_change')));
  `);
}

export function migrateAutonomyV79(db: Database.Database, timeZone: string) {
  db.exec(`
    INSERT OR IGNORE INTO reflection_inputs
      SELECT role_id,1,'legacy:'||pending_reflection_at,pending_reflection_at,pending_reflection_immediate,'[]',NULL,NULL
      FROM roles WHERE pending_reflection_at IS NOT NULL AND pending_reflection_seq=0;
    UPDATE roles SET pending_reflection_seq=1 WHERE pending_reflection_at IS NOT NULL AND pending_reflection_seq=0;
    UPDATE autonomy_wakes SET reflection_opportunity_id=wake_id
      WHERE wake_id IN (SELECT opportunity_id FROM reflection_opportunities);
    UPDATE reflection_opportunities SET active_wake_id=opportunity_id,attempt_count=1
      WHERE status='claimed' AND active_wake_id IS NULL;
  `);
  db.prepare(`INSERT OR IGNORE INTO autonomy_schedules
    SELECT wake_id,role_id,CASE WHEN wake_id LIKE 'user-reminder:%' THEN 'desktop_user' ELSE 'legacy_independent' END,
      intent,lower(trim(intent)),scheduled_at,?,source_execution_id,NULL,NULL,NULL,'respect',
      CASE WHEN status='claimed' THEN 'executing' ELSE status END,1,wake_id,
      CASE WHEN wake_id LIKE 'user-reminder:%' THEN strftime('%Y-%m-%dT%H:%M:%fZ',scheduled_at,'+1 day') END,created_at,updated_at
    FROM autonomy_wakes WHERE kind='scheduled' AND task_id IS NULL AND schedule_id IS NULL AND
      (wake_id GLOB 'user-reminder:?*' OR (wake_id GLOB '????????-????-????-????-????????????'
        AND length(replace(wake_id,'-',''))=32 AND lower(wake_id) NOT GLOB '*[^0-9a-f-]*'))`).run(timeZone);
  db.exec(`
    UPDATE autonomy_wakes SET schedule_id=wake_id,schedule_revision=1,attempt_no=1
      WHERE schedule_id IS NULL AND wake_id IN (SELECT schedule_id FROM autonomy_schedules);
    INSERT OR IGNORE INTO reminder_deliveries
      SELECT s.schedule_id,1,s.role_id,CASE WHEN a.shared_message_id IS NOT NULL THEN 'delivered'
        WHEN s.status='completed' THEN 'closed' ELSE s.status END,
        s.due_at,CASE WHEN s.status='pending' THEN 0 ELSE 1 END,NULL,NULL,a.shared_message_id,
        CASE WHEN a.shared_message_id IS NOT NULL THEN a.finished_at END,NULL,s.updated_at
      FROM autonomy_schedules s LEFT JOIN autonomy_activities a ON a.wake_id=s.active_wake_id
      WHERE s.origin='desktop_user';
  `);
  backfillAutonomyHistory(db);
}
