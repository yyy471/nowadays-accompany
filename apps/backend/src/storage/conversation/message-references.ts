import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import { randomUUID } from "node:crypto";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type { MessageAttachmentKind } from "../../domain/message-attachment.js";
import {
  MAX_REFERENCES_PER_MESSAGE,
  messageReferenceLocatorSchema,
  type MessageReferenceInput,
  type MessageReferenceLocator,
  type MessageReferenceView,
} from "../../domain/message-reference.js";

interface ReferenceRow {
  reference_id: string;
  ordinal: number;
  target_kind: "message" | "attachment";
  target_message_id: string;
  target_attachment_id: string | null;
  file_name: string | null;
  attachment_kind: MessageAttachmentKind | null;
  locator_json: string | null;
  excerpt: string | null;
}

/**
 * 对话消息的普通引用存储（DL-232）。
 *
 * 与 DL-208 的 `replyToMessageId`（结算动态提问等待）完全解耦：
 * 仅记录用户在输入区引用的同窗口消息、附件或文档页码/行号。
 */
export class MessageReferenceStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

  commitReferences(input: {
    roleId: string;
    sourceMessageId: string;
    windowId: string;
    references: readonly MessageReferenceInput[];
    now: string;
  }): MessageReferenceView[] {
    if (input.references.length === 0) {
      return [];
    }
    if (input.references.length > MAX_REFERENCES_PER_MESSAGE) {
      throw new AppError(
        400,
        "REFERENCES_TOO_MANY",
        `单条消息最多引用 ${MAX_REFERENCES_PER_MESSAGE} 项内容`,
      );
    }

    const insert = this.db.prepare(
      `INSERT INTO message_references
         (reference_id, role_id, source_message_id, window_id, ordinal,
          target_kind, target_message_id, target_attachment_id, locator_json,
          excerpt, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const checkMessage = this.db.prepare(
      `SELECT m.message_id
         FROM messages m
         JOIN windows w ON w.window_id = m.window_id
        WHERE m.message_id = ? AND m.window_id = ? AND w.role_id = ?
          AND ${LIVE_MESSAGE_SQL} AND m.status <> 'generating'`,
    );
    const checkAttachment = this.db.prepare(
      `SELECT attachment_id, message_id, file_name, kind
         FROM message_attachments
        WHERE attachment_id = ? AND role_id = ? AND status = 'committed'`,
    );

    const committed: MessageReferenceView[] = [];
    for (const [ordinal, ref] of input.references.entries()) {
      const msg = checkMessage.get(ref.messageId, input.windowId, input.roleId) as
        | { message_id: string }
        | undefined;
      if (msg === undefined) {
        throw new AppError(400, "REFERENCE_TARGET_NOT_FOUND", "引用的消息不存在或已删除", {
          messageId: ref.messageId,
        });
      }

      let fileName: string | null = null;
      let kind: MessageAttachmentKind | null = null;
      let attachmentId: string | null = null;
      if (ref.targetKind === "attachment" || ref.attachmentId !== undefined) {
        if (!ref.attachmentId) {
          throw new AppError(400, "REFERENCE_ATTACHMENT_REQUIRED", "引用附件时必须提供附件编号");
        }
        const attachment = checkAttachment.get(ref.attachmentId, input.roleId) as
          | {
              attachment_id: string;
              message_id: string | null;
              file_name: string;
              kind: MessageAttachmentKind;
            }
          | undefined;
        if (attachment === undefined || attachment.message_id !== ref.messageId) {
          throw new AppError(400, "REFERENCE_ATTACHMENT_NOT_FOUND", "引用的附件不存在或不属于目标消息", {
            attachmentId: ref.attachmentId,
            messageId: ref.messageId,
          });
        }
        attachmentId = attachment.attachment_id;
        fileName = attachment.file_name;
        kind = attachment.kind;
      }

      const referenceId = randomUUID();
      const locator = ref.locator ?? null;
      const excerpt = ref.excerpt?.trim() ? ref.excerpt.trim() : null;
      insert.run(
        referenceId,
        input.roleId,
        input.sourceMessageId,
        input.windowId,
        ordinal,
        ref.targetKind,
        ref.messageId,
        attachmentId,
        locator === null ? null : JSON.stringify(locator),
        excerpt,
        input.now,
      );
      committed.push({
        referenceId,
        ordinal,
        targetKind: ref.targetKind,
        messageId: ref.messageId,
        attachmentId,
        fileName,
        kind,
        locator,
        excerpt,
      });
    }
    return committed;
  }

  listViewsForMessages(messageIds: readonly string[], options?: { activeTargetsOnly?: boolean }): Map<string, MessageReferenceView[]> {
    const grouped = new Map<string, MessageReferenceView[]>();
    if (messageIds.length === 0) {
      return grouped;
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT r.source_message_id, r.reference_id, r.ordinal, r.target_kind,
                r.target_message_id, r.target_attachment_id,
                a.file_name, a.kind AS attachment_kind,
                r.locator_json, r.excerpt
           FROM message_references r
           LEFT JOIN message_attachments a
             ON a.attachment_id = r.target_attachment_id AND a.role_id = r.role_id
          WHERE r.role_id = ? AND r.source_message_id IN (${placeholders})
            ${options?.activeTargetsOnly ? `AND EXISTS (SELECT 1 FROM messages m
              WHERE m.message_id = r.target_message_id AND m.window_id = r.window_id AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL})` : ""}
          ORDER BY r.source_message_id ASC, r.ordinal ASC`,
      )
      .all(this.roleId, ...messageIds) as Array<ReferenceRow & { source_message_id: string }>;

    for (const row of rows) {
      const list = grouped.get(row.source_message_id) ?? [];
      list.push({
        referenceId: row.reference_id,
        ordinal: row.ordinal,
        targetKind: row.target_kind,
        messageId: row.target_message_id,
        attachmentId: row.target_attachment_id,
        fileName: row.file_name,
        kind: row.attachment_kind,
        locator: parseLocator(row.locator_json),
        excerpt: row.excerpt,
      });
      grouped.set(row.source_message_id, list);
    }
    return grouped;
  }
}

function parseLocator(raw: string | null): MessageReferenceLocator | null {
  if (!raw) return null;
  try {
    const parsed = messageReferenceLocatorSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
