import { z } from "zod";
import { spritePerformanceSchema } from "./appearance.js";

const key = z.string().max(64).regex(/^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const ids = z.array(key).refine(values => new Set(values).size === values.length, "材料键重复").meta({ uniqueItems: true });
const catalog = z.strictObject({ items: ids.min(1).meta({ uniqueItems: true }), default: key.optional() })
  .refine(value => value.default === undefined || value.items.includes(value.default), "默认材料不在清单中");
const voicePath = z.enum(["voice/reference.wav", "voice/reference.flac", "voice/reference.ogg", "voice/reference.mp3"]);

export const roleModuleManifestSchema = z.strictObject({
  spec: z.literal("nowadays.files/v2"),
  id: key,
  revision: z.number().int().positive(),
  modules: z.strictObject({
    card: z.literal("card/card.json").nullish(),
    worldbooks: ids.pipe(z.array(key).min(1).max(16)).nullish(),
    presets: catalog.nullish(),
    outfits: catalog.nullish(),
    voice: voicePath.nullish(),
    memory: z.literal("memory/records.json").nullish(),
    conversations: z.literal("conversations/records.json").nullish(),
    diaries: z.literal("diaries/records.json").nullish(),
  }).refine(value => Object.keys(value).length > 0, "清单未声明模块").meta({ minProperties: 1 }),
});

export const legacyRoleModuleManifestSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    spec: z.literal("nowadays.files/v1"), mode: z.literal("transfer"),
    snapshot: z.literal("transfer/role.json"),
  }),
  z.strictObject({
    spec: z.literal("nowadays.files/v1"), mode: z.literal("materials"),
    id: key, revision: z.number().int().positive(), card: z.literal("card/card.json"),
    worldbooks: ids.pipe(z.array(key).max(16)), presets: ids, outfits: ids,
    defaultPreset: key.optional(), defaultOutfit: key.optional(),
    voice: z.literal("voice/reference.wav").optional(),
  }),
]);

export const roleModuleOutfitSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  home: z.string().regex(/^home\.(png|jpg|webp)$/),
  sprites: z.array(z.strictObject({
    id: key, name: z.string().trim().min(1).max(100), ext: z.enum(["png", "jpg", "webp"]),
    performance: spritePerformanceSchema.optional(),
  })).refine(sprites => new Set(sprites.map(sprite => sprite.id)).size === sprites.length, "立绘键重复"),
  reference: z.string().regex(/^reference\.(png|jpg|webp)$/).optional(),
  prompt: z.literal("prompt.txt").optional(),
});

export { key as roleModuleMaterialKey };

const recordId = z.string().min(1).max(128);

// 对话模块的可选索引独立于 v2 记录数组。主窗即使没有可导出的消息，也保留其身份。
export const conversationWindowIndexFile = "conversations/windows.json";
export const conversationWindowIndexSchema = z.strictObject({
  version: z.literal(1),
  defaultWindowId: recordId.nullable(),
  windows: z.array(z.strictObject({ windowId: recordId, source: z.string().trim().min(1).max(100) })).min(1),
});
export type ConversationWindowIndex = z.infer<typeof conversationWindowIndexSchema>;

function records<T extends { id: string }>(schema: z.ZodType<T>) {
  return z.array(schema).min(1).refine(rows => new Set(rows.map(row => row.id)).size === rows.length, "记录 ID 重复");
}

export const roleModuleRecordSchemas = {
  memory: records(z.strictObject({
    id: recordId, title: z.string().min(1), summary: z.string().min(1),
    date: z.iso.date(), subjectiveExperience: z.string().optional(),
  })),
  conversations: records(z.strictObject({
    id: recordId, windowId: recordId, sequence: z.number().int().nonnegative(),
    channel: z.enum(["scene", "phone"]), sender: z.enum(["user", "assistant"]),
    createdAt: z.iso.datetime({ offset: true }), content: z.string(),
  })).refine(rows => new Set(rows.map(row => JSON.stringify([row.windowId, row.sequence]))).size === rows.length, "窗口消息顺序重复"),
  diaries: records(z.strictObject({ id: recordId, date: z.iso.date(), content: z.string().min(1) })),
};
