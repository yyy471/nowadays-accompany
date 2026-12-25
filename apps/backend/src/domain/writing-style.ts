import { z } from "zod";
import { writingStylePresets } from "./writing-style-presets.js";

/** 文风以选中时的副本随角色版本或作品保存。模板的改名、删除不改写已经签发的提示。 */
const text = (size: number) => z.string().trim().max(size);
export const technique = z.object({
  when: text(90).min(1),
  scope: z.enum(["dialogue", "narrative", "both", "short", "scene", "story"]),
  cues: z.array(text(20).min(1)).max(12).default([]),
  how: text(240).min(1),
  sample: text(800).default(""),
}).strict();
// 早期的九个标识只用于读回已选副本，不重新展示为系统选项。
const writingId = z.union([z.uuid(), z.enum([...writingStylePresets.map(style => style.id),
  "plain", "quiet", "playful", "adventure", "lyrical", "casual", "subtext", "suspense", "detail"])]);
export const systemWritingId = (id: string) => !z.uuid().safeParse(id).success;
export const writingStyle = z.object({
  id: writingId,
  name: text(48).min(1),
  core: text(1200).min(1),
  dialogue: text(900),
  short: text(120).optional(),
  shortExample: text(160).optional(),
  scene: text(1200).optional(),
  /** narrative 是故事方向，旧副本没有独立 scene 时保留原来的共享写法。 */
  narrative: text(1200),
  storyExample: text(1200).optional(),
  /** 陪伴现场的一轮完整回应。与按触发词选择的局部手法分开保存。 */
  sceneExample: text(800).optional(),
  avoid: text(520),
  techniques: z.array(technique).max(48),
}).strict();
export type WritingStyle = z.infer<typeof writingStyle>;
export type Technique = z.infer<typeof technique>;
export const writingSelection = z.object({
  card: writingStyle,
  extra: text(1200).default(""),
}).strict();
export type WritingSelection = z.infer<typeof writingSelection>;
export type WritingMode = "short" | "scene" | "story";

export const builtinWritingStyles = z.array(writingStyle).parse(writingStylePresets);

export const writingEdit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), revision: z.int().nonnegative(), cards: z.array(writingStyle).min(1).max(12) }).strict(),
  z.object({ action: z.literal("remove"), revision: z.int().nonnegative(), id: z.uuid() }).strict(),
]);
export type WritingEdit = z.infer<typeof writingEdit>;
export interface StyleCollection { revision: number; cards: WritingStyle[] }

export function writingDirection(card: WritingStyle, mode: WritingMode) {
  if (mode === "short") return {
    guide: card.short || card.dialogue.split(/[。！？；\n]/u)[0]?.slice(0, 80) || "",
    example: card.shortExample,
  };
  return mode === "scene" ? { guide: card.scene ?? card.narrative, example: card.sceneExample }
    : { guide: card.narrative, example: card.storyExample };
}

export type TechniqueMatchContext = string | { primary: string; secondary?: string };

/** 只根据可见场景选择手法。禁止拿原书的全文相似度做剧情召回；提供分层上下文时，助手旧回复不能单独激活新手法。 */
export function matchTechniques(style: WritingStyle, mode: WritingMode, context: TechniqueMatchContext) {
  const structured = typeof context !== "string";
  const primary = (structured ? context.primary : context).slice(-1800).toLowerCase();
  const secondary = structured ? (context.secondary ?? "").slice(-1200).toLowerCase() : "";
  const result: Array<{ score: number; method: Technique }> = [];
  for (const method of style.techniques) {
    if (mode === "short" && method.scope !== "short") continue;
    if (method.scope !== "both" && method.scope !== "dialogue" && method.scope !== mode &&
      !(method.scope === "narrative" && mode !== "short")) continue;
    const keys = new Set([method.when, ...method.cues].map(key => key.toLowerCase()));
    let primaryScore = 0;
    let secondaryScore = 0;
    for (const key of keys) {
      const pos = primary.lastIndexOf(key);
      if (pos >= 0) primaryScore += Math.min(5, key.length) * (pos > primary.length - 250 ? 3 : 1);
      if (secondary) {
        const prevPos = secondary.lastIndexOf(key);
        if (prevPos >= 0) secondaryScore += Math.min(5, key.length);
      }
    }
    if (primaryScore > 0) result.push({ method, score: primaryScore + Math.min(primaryScore, Math.floor(secondaryScore * 0.5)) });
  }
  return result.sort((a, b) => b.score - a.score).slice(0, mode === "story" ? 2 : 1).map(r => r.method);
}

export function writingGuide(selection: WritingSelection | undefined, mode: WritingMode, context: TechniqueMatchContext,
  { includeSceneExample = true, includeSceneHint = true, includeTechniqueSample = true }: {
    includeSceneExample?: boolean; includeSceneHint?: boolean; includeTechniqueSample?: boolean;
  } = {}) {
  if (!selection) return undefined;
  const { card, extra } = selection;
  const priority = extra && "额外要求优先于文风和范例｜" + extra;
  const direction = writingDirection(card, mode);
  if (mode === "short") {
    const method = matchTechniques(card, mode, context).find(t => t.scope === "short");
    // 手机与现场纯台词共用节奏。例句只供预览，不用它替角色选立场、亲疏或称谓。
    return [
      "文风只决定表达。先按人物当下的口吻、关系和已知事实决定回应，能用一句就停。只发原话。",
      direction.guide && "措辞和节奏｜" + direction.guide,
      method && method.how,
      "无需刻意追问、打趣、解释理由或给建议。不得编造已有的经历、手头的事或对方的心思。",
      priority,
    ].filter(Boolean).join("\n");
  }
  const methods = matchTechniques(card, mode, context);
  const variant = methods.find(t => t.scope === mode && t.sample);
  const example = includeSceneExample && (variant?.sample || direction.example);
  const scene = mode === "scene";
  return [
    "文风只决定表达。人物性格、真实经历、当前关系、知情范围和输出格式优先。范例仅示意手法，不继承人物、物件、情节或关系。",
    card.core,
    card.dialogue && "对白写法｜" + card.dialogue,
    direction.guide && (scene ? "情景写法｜" : "故事写法｜") + direction.guide,
    card.avoid && "避免｜" + card.avoid,
    ...methods.map(t => t.when + "时，" + t.how + (includeTechniqueSample && !example && t.scope !== mode && t.sample ? " 另一个情境的示例「" + t.sample + "」" : "")),
    example && (scene ? "【现场示例 · 虚构的另一场对话】" : "【故事示例 · 无关的另一篇小说】"),
    example,
    example && "【回到本轮】只取上述写法，换用当前已有的处境。人称、篇幅和格式按本轮设置。",
    priority,
    scene && includeSceneHint && "先看她或他听完会怎么做。写清哪句话让动作变了，或哪个细节改变了一句台词的意思。能看见的变化写具体。提议、递出和伸手都停在本人这一侧，给对方留出选择。",
  ].filter(Boolean).join("\n");
}
