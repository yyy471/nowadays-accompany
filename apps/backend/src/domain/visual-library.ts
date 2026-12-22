import { z } from "zod";

// “当前”决定版本，授权决定交给哪类服务。地点演出背景不隐含任何授权。
export const subjectKind = z.enum(["person", "place", "creature", "item", "faction", "other"]);
export const visualUse = z.enum(["display", "local", "cloud"]);
export const visualInfo = z.object({
  id: z.uuid(), kind: subjectKind, version: z.string().trim().max(120),
  current: z.boolean(), permission: visualUse, origin: z.string().trim().max(2300),
}).strict();
export type VisualInfo = z.infer<typeof visualInfo>;
export type VisualUse = z.infer<typeof visualUse>;
export const visualSet = <T extends z.ZodType<VisualInfo>>(schema: T) => z.array(schema).max(6)
  .refine(images => new Set(images.map(i => i.id)).size === images.length && images.filter(i => i.current).length <= 1,
    "每个条目只能有一张当前参考，不能重复添加同一图片");

export const storyTarget = z.object({
  target: z.enum(["hero", "person", "lore"]), subject: z.string().trim().min(1).max(160),
}).strict();
export const storyVisual = visualInfo.extend({
  ...storyTarget.shape, objectId: z.uuid(), since: z.int().nonnegative(), volume: z.int().positive(),
  epoch: z.int().nonnegative(),
});
export type StoryVisual = z.infer<typeof storyVisual>;
export const visualCatalog = z.array(storyVisual).max(300).refine(list => {
  const objects = new Map<string, StoryVisual[]>();
  for (const item of list) {
    const key = JSON.stringify([item.target, item.subject]);
    const group = objects.get(key) ?? [];
    group.push(item);
    objects.set(key, group);
  }
  return new Set(list.map(i => i.id)).size === list.length && [...objects.values()].every(rows =>
    rows.length <= 6 && rows.filter(i => i.current).length <= 1 && rows.every(i => i.objectId === rows[0]?.objectId));
}, "同一对象的视觉版本有冲突或图片过多");
export const visualInput = z.discriminatedUnion("from", [
  z.object({ from: z.literal("upload"), data: z.string().max(12_000_000) }),
  z.object({ from: z.literal("page"), document: z.uuid(), index: z.int().min(0).max(11) }),
  z.object({ from: z.literal("gallery"), asset: z.uuid() }),
]);
export const visualEdit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), ...storyTarget.shape, kind: subjectKind, version: visualInfo.shape.version,
    permission: visualUse, input: visualInput }),
  z.object({ action: z.literal("select"), id: z.uuid() }),
  z.object({ action: z.literal("permission"), id: z.uuid(), permission: visualUse }),
  z.object({ action: z.literal("remove"), id: z.uuid() }),
]);
export type VisualEdit = z.infer<typeof visualEdit>;

export interface VisualCandidate<T> {
  info: VisualInfo;
  objectId: string;
  subject: string;
  aliases?: string[];
  priority?: number;
  load: () => T | undefined;
}
export interface ShotContext {
  text: string;
  people?: string[];
  background?: boolean;
  local: boolean;
  limit: number;
}

export function imageAllowed(info: VisualInfo, local: boolean) {
  return info.current && (info.permission === "cloud" || local && info.permission === "local");
}

/** 只对选中且获授权的图片读像素。每个对象至多一张，按实际附图顺序生成用途说明。 */
export function chooseVisuals<T>(candidates: VisualCandidate<T>[], shot: ShotContext) {
  const selected: Array<{ image: T; info: VisualInfo; subject: string }> = [];
  if (shot.limit < 1) return selected;
  const used = new Set<string>();
  const ranked = candidates.flatMap(candidate => {
    const { info, subject, aliases = [] } = candidate;
    if (!imageAllowed(info, shot.local) || (shot.background && info.kind !== "place")) return [];
    if (info.kind === "person" && shot.people && !shot.people.includes(subject)) return [];
    const terms = [subject, ...aliases].filter(t => t.trim() && shot.text.includes(t));
    const key = terms.some(s => s === subject) ? 15 : terms.length ? 5 : 0;
    const score = key + (shot.people?.includes(subject) ? 30 : 0) + (candidate.priority ?? 0);
    return score > 0 ? [{ candidate, score }] : [];
  }).sort((a, b) => b.score - a.score);
  for (const { candidate } of ranked) {
    if (selected.length >= Math.min(3, shot.limit)) break;
    if (used.has(candidate.objectId)) continue;
    const image = candidate.load();
    if (!image) continue;
    used.add(candidate.objectId);
    selected.push({ image, info: candidate.info, subject: candidate.subject });
  }
  return selected;
}

export function referenceInstructions(rows: { info: VisualInfo; subject: string }[], offset = 0) {
  const types = { person: "人物面容、发型与比例", place: "地点空间与建筑", creature: "生物体态与纹理",
    item: "物品形制与材质", faction: "组织标记与服饰语言", other: "可见特征" };
  const labels = rows.map(({ info, subject }, i) => "\n参考图 " + (offset + i + 1) + " 仅参考「" + subject + "」的" + types[info.kind] +
    (info.version ? "（" + info.version + "）" : "") + "。画面中的动作、构图、画法和永久现状遵从本次叙述，不还原旧状态。").join("");
  return rows.some(row => row.info.kind === "person")
    ? labels + "\n每份人像只属于标明的一个人。不可把这个人的脸、衣着、配色、饰物或身体特征复制给其他人。不得因为参考图里另有同伴就把他们画进来。"
    : labels;
}
