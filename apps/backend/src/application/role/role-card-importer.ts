import zlib from "node:zlib";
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
  type StageExtraSection,
  type StageTransitionRule,
} from "../../domain/stage-card.js";
import {
  collectPreviewWarnings,
  normalizeTextInput,
  parseDialogueExampleBlocks,
  parseMarkdownUnits,
  stageSourceHash,
  type RoleCardParsePreview,
  type RoleCardPortraitPreview,
} from "../../domain/stage-card-markdown.js";
import {
  parseImportedWorldbook,
  worldbooksSchema,
  type Worldbook,
  type WorldbookImportResult,
} from "../../domain/worldbook.js";
import { inspectImage } from "../media/image-inspect.js";

export {
  parseDialogueExampleBlocks,
  parseMarkdownUnits,
  parseSimpleFrontmatter,
  type DetectedCardFormat,
  type RoleCardParsePreview,
  type RoleCardPortraitPreview,
} from "../../domain/stage-card-markdown.js";

export interface RoleCardUploadFile {
  fileName: string;
  mediaType?: string | undefined;
  data: Buffer;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_TEXT_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_PNG_UPLOAD_BYTES = 32 * 1024 * 1024;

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
 * 把原文归类到规范槽位并抽取流转条件。人物选择只能另附于示例，严禁删改原文。
 */
export function buildAssistNormalizeModelRequest(input: {
  modelName: string;
  rawText: string;
  fileName?: string | undefined;
}): ModelRequest {
  const system = [
    "你是角色卡结构化归类器。将用户提供的原始角色卡/设定文本原封不动归类为 `nowadays.stage-card-bundle/v1` JSON。",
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
  target: z.enum(["normalize", "reactions"]).default("normalize"),
  rawText: z.string().trim().min(1).max(400_000),
  fileName: z.string().trim().max(260).optional(),
  resourceId: z.string().trim().min(1).max(100),
  modelName: z.string().trim().min(1).max(300),
  roleId: z.string().trim().min(1).max(100).optional(),
});
