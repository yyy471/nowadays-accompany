import { reasoningLevels } from "./reasoning.js";
import { z } from "zod";
import { writingSelection } from "./writing-style.js";
import { importReference } from "./novel-events.js";
import { modelIdentity, type ModelChoice } from "./model-directory.js";
import { visualCatalog, visualEdit, type StoryVisual } from "./visual-library.js";
import { storedStoryPresets } from "./illustration-style.js";

/** 仅定义作品、阅读与发行的公共契约。服务地址、密钥及导演密档不属于该契约。 */
const name = z.string().trim().min(1).max(160);
const detail = z.string().trim().max(3000).default("");
const short = z.string().trim().max(360).default("");
export const storyId = z.uuid();
export const revision = z.int().min(0);
const model = modelIdentity;
export type StoryModel = z.infer<typeof model>;
export const artStyle = z.object({
  preset: z.enum(storedStoryPresets),
  detail: z.string().trim().max(600).optional(),
  suggested: z.boolean().optional(),
}).strict();
export type ArtStyle = z.infer<typeof artStyle>;
export const styleTrial = z.object({
  requestId: storyId,
  painter: model.required(),
  artStyle,
  description: z.string().trim().min(1).max(1200),
}).strict().refine(input => input.artStyle.preset !== "custom" || !!input.artStyle.detail, "请先填写自定义画风。");
export type StyleTrial = z.infer<typeof styleTrial>;
export const storyReasoningEffort = z.enum(["default", ...reasoningLevels]);
export type StoryReasoningEffort = z.infer<typeof storyReasoningEffort>;
/** 故事提示词统一输入预算（由 StoryModels.inputBudgetFor 注入，避免领域层循环依赖）。 */
export interface StoryBudget {
  maxInputTokens?: number;
  maxInputChars?: number;
  estimateTokens?: (text: string) => number;
}
export const storyOptions = z.object({
  writing: writingSelection.optional(),
  checkNovelFacts: z.boolean().optional(),
  writer: model.nullable().default(null),
  director: model.nullable().default(null),
  fallback: z.boolean().default(true),
  painter: model.nullable().default(null),
  // 旧作品只保存了共用开关。选过本部型号后，null 明确表示跟随执笔。
  visualDirector: model.required().nullable().optional(),
  useVisualDirector: z.boolean().optional(),
  drawing: z.enum(["manual", "places", "keyframes", "cinema"]).default("keyframes"),
  imageLimit: z.int().min(0).max(10000).nullable().default(null),
  pace: z.enum(["linger", "balanced", "brisk"]).default("balanced"),
  background: z.enum(["pause", "natural", "active"]).default("natural"),
  perspective: z.enum(["first", "second", "third"]).default("first"),
  /** 只下发用户明确选择的档位，旧作品的缺省值不补档。 */
  writeReasoningEffort: storyReasoningEffort.optional(),
  analysisReasoningEffort: storyReasoningEffort.optional(),
  // 独立导演只使用本身选定的档位，执笔兼任时使用执笔的规划档。
  directorReasoningEffort: storyReasoningEffort.optional(),
  visualReasoningEffort: storyReasoningEffort.optional(),
  style: detail,
  artStyle: artStyle.optional(),
  artReference: z.object({ asset: storyId, painter: model }).strict().optional(),
}).strict();
export type StoryOptions = z.infer<typeof storyOptions>;

export const frame = z.object({
  speaker: z.string().trim().max(160).default(""),
  // 不对用户原文做 trim。原句里的空格、动作标记和换行也属于作品。
  text: z.string().refine(v => !!v.trim(), "正文不能为空"),
});
export type StoryFrame = z.infer<typeof frame>;
export const characterLockedFields = ["identity", "appearance", "nature", "condition", "bond", "evidence"] as const;
export const characterLockedField = z.enum(characterLockedFields);
export type CharacterLockedField = z.infer<typeof characterLockedField>;

export const character = z.object({
  name, identity: detail, appearance: detail, nature: detail, condition: detail,
  bond: short, evidence: detail, present: z.boolean().default(true),
  locked: z.boolean().default(false),
  /** 阶段二 #7：字段级保护。未设置时沿用 locked 全卡锁定语义；非空时仅保护指定字段，其余动态字段继续随剧情演进。 */
  lockedFields: z.array(characterLockedField).max(characterLockedFields.length).optional(),
});
export type Character = z.infer<typeof character>;

export function isCharacterFieldLocked(
  person: Pick<Character, "locked" | "lockedFields">,
  field: CharacterLockedField,
): boolean {
  return person.locked || (person.lockedFields?.includes(field) ?? false);
}

export function hasCharacterProtection(person: Pick<Character, "locked" | "lockedFields">): boolean {
  return person.locked || (person.lockedFields?.length ?? 0) > 0;
}

export function normalizeLockedFields(
  fields: readonly CharacterLockedField[] | undefined,
): CharacterLockedField[] | undefined {
  if (!fields?.length) return undefined;
  const unique = [...new Set(fields)];
  return unique.length ? unique : undefined;
}

export function changedCharacterFields(
  before: Pick<Character, CharacterLockedField> | undefined,
  after: Pick<Character, CharacterLockedField>,
): CharacterLockedField[] {
  if (!before) return characterLockedFields.filter(field => !!after[field].trim());
  return characterLockedFields.filter(field => before[field] !== after[field]);
}

/** 保护元数据仅属用户所有，模型输出不得自行加锁或覆写受保护字段；企划修订/重构共用此合并规则。 */
export function mergeProtectedCharacter(old: Character | undefined, incoming: Character): Character {
  const clean: Character = { ...incoming, locked: false };
  delete clean.lockedFields;
  if (!old) return clean;
  if (old.locked) return old;
  if (!old.lockedFields?.length) return clean;
  const merged: Character = { ...clean, locked: false, lockedFields: [...old.lockedFields] };
  for (const field of old.lockedFields) merged[field] = old[field];
  return merged;
}

/** 编辑人物的输入契约：显式区分“未传锁字段（继承旧状态）”与“明确解锁/清空字段保护”。 */
export const characterEdit = character.omit({ locked: true, lockedFields: true }).extend({
  locked: z.boolean().optional(),
  lockedFields: z.array(characterLockedField).max(characterLockedFields.length).optional(),
});
export type CharacterEdit = z.infer<typeof characterEdit>;
export const article = z.object({
  title: name, category: short, text: z.string().trim().min(1).max(8000), locked: z.boolean().default(false),
  keywords: z.array(name).max(16).optional(),
  // null 表示尝试过资料核对但没有可定位的原文，普通原创作品省略。
  citation: z.object({ sourceId: storyId, offset: z.int().nonnegative(), length: z.int().min(6).max(80) }).nullish(),
});
export type Article = z.infer<typeof article>;

/** 只有生成时已有的出处能被沿用。改稿与手动重写后，旧版出处不替新规则背书。 */
export function revisedArticle(previous: Article | undefined, next: Article) {
  const result = { ...previous, ...next };
  if (previous?.citation !== undefined) result.citation = null;
  else delete result.citation;
  if (previous?.citation && previous.text === next.text && previous.title === next.title && previous.category === next.category) {
    result.citation = previous.citation;
  }
  return result;
}
export const consequence = z.object({ subject: name, detail: z.string().trim().min(1).max(1800) });
export type Consequence = z.infer<typeof consequence>;
export const storyWorld = z.object({
  clock: short, place: short, visual: detail, focus: detail, direction: z.string().trim().max(3000).optional(), party: detail, background: detail, summary: detail,
  people: z.array(character).max(500).default([]),
  lore: z.array(article).max(1000).default([]),
  facts: z.array(consequence).max(1000).default([]),
}).refine(s => new Set(s.people.map(p => p.name)).size === s.people.length, "人物名重复，请补充区分称呼")
  .refine(s => new Set(s.lore.map(p => p.title)).size === s.lore.length, "设定标题重复");
export type StoryWorld = z.infer<typeof storyWorld>;

export const titlePage = z.object({
  title: name, genre: name, premise: detail, motif: z.enum(["tide", "sky", "eclipse", "court"]).default("tide"),
  protagonist: z.string().trim().min(1).max(3000),
});
export type TitlePage = z.infer<typeof titlePage>;
const findings = z.array(z.string().trim().min(1).max(1200)).max(12);
export const supplement = z.object({
  lore: z.array(article.pick({ title: true, category: true, text: true, keywords: true })).max(12),
  people: z.array(character.pick({ name: true, identity: true, nature: true, appearance: true })).max(6),
});
export type Supplement = z.infer<typeof supplement>;
export const worldReview = supplement.extend({ findings });
export type WorldReview = z.infer<typeof worldReview>;
export const storyPlan = titlePage.extend({
  review: findings.optional(),
  suggestedStyle: z.string().trim().max(1200).optional(),
  volume: name, outline: detail, world: storyWorld, opening: z.array(frame).min(1).max(500),
});
export type StoryPlan = z.infer<typeof storyPlan>;

/** 仅在首稿填充空白偏好。进入可编辑草稿后就移除建议，玩家清空时不再恢复。 */
export function prepareFirstPlan(proposal: StoryPlan, options: StoryOptions) {
  const { suggestedStyle, ...plan } = proposal;
  return { plan, options: suggestedStyle && !options.style.trim() ? { ...options, style: suggestedStyle } : options };
}
const link = z.url({ protocol: /^https?$/u }).max(2048);
export const sourceDocument = z.object({
  id: storyId, title: name, work: z.string().max(100), url: link.optional(),
  content: z.string().trim().min(1).max(36000), images: z.array(z.object({ url: link, label: short })).max(12),
  retrieved: z.string().max(60),
}).strict();
export type SourceDocument = z.infer<typeof sourceDocument>;
export const storyResearch = z.object({
  online: z.boolean(), search: name.optional(), work: z.string().trim().max(80).optional(),
  sources: z.array(sourceDocument).max(12).refine(rows => new Set(rows.map(row => row.id)).size === rows.length), status: z.string().max(600).optional(),
}).strict();
export type StoryResearch = z.infer<typeof storyResearch>;
export const storyProject = z.object({
  novel: importReference.optional(),
  research: storyResearch.optional(),
  visuals: visualCatalog.optional(),
  idea: z.string().max(32000), options: storyOptions, plan: storyPlan.nullable(),
  // 旧稿只含 idea。对话和输入框停留在工作区，开演时不写进正文与角色记忆。
  dialogue: z.array(z.object({ user: z.string().trim().min(1).max(32000), reply: z.string().trim().min(1).max(12000) })).optional(),
  message: z.string().max(32000).optional(),
  proof: z.object({ asset: storyId, asCover: z.boolean() }).strict().optional(),
}).strict();
export type StoryProject = z.infer<typeof storyProject>;
export interface Discussion { reply: string; idea: string; artStyle?: ArtStyle; research?: StoryResearch }
export interface ProofPreview {
  width: number;
  height: number;
  quality: "high" | "medium" | "workflow";
  attachments: { id: string; label: string }[];
}
export interface ProjectProgress {
  research?: StoryResearch;
  stage?: string;
  title?: string;
  premise?: string;
  protagonist?: string;
  volume?: string;
  place?: string;
  articles?: number;
  characters?: number;
  categories?: string[];
  samples?: Array<{ kind: "world" | "cast"; title: string; group: string; excerpt: string }>;
}

export const bookmark = z.object({
  turnId: storyId, frame: revision, offset: revision, draft: z.string().max(32000),
  novel: z.boolean(), reveal: z.boolean(), speed: z.number().min(0.4).max(3),
}).strict();
export type Bookmark = z.infer<typeof bookmark>;

export interface StoryVolume {
  number: number;
  title: string;
  outline: string;
  chronicle: string;
  motif?: TitlePage["motif"];
  cover: string | null;
}
/** 画面记录只影响演出，不写回人物状态。分镜下标均从零开始。 */
export interface StageCut {
  frame: number;
  place?: string;
  people?: string[];
  environment?: boolean;
}
export interface ShotDisplay {
  kind: "environment" | "tableau" | "moment";
  through?: number;
  subjects?: string[];
}
export interface StoryTurn {
  advanceMinutes?: number;
  id: string;
  volume: number;
  sequence: number;
  /** 本轮以前最近一次外观或永久变化的起点。 */
  imageFrom?: number;
  /** 记录本轮画法，回画旧事不读取后来改过的画风。 */
  artStyle?: ArtStyle;
  /** 当前轮真正换景的首个分镜（含玩家原文，零起算）。 */
  arrival?: number;
  cuts?: StageCut[];
  frames: StoryFrame[];
  action: string;
  summary: string;
  focus: string;
  place: string;
  clock: string;
  people: string[];
  created: string;
}
export type TurnHeader = Omit<StoryTurn, "frames" | "action">;
export type ArtworkKind = "scene" | "cover" | "portrait";
export interface Artwork {
  id: string;
  kind: ArtworkKind;
  display?: ShotDisplay;
  sequence?: number;
  volume: number;
  turnId: string;
  frame: number;
  name: string;
  selected: boolean;
  created: string;
}
export interface StoryCard extends Pick<TitlePage, "title" | "genre" | "motif"> {
  /** 旧目录在下次同步作品时补齐，只使用无剧透的题记。 */
  premise?: string;
  id: string;
  revision: number;
  cover: string | null;
  needsRepair: boolean;
  volumeNumber?: number;
  painting?: boolean;
  finished: boolean;
}
export interface LibraryData {
  books: StoryCard[];
  project: { revision: number; draft: StoryProject | null; proofCosts?: StoryCosts };
  searches?: Array<{ resourceId: string; name: string }>;
  models: ModelChoice[];
}
/** 任务的请求上限和设置页的预算预览共用。未指定上限时至少留半个窗口给输入。 */
export function storyOutputTokens(purpose: StoryPurpose, limit?: number, context?: number) {
  const short = ["director", "visual-plan", "event", "fact-check", "ideas"].includes(purpose);
  const desired = short ? 2048 : purpose === "discuss" ? 4096 : 12288;
  return Math.min(desired, limit ?? (context ? Math.max(1, Math.floor(context / 2)) : Infinity));
}

export type StoryPurpose = "discuss" | "plan" | "world" | "cast" | "director" | "write" | "ideas" | "chronicle" | "visual-plan" | "proof" | "scene" | "portrait" | "cover" | "style" | "trial" | "extract" | "event" | "fact-check";
export interface StoryCosts {
  requests: number;
  images: number;
  automatic: number;
  input: number;
  output: number;
  actualUsd: number | null;
  estimatedUsd: number | null;
  unknown: number;
}
export interface StoryHead {
  basedOnNovel?: true;
  id: string;
  revision: number;
  page: TitlePage;
  world: StoryWorld;
  options: StoryOptions;
  volumes: StoryVolume[];
  finished: boolean;
  /** 事实更正后，之前的插画只在对应历史位置可见。 */
  validFrom: number;
  retired?: string[];
  visuals?: StoryVisual[];
  visualEpoch?: number;
}
/** 一轮包含玩家原话及全部分镜。游标是本卷已显示的边界序号，不包含边界自身。 */
export const storyPageSize = 12;
const pageQuery = z.object({
  before: z.coerce.number().int().positive().safe().optional(),
  limit: z.coerce.number().int().min(1).max(40).optional(),
  revision: z.coerce.number().int().min(0).safe().optional(),
});
export const volumeQuery = pageQuery.extend({ after: z.coerce.number().int().min(0).safe().optional() })
  .strict().refine(q => q.before === undefined || q.after === undefined);
export const threadQuery = pageQuery.extend({ person: z.string().trim().min(1).max(160).optional() }).strict();
// before 是已读边界。当前轮可能只看了一部分，由阅读器在可见分镜内另行匹配。
export const storySearchQuery = threadQuery.extend({
  before: z.number().int().positive().safe(), revision,
  volume: z.number().int().positive().safe().optional(),
  keyword: z.string().trim().max(100),
}).strict().refine(q => !!(q.keyword || q.person || q.volume));
export type StorySearchQuery = z.infer<typeof storySearchQuery>;
export interface StoryHit {
  id: string;
  sequence: number;
  volume: number;
  frame: number;
  speaker: string;
  excerpt: string;
}
export interface StorySearchPage { items: StoryHit[]; nextBefore: number | null }

export function storyExcerpt(text: string, keyword: string) {
  const start = Math.max(0, text.toLowerCase().indexOf(keyword.toLowerCase()) - 32);
  const end = start + 88 + keyword.length;
  return (start ? "…" : "") + text.slice(start, end) + (text.length > end ? "…" : "");
}
export type VolumeQuery = z.infer<typeof volumeQuery>;
export type ThreadQuery = z.infer<typeof threadQuery>;
export interface StoryPage {
  items: StoryTurn[];
  nextBefore: number | null;
  nextAfter: number | null;
}
export interface ThreadPage {
  items: TurnHeader[];
  nextBefore: number | null;
}
export interface StoryDetail extends StoryHead, Pick<StoryPage, "nextBefore" | "nextAfter"> {
  elapsedMinutes?: number;
  sources?: SourceDocument[];
  progress: Bookmark;
  previousWorld?: StoryWorld;
  turns: StoryTurn[];
  artwork: Artwork[];
  costs: StoryCosts;
  interrupted: boolean;
  awaitingChoice?: boolean;
  painting: number;
  imageError: string | null;
  changes: Array<{ seq: number; label: string; previous: string; next: string }>;
}
export const storyEdit = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rename"), title: name }),
  z.object({ kind: z.literal("settings"), options: storyOptions, referenceData: z.string().max(12_000_000).optional() }),
  z.object({ kind: z.literal("person"), person: characterEdit }),
  z.object({ kind: z.literal("supplement"), changes: supplement }),
  z.object({ kind: z.literal("lore"), article }),
  z.object({ kind: z.literal("fact"), subject: name, detail }),
  z.object({ kind: z.literal("focus"), focus: z.string().trim().min(1).max(3000) }),
  z.object({ kind: z.literal("cover"), asset: storyId.nullable(), motif: titlePage.shape.motif.optional() }),
  z.object({ kind: z.literal("portrait"), asset: storyId }),
  z.object({ kind: z.literal("delete-artwork"), asset: storyId }),
  z.object({ kind: z.literal("visual"), edit: visualEdit }),
  z.object({ kind: z.literal("volume"), chronicle: z.string().trim().min(1).max(16000),
    title: name, outline: detail }),
  z.object({ kind: z.literal("finish"), chronicle: z.string().trim().min(1).max(16000) }),
  z.object({ kind: z.literal("resume") }),
  z.object({ kind: z.literal("undo") }),
]);
export type StoryEdit = z.infer<typeof storyEdit>;
export const turnInput = z.object({
  advanceMinutes: z.int().positive().max(5256000).optional(),
  revision, requestId: storyId, kind: z.enum(["continue", "speak", "rewrite"]),
  text: z.string().max(32000).default(""),
  anchor: bookmark.pick({ turnId: true, frame: true, offset: true }).optional(),
}).strict().refine(v => v.kind === "speak" ? !!v.text.trim() : !v.text, "请单独发送接管内容");
export type TurnInput = z.infer<typeof turnInput>;
export const paintInput = z.object({
  revision, requestId: storyId, kind: z.enum(["scene", "cover", "portrait"]),
  turnId: storyId, frame: revision, name: short, direction: detail, base: storyId.optional(),
}).strict();
export type PaintInput = z.infer<typeof paintInput>;

export type StoryEvent =
  | { type: "frame"; frame: StoryFrame; turnId: string }
  | { type: "notice"; message: string }
  | { type: "published"; story: StoryDetail }
  | { type: "error"; code: string; message: string };
