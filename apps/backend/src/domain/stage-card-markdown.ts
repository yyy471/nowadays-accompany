import { createHash } from "node:crypto";
import { AppError } from "./errors.js";
import {
  buildStageCardSummaryText,
  parseNowadaysStageCardSet,
  STAGE_CARD_BUNDLE_SPEC,
  type NowadaysStageCardSet,
  type StageCardGreeting,
  type StageCardItem,
  type StageExampleItem,
  type StageExtraSection,
  type StageTransitionRule,
} from "./stage-card.js";
import type { Worldbook, WorldbookImportResult } from "./worldbook.js";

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

export function normalizeTextInput(raw: string): string {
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

export function collectPreviewWarnings(card: NowadaysStageCardSet, forStageAppend = false): string[] {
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
  triggerText: string;
} {
  const extracted = extractStageTriggers(content);
  const lines = extracted.cleanedContent.split("\n");
  const styleLines: string[] = [];
  const boundaryLines: string[] = [];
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
    if (mode === "boundary") boundaryLines.push(line);
    else styleLines.push(line);
  }

  return {
    style: styleLines.join("\n").trim(),
    boundary: boundaryLines.join("\n").trim(),
    triggerText: extracted.triggerText,
  };
}

/** 只从作者标明的说话方式和称呼取短信口吻，禁用旁白、动作和演出节拍。 */
export function resolveStagePhoneVoiceHint(stage: Pick<StageCardItem, "style" | "boundary" | "phoneVoiceHint">): string | undefined {
  const configured = stage.phoneVoiceHint?.trim();
  if (!stage.style && !stage.boundary) return configured;
  const legacy: string[] = [];
  const spoken: string[] = [];
  const phone: string[] = [];
  const register: string[] = [];
  const staging = /动作|镜头|场景|旁白|走位|描写|演出|分镜|拆拍|节拍|话外音|台上|舞台|星号|表演时/u;
  const spokenOnly = (value: string) => !staging.test(value.replace(
    /(?:不写|不加|不用|不要|禁止|无需|省略)(?:任何)?(?:星号|动作|旁白)(?:[和及、](?:星号|动作|旁白))*/gu, ""));
  let narrativeIndent: number | null = null;
  let voiceGroup: { indent: number; hints: string[] } | null = null;
  // 原先也允许把称呼与口语边界写在关系门控下，仅取明确标为口吻的条目。
  const boundaryHints = (stage.boundary ?? "").split("\n").map((line) => line.trim())
    .filter((line) => /^[-*]\s+\*\*(?:口语边界|称呼规则|手机口吻|短信口吻)\*\*[：:]/u.test(line));
  for (const line of [...(stage.style ?? "").split("\n"), ...boundaryHints]) {
    if (!line.trim()) continue;
    const indent = lineLeadingSpaces(line);
    if (narrativeIndent !== null && indent > narrativeIndent) continue;
    narrativeIndent = null;
    if (voiceGroup && indent <= voiceGroup.indent) voiceGroup = null;
    const bullet = /^\s*[-*]\s+\*\*([^*]+)\*\*\s*(?:[：:]\s*(.*))?$/u.exec(line);
    if (!bullet) {
      // 作者可以用编号和斜体小标题来区分主语体与按情境出现的次语体。
      // 连同适用条件保留整行，避免把偶尔的调侃变成每句话的固定尾音。
      const numbered = /^\s*\d+[.、)]\s*\*{1,2}([^*]+)\*{1,2}[：:]\s*(.+)$/u.exec(line);
      if (voiceGroup && numbered) {
        const [, label, value] = numbered;
        if (spokenOnly(line) && !line.includes("格式") && (
          voiceGroup.hints === phone || /日常|口语|称呼|语气|语感|白话|措辞|方言|雅致|调侃|语体/u.test(label!)
        )) {
          (voiceGroup.hints === phone ? phone : register).push(label + "：" + value);
        }
        continue;
      }
      // 作者可能把日常口吻和特定现场的表演要求分项写在一个标题下。
      const sub = /^\s*[-*]\s+(.+)$/u.exec(line)?.[1]?.trim();
      if (voiceGroup && sub && spokenOnly(sub) &&
          (voiceGroup.hints === phone || /^(?:日常|平时|平日|语言|句式|措辞|口语|称呼|语气|语感)/u.test(sub))) {
        voiceGroup.hints.push(sub);
      }
      continue;
    }
    const label = bullet[1]!.trim();
    const raw = bullet[2]?.trim();
    const value = raw && spokenOnly(raw) ? raw : undefined;
    if (staging.test(label) || /格式|示例/u.test(label)) {
      narrativeIndent = indent;
      continue;
    }
    if (value && /^(?:口语边界|称呼规则)$/u.test(label)) legacy.push(value);
    if (voiceGroup && voiceGroup.hints === phone) {
      if (value) phone.push(value);
      continue;
    }
    if (/(?:手机|短信|线上)(?:口吻|语气|语感|用语|称呼|语体)/u.test(label)) {
      voiceGroup = { indent, hints: phone };
    } else if (/(?:口语|口吻|语感|语气|语体|白话|雅白|措辞|方言|称呼|称谓|说话风格|台词风格|语言风格)/u.test(label)) {
      voiceGroup = { indent, hints: spoken };
    } else continue;
    if (value) voiceGroup.hints.push(value);
  }
  // 旧版只抽取两个固定标题。仅在保存值逐字等于旧版推导值时补齐，保留手写的手机口吻。
  const legacyHint = legacy.join(" ");
  const previous = [...new Set(spoken)].join(" ");
  if (configured && configured !== legacyHint && !(register.length && configured === previous)) return configured;
  const hint = [...new Set(phone.length ? phone : [...register, ...spoken])].join(" ");
  if (hint && hint.length <= 2_000) return hint;
  if (register.length && previous.length && previous.length <= 2_000) return configured ?? previous;
  return configured || (legacyHint.length <= 2_000 ? legacyHint : "") || undefined;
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

    const style = styleParts.join("\n\n");
    const boundary = boundaryParts.join("\n\n");
    const phoneVoiceHint = resolveStagePhoneVoiceHint({ style, boundary });
    const stage: StageCardItem = {
      stageId: meta.stageId,
      order: meta.order,
      title: meta.stageTitle,
      ...(fm.pov ? { pov: fm.pov } : {}),
      profile: profileParts.join("\n\n").trim() || meta.stageTitle,
      ...(appearanceParts.length > 0 ? { appearance: appearanceParts.join("\n\n") } : {}),
      ...(behaviorParts.length > 0 ? { behavior: behaviorParts.join("\n\n") } : {}),
      ...(boundary ? { boundary } : {}),
      ...(style ? { style } : {}),
      ...(phoneVoiceHint ? { phoneVoiceHint } : {}),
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

export function stageSourceHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}
