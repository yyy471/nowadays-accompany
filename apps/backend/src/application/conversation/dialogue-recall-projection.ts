import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { ExperienceResolver } from "../memory/experience-resolver.js";
import type { ConversationTool, ConversationToolContext } from "../../domain/conversation.js";
import { MemoryEventNotFoundError, MemorySummaryNotFoundError } from "../../domain/errors.js";
import type { MemorySearchItem } from "../../domain/memory.js";
import type { ModelMessage, ModelToolCall } from "../../domain/model.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { directRoomQuotes, type RoomQuote } from "../../storage/memory/room-memory-store.js";
import type { RoleAccess } from "../role/role-access.js";
import { lookupRecallHistory } from "./conversation-history.js";
import type { RecallHistoryInput, RecallHistoryResult } from "./recall-history-retrieval.js";

type RecallBinding = { roleId: string; executionId: string; revision: number };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function recallArguments(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "memory_query") return args.action === "search" || args.action === "event" ||
    args.action === "evidence" || args.action === "summary" || args.action === "summary_evidence";
  return tool === "history_lookup" && (args.scope === undefined || args.scope === "window" ||
    args.scope === "spoken" || args.scope === "user_quote") &&
    (args.kind === undefined || args.kind === "message" || args.kind === "evidence") &&
    (args.offset === undefined || args.offset === 0) && (typeof args.id === "string" || typeof args.query === "string");
}

/** 执行快照只需绑定世界书版本，旧工具回执不持久化补充原文或设定正文。 */
export function bindDialogueRecallTools(tools: ConversationTool[], binding: RecallBinding): ConversationTool[] {
  return tools.map(tool => {
    if (tool.name !== "memory_query" && tool.name !== "history_lookup") return tool;
    return {
      ...tool,
      description: tool.name === "memory_query" ? "查旧经历，合查原话、更正与设定；查事件、日摘要和日记。" :
        "查窗口/任务历史。可一并查相关原话、更正与已知设定。",
      async execute(args, context) {
        const outcome = await tool.execute(args, context);
        if (outcome.status !== "success" || context.roleId !== binding.roleId ||
            context.executionId !== binding.executionId || !recallArguments(tool.name, args)) return outcome;
        return { ...outcome, dialogueRecallRevision: binding.revision };
      },
    };
  });
}

/** 旧字段里的原话也按现有可见性重读。无权或已撤回时不会回退到存档摘录。 */
export async function refreshDialogueRecallMessages(
  messages: readonly ModelMessage[],
  tools: readonly ConversationTool[],
  context: ConversationToolContext,
): Promise<ModelMessage[]> {
  const calls = new Map<string, ModelToolCall>();
  const definitions = new Map(tools.map(tool => [tool.name, tool]));
  const projected: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      calls.clear();
      for (const call of message.toolCalls ?? []) calls.set(call.callId, call);
    }
    if (message.role !== "tool" || message.source?.historical ||
        (message.toolName !== "history_lookup" && message.source?.dialogueRecallRevision === undefined) ||
        !message.source?.internalStepKey?.startsWith(`tool:${context.executionId}:`)) {
      projected.push(message);
      continue;
    }
    // 任务、翻页和整窗回查没有附加原话标记，存档回执本身仍可能含原文。失败和跳过的调用不能借回放重新派发。
    if (message.toolName === "history_lookup") {
      let saved: Record<string, unknown> | undefined;
      try { saved = record(JSON.parse(message.content)); } catch { /* 截断的旧检查点不能充当有效回执。 */ }
      if (saved?.status !== "success") {
        projected.push({ ...message,
          content: JSON.stringify({ status: saved?.status === "unknown" ? "unknown" : "failed", result: null,
            diagnosticCode: typeof saved?.diagnosticCode === "string" ? saved.diagnosticCode : "HISTORY_RECEIPT_INVALID" }),
          source: { ...message.source, memoryReads: [] },
        });
        continue;
      }
    }
    const call = calls.get(message.toolCallId);
    const args = record(call?.arguments);
    const needsRefresh = message.toolName === "history_lookup" || args?.action === "evidence" || args?.action === "summary_evidence";
    if (!needsRefresh) {
      projected.push(message);
      continue;
    }
    const tool = call?.name === message.toolName && call ? definitions.get(call.name) : undefined;
    const outcome = tool && args ? await tool.execute(args, context) : undefined;
    projected.push({ ...message,
      content: JSON.stringify({ status: outcome?.status ?? "failed", result: outcome?.adaptedResult ?? null,
        ...(outcome?.diagnosticCode ? { diagnosticCode: outcome.diagnosticCode } : {}) }),
      source: { ...message.source, memoryReads: outcome?.memoryReads ?? [] },
    });
  }
  return projected;
}

interface RecallToolInput {
  access: RoleAccess;
  audience: ExperienceAudience;
  roleId: string;
  executionId: string;
  windowId: string;
  call: ModelToolCall;
  result: Record<string, unknown>;
}

export interface DialogueRecall extends RecallHistoryResult {
  groupTurns?:RoomQuote[];
  query: string;
}

/** 召回记录用于定位真实消息；总结本身只提供搜索线索。 */
export function projectDialogueRecall(input: RecallToolInput): DialogueRecall | undefined {
  const { access, roleId, call, result, audience } = input;
  if (audience.actorId !== roleId || audience.scope.kind !== "direct" || audience.scope.windowId !== input.windowId) return;
  const args = record(call.arguments);
  if (!args || !recallArguments(call.name, args)) return undefined;
  let query = typeof args.query === "string" ? args.query.trim() : "";
  let history: RecallHistoryInput;
  let groupTurns:RoomQuote[]=[];
  if (call.name === "history_lookup") {
    const entry = record(result.entry);
    // 按 id 查询时只补对应条目；空回执不借合并能力扩大 scope。
    if (typeof args.id === "string" && (!entry || entry.kind !== "message")) return undefined;
    history = {
      query,
      windowOnly: args.scope !== "spoken" && args.scope !== "user_quote",
      ...(args.scope === "spoken" ? { sender: "assistant" as const } : {}),
      ...(args.scope === "user_quote" ? { sender: "user" as const, registeredUserQuotesOnly: true } : {}),
      ...(typeof entry?.id === "string" ? { messageIds: [entry.id], sourceOnly: true } : {}),
    };
  } else {
    const action = args.action;
    const sourceOnly = action !== "search" || Object.entries(args).some(([key, value]) =>
      key !== "action" && key !== "query" && (Array.isArray(value) ? value.length > 0 : value !== undefined));
    const matchedItems = action === "search" && Array.isArray(result.items)
      ? result.items.slice(0, 4) as MemorySearchItem[] : [];
    const sources = access.withStore(roleId, ({ business }) => {
      const store = new MemoryStore(business.db);
      const records = [
        ...matchedItems.map(({ type, id }) => ({ type, id })),
        ...(action === "event" && typeof args.eventId === "string" ? [{ type: "event", id: args.eventId }] : []),
        ...(action === "summary" && typeof args.summaryId === "string" ? [{ type: "daily_summary", id: args.summaryId }] : []),
      ];
      const linked = records.flatMap(({ type, id }) => {
        try {
          if (type === "event") return store.listEventSources(roleId, id)
            .filter(source => source.sourceKind === "message" || source.sourceKind === "group_turn").slice(0, 12).map(({ evidenceId }) => ({ evidenceId }));
          if (type === "daily_summary") return store.listSummaryEvidence({ roleId, summaryId: id, visibleMessagesOnly: true, limit: 12 })
            .filter(source => source.sourceKind === "message" || source.sourceKind === "group_turn").map(({ evidenceId }) => ({ evidenceId }));
        } catch (error) {
          if (!(error instanceof MemoryEventNotFoundError || error instanceof MemorySummaryNotFoundError)) throw error;
        }
        return [];
      });
      const evidenceId = action === "evidence" && typeof args.evidenceId === "string" ? args.evidenceId : undefined;
      if (evidenceId) linked.push({ evidenceId });
      if (action === "summary_evidence" && Array.isArray(result.items)) {
        for (const item of result.items) {
          if ((item?.sourceKind === "message" || item?.sourceKind === "group_turn") && typeof item.evidenceId === "string") linked.push({ evidenceId: item.evidenceId });
        }
      }
      const resolver = new ExperienceResolver(business.db, roleId, audience);
      const permitted = linked.filter(s => resolver.evidence(s.evidenceId));
      groupTurns = directRoomQuotes(business.db, roleId, audience, permitted.map(s => s.evidenceId)).slice(0, 4);
      return permitted;
    });
    const terms = sourceOnly ? [] : matchedItems.flatMap(({ title, snippet }) => [title, snippet]);
    history = { query, sources, terms, sourceOnly };
    if (sourceOnly) query = "";
  }
  const recalled = lookupRecallHistory(roleId, access, input, history);
  if (!recalled.available&&!groupTurns.length) return undefined;
  return { ...recalled, query,...(groupTurns.length?{groupTurns,available:true}:{}) };
}
