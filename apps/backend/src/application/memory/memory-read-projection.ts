import type { MemoryDelivery } from "../../domain/model.js";
import type { DiarySegmentView } from "../../domain/memory.js";
import { TOOL_RESULT_LIMIT } from "../../domain/tool-outcome.js";

export const diaryOrigin = "你自己的私人日记，不能据此推断对方知情。";

/** 保留分段凭据和码点偏移。直接截 JSON 会把日记编号和续读位置埋在不完整的字符串里。 */
export function diaryToolPage(segment: DiarySegmentView) {
  const page = { action: "diary", ...segment };
  const fits = (value: unknown) => Array.from(JSON.stringify(value)).length <= TOOL_RESULT_LIMIT;
  if (fits(page)) return page;
  const { diaryId, experienceDate, totalChars, fromChar } = segment;
  const chars = Array.from(segment.content);
  const part = (n: number) => ({ action: "diary", diaryId, experienceDate, totalChars, fromChar,
    content: chars.slice(0, n).join(""), toChar: fromChar + n, hasMore: fromChar + n < totalChars });
  let low = 0, high = Math.min(TOOL_RESULT_LIMIT, chars.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(part(middle))) low = middle;
    else high = middle - 1;
  }
  return part(low);
}

/** 只有真实记忆文字落入摘录时才记账，编号、JSON 键和回查提示不算。 */
export function readsInExcerpt(content: string, name: string, reads: readonly MemoryDelivery[], from: number, to: number): MemoryDelivery[] {
  if (!reads.length || to <= from) return [];
  if (from === 0 && to >= content.length) return [...reads];
  const result = JSON.parse(content).result;
  if (!result || result.truncated || name === "history_lookup") return [];
  const isSearch = name === "memory_search" || (name === "memory_query" && result.action === "search");
  const parts = isSearch ? result.items : [result];
  if (!Array.isArray(parts) || parts.length !== reads.length) return [];
  let next = 0;
  return reads.filter((_read, index) => {
    const part = JSON.stringify(parts[index]);
    const offset = content.indexOf(part, next);
    if (offset < 0) return false;
    next = offset + part.length;
    for (const hit of part.matchAll(/"(?:title|snippet|summary|subjectiveExperience|content|text|quoteContext)"\s*:\s*"((?:\\.|[^"\\])+)"/g)) {
      const end = offset + hit.index + hit[0].length - 1;
      if (end > from && end - hit[1]!.length < to) return true;
    }
    return false;
  });
}

/** 老库回执只有业务结果，通过正式工具的返回字段恢复记录标识（兼容旧名与合并后的 memory_query）。 */
export function savedMemoryReads(name: string, result: Record<string, unknown> | undefined): MemoryDelivery[] {
  if (!result) return [];
  const action = typeof result.action === "string" ? result.action : undefined;
  if (
    (name === "memory_search" ||
      (name === "memory_query" && (action === "search" || (!action && typeof result.retrievalId === "string")))) &&
    Array.isArray(result.items)
  ) {
    return result.items.flatMap(item => {
      if (!item || !["event","daily_summary","diary"].includes(item.type) || typeof item.id !== "string") return [];
      return [{ type: item.type, id: item.id, ...(typeof result.retrievalId === "string" && { retrievalId: result.retrievalId }) }];
    });
  }
  if (
    (name === "memory_event" || (name === "memory_query" && (action === "event" || !action))) &&
    typeof result.eventId === "string"
  ) {
    return [{ type: "event", id: result.eventId }];
  }
  if (
    (name === "memory_summary" ||
      (name === "memory_summary_evidence" && Array.isArray(result.items) && result.items.length > 0) ||
      (name === "memory_query" &&
        (action === "summary" ||
          (action === "summary_evidence" && Array.isArray(result.items) && result.items.length > 0)))) &&
    typeof result.summaryId === "string"
  ) {
    return [{ type: "daily_summary", id: result.summaryId }];
  }
  if (
    (name === "memory_diary" || (name === "memory_query" && (action === "diary" || !action))) &&
    typeof result.diaryId === "string" &&
    result.content
  ) {
    return [{ type: "diary", id: result.diaryId }];
  }
  return [];
}
