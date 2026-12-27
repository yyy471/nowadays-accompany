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
