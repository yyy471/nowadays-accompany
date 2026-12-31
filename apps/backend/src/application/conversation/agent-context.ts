import { hasDialogueStanceRisk, selectDialogueSpans } from "../../domain/dialogue-excerpt.js";
import { modelMessageText, originName, withMessageSendDate } from "../../domain/model.js";
import { AppError } from "../../domain/errors.js";
import { memorySource, PromptSources, type PromptBudgetReport } from "../../domain/prompt-budget.js";
import { contextTerms } from "./context-terms.js";
import type {
  MemoryDelivery,
  ModelMessage,
  ModelProtocol,
  ModelRequest,
  ModelSystemBlock,
  ModelToolCall,
} from "../../domain/model.js";
import type { ModelProvider, VertexSafetyLevel } from "../../domain/model-providers.js";
import {
  lookupRecallWorldbooks,
  lookupWorldbooks,
  WORLDBOOK_CONTEXT_HEADING,
  WORLDBOOK_LOOKUP_RESERVE_CHARS,
  WORLDBOOK_LOOKUP_RESERVE_ENTRIES,
  WORLDBOOK_LOOKUP_TOOL,
  WORLDBOOK_TURN_CHAR_LIMIT,
  WORLDBOOK_TURN_ENTRY_LIMIT,
  worldbookEntryCost,
  worldbookEntryKey,
  worldbookResultEntry,
  type WorldbookMatch,
  type WorldbookRecallClue,
  type WorldbookSelection,
  type WorldbookRuntimeSnapshot,
} from "../../domain/worldbook.js";
import { renderWebReadingPrefix, webReadingCandidates, webReadingRequest } from "../../domain/web-reading.js";
import { serializeModelRequest } from "../../model/protocols.js";
import { createLocalClockFormatter } from "../../storage/memory/evidence.js";
import { historyTimeProjection } from "./roleplay/context/history-time.js";
import { diaryOrigin, readsInExcerpt } from "../memory/memory-read-projection.js";
import {
  DEFAULT_AGENT_INPUT_CHARS,
  DEFAULT_AGENT_OUTPUT_RESERVE_CHARS,
  DEFAULT_DIALOGUE_INPUT_TOKENS,
  DEFAULT_DIALOGUE_OUTPUT_TOKENS,
  ESTIMATED_TOKENS_PER_IMAGE,
  estimateTextTokens,
  estimateWireRequestTokens,
  getTokenEstimationMeta,
  resolveDialogueBudget,
  type StaticTokenCountCache,
} from "./context-budget.js";
import type { DialogueRecall } from "./dialogue-recall-projection.js";
import { reductionOffset, traceContextSelection } from "./roleplay/context/context-assembler.js";
import { budgetBlock, budgetReport, messageBlock, projectRecallEvidence, type MessageGroup } from "./roleplay/context/prompt-budget.js";
import type { AgentSystemPrompt, SessionReduction } from "./agent-system-prompt.js";
export type { AgentSystemPrompt } from "./agent-system-prompt.js";
import type { ContextTraceEntry } from "./roleplay/context/context-block.js";

export {
  DEFAULT_AGENT_INPUT_CHARS,
  DEFAULT_AGENT_OUTPUT_RESERVE_CHARS,
  DEFAULT_DIALOGUE_INPUT_TOKENS,
  DEFAULT_DIALOGUE_OUTPUT_TOKENS,
};

export type SelectedAgentContext = ModelRequest & {
  readonly promptBudgetReport: PromptBudgetReport;
  readonly contextTrace?: readonly ContextTraceEntry[];
  readonly stripContinuityTags?: boolean;
  worldbookSelection: WorldbookSelection[];
  memoryReads: MemoryDelivery[];
  budgetMode: "tokens" | "chars";
  budgetUsed: number;
  budgetLimit: number;
};

/** 只裁本次出站投影，图状态和持久化原文保留给后续轮次及回查。 */
interface SelectionInput {
  request: ModelRequest;
  prompt: AgentSystemPrompt;
  protocol: ModelProtocol;
  provider?: ModelProvider;
  vertexSafety?: VertexSafetyLevel;
  baseUrl: string;
  maxInputChars?: number;
  maxOutputChars?: number;
  contextWindowTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  tokenCountCache?: StaticTokenCountCache;
  resuming: boolean;
  originalModelResource?: boolean;
  evidenceQuery: string;
}
export function selectAgentContext(input: SelectionInput): SelectedAgentContext {
  return selectForWire(input, false).request;
}

interface WireSelection {
  request: SelectedAgentContext;
  // 只在本次预算重选中使用组序号。日期和时刻会复制消息来源，不能借来源引用或正文相同推断原组获选。
  completeRecent: number[];
  deliveredRecent: number[];
}

const pressure = (item: SessionReduction) => item.pressure ?? "L1";
const tierRank = { L1: 1, L2: 2, L3: 3, Never: 4 } as const;

function selectForWire(
  input: SelectionInput,
  exactOnly: boolean,
  appliedReductions: NonNullable<AgentSystemPrompt["sessionReductions"]> = [],
): WireSelection {
  const layered = input.prompt.stablePrefix !== undefined;
  // 始终从原始消息重算预算与送达信息。只替换编译器生成的区段，保留其后追加的群聊约束。
  const reduceSession = (minimumExceeded: boolean): WireSelection | undefined => {
    const { sessionReductions } = input.prompt;
    if (!layered || !sessionReductions?.length) return;
    // 近史压力限于 L1、L2，只有必选内容自身溢出才可启用 L3。
    const eligible = (item: NonNullable<AgentSystemPrompt["sessionReductions"]>[number]): boolean => {
      if (tierRank[pressure(item)] > (minimumExceeded ? 3 : 2) || item.compact.length >= item.full.length ||
          (item.minimumContent && !item.compact.includes(item.minimumContent))) return false;
      return reductionOffset(input.prompt, item, appliedReductions) >= 0;
    };
    const ordered = sessionReductions.filter(eligible).sort((a, b) =>
      tierRank[pressure(a)] - tierRank[pressure(b)] || (a.priority ?? 0) - (b.priority ?? 0));
    const index = ordered.length ? sessionReductions.indexOf(ordered[0]!) : -1;
    if (index < 0) return;
    const next = sessionReductions[index]!;
    const layer = next.layer ?? "sessionStable";
    const text = input.prompt[layer]!;
    const start = reductionOffset(input.prompt, next, appliedReductions);
    return selectForWire({ ...input, prompt: {
      ...input.prompt, [layer]: text.slice(0, start) + next.compact + text.slice(start + next.full.length),
      sessionReductions: sessionReductions.filter((_, i) => i !== index),
    } }, exactOnly, [...appliedReductions, next]);
  };
  const budget = resolveDialogueBudget({
    ...(input.contextWindowTokens === undefined ? {} : { contextWindowTokens: input.contextWindowTokens }),
    ...(input.maxInputTokens === undefined ? {} : { maxInputTokens: input.maxInputTokens }),
    ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
    ...(input.maxInputChars === undefined ? {} : { maxInputChars: input.maxInputChars }),
    ...(input.maxOutputChars === undefined ? {} : { maxOutputChars: input.maxOutputChars }),
  });

  const systemBlocks: ModelSystemBlock[] = [];
  if (layered) {
    const stableText = input.prompt.stablePrefix!.trim();
    if (stableText.length > 0) {
      systemBlocks.push({ text: stableText, cacheControl: "ephemeral" });
    }
    const sessionText = input.prompt.sessionStable?.trim() ?? "";
    if (sessionText.length > 0) {
      systemBlocks.push({ text: sessionText, cacheControl: "ephemeral" });
    }
    const cycleText = input.prompt.cycleStable?.trim() ?? "";
    if (cycleText.length > 0) {
      systemBlocks.push({ text: cycleText, cacheControl: "ephemeral" });
    }
  }
  const baseSystem = layered
    ? systemBlocks.map((block) => block.text).join("\n\n")
    : input.prompt.required;

  const request: ModelRequest = {
    ...input.request,
    system: baseSystem,
    ...(layered ? { systemBlocks, promptCaching: true } : {}),
    ...(budget.wireMaxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: budget.wireMaxOutputTokens }),
    messages: [],
  };
  let legacySystemExtra = "";
  const turnRequiredBase = layered ? (input.prompt.turnRequired?.trim() ?? "") : "";
  const turnWorldbookLines: string[] = [];
  const turnOptionalLines: string[] = [];
  let worldbookAbsenceReminder = "";
  const hasWebReadingTool = input.request.tools.some((tool) => tool.name === "web_reading");
  const hasHistoryLookup = input.request.tools.some((tool) => tool.name === "history_lookup");

  const configuredWorldbookAccess = input.prompt.worldbookAccess;
  const worldbookAccess = configuredWorldbookAccess?.isCurrent() ? configuredWorldbookAccess : undefined;
  const lookupRequests = new Map<string, WorldbookMatch[]>();
  const matchesByQuery = new Map<string, WorldbookMatch[]>();
  const callsByStep = new Map<string, ModelToolCall>();
  let lastCalls = new Map<string, ModelToolCall>();
  const projectedMessages = input.request.messages.map((message) => {
    if (message.role === "assistant") lastCalls = new Map((message.toolCalls ?? []).map(call => [call.callId, call]));
    if (message.role !== "tool") return message;
    const step = message.source?.internalStepKey;
    const call = message.source?.historical === true ? undefined : lastCalls.get(message.toolCallId);
    if (step && call && call.name === message.toolName) callsByStep.set(step, call);
    if (message.toolName !== WORLDBOOK_LOOKUP_TOOL) return message;
    const args = call?.arguments;
    const query = args && typeof args === "object" && "query" in args && typeof args.query === "string" ? args.query : undefined;
    if (worldbookAccess && step?.startsWith(`tool:${worldbookAccess.executionId}:`) && query !== undefined) {
      try {
        const result = JSON.parse(message.content) as { status?: string; result?: { kind?: string; revision?: number } };
        if (result?.status === "success" && result.result?.kind === WORLDBOOK_LOOKUP_TOOL &&
            result.result.revision === worldbookAccess.snapshot.revision) {
          const matches = matchesByQuery.get(query) ?? lookupWorldbooks(worldbookAccess.snapshot, query);
          matchesByQuery.set(query, matches);
          lookupRequests.set(step, matches);
          return { ...message, content: worldbookLookupBody([], "empty") };
        }
      } catch {
        // 损坏或旧修订的内部回执不提供任何世界设定。
      }
    }
    return { ...message, content: worldbookLookupBody([], "unavailable") };
  });
  const contextBlocks = input.prompt.contextBlocks ?? [];
  const blocks = contextBlocks.map(budgetBlock);
  const sources = new PromptSources();
  for (const rule of input.prompt.mergedRules ?? []) sources.duplicates.add(rule.sourceKey);
  for (const block of blocks) if (block.required) sources.retain(block);
  const allGroups = groupMessages(projectedMessages, input);
  const groupBlocks = new Map(allGroups.map(group => [group.index, messageBlock(group)]));
  // 当前请求、定向接续和原生工具组不可去除。重复的临时证据给已提交原话让位。
  const unique = new PromptSources();
  const skipped = new Set<number>();
  for (const group of [...allGroups].sort((a, b) =>
    groupBlocks.get(b.index)!.priority - groupBlocks.get(a.index)!.priority || b.index - a.index)) {
    const block = groupBlocks.get(group.index)!;
    if (!group.required && unique.duplicate(block)) skipped.add(group.index);
    else unique.retain(block);
  }
  for (const key of unique.duplicates) sources.duplicates.add(key);
  const groups = allGroups.filter(group => !skipped.has(group.index));
  const clock = input.prompt.dialogueClock;
  const formatClock = clock ? createLocalClockFormatter(clock.timeZone) : undefined;
  // 每次试算预算都可能删去整组历史。只复用时区换算结果，不缓存哪一条是首条消息。
  const calendar = new Map<string, { localDate: string; localTime: string }>();
  const sentClock = (iso: string) => {
    if (!formatClock) return;
    const cached = calendar.get(iso);
    if (cached) return cached;
    const value = formatClock(iso);
    calendar.set(iso, value);
    return value;
  };

  const selected = new Map<number, ModelMessage[]>();
  for (const group of groups) {
    if (group.active) {
      selected.set(group.index, group.messages.map((message) =>
        message.role === "tool" && message.toolName !== WORLDBOOK_LOOKUP_TOOL
          ? referenceMessage(message, hasWebReadingTool) : message,
      ));
    } else if (group.required) {
      selected.set(group.index, group.messages);
      sources.retain(groupBlocks.get(group.index)!);
    }
  }
  const includedOptional = new Set<number>();
  const projectedOptional = new Map<number, string>();
  const automaticAdmissions: { chars: number; included: boolean }[] = [];
  const audit = (used: number, notes: { date: number; channel: number }, reminderChars = 0) => {
    const trace = traceContextSelection(input.prompt, includedOptional, appliedReductions, {
      ...notes, worldbooks: automaticAdmissions, projectedOptional,
      reminder: { chars: reminderChars, selectedChars: worldbookAbsenceReminder.length },
    });
    const report = budgetReport({
      limit: budget.effectiveInputLimit, used, blocks: contextBlocks, trace,
      groups: groupBlocks, selected, duplicates: sources.duplicates, tools: request.tools.length > 0,
    });
    for (const rule of input.prompt.mergedRules ?? []) report.omittedBlocks.push(rule.id);
    if (!input.prompt.contextBlocks) {
      if (!layered && input.prompt.required) report.retainedBlocks.push("host.required");
      input.prompt.optional.forEach((_, i) => {
        (includedOptional.has(i) ? report.retainedBlocks : report.omittedBlocks).push("host.optional." + i);
      });
    }
    return { trace, report };
  };

  const projectTime = clock ? historyTimeProjection(sentClock) : undefined;
  const withSelection = (notes?: { date: number; channel: number }): ModelRequest => {
    let hasCrossDay = false;
    let lastCommittedDate = "";
    const ordered = [...selected.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([, group]) => group);
    // 同一当地日的历史跨小时才补钟点。只从实际选中的已提交消息算，不让临时证据推进日期。
    const firstHour = new Map<string, string>();
    const multiHour = new Set<string>();
    const timed = ordered.map(message => {
      const src = message.source;
      if (!src?.sentAt || src.currentUserRequest || src.currentAppRequest) return;
      const sent = sentClock(src.sentAt);
      if (!sent || src.ephemeralEvidence) return sent;
      const hour = sent.localTime.slice(0, 2);
      if (!firstHour.has(sent.localDate)) firstHour.set(sent.localDate, hour);
      else if (firstHour.get(sent.localDate) !== hour) multiHour.add(sent.localDate);
      return sent;
    });
    let lastHour = "";
    const messages = ordered.map((message, i) => {
      if (projectTime && message.role === "tool") return projectTime(message);
      const sent = timed[i];
      if (!clock || !sent) return message;
      const { localDate: date, localTime } = sent;
      if (date !== clock.today) hasCrossDay = true;
      if (message.source?.ephemeralEvidence) {
        // 临时原话位于缓存历史和本轮来句之间，位置不代表先后，同日也要给出当时的钟点。
        return withMessageSendDate(message, date, localTime);
      }
      const changedDay = lastCommittedDate !== date;
      const hour = localTime.slice(0, 2);
      const mark = multiHour.has(date) && (changedDay || lastHour !== hour);
      lastCommittedDate = date;
      lastHour = hour;
      return withMessageSendDate(message, changedDay ? date : undefined, mark ? localTime : undefined);
    });
    const dateNote =
      hasCrossDay && clock
        ? `本轮当地日期 ${clock.today}。旧消息中相对日期以其发送日为准。`
        : "";
    const current = new Set(messages.filter(m => m.source?.currentUserRequest).map(m => m.source?.messageChannel));
    const currentChannel = current.size === 1 ? current.values().next().value : undefined;
    const channelNote = messages.some(m => m.source?.messageChannel === "phone" || m.source?.messageChannel === "qq")
      ? (currentChannel && currentChannel !== "autonomy" ? `本轮来句的渠道是${originName(currentChannel)}。` : "") +
        "渠道看各条原话的标记。分清谁转述、谁亲历，一方的见闻和行动不能推给另一方。无标记时不猜" +
        (hasHistoryLookup ? "，必要时用 history_lookup 核对。" : "。") + "除非要求引用，正文省去标记。"
      : "";
    if (notes) {
      notes.date = dateNote.length;
      notes.channel = channelNote.length;
    }
    const footer = input.prompt.requiredFooter?.trim() ?? "";
    if (layered) {
      const turnParts = [
        turnRequiredBase,
        dateNote,
        channelNote,
        turnWorldbookLines.join("\n"),
        turnOptionalLines.join("\n"),
        worldbookAbsenceReminder,
        footer,
      ].filter((part) => part.length > 0);
      const turnContext = turnParts.join("\n");
      return {
        ...request,
        messages,
        ...(turnContext.length > 0 ? { turnContext } : {}),
      };
    }
    const system = [
      request.system + legacySystemExtra,
      dateNote,
      channelNote,
      worldbookAbsenceReminder,
      footer,
    ]
      .filter(Boolean)
      .join("\n");
    return { ...request, system, messages };
  };

  const countStaticBlock = (kind: string, text: string): number => {
    if (text.length === 0) return 0;
    return input.tokenCountCache
      ? input.tokenCountCache.count(kind, text, input.protocol, request.modelName, input.provider)
      : estimateTextTokens(text, input.protocol, request.modelName, input.provider);
  };
  const toolsJsonText = request.tools.length > 0 ? JSON.stringify(request.tools) : "";
  const staticSystemTokens = budget.mode === "tokens" ? countStaticBlock("system_base", baseSystem) : 0;
  const staticToolsTokens = budget.mode === "tokens" ? countStaticBlock("tools", toolsJsonText) : 0;
  const messageTokenCache = new WeakMap<ModelMessage, number>();
  const estimateMessageTokens = (message: ModelMessage): number => {
    const cached = messageTokenCache.get(message);
    if (cached !== undefined) return cached;
    const toolText = message.role === "assistant" && message.toolCalls?.length
      ? JSON.stringify(message.toolCalls)
      : "";
    const continuationText =
      message.role === "assistant" && message.continuation
        ? JSON.stringify(message.continuation.items)
        : "";
    const historicalToolOverhead =
      message.role === "tool" && message.source?.historical === true ? 24 : 0;
    const tokens =
      estimateTextTokens(
        modelMessageText(message),
        input.protocol, request.modelName, input.provider,
      ) +
      (toolText.length > 0 ? estimateTextTokens(toolText, input.protocol, request.modelName, input.provider) : 0) +
      (continuationText.length > 0
        ? estimateTextTokens(continuationText, input.protocol, request.modelName, input.provider)
        : 0) +
      (message.role === "user" ? message.images?.length ?? 0 : 0) * ESTIMATED_TOKENS_PER_IMAGE +
      historicalToolOverhead +
      24;
    messageTokenCache.set(message, tokens);
    return tokens;
  };
  const fastEstimateTokens = (candidate: ModelRequest): number => {
    let total = staticSystemTokens + staticToolsTokens + 32;
    if (layered) {
      if (candidate.turnContext) {
        total += estimateTextTokens(candidate.turnContext, input.protocol, request.modelName, input.provider);
      }
    } else if (candidate.system.length > baseSystem.length) {
      total += estimateTextTokens(candidate.system.slice(baseSystem.length), input.protocol, request.modelName, input.provider);
    }
    for (const msg of candidate.messages) {
      total += estimateMessageTokens(msg);
    }
    return total;
  };
  const measureExact = (candidate: ModelRequest): number => {
    const serialized = serializeModelRequest(
      input.protocol,
      input.baseUrl,
      candidate,
      input.provider,
      input.vertexSafety,
    );
    if (budget.mode === "chars") {
      return serialized.length;
    }
    return estimateWireRequestTokens(
      serialized,
      input.protocol,
      candidate.modelName,
      input.provider,
    );
  };
  const fastMargin = Math.max(512, Math.ceil(budget.effectiveInputLimit * 0.1));
  const fits = (): boolean => {
    const candidate = withSelection();
    if (budget.mode === "chars") {
      return measureExact(candidate) + budget.effectiveOutputLimit <= budget.effectiveInputLimit;
    }
    // 两级估算（B-04）：远低于上限时走缓存/局部累加，临近上限边界时改为完整序列化精算，确保严格不超限。
    if (exactOnly) return measureExact(candidate) <= budget.effectiveInputLimit;
    const fast = fastEstimateTokens(candidate);
    if (fast < budget.effectiveInputLimit - fastMargin) {
      return true;
    }
    return measureExact(candidate) <= budget.effectiveInputLimit;
  };

  const minimumNotes = { date: 0, channel: 0 };
  const minimumRequest = withSelection(minimumNotes);
  const minimumUsed = measureExact(minimumRequest);
  const minimumExceeds =
    budget.mode === "chars"
      ? minimumUsed + budget.effectiveOutputLimit > budget.effectiveInputLimit
      : minimumUsed > budget.effectiveInputLimit;
  if (minimumExceeds) {
    const smaller = reduceSession(true);
    if (smaller) return smaller;
    const countBlock = (kind: string, text: string): number => {
      if (budget.mode === "chars") return text.length;
      return countStaticBlock(kind, text);
    };
    const stableText = layered ? (input.prompt.stablePrefix ?? "") : input.prompt.required;
    const sessionText = layered ? (input.prompt.sessionStable ?? "") : "";
    const cycleText = layered ? (input.prompt.cycleStable ?? "") : "";
    const toolsText = toolsJsonText;
    const turnText = minimumRequest.turnContext ?? "";
    const currentInputText = minimumRequest.messages.map((m) => m.content).join("\n");
    const overflow =
      budget.mode === "chars"
        ? minimumUsed + budget.effectiveOutputLimit - budget.effectiveInputLimit
        : minimumUsed - budget.effectiveInputLimit;
    throw new AppError(422, "MODEL_CONTEXT_EXCEEDED", "模型容量不足以容纳本轮必要上下文", {
      promptBudgetReport: audit(minimumUsed, minimumNotes).report,
      budgetMode: budget.mode,
      ...(budget.mode === "chars"
        ? {
            maxInputChars: budget.effectiveInputLimit,
            outputReserveChars: budget.effectiveOutputLimit,
            minimumInputChars: minimumUsed,
          }
        : {
            effectiveContextWindowTokens: budget.effectiveContextWindow,
            effectiveInputTokens: budget.effectiveInputLimit,
            effectiveOutputTokens: budget.effectiveOutputLimit,
            minimumInputTokens: minimumUsed,
            overflowTokens: overflow,
            estimationAccuracy: getTokenEstimationMeta(
              input.protocol,
              request.modelName,
              input.provider,
            ),
          }),
      breakdown: {
        stablePrefix: countBlock("stable_prefix", stableText),
        sessionStable: countBlock("session_stable", sessionText),
        tools: countBlock("tools", toolsText),
        cycleStable: countBlock("cycle_stable", cycleText),
        turnDynamic: countBlock("turn_dynamic", turnText),
        currentInput: countBlock("current_input", currentInputText),
        totalRequired: minimumUsed,
      },
    });
  }

  const query = decisionQuery(input.evidenceQuery, input.request.messages);
  const terms = contextTerms(query);
  const rank = (message: ModelMessage) => contextRelevance(query, terms, message);
  const addGroup = (group: MessageGroup, messages: ModelMessage[]): boolean => {
    const previous = selected.get(group.index);
    const block = groupBlocks.get(group.index)!;
    if (!previous && !group.required && sources.duplicate(block)) return false;
    selected.set(group.index, messages);
    if (fits()) {
      if (!group.active && !messages.some(m => m.source?.summary)) sources.retain(block);
      return true;
    }
    if (previous === undefined) selected.delete(group.index);
    else selected.set(group.index, previous);
    return false;
  };

  // 以真实执行为单位锁定最近两轮，老数据无归属时保留原来的近史顺序。
  const optionalGroups = groups.filter((group) => !group.required && !group.active);
  const committedHistoryGroups = optionalGroups.filter(
    (group) => !group.messages.some((message) => message.source?.ephemeralEvidence === true),
  );
  const ephemeralEvidenceGroups = optionalGroups.filter((group) =>
    group.messages.some((message) => message.source?.ephemeralEvidence === true),
  );
  const interactions = committedHistoryGroups.filter(group =>
    group.messages[0]?.role === "user" && group.messages.at(-1)?.role === "assistant" &&
    !!group.messages[0].source?.interactionKey).slice(-2).reverse();
  const reservedRecentGroups = interactions.length === 2 ? interactions :
    [...new Set([...interactions, ...committedHistoryGroups.slice(-4).reverse()])];
  const olderCommittedGroups = committedHistoryGroups.filter(group => !reservedRecentGroups.includes(group)).reverse();

  const missedRecent: MessageGroup[] = [];
  for (const group of reservedRecentGroups) {
    if (!addGroup(group, group.messages)) {
      missedRecent.push(group);
      addGroup(group, group.messages.map((message) => referenceMessage(message, hasWebReadingTool)));
    }
  }
  // 先尝试投递阶段交接、改口或事实索引指向的完整原话，再决定尾部哪些引文仍有必要。
  const localEvidence = new Set(contextBlocks.flatMap(block => [
    ...(block.evidenceIds ?? []), ...(block.historyReferences ?? []),
  ]));
  for (const group of olderCommittedGroups) {
    const block = groupBlocks.get(group.index)!;
    if (localEvidence.has(block.sourceKey) || block.evidenceIds?.some(key => localEvidence.has(key))) {
      addGroup(group, group.messages);
    }
  }

  // 设定按整条取舍，同一次调用同时受设定上限和真实协议请求上限约束。
  // 当本轮暴露 worldbook_lookup 工具时，在单次执行总额度内为显式查阅预留至少 1 条及对应字符额度，避免首轮自动命中耗尽配额。
  const hasWorldbookLookupTool = Boolean(worldbookAccess) &&
    input.request.tools.some((tool) => tool.name === WORLDBOOK_LOOKUP_TOOL);
  const autoEntryLimit = hasWorldbookLookupTool
    ? Math.max(1, WORLDBOOK_TURN_ENTRY_LIMIT - WORLDBOOK_LOOKUP_RESERVE_ENTRIES)
    : WORLDBOOK_TURN_ENTRY_LIMIT;
  const autoCharLimit = hasWorldbookLookupTool
    ? Math.max(500, WORLDBOOK_TURN_CHAR_LIMIT - WORLDBOOK_LOOKUP_RESERVE_CHARS)
    : WORLDBOOK_TURN_CHAR_LIMIT;
  const worldbookSelection = new Map<string, WorldbookSelection>();
  const delivered = new Set(worldbookAccess?.deliveredKeys);
  const projected = new Set<string>();
  let worldbookChars = WORLDBOOK_CONTEXT_HEADING.length + 1 + (worldbookAccess?.deliveredChars ?? 0);
  const mayFitWorldbook = (match: WorldbookMatch, key: string, mode: "auto" | "recall" | "lookup" = "auto"): boolean => {
    if (delivered.has(key)) return true;
    // 关联回忆和自动命中共用额度，给角色主动查阅留下完整条目和字符空间。
    const entryLimit = mode === "lookup" ? WORLDBOOK_TURN_ENTRY_LIMIT : autoEntryLimit;
    const charLimit = mode === "lookup" ? WORLDBOOK_TURN_CHAR_LIMIT : autoCharLimit;
    return delivered.size < entryLimit && worldbookChars + worldbookEntryCost(match) <= charLimit;
  };
  const selectWorldbook = (match: WorldbookMatch, included: boolean): void => {
    const key = worldbookEntryKey(match);
    const existing = worldbookSelection.get(key);
    if (!included && existing?.status === "included") return;
    const { revision, bookId, entryId } = match;
    const messageIds = [...new Set([...(existing?.messageIds ?? []), ...match.messageIds])];
    const entryChars = included ? worldbookEntryCost(match) : 0;
    worldbookSelection.set(key, { revision, bookId, entryId, messageIds,
      ...(!included && match.core && { reason: "CORE_BUDGET_OMITTED" as const }),
      status: included ? "included" : "budget_omitted", ...(included ? { entryChars } : {}) });
    if (!included) return;
    projected.add(key);
    if (delivered.has(key)) return;
    delivered.add(key);
    worldbookChars += entryChars;
  };
  const automaticWorldbooks = configuredWorldbookAccess && !worldbookAccess ? [] : input.prompt.worldbook ?? [];
  const missedWorldbooks = new Set<string>();
  let emittedAutomaticHeading = false;
  const admitAutomaticWorldbook = (match: WorldbookMatch) => {
    const key = worldbookEntryKey(match);
    if (projected.has(key)) {
      sources.duplicates.add("worldbook:" + key);
      automaticAdmissions.push({ chars: worldbookEntryCost(match), included: false });
      return;
    }
    const heading = !emittedAutomaticHeading ? WORLDBOOK_CONTEXT_HEADING : "";
    const entryLine = JSON.stringify({ 条目: match.title, 设定: match.content });
    const line = heading ? `${heading}\n${entryLine}` : entryLine;
    let included = false;
    if ((!match.parentKey || projected.has(match.parentKey)) && mayFitWorldbook(match, key)) {
      if (layered) {
        turnWorldbookLines.push(line);
        included = fits();
        if (!included) {
          missedWorldbooks.add(key);
          turnWorldbookLines.pop();
        }
      } else {
        const previous = legacySystemExtra;
        legacySystemExtra += `\n${line}`;
        included = fits();
        if (!included) legacySystemExtra = previous;
      }
    }
    if (included) emittedAutomaticHeading = true;
    automaticAdmissions.push({ chars: line.length, included });
    selectWorldbook(match, included);
  };

  // 先保住前轮已送达的自动世界书（维持前缀稳定），再按工具先后满足本轮查阅与记忆关联世界书，最后用剩余额度填充新增自动命中。
  const handledAutomaticIndexes = new Set<number>();
  automaticWorldbooks.forEach((match, index) => {
    if (delivered.has(worldbookEntryKey(match))) {
      handledAutomaticIndexes.add(index);
      admitAutomaticWorldbook(match);
    }
  });
  const combined = new Set<ModelMessage>();
  for (const group of groups) {
    group.messages.forEach((message, index) => {
      if (message.role !== "tool" || !message.source?.internalStepKey) return;
      if (message.toolName !== WORLDBOOK_LOOKUP_TOOL) {
        const binding = input.prompt.dialogueRecall;
        const revision = message.source.dialogueRecallRevision;
        if (!binding || revision === undefined ||
            !message.source.internalStepKey.startsWith(`tool:${binding.executionId}:`)) return;
        const call = callsByStep.get(message.source.internalStepKey);
        if (!call) return;
        const body = JSON.parse(message.content) as { status?: string; result?: Record<string, unknown> | null };
        if (body.status !== "success" || !body.result || Array.isArray(body.result) || typeof body.result !== "object") return;
        const recalled = binding.project(call, body.result);
        if (!recalled) return;
        // 先试着把查到的原句放回它的完整问答，回执即可只保留出处。装不下时仍可直接查原文。
        const ids = new Set([...recalled.messages, ...recalled.corrections].map(row => row.id));
        for (const history of olderCommittedGroups) {
          if (selected.has(history.index) || history.messages.length < 2) continue;
          if (history.messages.some(m => m.source?.messageId && ids.has(m.source.messageId))) {
            addGroup(history, history.messages);
          }
        }
        const previous = selected.get(group.index);
        const outcome = fitDialogueRecall({
          message,
          body: { ...body, result: body.result },
          recalled,
          sources,
          snapshot: revision === worldbookAccess?.snapshot.revision ? worldbookAccess.snapshot : undefined,
          alreadyProjected: projected,
          mayFitWorldbook: (match, key) => mayFitWorldbook(match, key, "recall"),
          selectWorldbook,
          replace: (replacement) => {
            const messages = [...(selected.get(group.index) ?? group.messages)];
            messages[index] = replacement;
            return addGroup(group, messages);
          },
        });
        if (outcome) combined.add(message);
        else if (previous) selected.set(group.index, previous);
        else selected.delete(group.index);
        return;
      }
      const matches = lookupRequests.get(message.source.internalStepKey);
      if (!matches?.length) return;
      const entries: ReturnType<typeof worldbookResultEntry>[] = [];
      let omitted = false;
      let alreadyAvailable = false;
      const replace = () => {
        const messages = [...(selected.get(group.index) ?? group.messages)];
        messages[index] = { ...message, content: worldbookLookupBody(entries, "available", omitted, alreadyAvailable) };
        return addGroup(group, messages);
      };
      for (const match of matches) {
        const key = worldbookEntryKey(match);
        if (projected.has(key)) {
          sources.duplicates.add("worldbook:" + key);
          alreadyAvailable = true;
          continue;
        }
        if (mayFitWorldbook(match, key, "lookup")) {
          entries.push(worldbookResultEntry(match));
          if (replace()) {
            selectWorldbook(match, true);
            continue;
          }
          entries.pop();
        }
        omitted = true;
        selectWorldbook(match, false);
      }
      replace();
    });
  }
  automaticWorldbooks.forEach((match, index) => {
    if (!handledAutomaticIndexes.has(index)) admitAutomaticWorldbook(match);
  });

  // 只有近期互动或设定的实际准入改善时才接受压缩，不用低优先级设定换走已保住的互动。
  if (missedRecent.length || missedWorldbooks.size) {
    const smaller = reduceSession(false);
    const preserved = reservedRecentGroups.every(group => selected.get(group.index) !== group.messages ||
      smaller?.completeRecent.includes(group.index));
    const retained = reservedRecentGroups.every(group => !selected.has(group.index) ||
      smaller?.deliveredRecent.includes(group.index));
    if (smaller && preserved && retained && (
      missedRecent.some(group => !selected.has(group.index) && smaller.deliveredRecent.includes(group.index)) ||
      missedRecent.some(group => smaller.completeRecent.includes(group.index)) ||
      smaller.request.worldbookSelection.some(item => item.status === "included" && missedWorldbooks.has(worldbookEntryKey(item)))
    )) return smaller;
  }

  let reminderChars = 0;
  if (input.prompt.remindWhenWorldbookAbsent && projected.size > 0) {
    const partial = [...worldbookSelection.values()].some(item => item.status === "budget_omitted");
    worldbookAbsenceReminder = (partial ? "部分设定因预算未装入。" : "") +
      "设定只证明明写之事。未提及不等于不存在，听说不算亲历。";
    reminderChars = worldbookAbsenceReminder.length;
    if (!fits()) worldbookAbsenceReminder = "";
  } else if (input.prompt.remindWhenWorldbookAbsent && (input.prompt.worldbookQuestion !== false ||
      worldbookSelection.size > 0 || groups.some(g => g.messages.some(m => m.role === "tool" && m.toolName === WORLDBOOK_LOOKUP_TOOL)))) {
    // 最近历史与本轮输入已优先保留；根据实际装入结果补充近端状态。
    worldbookAbsenceReminder =
      worldbookSelection.size ? "本轮额外世界设定未装入，不能据此认定事实或编造亲历。" :
      "本轮没有可引用的额外世界设定。角色卡、上文和确实取回的经历才可支撑已有事实；名字的字面联想或临时编出的回忆都不是角色亲历。用角色自己的话说出知道多少，仍可即兴演绎当下。";
    reminderChars = worldbookAbsenceReminder.length;
    if (!fits()) {
      worldbookAbsenceReminder = "本轮无额外世界设定。已有事实看卡内、上文或确凿经历；勿以名字联想或现编回忆充当亲历。";
      if (!fits()) worldbookAbsenceReminder = "";
    }
  }

  // 主动查阅优先于自动召回。只有实际装入原文的结果才会认领记忆来源。
  const restoreTool = (group: MessageGroup, index: number) => {
    const message = group.messages[index]!;
    const replace = (replacement: ModelMessage) => {
      const next = [...selected.get(group.index)!];
      next[index] = replacement;
      return addGroup(group, next);
    };
    if (!replace(message)) fitRelevantPartial(message, terms, true, replace);
  };
  for (const group of groups) {
    if (!group.active) continue;
    group.messages.forEach((message, i) => {
      if (message.role === "tool" && message.source?.memoryReads?.length && !combined.has(message)) {
        restoreTool(group, i);
      }
    });
  }

  // 召回标题/条目/尾注原子准入：若没有任何召回条目能装入，回滚标题与尾注避免空壳残留（B-04）。
  const memoryReads: MemoryDelivery[] = [];
  const optional = input.prompt.optional;
  const optionalBlocks = input.prompt.contextBlocks?.filter(block => block.layer === "optional");
  const candidates = optionalBlocks?.map(budgetBlock);
  for (const messages of selected.values()) {
    for (const message of messages) {
      for (const read of message.source?.memoryReads ?? []) sources.retain({ sourceKey: memorySource(read.type, read.id) });
    }
  }
  const pushPart = (index: number, provisional = false): boolean => {
    if (optionalBlocks?.[index]?.discardContinuity &&
        ((request.maxOutputTokens ?? Infinity) < 512 || (input.maxOutputChars ?? Infinity) < 800)) return false;
    const part = optional[index]!;
    const block = candidates?.[index];
    const render = optionalBlocks?.[index]?.renderEvidence;
    let line = typeof part === "string" ? part : part.text;
    if (block && !provisional) {
      if (render) {
        line = render(key => {
          if (!sources.has(key)) return false;
          sources.duplicates.add(key);
          return true;
        });
        if (line !== block.content) projectedOptional.set(index, line);
      } else if (sources.duplicate(block)) {
        projectedOptional.set(index, "");
        return false;
      }
      if (!line) return false;
    }
    const previous = legacySystemExtra;
    if (layered) turnOptionalLines.push(line);
    else legacySystemExtra += "\n" + line;
    if (!provisional && !fits()) {
      if (layered) turnOptionalLines.pop();
      else legacySystemExtra = previous;
      return false;
    }
    includedOptional.add(index);
    if (block && !provisional) sources.retain(block);
    if (typeof part !== "string") memoryReads.push(part.recall);
    return true;
  };

  const firstRecallIdx = optional.findIndex(part => typeof part !== "string");
  if (firstRecallIdx < 0) {
    for (let i = 0; i < optional.length; i += 1) {
      if (!optionalBlocks?.[i]?.recallPart) pushPart(i);
    }
  } else {
    const lastRecallIdx = optional.length - 1 - [...optional].reverse().findIndex(part => typeof part !== "string");
    // 已装配的块通过元数据识别标题和尾注。仅兼容旧版无块提示时保留原有推断。
    const hasHeading = firstRecallIdx > 0 && (optionalBlocks
      ? optionalBlocks[firstRecallIdx - 1]?.recallPart === "heading"
      : typeof optional[firstRecallIdx - 1] === "string");
    const hasFooter = optionalBlocks
      ? optionalBlocks[lastRecallIdx + 1]?.recallPart === "footer"
      : String(optional[lastRecallIdx + 1]).includes("不要仅凭概况编造原文");
    const start = hasHeading ? firstRecallIdx - 1 : firstRecallIdx;
    const end = hasFooter ? lastRecallIdx + 1 : lastRecallIdx;
    for (let i = 0; i < start; i += 1) pushPart(i);

    const savedLength = turnOptionalLines.length;
    const savedLegacy = legacySystemExtra;
    if (hasHeading) pushPart(start, true);
    for (let i = firstRecallIdx; i <= lastRecallIdx; i += 1) {
      if (!pushPart(i) && typeof optional[i] === "string") break;
    }
    if (!memoryReads.length) {
      turnOptionalLines.length = savedLength;
      legacySystemExtra = savedLegacy;
      for (let i = start; i <= lastRecallIdx; i += 1) includedOptional.delete(i);
    } else if (hasFooter) {
      pushPart(end);
    }
    for (let i = end + 1; i < optional.length; i += 1) pushPart(i);
  }

  const relevant = groups.flatMap((group) => {
    if (group.active) return group.messages.flatMap((message, index) =>
      message.role === "tool" && message.toolName !== WORLDBOOK_LOOKUP_TOOL && !combined.has(message) &&
        !message.source?.memoryReads?.length ? [{ group, index, rank: rank(message) + 0.5 }] : [],
    );
    if (group.required || group.messages.some((message) => combined.has(message))) return [];
    const score = Math.max(...group.messages.map((message) => rank(message) + (message.source?.webPrefetch ? 0.5 : 0)));
    return score > 0 ? [{ group, index: -1, rank: score }] : [];
  });
  // 优先装入当前步骤的原文，显式引用的旧事实优先于无关的新回执（不降低已全量锁定的近期对话）。
  relevant.sort((a, b) => b.rank - a.rank || b.group.index - a.group.index);
  for (const { group, index } of relevant) {
    if (index < 0) {
      const existing = selected.get(group.index);
      if (existing && existing.every((message) => message.source?.summary !== true)) {
        continue;
      }
      const message = group.messages[0]!;
      if (!addGroup(group, group.messages)) {
        // 不能用首条的命中窗口覆盖整轮双方摘录，或截掉末尾改口。
        if (group.messages.length > 1 || (message.role !== "tool" && !message.source?.ephemeralEvidence &&
            hasDialogueStanceRisk(message.content))) {
          if (!existing) addGroup(group, group.messages.map(m => referenceMessage(m, hasWebReadingTool)));
          continue;
        }
        fitRelevantPartial(message, terms, message.source?.webPrefetch === true,
          (replacement) => addGroup(group, [replacement]));
      }
      continue;
    }
    restoreTool(group, index);
  }

  // 按交互倒序装入其余已提交历史，最后再装入临时证据（最新优先；超限时按摘要+回查保留）。
  for (const group of olderCommittedGroups) {
    if (!selected.has(group.index) && !addGroup(group, group.messages)) {
      addGroup(group, group.messages.map((message) => referenceMessage(message, hasWebReadingTool)));
    }
  }
  for (const group of ephemeralEvidenceGroups.slice().reverse()) {
    if (!selected.has(group.index) && !addGroup(group, group.messages)) {
      addGroup(group, group.messages.map((message) => referenceMessage(message, hasWebReadingTool)));
    }
  }

  const notes = { date: 0, channel: 0 };
  const final = withSelection(notes);
  const finalUsed = measureExact(final);
  // 转义和协议包装可能显著大于快速估算。重建整个投影，避免已被裁掉的记忆和世界书误记送达。
  const exceeds = finalUsed + (budget.mode === "chars" ? budget.effectiveOutputLimit : 0) > budget.effectiveInputLimit;
  if (exceeds && !exactOnly) return selectForWire(input, true, appliedReductions);
  if (exceeds) throw new AppError(422, "MODEL_CONTEXT_EXCEEDED", "完整请求超过模型上下文容量", {
    budgetMode: budget.mode, promptBudgetReport: audit(finalUsed, notes, reminderChars).report,
  });
  for (const message of final.messages) {
    if (message.source?.memoryReads) memoryReads.push(...message.source.memoryReads);
  }
  const { trace, report } = audit(finalUsed, notes, reminderChars);
  const reduced = appliedReductions.map(pressure).filter(tier => tier !== "Never").sort();
  const deliveredInteractions = interactions.filter(group => selected.has(group.index));
  const complete = deliveredInteractions.filter(group => selected.get(group.index) === group.messages);
  report.completeRecentInteractions = complete.length;
  report.partialRecentInteractions = deliveredInteractions.length - complete.length;
  report.stancePreserved = deliveredInteractions.length === interactions.length && deliveredInteractions.every(group => selected.get(group.index)!.every(m =>
    !m.source?.summary || !m.content.includes("结论待核对")));
  report.reductionTier = reduced.at(-1) ?? "L0";
  report.reducedBlockIds = [...new Set(appliedReductions.flatMap(item => item.blockId ?? []))];
  report.voiceCoreRetained = !trace.some(t => t.id === "dialogue.speaker" && !t.selectedChars);
  report.protectedBlockViolation = contextBlocks.some(block => (block.protectedExamples || block.reductionPolicy === "never") &&
    block.required && trace.some(t => t.id === block.id && t.status !== "included"));
  report.wireBudgetAfterReduction = finalUsed;
  const result: SelectedAgentContext = {
    ...final,
    promptBudgetReport: report,
    worldbookSelection: [...worldbookSelection.values()],
    memoryReads,
    budgetMode: budget.mode,
    budgetUsed: finalUsed,
    budgetLimit: budget.effectiveInputLimit,
  };
  // 诊断不得随 AgentGraph 的对象展开进入模型、检查点或供应商请求。
  Object.defineProperty(result, "promptBudgetReport", { enumerable: false });
  if (input.prompt.contextBlocks) {
    if (optionalBlocks?.some((block, i) => block.discardContinuity && includedOptional.has(i))) {
      Object.defineProperty(result, "stripContinuityTags", { value: true });
    }
    // AgentGraph 通过对象解构把其余字段交给模型。诊断只允许显式读取，不能随展开运算进入请求。
    Object.defineProperty(result, "contextTrace", { value: trace });
  }
  return {
    request: result,
    deliveredRecent: reservedRecentGroups.filter(group => selected.has(group.index)).map(group => group.index),
    completeRecent: reservedRecentGroups.filter(group => selected.get(group.index) === group.messages)
      .map(group => group.index),
  };
}

function worldbookLookupBody(
  entries: ReturnType<typeof worldbookResultEntry>[],
  status: "empty" | "unavailable" | "available",
  omitted = false,
  alreadyAvailable = false,
): string {
  return JSON.stringify({ status: status === "unavailable" ? "failed" : "success", result: {
    entries,
    ...(omitted ? { budgetLimited: true } : {}),
    ...(alreadyAvailable ? { alreadyAvailable: true } : {}),
  } });
}

function fitDialogueRecall(input: {
  sources: PromptSources;
  message: Extract<ModelMessage, { role: "tool" }>;
  body: { status?: string; result: Record<string, unknown> };
  recalled: DialogueRecall;
  snapshot: WorldbookRuntimeSnapshot | undefined;
  alreadyProjected: ReadonlySet<string>;
  mayFitWorldbook(match: WorldbookMatch, key: string): boolean;
  selectWorldbook(match: WorldbookMatch, included: boolean): void;
  replace(message: ModelMessage): boolean;
}): boolean {
  const { message, body, recalled, snapshot, alreadyProjected, mayFitWorldbook, selectWorldbook, replace } = input;
  const corrections: DialogueRecall["corrections"] = [];
  const messages: DialogueRecall["messages"] = [];
  const groupTurns:NonNullable<DialogueRecall["groupTurns"]>=[];
  const entries: Array<ReturnType<typeof worldbookResultEntry> & RecallWorldbookAttribution> = [];
  const references: Array<{ bookId: string; entryId: string; earlierEntity?: true } & RecallWorldbookAttribution> = [];
  const searchItems = body.result.action === "search" && Array.isArray(body.result.items) ? body.result.items : undefined;
  const originalReads = message.source?.memoryReads;
  let result = body.result;
  let reads = originalReads;
  let budgetLimited = false;
  let booksLimited = false;
  let showWorldbook = false;
  let accepted: ReturnType<typeof projectRecallEvidence> | undefined;
  const render = () => {
    const view = projectRecallEvidence(input.sources, result, { messages, corrections, groupTurns });
    const fits = replace({
      ...message,
      content: JSON.stringify({ ...body, result: { ...view.result, recall: {
        status: messages.length || corrections.length || entries.length || references.length || groupTurns.length ? "found" : "limited",
        ...(groupTurns.length ? { groupTurns: view.groupTurns } : {}),
        messages: view.messages, corrections: view.corrections,
        ...(budgetLimited ? { budgetLimited: true } : {}),
        ...(showWorldbook ? { worldbook: {
          entries,
          ...(references.length ? { alreadyAvailable: true, references } : {}),
          ...(booksLimited ? { budgetLimited: true } : {}),
        } } : {}),
      } } }),
      source: { ...message.source, ...(reads ? { memoryReads: reads } : {}) },
    });
    if (fits) accepted = view;
    return fits;
  };
  const reduce = () => {
    if (result !== body.result) return;
    result = searchItems ? { ...body.result, items: [] } : Object.fromEntries(
      Object.entries(body.result).filter(([key]) => key === "action" || key === "nextOffset" || key === "summaryId"));
    if (originalReads) reads = [];
    budgetLimited = true;
  };
  const renderWithReduction = (): boolean => {
    if (render()) return true;
    if (result !== body.result) return false;
    reduce();
    return render();
  };
  for(const turn of recalled.groupTurns??[]){
    groupTurns.push(turn);
    if(!renderWithReduction()){groupTurns.pop();budgetLimited=true;break;}
  }
  const candidates = snapshot ? lookupRecallWorldbooks(snapshot, recallWorldbookClues(recalled, recalled.messages, recalled.corrections)) : [];
  if (!groupTurns.length && !recalled.messages.length && !recalled.corrections.length &&
      !candidates.some(({ match, priority }) => priority > 0 || alreadyProjected.has(worldbookEntryKey(match)))) return false;
  if (!renderWithReduction()) return false;
  // 原话和更正逐条准入。无预算回退到有明确来源的条目或原工具回查提示。
  for (const correction of recalled.corrections) {
    corrections.push(correction);
    if (renderWithReduction()) continue;
    corrections.pop();
    budgetLimited = true;
  }
  for (const original of recalled.messages) {
    messages.push(original);
    if (renderWithReduction()) continue;
    messages.pop();
    budgetLimited = true;
  }

  if (snapshot) {
    const completeEvidence = messages.length === recalled.messages.length && corrections.length === recalled.corrections.length;
    const matches = completeEvidence ? candidates : lookupRecallWorldbooks(snapshot, recallWorldbookClues(recalled, messages, corrections));
    showWorldbook = matches.some(({ match, priority }) => priority > 0 || alreadyProjected.has(worldbookEntryKey(match)));
    for (const { match, bookName, matchedFrom, ambiguous, priority } of matches) {
      const attribution = { bookName, matchedFrom, ...(ambiguous ? { ambiguous } : {}) };
      const key = worldbookEntryKey(match);
      if (alreadyProjected.has(key)) {
        input.sources.duplicates.add("worldbook:" + key);
        references.push({ bookId: match.bookId, entryId: match.entryId, ...attribution, ...(priority === 0 ? { earlierEntity: true } : {}) });
        if (render()) selectWorldbook(match, true);
        else references.pop();
        continue;
      }
      if (priority === 0) continue;
      if (mayFitWorldbook(match, key)) {
        entries.push({ ...worldbookResultEntry(match), ...attribution });
        if (renderWithReduction()) {
          selectWorldbook(match, true);
          continue;
        }
        entries.pop();
      }
      booksLimited = true;
      selectWorldbook(match, false);
    }
  }
  if (!messages.length && !corrections.length && !entries.length && !references.length && !groupTurns.length) {
    if (!budgetLimited && booksLimited) return render();
    return false;
  }
  if (result !== body.result && searchItems && originalReads) {
    let count = Math.min(searchItems.length, originalReads.length);
    const reduced = result;
    while (count > 0) {
      result = { ...reduced, items: searchItems.slice(0, count) };
      reads = originalReads.slice(0, count);
      if (render()) {
        accepted?.commit();
        return true;
      }
      count -= 1;
    }
    result = reduced;
    reads = [];
  }
  render();
  accepted?.commit();
  return true;
}

type RecallWorldbookAttribution = Pick<ReturnType<typeof lookupRecallWorldbooks>[number], "bookName" | "matchedFrom" | "ambiguous">;

function recallWorldbookClues(
  recalled: DialogueRecall,
  messages: DialogueRecall["messages"],
  corrections: DialogueRecall["corrections"],
): WorldbookRecallClue[] {
  const replacements = recalled.corrections.filter(item => item.entityReplacement);
  const earlier = new Set(replacements.flatMap(({ anchors }) => anchors));
  // 两次无引用改口必须明确指向同一原话、同一主体和同一字段，才沿发言先后选择当前线索。
  for (const replacement of replacements) {
    const field = replacement.replacementField;
    if (!field) continue;
    const superseded = replacements.some(later => later.windowId === replacement.windowId &&
      later.sequence > replacement.sequence && later.replacementField?.subject === field.subject &&
      later.replacementField.field === field.field && later.anchors.some(id => replacement.anchors.includes(id)));
    if (superseded) earlier.add(replacement.id);
  }
  const visible = new Set([...messages, ...corrections].map(({ id }) => id));
  const clues: WorldbookRecallClue[] = [{ text: recalled.query, source: "query" }];
  // 只用已装入的原话查设定。被更正的实体还用于拦截同一句查询里的旧别称。
  for (const { id, content } of recalled.messages) {
    if (visible.has(id) || earlier.has(id)) clues.push({
      ...(visible.has(id) ? { id } : {}), text: content, source: earlier.has(id) ? "earlier" : "original",
    });
  }
  for (const { id, relation, replacedText, worldbookClue } of replacements) {
    if (replacedText) clues.push({ text: replacedText, source: "earlier" });
    if (!worldbookClue) continue;
    if (earlier.has(id)) clues.push({ ...(visible.has(id) ? { id } : {}), text: worldbookClue, source: "earlier" });
    else if (visible.has(id)) clues.push({ id, text: worldbookClue, source: relation === "reference" ? "correction" : "possible_correction" });
  }
  return clues;
}

function fitRelevantPartial(
  message: ModelMessage,
  terms: readonly string[],
  deliverWebPage: boolean,
  replace: (message: ModelMessage) => boolean,
): void {
  if (message.role === "tool" && (webReadingCandidates(message.content) || webReadingRequest(message.content))) {
    if (deliverWebPage) fitWebPrefix(message, replace);
    return;
  }
  if (!historyReference(message)) return;
  const reads = message.source?.memoryReads;
  if (
    message.role === "tool" &&
    reads?.length &&
    (message.toolName === "memory_search" || message.toolName === "memory_query")
  ) {
    const body = JSON.parse(message.content) as { result: { action?: string; items?: Array<{ title?: string; snippet?: string }> } };
    if (
      (message.toolName === "memory_search" || body.result?.action === "search") &&
      Array.isArray(body.result?.items)
    ) {
      const items = body.result.items;
      // 按完整搜索结果缩减，避免把被截掉的后排记录也计入召回。
      for (let count = reads.length - 1; count > 0; count--) {
        const content = JSON.stringify({ ...body, result: { ...body.result, items: items.slice(0, count) } });
        if (replace({ ...message, content, source: { ...message.source, memoryReads: reads.slice(0, count) } })) return;
      }
      const first = items[0];
      if (!first) return;
      const detail = first.snippet || first.title || "";
      let low = 1, high = detail.length;
      while (low <= high) {
        const size = Math.floor((low + high) / 2);
        const snippet = detail.slice(0, beforeSurrogatePair(detail, size));
        const { type, id } = reads[0]!;
        const item = { type, id, snippet, ...(type === "diary" && { origin: diaryOrigin, truncated: true }) };
        const content = JSON.stringify({ ...body, result: { ...body.result, items: [item] } });
        if (snippet && replace({ ...message, content, source: { ...message.source, memoryReads: reads.slice(0, 1) } })) low = size + 1;
        else high = size - 1;
      }
      return;
    }
  }
  const matches = terms.flatMap((term) => {
    const pattern = new RegExp(term, "giu");
    const match = pattern.exec(message.content);
    if (match === null) return [];
    const unique = pattern.exec(message.content) === null;
    return [{
      offset: match.index,
      length: match[0].length,
      score: term.length + (unique ? 12 : 0) + (/[a-z]/i.test(term) && /\d/.test(term) ? 16 : 0),
    }];
  });
  const anchor = matches.sort((a, b) => b.score - a.score)[0];
  if (anchor === undefined) return;

  // 原文连续摘录围绕命中位置展开，最终长度仍由实际协议编码计算。
  let low = 0;
  let high = 2_048;
  while (low <= high) {
    const padding = Math.floor((low + high) / 2);
    const start = Math.max(0, anchor.offset - Math.floor(padding / 3));
    const end = Math.min(message.content.length, anchor.offset + anchor.length + Math.ceil(padding * 2 / 3));
    const from = beforeSurrogatePair(message.content, start);
    const to = beforeSurrogatePair(message.content, end);
    const reference = historyReference(message, message.source?.messageId ? from : undefined);
    const visible = reads?.length ? readsInExcerpt(message.content, message.role === "tool" ? message.toolName ?? "" : "", reads, from, to) : undefined;
    const origin = visible?.some(read => read.type === "diary") ? diaryOrigin + "\n" : "";
    const content = `${origin}[原文摘录 UTF-16 ${from}–${to}；回查：${reference}]\n${message.content.slice(from, to)}`;
    // 太小的摘录可能只含编号。向两端扩展直到出现正文，或保留原来的回查提示。
    if (visible && !visible.length) { low = padding + 1; continue; }
    if (replace({ ...message, source: { ...message.source, summary: true, ...(visible && { memoryReads: visible }) }, content })) low = padding + 1;
    else high = padding - 1;
  }
}

function beforeSurrogatePair(content: string, offset: number): number {
  const codeUnit = content.charCodeAt(offset);
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff && offset > 0 ? offset - 1 : offset;
}

function fitWebPrefix(message: ModelMessage, replace: (message: ModelMessage) => boolean): void {
  // 网页按完整片段裁选，保留送达原文的精确位置。
  let low = 1;
  let high = (webReadingCandidates(message.content)?.fragments.length ?? 0) - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const content = renderWebReadingPrefix(message.content, middle);
    if (content !== undefined && replace({ ...message, content })) low = middle + 1;
    else high = middle - 1;
  }
}

export function decisionQuery(goalAndRequests: string, messages: readonly ModelMessage[]): string {
  const latest = [...messages].reverse().find((message) => message.role === "assistant" && message.toolCalls?.length);
  return latest?.role === "assistant"
    ? `${latest.content}\n${JSON.stringify(latest.toolCalls)}\n${goalAndRequests}`
    : goalAndRequests;
}

function contextRelevance(query: string, terms: readonly string[], message: ModelMessage): number {
  const source = message.source;
  if ([source?.messageId, source?.toolCallId, source?.internalStepKey, source?.evidenceId]
    .some((id) => id !== undefined && query.includes(id))) return 1000;
  const text = message.content.toLowerCase();
  return terms.filter((term) => text.includes(term)).length;
}

function groupMessages(
  messages: readonly ModelMessage[],
  input: {
    protocol: ModelProtocol;
    provider?: ModelProvider;
    baseUrl: string;
    request: ModelRequest;
    resuming: boolean;
    originalModelResource?: boolean;
  },
): MessageGroup[] {
  const groups: MessageGroup[] = [];
  const lastUser = messages.reduce(
    (last, message, index) =>
      message.role === "user" &&
      !(message.source?.currentAppRequest === true && index > 0 && messages[index - 1]?.role === "tool")
        ? index
        : last,
    -1,
  );
  const trailingAppIndex =
    messages.at(-1)?.role === "user" &&
    messages.at(-1)?.source?.currentAppRequest === true &&
    messages.length >= 2 &&
    messages[messages.length - 2]?.role === "tool"
      ? messages.length - 2
      : messages.length - 1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const continuation = message.role === "assistant" ? message.continuation : undefined;
    const sameResource = input.originalModelResource !== false &&
      (continuation?.resourceId === undefined || continuation.resourceId === input.request.resourceId);
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      let projected = message;
      if (message.role === "tool" && message.source?.historical !== true) projected = asHistoricalFact(message);
      if (message.role === "assistant" && continuation && !sameResource) {
        const { continuation: _previous, ...text } = message;
        projected = text;
      }
      const source = message.source;
      const required = source?.replyTarget === true || message.role === "user" && (
        source?.currentUserRequest === true || source?.currentAppRequest === true || source === undefined);
      const prior = groups.at(-1);
      const last = prior?.messages.at(-1);
      // 不跨临时证据、渠道、未处理的当前来句或原生工具组推断归属。
      if (prior && !prior.active && last?.role === "user" && message.role !== "tool" &&
          source?.interactionKey && source.interactionKey === last.source?.interactionKey &&
          source.messageChannel === last.source.messageChannel && source.messageChannel !== "autonomy" &&
          !source.currentUserRequest && !source.currentAppRequest && !source.ephemeralEvidence &&
          !last.source.currentUserRequest && !last.source.currentAppRequest && !last.source.ephemeralEvidence) {
        prior.messages.push(projected);
        prior.required ||= required;
      } else groups.push({ index, messages: [projected], required, active: false });
      continue;
    }
    const start = index;
    const results: Extract<ModelMessage, { role: "tool" }>[] = [];
    for (let following = index + 1; following < messages.length; following += 1) {
      const result = messages[following]!;
      if (result.role !== "tool" || result.source?.historical === true) break;
      results.push(result);
      index = following;
    }
    const original = continuation?.protocol === input.protocol && continuation.provider === input.provider &&
      continuation.modelName === input.request.modelName &&
      continuation.baseUrl === input.baseUrl && continuation.items.length > 0;
    const paired = results.length === message.toolCalls.length &&
      new Set(results.map((result) => result.toolCallId)).size === results.length &&
      message.toolCalls.every((call) => results.some((result) => result.toolCallId === call.callId));
    // 同一用户轮次可能连续调用多批工具。有签名或推理的原生调用必须与其结果整组保留。
    const providerChain = (input.provider !== undefined || input.protocol === "google-gemini") &&
      start > lastUser && original &&
      (input.request.resourceId === undefined || continuation?.resourceId === input.request.resourceId);
    const latest = (index === messages.length - 1 || index === trailingAppIndex) &&
      (original || (!continuation && !input.resuming));
    if (paired && sameResource && (providerChain || latest)) {
      groups.push({ index: start, messages: [message, ...results], required: true, active: true });
      continue;
    }
    if (message.content.length > 0) {
      groups.push({ index: start, messages: [{ role: "assistant", content: message.content }], required: false, active: false });
    }
    results.forEach((result, offset) => {
      groups.push({
        index: start + offset + 1,
        messages: [asHistoricalFact(result)],
        required: false,
        active: false,
      });
    });
  }
  return groups;
}

function asHistoricalFact(message: Extract<ModelMessage, { role: "tool" }>): ModelMessage {
  return { ...message, source: { ...message.source, historical: true } };
}

function historyReference(message: ModelMessage, offset?: number): string | undefined {
  const source = message.source;
  const id = source?.messageId ?? source?.toolCallId ?? source?.internalStepKey ?? source?.evidenceId;
  const kind = source?.messageId ? "message" : source?.internalStepKey ? "internal" : source?.toolCallId ? "tool" : "evidence";
  const page = offset === undefined ? "" : `, offset=${offset}`;
  return id ? `history_lookup(kind="${kind}", id="${id}", scope="${source?.scope ?? "window"}"${page})` : undefined;
}

function referenceMessage(message: ModelMessage, hasWebReadingTool = true): ModelMessage {
  const source = message.source;
  const reference = historyReference(message) ?? "请核对最近的已保存操作";
  const web = message.role === "tool" ? webReadingCandidates(message.content) : undefined;
  const webCallId = web?.sourceToolCallId ?? source?.toolCallId;
  const outcome = message.role === "tool" ? /"status":"(success|failed|unknown)"/.exec(message.content)?.[1] : undefined;
  const summary = message.role === "tool"
    ? hasWebReadingTool && web && webCallId
      ? `网页原文未装入上下文，可用 web_reading(mode="read", toolCallId="${webCallId}", offset=${web.fragments[0]?.startOffset ?? web.next?.offset ?? 0}) 分段读取`
      : `工具 ${message.toolName ?? "调用"}${outcome === undefined ? "" : ` 的记录状态为 ${outcome}`}`
    : selectDialogueSpans(message.content.replace(/\s*\[以上回复中断，未完成\]$/u, "")).display +
      (source?.interrupted ? "［以上回复中断，未完成］" : "");
  return {
    ...message,
    source: { ...source, summary: true, ...(source?.memoryReads ? { memoryReads: [] } : {}) },
    content: `[内容摘要] ${summary}；原文回查：${reference}`,
  };
}
