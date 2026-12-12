import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import type { ModelRequest } from "../../domain/model.js";
import {
  buildStageCardSummaryText,
  nowadaysStageCardSetSchema,
  parseNowadaysStageCardSet,
  STAGE_CARD_BUNDLE_SPEC,
  type NowadaysStageCardSet,
  type StageCardGreeting,
  type StageCardItem,
  type StageExampleItem,
  type StageExtraSection,
  type StageTransitionRule,
} from "../../domain/stage-card.js";
import {
  parseImportedWorldbook,
  worldbooksSchema,
  type Worldbook,
  type WorldbookImportResult,
} from "../../domain/worldbook.js";
import { inspectImage } from "../media/image-inspect.js";

export interface RoleCardUploadFile {
  fileName: string;
  mediaType?: string | undefined;
  data: Buffer;
}

export interface RoleCardPortraitPreview {
  fileName: string;
  mediaType: string;
  width: number;
  height: number;
  dataBase64: string;
}

export type DetectedCardFormat =
  | "nowadays_json"
  | "structured_markdown"
  | "sillytavern_v2_v3"
  | "sillytavern_png"
  | "plain_markdown";

export interface RoleCardParsePreview {
  detectedFormat: DetectedCardFormat;
  stageCardSet: NowadaysStageCardSet;
  summaryText: string;
  worldbooks: Worldbook[];
  worldbookPreview: WorldbookImportResult | null;
  portrait: RoleCardPortraitPreview | null;
  warnings: string[];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_TEXT_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_PNG_UPLOAD_BYTES = 32 * 1024 * 1024;

const ATTIRE_HINT_PATTERN =
  /(?:连衣裙|长裙|短裙|百褶裙|裙子|制服|校服|外套|大衣|毛衣|风衣|衬衫|西装|旗袍|和服|睡衣|内衣|文胸|胸罩|丝袜|长筒袜|裤袜|短裤|牛仔裤|长裤|高跟鞋|皮鞋|运动鞋)/u;

const TERMINAL_STAGE_DECLARATIONS = [
  /^(?:(?:本|当前)阶段\s*(?:即为|就是|为|是|[：:])\s*|已(?:经)?达到?)(?:最高阶段|最终(?:常驻)?阶段|终局(?:阶段)?)(?=$|[^\p{Letter}\p{Number}])/u,
  /^(?:终局|最终)阶段\s*[（(]?\s*无(?:后续|出边)/u,
  /^终局阶段(?:\*\*)?(?=$|[\n：:])/u,
];

const CHINESE_ORDINAL_MAP: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十一: 11,
  十二: 12,
  十三: 13,
  十四: 14,
  十五: 15,
  十六: 16,
  十七: 17,
  十八: 18,
  十九: 19,
  二十: 20,
};

function parseChineseOrArabicOrder(token: string): number | null {
  const trimmed = token.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 1 ? n : null;
  }
  return CHINESE_ORDINAL_MAP[trimmed] ?? null;
}

function stripOuterIndentationShell(text: string): string {
  const lines = text.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return text;
  let minIndent = Infinity;
  for (const line of nonEmpty) {
    const match = /^( *)/.exec(line);
    minIndent = Math.min(minIndent, match ? match[1]!.length : 0);
    if (minIndent === 0) return text;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return text;
  return lines.map((line) => (line.trim().length > 0 ? line.slice(minIndent) : "")).join("\n");
}

function normalizeTextInput(raw: string): string {
  return stripOuterIndentationShell(raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
}

function collectAppearanceWarnings(stages: readonly StageCardItem[]): string[] {
  const warnings: string[] = [];
  for (const stage of stages) {
    const text = stage.appearance ?? "";
    const match = ATTIRE_HINT_PATTERN.exec(text);
    if (match) {
      warnings.push(
        `阶段「${stage.title}」的外貌字段包含具体衣物词「${match[0]}」（已原文保留未改动；注意实际穿着以衣柜与【当前在身着装】为准）。`,
      );
    }
  }
  return warnings;
}

function collectPreviewWarnings(card: NowadaysStageCardSet, forStageAppend = false): string[] {
  const warnings = collectAppearanceWarnings(card.stages);
  if (forStageAppend) return warnings;
  const stagesById = new Map(card.stages.map((stage) => [stage.stageId, stage]));
  const reachable = new Set([card.defaultStageId]);
  for (const stageId of reachable) {
    for (const transition of stagesById.get(stageId)!.transitions) {
      reachable.add(transition.toStageId);
    }
  }
  const manualStages = card.stages
    .filter((stage) => !reachable.has(stage.stageId))
    .map((stage) => `「${stage.title}」（${stage.stageId}）`);
  if (manualStages.length > 0) {
    warnings.push(`从默认阶段无法沿现有流转自动进入${manualStages.join("、")}。导入后可在对话情景中手动选择这些阶段。`);
  }
  return warnings;
}

/** 从 PNG tEXt / zTXt / iTXt 块安全解出 ccv3 / chara 角色卡 JSON，严格限制解压后体积防炸弹。 */
export function extractSillyTavernJsonFromPng(buf: Buffer): Record<string, unknown> {
  if (buf.length > MAX_PNG_UPLOAD_BYTES) {
    throw new AppError(413, "ROLE_CARD_PNG_TOO_LARGE", "PNG 角色卡体积超过 32 MiB 上限");
  }
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new AppError(400, "ROLE_CARD_PNG_INVALID", "不是有效的 PNG 文件（魔数校验失败）");
  }

  let ccv3Raw: string | null = null;
  let charaRaw: string | null = null;
  let offset = 8;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("latin1");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (length > 0x7fffffff || dataEnd + 4 > buf.length) {
      throw new AppError(400, "ROLE_CARD_PNG_INVALID", "PNG 块长度越界，文件可能已损坏");
    }
    const chunkData = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === "IEND") break;
    if (type !== "tEXt" && type !== "zTXt" && type !== "iTXt") continue;

    const nulIdx = chunkData.indexOf(0);
    if (nulIdx <= 0) continue;
    const keyword = chunkData.subarray(0, nulIdx).toString("latin1").trim().toLowerCase();
    if (keyword !== "ccv3" && keyword !== "chara") continue;

    let decodedText = "";
    try {
      if (type === "tEXt") {
        decodedText = chunkData.subarray(nulIdx + 1).toString("utf8");
      } else if (type === "zTXt") {
        const compMethod = chunkData[nulIdx + 1];
        if (compMethod !== 0) continue;
        const compressed = chunkData.subarray(nulIdx + 2);
        const inflated = zlib.inflateSync(compressed, {
          maxOutputLength: MAX_PNG_TEXT_INFLATE_BYTES,
        });
        decodedText = inflated.toString("utf8");
      } else {
        // iTXt: keyword \0 compressionFlag(1) compressionMethod(1) languageTag \0 translatedKeyword \0 text
        const compFlag = chunkData[nulIdx + 1] ?? 0;
        const compMethod = chunkData[nulIdx + 2] ?? 0;
        const langEnd = chunkData.indexOf(0, nulIdx + 3);
        if (langEnd < 0) continue;
        const transEnd = chunkData.indexOf(0, langEnd + 1);
        if (transEnd < 0) continue;
        const bodyBuf = chunkData.subarray(transEnd + 1);
        if (compFlag === 1) {
          if (compMethod !== 0) continue;
          const inflated = zlib.inflateSync(bodyBuf, {
            maxOutputLength: MAX_PNG_TEXT_INFLATE_BYTES,
          });
          decodedText = inflated.toString("utf8");
        } else {
          decodedText = bodyBuf.toString("utf8");
        }
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "ERR_BUFFER_TOO_LARGE" || (error as Error)?.message?.includes("limit")) {
        throw new AppError(400, "ROLE_CARD_PNG_DECOMPRESS_LIMIT", "PNG 内嵌角色卡文本解压超限，已拦截");
      }
      throw new AppError(400, "ROLE_CARD_PNG_INVALID", "无法解析 PNG 内嵌角色卡数据");
    }

    if (keyword === "ccv3") ccv3Raw = decodedText;
    else if (keyword === "chara") charaRaw = decodedText;
  }

  const target = ccv3Raw ?? charaRaw;
  if (!target) {
    throw new AppError(400, "ROLE_CARD_PNG_NO_METADATA", "PNG 中未找到 ccv3 或 chara 角色卡数据");
  }

  // 酒馆 PNG 内 text 通常是 Base64 编码的 UTF-8 JSON；若已是纯 JSON 也做兜底识别。
  const trimmed = target.trim();
  const tryJson = (text: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };
  const direct = tryJson(trimmed);
  if (direct) return direct;
  const fromBase64 = tryJson(Buffer.from(trimmed, "base64").toString("utf8"));
  if (fromBase64) return fromBase64;
  throw new AppError(400, "ROLE_CARD_PNG_INVALID", "PNG 内嵌的 ccv3/chara 载荷不是合法 JSON");
}

function stringField(record: Record<string, unknown>, key: string): string {
  const val = record[key];
  return typeof val === "string" ? val : "";
}

function dedupeStrings(parts: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 解析 <START> 示例块（兼容 SillyTavern mes_example 与 Markdown 阶段示例）。 */
export function parseDialogueExampleBlocks(
  rawSection: string,
  defaultCategory?: string,
): StageExampleItem[] {
  const normalized = normalizeTextInput(rawSection);
  const lines = normalized.split("\n");
  const examples: StageExampleItem[] = [];

  let currentCategory = defaultCategory;
  let currentTitle: string | undefined;
  let bufferLines: string[] = [];

  const flushExample = () => {
    const body = bufferLines.join("\n").trim();
    bufferLines = [];
    if (!body) return;
    // 在代码块外寻找 {{user}} / {{char}} 或 用户 / 角色 对话分割
    const exLines = body.split("\n");
    // 剥离共同最小缩进（仅当全部非空行都有一致缩进）
    const nonEmptyIndents = exLines
      .filter((l) => l.trim().length > 0)
      .map((l) => /^(\s*)/.exec(l)![1]!.length);
    const minIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
    const strippedLines =
      minIndent > 0 ? exLines.map((l) => l.slice(Math.min(minIndent, l.length))) : exLines;
    const strippedBody = strippedLines.join("\n").trim();
    if (!strippedBody || strippedBody === "<START>") return;

    // 分离 <START> 块
    const subBlocks = strippedBody
      .split(/^\s*<START>\s*$/imu)
      .map((b) => b.trim())
      .filter(Boolean);

    for (const block of subBlocks) {
      const turns: NonNullable<StageExampleItem["turns"]> = [];
      let activeSpeaker: "user" | "assistant" = "assistant";
      let parts: string[] = [];
      const flushTurn = () => {
        const content = parts.join("\n").trim();
        if (content) turns.push({ speaker: activeSpeaker, content });
        parts = [];
      };
      for (const row of block.split("\n")) {
        const userMatch = /^\s*(?:\{\{user\}\}|用户|User)\s*[:：]\s*(.*)$/iu.exec(row);
        if (userMatch) {
          flushTurn();
          activeSpeaker = "user";
          parts.push(userMatch[1]!);
          continue;
        }
        const charMatch = /^\s*(?:\{\{char\}\}|角色|Assistant|Model)\s*[:：]\s*(.*)$/iu.exec(row);
        if (charMatch) {
          flushTurn();
          activeSpeaker = "assistant";
          parts.push(charMatch[1]!);
          continue;
        }
        parts.push(row.replace(/^ {1,4}(?=\S)/, ""));
      }
      flushTurn();
      if (!turns.length) continue;
      const simplePair = turns.length === 2 && turns[0]?.speaker === "user" && turns[1]?.speaker === "assistant";
      examples.push({
        ...(currentTitle ? { title: currentTitle } : {}),
        ...(currentCategory ? { category: currentCategory } : {}),
        ...(simplePair
          ? { user: turns[0]!.content, assistant: turns[1]!.content }
          : { user: "", assistant: "", turns }),
      });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const h3 = /^\s*###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      flushExample();
      currentCategory = h3[1]!.trim();
      currentTitle = undefined;
      continue;
    }
    const itemTitle = /^\s*[-*]\s+\*\*\[([^\]]+)\]\*\*\s*$/u.exec(line) ??
      /^\s*[-*]\s+\*\*([^\n*]+)\*\*\s*$/u.exec(line);
    if (itemTitle && i + 1 < lines.length && lines.slice(i + 1, i + 4).some((l) => /<START>|\{\{(?:user|char)\}\}/i.test(l))) {
      flushExample();
      currentTitle = itemTitle[1]!.trim();
      continue;
    }
    if (/^\s*<START>\s*$/iu.test(line) && bufferLines.some((l) => /\{\{(?:user|char)\}\}/i.test(l))) {
      flushExample();
      bufferLines.push(line);
      continue;
    }
    bufferLines.push(line);
  }
  flushExample();
  return examples;
}

function parseSillyTavernJsonPayload(
  raw: Record<string, unknown>,
  fileName: string,
  portrait: RoleCardPortraitPreview | null,
): RoleCardParsePreview {
  const data =
    raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : null;

  const pick = (key: string) => {
    const d = data ? stringField(data, key).trim() : "";
    const r = stringField(raw, key).trim();
    return d || r;
  };
  const name = pick("name") || fileName.replace(/\.(?:json|png)$/i, "") || "新角色";
  const description = dedupeStrings([stringField(raw, "description"), data ? stringField(data, "description") : ""]).join("\n\n");
  const personality = dedupeStrings([stringField(raw, "personality"), data ? stringField(data, "personality") : ""]).join("\n\n");
  const scenario = dedupeStrings([stringField(raw, "scenario"), data ? stringField(data, "scenario") : ""]).join("\n\n");

  const profileParts: string[] = [];
  if (description) profileParts.push(description);
  if (personality && !description.includes(personality)) profileParts.push(`性格特征：${personality}`);
  if (scenario && !description.includes(scenario)) profileParts.push(`初始背景与情景：${scenario}`);
  const profile = profileParts.join("\n\n") || `角色名：${name}`;

  const mesExample = pick("mes_example");
  const examples = mesExample ? parseDialogueExampleBlocks(mesExample) : [];

  const systemPrompt = pick("system_prompt");
  const postHistory = pick("post_history_instructions");
  const creatorNotes = pick("creator_notes");
  const extraSections: StageExtraSection[] = [];
  if (systemPrompt) extraSections.push({ title: "系统提示设定", content: systemPrompt });
  if (postHistory) extraSections.push({ title: "历史后附加指令", content: postHistory });

  const rawGreetings: string[] = [];
  const firstMes = pick("first_mes");
  if (firstMes) rawGreetings.push(firstMes);
  const alts = [
    ...(Array.isArray(data?.alternate_greetings) ? data.alternate_greetings : []),
    ...(Array.isArray(raw.alternate_greetings) ? raw.alternate_greetings : []),
  ];
  for (const alt of alts) {
    if (typeof alt === "string" && alt.trim()) rawGreetings.push(alt);
  }
  const greetings: StageCardGreeting[] = dedupeStrings(rawGreetings).map((content, idx) => ({
    id: `greet_${idx + 1}`,
    title: idx === 0 ? "默认开场白" : `备选开场白 ${idx}`,
    content,
    stageId: "stage_1",
  }));

  const stage: StageCardItem = {
    stageId: "stage_1",
    order: 1,
    title: "阶段一：初始设定",
    profile,
    ...(extraSections.length > 0 ? { extraSections } : {}),
    examples,
    transitions: [],
    ...(creatorNotes ? { authorNotes: creatorNotes } : {}),
  };

  const stageCardSet: NowadaysStageCardSet = {
    spec: STAGE_CARD_BUNDLE_SPEC,
    name,
    defaultStageId: "stage_1",
    stages: [stage],
    greetings,
  };

  let worldbookPreview: WorldbookImportResult | null = null;
  const worldbooks: Worldbook[] = [];
  const charBook = data?.character_book ?? raw.character_book;
  if (charBook && typeof charBook === "object") {
    try {
      worldbookPreview = parseImportedWorldbook({
        fileName: `${name}-worldbook.json`,
        data: { character_book: charBook, name },
      });
      if (worldbookPreview.book && worldbookPreview.book.entries.length > 0) {
        worldbooks.push(worldbookPreview.book);
      }
    } catch {
      // 个别畸形 character_book 不阻断角色卡导入，只在警告提示
      worldbookPreview = null;
    }
  }

  const warnings = collectPreviewWarnings(stageCardSet);
  if (worldbookPreview && worldbookPreview.skippedDetails.length > 0) {
    warnings.push(`附带世界书有 ${worldbookPreview.skippedDetails.length} 条记录因超限或格式原因未导入。`);
  }

  return {
    detectedFormat: portrait ? "sillytavern_png" : "sillytavern_v2_v3",
    stageCardSet,
    summaryText: buildStageCardSummaryText(stageCardSet),
    worldbooks,
    worldbookPreview,
    portrait,
    warnings,
  };
}

interface ParsedMarkdownFrontmatter {
  stageId?: string | undefined;
  order?: number | undefined;
  title?: string | undefined;
  pov?: "auto" | "first_person" | "third_person" | undefined;
  transitions?: StageTransitionRule[] | undefined;
  body: string;
}

export function parseSimpleFrontmatter(text: string): ParsedMarkdownFrontmatter {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) return { body: text };
  const yaml = match[1]!;
  const body = match[2]!;
  const out: ParsedMarkdownFrontmatter = { body };
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const kv = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1]!;
    const val = kv[2]!.replace(/^["']|["']$/g, "").trim();
    if (key === "stageId" && val) out.stageId = val;
    else if (key === "order" && /^\d+$/.test(val)) out.order = Number(val);
    else if (key === "title" && val) out.title = val;
    else if (key === "pov" && (val === "auto" || val === "first_person" || val === "third_person")) {
      out.pov = val;
    } else if (key === "transitions" && (!val || val === "[]")) {
      if (val === "[]") {
        out.transitions = [];
        continue;
      }
      // 简单 YAML 列表项支持:
      // - toStageId: stage_2
      //   trigger: ...
      //   exclude: ...
      const items: StageTransitionRule[] = [];
      let cur: Partial<StageTransitionRule> | null = null;
      while (i + 1 < lines.length && /^\s+[-]?\s*[a-zA-Z]/.test(lines[i + 1]!)) {
        i += 1;
        const sub = lines[i]!;
        const listStart = /^\s*-\s*toStageId\s*:\s*(.+)$/.exec(sub);
        if (listStart) {
          if (cur?.toStageId && cur.trigger) items.push(cur as StageTransitionRule);
          cur = { toStageId: listStart[1]!.replace(/^["']|["']$/g, "").trim() };
          continue;
        }
        const subKv = /^\s+([a-zA-Z0-9_]+)\s*:\s*(.+)$/.exec(sub);
        if (subKv && cur) {
          const sKey = subKv[1]!;
          const sVal = subKv[2]!.replace(/^["']|["']$/g, "").trim();
          if (sKey === "toStageId") cur.toStageId = sVal;
          else if (sKey === "trigger") cur.trigger = sVal;
          else if (sKey === "exclude") cur.exclude = sVal;
        }
      }
      if (cur?.toStageId && cur.trigger) items.push(cur as StageTransitionRule);
      if (items.length > 0) out.transitions = items;
    }
  }
  return out;
}

function splitMarkdownSections(body: string): {
  h1Title: string;
  preamble: string;
  h2Sections: Array<{ title: string; content: string }>;
} {
  const lines = body.split("\n");
  let inFence = false;
  let h1Title = "";
  const preambleLines: string[] = [];
  const h2Sections: Array<{ title: string; content: string }> = [];
  let currentH2: { title: string; lines: string[] } | null = null;

  for (const line of lines) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      if (currentH2) currentH2.lines.push(line);
      else preambleLines.push(line);
      continue;
    }
    if (!inFence) {
      const h1Match = /^\s{0,3}#\s+(.+?)\s*$/.exec(line);
      if (h1Match && !h1Title) {
        h1Title = h1Match[1]!.trim();
        continue;
      }
      const h2Match = /^\s{0,3}##\s+(.+?)\s*$/.exec(line);
      if (h2Match) {
        if (currentH2) {
          h2Sections.push({ title: currentH2.title, content: currentH2.lines.join("\n").trim() });
        }
        currentH2 = { title: h2Match[1]!.trim(), lines: [] };
        continue;
      }
    }
    if (currentH2) currentH2.lines.push(line);
    else preambleLines.push(line);
  }
  if (currentH2) {
    h2Sections.push({ title: currentH2.title, content: currentH2.lines.join("\n").trim() });
  }
  return { h1Title, preamble: preambleLines.join("\n").trim(), h2Sections };
}

function normalizeH2Label(title: string): string {
  return title
    .replace(/^(?:\d+[.)、]\s*|第[一二三四五六七八九十\d]+[章节部分][：:、\s]*)/u, "")
    .replace(/[（(][^（）()]*[)）]$/u, "")
    .trim();
}

const FULL_TRIGGER_LABEL = "阶段升级触发器（显式可判定的原子事件）";

const STAGE_TRIGGER_LINE_REGEX =
  /^(\s*)[-*]?\s*(?:\*\*【(?:阶段升级触发器|阶段转换(?:触发条件)?|流转触发)】\*\*|【(?:阶段升级触发器|阶段转换(?:触发条件)?|流转触发)】)[：:]\s*(.*)$/u;

const STAGE_TRIGGER_HEADING_REGEX =
  /^\s*#{2,3}\s*(?:【?(?:阶段升级触发器|阶段转换(?:触发条件)?|流转触发)】?)\s*$/u;

const STAGE_TRIGGER_SECTION_LABEL =
  /^(?:\*\*)?【?(?:(?:阶段)?升级触发器|阶段转换(?:触发条件|规则)?|流转触发|stage transitions?|transition triggers?)】?(?:\*\*)?[：:]?(?:\s+#+)?$/iu;

function lineLeadingSpaces(line: string): number {
  const match = /^( *)/.exec(line);
  return match ? match[1]!.length : 0;
}

function extractStageTriggers(content: string): { cleanedContent: string; triggerText: string } {
  const lines = content.split("\n");
  const keptLines: string[] = [];
  const triggerParts: string[] = [];
  let captureIndent: number | null = null;
  let fromHeading = false;

  for (const line of lines) {
    // 只在识别标题时兼容作者的全称，正文和台词仍使用原文。
    const label = line.replace(FULL_TRIGGER_LABEL, "阶段升级触发器");
    const lineTrigger = STAGE_TRIGGER_LINE_REGEX.exec(label);
    if (lineTrigger) {
      captureIndent = lineTrigger[1]!.length;
      fromHeading = false;
      if (lineTrigger[2]!.trim()) {
        triggerParts.push(lineTrigger[2]!.trim());
      }
      continue;
    }
    if (STAGE_TRIGGER_HEADING_REGEX.test(label)) {
      captureIndent = 0;
      fromHeading = true;
      continue;
    }
    if (captureIndent !== null) {
      if (fromHeading) {
        if (/^\s*#{1,3}\s+/.test(line)) {
          captureIndent = null;
          fromHeading = false;
        } else {
          if (line.trim()) triggerParts.push(line.trim());
          continue;
        }
      } else {
        const isHeading = /^\s*#{1,3}\s+/.test(line);
        const isBullet = /^(\s*)[-*]\s+/.exec(line);
        if (isHeading || (isBullet && isBullet[1]!.length <= captureIndent)) {
          captureIndent = null;
        } else {
          if (line.trim()) triggerParts.push(line.trim());
          continue;
        }
      }
    }
    keptLines.push(line);
  }

  return {
    cleanedContent: keptLines.join("\n").trim(),
    triggerText: triggerParts.join("\n").trim(),
  };
}

function readDedicatedStageTriggerSection(content: string): string {
  const { triggerText, cleanedContent } = extractStageTriggers(content);
  return triggerText && !cleanedContent ? triggerText : content.trim();
}

function declaresCurrentStageTerminal(triggerText: string): boolean {
  const opening = triggerText.replace(/^(?:[-*+]\s+|\d+[.)、]\s*)?(?:\*\*)?/u, "");
  return TERMINAL_STAGE_DECLARATIONS.some((pattern) => pattern.test(opening));
}

function splitProfileAndAppearance(content: string): { profile: string; appearance: string } {
  const lines = content.split("\n");
  const profileLines: string[] = [];
  const appearanceLines: string[] = [];
  let inAppearanceSub = false;
  let appearanceIndent: number | null = null;

  for (const line of lines) {
    if (/^\s*#{3}\s+/.test(line)) {
      inAppearanceSub = /(?:外貌|体貌|微习惯|感官|appearance)/iu.test(line);
      appearanceIndent = null;
    } else {
      const boldBullet = /^(\s*)[-*]\s+\*\*([^*]+)\*\*/.exec(line);
      const anyBullet = /^(\s*)[-*]\s+/.exec(line);
      if (boldBullet) {
        const indent = boldBullet[1]!.length;
        if (!inAppearanceSub || appearanceIndent === null || indent <= appearanceIndent) {
          const label = boldBullet[2]!;
          inAppearanceSub = /(?:外貌|体貌|微习惯|感官调用规则|appearance)/iu.test(label);
          appearanceIndent = inAppearanceSub ? indent : null;
        }
      } else if (anyBullet && inAppearanceSub && appearanceIndent !== null) {
        if (anyBullet[1]!.length <= appearanceIndent) {
          inAppearanceSub = false;
          appearanceIndent = null;
        }
      } else if (
        inAppearanceSub &&
        appearanceIndent === null &&
        line.trim().length > 0 &&
        lineLeadingSpaces(line) === 0
      ) {
        // ### 后跟随非列表首行保留归属直到下个 ### 或顶级项目
      }
    }
    if (inAppearanceSub) appearanceLines.push(line);
    else profileLines.push(line);
  }
  return {
    profile: profileLines.join("\n").trim(),
    appearance: appearanceLines.join("\n").trim(),
  };
}

function splitStyleBoundaryAndTrigger(content: string): {
  style: string;
  boundary: string;
  phoneVoiceHint: string;
  triggerText: string;
} {
  const extracted = extractStageTriggers(content);
  const lines = extracted.cleanedContent.split("\n");
  const styleLines: string[] = [];
  const boundaryLines: string[] = [];
  const phoneHints: string[] = [];
  let mode: "style" | "boundary" = "style";
  let boundaryIndent: number | null = null;

  for (const line of lines) {
    if (/^\s*#{3}\s+/.test(line)) {
      mode = /(?:门控|权限|抓手|护栏|boundary|guardrail)/iu.test(line) ? "boundary" : "style";
      boundaryIndent = null;
    } else {
      const boldBullet = /^(\s*)[-*]\s+\*\*([^*]+)\*\*/.exec(line);
      const anyBullet = /^(\s*)[-*]\s+/.exec(line);
      if (boldBullet) {
        const indent = boldBullet[1]!.length;
        if (mode !== "boundary" || boundaryIndent === null || indent <= boundaryIndent) {
          const label = boldBullet[2]!;
          mode = /(?:门控|权限|抓手|护栏|boundary|guardrail)/iu.test(label) ? "boundary" : "style";
          boundaryIndent = mode === "boundary" ? indent : null;
        }
      } else if (anyBullet && mode === "boundary" && boundaryIndent !== null) {
        if (anyBullet[1]!.length <= boundaryIndent) {
          mode = "style";
          boundaryIndent = null;
        }
      }
    }
    const spokenHintMatch = /^\s*[-*]\s+\*\*(?:口语边界|称呼规则)\*\*[：:]\s*(.+)$/u.exec(line);
    if (spokenHintMatch) {
      phoneHints.push(spokenHintMatch[1]!.trim());
    }
    if (mode === "boundary") boundaryLines.push(line);
    else styleLines.push(line);
  }

  return {
    style: styleLines.join("\n").trim(),
    boundary: boundaryLines.join("\n").trim(),
    phoneVoiceHint: phoneHints.join(" "),
    triggerText: extracted.triggerText,
  };
}

function parseGreetingsSection(content: string, stageId: string): StageCardGreeting[] {
  const lines = content.split("\n");
  const greetings: StageCardGreeting[] = [];
  let curTitle = "";
  let buf: string[] = [];
  const flush = () => {
    const body = buf.join("\n").trim();
    buf = [];
    if (!body) return;
    greetings.push({
      id: `greet_${greetings.length + 1}`,
      title: curTitle || `开场白 ${greetings.length + 1}`,
      content: body,
      stageId,
    });
  };
  for (const line of lines) {
    const h3 = /^\s*###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      flush();
      curTitle = h3[1]!.trim();
      continue;
    }
    buf.push(line);
  }
  flush();
  return greetings;
}

function splitSingleMarkdownIntoMultiStageBlocks(raw: string): string[] {
  const lines = raw.split("\n");
  const blocks: string[][] = [];
  let inFence = false;
  let current: string[] = [];
  let h1Count = 0;

  for (const line of lines) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && /^\s{0,3}#\s+/.test(line)) {
      h1Count += 1;
      if (h1Count > 1 && current.some((l) => l.trim().length > 0)) {
        blocks.push(current);
        current = [];
      }
    }
    current.push(line);
  }
  if (current.some((l) => l.trim().length > 0)) {
    blocks.push(current);
  }
  return blocks.map((b) => b.join("\n"));
}

function inferCharacterAndStageMeta(
  h1Title: string,
  fileName: string,
  fm: ParsedMarkdownFrontmatter,
  fallbackOrder: number,
): { charName: string; stageTitle: string; order: number; stageId: string } {
  const cleanH1 = h1Title
    .replace(/^角色指令集[：:]\s*/u, "")
    .replace(/\s*\([A-Za-z\s.-]+\)\s*/g, " ")
    .trim();

  // 解析 "千叶诗织 —— 阶段一：相识期" 或 "阶段二：..."
  const dashSplit = cleanH1.split(/\s*[—–-]{2,}\s*/u);
  let charName = dashSplit.length >= 2 ? dashSplit[0]!.trim() : "";
  let stageTitle = fm.title ?? (dashSplit.length >= 2 ? dashSplit.slice(1).join(" —— ").trim() : cleanH1);

  let order = fm.order ?? null;
  if (order === null) {
    const h1Ord = /(?:阶段|第)\s*([一二三四五六七八九十\d]+)/u.exec(stageTitle || cleanH1);
    if (h1Ord) order = parseChineseOrArabicOrder(h1Ord[1]!);
  }
  if (order === null) {
    const fileOrd = /(?:stage|phase|chapter|ch|阶段)[_-]?(\d+)/iu.exec(fileName);
    if (fileOrd) order = Number(fileOrd[1]!);
  }
  const finalOrder = order ?? fallbackOrder;
  const stageId = fm.stageId ?? `stage_${finalOrder}`;
  if (!charName) {
    charName = fileName.replace(/\.(?:md|markdown|txt)$/iu, "").replace(/[_-]?stage[_-]?\d+$/iu, "").trim() || "角色";
  }
  if (!stageTitle) stageTitle = `阶段 ${finalOrder}`;
  return { charName, stageTitle, order: finalOrder, stageId };
}

export function parseMarkdownUnits(
  units: Array<{ fileName: string; text: string }>,
  forStageAppend: boolean,
  defaultStageId?: string,
): RoleCardParsePreview {
  const expanded: Array<{ fileName: string; text: string }> = [];
  for (const unit of units) {
    const normalized = normalizeTextInput(unit.text);
    const pieces = splitSingleMarkdownIntoMultiStageBlocks(normalized);
    for (const piece of pieces) {
      expanded.push({ fileName: unit.fileName, text: piece });
    }
  }

  interface StageDraft {
    meta: { charName: string; stageTitle: string; order: number; stageId: string };
    fm: ParsedMarkdownFrontmatter;
    stage: StageCardItem;
    triggerText: string;
    greetings: StageCardGreeting[];
    isStructured: boolean;
    rawFileName: string;
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const drafts: StageDraft[] = expanded.map((unit, idx) => {
    const fm = parseSimpleFrontmatter(unit.text);
    const { h1Title, preamble, h2Sections } = splitMarkdownSections(fm.body);
    const meta = inferCharacterAndStageMeta(h1Title, unit.fileName, fm, idx + 1);

    const hasRecognizedStructuredH2 = h2Sections.some((sec) =>
      /(?:参数|锚点|设定|决策树|IF-THEN|节奏|收束|输出格式|双轨|门控|示例|范例|profile|behavior|style|example)/iu.test(
        normalizeH2Label(sec.title),
      ),
    );

    if (!hasRecognizedStructuredH2) {
      // 普通自由 .md/.txt 仍保留原章节，仅提取明确标记的示例、开场白和流转条件。
      const extraProfile: string[] = [];
      if (h1Title) extraProfile.push(`# ${h1Title}`);
      if (preamble) extraProfile.push(preamble);
      const examples: StageExampleItem[] = [];
      const greetings: StageCardGreeting[] = [];
      const triggers: string[] = [];

      for (const sec of h2Sections) {
        const label = normalizeH2Label(sec.title);
        if (/^(?:对话示例|示例对话|示例|example)/iu.test(label)) {
          examples.push(...parseDialogueExampleBlocks(sec.content));
        } else if (/^(?:开场白|首条消息|opening|first message)/iu.test(label)) {
          greetings.push(...parseGreetingsSection(sec.content, meta.stageId));
        } else if (sec.content && fm.transitions === undefined && STAGE_TRIGGER_SECTION_LABEL.test(label)) {
          triggers.push(readDedicatedStageTriggerSection(sec.content));
        } else {
          extraProfile.push(`## ${sec.title}\n${sec.content}`);
        }
      }
      return {
        meta,
        fm,
        rawFileName: unit.fileName,
        isStructured: false,
        triggerText: triggers.join("\n"),
        greetings,
        stage: {
          stageId: meta.stageId,
          order: meta.order,
          title: meta.stageTitle,
          ...(fm.pov ? { pov: fm.pov } : {}),
          profile: extraProfile.join("\n\n").trim() || (triggers.length ? meta.stageTitle : fm.body.trim()),
          examples,
          transitions: fm.transitions ?? [],
        },
      };
    }

    const profileParts: string[] = preamble ? [preamble] : [];
    const appearanceParts: string[] = [];
    const behaviorParts: string[] = [];
    const styleParts: string[] = [];
    const boundaryParts: string[] = [];
    const phoneVoiceHints: string[] = [];
    const examples: StageExampleItem[] = [];
    const extraSections: StageExtraSection[] = [];
    const greetings: StageCardGreeting[] = [];
    const triggers: string[] = [];

    for (const sec of h2Sections) {
      const label = normalizeH2Label(sec.title);
      if (STAGE_TRIGGER_SECTION_LABEL.test(label) ||
          /(?:阶段升级触发器|阶段转换|流转触发|stage transition|transition trigger)/iu.test(label)) {
        const trigText = readDedicatedStageTriggerSection(sec.content);
        if (trigText) triggers.push(trigText);
      } else if (/(?:参数|锚点|身份|设定|profile|identity|anchor)/iu.test(label)) {
        const extracted = extractStageTriggers(sec.content);
        if (extracted.triggerText) triggers.push(extracted.triggerText);
        const split = splitProfileAndAppearance(extracted.cleanedContent);
        if (split.profile) profileParts.push(split.profile);
        if (split.appearance) appearanceParts.push(split.appearance);
      } else if (/(?:决策树|IF-THEN|节奏|收束|自适应|模块|战斗|规则|behavior|strategy)/iu.test(label)) {
        const extracted = extractStageTriggers(sec.content);
        if (extracted.triggerText) triggers.push(extracted.triggerText);
        if (extracted.cleanedContent) {
          behaviorParts.push(`【${sec.title}】\n${extracted.cleanedContent}`);
        }
      } else if (/(?:输出格式|双轨|门控|权限|抓手|护栏|style|boundary|guardrail)/iu.test(label)) {
        const split = splitStyleBoundaryAndTrigger(sec.content);
        if (split.style) styleParts.push(split.style);
        if (split.boundary) boundaryParts.push(split.boundary);
        if (split.phoneVoiceHint) phoneVoiceHints.push(split.phoneVoiceHint);
        if (split.triggerText) triggers.push(split.triggerText);
      } else if (/(?:示例|范例|样例|example|dialogue)/iu.test(label)) {
        examples.push(...parseDialogueExampleBlocks(sec.content));
      } else if (/(?:开场白|首条消息|opening|first message)/iu.test(label)) {
        greetings.push(...parseGreetingsSection(sec.content, meta.stageId));
      } else {
        const extracted = extractStageTriggers(sec.content);
        if (extracted.triggerText) triggers.push(extracted.triggerText);
        if (extracted.cleanedContent) {
          extraSections.push({ title: sec.title, content: extracted.cleanedContent });
        }
      }
    }

    const stage: StageCardItem = {
      stageId: meta.stageId,
      order: meta.order,
      title: meta.stageTitle,
      ...(fm.pov ? { pov: fm.pov } : {}),
      profile: profileParts.join("\n\n").trim() || meta.stageTitle,
      ...(appearanceParts.length > 0 ? { appearance: appearanceParts.join("\n\n") } : {}),
      ...(behaviorParts.length > 0 ? { behavior: behaviorParts.join("\n\n") } : {}),
      ...(boundaryParts.length > 0 ? { boundary: boundaryParts.join("\n\n") } : {}),
      ...(styleParts.length > 0 ? { style: styleParts.join("\n\n") } : {}),
      ...(phoneVoiceHints.length > 0 ? { phoneVoiceHint: phoneVoiceHints.join(" ") } : {}),
      ...(extraSections.length > 0 ? { extraSections } : {}),
      examples,
      transitions: fm.transitions ?? [],
    };

    return {
      meta,
      fm,
      rawFileName: unit.fileName,
      isStructured: true,
      triggerText: triggers.join("\n").trim(),
      greetings,
      stage,
    };
  });

  // 按 order -> 文件名数值排序
  drafts.sort((a, b) => {
    if (a.meta.order !== b.meta.order) return a.meta.order - b.meta.order;
    return collator.compare(a.rawFileName, b.rawFileName);
  });

  // 显式流转引用作者的阶段 ID，不能按文件顺序替作者分配 ID。
  const sourceByStage = new Map<string, string[]>();
  for (const draft of drafts) {
    const id = draft.stage.stageId.trim();
    const sources = sourceByStage.get(id) ?? [];
    sources.push(draft.rawFileName);
    sourceByStage.set(id, sources);
  }
  for (const [stageId, fileNames] of sourceByStage) {
    if (fileNames.length > 1) {
      throw new AppError(
        400,
        "STAGE_CARD_DUPLICATE_STAGE_ID",
        `阶段 ID「${stageId}」重复（${fileNames.join("、")}）。请选择其中一个文件后重新预览；如确需保留多个独立阶段，请先修改 stageId 和对应 transitions 引用。`,
        { stageId, fileNames },
      );
    }
  }
  for (let i = 0; i < drafts.length; i += 1) {
    const d = drafts[i]!;
    d.stage.order = i + 1;
  }

  // 解析默认线性 transitions 与终局 terminalNote
  for (let i = 0; i < drafts.length; i += 1) {
    const d = drafts[i]!;
    if (d.fm.transitions !== undefined && d.fm.body.includes(FULL_TRIGGER_LABEL) && d.triggerText) {
      // 只有内容一致时才允许合并两个来源，避免文件头悄悄覆盖作者的规则。
      const expected = d.fm.transitions.map(rule => rule.trigger).join("\n");
      if (!expected && declaresCurrentStageTerminal(d.triggerText)) {
        d.stage.terminalNote = d.triggerText;
      } else if (expected !== d.triggerText) {
        throw new AppError(400, "STAGE_TRIGGER_MISMATCH",
          d.rawFileName + " 的阶段触发器与文件头不一致", { stageId: d.stage.stageId, expected, actual: d.triggerText });
      }
    }
    if (d.fm.transitions !== undefined) continue;
    const trig = d.triggerText;
    if (!trig) continue;
    if (declaresCurrentStageTerminal(trig) || (!forStageAppend && i === drafts.length - 1)) {
      d.stage.terminalNote = trig;
    } else if (forStageAppend) {
      d.stage.extraSections = [...(d.stage.extraSections ?? []), { title: "流转原文", content: trig }];
    } else {
      d.stage.transitions = [
        {
          toStageId: drafts[i + 1]!.stage.stageId,
          trigger: trig,
        },
      ];
    }
  }

  const isAnyStructured = drafts.some((d) => d.isStructured);
  const allGreetings = drafts.flatMap((d, idx) =>
    d.greetings.map((g, gi) => ({
      ...g, id: forStageAppend ? `md_${stageSourceHash(d.stage.stageId)}_g${gi + 1}` : `greet_${idx + 1}_${gi + 1}`,
    })),
  );
  const firstMeta = drafts[0]!.meta;

  const stageCardSet = parseNowadaysStageCardSet({
    spec: STAGE_CARD_BUNDLE_SPEC,
    name: firstMeta.charName,
    defaultStageId: defaultStageId ?? drafts[0]!.stage.stageId,
    stages: drafts.map((d) => d.stage),
    greetings: allGreetings,
  }, { allowExternalTransitions: forStageAppend });

  return {
    detectedFormat: isAnyStructured ? "structured_markdown" : "plain_markdown",
    stageCardSet,
    summaryText: buildStageCardSummaryText(stageCardSet),
    worldbooks: [],
    worldbookPreview: null,
    portrait: null,
    warnings: collectPreviewWarnings(stageCardSet, forStageAppend),
  };
}

function stageSourceHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** 酒馆协议无阶段标识；按保留的阶段内容生成标识，整卡开场白不参与阶段追加。 */
function prepareTavernStageAppend(preview: RoleCardParsePreview, forStageAppend: boolean): RoleCardParsePreview {
  if (!forStageAppend) return preview;
  const card = preview.stageCardSet;
  const stage = { ...card.stages[0]!, title: card.name };
  const stageId = `tavern_${stageSourceHash(JSON.stringify(stage))}`;
  const stageCardSet: NowadaysStageCardSet = {
    ...card,
    defaultStageId: stageId,
    stages: [{ ...stage, stageId }],
    greetings: [],
  };
  return {
    ...preview, stageCardSet, summaryText: buildStageCardSummaryText(stageCardSet),
    worldbooks: [], worldbookPreview: null, portrait: null,
    warnings: collectPreviewWarnings(stageCardSet, true),
  };
}

/**
 * 四格式统一角色卡解析入口（只读预览，零副作用）：
 * 1) Nowadays JSON (`nowadays.stage-card-bundle/v1`)；
 * 2) 结构化 Markdown（单文件或多选阶段文件）；
 * 3) SillyTavern V2/V3 JSON 与 PNG；
 * 4) 普通自由 `.md`/`.txt` 无损兜底。
 */
export async function parseRoleCardFiles(
  files: readonly RoleCardUploadFile[],
  { forStageAppend = false }: { forStageAppend?: boolean } = {},
): Promise<RoleCardParsePreview> {
  if (files.length === 0) {
    throw new AppError(400, "ROLE_CARD_EMPTY", "请至少选择一份角色卡文件");
  }

  if (files.length === 1) {
    const file = files[0]!;
    const lowerName = file.fileName.toLowerCase();
    const isPng =
      lowerName.endsWith(".png") ||
      file.mediaType === "image/png" ||
      (file.data.length >= 8 && file.data.subarray(0, 8).equals(PNG_SIGNATURE));

    if (isPng) {
      const inspected = await inspectImage(file.data, file.fileName);
      const rawCard = extractSillyTavernJsonFromPng(file.data);
      const portrait: RoleCardPortraitPreview = {
        fileName: file.fileName,
        mediaType: inspected.mediaType,
        width: inspected.width,
        height: inspected.height,
        dataBase64: file.data.toString("base64"),
      };
      return prepareTavernStageAppend(parseSillyTavernJsonPayload(rawCard, file.fileName, portrait), forStageAppend);
    }

    const text = normalizeTextInput(file.data.toString("utf8"));
    const trimmed = text.trim();
    if (lowerName.endsWith(".json") || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
      let json: unknown;
      try {
        json = JSON.parse(trimmed);
      } catch {
        throw new AppError(400, "ROLE_CARD_JSON_INVALID", "JSON 文件语法无法解析");
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        throw new AppError(400, "ROLE_CARD_JSON_INVALID", "JSON 角色卡根节点须为对象");
      }
      const record = json as Record<string, unknown>;
      if (record.spec === STAGE_CARD_BUNDLE_SPEC) {
        const stageCardSet = parseNowadaysStageCardSet(record, { allowExternalTransitions: forStageAppend });
        const worldbooks: Worldbook[] = [];
        if (!forStageAppend && record.worldbooks !== undefined) {
          const wbParsed = worldbooksSchema.safeParse(record.worldbooks);
          if (!wbParsed.success) {
            throw new AppError(400, "STAGE_CARD_WORLDBOOK_INVALID", "阶段包附带的世界书格式无效");
          }
          worldbooks.push(...wbParsed.data);
        }
        return {
          detectedFormat: "nowadays_json",
          stageCardSet,
          summaryText: buildStageCardSummaryText(stageCardSet),
          worldbooks,
          worldbookPreview: null,
          portrait: null,
          warnings: collectPreviewWarnings(stageCardSet, forStageAppend),
        };
      }
      return prepareTavernStageAppend(parseSillyTavernJsonPayload(record, file.fileName, null), forStageAppend);
    }

    return parseMarkdownUnits([{ fileName: file.fileName, text }], forStageAppend);
  }

  // 多文件批量上传仅支持 Markdown/TXT 阶段组
  const mdUnits = files.map((file) => {
    const lower = file.fileName.toLowerCase();
    if (lower.endsWith(".png") || lower.endsWith(".json")) {
      throw new AppError(
        400,
        "ROLE_CARD_BATCH_FORMAT_UNSUPPORTED",
        "多文件批量导入仅支持 Markdown / TXT 阶段卡；JSON 或 PNG 角色卡请单文件导入。",
      );
    }
    return { fileName: file.fileName, text: file.data.toString("utf8") };
  });
  return parseMarkdownUnits(mdUnits, forStageAppend);
}

/**
 * 构建可选「AI 辅助结构化整理」ModelRequest：
 * 只负责把自由文本归类到 NowadaysStageCardSet 规范槽位并抽取流转条件，严禁删减或改写原文。
 */
export function buildAssistNormalizeModelRequest(input: {
  modelName: string;
  rawText: string;
  fileName?: string | undefined;
}): ModelRequest {
  const system = [
    "你是角色卡结构化归类器。唯一职责是将用户提供的原始角色卡/设定文本原封不动归类为 `nowadays.stage-card-bundle/v1` JSON。",
    "严格铁律：",
    "1. 只做槽位归类（profile / appearance / behavior / style / boundary / extraSections / examples / greetings / transitions）与阶段流转条件抽取。",
    "2. 严禁删减、缩写、柔和化、审查、润色或改写作者原文的哪怕一个词（包括敏感/亲密描写或规则条款）。",
    "3. transitions 只整理阶段目标与条件的归属。trigger 逐字引用完整的成立条件句，exclude 逐字引用完整的例外或不成立条件句，保留限定、否定、必要前提、先后顺序和原有标点。不要缩成关键词，也不要把例外改成成立条件。",
    "4. 无法归类的段落放入 extraSections，不要丢弃。",
    "5. 每个阶段都必须填写 profile；原文没有该段资料时用空字符串。没有示例或问候时，examples 和 greetings 用空数组。没有实际内容的可选字段省略。每条流转的 toStageId 必须出现在 stages 中。以下示范只说明格式，实际阶段和文字以原卡为准。",
    "6. 仅输出一段合法 JSON，不要附加解释文字。完整格式示例：",
    JSON.stringify({
      spec: STAGE_CARD_BUNDLE_SPEC,
      name: "示范角色",
      defaultStageId: "stage_1",
      stages: [
        {
          stageId: "stage_1", order: 1, title: "待确认", profile: "",
          examples: [],
          transitions: [{ toStageId: "stage_2", trigger: "双方当场确认后，才进入下一阶段。", exclude: "托人转告时不算确认。" }],
        },
        {
          stageId: "stage_2", order: 2, title: "已确认", profile: "",
          examples: [], transitions: [],
        },
      ],
      greetings: [],
    }),
  ].join("\n");

  return {
    modelName: input.modelName,
    system,
    tools: [],
    messages: [
      {
        role: "user",
        content: `文件名：${input.fileName ?? "untitled.md"}\n以下是待结构化归类的完整原始角色卡正文（请一字不漏保持原文语义）：\n\n${input.rawText}`,
        source: { currentUserRequest: true },
      },
    ],
    maxOutputTokens: 8192,
  };
}

function restoreUniqueAssistConditionLines(card: NowadaysStageCardSet, rawText: string): NowadaysStageCardSet {
  const lines = rawText.split(/\r\n?|\n/u).map((line) => line.trim());
  const claims = new Map<number, Array<{ rule: StageTransitionRule; field: "trigger" | "exclude" }>>();
  const stages = card.stages.map((stage) => ({
    ...stage, transitions: stage.transitions.map((rule) => ({ ...rule })),
  }));

  for (const stage of stages) {
    for (const rule of stage.transitions) {
      for (const field of ["trigger", "exclude"] as const) {
        const fragment = rule[field];
        if (!fragment || /[\r\n]/u.test(fragment)) continue;
        let match: number | undefined;
        for (const [index, line] of lines.entries()) {
          const offset = line.indexOf(fragment);
          if (offset === -1) continue;
          if (match !== undefined || offset !== line.lastIndexOf(fragment)) {
            match = undefined;
            break;
          }
          match = index;
        }
        if (match === undefined) continue;
        const entries = claims.get(match) ?? [];
        entries.push({ rule, field });
        claims.set(match, entries);
      }
    }
  }
  for (const [lineIndex, entries] of claims) {
    if (entries.length !== 1) continue;
    const { rule, field } = entries[0]!;
    const line = lines[lineIndex]!;
    const fragment = rule[field]!;
    const offset = line.indexOf(fragment);
    // 多句混排以及英数字词内部的误命中保留模型原值，由预览时人工确认。
    if (/[。！？.!?](?:\s+|(?=[^\s.。！？!?]))\S/u.test(line) ||
      (/[a-z0-9]$/iu.test(line.slice(0, offset)) && /^[a-z0-9]/iu.test(fragment)) ||
      (/[a-z0-9]$/iu.test(fragment) && /^[a-z0-9]/iu.test(line.slice(offset + fragment.length)))) continue;
    rule[field] = line;
  }
  const restored = { ...card, stages };
  return nowadaysStageCardSetSchema.safeParse(restored).success ? restored : card;
}

export function parseAssistNormalizeOutput(rawModelOutput: string, rawText?: string): NowadaysStageCardSet {
  const trimmed = rawModelOutput.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidateText = (fenced ? fenced[1]! : trimmed).trim();
  const start = candidateText.indexOf("{");
  const end = candidateText.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new AppError(422, "ROLE_CARD_ASSIST_INVALID_JSON", "AI 结构化整理未返回合法 JSON 对象");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(candidateText.slice(start, end + 1));
  } catch {
    throw new AppError(422, "ROLE_CARD_ASSIST_INVALID_JSON", "AI 结构化整理返回 JSON 解析失败");
  }
  const card = parseNowadaysStageCardSet(parsedJson);
  return rawText === undefined ? card : restoreUniqueAssistConditionLines(card, rawText);
}

export const assistNormalizeBodySchema = z.object({
  rawText: z.string().trim().min(1).max(400_000),
  fileName: z.string().trim().max(260).optional(),
  resourceId: z.string().trim().min(1).max(100),
  modelName: z.string().trim().min(1).max(300),
  roleId: z.string().trim().min(1).max(100).optional(),
});
