import { createHash, randomUUID } from "node:crypto";
import { visualInfo, visualSet } from "./visual-library.js";
import { sceneBackgroundCategorySchema } from "./scene-background.js";
import { z } from "zod";
import { AppError } from "./errors.js";

export const WORLDBOOK_BOOKS_MAX = 16;
export const WORLDBOOK_TITLE_MAX = 80;
export const WORLDBOOK_KEYWORDS_MAX = 16;
export const WORLDBOOK_KEYWORD_MAX = 64;
export const WORLDBOOK_CONTENT_MAX = 1800;
export const WORLDBOOK_TURN_ENTRY_LIMIT = 6;
export const WORLDBOOK_TURN_CHAR_LIMIT = 4000;
export const WORLDBOOK_LOOKUP_RESERVE_ENTRIES = 1;
export const WORLDBOOK_LOOKUP_RESERVE_CHARS = 300;
export const WORLDBOOK_LOOKUP_QUERY_LIMIT = 240;
export const WORLDBOOK_LOOKUP_TOOL = "worldbook_lookup";
export const WORLDBOOK_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const WORLDBOOK_BOOK_IMAGE_MAX_CHARS = 8 * 1024 * 1024;
const WORLDBOOK_ROLE_IMAGE_MAX_CHARS = 16 * 1024 * 1024;

const text = (limit: number) => z.string().trim().min(1).max(limit);
const imageMediaType = z.enum(["image/png", "image/jpeg", "image/webp"]);
export const worldbookImageIdSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export const worldbookImageSchema = z.object({
  mediaType: imageMediaType,
  data: z.string().min(1).max(4 * Math.ceil(WORLDBOOK_IMAGE_MAX_BYTES / 3)),
}).strict().refine(({ mediaType, data }) => {
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || bytes.length > WORLDBOOK_IMAGE_MAX_BYTES || bytes.toString("base64") !== data) return false;
  if (mediaType === "image/png") return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (mediaType === "image/jpeg") return bytes.subarray(0, 2).toString("hex") === "ffd8";
  return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}, "图片格式或大小不符合要求");
export type WorldbookImage = z.infer<typeof worldbookImageSchema>;
export const worldbookImageReferenceSchema = z.object({ mediaType: imageMediaType, imageId: worldbookImageIdSchema }).strict();
const placeSchema = z.object({
  aliases: z.array(text(WORLDBOOK_KEYWORD_MAX)).max(WORLDBOOK_KEYWORDS_MAX).optional(),
  category: sceneBackgroundCategorySchema.optional(),
  image: worldbookImageSchema.optional(),
}).strict();
const runtimePlaceSchema = placeSchema.extend({ image: worldbookImageReferenceSchema.optional() });
const turnCount = z.number().int().min(0).max(10_000);
const terms = z.array(text(WORLDBOOK_KEYWORD_MAX)).max(WORLDBOOK_KEYWORDS_MAX);
export const worldbookActivationPolicySchema = z.object({
  stickyTurns: turnCount.optional(), cooldownTurns: turnCount.optional(), delayTurns: turnCount.optional(),
  constant: z.boolean().optional(), useRegex: z.boolean().optional(),
  requireAny: terms.optional(), excludeAll: terms.optional(),
  requireAll: terms.optional(), excludeAny: terms.optional(),
  matchMode: z.enum(["substring","token","exact"]).optional(),
  recursion: z.enum(["disabled","bounded"]).optional(),
}).strict();
export type WorldbookActivationPolicy = z.infer<typeof worldbookActivationPolicySchema>;

const entryFields = z.object({
  id: text(96),
  title: text(WORLDBOOK_TITLE_MAX),
  keywords: terms,
  authorPriority: z.number().finite().optional(),
  aliases: terms.optional(),
  semanticPolicy: z.enum(["off","aliases","bounded_semantic"]).optional(),
  triggerMode: z.enum(["keyword","constant"]).optional(),
  constant: z.boolean().optional(),
  content: text(WORLDBOOK_CONTENT_MAX),
  enabled: z.boolean(),
  visibility: z.enum(["known", "author_only"]),
  activation: worldbookActivationPolicySchema.optional(),
  mobileVisibility: z.enum(["disabled", "direct", "directAndLive", "approvedRoom"]).optional(),
  channels: z.array(z.enum(["scene","phone"])).min(1).max(2).optional(),
}).strict();
function isConstant(entry: { triggerMode?: unknown; constant?: unknown; activation?: unknown }) {
  return entry.triggerMode === "constant" || (entry.triggerMode === undefined &&
    (entry.constant === true || asRecord(entry.activation)?.constant === true));
}
const hasTrigger = (e: z.infer<typeof entryFields>) => e.keywords.length > 0 || isConstant(e);
const entrySchema = entryFields.extend({ place: placeSchema.optional(),
  visuals: visualSet(visualInfo.extend({ image: worldbookImageSchema })).optional() }).refine(hasTrigger, "非常驻条目须有关键词");
const runtimeEntrySchema = entryFields.extend({ place: runtimePlaceSchema.optional(),
  visuals: visualSet(visualInfo.extend({ image: worldbookImageReferenceSchema })).optional() }).refine(hasTrigger, "非常驻条目须有关键词");
const bookFields = z.object({
  id: text(96),
  name: text(WORLDBOOK_TITLE_MAX),
  enabled: z.boolean(),
}).strict();
const uniqueEntries = (book: { entries: { id: string }[] }) => new Set(book.entries.map(entry => entry.id)).size === book.entries.length;
const uniqueBooks = (books: { id: string }[]) => new Set(books.map(book => book.id)).size === books.length;
const bookImageChars = (book: { entries: z.infer<typeof entrySchema>[] }) =>
  book.entries.reduce((total, entry) => total + (entry.place?.image?.data.length ?? 0)
    + (entry.visuals?.reduce((sum, v) => sum + v.image.data.length, 0) ?? 0), 0);
const bookSchema = bookFields.extend({ entries: z.array(entrySchema) })
  .refine(uniqueEntries, "同一本世界书内的条目 ID 须唯一")
  .refine(book => bookImageChars(book) <= WORLDBOOK_BOOK_IMAGE_MAX_CHARS, "单本世界书配图总量超限");
const runtimeBookSchema = bookFields.extend({ entries: z.array(runtimeEntrySchema) })
  .refine(uniqueEntries, "同一本世界书内的条目 ID 须唯一");

export const worldbooksSchema = z.array(bookSchema).max(WORLDBOOK_BOOKS_MAX)
  .refine(uniqueBooks, "世界书 ID 须唯一")
  .refine(books => books.reduce((total, book) => total + bookImageChars(book), 0) <= WORLDBOOK_ROLE_IMAGE_MAX_CHARS,
    "角色世界书配图总量超限");
export const worldbookRuntimeSchema = z.array(runtimeBookSchema).max(WORLDBOOK_BOOKS_MAX)
  .refine(uniqueBooks, "世界书 ID 须唯一");
export const putWorldbooksSchema = z.object({
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  books: worldbooksSchema,
}).strict();
export const parseWorldbookImportBodySchema = z.object({
  fileName: z.string().trim().max(260).optional(),
  data: z.unknown(),
}).strict();
export type Worldbook = z.infer<typeof bookSchema>;
export interface WorldbookSnapshot { revision: number; books: Worldbook[] }
export type WorldbookRuntime = z.infer<typeof runtimeBookSchema>;
export interface WorldbookRuntimeSnapshot { revision: number; books: WorldbookRuntime[] }
export type MatchableWorldbookSnapshot = Pick<WorldbookSnapshot, "revision"> & {
  books: Array<Pick<Worldbook, "id" | "name" | "enabled"> & {
    /** 仅房间合成视图有异库来源，使用与激活回执保留其真实修订。 */
    sourceRevision?: number;
    entries: z.infer<typeof entryFields>[];
  }>;
};
export interface WorldbookMatch {
  revision: number;
  bookId: string;
  entryId: string;
  title: string;
  content: string;
  messageIds: string[];
  /** 递归命中仅在其父条目确实进入本次提示时可见。 */
  parentKey?: string;
  core?: boolean;
  association?: "alias" | "synonym";
}
export type WorldbookSelection = Omit<WorldbookMatch, "content" | "title"> & {
  status: "included" | "budget_omitted";
  reason?: "CORE_BUDGET_OMITTED";
  /** 在当前执行内计入预算的字符数，不写入历史使用记录。 */
  entryChars?: number;
};
export const WORLDBOOK_CONTEXT_HEADING = "已知世界设定，只在合适时自然使用。原文明确的事实可以肯定地说，亲历需有经历作依据。未交代的具体规则、物件状态和他人经历保持未知，有理由推测时说出不确定。可以运用日常常识、演绎自己此刻的言行。";

export function worldbookEntryKey(entry: Pick<WorldbookMatch, "revision" | "bookId" | "entryId">): string {
  return JSON.stringify([entry.revision, entry.bookId, entry.entryId]);
}

export function worldbookResultEntry({ revision, bookId, entryId, title, content }: WorldbookMatch) {
  return { revision, bookId, entryId, title, content };
}

export function worldbookEntryCost(match: WorldbookMatch): number {
  return JSON.stringify(worldbookResultEntry(match)).length + 1;
}

export function* matchableWorldbookEntries(snapshot: MatchableWorldbookSnapshot): IterableIterator<WorldbookMatch & Pick<z.infer<typeof entryFields>, "keywords" | "authorPriority" | "semanticPolicy" | "aliases" | "activation">> {
  for (const book of snapshot.books) {
    if (!book.enabled) continue;
    for (const entry of book.entries) {
      if (!entry.enabled || entry.visibility !== "known") continue;
      yield {
        revision: book.sourceRevision ?? snapshot.revision, bookId: book.id, entryId: entry.id,
        title: entry.title, content: entry.content, messageIds: [],
        keywords: entry.keywords, authorPriority: entry.authorPriority, aliases: entry.aliases,
        semanticPolicy: entry.semanticPolicy,
        ...(isConstant(entry) ? { activation: { ...entry.activation, constant:true } } :
          entry.activation && { activation: { ...entry.activation, constant: false } }),
      };
    }
  }
}
export interface WorldbookImportNoticeItem {
  title: string;
  reason: string;
}
export interface WorldbookDisabledByRuleItem {
  entryId: string;
  title: string;
  reasons: string[];
}
export interface WorldbookImportResult {
  book: Worldbook | null;
  importedCount: number;
  disabledByRuleCount: number;
  disabledByRuleDetails: WorldbookDisabledByRuleItem[];
  adjustedDetails: WorldbookImportNoticeItem[];
  skippedDetails: WorldbookImportNoticeItem[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 按 UTF-16 安全截断标签字段，避免拆断代理对。设定正文绝不调用此函数。 */
function clipUtf16(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  let end = maxLength;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return trimmed.slice(0, end).trim();
}

function extractRawKeywords(value: unknown): string[] {
  const items = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? value.split(/[,，\n]/u)
      : [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const keyword = item.trim();
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    deduped.push(keyword);
  }
  return deduped;
}

function resolveDisplayTitle(entry: Record<string, unknown>, fallbackKeyword: string | undefined, index: number): string {
  for (const raw of [entry.title, entry.comment, entry.name, entry.memo]) {
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  if (fallbackKeyword?.trim()) return fallbackKeyword.trim();
  return `未命名条目 ${index + 1}`;
}

/** 仅允许平坦备选、字符类和单个重复。单次输入及每次检索总扫描量另外封顶。 */
export function boundedWorldbookRegex(raw:string) {
  if (!raw || raw.length > WORLDBOOK_KEYWORD_MAX) return;
  const literal = /^\/(.+)\/([iu]*)$/u.exec(raw);
  if (raw.startsWith("/") && !literal) return;
  const body = literal?.[1] ?? raw;
  const flags = literal ? literal[2]! : "iu";
  const plain = body.replace(/\\[dswDSWbB.*+?^$|{}[\]\\/()-]|\[(?:\\.|[^\]\\])+\]/gu,"x");
  if (/[()\\]/u.test(plain) || plain.split("|").length>8 || /(^|\|)(\||$)/u.test(plain)) return;
  const repeat = plain.match(/[?*+]|\{\d{1,2}(?:,\d{1,2})?\}/gu) ?? [];
  if (repeat.length>1 || repeat.some(item=>item.match(/\d+/gu)?.some(n=>Number(n)>32))) return;
  if (/[{}]/u.test(plain.replace(/\{\d{1,2}(?:,\d{1,2})?\}/gu,""))) return;
  try {
    // 单个未锚定的长重复也可能在每个起点重新扫描。超出子集时禁用，避免改变作者语义。
    if (repeat.some(item=>item==="*" || item==="+")) return;
    const pattern = new RegExp(body, flags);
    if (!pattern.test("")) return pattern;
  } catch { /* 非法模式只保留诊断，不能回落成字面命中。 */ }
}

function normalizeBookEntries(
  rawEntries: readonly unknown[],
  options: {
    defaultVisibility: "known" | "author_only";
    deterministicId: boolean;
    requireKeysArray: boolean;
  },
): {
  entries: Worldbook["entries"];
  disabledByRuleDetails: WorldbookDisabledByRuleItem[];
  adjustedDetails: WorldbookImportNoticeItem[];
  skippedDetails: WorldbookImportNoticeItem[];
} {
  const entries: Worldbook["entries"] = [];
  const disabledByRuleDetails: WorldbookDisabledByRuleItem[] = [];
  const adjustedDetails: WorldbookImportNoticeItem[] = [];
  const skippedDetails: WorldbookImportNoticeItem[] = [];
  const seen = new Set<string>();
  let imageChars = 0;

  for (const [index, item] of rawEntries.entries()) {
    const entry = asRecord(item);
    if (!entry) {
      if (!options.requireKeysArray) {
        skippedDetails.push({ title: `条目 ${index + 1}`, reason: "条目结构不是有效的 JSON 对象" });
      }
      continue;
    }
    const constant = isConstant(entry);
    if (!constant && options.requireKeysArray && !Array.isArray(entry.keys)) continue;

    const rawKeywordsSource = entry.keywords ?? entry.keys ?? entry.key;
    // 正则的量词和字符类可能含有逗号，单个表达式不能按关键词列表拆分。
    const rawKeywords = extractRawKeywords(entry.use_regex===true && typeof rawKeywordsSource==="string"
      ? [rawKeywordsSource] : rawKeywordsSource);
    const displayTitle = clipUtf16(resolveDisplayTitle(entry, rawKeywords[0], index), WORLDBOOK_TITLE_MAX);
    const validKeywords = rawKeywords.filter(key => key.length <= WORLDBOOK_KEYWORD_MAX);
    const droppedOverlong = rawKeywords.length - validKeywords.length;
    if (validKeywords.length === 0 && !constant) {
      if (!options.requireKeysArray) {
        skippedDetails.push({
          title: displayTitle,
          reason: droppedOverlong > 0
            ? `关键词长度均超过 ${WORLDBOOK_KEYWORD_MAX} 字符`
            : "缺少有效关键词",
        });
      }
      continue;
    }

    const keywords = options.requireKeysArray
      ? validKeywords
      : validKeywords.slice(0, WORLDBOOK_KEYWORDS_MAX);
    if (!options.requireKeysArray && (droppedOverlong > 0 || validKeywords.length > WORLDBOOK_KEYWORDS_MAX)) {
      const notes: string[] = [];
      if (droppedOverlong > 0) notes.push(`${droppedOverlong} 个超长关键词（>${WORLDBOOK_KEYWORD_MAX} 字）已忽略`);
      if (validKeywords.length > WORLDBOOK_KEYWORDS_MAX) notes.push(`关键词超过 ${WORLDBOOK_KEYWORDS_MAX} 个，已保留前 ${WORLDBOOK_KEYWORDS_MAX} 个`);
      adjustedDetails.push({ title: displayTitle, reason: notes.join("；") });
    }

    const content = typeof entry.content === "string" ? entry.content.trim() : "";
    if (!content) {
      if (!options.requireKeysArray) skippedDetails.push({ title: displayTitle, reason: "设定正文为空" });
      continue;
    }
    if (content.length > WORLDBOOK_CONTENT_MAX) {
      if (!options.requireKeysArray) {
        skippedDetails.push({
          title: displayTitle,
          reason: `正文 ${content.length} 字，超过 ${WORLDBOOK_CONTENT_MAX} 字上限（不截断正文）`,
        });
      }
      continue;
    }

    const ruleReasons: string[] = [];
    const policy = { ...asRecord(entry.activation) };
    if (entry.use_regex === true) policy.useRegex = true;
    if (entry.selective === true) {
      const secondary = extractRawKeywords(entry.secondary_keys ?? entry.secondaryKeys ?? entry.keysecondary ?? entry.keySecondary);
      const logic = entry.selectiveLogic ?? entry.selective_logic ?? 0;
      const modes:Record<string,string> = { "0":"requireAny", "1":"excludeAll", "2":"excludeAny", "3":"requireAll",
        any:"requireAny", all:"requireAll", exclude:"excludeAny", and_any:"requireAny", and_all:"requireAll",
        not_any:"excludeAny", not_all:"excludeAll" };
      const key = String(logic).toLowerCase();
      if (!secondary.length || !terms.safeParse(secondary).success || !Object.hasOwn(modes,key) || !keywords.length)
        ruleReasons.push("选择条件(selective)缺少有效主词、辅助词或逻辑");
      else policy[modes[key]!] = secondary;
    }
    if (policy.useRegex && (droppedOverlong || !keywords.length || rawKeywords.length>WORLDBOOK_KEYWORDS_MAX ||
      keywords.some(k=>!boundedWorldbookRegex(k)))) ruleReasons.push("正则(use_regex)超出安全子集");
    const rawEnabled = entry.enabled !== false && entry.disable !== true && entry.disabled !== true;
    const enabled = rawEnabled && ruleReasons.length === 0;
    const visibility: "known" | "author_only" = entry.visibility === "known"
      ? "known"
      : entry.visibility === "author_only"
        ? "author_only"
        : options.defaultVisibility;

    let baseId: string;
    if (options.deterministicId) {
      const identity = typeof entry.id === "string" || Number.isSafeInteger(entry.id)
        ? JSON.stringify(["id", entry.id]) : JSON.stringify(["keys", entry.name, entry.keys]);
      baseId = "card-entry-" + createHash("sha256").update(identity).digest("hex").slice(0, 24);
    } else {
      const rawId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
      baseId = rawId && rawId.length <= 96 ? rawId : `wb-entry-${randomUUID()}`;
    }

    const candidate = entryFields.safeParse({
      id: baseId,
      title: displayTitle,
      keywords,
      content,
      enabled,
      visibility,
      ...(constant && {constant:true}),
      ...Object.fromEntries(["authorPriority","aliases","semanticPolicy","triggerMode"]
        .filter(key => entry[key] !== undefined).map(key => [key, entry[key]])),
      ...(Object.keys(policy).length && {activation:policy}),
      ...(entry.channels !== undefined && {channels:entry.channels}),
    });
    if (!candidate.success) {
      if (!options.requireKeysArray) {
        skippedDetails.push({ title: displayTitle, reason: "条目字段不符合格式约束" });
      }
      continue;
    }

    let uniqueId = baseId;
    if (seen.has(uniqueId)) {
      if (options.deterministicId) {
        for (let suffix = 2; seen.has(uniqueId); suffix++) uniqueId = `${baseId}-${suffix}`;
      } else {
        uniqueId = `wb-entry-${randomUUID()}`;
      }
    }
    seen.add(uniqueId);
    const place = placeSchema.safeParse(entry.place);
    if (entry.place !== undefined && !place.success && !options.requireKeysArray) {
      adjustedDetails.push({ title: displayTitle, reason: "地点信息不符合格式约束，已保留文字设定" });
    }
    if (place.success && place.data.image) {
      imageChars += place.data.image.data.length;
      if (imageChars > WORLDBOOK_BOOK_IMAGE_MAX_CHARS) {
        throw new AppError(400, "WORLDBOOK_IMAGE_LIMIT", "单本世界书配图总量超限");
      }
    }
    const visuals = entrySchema.shape.visuals.safeParse(options.requireKeysArray ? undefined : entry.visuals);
    if (!visuals.success) throw new AppError(400, "WORLDBOOK_VISUAL_INVALID", "关联图片或版本信息无效。");
    imageChars += visuals.data?.reduce((sum, v) => sum + v.image.data.length, 0) ?? 0;
    if (imageChars > WORLDBOOK_BOOK_IMAGE_MAX_CHARS) throw new AppError(400, "WORLDBOOK_IMAGE_LIMIT", "单本世界书配图总量超限");
    entries.push({ ...candidate.data, id: uniqueId, ...(place.success ? { place: place.data } : {}),
      ...(visuals.data?.length && { visuals: visuals.data.map(v => ({ ...v, permission: "display" as const })) }) });
    if (rawEnabled && ruleReasons.length > 0) {
      disabledByRuleDetails.push({ entryId: uniqueId, title: displayTitle, reasons: ruleReasons });
    }
  }

  return { entries, disabledByRuleDetails, adjustedDetails, skippedDetails };
}

/** 兼容卡片内嵌的字符书。缺少角色知情标记的材料先保存在作者区，原卡完整保留。 */
export function embeddedWorldbook(value: unknown): Worldbook | undefined {
  const source = asRecord(value);
  if (!source || !Array.isArray(source.entries)) return undefined;
  const { entries } = normalizeBookEntries(source.entries, {
    defaultVisibility: "author_only",
    deterministicId: true,
    requireKeysArray: true,
  });
  if (!entries.length) return undefined;
  const name = text(WORLDBOOK_TITLE_MAX).safeParse(source.name);
  return { id: "card-worldbook", name: name.success ? name.data : "角色卡世界书", enabled: source.enabled !== false, entries };
}

function collectDictEntries(record: Record<string, unknown>): unknown[] | null {
  const keys = Object.keys(record);
  if (keys.length === 0) return [];
  const sortedKeys = [...keys].sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    if (Number.isFinite(na)) return -1;
    if (Number.isFinite(nb)) return 1;
    return 0;
  });
  const values = sortedKeys.map(key => record[key]);
  // 对象字典模式下各条目应当至少是一个非空记录，避免误把普通键值配置当世界书。
  if (!values.some(value => asRecord(value) !== undefined)) return null;
  return values;
}

function unwrapImportedSource(data: unknown, fileName?: string | undefined): {
  rawEntries: unknown[];
  name: string;
  enabled: boolean;
} {
  const baseFileName = (fileName ?? "").replace(/\.json$/iu, "").trim();
  const rootRecord = asRecord(data);

  if (rootRecord) {
    if (Array.isArray(rootRecord.books)) {
      if (rootRecord.books.length === 0) {
        throw new AppError(
          400,
          "WORLDBOOK_IMPORT_EMPTY",
          "文件中的世界书列表为空，没有可导入的世界书。",
        );
      }
      if (rootRecord.books.length > 1) {
        throw new AppError(
          400,
          "WORLDBOOK_IMPORT_MULTI_BOOK",
          "检测到包含多本世界书的文件，当前支持按单本世界书 JSON 导入。",
        );
      }
      return unwrapImportedSource(rootRecord.books[0], fileName);
    }

    const wrappedBook = asRecord(rootRecord.book);
    if (wrappedBook) {
      return unwrapImportedSource(wrappedBook, fileName);
    }

    const nestedData = asRecord(rootRecord.data);
    const embeddedBook = asRecord(nestedData?.character_book) ?? asRecord(rootRecord.character_book);
    if (embeddedBook) {
      const cardNameRaw = typeof nestedData?.name === "string"
        ? nestedData.name.trim()
        : typeof rootRecord.name === "string"
          ? rootRecord.name.trim()
          : "";
      const cardBookName = typeof embeddedBook.name === "string" && embeddedBook.name.trim()
        ? embeddedBook.name.trim()
        : cardNameRaw
          ? `${cardNameRaw}的世界书`
          : baseFileName || "角色卡世界书";
      const embeddedEntries = Array.isArray(embeddedBook.entries)
        ? embeddedBook.entries
        : asRecord(embeddedBook.entries)
          ? collectDictEntries(embeddedBook.entries as Record<string, unknown>)
          : null;
      if (embeddedEntries) {
        return {
          rawEntries: embeddedEntries,
          name: clipUtf16(cardBookName, WORLDBOOK_TITLE_MAX) || "角色卡世界书",
          enabled: embeddedBook.enabled === false ? false : true,
        };
      }
    }

    if (Array.isArray(rootRecord.entries)) {
      const explicitName = typeof rootRecord.name === "string" && rootRecord.name.trim()
        ? rootRecord.name.trim()
        : baseFileName || "导入的世界书";
      return {
        rawEntries: rootRecord.entries,
        name: clipUtf16(explicitName, WORLDBOOK_TITLE_MAX) || "导入的世界书",
        enabled: rootRecord.enabled === false ? false : true,
      };
    }

    const dictRecord = asRecord(rootRecord.entries);
    if (dictRecord) {
      const collected = collectDictEntries(dictRecord);
      if (collected) {
        const explicitName = typeof rootRecord.name === "string" && rootRecord.name.trim()
          ? rootRecord.name.trim()
          : baseFileName || "导入的世界书";
        return {
          rawEntries: collected,
          name: clipUtf16(explicitName, WORLDBOOK_TITLE_MAX) || "导入的世界书",
          enabled: rootRecord.enabled === false ? false : true,
        };
      }
    }
  } else if (Array.isArray(data)) {
    const looksLikeEntries = data.length === 0 || data.some(item => {
      const record = asRecord(item);
      return Boolean(record && ("content" in record || "keywords" in record || "keys" in record || "key" in record));
    });
    if (looksLikeEntries) {
      return {
        rawEntries: data,
        name: clipUtf16(baseFileName || "导入的世界书", WORLDBOOK_TITLE_MAX) || "导入的世界书",
        enabled: true,
      };
    }
  }

  throw new AppError(
    400,
    "WORLDBOOK_IMPORT_UNRECOGNIZED",
    "未识别到世界书数据（请检查是否为世界书 JSON 或包含 character_book 的角色卡）。",
  );
}

/**
 * 解析独立导入的世界书 JSON（DL-227）：
 * 兼容 SillyTavern 字典/数组、含 character_book 的角色卡及 Nowadays 导出格式；
 * 主动导入的未标注条目默认归入角色知道，常驻/正则/选择条件保留并默认停用，超长正文跳过不截断。
 */
export function parseImportedWorldbook(input: { fileName?: string | undefined; data: unknown }): WorldbookImportResult {
  const { rawEntries, name, enabled } = unwrapImportedSource(input.data, input.fileName);
  const { entries, disabledByRuleDetails, adjustedDetails, skippedDetails } = normalizeBookEntries(rawEntries, {
    defaultVisibility: "known",
    deterministicId: false,
    requireKeysArray: false,
  });

  if (rawEntries.length > 0 && entries.length === 0) {
    return {
      book: null,
      importedCount: 0,
      disabledByRuleCount: 0,
      disabledByRuleDetails: [],
      adjustedDetails,
      skippedDetails,
    };
  }

  return {
    book: {
      id: `wb-book-${randomUUID()}`,
      name,
      enabled,
      entries,
    },
    importedCount: entries.length,
    disabledByRuleCount: disabledByRuleDetails.length,
    disabledByRuleDetails,
    adjustedDetails,
    skippedDetails,
  };
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
const asciiWord = (value: string | undefined) => value !== undefined && /^[a-z0-9_]$/.test(value);

function containsKeyword(value: string, keyword: string): boolean {
  let offset = value.indexOf(keyword);
  while (offset >= 0) {
    const end = offset + keyword.length;
    if (!(asciiWord(keyword[0]) && asciiWord(value[offset - 1])) &&
        !(asciiWord(keyword.at(-1)) && asciiWord(value[end]))) return true;
    offset = value.indexOf(keyword, offset + 1);
  }
  return false;
}

// 旧书沿用 ASCII 词边界。中文词元按分词边界拼接，允许一个专名由多个词元构成。
function matcher(raw: string) {
  const text = normalize(raw);
  let boundaries: Set<number> | undefined;
  return (key: string, mode: WorldbookActivationPolicy["matchMode"]) => {
    if (mode === "exact") return text.trim() === key;
    if (mode === "substring") return text.includes(key);
    if (mode !== "token") return containsKeyword(text,key);
    if (!text.includes(key)) return false;
    if (!boundaries) {
      boundaries = new Set([text.length]);
      for (const part of new Intl.Segmenter("zh",{granularity:"word"}).segment(text)) boundaries.add(part.index);
    }
    for (let i=text.indexOf(key); i>=0; i=text.indexOf(key,i+1))
      if (boundaries.has(i) && boundaries.has(i+key.length)) return true;
    return false;
  };
}

export type WorldbookSource = {
  id?: string; text: string; historical?: boolean; priority?: number;
  /** 已确认的环境可以提示地点，不能代替本轮发言满足额外的触发条件。 */
  contextOnly?: boolean;
};
export interface WorldbookActivationState {
  lastMatchedTurn: number | null;
  lastInjectedTurn: number | null;
  stickyUntilTurn: number | null;
  cooldownUntilTurn: number | null;
  delayUntilTurn: number | null;
  activatedCount: number;
}

export interface WorldbookActivationContext {
  associationUsed?: boolean;
  channel: "scene" | "phone";
  turn: number;
  states: ReadonlyMap<string,WorldbookActivationState>;
}

export function matchWorldbooks(snapshot: MatchableWorldbookSnapshot, sources: WorldbookSource[],
  context?: WorldbookActivationContext): WorldbookMatch[] {
  return prepareWorldbooks(snapshot,sources,context).matches;
}

/** 只计划，不在组提示时写状态。直聊、群聊及查证共用已过渠道、权限与条件检查的视图。 */
export function prepareWorldbooks(snapshot: MatchableWorldbookSnapshot, sources: WorldbookSource[],
  context: WorldbookActivationContext = {channel:"scene",turn:1,states:new Map()}) {
  const {turn,states,channel} = context;
  const tests = sources.filter(s => !s.historical).map(s => ({ test: matcher(s.text), contextOnly: s.contextOnly }));
  const policies = new Map<string,WorldbookActivationPolicy>();
  const blocked = new Set<string>();
  const filtered = { revision:snapshot.revision, books:snapshot.books.filter(b => b.enabled).map(book => ({
    ...book, entries:book.entries.filter(entry => {
      if (!entry.enabled || entry.visibility !== "known" || entry.channels && !entry.channels.includes(channel)) return false;
      const policy = entry.activation;
      const effective = policy ?? {};
      const has = (term:string, requireSpeech = false) => tests.some(({ test, contextOnly }) =>
        (!requireSpeech || !contextOnly) && test(normalize(term),effective.matchMode));
      if (policy && (policy.excludeAny?.some(term => has(term)) || policy.excludeAll?.length && policy.excludeAll.every(term => has(term)) ||
        policy.requireAny?.length && !policy.requireAny.some(term => has(term,true)) ||
        policy.requireAll?.some(term => !has(term, true)) || policy.useRegex && entry.keywords.some(k=>!boundedWorldbookRegex(k)))) return false;
      const key = worldbookEntryKey({revision:book.sourceRevision ?? snapshot.revision,bookId:book.id,entryId:entry.id});
      const state = states.get(key);
      if ((state?.cooldownUntilTurn ?? 0) >= turn && (state?.stickyUntilTurn ?? 0) < turn) return false;
      if (!policy) return true;
      policies.set(key,policy);
      if (policy.delayTurns && state?.delayUntilTurn !== turn && (state?.stickyUntilTurn ?? 0)<turn) blocked.add(key);
      return true;
    }),
  })) };
  // 粘性可以保留已经明确触发的内容，不能让新的联想越过冷却期。
  const direct = findWorldbookMatches(filtered,sources,false,undefined,!context.associationUsed)
    .filter(m => !m.association || (states.get(worldbookEntryKey(m))?.cooldownUntilTurn ?? 0) < turn);
  const hits = new Map(direct.map(m => [worldbookEntryKey(m),m]));
  const matches = direct.filter(m => !m.association && !blocked.has(worldbookEntryKey(m)));
  for (const {keywords:_,activation:__,aliases,semanticPolicy,authorPriority,...entry} of matchableWorldbookEntries(filtered)) {
    const key = worldbookEntryKey(entry), state = states.get(key);
    // 旧状态没有语义来源标记，开启联想的项不能无本轮证据借延迟或粘性扩散。
    if (!state || hits.has(key) || semanticPolicy && semanticPolicy !== "off") continue;
    if (state.delayUntilTurn === turn || (state.lastInjectedTurn !== null && (state.stickyUntilTurn ?? 0) >= turn)) {
      matches.push(entry);
      blocked.delete(key);
    }
  }
  // 仅允许显式开启的父项向下展开两层。每个键最多一次，扫描正文也受总字符和条数约束。
  const visited = new Set(matches.map(worldbookEntryKey));
  let remaining = WORLDBOOK_TURN_CHAR_LIMIT - WORLDBOOK_CONTEXT_HEADING.length - 1;
  let slots = WORLDBOOK_TURN_ENTRY_LIMIT;
  const admit = (match:WorldbookMatch) => {
    const cost = worldbookEntryCost(match);
    if (!slots || cost>remaining) return false;
    remaining -= cost;
    slots--;
    return true;
  };
  // 此处只决定递归边界。核心条目是否被预算裁掉由实际组装提示词时统一记录。
  let frontier = matches.filter(admit);
  for (let depth=0;depth<2 && frontier.length && slots;depth++) {
    const next: WorldbookMatch[] = [];
    for (const parent of frontier) {
      const parentKey = worldbookEntryKey(parent);
      if (!slots) break;
      if (policies.get(parentKey)?.recursion !== "bounded") continue;
      for (const child of findWorldbookMatches(filtered,[{text:parent.content}],false)) {
        const key = worldbookEntryKey(child);
        if (visited.has(key) || blocked.has(key) || !admit(child)) continue;
        visited.add(key);
        hits.set(key,child);
        next.push({...child,parentKey,messageIds:parent.messageIds});
        if (!slots) break;
      }
    }
    matches.push(...next);
    frontier = next;
  }
  // 明确命中和两层递归完成后才分配剩余额度，联想不会成为递归父项。
  const association = direct.find(m => m.association && !visited.has(worldbookEntryKey(m)) &&
    !blocked.has(worldbookEntryKey(m)) && admit(m));
  if (association) matches.push(association);
  const lookup = blocked.size ? {...filtered,books:filtered.books.map(book => ({...book,
    entries:book.entries.filter(e => !blocked.has(worldbookEntryKey({revision:book.sourceRevision ?? snapshot.revision,bookId:book.id,entryId:e.id}))),
  }))} : filtered;

  function changes(delivered: ReadonlySet<string>) {
    const updates = new Map<string,WorldbookActivationState>();
    for (const [key,p] of policies) {
      const previous = states.get(key);
      const state = previous ? {...previous} : {lastMatchedTurn:null,lastInjectedTurn:null,stickyUntilTurn:null,
        cooldownUntilTurn:null,delayUntilTurn:null,activatedCount:0};
      if (blocked.has(key) && hits.has(key) && (state.delayUntilTurn ?? 0)<turn) {
        state.delayUntilTurn = turn + p.delayTurns!;
        state.lastMatchedTurn = turn;
        updates.set(key,state);
      }
      if (!delivered.has(key) || blocked.has(key) || state.lastInjectedTurn === turn) continue;
      const sticky = state.lastInjectedTurn !== null && (state.stickyUntilTurn ?? 0)>=turn;
      if (!sticky) {
        if (state.delayUntilTurn !== turn) state.lastMatchedTurn = turn;
        state.stickyUntilTurn = p.stickyTurns ? turn+p.stickyTurns : null;
        state.cooldownUntilTurn = p.cooldownTurns ? turn+p.cooldownTurns : null;
      }
      state.delayUntilTurn = null;
      state.lastInjectedTurn = turn;
      state.activatedCount++;
      updates.set(key,state);
    }
    return updates;
  }
  return {matches, lookup, changes};
}

/** 主动查阅使用关键词别称，也可用原话中找到的实体名匹配条目标题。 */
export function lookupWorldbooks(snapshot: MatchableWorldbookSnapshot, query: string): WorldbookMatch[] {
  const text = query.trim();
  if (text.length === 0 || text.length > WORLDBOOK_LOOKUP_QUERY_LIMIT) return [];
  return findWorldbookMatches(snapshot, [{ text }], true);
}

export type WorldbookRecallClue = {
  id?: string;
  text: string;
  source: "query" | "original" | "earlier" | "correction" | "possible_correction";
};

export function lookupRecallWorldbooks(snapshot: MatchableWorldbookSnapshot, clues: WorldbookRecallClue[]) {
  const sources = new Map<string, Set<WorldbookRecallClue>>();
  const matches = findWorldbookMatches(snapshot, clues, true, (entry, source) => {
    const key = worldbookEntryKey(entry);
    const existing = sources.get(key) ?? new Set<WorldbookRecallClue>();
    existing.add(source);
    sources.set(key, existing);
  });
  const priorities = { correction: 4, original: 3, possible_correction: 2, query: 1, earlier: 0 };
  const bookNames = new Map(snapshot.books.map(book => [book.id, book.name]));
  const grounded = matches.flatMap(match => {
    const linked = [...(sources.get(worldbookEntryKey(match)) ?? [])];
    if (linked.length === 0) return [];
    const matchedFrom = linked.filter(({ id, source }) => id !== undefined || source === "query")
      .map(({ id, source }) => ({ source, ...(id === undefined ? {} : { messageId: id }) }));
    const onlyEarlierOrQuery = linked.every(({ source }) => source === "earlier" || source === "query");
    return [{
      match,
      bookName: bookNames.get(match.bookId),
      matchedFrom,
      priority: onlyEarlierOrQuery && linked.some(({ source }) => source === "earlier") ? 0 :
        Math.max(...linked.map(({ source }) => priorities[source])),
    }];
  }).sort((left, right) => right.priority - left.priority);
  const titleCounts = new Map<string, number>();
  for (const { match, priority } of grounded) {
    if (priority === 0) continue;
    const title = normalize(match.title);
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }
  return grounded.map(item => ({ ...item, ...((titleCounts.get(normalize(item.match.title)) ?? 0) > 1 ? { ambiguous: true } : {}) }));
}

// 仅扩展作者填写的完整词条。无需模型、向量或跨角色语料，不做传递闭包。
const synonymGroups = [
  ["咖啡馆","咖啡厅","咖啡店"], ["图书馆","藏书馆"], ["车站","车站候车厅"],
  ["地铁","地下铁"], ["电影院","影城","影院"], ["自行车","单车"],
  ["下雨","雨天","下雨天"], ["下雪","雪天","下雪天"], ["海边","海滨","海岸边"],
  ["书店","书铺"], ["散步","散散步","遛弯"], ["生日","生辰"], ["手机","移动电话"],
];
const synonyms = new Map(synonymGroups.flatMap(group => group.map(term =>
  [term, group.filter(other => other !== term)] as const)));

function findWorldbookMatches<T extends WorldbookSource>(
  snapshot: MatchableWorldbookSnapshot,
  sources: T[],
  includeTitle: boolean,
  onMatch?: (entry: WorldbookMatch, source: T) => void,
  allowAssociation = false,
): WorldbookMatch[] {
  const inputs = sources.filter(source => source.text).map(source => ({ source, text: normalize(source.text), test:matcher(source.text) }));
  const matches: { match: WorldbookMatch; sourcePriority: number; specificity: number; author: number; mode: number; sourceOrder: number }[] = [];
  let regexBudget = 128 * 2048;
  for (const { keywords, activation, authorPriority, semanticPolicy, aliases, ...entry } of matchableWorldbookEntries(snapshot)) {
    const always = !includeTitle && activation?.constant;
    let specificity = always ? 1 : 0;
    let sourceOrder = inputs.length;
    let association: WorldbookMatch["association"];
    let sourcePriority = always ? Number.MAX_SAFE_INTEGER : -Infinity;
    const messageIds = new Set<string>();
    const title = includeTitle ? normalize(entry.title) : "";
    for (const raw of new Set(title ? [...keywords, title] : keywords)) {
      const regex = activation?.useRegex && raw !== title;
      const pattern = regex ? boundedWorldbookRegex(raw) : undefined;
      const keyword = normalize(raw);
      for (const [order, { source, test }] of inputs.entries()) {
        if (activation && source.historical) continue;
        if (regex) {
          if (!pattern || source.text.length>2048 || (regexBudget-=source.text.length)<0 || !pattern.test(source.text)) continue;
        } else if (!test(keyword,activation?.matchMode)) continue;
        const prio = source.priority ?? 0;
        if (prio > sourcePriority) {
          sourcePriority = prio;
          sourceOrder = order;
          specificity = keyword.length;
        } else if (prio === sourcePriority) {
          specificity = Math.max(specificity, keyword.length);
        }
        if (source.id !== undefined) messageIds.add(source.id);
        onMatch?.(entry, source);
      }
    }
    if (title && specificity === 0 && !activation?.matchMode) {
      const first = inputs[0];
      const query = first?.text ?? "";
      if (first && query.length >= (/\p{Script=Han}/u.test(query) ? 2 : 3) && containsKeyword(title, query)) {
        sourcePriority = first.source.priority ?? 0;
        specificity = query.length;
        if (first.source.id !== undefined) messageIds.add(first.source.id);
        onMatch?.(entry, first.source);
      }
    }
    if (!specificity && allowAssociation && semanticPolicy && semanticPolicy !== "off") {
      const groups = [
        ["alias", aliases ?? []],
        ["synonym", semanticPolicy === "bounded_semantic" && !activation?.useRegex
          ? keywords.flatMap(word => synonyms.get(normalize(word)) ?? []) : []],
      ] as const;
      for (const [kind, words] of groups) {
        for (const [order, {source, test}] of inputs.entries()) {
          if (source.historical || source.contextOnly) continue;
          for (const word of words) {
            if (!test(normalize(word),activation?.matchMode)) continue;
            if (source.id) messageIds.add(source.id);
            const priority = source.priority ?? 0;
            if (priority < sourcePriority || priority === sourcePriority && specificity >= word.length) continue;
            sourcePriority = priority;
            specificity = word.length;
            sourceOrder = order;
            association = kind;
          }
        }
        if (association) break;
      }
    }
    const mode = activation?.matchMode === "exact" ? 3 : activation?.matchMode === "token" ? 2 : activation?.useRegex ? 0 : 1;
    if (specificity > 0) matches.push({ sourcePriority, specificity, author: authorPriority ?? 0, mode, sourceOrder,
      match: { ...entry, messageIds: [...messageIds], ...(always && {core:true}), ...(association && {association}) } });
  }
  return matches
    .sort((a,b) => Number(!!b.match.core) - Number(!!a.match.core) ||
      Number(!!a.match.association) - Number(!!b.match.association) ||
      b.sourcePriority - a.sourcePriority ||
      Number(a.match.association === "synonym") - Number(b.match.association === "synonym") ||
      b.author - a.author || b.specificity - a.specificity || b.mode - a.mode || a.sourceOrder - b.sourceOrder)
    .map(item => item.match);
}
