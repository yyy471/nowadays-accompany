import type { ModelMessage } from "../../../../domain/model.js";
import {
  memorySource, messageSource, roomSource, type PromptBlock, type PromptBudgetReport, type PromptSources,
} from "../../../../domain/prompt-budget.js";
import type { DialogueRecall } from "../../dialogue-recall-projection.js";
import { ruleScope, type ContextBlock, type ContextTraceEntry } from "./context-block.js";

const layers = {
  stablePrefix: "core", sessionStable: "session", cycleStable: "cycle",
  optional: "tail", turnRequired: "tail", requiredFooter: "tail",
} as const;

/** 编排层的必选、可选、尾锚在协议上都属于同一动态尾部。 */
export function budgetBlock(block: ContextBlock): PromptBlock {
  const { id, required, content, recall, evidenceIds } = block;
  return {
    id, content, required, layer: layers[block.layer],
    sourceKey: block.sourceKey?.startsWith("rule:") ? ruleScope(block) ?? id
      : block.sourceKey ?? (recall ? memorySource(recall.type, recall.id) : id),
    priority: block.priority,
    ...(evidenceIds?.length && { evidenceIds }),
    reductionPolicy: block.reductionPolicy ?? (required ? "never" : "whole"),
  };
}

export interface MessageGroup {
  messages: ModelMessage[];
  required: boolean;
  active: boolean;
  index: number;
}

/** 原生工具组仅有一个预算单元；不按单条回执的来源拆组。 */
export function messageBlock(group: MessageGroup): PromptBlock {
  const { messages, index, required, active } = group;
  const source = messages[0]!.source;
  const tail = active || source?.currentAppRequest || source?.currentUserRequest || source?.ephemeralEvidence;
  const id = (active ? "tools.group." : tail ? "tail.message." : "history.message.") + index;
  // 同一轮中的每条来句和答复都是独立原件。首句已被查到，不能代表整组都已出现。
  const interaction = !active && messages.length > 1;
  const sourceKey = interaction ? id : source?.messageId ? messageSource(source.messageId) : source?.roomTurnId
    ? roomSource(source.roomTurnId) : source?.evidenceId ?? source?.internalStepKey ?? source?.toolCallId ?? id;
  const evidenceIds = messages.flatMap((m, i) => [m.source?.evidenceId, m.source?.windowSequenceKey,
    (interaction || i > 0) && m.source?.messageId ? messageSource(m.source.messageId) : undefined]).filter((key): key is string => !!key);
  return {
    id, sourceKey, required, content: messages.map(message => message.content).join("\n"),
    layer: tail ? "tail" : "history", priority: required ? 100 : source?.ephemeralEvidence ? 30 : 60,
    reductionPolicy: active ? "bounded" : required ? "never" : "summary",
    ...(interaction && { memberIds: messages.every(m => m.source?.messageId)
      ? messages.map(m => messageSource(m.source!.messageId!)) : [] }),
    ...(evidenceIds.length && { evidenceIds }),
  };
}

/** 合查只改模型视图。已在历史中的原话和回执内重复的摘录保留定位字段，更正的关系仍可核对。 */
export function projectRecallEvidence(
  sources: PromptSources, result: Record<string, unknown>, rows: Pick<DialogueRecall, "messages" | "corrections" | "groupTurns">,
) {
  const retained = new Map<string, string>();
  const excerpts = new Map<string, { offset: number; text: string }[]>();
  const duplicates = new Set<string>();
  const reference = (row: Record<string, unknown>, key: string, more = false) => {
    const text = row.content ?? row.snippet;
    if (typeof text !== "string" || !text) return row;
    const offset = !row.content ? -1 : typeof row.offset === "number" ? row.offset : 0;
    const prior = retained.get(key) ?? sources.original(key);
    const covered = prior === undefined ? sources.has(key) : offset < 0
      ? prior.includes(text.replace(/^…/u, "")) : prior.startsWith(text, offset);
    const repeated = excerpts.get(key)?.some(part => offset < 0 || part.offset < 0
      ? part.text === text : offset >= part.offset && part.text.startsWith(text, offset - part.offset));
    if (!covered && !repeated) {
      // 页片和检索摘要只能复用实际覆盖的部分，不能认领下一页或未见的附件。
      if (more || offset !== 0 || row.nextOffset != null || row.truncated) {
        const seen = excerpts.get(key) ?? [];
        seen.push({ offset, text });
        excerpts.set(key, seen);
      } else retained.set(key, text);
      if (prior && offset === 0 && text.startsWith(prior + "\n")) {
        duplicates.add(key);
        return { ...row, content: text.slice(prior.length), offset: prior.length };
      }
      return row;
    }
    duplicates.add(key);
    const { content: _content, snippet: _snippet, ...metadata } = row;
    return { ...metadata, alreadyAvailable: true };
  };
  const original = (row: unknown, more = false) => {
    if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string" ||
        ("kind" in row && row.kind !== "message")) return row;
    const key = messageSource(row.id);
    return reference({ ...row }, key, more);
  };
  // 主回查可能含有联合原话没有的附件或引用。两者完全相同时仍在标有归属的原话中显示。
  const entry = result.entry as Record<string, unknown> | undefined;
  const richer = entry && typeof entry.content === "string" &&
    [...rows.messages, ...rows.corrections].some(row => row.id === entry.id && row.content !== entry.content);
  const primary = richer ? original(entry, result.nextOffset != null) : undefined;
  const corrections = rows.corrections.map(({ replacementField: _field, ...row }) => reference(row, messageSource(row.id)));
  const messages = rows.messages.map(row => reference({ ...row }, messageSource(row.id)));
  const groupTurns = rows.groupTurns?.map(row => reference(row, roomSource(row.turnId)));
  const evidence = (row: Record<string, unknown>) => {
    if (typeof row.sourceId !== "string") return row;
    if (row.sourceKind === "message") return reference(row, messageSource(row.sourceId));
    if (row.sourceKind === "group_turn") return reference(row, roomSource(row.sourceId));
    return row;
  };
  const projected = result.action === "evidence" ? evidence({ ...result }) : { ...result };
  if (result.action === "summary_evidence" && Array.isArray(result.items)) {
    projected.items = result.items.map(row => row && typeof row === "object" ? evidence(row) : row);
  }
  if (result.entry) projected.entry = primary ?? original(result.entry, result.nextOffset != null);
  for (const field of ["entries", "nearby", "possibleCorrections"]) {
    if (Array.isArray(result[field])) projected[field] = result[field].map(row => original(row));
  }
  return {
    result: projected, messages, corrections, groupTurns,
    commit() {
      for (const [key, text] of retained) sources.retainOriginal(key, text);
      for (const key of duplicates) sources.duplicates.add(key);
    },
  };
}

/** 以最终协议成本及实际选中下标留证，绝不通过在请求中搜索正文来猜测送达。 */
export function budgetReport(input: {
  limit: number; used: number; blocks: readonly ContextBlock[]; trace: readonly ContextTraceEntry[];
  groups: ReadonlyMap<number, PromptBlock>; selected: ReadonlyMap<number, readonly ModelMessage[]>;
  duplicates: ReadonlySet<string>; tools: boolean;
}): PromptBudgetReport {
  const retained = new Set<string>();
  const omitted = new Set<string>();
  const duplicates = new Set(input.duplicates);
  if (input.tools) retained.add("tools.definitions");
  for (const item of input.trace) (item.status === "omitted" ? omitted : retained).add(item.id);
  for (const [index, block] of input.groups) (input.selected.has(index) ? retained : omitted).add(block.id);
  let protectedExamples = 0;
  for (const block of input.blocks) {
    if (!retained.has(block.id)) continue;
    protectedExamples += block.protectedExamples ?? 0;
    for (const source of block.reusedSources ?? []) duplicates.add(source);
  }
  return {
    limit: input.limit, used: input.used, retainedBlocks: [...retained], omittedBlocks: [...omitted],
    duplicateSources: [...duplicates], protectedExamples,
  };
}
