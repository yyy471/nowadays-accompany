import type Database from "better-sqlite3";
import { MAX_MESSAGE_ATTACHMENT_BYTES } from "../../domain/message-attachment.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";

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
