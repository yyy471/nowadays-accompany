import type Database from "better-sqlite3";
import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";

/** 只给原生桌面窗口里真实的本机用户轮授权。缺少来源、混合来源、后台续行一律不扩权。 */
export function isDesktopAdminTurn(db: Database.Database, request: {
  roleId: string; windowId: string; executionId: string;
}) {
  return !!db.prepare(`SELECT 1 FROM executions e
    JOIN windows w ON w.window_id=e.window_id AND w.role_id=e.role_id AND w.source='nowadays'
    JOIN messages u ON u.claimed_by_execution_id=e.execution_id
    WHERE e.execution_id=? AND e.role_id=? AND e.window_id=? AND e.trigger_type='user_message' AND e.status='running'
    GROUP BY e.execution_id
    HAVING MIN(u.sender='user' AND u.deleted_at IS NULL AND u.is_opening=0 AND u.window_id=w.window_id
      AND u.source_platform='nowadays' AND COALESCE(u.submission_id,'') NOT GLOB ?
      AND NOT EXISTS (SELECT 1 FROM mobile_submissions s WHERE s.message_id=u.message_id))=1`)
    .get(request.executionId, request.roleId, request.windowId, MOBILE_SUBMISSION_PREFIX + "*");
}

/** 只认原窗口、已送达的预览和紧接的一条桌面用户消息。不能跳过已撤回的拒绝或借用转述。 */
export function hasAdminConfirmation(db: Database.Database, request: {
  roleId: string; windowId: string; executionId: string; previewExecution: string; summary: string; code: string;
}) {
  const row = db.prepare(`SELECT a.content AS summary, u.content AS answer FROM executions e
    JOIN windows w ON w.window_id=e.window_id AND w.role_id=e.role_id AND w.source='nowadays'
    JOIN messages u ON u.claimed_by_execution_id=e.execution_id AND u.window_id=e.window_id
    JOIN messages a ON a.window_id=u.window_id AND a.sequence=u.sequence-1
    WHERE e.execution_id=? AND e.role_id=? AND e.window_id=? AND e.trigger_type='user_message'
      AND e.status='running' AND a.execution_id=? AND a.execution_id<>e.execution_id
      AND a.sender='assistant' AND a.status='completed' AND a.deleted_at IS NULL
      AND u.sender='user' AND u.deleted_at IS NULL AND u.is_opening=0 AND u.source_platform='nowadays'
      AND COALESCE(u.submission_id,'') NOT GLOB ?
      AND NOT EXISTS (SELECT 1 FROM mobile_submissions s WHERE s.message_id=u.message_id)
      AND NOT EXISTS (SELECT 1 FROM message_attachments f WHERE f.message_id=u.message_id)
      AND NOT EXISTS (SELECT 1 FROM message_references r WHERE r.source_message_id=u.message_id)
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.window_id=e.window_id AND m.sequence>u.sequence)
    LIMIT 1`).get(request.executionId, request.roleId, request.windowId, request.previewExecution,
      MOBILE_SUBMISSION_PREFIX + "*") as { summary: string; answer: string } | undefined;
  return !!row && row.summary.split(/\r?\n/u).some(line => line.trim() === request.summary) &&
    row.answer.trim().replace(/[。！!]$/u, "").replace(/\s+/gu, "").toLowerCase() === "确认办理" + request.code;
}
