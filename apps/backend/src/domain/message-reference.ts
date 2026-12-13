import { z } from "zod";
import type { MessageAttachmentKind } from "./message-attachment-kind.js";

/** 单条消息最多引用 9 条历史消息或附件位置。 */
export const MAX_REFERENCES_PER_MESSAGE = 9;

/** 消息历史按附件类别筛选，与对话附件工作包口径一致。 */
export const attachmentHistoryFilterSchema = z.enum([
  "all",
  "image",
  "document",
  "delivery",
]);
export type AttachmentHistoryFilter = z.infer<typeof attachmentHistoryFilterSchema>;

export const messageReferenceLocatorSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("page"),
      page: z.number().int().min(1).max(10_000),
      label: z.string().trim().max(120).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("lines"),
      startLine: z.number().int().min(1).max(1_000_000),
      endLine: z.number().int().min(1).max(1_000_000),
      label: z.string().trim().max(120).optional(),
    })
    .strict()
    .refine((value) => value.endLine >= value.startLine, {
      message: "endLine 不能小于 startLine",
    }),
  z
    .object({
      type: z.literal("csv_rows"),
      startRow: z.number().int().min(1).max(1_000_000),
      endRow: z.number().int().min(1).max(1_000_000),
      label: z.string().trim().max(120).optional(),
    })
    .strict()
    .refine((value) => value.endRow >= value.startRow, {
      message: "endRow 不能小于 startRow",
    }),
]);
export type MessageReferenceLocator = z.infer<typeof messageReferenceLocatorSchema>;

export const messageReferenceInputSchema = z
  .object({
    targetKind: z.enum(["message", "attachment"]),
    messageId: z.uuid(),
    attachmentId: z.uuid().optional(),
    locator: messageReferenceLocatorSchema.optional(),
    excerpt: z.string().trim().max(400).optional(),
  })
  .strict()
  .refine(
    (value) => value.targetKind !== "attachment" || value.attachmentId !== undefined,
    { message: "引用附件时必须提供 attachmentId" },
  );
export type MessageReferenceInput = z.infer<typeof messageReferenceInputSchema>;

export interface MessageReferenceView {
  referenceId: string;
  ordinal: number;
  targetKind: "message" | "attachment";
  messageId: string;
  attachmentId: string | null;
  fileName: string | null;
  kind: MessageAttachmentKind | null;
  locator: MessageReferenceLocator | null;
  excerpt: string | null;
}

export function formatLocatorLabel(locator: MessageReferenceLocator | null): string {
  if (locator === null) return "";
  if (locator.label && locator.label.trim().length > 0) return locator.label.trim();
  if (locator.type === "page") return `第 ${locator.page} 页`;
  if (locator.type === "lines") {
    return locator.startLine === locator.endLine
      ? `第 ${locator.startLine} 行`
      : `第 ${locator.startLine}-${locator.endLine} 行`;
  }
  return locator.startRow === locator.endRow
    ? `第 ${locator.startRow} 行`
    : `第 ${locator.startRow}-${locator.endRow} 行`;
}

/** 将用户附带的普通消息/附件/页码引用格式化为模型可读的客观定位事实。 */
export function formatReferenceFacts(
  references: readonly MessageReferenceView[] | undefined,
): string[] {
  if (references === undefined || references.length === 0) {
    return [];
  }
  return references.map((ref, index) => {
    const loc = formatLocatorLabel(ref.locator);
    const quote = ref.excerpt ? `：“${ref.excerpt}”` : "";
    if (ref.targetKind === "attachment") {
      const name = ref.fileName ?? ref.attachmentId ?? "附件";
      const suffix = loc ? `（${loc}）` : "";
      const idNote = ref.attachmentId ? ` [attachmentId=${ref.attachmentId}]` : "";
      return `[引用 ${index + 1}：附件 ${name}${suffix}${idNote}${quote}]`;
    }
    const suffix = loc ? `（${loc}）` : "";
    return `[引用 ${index + 1}：消息 ${ref.messageId}${suffix}${quote}]`;
  });
}
