import type Database from "better-sqlite3";
import type { LifeProjectStep } from "../../domain/life-project.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/desktop-model-message.js";
import type { LifeProjectService } from "../memory/life-project-service.js";

type EarlierStep = LifeProjectStep & {
  title: string; activity: string; wake: string; task: string; window: string;
  messageEvidence: string; scope: string; content: string; hash: string; committed: string;
  recordedActivity: string | null; recordedDigest: string | null; matches: number;
};

/** 续行会把活动的执行号移到末段。包内行序并非执行顺序，只认同一任务中能唯一归属的已提交私人原话。 */
function earlierSteps(db: Database.Database, roleId: string) {
  const rows = db.prepare(`SELECT s.step_id id,s.project_id projectId,s.execution_id executionId,s.step_kind kind,
      s.description,s.result_state result,s.occurred_at occurredAt,s.revision,p.title,
      a.activity_id activity,a.wake_id wake,a.task_id task,a.window_id window,
      e.evidence_id messageEvidence,ref.scope_id scope,m.content,ref.content_hash hash,m.updated_at committed,
      r.activity_id recordedActivity,r.digest recordedDigest,count(*) OVER (PARTITION BY s.step_id) matches
    FROM life_project_steps s JOIN life_projects p USING(project_id,role_id)
    JOIN executions x USING(execution_id,role_id) JOIN windows w USING(window_id,role_id)
    JOIN execution_tasks et ON et.execution_id=x.execution_id
    JOIN tasks t ON t.task_id=et.task_id AND t.role_id=x.role_id
    JOIN autonomy_activities a ON a.role_id=x.role_id AND a.window_id=x.window_id AND a.task_id=t.task_id
    JOIN autonomy_wakes wake ON wake.wake_id=a.wake_id AND wake.activity_id=a.activity_id AND wake.role_id=a.role_id
    JOIN executions tail ON tail.execution_id=a.execution_id AND tail.role_id=a.role_id AND tail.window_id=a.window_id
    JOIN execution_tasks endTask ON endTask.execution_id=tail.execution_id AND endTask.task_id=a.task_id
    JOIN messages m ON m.execution_id=x.execution_id AND m.window_id=x.window_id
    JOIN evidence_records e ON e.execution_id=x.execution_id AND e.role_id=x.role_id AND e.window_id=x.window_id
      AND e.source_kind='message' AND e.source_id=m.message_id AND e.source_status='completed'
    JOIN experience_references ref ON ref.evidence_id=e.evidence_id AND ref.role_id=e.role_id AND ref.source_id=e.source_id
    LEFT JOIN autonomy_records r ON r.execution_id=x.execution_id AND r.role_id=x.role_id
    WHERE s.role_id=? AND w.source='nowadays-autonomy' AND t.origin='autonomous' AND a.wake_id NOT LIKE 'role-exchange:%'
      AND (wake.task_id IS NULL OR wake.task_id=a.task_id) AND (e.task_id IS NULL OR e.task_id=a.task_id)
      AND x.status='completed' AND x.state_version_committed<=tail.state_version_loaded
      AND x.created_at BETWEEN a.started_at AND tail.created_at
      AND tail.trigger_type='tool_result' AND endTask.relation='continues'
      AND NOT EXISTS (SELECT 1 FROM autonomy_activities own WHERE own.execution_id=x.execution_id)
      AND (x.trigger_type='autonomous' AND x.created_at=a.started_at AND (
          et.relation='initiates' AND t.initiator_execution_id=x.execution_id AND wake.task_id IS NULL
          OR et.relation='continues' AND wake.task_id=t.task_id)
        OR x.trigger_type='tool_result' AND et.relation='continues')
      AND m.sender='assistant' AND m.status='completed' AND m.deleted_at IS NULL AND m.channel='scene'
      AND m.source_platform='nowadays' AND ${DESKTOP_MODEL_MESSAGE_SQL}
      AND ref.status='completed' AND ref.scope_kind='autonomy' AND ref.actor_id=x.role_id`).all(roleId) as EarlierStep[];
  return rows.filter(row => row.matches === 1 && row.content.trim() && sha256(row.content) === row.hash);
}

/** 消息登记可以没有 task_id，工具还须核对实际派发或送达的任务。只修复本步引用的原件。 */
function stepEvidence(db: Database.Database, roleId: string, step: EarlierStep) {
  return db.prepare(`SELECT e.evidence_id id,r.scope_id scope FROM evidence_records e
    JOIN experience_references r USING(evidence_id,role_id,source_id)
    JOIN experience_derivations d USING(evidence_id)
    WHERE d.target_kind='project_step' AND d.target_id=? AND e.role_id=? AND e.window_id=? AND e.execution_id=?
      AND r.status='completed' AND r.scope_kind='autonomy' AND r.actor_id=e.role_id
      AND (e.evidence_id=? OR e.source_kind='tool_result' AND e.task_id=? AND e.source_status='success' AND (
        EXISTS (SELECT 1 FROM tool_calls c WHERE c.execution_id=e.execution_id AND c.task_id=e.task_id AND c.tool_call_id=e.source_id)
        OR EXISTS (SELECT 1 FROM web_reading_deliveries web
          JOIN model_calls mc USING(model_call_id,role_id,execution_id)
          JOIN tool_calls tc ON tc.tool_call_id=web.tool_call_id AND tc.task_id=web.task_id
          WHERE web.role_id=e.role_id AND web.execution_id=e.execution_id AND (mc.task_id IS NULL OR mc.task_id=e.task_id)
          AND web.task_id=e.task_id AND web.window_id=e.window_id AND web.accepted_at IS NOT NULL
          AND CASE WHEN e.source_id LIKE 'web-reading:%' AND json_valid(substr(e.source_id,length('web-reading:')+1)) THEN
            web.model_call_id=json_extract(substr(e.source_id,length('web-reading:')+1),'$[0]')
            AND web.tool_call_id=json_extract(substr(e.source_id,length('web-reading:')+1),'$[1]') END)
      ))`).all(step.id, roleId, step.window, step.executionId, step.messageEvidence, step.task) as { id: string; scope: string }[];
}

export function restoreEarlierProjectHistory(db: Database.Database, roleId: string) {
  for (const step of earlierSteps(db, roleId)) {
    // 一般回填找不到旧执行当时的活动，以执行号临时代替 wake。不能覆盖其他已有范围。
    if (step.scope !== step.executionId) continue;
    const evidence = stepEvidence(db, roleId, step);
    if (!evidence.length) continue;
    db.prepare(`UPDATE experience_references SET scope_id=? WHERE role_id=? AND scope_kind='autonomy' AND scope_id=?
      AND evidence_id IN (SELECT value FROM json_each(?))`)
      .run(step.wake, roleId, step.executionId, JSON.stringify([step.messageEvidence, ...evidence.map(row => row.id)]));
    // 与普通历史共用低优先级策略，绝不从派生步骤或末段摘要反推前段内容。
    db.prepare(`INSERT OR IGNORE INTO autonomy_records VALUES (?,?,?,'legacy_unclassified',?,'LEGACY_ACTIVITY',1,?,?)`)
      .run(step.executionId, roleId, step.activity, step.content.trim().slice(0, 360), step.committed, step.committed);
  }
}

export function verifiedEarlierProjectSteps(db: Database.Database, roleId: string, history: LifeProjectService) {
  const verified = new Map<string, Set<string>>();
  for (const step of earlierSteps(db, roleId)) {
    if (step.scope !== step.wake || step.recordedActivity !== step.activity ||
        step.recordedDigest !== step.content.trim().slice(0, 360) || !history.verifiedStep(step.title, step)) continue;
    const ids = stepEvidence(db, roleId, step).filter(row => row.scope === step.wake).map(row => row.id);
    if (ids.length) verified.set(step.id, new Set(ids));
  }
  return verified;
}
