import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES,
  toAttachmentView,
  type MessageAttachmentRecord,
  type MessageAttachmentSender,
  type MessageAttachmentStatus,
  type MessageAttachmentView,
} from "../../domain/message-attachment.js";

interface AttachmentRow {
  attachment_id: string;
  role_id: string;
  message_id: string | null;
  window_id: string | null;
  execution_id: string | null;
  ordinal: number;
  sender: MessageAttachmentSender;
  kind: "image" | "document" | "other";
  file_name: string;
  media_type: string;
  byte_size: number;
  sha256: string;
  relative_path: string;
  width: number | null;
  height: number | null;
  status: MessageAttachmentStatus;
  created_at: string;
  committed_at: string | null;
}

const COLUMNS = "attachment_id, role_id, message_id, window_id, execution_id, ordinal, sender, kind, file_name, media_type, byte_size, sha256, relative_path, width, height, status, created_at, committed_at";

export interface StagedAttachmentInput {
  attachmentId: string;
  roleId: string;
  kind: "image" | "document" | "other";
  fileName: string;
  mediaType: string;
  byteSize: number;
  sha256: string;
  relativePath: string;
  width: number | null;
  height: number | null;
  createdAt: string;
}

/**
 * 消息附件的业务库存储（每个角色独立分库）。
 *
 * 上传先写入 `staged` 行，正式发送时与消息同一事务内提交为 `committed`；
 * 历史引用只读取已提交行，暂存行在超时清理前可继续预览与移除。
 */
export class MessageAttachmentStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

  insertStaged(input: StagedAttachmentInput): MessageAttachmentRecord {
    this.db
      .prepare(
        `INSERT INTO message_attachments
           (attachment_id, role_id, message_id, window_id, ordinal, sender, kind,
            file_name, media_type, byte_size, sha256, relative_path, width, height,
            status, created_at, committed_at)
         VALUES (?, ?, NULL, NULL, 0, 'user', ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, NULL)`,
      )
      .run(
        input.attachmentId,
        input.roleId,
        input.kind,
        input.fileName,
        input.mediaType,
        input.byteSize,
        input.sha256,
        input.relativePath,
        input.width,
        input.height,
        input.createdAt,
      );
    return this.get(input.roleId, input.attachmentId)!;
  }

  get(roleId: string, attachmentId: string): MessageAttachmentRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE attachment_id = ? AND role_id = ? AND status <> 'deleted'`,
      )
      .get(attachmentId, roleId) as AttachmentRow | undefined;
    return row === undefined ? null : mapAttachment(row);
  }

  /** 读取指定消息的附件，按消息分组并保持发送时的顺序。 */
  listViewsForMessages(messageIds: readonly string[]): Map<string, MessageAttachmentView[]> {
    const grouped = new Map<string, MessageAttachmentView[]>();
    if (messageIds.length === 0) {
      return grouped;
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS}, delivery.project_id, delivery.revision
          FROM message_attachments LEFT JOIN material_deliveries AS delivery USING (attachment_id)
          WHERE role_id = ? AND status = 'committed'
            AND message_id IN (${placeholders})
          ORDER BY message_id ASC, ordinal ASC`,
      )
      .all(this.roleId, ...messageIds) as (AttachmentRow & { project_id: string | null; revision: number | null })[];
    for (const row of rows) {
      if (row.message_id === null) continue;
      const list = grouped.get(row.message_id) ?? [];
      const view = toAttachmentView(mapAttachment(row));
      if (row.project_id && row.revision) view.publication = { id: row.project_id, revision: row.revision };
      list.push(view);
      grouped.set(row.message_id, list);
    }
    return grouped;
  }

  /** 已提交附件的完整记录；供执行器读取图片文件与后续读取工具使用。 */
  listRecordsForMessages(messageIds: readonly string[]): MessageAttachmentRecord[] {
    if (messageIds.length === 0) {
      return [];
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE role_id = ? AND status = 'committed'
            AND message_id IN (${placeholders})
          ORDER BY message_id ASC, ordinal ASC`,
      )
      .all(this.roleId, ...messageIds) as AttachmentRow[];
    return rows.map(mapAttachment);
  }

  /** 暂存行超过保留期后连同文件由调用方清理。 */
  listStagedBefore(cutoffIso: string): MessageAttachmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE role_id = ? AND status = 'staged' AND created_at < ?
          ORDER BY created_at ASC`,
      )
      .all(this.roleId, cutoffIso) as AttachmentRow[];
    return rows.map(mapAttachment);
  }

  deleteStaged(roleId: string, attachmentId: string, now: string): MessageAttachmentRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE attachment_id = ? AND role_id = ? AND status = 'staged'`,
      )
      .get(attachmentId, roleId) as AttachmentRow | undefined;
    if (row === undefined) {
      return null;
    }
    this.db
      .prepare(
        `UPDATE message_attachments
            SET status = 'deleted', committed_at = ?
          WHERE attachment_id = ? AND role_id = ? AND status = 'staged'`,
      )
      .run(now, attachmentId, roleId);
    return mapAttachment(row);
  }

  /**
   * 与用户消息同一事务提交暂存附件。
   *
   * 按提交顺序写入 ordinal；任何一份不存在、不属于本角色或已提交时整体回滚，
   * 不会留下缺少附件或部分提交的消息。
   */
  commitStaged(input: {
    roleId: string;
    messageId: string;
    windowId: string;
    sender: MessageAttachmentSender;
    attachmentIds: readonly string[];
    now: string;
  }): MessageAttachmentView[] {
    if (input.attachmentIds.length === 0) {
      return [];
    }
    const ids = [...new Set(input.attachmentIds)];
    if (ids.length !== input.attachmentIds.length) {
      throw new AppError(400, "ATTACHMENT_DUPLICATE", "同一条消息不能重复引用同一份附件");
    }
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE attachment_id IN (${placeholders}) AND role_id = ?`,
      )
      .all(...ids, input.roleId) as AttachmentRow[];
    const found = new Map(rows.map((row) => [row.attachment_id, row]));
    for (const id of ids) {
      const row = found.get(id);
      if (row === undefined || row.status === "deleted") {
        throw new AppError(400, "ATTACHMENT_NOT_FOUND", "附件不存在或已被移除", { attachmentId: id });
      }
      if (row.status !== "staged") {
        throw new AppError(409, "ATTACHMENT_ALREADY_SENT", "附件已随其他消息发送", { attachmentId: id });
      }
    }
    const totalBytes = ids.reduce((sum, id) => sum + found.get(id)!.byte_size, 0);
    if (totalBytes > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES) {
      throw new AppError(413, "ATTACHMENTS_TOTAL_TOO_LARGE", "单条消息附件合计超过 96 MiB 上限", {
        totalBytes,
        maxTotalBytes: MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES,
      });
    }
    const update = this.db.prepare(
      `UPDATE message_attachments
          SET message_id = ?, window_id = ?, ordinal = ?, sender = ?,
              status = 'committed', committed_at = ?
        WHERE attachment_id = ? AND role_id = ? AND status = 'staged'`,
    );
    for (const [ordinal, id] of ids.entries()) {
      const changed = update.run(input.messageId, input.windowId, ordinal, input.sender, input.now, id, input.roleId);
      if (changed.changes !== 1) {
        throw new AppError(409, "ATTACHMENT_ALREADY_SENT", "附件已随其他消息发送", { attachmentId: id });
      }
    }
    return ids.map((id, ordinal) => toAttachmentView(mapAttachment({ ...found.get(id)!, ordinal })));
  }

  /**
   * 角色交付文件暂存：在工具执行完成时落盘固化并标为 `sender='assistant', status='staged'`，
   * 仅当整轮回复成功入库（`completeExecution`）才随消息正式提交展示；
   * 同一执行内按 `(executionId, sha256, fileName)` 去重，防止重试重复生成。
   */
  stageDelivered(input: {
    attachmentId: string;
    roleId: string;
    windowId: string;
    executionId: string;
    kind: "image" | "document" | "other";
    fileName: string;
    mediaType: string;
    byteSize: number;
    sha256: string;
    relativePath: string;
    width: number | null;
    height: number | null;
    now: string;
  }): { record: MessageAttachmentRecord; deduplicated: boolean } {
    const existing = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE role_id = ? AND execution_id = ? AND sender = 'assistant'
            AND status IN ('staged', 'committed')
            AND sha256 = ? AND file_name = ?
          ORDER BY rowid ASC LIMIT 1`,
      )
      .get(input.roleId, input.executionId, input.sha256, input.fileName) as
      | AttachmentRow
      | undefined;
    if (existing !== undefined) {
      return { record: mapAttachment(existing), deduplicated: true };
    }
    const nextOrdinal = (
      this.db
        .prepare(
          `SELECT COALESCE(MAX(ordinal), -1) + 1 AS next_ordinal FROM message_attachments
            WHERE role_id = ? AND execution_id = ? AND sender = 'assistant' AND status <> 'deleted'`,
        )
        .get(input.roleId, input.executionId) as { next_ordinal: number }
    ).next_ordinal;
    this.db
      .prepare(
        `INSERT INTO message_attachments
           (attachment_id, role_id, message_id, window_id, execution_id, ordinal, sender, kind,
            file_name, media_type, byte_size, sha256, relative_path, width, height,
            status, created_at, committed_at)
         VALUES (?, ?, NULL, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, NULL)`,
      )
      .run(
        input.attachmentId,
        input.roleId,
        input.windowId,
        input.executionId,
        nextOrdinal,
        input.kind,
        input.fileName,
        input.mediaType,
        input.byteSize,
        input.sha256,
        input.relativePath,
        input.width,
        input.height,
        input.now,
      );
    return { record: this.get(input.roleId, input.attachmentId)!, deduplicated: false };
  }

  /** 将执行期内通过工具暂存的助手交付随最终回复一并提交；重复调用幂等。 */
  commitExecutionDeliveries(input: {
    executionId: string;
    messageId: string;
    windowId: string;
    now: string;
  }): MessageAttachmentView[] {
    const staged = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM message_attachments
          WHERE role_id = ? AND execution_id = ? AND sender = 'assistant' AND status = 'staged'
          ORDER BY ordinal ASC, rowid ASC`,
      )
      .all(this.roleId, input.executionId) as AttachmentRow[];
    if (staged.length === 0) {
      return this.listViewsForMessages([input.messageId]).get(input.messageId) ?? [];
    }
    const baseOrdinal = (
      this.db
        .prepare(
          `SELECT COALESCE(MAX(ordinal), -1) + 1 AS next_ordinal FROM message_attachments
            WHERE role_id = ? AND message_id = ? AND status = 'committed'`,
        )
        .get(this.roleId, input.messageId) as { next_ordinal: number }
    ).next_ordinal;
    const update = this.db.prepare(
      `UPDATE message_attachments
          SET message_id = ?, window_id = ?, ordinal = ?, status = 'committed', committed_at = ?
        WHERE attachment_id = ? AND role_id = ? AND status = 'staged'`,
    );
    staged.forEach((row, index) => {
      update.run(input.messageId, input.windowId, baseOrdinal + index, input.now, row.attachment_id, this.roleId);
    });
    return this.listViewsForMessages([input.messageId]).get(input.messageId) ?? [];
  }

  /**
   * 角色交付文件：只写入已落盘文件，随后挂到对应助手回复。
   * 失败时不产生附件行，重试不会重复交付。
   */
  insertDelivered(input: {
    attachmentId: string;
    roleId: string;
    messageId: string;
    windowId: string;
    ordinal: number;
    kind: "image" | "document" | "other";
    fileName: string;
    mediaType: string;
    byteSize: number;
    sha256: string;
    relativePath: string;
    width: number | null;
    height: number | null;
    now: string;
  }): MessageAttachmentView {
    this.db
      .prepare(
        `INSERT INTO message_attachments
           (attachment_id, role_id, message_id, window_id, ordinal, sender, kind,
            file_name, media_type, byte_size, sha256, relative_path, width, height,
            status, created_at, committed_at)
         VALUES (?, ?, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
      )
      .run(
        input.attachmentId,
        input.roleId,
        input.messageId,
        input.windowId,
        input.ordinal,
        input.kind,
        input.fileName,
        input.mediaType,
        input.byteSize,
        input.sha256,
        input.relativePath,
        input.width,
        input.height,
        input.now,
        input.now,
      );
    return toAttachmentView(this.get(input.roleId, input.attachmentId)!);
  }
}

function mapAttachment(row: AttachmentRow): MessageAttachmentRecord {
  return {
    attachmentId: row.attachment_id,
    roleId: row.role_id,
    messageId: row.message_id,
    windowId: row.window_id,
    executionId: row.execution_id ?? null,
    ordinal: row.ordinal,
    sender: row.sender,
    kind: row.kind,
    fileName: row.file_name,
    mediaType: row.media_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    relativePath: row.relative_path,
    width: row.width,
    height: row.height,
    status: row.status,
    createdAt: row.created_at,
    committedAt: row.committed_at,
  };
}
