import { z } from "zod";
import { sharesDetail } from "./dialogue-fact-classifier.js";
import { elapsedSceneDate, playerEvidenceSpans, sceneClockField, sceneDatePrefix, sceneWeekday } from "./player-input.js";
import { onlyDenied, playerStatement, preservesNegation, supportsPersonalAttribution } from "./summary-evidence.js";

const key = z.string().trim().min(1).max(200);
export const candidateSchema = z.object({
  subjectId: key, predicate: key, objectId: key.optional(), value: z.string().trim().min(1).max(2000), scopeKey: key,
  cardinality: z.enum(["single", "multiple"]), timeDomain: z.enum(["real_utc", "story"]),
  modality: z.enum(["fact", "plan", "transient", "speculation", "reported", "denial"]),
  validFrom: key, validTo: key.optional(), confidence: z.number().min(0).max(1),
  sourceEvidenceIds: z.array(key).min(1).max(100), locked: z.boolean().optional(),
}).strict();

export const memoryDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add"), candidate: candidateSchema }).strict(),
  z.object({ kind: z.literal("update"), previousId: key, candidate: candidateSchema }).strict(),
  z.object({ kind: z.literal("delete"), previousId: key, reason: key }).strict(),
  z.object({ kind: z.literal("noop"), matchedId: key.optional() }).strict(),
]);

export type FactCandidate = Omit<z.infer<typeof candidateSchema>, "sourceEvidenceIds"> & { sourceEvidenceIds: readonly string[] };
export type MemoryDecision =
  | { kind: "add"; candidate: FactCandidate }
  | { kind: "update"; previousId: string; candidate: FactCandidate }
  | { kind: "delete"; previousId: string; reason: string }
  | { kind: "noop"; matchedId?: string | undefined };
export type FactAuthority = "user" | "background";

/** 只看到舞台动作时，原件能证明动作本身，不能证明整理器推断的意愿。正常发言仍可归纳。 */
export function supportsPlayerFact(body: string, value: string, ranges: readonly { fromChar: number; toChar: number }[],
  channel: "scene" | "phone") {
  const chars = Array.from(body);
  const parts = channel === "phone" ? [{ kind: "speech", text: body, from: 0, to: body.length }] : playerEvidenceSpans(body);
  const attributed = value.replace(/^(?:玩家|用户)(?!们)/u, "");
  const quoted = /^(?:说|问|表示|自述)[：:]?\s*[“「『"](.+)[”」』"][。！!]?$/u.exec(attributed)?.[1];
  const detail = attributed.replace(/^我(?!们)/u, "").replace(/[。！!]$/u, "");
  return ranges.some(range => {
    // 整条正文确定动作边界，只取本批实际读到的范围。存储偏移是码点，分段偏移是 UTF-16。
    const from = chars.slice(0, range.fromChar).join("").length;
    const to = chars.slice(0, range.toChar).join("").length;
    return parts.some(part => {
      if (part.from >= to || part.to <= from || onlyDenied(part.text, detail)) return false;
      const visible = body.slice(Math.max(from, part.from), Math.min(to, part.to));
      if (quoted) return part.kind === "speech" && visible.trim() === quoted;
      // 原件可省去“我把”等起句，不能从“我看见某人做某事”中途截取别人的动作。
      if (part.kind !== "speech") {
        const action = visible.replace(/^我(?!们)/u, "");
        return part.kind === "action" && from <= part.from && !!detail &&
          (action.startsWith(detail) || action.replace(/^[把将]/u, "").startsWith(detail));
      }
      // 混合原件里的无关台词不能为动作补全动机。只核对本人发言，保留第三人称转写和一般归纳。
      if (!preservesNegation(part.text,detail)) return false;
      return visible.split(/(?<=[。！？!?；;\n])/u).some(quote => {
        if (!/[\p{L}\p{N}]/u.test(quote)) return false;
        if (!playerStatement(quote, channel)) return false;
        if (/^\s*[他她它](?!的)/u.test(quote)) return false;
        if (/^\s*我(?:亲眼|亲耳|刚刚?)?(?:看见|看到|听见|听到|目睹)/u.test(quote))
          return !!detail && quote.trimStart().slice(1).startsWith(detail);
        return !!detail && (quote.includes(detail) || sharesDetail(quote, detail)) &&
          supportsPersonalAttribution("用户" + detail, quote);
      });
    });
  });
}

/** 只核对明确归在玩家名下的独立陈述。引号内的句号不拆开，角色的第一人称理解照旧保留。 */
export function groundEventAttributions(text: string, supports: (claim: string) => boolean) {
  if (!/(?:用户|玩家)/u.test(text)) return text;
  const pieces: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|[。！？!?；;\n]+/gu)) {
    if (/^[“「『"]/u.test(match[0])) continue;
    const end = match.index + match[0].length;
    pieces.push(text.slice(start, end));
    start = end;
  }
  pieces.push(text.slice(start));
  return pieces.filter(piece => {
    if (!/^\s*(?:用户|玩家)(?!们)/u.test(piece)) return true;
    return piece.split(/[，,](?=\s*(?:用户|玩家))/u).every(s => supports(s.trim()));
  }).join("").trim();
}

export interface MemoryFactVersion extends FactCandidate {
  roleId: string;
  factVersionId: string;
  recordedFrom: string;
  recordedTo?: string;
  locked: boolean;
  authority: FactAuthority;
  status: "candidate" | "active" | "superseded" | "disputed" | "revoked";
}
export interface FactQuery {
  timeDomain: FactCandidate["timeDomain"];
  at: string;
  recordedAt?: string;
  subjectId?: string;
  predicate?: string;
  scopeKey?: string;
}

const CN_DIGIT: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseStoryOrdinal(raw: string): number | null {
  if (/^\d+$/u.test(raw)) return Number.parseInt(raw, 10);
  if (raw === "十") return 10;
  let total = 0;
  let current = 0;
  let seen = false;
  for (const ch of raw) {
    if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
      seen = true;
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
      seen = true;
    } else if (ch in CN_DIGIT) {
      current = CN_DIGIT[ch]!;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

// 将中文时段统一映射到同日 00:00–23:59 分钟标尺，确保“第2天清晨”与“第2天 18:00”混用时严格单调可比。
const STORY_PERIOD_SPECS: readonly [RegExp, number, number][] = [
  [/凌晨/u, 0, 120],
  [/黎明|破晓/u, 1, 300],
  [/清晨|清早|早晨|早上|早间/u, 2, 420],
  [/上午/u, 3, 570],
  [/中午|晌午|正午/u, 4, 720],
  [/午后|下午/u, 5, 900],
  [/傍晚|黄昏|薄暮/u, 6, 1080],
  [/晚上|夜晚|夜里|夜间|入夜/u, 7, 1230],
  [/深夜|半夜|午夜/u, 8, 1410],
];

const RELATIVE_DAY_SHIFT = /翌日|次日|隔天|隔日|明天|明早|明晚|昨天|前一天|昨日|后天|大后天|\d+天[前后]|[一二两三四五六七八九十]+天[前后]/u;

interface ParsedStoryCoord {
  day: number | null;
  period: number | null;
  minutes: number | null;
  relative: boolean;
}

function parseStoryCoord(raw: string): ParsedStoryCoord {
  const text = raw.trim();
  let day: number | null = null;
  const cnDay = /第\s*([0-9零〇一二两三四五六七八九十百]+)\s*[天日章幕回]/u.exec(text);
  if (cnDay) day = parseStoryOrdinal(cnDay[1]!);
  if (day === null) {
    const enDay = /\b(?:day|chapter|ep(?:isode)?)\s*0*(\d+)\b/iu.exec(text);
    if (enDay) day = Number.parseInt(enDay[1]!, 10);
  }
  let period: number | null = null;
  let periodMinutes: number | null = null;
  for (const [pattern, rank, repMin] of STORY_PERIOD_SPECS) {
    if (pattern.test(text)) {
      period = rank;
      periodMinutes = repMin;
      break;
    }
  }
  let clockMinutes: number | null = null;
  const colonClock = /(?:^|[^\d])(\d{1,2})[:：](\d{2})(?!\d)/u.exec(text);
  if (colonClock) {
    let hour = Number.parseInt(colonClock[1]!, 10);
    const min = Number.parseInt(colonClock[2]!, 10);
    if (period !== null && period >= 5 && hour >= 1 && hour < 12) hour += 12;
    else if (period === 0 && hour === 12) hour = 0;
    clockMinutes = hour * 60 + min;
  } else {
    const cnClock = /([0-9零〇一二两三四五六七八九十]{1,3})\s*[点时](?:半|([0-9零〇一二两三四五六七八九十]{1,3})\s*分?)?/u.exec(text);
    if (cnClock) {
      let hour = parseStoryOrdinal(cnClock[1]!);
      if (hour !== null && hour >= 0 && hour <= 24) {
        const parsedMin = cnClock[0].includes("半") ? 30 : cnClock[2] ? parseStoryOrdinal(cnClock[2]) : 0;
        const min = parsedMin !== null && parsedMin >= 0 && parsedMin < 60 ? parsedMin : 0;
        if (period !== null && period >= 5 && hour >= 1 && hour < 12) hour += 12;
        else if (period === 0 && hour === 12) hour = 0;
        clockMinutes = hour * 60 + min;
      }
    }
  }
  return {
    day,
    period,
    minutes: clockMinutes ?? periodMinutes,
    relative: RELATIVE_DAY_SHIFT.test(text),
  };
}

function formatClock(minutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, minutes));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

const zoned = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
// 无时区的剧情日期只比较玩家给出的字段，不借用设备时区。省略秒和显式零秒是同一刻。
function localStoryDate(value: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2})(?::(\d{2}))?)?$/u.exec(value);
  if (parts) return parts[2] ? `${parts[1]}T${parts[2]}:${parts[3] ?? "00"}` : parts[1];
  // 以具体年月日开场后，玩家也可能只补一个中文时段或钟点。
  if (!/^\d{4}-/u.test(value) || !sceneClockField(value)) return;
  const date = sceneDatePrefix(value);
  const { minutes } = parseStoryCoord(value.slice(date.length));
  return minutes === null ? undefined : date + "T" + formatClock(minutes) + ":00";
}

/** 区间统一为左闭右开。剧情坐标规范化结构化序数/时段/钟点以便 SQLite 约束与自然排序一致，不交给 Date 解释。 */
export function factTime(domain: FactCandidate["timeDomain"], value: string): string {
  if (domain === "story") {
    const text = value.trim();
    if (!text) throw Error("MEMORY_STORY_TIME_REQUIRED");
    if (zoned.test(text)) return text;
    const date = localStoryDate(text);
    if (date) return date;
    const parsed = parseStoryCoord(text);
    if (parsed.day !== null) {
      const dayPart = `第${String(parsed.day).padStart(6, "0")}天`;
      if (parsed.minutes !== null) {
        return `${dayPart} ${formatClock(parsed.minutes)}`;
      }
      return dayPart;
    }
    if (!parsed.relative && parsed.minutes !== null) {
      if (sceneWeekday(text) !== undefined || elapsedSceneDate(text)) return sceneDatePrefix(text) + " " + formatClock(parsed.minutes);
      return `T${formatClock(parsed.minutes)}`;
    }
    return text;
  }
  if (!z.iso.datetime().safeParse(value).success) throw Error("MEMORY_UTC_TIME_INVALID");
  return new Date(value).toISOString();
}

/**
 * 比较两个时间坐标：UTC 直接按规范化 ISO 串排序；剧情时间按结构化序数与统一日内分钟标尺比较，
 * 无法确定先后关系的自由文本返回 null，避免按 UTF-16 字典序错判（如“第2天”>“第10天”）。
 */
export function compareFactTime(domain: FactCandidate["timeDomain"], a: string, b: string): number | null {
  if (domain === "real_utc") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return 0;
  // 不同起点的跨月场记不能只按早晚排序。前一幕是否可见由本窗的换幕快照决定。
  if (elapsedSceneDate(ta) !== elapsedSceneDate(tb)) return null;
  // 含时区的完整时间戳不能退化为同一天的时分。缺少时区的一边也不能擅自补作当地时间。
  if (zoned.test(ta) || zoned.test(tb)) {
    if (!zoned.test(ta) || !zoned.test(tb)) return null;
    const diff = Date.parse(ta) - Date.parse(tb);
    return Number.isFinite(diff) ? Math.sign(diff) : null;
  }
  const isoA = localStoryDate(ta), isoB = localStoryDate(tb);
  if (isoA && isoB) return isoA < isoB ? -1 : isoA > isoB ? 1 : 0;
  if (isoA || isoB) return null;
  const pa = parseStoryCoord(ta);
  const pb = parseStoryCoord(tb);
  if (pa.day !== null && pb.day !== null) {
    if (pa.day !== pb.day) return pa.day < pb.day ? -1 : 1;
    if (pa.minutes !== null && pb.minutes !== null && pa.minutes !== pb.minutes) {
      return pa.minutes < pb.minutes ? -1 : 1;
    }
    // 同日内“第2天”视为当天起点，早于“第2天 07:00 / 傍晚”。
    const specA = pa.minutes !== null ? 1 : 0;
    const specB = pb.minutes !== null ? 1 : 0;
    if (specA !== specB) return specA < specB ? -1 : 1;
    return 0;
  }
  if (pa.day === null && pb.day === null && !pa.relative && !pb.relative) {
    const weekdayA = sceneWeekday(ta), weekdayB = sceneWeekday(tb);
    if (weekdayA !== undefined && weekdayB !== undefined && weekdayA !== weekdayB) {
      return Math.sign(weekdayA - weekdayB);
    }
    if (pa.minutes !== null && pb.minutes !== null && pa.minutes !== pb.minutes) {
      return pa.minutes < pb.minutes ? -1 : 1;
    }
    if (pa.minutes !== null && pb.minutes !== null) return 0;
  }
  return null;
}

/** 区间统一左闭右开 [validFrom, validTo)；剧情域无法确定先后时保守保留未失效事实。 */
export function isFactValidAt(
  domain: FactCandidate["timeDomain"],
  validFrom: string,
  validTo: string | undefined,
  at: string,
): boolean {
  const fromCmp = compareFactTime(domain, validFrom, at);
  if (fromCmp !== null && fromCmp > 0) return false;
  if (validTo !== undefined) {
    const toCmp = compareFactTime(domain, at, validTo);
    if (toCmp !== null && toCmp >= 0) return false;
  }
  return true;
}
