import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorldbookRuntime, WorldbookRuntimeSnapshot } from "./worldbook.js";

/** 授权跟随用户选中的成员、书和整库修订。不能凭同名书或者新修订自动续用。 */
export const roomWorldbookRefSchema = z.object({
  roleId: z.string().trim().min(1).max(160),
  bookId: z.string().trim().min(1).max(96),
  revision: z.number().int().positive().safe(),
}).strict();
export type RoomWorldbookRef = z.infer<typeof roomWorldbookRefSchema>;
export interface RoomWorldbookOption extends RoomWorldbookRef {
  name: string;
  entryCount: number;
}

type Entry = WorldbookRuntime["entries"][number];
const known = (entry: Entry) => entry.enabled && entry.visibility === "known";
const normalized = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");

export function roomWorldbookOption(roleId: string, revision: number, book: WorldbookRuntime): RoomWorldbookOption | null {
  const entryCount = book.enabled ? book.entries.filter(known).length : 0;
  return entryCount ? { roleId, revision, bookId: book.id, name: book.name, entryCount } : null;
}

/** 共享的是可知文字及地点元数据。图片引用、版本和使用许可都留在素材所属角色库。 */
export function publicEntry(entry: Entry): Entry {
  const { id, title, keywords, content, enabled, visibility, channels, activation, place } = entry;
  return {
    id, title, keywords, content, enabled, visibility, ...(entry.constant && { constant: true }),
    ...(entry.authorPriority !== undefined && { authorPriority: entry.authorPriority }),
    ...(entry.triggerMode && { triggerMode: entry.triggerMode }),
    ...(entry.semanticPolicy && { semanticPolicy: entry.semanticPolicy }),
    ...(entry.aliases && { aliases: entry.aliases }),
    ...(channels && { channels }), ...(activation && { activation }),
    ...(place && { place: {
      ...(place.aliases && { aliases: place.aliases }), ...(place.category && { category: place.category }),
    } }),
  };
}

/**
 * 只合成本席的视图，绝不汇总成员各自的书。不同角色导入同一文件会产生随机 ID。
 * 按标题判定冲突，按正文去掉改名的副本。先确定来源，再执行渠道、条件和延迟，
 * 以免个人旧副本绕过共享书里更窄的规则。保留同本书内作者显式编排的多条同名条件。
 */
export function roomWorldbookView(
  roleId: string, own: WorldbookRuntimeSnapshot, ref: RoomWorldbookRef | null, source?: WorldbookRuntime,
) {
  if (!ref) return { snapshot: own, sharedId: null };
  const personal = own.books.filter(book => ref.roleId !== roleId || book.id !== ref.bookId);
  if (!source || !source.enabled || source.id !== ref.bookId) {
    return { snapshot: { revision: own.revision, books: personal }, sharedId: null };
  }
  const entries = source.entries.filter(known).map(publicEntry);
  const titles = new Set(entries.map(entry => normalized(entry.title)));
  const contents = new Set(entries.map(entry => normalized(entry.content)));
  const books = personal.map(book => ({ ...book, entries: book.entries.filter(entry =>
    !titles.has(normalized(entry.title)) && !contents.has(normalized(entry.content))) }));
  // 不同角色可能复用 bookId 和 entryId，回执中使用独立来源键，避免覆盖本席激活记录。
  let sharedId = "shared-" + createHash("sha256").update(JSON.stringify([ref.roleId, ref.bookId])).digest("hex").slice(0, 24);
  while (personal.some(book => book.id === sharedId)) sharedId += "-";
  const shared = { id: sharedId, name: source.name, enabled: true, entries, sourceRevision: ref.revision };
  return { snapshot: { revision: own.revision || ref.revision, books: [shared, ...books] }, sharedId };
}
