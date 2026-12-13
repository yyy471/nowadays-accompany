import path from "node:path";
import { z } from "zod";
import type { MessageAttachmentKind } from "./message-attachment-kind.js";
import { formatReferenceFacts, type MessageReferenceView } from "./message-reference.js";

/** 单份附件的接收上限（与图片素材一致，纯附件消息允许多份）。 */
export const MAX_MESSAGE_ATTACHMENT_BYTES = 32 * 1024 * 1024;

/** 单条消息最多携带的附件数；避免一次模型请求塞入过多图像。 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 9;

/** 单条消息附件合计上限，低于 multipart 128 MiB 请求上限。 */
export const MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES = 96 * 1024 * 1024;

/** 文本类附件读取上限；超过时只返回可检索的开头并说明截断。 */
export const MAX_TEXT_ATTACHMENT_BYTES = 2 * 1024 * 1024;

/** 单轮对话实际送入模型的图片数量与总体积上限；其余图片留给 view_image 按需重看。 */
export const MAX_TURN_IMAGE_ATTACHMENTS = 12;
export const MAX_TURN_IMAGE_BYTES = 64 * 1024 * 1024;

export { messageAttachmentKindSchema, type MessageAttachmentKind } from "./message-attachment-kind.js";

export const messageAttachmentSenderSchema = z.enum(["user", "assistant"]);
export type MessageAttachmentSender = z.infer<typeof messageAttachmentSenderSchema>;

export const messageAttachmentStatusSchema = z.enum(["staged", "committed", "deleted"]);
export type MessageAttachmentStatus = z.infer<typeof messageAttachmentStatusSchema>;

/** 上传暂存或随消息保存的附件记录；`messageId` 为空表示尚未发送。 */
export interface MessageAttachmentRecord {
  attachmentId: string;
  roleId: string;
  messageId: string | null;
  windowId: string | null;
  executionId: string | null;
  ordinal: number;
  sender: MessageAttachmentSender;
  kind: MessageAttachmentKind;
  fileName: string;
  mediaType: string;
  byteSize: number;
  sha256: string;
  /** 相对角色目录的受管路径，例如 `attachments/<id>.png`。 */
  relativePath: string;
  width: number | null;
  height: number | null;
  status: MessageAttachmentStatus;
  createdAt: string;
  committedAt: string | null;
}

/** 消息视图中的附件摘要；不暴露受管路径与摘要值。 */
export interface MessageAttachmentView {
  attachmentId: string;
  publication?: { id: string; revision: number };
  ordinal: number;
  kind: MessageAttachmentKind;
  fileName: string;
  mediaType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
}

export interface UploadedAttachment {
  fileName: string;
  data: Buffer;
}

export interface StoredAttachment {
  record: MessageAttachmentRecord;
  /** 已提交的正文附件在历史引用中指向发送时的文件版本。 */
  view: MessageAttachmentView;
}

const DOCUMENT_MEDIA_TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".pdf": "application/pdf",
};

export const TEXT_ATTACHMENT_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".csv", ".json"]);

export function attachmentExtension(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/u.test(extension) ? extension : "";
}

/**
 * 附件分类：图片按文件头识别，文档按扩展名识别，其余按任意文件保存。
 * 图片扩展名但内容不是可解码图片时由上传层拒绝，避免把坏文件当成图片。
 */
export function classifyAttachment(
  fileName: string,
  data: Buffer,
): {
  kind: MessageAttachmentKind;
  mediaType: string;
  extension: string;
} {
  // 文件头识别由调用方传入的图片检测结果覆盖；此处仅按扩展名兜底。
  const extension = attachmentExtension(fileName);
  if (extension === ".pdf") {
    return { kind: "document", mediaType: "application/pdf", extension };
  }
  if (TEXT_ATTACHMENT_EXTENSIONS.has(extension)) {
    return {
      kind: "document",
      mediaType: DOCUMENT_MEDIA_TYPES[extension] ?? "application/octet-stream",
      extension,
    };
  }
  return { kind: "other", mediaType: "application/octet-stream", extension: extension || ".bin" };
}

/** 文件名只用于展示与下载；去掉目录、控制字符与首尾空白，保留原扩展名。 */
export function sanitizeAttachmentFileName(fileName: string, fallbackExtension = ""): string {
  const base = path
    .basename(fileName)
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim();
  if (base.length > 0) {
    return base.slice(0, 255);
  }
  return `attachment${fallbackExtension}`;
}

export function toAttachmentView(record: MessageAttachmentRecord): MessageAttachmentView {
  return {
    attachmentId: record.attachmentId,
    ordinal: record.ordinal,
    kind: record.kind,
    fileName: record.fileName,
    mediaType: record.mediaType,
    byteSize: record.byteSize,
    width: record.width,
    height: record.height,
  };
}

const KIND_LABELS: Record<MessageAttachmentKind, string> = {
  image: "图片",
  document: "文档",
  other: "文件",
};

/**
 * 给模型与历史摘要的附件事实：只写顺序、文件名、类型和大小，
 * 不暴露本地路径；原文读取由工具按引用进行。
 */
export function formatAttachmentFacts(
  attachments: readonly MessageAttachmentView[] | undefined,
): string[] {
  if (attachments === undefined || attachments.length === 0) {
    return [];
  }
  return [...attachments]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((attachment) =>
      `[附件 ${attachment.ordinal + 1}：${attachment.fileName}（${KIND_LABELS[attachment.kind]}，${attachment.mediaType}，${formatBytes(attachment.byteSize)}，attachmentId=${attachment.attachmentId}）]`,
    );
}

/** 将消息正文、附件文字事实、普通引用与可选后缀合并为模型／检索可见文本。 */
export function formatMessageWithAttachments(
  content: string,
  attachments: readonly MessageAttachmentView[] | undefined,
  trailer: string | null = null,
  references?: readonly MessageReferenceView[],
): string {
  return [
    content,
    ...formatReferenceFacts(references),
    ...formatAttachmentFacts(attachments),
    ...(trailer === null ? [] : [trailer]),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
