import { z } from "zod";

export const messageAttachmentKindSchema = z.enum(["image", "document", "other"]);
export type MessageAttachmentKind = z.infer<typeof messageAttachmentKindSchema>;
