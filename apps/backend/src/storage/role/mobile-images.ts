import { isAdminSeat } from "../../domain/admin-seat.js";
import { requireCognitionAdmin } from "../../domain/mobile-cognition.js";
import { AppError } from "../../domain/errors.js";
import type Database from "better-sqlite3";
import { MAX_MESSAGE_ATTACHMENT_BYTES } from "../../domain/message-attachment.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";

export function revokeTopics(db: Database.Database, chatId: string, messageId?: string) {
  db.prepare(`UPDATE mobile_cognition_sources SET revoked_at=? WHERE chat_id=? AND kind='imageTopic'
    AND (? IS NULL OR ref_id=?) AND revoked_at IS NULL`).run(Date.now(),chatId,messageId ?? null,messageId ?? null);
  db.prepare(`UPDATE mobile_cognition_items SET state='revoked',summary='' WHERE chat_id=? AND category='imageTopic'
    AND item_id IN (SELECT item_id FROM mobile_cognition_dependencies JOIN mobile_cognition_sources USING(source_id)
    WHERE revoked_at IS NOT NULL)`).run(chatId);
  db.prepare(`UPDATE mobile_reply_batches SET retention='turnOnly' WHERE chat_id=? AND retention='rememberTopic'
    AND (? IS NULL OR batch_id IN (SELECT batch_id FROM mobile_reply_batch_inputs WHERE message_id=?))`)
    .run(chatId,messageId ?? null,messageId ?? null);
}

export function imageTopic(db: Database.Database, roleId: string, chatId: string, messageId: string,
    revision: number, summary: string | undefined, now = Date.now()) {
  requireCognitionAdmin(db.prepare("SELECT builtin_key FROM roles WHERE role_id=?").pluck().get(roleId) as string | null);
  if (!summary) return revokeTopics(db,chatId,messageId);
  const ordinal = db.prepare(`SELECT v.ordinal FROM mobile_message_versions v JOIN messages m USING(message_id)
    JOIN mobile_submissions s USING(message_id) WHERE m.message_id=? AND v.revision=? AND s.chat_id=?
    AND s.image_hash IS NOT NULL AND m.deleted_at IS NULL AND m.status='received'`).pluck().get(messageId,revision,chatId);
  if (!ordinal) throw new AppError(409,"MOBILE_REFERENCE_CHANGED","图片已变更");
  const id = "topic:" + messageId;
  db.prepare(`INSERT INTO mobile_cognition_sources VALUES(?,?,?,?,'imageTopic',?,?,?,NULL)
    ON CONFLICT(source_id) DO UPDATE SET revoked_at=NULL,revision=excluded.revision`)
    .run(id,chatId,chatId,chatId,messageId,revision,ordinal);
  db.prepare(`INSERT INTO mobile_cognition_items VALUES(?,?,?,'imageTopic','confirmed',?,NULL,?)
    ON CONFLICT(item_id) DO UPDATE SET state='confirmed',summary=excluded.summary,updated_at=excluded.updated_at`)
    .run(id,chatId,chatId,summary,now);
  db.prepare("INSERT OR IGNORE INTO mobile_cognition_dependencies VALUES(?,?)").run(id,id);
}

// 历史、短信和桌面共享同一份可撤销的来源证明。仅保留用户选定的文本。
export function activeImageTopics(db: Database.Database, chatId: string) {
  const rows = db.prepare(`SELECT s.ref_id AS id, s.revision, i.summary, r.builtin_key AS seat,
      w.role_id AS roleId, m.window_id AS windowId, m.sequence, m.created_at AS createdAt,
      sub.host_id AS host, sub.device_id AS device, v.ordinal
    FROM mobile_cognition_items i JOIN mobile_cognition_dependencies d USING(item_id)
      JOIN mobile_cognition_sources s USING(source_id)
      JOIN messages m ON s.ref_id=m.message_id JOIN mobile_message_versions v ON v.message_id=m.message_id
      JOIN windows w ON w.window_id=m.window_id JOIN roles r ON r.role_id=w.role_id
      JOIN mobile_submissions sub ON sub.message_id=m.message_id
      JOIN executions e ON e.execution_id=m.processed_by_execution_id AND e.window_id=w.window_id AND e.role_id=w.role_id
    WHERE i.chat_id=? AND s.chat_id=i.chat_id AND s.kind='imageTopic' AND s.revoked_at IS NULL
      AND i.category='imageTopic' AND i.state='confirmed' AND v.revision=s.revision AND v.ordinal=s.ordinal
      AND s.grant_id=i.grant_id AND m.deleted_at IS NULL AND m.sender='user' AND m.channel='phone'
      AND m.source_platform='nowadays' AND m.status='received' AND m.is_opening=0
      AND w.kind='main' AND w.source='nowadays' AND sub.chat_id=s.chat_id AND sub.image_hash IS NOT NULL
      AND e.status='completed' AND e.trigger_type='user_message'
      AND NOT EXISTS(SELECT 1 FROM execution_tasks t WHERE t.execution_id=e.execution_id)
      AND length(i.summary) BETWEEN 1 AND 80 ORDER BY s.ordinal DESC`).all(chatId) as
        { id:string; revision:number; summary:string; seat:string|null; roleId:string; windowId:string;
          sequence:number; createdAt:string; host:string; device:string; ordinal:number }[];
  return rows.filter(r => isAdminSeat(r.seat));
}

export const MOBILE_IMAGE_PIXELS = 16 * 1024 * 1024;

export interface MobileImageInfo {
  attachmentId: string;
  width: number;
  height: number;
  sha256: string;
}

/** 由调用方先限定手机可见消息。桌面只取用户发送的首张合格图片，手机图片还须与原提交绑定。 */
export function mobileImageInfo(db: Database.Database, roleId: string, windowId: string, messageId: string) {
  return db.prepare(`SELECT a.attachment_id AS attachmentId, a.width, a.height, a.sha256
    FROM messages m JOIN windows w ON w.window_id=m.window_id
    JOIN message_attachments a ON a.message_id=m.message_id AND a.role_id=w.role_id AND a.window_id=m.window_id
    LEFT JOIN mobile_submissions s ON s.message_id=m.message_id
    WHERE w.role_id=? AND w.kind='main' AND w.source='nowadays' AND m.window_id=? AND m.message_id=?
      AND m.sender='user' AND m.status='received' AND m.channel='phone' AND m.source_platform='nowadays'
      AND m.deleted_at IS NULL AND m.is_opening=0
      AND a.sender='user' AND a.kind='image' AND a.status='committed'
      AND a.media_type IN ('image/jpeg','image/png','image/webp')
      AND a.width>0 AND a.height>0 AND a.width*a.height<=? AND a.byte_size BETWEEN 1 AND ?
      AND ((s.message_id IS NULL AND COALESCE(m.submission_id,'') NOT GLOB ?)
        OR (m.submission_id GLOB ? AND s.attachment_id=a.attachment_id AND a.media_type='image/jpeg'))
    ORDER BY a.ordinal, a.attachment_id LIMIT 1`)
    .get(roleId, windowId, messageId, MOBILE_IMAGE_PIXELS, MAX_MESSAGE_ATTACHMENT_BYTES,
      MOBILE_SUBMISSION_PREFIX + "*", MOBILE_SUBMISSION_PREFIX + "*") as MobileImageInfo | undefined;
}

/** null 是纯文本，缺少归属或领取后版本变更则返回 undefined，不能降级为普通附件读取。 */
export function mobileReplyAttachment(db: Database.Database, executionId: string, messageId: string) {
  return db.prepare(`SELECT s.attachment_id FROM mobile_submissions s
    JOIN mobile_message_versions v ON v.message_id=s.message_id
    JOIN mobile_execution_inputs i ON i.message_id=s.message_id AND i.revision=v.revision
    WHERE i.execution_id=? AND s.message_id=?`).pluck().get(executionId, messageId) as string | null | undefined;
}

export function replyMediaMode(db: Database.Database, messageId: string) {
  return db.prepare(`SELECT b.retention, b.caption_only, b.expires_at FROM mobile_reply_batches b
    JOIN mobile_reply_batch_inputs i USING(batch_id) WHERE i.message_id=?`).get(messageId) as
    { retention: string | null; caption_only: number; expires_at: number | null } | undefined;
}

export function transientAttachments(db: Database.Database, executionId: string | undefined, now: number) {
  return db.prepare(`SELECT a.attachment_id AS id, s.message_id AS messageId, a.relative_path AS path,
    b.retention, b.state, m.content, s.chat_id AS chatId, v.revision, v.ordinal
    FROM mobile_reply_batches b JOIN mobile_reply_batch_inputs i USING(batch_id)
    JOIN mobile_submissions s USING(message_id) JOIN messages m USING(message_id)
    JOIN mobile_message_versions v USING(message_id)
    JOIN message_attachments a ON a.attachment_id=s.attachment_id AND a.message_id=m.message_id
    WHERE b.retention IN ('turnOnly','rememberTopic') AND a.status='committed' AND a.kind='image'
      AND (b.expires_at<=? OR m.execution_id=? AND b.state IN ('replied','failed','cancelled','interrupted'))`)
    .all(now, executionId ?? null) as { id: string; messageId: string; path: string; retention: string; state: string;
      content: string; chatId: string; revision: number; ordinal: number }[];
}
