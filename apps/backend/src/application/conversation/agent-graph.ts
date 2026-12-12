import { modelFailureDiagnostics, safeModelStopReason } from "./conversation-failure-diagnostics.js";
import { needsCredentialEntry } from "../role/admin-credentials.js";
import { runMaterialRound } from "./material-round.js";
import type { CheckpointStore, ExecutionNode } from "../../storage/conversation/checkpoint-store.js";
import {
  AutonomyBudgetExhaustedError,
  ExecutionSupersededError,
  ModelRequestFailedError,
  TaskEndedError,
  ToolBackgroundedError,
  ToolResultNotFoundError,
} from "../../domain/errors.js";
import type {
  AgentExecutionState,
  AgentReplyStageContext,
  AgentRunResult,
  AgentSegmentStopKind,
  AgentTaskAction,
  AgentToolCallRecord,
  BackgroundToolSettlement,
  ConversationTool,
  ConversationToolContext,
  ConversationToolOutcome,
  PendingToolCall,
} from "../../domain/conversation.js";
import {
  isIncompleteCompletion,
  isVisionUnsupportedError,
  type MemoryDelivery,
  type ModelContinuation,
  type ModelMessage,
  type ModelMessageSource,
  type ModelPort,
  type ModelProtocol,
  type ModelToolCall,
  type ModelToolSpec,
  type ModelUsage,
  type ModelVisionSupport,
} from "../../domain/model.js";
import {
  InlinePerformanceTagParser,
  type InlinePerformanceDirective,
  type InlinePerformanceTagOptions,
} from "../../domain/inline-performance-tags.js";
import { InlineThinkTagParser } from "../../domain/inline-think-tags.js";
import { ReplyChannelHeaderParser } from "../../domain/reply-channel-header.js";
import {
  InlineSceneTagParser,
  type InlineSceneTagOptions,
} from "../../domain/inline-scene-tags.js";
import {
  InlineCaptureTagParser,
  type CapturedTagBlock,
  type CaptureTagSpec,
  type InlineCaptureTagOptions,
} from "../../domain/inline-capture-tags.js";
import type { SceneLedgerPatch } from "../../domain/scene-ledger.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { webReadingReference } from "../../domain/web-reading.js";
import type { ModelProvider, VertexSafetyLevel } from "../../domain/model-providers.js";
import type { WorldbookSelection } from "../../domain/worldbook.js";
import type { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { ModelSamplingParams } from "../../domain/model.js";
import type { RoleStore } from "../../storage/role/role-store.js";
import { decisionQuery, selectAgentContext, type AgentSystemPrompt } from "./agent-context.js";
import type { StaticTokenCountCache } from "./context-budget.js";

export interface AgentModelHandle {
  model: ModelPort;
  resourceId: string;
  modelName: string;
  protocol: ModelProtocol;
  provider?: ModelProvider;
  vertexSafety?: VertexSafetyLevel;
  vision?: ModelVisionSupport;
  baseUrl?: string;
  maxInputChars?: number;
  maxOutputChars?: number;
  contextWindowTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export interface AgentToolReservation {
  counted: boolean;
  committed: boolean;
  commit(): void;
  cancel(): void;
}

export interface AgentCallMeter {
  consume(kind: "model" | "tool"): boolean;
  reserveTool(toolCallId: string): AgentToolReservation;
}

/**
 * DL-206 主模型流内联演出标签解析（opt-in）。
 * 缺省时不解析，正文与续轮材料原样透传；显式提供时，`text_delta` 在交给
 * publish／roundText／助手消息／续轮材料前先剥离标签，只保留净正文。
 */
export interface AgentInlinePerformanceOptions extends InlinePerformanceTagOptions {
  /**
   * 每批成功解析的标签回调。`offset` 基于本轮净正文字符偏移；
   * `baseOffset` 为本轮开始时所在执行已累计的净正文偏移，便于接线到句段绝对位置。
   */
  onDirectives?: (
    directives: readonly InlinePerformanceDirective[],
    baseOffset: number,
  ) => void;
}

export type AgentRoundPrompt = AgentSystemPrompt & {
  inlinePerformanceTags?: AgentInlinePerformanceOptions;
};

/**
 * DL-210 主对话流内联场景账本标签解析（opt-in）。
 *
 * 显式提供时，`[[nd:scene]]{增量 JSON 补丁}[[/nd:scene]]` 会在交给演出标签
 * 解析器之前剥离；合法补丁经 `onPatches` 交回执行服务。标签内容不会进入
 * 可见正文、历史上下文或续轮材料。
 */
export interface AgentInlineSceneOptions {
  /** 单次场景块内部文本的最大字符数；超过仍未闭合时安全丢弃。 */
  maxBlockLength?: number;
  /** 每批成功解析的场景补丁回调。 */
  onPatches?: (patches: readonly SceneLedgerPatch[]) => void;
  onInvalidPatch?: () => void;
}

/**
 * B3 自定义标签抓取流式解析（opt-in）：在场景 JSON 解析之后、演出标签之前运行，
 * 剥离声明的自定义起止标签并将提取正文经 `onCaptures` 交回执行器持久化。
 */
export interface AgentInlineCaptureOptions {
  specs: readonly CaptureTagSpec[];
  maxBlockLength?: number;
  onCaptures?: (captures: readonly CapturedTagBlock[]) => void;
  onTruncated?: () => void;
}

export interface AgentGraphDeps {
  sampling?: ModelSamplingParams;
  store: ConversationStore;
  roleStore: RoleStore;
  resolveModel: () => AgentModelHandle;
  tools: ConversationTool[];
  replyOnly?: boolean;
  systemPrompt: (
    messages: readonly ModelMessage[],
    round: number,
    statePatch: Readonly<AgentExecutionState["statePatch"]>,
  ) => string | AgentRoundPrompt | Promise<string | AgentRoundPrompt>;
  evidenceQuery?: (taskId: string | null) => string;
  selectEvidence?: (input: {
    roleId: string;
    windowId: string;
    taskId: string | null;
    query: string;
    messages: readonly ModelMessage[];
    initialRound: boolean;
  }) => ModelMessage[];
  prepareModelMessages?: (
    messages: readonly ModelMessage[],
    options?: { visionSupported: boolean },
  ) => ModelMessage[] | Promise<ModelMessage[]>;
  onModelAccepted?: (input: {
    memoryReads: MemoryDelivery[];
    roleId: string;
    windowId: string;
    taskId: string | null;
    executionId: string;
    modelCallId: string;
    messages: readonly ModelMessage[];
  }) => void;
  onWorldbookConsumed?: (input: {
    roleId: string;
    executionId: string;
    modelCallId: string;
    worldbookSelection: WorldbookSelection[];
  }) => void;
  signal: AbortSignal;
  checkRunning: () => void;
  /** 可保存节点入口的停止检查；中途吐字不检查，避免半句落库。 */
  checkStopBoundary?: () => void;
  /** 外部工具派发前的检查；转后台后由服务改用新的存储句柄核对任务。 */
  checkDispatch?: (toolCallId?: string) => void;
  emitDelta: (text: string) => void;
  stripReplyChannelHeader?: boolean;
  ensureTask: () => string;
  now: () => Date;
  /** 本轮开始决策时的业务本地日期。 */
  localDate?: string;
  maxToolRounds?: number;
  purpose?: "user_chat" | "autonomous";
  meter?: AgentCallMeter | null;
  /** 外部工具前台等待窗口（毫秒），0 表示不启用自动转后台。 */
  toolForegroundWaitMs?: number;
  /** 慢工具在后台结算（真实结果已保存）后的回调。 */
  onBackgroundToolSettled?: (settlement: BackgroundToolSettlement) => void;
  /** 工具越过前台窗口转入后台时通知服务更新派发检查上下文。 */
  onToolBackgrounded?: () => void;
  /** 转后台时登记仍在执行的工具 promise，供空闲判断与退出时等待结算。 */
  registerBackgroundTool?: (settlement: Promise<void>, roleId: string) => void;
  /** 本段即将收尾（轮次上限、显式续行、暂停或熔断）时通知服务调整系统提示。 */
  onSegmentHalt?: (kind: AgentSegmentStopKind) => void;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
  /** 实例级静态块 token 计数缓存（DL-202）。 */
  tokenCountCache?: StaticTokenCountCache;
  /** 本轮上下文接近有效预算上限时回调，供窗口周期提前安排滚动摘要（DL-202）。 */
  onContextBudgetPressure?: (info: {
    used: number;
    limit: number;
    mode: "tokens" | "chars";
  }) => void;
  /** 主直接对话显式开启内联演出标签解析；缺省时正文原样透传（DL-206）。 */
  inlinePerformanceTags?: AgentInlinePerformanceOptions;
  /** 主直接对话显式开启内联场景账本标签解析；缺省时不剥离、不收集补丁（DL-210）。 */
  inlineSceneTags?: AgentInlineSceneOptions;
  /** 主直接对话开启自定义起止标签抓取（B3）。 */
  inlineCaptureTags?: AgentInlineCaptureOptions;
}

/** 办事任务单段执行上限；达到后提交进度回复并自动切段续行（DL-154）。 */
export const DEFAULT_MAX_TOOL_ROUNDS = 15;

/** 同一工具／错误码连续失败达到该次数即熔断（DL-154）。 */
export const CIRCUIT_FAILURE_THRESHOLD = 3;

/** 角色有意重申的短句直接流出。只比较同一执行紧邻工具轮、已经发布的整段。 */
const MIN_TOOL_ROUND_ECHO_CHARS = 48;

function previousToolRoundText(state: AgentExecutionState): string {
  if (state.round === 0 || state.messages.at(-1)?.role !== "tool") return "";
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const message = state.messages[i]!;
    if (message.role === "tool") continue;
    const minimum = message.role === "assistant" && message.toolCalls?.some((call) =>
      isDirectReadingTool(call.name) || call.name.startsWith("mcp_") || call.name === "skill_run") ? 8 : MIN_TOOL_ROUND_ECHO_CHARS;
    if (message.role === "assistant" && message.toolCalls?.length &&
        state.text.endsWith(message.content) && Array.from(message.content.trim()).length >= minimum) {
      return message.content;
    }
    break;
  }
  return "";
}

export class ToolRoundLimitError extends Error {
  readonly code = "TOOL_ROUND_LIMIT";

  constructor(maxRounds: number) {
    super(`单次决策达到 ${maxRounds} 个模型／工具回合上限`);
    this.name = "ToolRoundLimitError";
  }
}

export class AgentGraphRunner {
  private readonly toolMap: Map<string, ConversationTool>;
  private readonly maxToolRounds: number;
  private resuming = false;
  private firstModelBoundary = true;
  private visionUnsupportedInRun = false;
  private currentModelVision: ModelVisionSupport = "unknown";
  /** 本次执行开始时的任务编号；用于判断轮次上限后能否续行。 */
  private initialTaskId: string | null = null;

  constructor(
    private readonly deps: AgentGraphDeps,
    private readonly checkpoints: CheckpointStore,
  ) {
    this.toolMap = new Map(deps.tools.map((tool) => [tool.name, tool]));
    this.maxToolRounds = deps.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  }

  async run(input: {
    executionId: string;
    roleId: string;
    windowId: string;
    messages: ModelMessage[];
    taskId?: string | null;
    resume?: boolean;
    replyStage?: AgentReplyStageContext;
  }): Promise<AgentRunResult> {
    this.resuming = input.resume === true;
    this.firstModelBoundary = true;
    this.visionUnsupportedInRun = false;
    this.currentModelVision = "unknown";
    this.initialTaskId = input.taskId ?? null;
    const saved = this.resuming ? this.checkpoints.loadLatestCheckpoint(input.executionId) : null;
    if (this.resuming && !saved) throw new Error("EXECUTION_CHECKPOINT_MISSING");
    let state: AgentExecutionState = saved?.state ?? {
      executionId: input.executionId,
      roleId: input.roleId,
      windowId: input.windowId,
      round: 0,
      messages: input.messages,
      text: "",
      lastRoundEchoOnly: false,
      pendingCalls: [],
      statePatch: {},
      rounds: [],
      taskAction: null,
      taskId: input.taskId ?? null,
      modelCallId: null,
      wireMapping: {},
      stopKind: null,
      successfulToolCalls: 0,
      progressNotes: 0,
    };
    if (state.replyStage === undefined && input.replyStage !== undefined) {
      state = { ...state, replyStage: input.replyStage };
    }
    let step = saved?.step ?? 0;
    let nextNode: ExecutionNode = saved?.nextNode ?? "model";
    if (saved?.state.stopKind && nextNode !== "done") this.deps.onSegmentHalt?.(saved.state.stopKind);
    while (nextNode !== "done") {
      if (nextNode === "model") {
        state = { ...state, ...await this.modelNode(state) };
        nextNode = state.pendingCalls.length > 0 ? "tools" : "done";
      } else if (nextNode === "tools") {
        state = { ...state, ...await this.toolsNode(state) };
        // 角色互聊的发言已由工具双边提交，直接交回调度层。
        if (state.taskAction?.kind === "finish" && state.taskAction.endReason === "ROLE_EXCHANGE_DELIVERED" &&
            state.rounds.at(-1)?.toolCalls.at(-1)?.name === "role_chat_reply") {
          nextNode = "done";
        } else {
          nextNode = state.stopKind !== null ? "closing" : "model";
        }
      } else {
        state = { ...state, ...await this.closingNode(state) };
        nextNode = "done";
      }
      step += 1;
      this.checkpoints.saveCheckpoint(step, nextNode, checkpointState(state), this.deps.now().toISOString());
    }
    return {
      text: state.text,
      lastRoundEchoOnly: state.lastRoundEchoOnly === true,
      statePatch: state.statePatch,
      rounds: state.rounds,
      taskId: state.taskId,
      taskAction: state.taskAction ?? null,
      segment: {
        stopKind: state.stopKind ?? null,
        successfulToolCalls: state.successfulToolCalls ?? 0,
        progressNotes: state.progressNotes ?? 0,
      },
    };
  }

  async modelNode(state: AgentExecutionState): Promise<Partial<AgentExecutionState>> {
    return this.modelRound(state, !this.deps.replyOnly);
  }

  /** 收尾轮：工具清单照旧提供以保持上下文稳定，但返回的调用一律不派发。 */
  async closingNode(state: AgentExecutionState): Promise<Partial<AgentExecutionState>> {
    return this.modelRound(state, false);
  }

  private async modelRound(
    state: AgentExecutionState,
    allowTools: boolean,
  ): Promise<Partial<AgentExecutionState>> {
    this.deps.checkStopBoundary?.();
    this.deps.checkRunning();
    this.checkTask(state.roleId, state.taskId);
    const current = this.deps.resolveModel();
    this.currentModelVision = current.vision ?? "unknown";
    const prompt = await this.deps.systemPrompt(state.messages, state.round, state.statePatch);
    const evidenceQuery = this.deps.evidenceQuery?.(state.taskId) ?? "";
    const evidence = this.deps.selectEvidence?.({
      roleId: state.roleId,
      windowId: state.windowId,
      taskId: state.taskId,
      query: decisionQuery(evidenceQuery, state.messages),
      messages: state.messages,
      initialRound: state.round === 0,
    }) ?? [];
    const currentIndex = state.messages.findIndex((message) =>
      message.source?.currentUserRequest === true || message.source?.currentAppRequest === true || (
        message.role === "assistant" && message.toolCalls !== undefined
      ),
    );
    const evidenceIndex = currentIndex < 0 ? state.messages.length : currentIndex;
    const messages = [
      ...state.messages.slice(0, evidenceIndex),
      ...evidence,
      ...state.messages.slice(evidenceIndex),
    ];
    const resuming = this.resuming && this.firstModelBoundary;
    const originalModel = resuming && state.modelCallId !== null
      ? this.deps.roleStore.db.prepare(
          "SELECT 1 FROM model_calls WHERE model_call_id = ? AND role_id = ? AND resource_id = ?",
        ).get(state.modelCallId, state.roleId, current.resourceId) !== undefined
      : true;
    const visionMode: ModelVisionSupport = this.visionUnsupportedInRun
      ? "unsupported"
      : (current.vision ?? "unknown");
    const rawPrepared =
      (await this.deps.prepareModelMessages?.(messages, {
        visionSupported: visionMode !== "unsupported",
      })) ?? messages;
    const preparedMessages =
      visionMode === "unsupported"
        ? stripImagesWithNotice(
            rawPrepared,
            "[当前对话模型不支持视觉识图，无法直接查看图片内容，请勿编造画面]",
          )
        : rawPrepared;
    const {
      worldbookSelection,
      memoryReads,
      budgetMode,
      budgetUsed,
      budgetLimit,
      ...request
    } = selectAgentContext({
      request: {
        modelName: current.modelName,
        resourceId: current.resourceId,
        sessionId: `${state.roleId}/${state.windowId}`,
        ...(this.deps.sampling === undefined ? {} : { sampling: this.deps.sampling }),
        system: "",
        messages: preparedMessages,
        // 收尾仍提供工具定义；返回的调用一律不派发。
        tools: this.toolSpecs(),
        signal: this.deps.signal,
      },
      prompt: typeof prompt === "string" ? { required: prompt, optional: [] } : prompt,
      protocol: current.protocol,
      ...(current.provider === undefined ? {} : { provider: current.provider }),
      ...(current.vertexSafety === undefined ? {} : { vertexSafety: current.vertexSafety }),
      baseUrl: current.baseUrl ?? "",
      ...(current.maxInputChars === undefined ? {} : { maxInputChars: current.maxInputChars }),
      ...(current.maxOutputChars === undefined ? {} : { maxOutputChars: current.maxOutputChars }),
      ...(current.contextWindowTokens === undefined ? {} : { contextWindowTokens: current.contextWindowTokens }),
      ...(current.maxInputTokens === undefined ? {} : { maxInputTokens: current.maxInputTokens }),
      ...(current.maxOutputTokens === undefined ? {} : { maxOutputTokens: current.maxOutputTokens }),
      ...(this.deps.tokenCountCache === undefined ? {} : { tokenCountCache: this.deps.tokenCountCache }),
      resuming,
      originalModelResource: originalModel,
      evidenceQuery,
    });
    if (budgetLimit > 0) {
      this.deps.onContextBudgetPressure?.({
        used: budgetUsed,
        limit: budgetLimit,
        mode: budgetMode,
      });
    }
    this.firstModelBoundary = false;
    this.deps.checkRunning();
    const counted = this.deps.meter?.consume("model") ?? false;
    let callId = "";
    let roundText = "";
    const previous = previousToolRoundText(state);
    let comparingPrefix = previous.length > 0;
    let echoChars = 0;
    const inlinePerformance = (typeof prompt === "string" ? undefined : prompt.inlinePerformanceTags)
      ?? this.deps.inlinePerformanceTags;
    const stripThinkingTags = typeof prompt === "string" ? true : (prompt.stripThinkingTags ?? true);
    const inlineBaseOffset = state.text.length;
    let channelHeaderParser: ReplyChannelHeaderParser | null = null;
    let pendingInlineDirectives: InlinePerformanceDirective[] = [];
    const emitVisibleDelta = (chunk: string): void => {
      // 渠道头和续轮复述会被扣除，差分偏移以真正显示的正文为准。
      if (pendingInlineDirectives.length > 0) {
        const headerChars = channelHeaderParser?.strippedChars ?? 0;
        inlinePerformance?.onDirectives?.(
          pendingInlineDirectives
            .map((directive) => ({ ...directive, offset: Math.max(0, directive.offset - headerChars) }))
            .filter((directive) => directive.offset >= echoChars)
            .map((directive) => ({ ...directive, offset: directive.offset - echoChars })),
          inlineBaseOffset,
        );
        pendingInlineDirectives = [];
      }
      if (chunk.length > 0 && firstTextMs === undefined) {
        firstTextMs = elapsed();
        reportModelStatus("receiving", { firstTextMs });
      }
      this.deps.emitDelta(chunk);
    };
    const publish = (chunk: string): void => {
      const offset = roundText.length;
      roundText += chunk;
      if (!comparingPrefix) {
        emitVisibleDelta(chunk);
        return;
      }
      const prefixLength = Math.min(previous.length - offset, chunk.length);
      if (!previous.startsWith(chunk.slice(0, prefixLength), offset)) {
        comparingPrefix = false;
        emitVisibleDelta(roundText);
      } else if (roundText.length >= previous.length) {
        comparingPrefix = false;
        echoChars = previous.length;
        const remainder = chunk.slice(prefixLength);
        if (remainder) emitVisibleDelta(remainder);
      }
    };
    const flushPartialPrefix = (): void => {
      if (!comparingPrefix || !roundText) return;
      comparingPrefix = false;
      emitVisibleDelta(roundText);
    };
    const publishWithChannelHeaderRemoved = (chunk: string): void => {
      if (chunk.length === 0) return;
      const text = channelHeaderParser === null ? chunk : channelHeaderParser.push(chunk).text;
      if (text.length > 0) publish(text);
    };
    let thinkParser: InlineThinkTagParser | null = null;
    let sceneParser: InlineSceneTagParser | null = null;
    let captureParser: InlineCaptureTagParser | null = null;
    let inlineParser: InlinePerformanceTagParser | null = null;
    const inlineScene = this.deps.inlineSceneTags;
    const inlineCapture = this.deps.inlineCaptureTags;
    const resetInlineParsers = (): void => {
      thinkParser = stripThinkingTags ? new InlineThinkTagParser() : null;
      sceneParser = inlineScene === undefined
        ? null
        : new InlineSceneTagParser(sceneTagParserOptions(inlineScene));
      captureParser = inlineCapture === undefined || inlineCapture.specs.length === 0
        ? null
        : new InlineCaptureTagParser(captureTagParserOptions(inlineCapture));
      inlineParser = inlinePerformance === undefined
        ? null
        : new InlinePerformanceTagParser(inlineTagParserOptions(inlinePerformance));
      channelHeaderParser = this.deps.stripReplyChannelHeader ? new ReplyChannelHeaderParser() : null;
    };
    resetInlineParsers();
    let inlineFlushed = false;
    const deliverScenePatches = (patches: readonly SceneLedgerPatch[]): void => {
      if (patches.length === 0) return;
      inlineScene?.onPatches?.(patches);
    };
    const deliverCaptures = (captures: readonly CapturedTagBlock[]): void => {
      if (captures.length === 0) return;
      inlineCapture?.onCaptures?.(captures);
    };
    // 严格流水线顺序：InlineThinkTagParser -> InlineSceneTagParser -> InlineCaptureTagParser -> InlinePerformanceTagParser（B-11）。
    const pushDownstreamTags = (text: string): void => {
      let remainder = text;
      if (sceneParser !== null) {
        const sceneChunk = sceneParser.push(remainder);
        deliverScenePatches(sceneChunk.patches);
        remainder = sceneChunk.text;
      }
      if (captureParser !== null) {
        const captureChunk = captureParser.push(remainder);
        deliverCaptures(captureChunk.captures);
        remainder = captureChunk.text;
      }
      if (inlineParser === null) {
        publishWithChannelHeaderRemoved(remainder);
        return;
      }
      const chunk = inlineParser.push(remainder);
      pendingInlineDirectives.push(...chunk.directives);
      publishWithChannelHeaderRemoved(chunk.text);
    };
    const publishModelText = (text: string): void => {
      const cleaned = thinkParser === null ? text : thinkParser.push(text).text;
      if (cleaned.length > 0) {
        pushDownstreamTags(cleaned);
      }
    };
    const flushInlineTags = (): void => {
      if (inlineFlushed) return;
      inlineFlushed = true;
      let tailText = "";
      if (thinkParser !== null) {
        const thinkTail = thinkParser.flush().text;
        if (thinkTail.length > 0) {
          if (sceneParser !== null) {
            const sHead = sceneParser.push(thinkTail);
            deliverScenePatches(sHead.patches);
            tailText = sHead.text;
          } else {
            tailText = thinkTail;
          }
        }
      }
      if (sceneParser !== null) {
        const sceneTail = sceneParser.flush();
        deliverScenePatches(sceneTail.patches);
        if (sceneParser.invalidCount > 0) inlineScene?.onInvalidPatch?.();
        tailText = `${tailText}${sceneTail.text}`;
      }
      if (captureParser !== null) {
        if (tailText.length > 0) {
          const capHead = captureParser.push(tailText);
          deliverCaptures(capHead.captures);
          tailText = capHead.text;
        }
        const capTail = captureParser.flush();
        deliverCaptures(capTail.captures);
        if (captureParser.truncatedCount > 0) inlineCapture?.onTruncated?.();
        tailText = `${tailText}${capTail.text}`;
      }
      if (inlineParser === null) {
        publishWithChannelHeaderRemoved(tailText);
      } else {
        if (tailText.length > 0) {
          const chunk = inlineParser.push(tailText);
          pendingInlineDirectives.push(...chunk.directives);
          publishWithChannelHeaderRemoved(chunk.text);
        }
        const tail = inlineParser.flush();
        pendingInlineDirectives.push(...tail.directives);
        publishWithChannelHeaderRemoved(tail.text);
      }
      const channelTail = channelHeaderParser?.flush().text;
      if (channelTail) publish(channelTail);
    };
    let accepted = false;
    let started = 0;
    let headersMs: number | undefined;
    let firstEventMs: number | undefined;
    let firstTextMs: number | undefined;
    let routing: { route: "proxy" | "direct"; routeSource?: string } | undefined;
    const vertex = current.protocol === "google-gemini" && /^https:\/\/(?:[\w-]+-)?aiplatform\.googleapis\.com\//u.test(current.baseUrl ?? "");
    const endpoint = !vertex ? undefined : current.baseUrl?.includes("/locations/global/")
      ? "global" : current.baseUrl?.includes("/locations/") ? "regional" : "express";
    const elapsed = (): number => Math.round(performance.now() - started);
    const reportModelStatus = (stage: string, diagnostics: Record<string, unknown> = {}): void => {
      try {
        this.deps.store.appendStreamEvent({
          windowId: state.windowId, executionId: state.executionId, type: "model_call_status",
          payload: { stage, modelCallId: callId, modelName: current.modelName, protocol: current.protocol,
            endpoint, ...routing, ...diagnostics },
          now: this.deps.now().toISOString(),
        });
      } catch {
        // 可观察性故障不得打断已经发出的请求。
      }
    };
    let worldbookConsumed = false;
    const onAccepted = (): void => {
      if (accepted) return;
      accepted = true;
      this.deps.onModelAccepted?.({
        roleId: state.roleId,
        windowId: state.windowId,
        taskId: state.taskId,
        executionId: state.executionId,
        modelCallId: callId,
        messages: request.messages,
        memoryReads,
      });
    };
    const onWorldbookConsumed = (): void => {
      if (worldbookConsumed) return;
      worldbookConsumed = true;
      this.deps.onWorldbookConsumed?.({
        roleId: state.roleId,
        executionId: state.executionId,
        modelCallId: callId,
        worldbookSelection,
      });
    };
    const calls: PendingToolCall[] = [];
    let usage: ModelUsage | null = null;
    let completed: {
      stopReason: string;
      incomplete?: boolean;
      continuation?: ModelContinuation;
      rawResponse?: unknown;
    } | null = null;
    let streamFailure: { error: unknown } | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptMessages = attempt === 0
        ? request.messages
        : stripImagesWithNotice(
            request.messages,
            "[模型拒绝接收图片输入（可能不支持识图），已自动退回纯文本继续回答，请如实说明无法查看图片]",
          );
      callId = this.deps.store.startModelCall({
        executionId: state.executionId,
        resourceId: current.resourceId,
        modelName: current.modelName,
        protocol: current.protocol,
        taskId: state.taskId,
        callKind: "primary_decision",
        purpose: this.deps.purpose ?? "user_chat",
        counted: attempt === 0 ? counted : false,
        now: this.deps.now().toISOString(),
      });
      roundText = "";
      comparingPrefix = previous.length > 0;
      echoChars = 0;
      pendingInlineDirectives = [];
      resetInlineParsers();
      inlineFlushed = false;
      accepted = false;
      worldbookConsumed = false;
      started = performance.now();
      headersMs = firstEventMs = firstTextMs = undefined;
      routing = undefined;
      reportModelStatus("waiting");
      calls.length = 0;
      usage = null;
      completed = null;
      streamFailure = null;
      try {
        for await (const event of current.model.stream({
          ...request,
          messages: attemptMessages,
          onAccepted: () => {
            headersMs ??= elapsed();
            reportModelStatus("connected", { headersMs });
            if (!this.deps.signal.aborted) onAccepted();
          },
          onStreamEvent: () => { firstEventMs ??= elapsed(); },
          onOutboundRoute: (route) => { routing = route; },
        })) {
          // 无 HTTP 生命周期的适配器以首个模型事件确认接受；世界书在有模型事件后计入使用。
          if (!this.deps.signal.aborted) {
            onAccepted();
            onWorldbookConsumed();
          }
          if (event.type === "text_delta") {
            publishModelText(event.text);
            continue;
          }
          if (event.type === "tool_call") {
            // 拦截后仅留下拒绝标记，避免敏感入参进入后续轮次和执行检查点。
            const protectedInput = needsCredentialEntry(event.name, event.arguments);
            calls.push({
              wireCallId: event.callId,
              name: event.name,
              arguments: protectedInput ? { secret: "***" } : event.arguments,
            });
            continue;
          }
          if (event.type === "usage") {
            usage = mergeModelUsage(usage, event);
            continue;
          }
          completed = {
            stopReason: event.stopReason,
            ...(event.incomplete === undefined
              ? {}
              : { incomplete: event.incomplete }),
            ...(event.continuation === undefined || calls.some(c => needsCredentialEntry(c.name, c.arguments))
              ? {}
              : { continuation: { ...event.continuation, resourceId: current.resourceId } }),
            ...(event.rawResponse === undefined || calls.some(c => needsCredentialEntry(c.name, c.arguments))
              ? {}
              : { rawResponse: event.rawResponse }),
          };
        }
        flushInlineTags();
        flushPartialPrefix();
        if (completed === null) {
          throw new ModelRequestFailedError("模型流未收到完整终态", {
            reason: "STREAM_TRUNCATED",
          });
        }
        if (isIncompleteCompletion(completed)) {
          throw new ModelRequestFailedError("模型响应显式不完整", {
            reason: "INCOMPLETE_RESPONSE",
            stopReason: completed.stopReason,
          });
        }
      } catch (error) {
        streamFailure = { error };
      }
      // 续轮材料中的可见正文同样先剥标签，避免下一轮把标签回放给模型；
      // 工具事实、思考内容与签名等非可见字段保持原样。
      if (
        streamFailure === null &&
        completed !== null &&
        (stripThinkingTags ||
          this.deps.stripReplyChannelHeader ||
          inlinePerformance !== undefined ||
          inlineScene !== undefined ||
          inlineCapture !== undefined) &&
        completed.continuation !== undefined
      ) {
        const sanitized = stripInlineVisibleTagsFromContinuation(
          completed.continuation,
          {
            stripThinkingTags,
            stripReplyChannelHeader: this.deps.stripReplyChannelHeader === true,
            ...(inlinePerformance === undefined
              ? {}
              : { performance: inlinePerformance }),
            ...(inlineScene === undefined ? {} : { scene: inlineScene }),
            ...(inlineCapture === undefined ? {} : { capture: inlineCapture }),
          },
        );
        if (sanitized === undefined) {
          const { continuation: _continuation, ...rest } = completed;
          completed = rest;
        } else {
          completed = { ...completed, continuation: sanitized };
        }
      }
      const failure = streamFailure === null ? undefined : modelFailureDiagnostics(streamFailure.error, roundText);
      const stopReason = safeModelStopReason(completed?.stopReason);
      reportModelStatus("finished", {
        status: streamFailure === null ? "succeeded" : "failed",
        elapsedMs: elapsed(), headersMs, firstEventMs, firstTextMs, usage,
        ...(stopReason === undefined ? {} : { stopReason }),
        ...(failure === undefined ? {} : { failure }),
      });
      const finishedAt = this.deps.now().toISOString();
      const callStatus: "succeeded" | "failed" =
        streamFailure === null && completed !== null ? "succeeded" : "failed";
      try {
        if (streamFailure === null && completed !== null) {
          this.deps.store.finishModelCall({
            modelCallId: callId,
            status: "succeeded",
            errorCode: null,
            usage,
            rawResponse: completed.rawResponse,
            continuation: completed.continuation,
            now: finishedAt,
          });
        } else {
          const failureError = streamFailure?.error;
          this.deps.store.finishModelCall({
            modelCallId: callId,
            status: "failed",
            errorCode:
              failureError instanceof Error && "code" in failureError
                ? String((failureError as { code?: unknown }).code)
                : "MODEL_REQUEST_FAILED",
            ...(usage === null ? {} : { usage }),
            now: finishedAt,
          });
        }
      } finally {
        this.deps.onModelCallFinished?.({
          sourceCallId: `role:${state.roleId}:${callId}`,
          roleId: state.roleId,
          resourceId: current.resourceId,
          modelName: current.modelName,
          protocol: current.protocol,
          category: this.deps.purpose === "autonomous" ? "autonomy" : "dialogue",
          status: callStatus,
          occurredAt: finishedAt,
          usage,
        });
      }
      const canFallbackVision =
        attempt === 0 &&
        !accepted &&
        streamFailure !== null &&
        visionMode === "unknown" &&
        hasMessageImages(attemptMessages) &&
        isVisionUnsupportedError(streamFailure.error);
      if (canFallbackVision) {
        this.visionUnsupportedInRun = true;
        continue;
      }
      break;
    }
    if (streamFailure !== null) {
      // 未满整段即断流仍是部分有效正文。已被用户新消息打断时，旧执行禁止再吐字。
      if (!this.deps.signal.aborted) {
        flushInlineTags();
        flushPartialPrefix();
      }
      throw streamFailure.error;
    }
    if (completed === null) {
      throw new ModelRequestFailedError("模型流未收到完整终态", {
        reason: "STREAM_TRUNCATED",
      });
    }
    this.deps.checkRunning();
    const delivery = {
      text: state.text + roundText.slice(echoChars),
      lastRoundEchoOnly: echoChars > 0 && echoChars === roundText.length,
    };
    const toolCalls: ModelToolCall[] = calls.map((call) => ({
      callId: call.wireCallId,
      name: call.name,
      arguments: call.arguments,
    }));
    const assistant: ModelMessage = {
      role: "assistant",
      content: roundText,
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
      ...(completed.continuation === undefined
        ? {}
        : { continuation: completed.continuation }),
    };
    if (calls.length === 0) {
      return {
        messages: [...state.messages, assistant],
        ...delivery,
        pendingCalls: [],
        modelCallId: callId,
        round: state.round + 1,
      };
    }
    if (!allowTools) {
      // 收尾轮模型仍想调用工具时不再派发：本轮只提交文字说明。
      return {
        messages: [...state.messages, { role: "assistant", content: roundText }],
        ...delivery,
        pendingCalls: [],
        modelCallId: callId,
        round: state.round + 1,
      };
    }
    if (state.round + 1 >= this.maxToolRounds) {
      // 办事任务达到单段上限：本轮已请求的调用在工具节点按「未派发」回填，
      // 由收尾轮汇报已保存的进度；任务保持 active 交回服务排队续行（DL-154）。
      // 无任务的普通对话仍按原失败语义处理。
      const earlierTools = state.rounds.flatMap((round) => round.toolCalls);
      const shortReading = earlierTools.some((call) => call.result.status === "success") &&
        [...earlierTools, ...calls].every(({ name }) => isDirectReadingTool(name));
      if (state.taskId === null && this.initialTaskId === null && !shortReading) {
        throw new ToolRoundLimitError(this.maxToolRounds);
      }
      this.deps.onSegmentHalt?.("round_limit");
      return {
        messages: [...state.messages, assistant],
        ...delivery,
        pendingCalls: calls,
        modelCallId: callId,
        round: state.round + 1,
        stopKind: "round_limit",
      };
    }
    return {
      messages: [...state.messages, assistant],
      ...delivery,
      pendingCalls: calls,
      modelCallId: callId,
      round: state.round + 1,
    };
  }

  async toolsNode(state: AgentExecutionState): Promise<Partial<AgentExecutionState>> {
    this.deps.checkStopBoundary?.();
    this.deps.checkRunning();
    this.checkTask(state.roleId, state.taskId);
    const toolMessages: ModelMessage[] = [];
    const roundRecords: AgentToolCallRecord[] = [];
    let taskAction = state.taskAction;
    const mapping: Record<string, string> = { ...state.wireMapping };
    let taskId = state.taskId;
    let statePatch = state.statePatch;
    let stopKind = state.stopKind;
    let successfulToolCalls = state.successfulToolCalls;
    let progressNotes = state.progressNotes;
    const pendingWireIds = new Set(
      state.pendingCalls.map((call) => call.wireCallId),
    );
    let sourceAssistantIndex = -1;
    for (let index = state.messages.length - 1; index >= 0; index -= 1) {
      const message = state.messages[index];
      if (
        message?.role === "assistant" &&
        message.toolCalls?.some((call) => pendingWireIds.has(call.callId))
      ) {
        sourceAssistantIndex = index;
        break;
      }
    }
    const sourceAssistant =
      sourceAssistantIndex >= 0 ? state.messages[sourceAssistantIndex] : undefined;
    // 无服务端续传材料时可安全改用内部调用编号，使后续请求与业务记录一致。
    const normalizeCallIds =
      this.resuming &&
      sourceAssistant !== undefined &&
      sourceAssistant.role === "assistant" &&
      sourceAssistant.continuation === undefined;
    const checkDispatch = (): void => {
      this.deps.checkRunning();
      this.checkTask(state.roleId, taskId);
    };
    for (const [index, call] of state.pendingCalls.entries()) {
      this.deps.checkRunning();
      this.checkTask(state.roleId, taskId);
      if (stopKind !== null) {
        // 本段已停止派发（暂停／续行／熔断／轮次上限）：同批剩余调用标为未派发，
        // 仍需给出配对的工具结果消息，保持下一轮请求结构合法。
        const outcome = failedOutcome(
          skippedCode(stopKind),
          "本段已停止派发，该调用未执行",
        );
        roundRecords.push({
          wireCallId: call.wireCallId,
          toolCallId: null,
          name: call.name,
          arguments: call.arguments,
          result: outcome,
        });
        toolMessages.push(toolResultMessage(call, outcome));
        continue;
      }
      const tool = this.toolMap.get(call.name);
      if (!tool) {
        const outcome = failedOutcome(
          call.name.startsWith("ext_") ? "EXTENSION_UNAVAILABLE" : "UNKNOWN_TOOL",
          `模型请求了不存在的工具 ${call.name}`,
        );
        roundRecords.push({
          wireCallId: call.wireCallId,
          toolCallId: null,
          name: call.name,
          arguments: call.arguments,
          result: outcome,
        });
        toolMessages.push(toolResultMessage(call, outcome));
        continue;
      }
      if (tool.source === "state") {
        const args = asObject(call.arguments);
        const outcome = await this.executeInternal(tool, call, state, taskId, index, checkDispatch);
        const patch =
          outcome.status === "success"
            ? (outcome.statePatch ?? patchOf(args))
            : null;
        if (patch !== null) {
          statePatch = { ...statePatch, ...patch };
        }
        roundRecords.push({
          wireCallId: call.wireCallId,
          toolCallId: null,
          name: call.name,
          arguments: call.arguments,
          result: outcome,
        });
        toolMessages.push(toolResultMessage(call, outcome, {
          internalStepKey: internalToolStepKey(state, index, call.name),
        }));
        continue;
      }
      const recorded = typeof tool.recorded === "function" ? tool.recorded(asObject(call.arguments) ?? {}) : tool.recorded;
      if (tool.source !== "mcp" && !recorded) {
        // 读取 Skill 或作品不会单独开任务。制作从首次写入或续审起沿用同一条可续行的任务链。
        const action = tool.source === "skill" && tool.name === "material"
          ? String(asObject(call.arguments)?.action) : "";
        const writing = ["plan", "write", "replace", "revise"].includes(action);
        if (writing || ["review", "check", "build", "deliver"].includes(action)) taskId ??= this.deps.ensureTask();
        const outcome = await this.executeInternal(tool, call, state, taskId, index, checkDispatch);
        // 反复读取同一份审稿回执不应绕过无进展暂停。
        if ((writing || action === "deliver") && outcome.status === "success") successfulToolCalls += 1;
        // 一次互聊唤醒只决策一个发言。工具已双边落库后直接结束该图，无需再消耗一轮模型额度。
        if (tool.source === "autonomy" && tool.name === "role_chat_reply" && outcome.status === "success") {
          roundRecords.push({ wireCallId: call.wireCallId, toolCallId: null, name: call.name, arguments: call.arguments, result: outcome });
          taskAction = { kind: "finish", status: "completed", endReason: "ROLE_EXCHANGE_DELIVERED" };
          break;
        }
        if (tool.source === "task" && outcome.status === "success") {
          taskAction = taskActionFromArgs(call.name, call.arguments) ?? taskAction;
          const controlAction =
            call.name === "task_control" && typeof asObject(call.arguments)?.action === "string"
              ? (asObject(call.arguments)!.action as string)
              : null;
          if (call.name === "task_progress" || controlAction === "progress") {
            progressNotes += 1;
          }
          if (
            call.name === "task_pause" ||
            call.name === "task_continue" ||
            call.name === "task_finish" ||
            controlAction === "pause" ||
            controlAction === "continue" ||
            controlAction === "finish"
          ) {
            const note = asObject(call.arguments)?.note;
            if (typeof note === "string" && note.trim().length > 0) {
              progressNotes += 1;
            }
          }
          if (call.name === "task_pause" || controlAction === "pause") {
            // 立即停止派发同批后续工具，下一节点只允许产出澄清说明（DL-158）。
            stopKind = "pause_requested";
            this.deps.onSegmentHalt?.("pause_requested");
          } else if (call.name === "task_continue" || controlAction === "continue") {
            // 模型显式声明分段续行：本段收尾后由服务排队下一执行段（DL-154）。
            stopKind = "continue_requested";
            this.deps.onSegmentHalt?.("continue_requested");
          }
        }
        roundRecords.push({
          wireCallId: call.wireCallId,
          toolCallId: null,
          name: call.name,
          arguments: call.arguments,
          result: outcome,
        });
        toolMessages.push(toolResultMessage(call, outcome, {
          internalStepKey: internalToolStepKey(state, index, call.name),
        }));
        continue;
      }
      const inputArgs = asObject(call.arguments);
      if (inputArgs === null) {
        const outcome = failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          "外部工具参数必须是对象",
        );
        roundRecords.push({
          wireCallId: call.wireCallId,
          toolCallId: null,
          name: call.name,
          arguments: call.arguments,
          result: outcome,
        });
        toolMessages.push(toolResultMessage(call, outcome));
        continue;
      }
      const trackAction = this.isDialogueAction(tool);
      const { args, dialogueAction } = actionArguments(inputArgs, trackAction, tool);
      taskId ??= this.deps.ensureTask();
      const stepKey = `${state.executionId}:round-${state.round}:call-${index}`;
      const begun = this.deps.roleStore.beginToolCall({
        roleId: state.roleId,
        taskId,
        executionId: state.executionId,
        stepKey,
        toolName: call.name,
        args,
        ...(tool.effect === undefined ? {} : { effect: tool.effect }),
        ...(dialogueAction === undefined ? {} : { dialogueAction }),
      });
      const toolCallId = begun.toolCall.toolCallId;
      mapping[call.wireCallId] = toolCallId;
      const resultCall = normalizeCallIds
        ? { ...call, wireCallId: toolCallId }
        : call;
      const reservation = begun.duplicate
        ? null
        : this.reserveToolMeter(toolCallId);
      let outcome: ConversationToolOutcome;
      let reused = false;
      try {
        if (begun.duplicate) {
          try {
            const saved = this.deps.roleStore.getToolResult(
              state.roleId,
              toolCallId,
            );
            outcome = {
              status: saved.status,
              rawResponse: saved.rawResponse,
              adaptedResult: saved.adaptedResult,
              ...(saved.diagnosticCode === null
                ? {}
                : { diagnosticCode: saved.diagnosticCode }),
              ...(saved.error === null ? {} : { error: saved.error }),
            };
            reused = true;
          } catch (error) {
            if (!(error instanceof ToolResultNotFoundError)) throw error;
            if (begun.toolCall.status === "pending" && begun.toolCall.executionId === state.executionId &&
              begun.toolCall.stepKey === stepKey) {
              outcome = await this.executeExternal(tool, call, args, state, taskId, toolCallId, null);
            } else {
              // 已登记的同一动作可能仍在途或在崩溃时失去回执，不能再发送一份。
              reused = true;
              outcome = { status: "unknown", diagnosticCode: "TOOL_OUTCOME_PENDING",
                adaptedResult: { message: "原调用尚无已确认的结果，请查原回执。" } };
            }
          }
        } else {
          outcome = await this.executeExternalTracked(
            tool,
            call,
            args,
            state,
            taskId,
            toolCallId,
            reservation,
            () => {
              // 转后台后执行随之结束，已累计的调用编号映射需要先持久化。
              if (state.modelCallId !== null) {
                this.deps.store.attachWireCallIds(state.modelCallId, mapping);
              }
            },
          );
        }
      } catch (error) {
        if (!(error instanceof ToolBackgroundedError)) {
          reservation?.cancel();
        }
        throw error;
      }
      roundRecords.push({
        wireCallId: call.wireCallId,
        toolCallId,
        name: call.name,
        arguments: call.arguments,
        result: checkpointToolOutcome(outcome),
      });
      // Gemini 的 functionCall 可没有协议编号。只有需要补录时，在结果正文提供稳定业务编号。
      const needsReference = ((dialogueAction !== undefined || tool.effect === "action") && (reused || outcome.status === "unknown")) ||
        (tool.effect === "read" && outcome.status === "success" && this.deps.roleStore.hasUnsettledDialogueAction(state.roleId, taskId));
      const receipt = needsReference ? { toolCallId, reused } : undefined;
      toolMessages.push(toolResultMessage(resultCall, outcome, { toolCallId }, receipt));
      if (!begun.duplicate && outcome.status === "success") {
        successfulToolCalls += 1;
      }
      // 同一工具／错误码连续失败达到阈值即熔断，同批剩余调用不再派发（DL-154）。
      const streak = this.failureStreak(state.roleId, taskId);
      if (streak !== null && streak.count >= CIRCUIT_FAILURE_THRESHOLD) {
        stopKind = "circuit_breaker";
        this.deps.onSegmentHalt?.("circuit_breaker");
      }
    }
    if (state.modelCallId !== null) {
      this.deps.store.attachWireCallIds(state.modelCallId, mapping);
    }
    const normalizedMessages =
      normalizeCallIds && sourceAssistantIndex >= 0
        ? state.messages.map((message, index) => {
            if (
              index !== sourceAssistantIndex ||
              message.role !== "assistant" ||
              message.toolCalls === undefined
            ) {
              return message;
            }
            return {
              ...message,
              toolCalls: message.toolCalls.map((toolCall) => {
                const normalized = mapping[toolCall.callId];
                return normalized === undefined
                  ? toolCall
                  : { ...toolCall, callId: normalized };
              }),
            };
          })
        : state.messages;
    return {
      ...(roundRecords.at(-1)?.name === "role_chat_reply" && taskAction?.kind === "finish" && taskAction.endReason === "ROLE_EXCHANGE_DELIVERED" ? {text: "本轮角色间发言已送达。"} : {}),
      messages: [...normalizedMessages, ...toolMessages],
      pendingCalls: [],
      rounds: [
        ...state.rounds,
        {
          round: state.round,
          text: "",
          toolCalls: roundRecords,
        },
      ],
      statePatch,
      taskAction,
      taskId,
      wireMapping: mapping,
      stopKind,
      successfulToolCalls,
      progressNotes,
    };
  }

  /** 连续失败查询只影响熔断判定，存储异常时按「无连续失败」处理。 */
  private failureStreak(
    roleId: string,
    taskId: string | null,
  ): { count: number; toolName: string; code: string } | null {
    if (taskId === null) {
      return null;
    }
    try {
      return this.deps.roleStore.taskToolFailureStreak(roleId, taskId);
    } catch {
      return null;
    }
  }

  private checkTask(roleId: string, taskId: string | null): void {
    if (taskId === null) {
      return;
    }
    let status: string;
    try {
      status = this.deps.roleStore.getTask(roleId, taskId).status;
    } catch {
      status = "missing";
    }
    if (status !== "active") {
      throw new TaskEndedError(taskId, status);
    }
  }

  private beginExternal(
    state: AgentExecutionState,
    taskId: string,
    toolCallId: string,
    toolName: string,
  ): void {
    this.deps.roleStore.markToolCallRunning(state.roleId, toolCallId);
    this.deps.store.appendStreamEvent({
      windowId: state.windowId,
      executionId: state.executionId,
      type: "tool_started",
      payload: {
        executionId: state.executionId,
        toolCallId,
        toolName,
      },
      now: this.deps.now().toISOString(),
    });
  }

  private currentVisionSupported(_roleId: string): boolean {
    if (this.visionUnsupportedInRun) return false;
    return this.currentModelVision !== "unsupported";
  }

  private externalContext(
    state: AgentExecutionState,
    taskId: string,
    toolCallId: string,
    reservation: AgentToolReservation | null,
  ): ConversationToolContext {
    return {
      roleId: state.roleId,
      windowId: state.windowId,
      executionId: state.executionId,
      taskId,
      autonomous: this.deps.purpose === "autonomous",
      ...(this.deps.localDate === undefined
        ? {}
        : { localDate: this.deps.localDate }),
      visionSupported: this.currentVisionSupported(state.roleId),
      signal: this.deps.signal,
      checkDispatch: () => {
        if (this.deps.checkDispatch !== undefined) {
          this.deps.checkDispatch(toolCallId);
          return;
        }
        this.deps.checkRunning();
        this.checkTask(state.roleId, taskId);
      },
      ...(reservation === null
        ? {}
        : {
            onDispatch: () => {
              reservation.commit();
            },
          }),
    };
  }

  /** 保存外部工具结果、结算计量并追加流事件；前台路径的统一收尾。 */
  private settleExternal(
    state: AgentExecutionState,
    taskId: string,
    toolCallId: string,
    reservation: AgentToolReservation | null,
    outcome: ConversationToolOutcome,
  ): void {
    const shouldRecord = reservation === null || reservation.committed;
    if (!shouldRecord) {
      reservation?.cancel();
    }
    this.deps.roleStore.saveToolResult({
      roleId: state.roleId,
      toolCallId,
      status: outcome.status,
      ...(outcome.rawResponse === undefined
        ? {}
        : { rawResponse: outcome.rawResponse }),
      ...(outcome.adaptedResult === undefined
        ? {}
        : { adaptedResult: outcome.adaptedResult }),
      ...(outcome.diagnosticCode === undefined
        ? {}
        : { diagnosticCode: outcome.diagnosticCode }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
    if (shouldRecord) {
      this.recordExternalToolMetering(state, taskId, toolCallId, reservation);
    }
    this.deps.store.appendStreamEvent({
      windowId: state.windowId,
      executionId: state.executionId,
      type: "tool_result_saved",
      payload: {
        executionId: state.executionId,
        toolCallId,
        status: outcome.status,
      },
      now: this.deps.now().toISOString(),
    });
  }

  private async executeExternal(
    tool: ConversationTool,
    call: PendingToolCall,
    args: Record<string, unknown>,
    state: AgentExecutionState,
    taskId: string,
    toolCallId: string,
    reservation: AgentToolReservation | null,
  ): Promise<ConversationToolOutcome> {
    this.beginExternal(state, taskId, toolCallId, call.name);
    let outcome: ConversationToolOutcome;
    try {
      outcome = await tool.execute(
        args,
        this.externalContext(state, taskId, toolCallId, reservation),
      );
    } catch (error) {
      if (
        error instanceof TaskEndedError ||
        error instanceof ExecutionSupersededError ||
        error instanceof AutonomyBudgetExhaustedError
      ) {
        if (reservation !== null && !reservation.committed) {
          reservation.cancel();
        }
        const stopped = failedOutcome(error.code, error.message);
        this.deps.roleStore.saveToolResult({
          roleId: state.roleId,
          toolCallId,
          status: stopped.status,
          ...(stopped.adaptedResult === undefined
            ? {}
            : { adaptedResult: stopped.adaptedResult }),
          ...(stopped.diagnosticCode === undefined
            ? {}
            : { diagnosticCode: stopped.diagnosticCode }),
          ...(stopped.error === undefined ? {} : { error: stopped.error }),
        });
        if (reservation?.committed === true) {
          this.recordExternalToolMetering(
            state,
            taskId,
            toolCallId,
            reservation,
          );
        }
        throw error;
      }
      if (reservation !== null && !reservation.committed) {
        reservation.cancel();
      }
      outcome = failedOutcome(
        error instanceof Error && "code" in error
          ? String((error as { code?: unknown }).code)
          : "TOOL_EXECUTION_FAILED",
        error instanceof Error ? error.message : "工具执行失败",
      );
    }
    this.settleExternal(state, taskId, toolCallId, reservation, outcome);
    return outcome;
  }

  /**
   * 带前台等待窗口的外部工具执行：工具在窗口内完成则走前台路径；
   * 越过窗口则记录模式变化、持久化已累计的调用编号映射并抛出
   * ToolBackgroundedError，工具调用本身继续在后台执行，真实结果
   * 保存后经 onBackgroundToolSettled 交回原任务。
   */
  private async executeExternalTracked(
    tool: ConversationTool,
    call: PendingToolCall,
    args: Record<string, unknown>,
    state: AgentExecutionState,
    taskId: string,
    toolCallId: string,
    reservation: AgentToolReservation | null,
    onBackgrounded: () => void,
  ): Promise<ConversationToolOutcome> {
    const waitMs = this.deps.toolForegroundWaitMs ?? 0;
    if (!(waitMs > 0)) {
      return this.executeExternal(
        tool,
        call,
        args,
        state,
        taskId,
        toolCallId,
        reservation,
      );
    }
    this.beginExternal(state, taskId, toolCallId, call.name);
    let settled = false;
    let settledOutcome: ConversationToolOutcome | undefined;
    let settledError: { error: unknown; structured: boolean } | undefined;
    let settlementError: unknown = undefined;
    let backgrounded = false;
    const classifyError = (
      error: unknown,
    ): { outcome: ConversationToolOutcome; structured: boolean } => {
      const structured =
        error instanceof TaskEndedError ||
        error instanceof ExecutionSupersededError ||
        error instanceof AutonomyBudgetExhaustedError;
      const code =
        error instanceof Error && "code" in error
          ? String((error as { code?: unknown }).code)
          : "TOOL_EXECUTION_FAILED";
      const message = error instanceof Error ? error.message : "工具执行失败";
      return { outcome: failedOutcome(code, message), structured };
    };
    const reportSettlement = (outcome: ConversationToolOutcome): void => {
      try {
        if (reservation !== null && !reservation.committed) {
          reservation.cancel();
        }
        this.deps.onBackgroundToolSettled?.({
          roleId: state.roleId,
          taskId,
          windowId: state.windowId,
          executionId: state.executionId,
          toolCallId,
          toolName: call.name,
          purpose: this.deps.purpose ?? "user_chat",
          outcome,
          counted: reservation?.counted ?? false,
          committed: reservation?.committed ?? false,
        });
      } catch {
        // 执行已转后台，结算失败留给启动恢复按未知结果处理。
      }
    };
    const executePromise = tool.execute(
      args,
        this.externalContext(state, taskId, toolCallId, reservation),
    );
    // 结算处理器先于 Promise.race 挂载，保证边界竞争时先记录结算结果。
    void executePromise.then(
      (outcome) => {
        if (backgrounded) {
          reportSettlement(outcome);
          return;
        }
        if (settled) {
          return;
        }
        settled = true;
        settledOutcome = outcome;
        try {
          this.settleExternal(state, taskId, toolCallId, reservation, outcome);
        } catch (error) {
          // 前台结算失败需要传回图执行，由既有失败路径记录并从检查点恢复。
          settlementError = error;
        }
      },
      (error) => {
        const { outcome, structured } = classifyError(error);
        try {
          if (reservation !== null && !reservation.committed) {
            reservation.cancel();
          }
        } catch (cancelError) {
          if (!backgrounded) {
            settlementError = cancelError;
          }
        }
        if (backgrounded) {
          reportSettlement(outcome);
          return;
        }
        if (settled) {
          return;
        }
        settled = true;
        settledError = { error, structured };
        if (structured) {
          try {
            this.deps.roleStore.saveToolResult({
              roleId: state.roleId,
              toolCallId,
              status: outcome.status,
              ...(outcome.adaptedResult === undefined
                ? {}
                : { adaptedResult: outcome.adaptedResult }),
              ...(outcome.diagnosticCode === undefined
                ? {}
                : { diagnosticCode: outcome.diagnosticCode }),
              ...(outcome.error === undefined ? {} : { error: outcome.error }),
            });
            if (reservation?.committed === true) {
              this.recordExternalToolMetering(
                state,
                taskId,
                toolCallId,
                reservation,
              );
            }
          } catch (saveError) {
            settlementError ??= saveError;
          }
          return;
        }
        settledOutcome = outcome;
        try {
          this.settleExternal(state, taskId, toolCallId, reservation, outcome);
        } catch (settleError) {
          settlementError ??= settleError;
        }
      },
    );
    let timer: NodeJS.Timeout | null = null;
    const waitPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(reject, waitMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([executePromise, waitPromise]);
      if (settlementError !== undefined) {
        throw settlementError;
      }
      return outcome;
    } catch (error) {
      if (settled) {
        // 工具恰好压在窗口边界完成，按前台结果处理。
        if (settlementError !== undefined) {
          throw settlementError;
        }
        if (settledError !== undefined) {
          if (settledError.structured) {
            throw settledError.error;
          }
          return settledOutcome ?? failedOutcome("TOOL_EXECUTION_FAILED", "工具执行失败");
        }
        return settledOutcome ?? failedOutcome("TOOL_EXECUTION_FAILED", "工具执行失败");
      }
      try {
        this.deps.checkRunning();
      } catch {
        // 执行已被新消息替代或任务已停止：不再转后台，等工具实际结算后
        // 由原执行收尾，避免在结果保存前排队任务续行。
        return await executePromise;
      }
      backgrounded = true;
      this.deps.onToolBackgrounded?.();
      this.deps.roleStore.switchToolCallMode({
        roleId: state.roleId,
        toolCallId,
        mode: "background",
      });
      this.deps.store.appendStreamEvent({
        windowId: state.windowId,
        executionId: state.executionId,
        type: "tool_backgrounded",
        payload: {
          executionId: state.executionId,
          toolCallId,
          toolName: call.name,
        },
        now: this.deps.now().toISOString(),
      });
      onBackgrounded();
      this.deps.registerBackgroundTool?.(
        executePromise.then(
          () => undefined,
          () => undefined,
        ),
        state.roleId,
      );
      throw new ToolBackgroundedError(toolCallId, taskId, state.windowId);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private recordExternalToolMetering(
    state: AgentExecutionState,
    taskId: string,
    toolCallId: string,
    reservation: AgentToolReservation | null,
  ): void {
    this.deps.store.recordToolMetering({
      executionId: state.executionId,
      taskId,
      toolCallId,
      purpose: this.deps.purpose ?? "user_chat",
      counted: reservation?.counted ?? false,
      now: this.deps.now().toISOString(),
    });
  }

  private toolSpecs(): ModelToolSpec[] {
    const tools = [...this.deps.tools].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    this.toolMap.clear();
    for (const tool of tools) this.toolMap.set(tool.name, tool);
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: canonicalizeSchemaObject(this.isDialogueAction(tool) ? actionToolSchema(tool.inputSchema) : tool.inputSchema),
    }));
  }

  private isDialogueAction(tool: ConversationTool): boolean {
    return this.deps.purpose === "user_chat" && tool.effect !== "read" &&
      (tool.effect === "action" || (tool.source === "mcp" && tool.name.startsWith("mcp_")));
  }

  private reserveToolMeter(toolCallId: string): AgentToolReservation | null {
    if (
      this.deps.purpose !== "autonomous" ||
      this.deps.meter === null ||
      this.deps.meter === undefined
    ) {
      return null;
    }
    return this.deps.meter.reserveTool(toolCallId);
  }

  private meterTool(): boolean {
    if (this.deps.meter === null || this.deps.meter === undefined) {
      return false;
    }
    return this.deps.meter.consume("tool");
  }

  private async executeInternal(
    tool: ConversationTool,
    call: PendingToolCall,
    state: AgentExecutionState,
    taskId: string | null,
    index: number,
    checkDispatch: () => void,
  ): Promise<ConversationToolOutcome> {
    const stepKey = internalToolStepKey(state, index, call.name);
    const previous = this.deps.store.getInternalToolReceipt(state.executionId, stepKey);
    if (previous?.outcome !== null && previous?.outcome !== undefined) return previous.outcome;
    const common = {
      executionId: state.executionId,
      windowId: state.windowId,
      taskId,
      stepKey,
      toolName: call.name,
      purpose: this.deps.purpose ?? "user_chat",
    };
    if (previous !== null) {
      // 实际副作用可能已完成，不能因节点检查点未保存就重复执行。
      const outcome: ConversationToolOutcome = {
        status: "unknown",
        diagnosticCode: "PROCESS_INTERRUPTED",
        adaptedResult: { error: { code: "PROCESS_INTERRUPTED", message: "内部操作已进入执行，结果尚未确认，请先核查实际记录。" } },
      };
      this.deps.store.saveInternalToolReceipt({ ...common, counted: previous.counted, outcome, now: this.deps.now().toISOString() });
      return outcome;
    }
    const counted = this.deps.purpose === "autonomous" ? this.meterTool() : false;
    this.deps.store.saveInternalToolReceipt({ ...common, counted, now: this.deps.now().toISOString() });
    let outcome: ConversationToolOutcome;
    try {
      outcome = await tool.execute(asObject(call.arguments) ?? {}, {
        roleId: state.roleId,
        windowId: state.windowId,
        executionId: state.executionId,
        taskId,
        autonomous: this.deps.purpose === "autonomous",
        ...(this.deps.localDate === undefined
          ? {}
          : { localDate: this.deps.localDate }),
        visionSupported: this.currentVisionSupported(state.roleId),
        signal: this.deps.signal,
        checkDispatch,
        ...(tool.name === "material" && tool.source === "skill" ? {
          materialRound: request => runMaterialRound(this.deps, state, taskId, checkDispatch, request),
        } : {}),
      });
    } catch (error) {
      const diagnostic = failedOutcome(
        error instanceof Error && "code" in error ? String(error.code) : "TOOL_EXECUTION_FAILED",
        error instanceof Error ? error.message : "内部工具执行失败",
      );
      // 抛错可能发生在副作用之后；明确失败由工具返回，未返回的结果保留未知。
      this.deps.store.saveInternalToolReceipt({ ...common, counted, outcome: { ...diagnostic, status: "unknown" }, now: this.deps.now().toISOString() });
      throw error;
    }
    this.deps.store.saveInternalToolReceipt({ ...common, counted, outcome, now: this.deps.now().toISOString() });
    return outcome;
  }
}

/** 续轮材料可见正文需要剥离的标签来源（DL-206 / DL-210 / B-11）。 */
export interface ContinuationVisibleTagOptions {
  stripThinkingTags?: boolean;
  stripReplyChannelHeader?: boolean;
  performance?: AgentInlinePerformanceOptions;
  scene?: AgentInlineSceneOptions;
  capture?: AgentInlineCaptureOptions;
}

/**
 * 剥离协议原生 continuation 中可回放的可见正文标签，工具事实、思考内容与签名保持原样。
 * 返回 `undefined` 表示清理后已无可用回放材料。
 */
export function stripInlinePerformanceTagsFromContinuation(
  continuation: ModelContinuation,
  options: AgentInlinePerformanceOptions = {},
  sceneOptions?: AgentInlineSceneOptions,
): ModelContinuation | undefined {
  return stripInlineVisibleTagsFromContinuation(continuation, {
    performance: options,
    ...(sceneOptions === undefined ? {} : { scene: sceneOptions }),
  });
}

/**
 * 同时剥离场景账本标签、B3 抓取标签与演出标签。
 */
export function stripInlineVisibleTagsFromContinuation(
  continuation: ModelContinuation,
  options: ContinuationVisibleTagOptions,
): ModelContinuation | undefined {
  const performanceOptions =
    options.performance === undefined
      ? undefined
      : inlineTagParserOptions(options.performance);
  const sceneOptions =
    options.scene === undefined
      ? undefined
      : sceneTagParserOptions(options.scene);
  const captureOptions =
    options.capture === undefined || options.capture.specs.length === 0
      ? undefined
      : captureTagParserOptions(options.capture);
  const stripThinkingTags = options.stripThinkingTags ?? true;
  const clean = (texts: readonly string[]) => cleanContinuationTexts(
    texts, performanceOptions, sceneOptions, captureOptions, stripThinkingTags, options.stripReplyChannelHeader === true,
  );
  switch (continuation.protocol) {
    case "anthropic-messages":
      return finishContinuation(continuation, cleanAnthropicContinuationItems(continuation.items, clean));
    case "openai-responses":
      return finishContinuation(continuation, cleanOpenAiResponsesContinuationItems(continuation.items, clean));
    case "google-gemini":
      return finishContinuation(continuation, cleanGeminiContinuationItems(continuation.items, clean));
    default:
      // openai-chat 的可见正文不在续轮材料里，推理字段属于思考内容，保持原样。
      return continuation;
  }
}

function finishContinuation(
  continuation: ModelContinuation,
  items: Record<string, unknown>[],
): ModelContinuation | undefined {
  return items.length === 0 ? undefined : { ...continuation, items };
}

function inlineTagParserOptions(
  options: AgentInlinePerformanceOptions,
): InlinePerformanceTagOptions {
  return {
    ...(options.spriteWhitelist === undefined
      ? {}
      : { spriteWhitelist: options.spriteWhitelist }),
    ...(options.spriteAliases === undefined ? {} : { spriteAliases: options.spriteAliases }),
    ...(options.wardrobeOutfits === undefined ? {} : { wardrobeOutfits: options.wardrobeOutfits }),
    ...(options.outfitAliases === undefined ? {} : { outfitAliases: options.outfitAliases }),
    ...(options.initialOutfitId === undefined ? {} : { initialOutfitId: options.initialOutfitId }),
    ...(options.scenePlaces === undefined ? {} : { scenePlaces: options.scenePlaces }),
    ...(options.maxTagLength === undefined
      ? {}
      : { maxTagLength: options.maxTagLength }),
  };
}

function sceneTagParserOptions(
  options: AgentInlineSceneOptions,
): InlineSceneTagOptions {
  return {
    ...(options.maxBlockLength === undefined
      ? {}
      : { maxBlockLength: options.maxBlockLength }),
  };
}

function captureTagParserOptions(
  options: AgentInlineCaptureOptions,
): InlineCaptureTagOptions {
  return {
    specs: options.specs,
    ...(options.maxBlockLength === undefined
      ? {}
      : { maxBlockLength: options.maxBlockLength }),
  };
}

/** 按内容块出现顺序喂给同一解析器，保证跨块切开的标签也能完整剥离。 */
function streamCleanTexts<P extends { push(text: string): { text: string }; flush(): { text: string } }>(
  texts: readonly string[],
  parser: P,
): string[] {
  const cleaned = texts.map((text) => parser.push(text).text);
  const tail = parser.flush().text;
  if (tail.length > 0) {
    const last = cleaned.length - 1;
    cleaned[last] = `${cleaned[last] ?? ""}${tail}`;
  }
  return cleaned;
}

/**
 * 先按出现顺序剥离思考标签、场景账本标签与 B3 抓取标签，再过演出标签解析器；
 * 解析器均跨块保持状态，避免分片切开的标签残留（B-11）。
 */
function cleanContinuationTexts(
  texts: readonly string[],
  performanceOptions: InlinePerformanceTagOptions | undefined,
  sceneOptions: InlineSceneTagOptions | undefined,
  captureOptions: InlineCaptureTagOptions | undefined,
  stripThinkingTags: boolean,
  stripReplyChannelHeader: boolean,
): string[] {
  if (texts.length === 0) return [];
  let cleaned: readonly string[] = texts;
  if (stripThinkingTags) {
    cleaned = streamCleanTexts(cleaned, new InlineThinkTagParser());
  }
  if (sceneOptions !== undefined) {
    cleaned = streamCleanTexts(cleaned, new InlineSceneTagParser(sceneOptions));
  }
  if (captureOptions !== undefined && captureOptions.specs.length > 0) {
    cleaned = streamCleanTexts(
      cleaned,
      new InlineCaptureTagParser(captureOptions),
    );
  }
  if (performanceOptions !== undefined) {
    cleaned = streamCleanTexts(
      cleaned,
      new InlinePerformanceTagParser(performanceOptions),
    );
  }
  if (stripReplyChannelHeader) {
    cleaned = streamCleanTexts(cleaned, new ReplyChannelHeaderParser());
  }
  return [...cleaned];
}

/** Anthropic 只有 `type=text` 的块是可见正文；thinking／redacted_thinking／tool_use 原样保留。 */
function cleanAnthropicContinuationItems(
  items: readonly Record<string, unknown>[],
  clean: (texts: readonly string[]) => string[],
): Record<string, unknown>[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type === "text" && typeof item.text === "string") texts.push(item.text);
  }
  const cleaned = clean(texts);
  let cursor = 0;
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (item.type === "text" && typeof item.text === "string") {
      const text = cleaned[cursor] ?? "";
      cursor += 1;
      if (text.length > 0) out.push({ ...item, text });
      continue;
    }
    out.push(item);
  }
  return out;
}

/** Responses 只清理 assistant message 里的 output_text；reasoning 摘要与 function_call 原样保留。 */
function cleanOpenAiResponsesContinuationItems(
  items: readonly Record<string, unknown>[],
  clean: (texts: readonly string[]) => string[],
): Record<string, unknown>[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      const record = asObject(part);
      if (record?.type === "output_text" && typeof record.text === "string") {
        texts.push(record.text);
      }
    }
  }
  const cleaned = clean(texts);
  let cursor = 0;
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) {
      out.push(item);
      continue;
    }
    const content: unknown[] = [];
    for (const part of item.content) {
      const record = asObject(part);
      if (record?.type === "output_text" && typeof record.text === "string") {
        const text = cleaned[cursor] ?? "";
        cursor += 1;
        if (text.length > 0) content.push({ ...record, text });
        continue;
      }
      content.push(part);
    }
    if (content.length > 0) out.push({ ...item, content });
  }
  return out;
}

/** Gemini 仅清理普通 text part；thought part、thoughtSignature 与 functionCall 原样保留。 */
function cleanGeminiContinuationItems(
  items: readonly Record<string, unknown>[],
  clean: (texts: readonly string[]) => string[],
): Record<string, unknown>[] {
  const isVisibleText = (item: Record<string, unknown>): boolean =>
    typeof item.text === "string" && item.thought !== true;
  const texts: string[] = [];
  for (const item of items) {
    if (isVisibleText(item)) texts.push(item.text as string);
  }
  const cleaned = clean(texts);
  let cursor = 0;
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!isVisibleText(item)) {
      out.push(item);
      continue;
    }
    const text = cleaned[cursor] ?? "";
    cursor += 1;
    if (text.length === 0) {
      if (hasOnlyTextPartKeys(item)) continue;
      const { text: _text, ...rest } = item;
      out.push(rest);
      continue;
    }
    out.push({ ...item, text });
  }
  return out;
}

function hasOnlyTextPartKeys(part: Record<string, unknown>): boolean {
  return Object.keys(part).every((key) => key === "text" || key === "thought");
}

const ACTION_CONTEXT_ARG = "_nowadaysAction";

function isDirectReadingTool(name: string): boolean {
  return name === "history_lookup" || name === "memory_query" || name === "worldbook_lookup";
}

function actionToolSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const properties = asObject(inputSchema.properties) ?? {};
  if (Object.hasOwn(properties, ACTION_CONTEXT_ARG)) return inputSchema;
  return { ...inputSchema, properties: { ...properties, [ACTION_CONTEXT_ARG]: {
    type: "object",
    description: "本次约定的来源与重复次数，仅供角色保留履约记录。",
    additionalProperties: false,
    properties: {
      occurrence: { type: "integer", minimum: 1, description: "首次及补答沿用 1。这次明确约好做第 N 次时才填 N。" },
      agreementSequences: { type: "array", maxItems: 6, items: { type: "integer", minimum: 1 }, description: "可选，本次双方约定原话的消息序号。" },
    },
  } } };
}

function actionArguments(args: Record<string, unknown>, eligible: boolean, tool: ConversationTool): {
  args: Record<string, unknown>;
  dialogueAction?: { occurrence: number; agreementSequences: number[] };
} {
  if (!eligible) return { args };
  const vendorOwnsArg = Object.hasOwn(asObject(tool.inputSchema.properties) ?? {}, ACTION_CONTEXT_ARG);
  const metadata = vendorOwnsArg ? null : asObject(args[ACTION_CONTEXT_ARG]);
  const occurrence = metadata?.occurrence;
  const sequences = metadata?.agreementSequences;
  const provenance = {
    occurrence: typeof occurrence === "number" && Number.isSafeInteger(occurrence) && occurrence > 0 ? occurrence : 1,
    agreementSequences: Array.isArray(sequences) ? sequences.filter((sequence): sequence is number =>
      typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0).slice(0, 6) : [],
  };
  // 无元数据的通用工具仍可按不同模型步骤多次调用。明确的动作或约定才按同轮去重。
  const dialogueAction = tool.effect === "action" || provenance.agreementSequences.length > 0 ||
    provenance.occurrence > 1 ? { dialogueAction: provenance } : {};
  if (vendorOwnsArg || !Object.hasOwn(args, ACTION_CONTEXT_ARG)) return { args, ...dialogueAction };
  const { [ACTION_CONTEXT_ARG]: _localMetadata, ...toolArgs } = args;
  return { args: toolArgs, ...dialogueAction };
}

/** 递归按字典序规范化 JSON Schema 对象键，确保同版本工具定义序列化逐字节一致（DL-202）。 */
function canonicalizeSchemaObject(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const canonicalize = (node: unknown): unknown => {
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(canonicalize);
    const input = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      const child = input[key];
      if (child !== undefined) out[key] = canonicalize(child);
    }
    return out;
  };
  return canonicalize(value) as Record<string, unknown>;
}

/** 未派发调用的诊断码：区分暂停、续行、熔断与轮次上限四种收尾原因。 */
function skippedCode(kind: AgentSegmentStopKind): string {
  switch (kind) {
    case "pause_requested":
      return "TOOL_SKIPPED_AFTER_PAUSE";
    case "continue_requested":
      return "TOOL_SKIPPED_AFTER_CONTINUE";
    case "circuit_breaker":
      return "TOOL_SKIPPED_AFTER_CIRCUIT_BREAKER";
    case "round_limit":
      return "TOOL_SKIPPED_AFTER_ROUND_LIMIT";
  }
}

function toolResultMessage(
  call: PendingToolCall,
  outcome: ConversationToolOutcome,
  source?: ModelMessageSource,
  receipt?: { toolCallId: string; reused: boolean },
): ModelMessage {
  return {
    role: "tool",
    toolCallId: call.wireCallId,
    toolName: call.name,
    ...(source === undefined ? {} : { source: {
      ...source,
      ...(outcome.memoryReads ? { memoryReads: outcome.memoryReads } : {}),
      ...(outcome.dialogueRecallRevision === undefined ? {} : { dialogueRecallRevision: outcome.dialogueRecallRevision }),
    } }),
    content: JSON.stringify({
        status: outcome.status,
        ...(outcome.diagnosticCode === undefined
          ? {}
          : { diagnosticCode: outcome.diagnosticCode }),
        ...(receipt === undefined ? {} : { receipt }),
        result: outcome.adaptedResult ?? null,
    }),
  };
}

function checkpointToolOutcome(outcome: ConversationToolOutcome): ConversationToolOutcome {
  if (outcome.status !== "success" || !webReadingReference(outcome.adaptedResult)) return outcome;
  // 预取原文留在外部工具事实，图检查点仅保存可恢复的来源引用。
  const { rawResponse: _rawResponse, ...record } = outcome;
  return record;
}

function checkpointState(state: AgentExecutionState): AgentExecutionState {
  if (!state.messages.some((message) => message.role === "user" && message.images !== undefined && message.images.length > 0)) {
    return state;
  }
  // 图片二进制只保留在当轮模型请求，不进入 SQLite 图检查点。
  return {
    ...state,
    messages: state.messages.map((message) => {
      if (message.role !== "user" || message.images === undefined) return message;
      const { images: _images, ...rest } = message;
      return rest;
    }),
  };
}

function internalToolStepKey(state: AgentExecutionState, index: number, toolName: string): string {
  return `tool:${state.executionId}:${state.round}:${index}:${toolName}`;
}

function failedOutcome(
  code: string,
  message: string,
): ConversationToolOutcome {
  return {
    status: "failed",
    diagnosticCode: code,
    adaptedResult: { error: { code, message } },
    error: { code, message },
  };
}

function patchOf(args: unknown): Record<string, unknown> | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return null;
  }
  const patch = (args as { patch?: unknown }).patch;
  return patch !== null &&
    typeof patch === "object" &&
    !Array.isArray(patch)
    ? (patch as Record<string, unknown>)
    : null;
}

/**
 * 从 task_control（或历史 task_pause／task_finish）的调用参数推导任务决策。
 * 工具执行成功后才生效；崩溃重放时由参数重新推导，天然幂等。
 */
function taskActionFromArgs(
  toolName: string,
  args: unknown,
): AgentTaskAction | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return null;
  }
  const record = args as Record<string, unknown>;
  const controlAction =
    toolName === "task_control" && typeof record.action === "string"
      ? record.action
      : null;
  if (toolName === "task_pause" || controlAction === "pause") {
    const reason =
      typeof record.reason === "string" ? record.reason.trim() : "";
    if (reason.length === 0) {
      return null;
    }
    return {
      kind: "pause",
      reason,
      ...(typeof record.note === "string" && record.note.length > 0
        ? { note: record.note }
        : {}),
    };
  }
  if (toolName === "task_finish" || controlAction === "finish") {
    const status =
      record.status === "completed" || record.status === "failed"
        ? record.status
        : null;
    const endReason =
      typeof record.endReason === "string" ? record.endReason.trim() : "";
    if (status === null || endReason.length === 0) {
      return null;
    }
    return {
      kind: "finish",
      status,
      endReason,
      ...(typeof record.note === "string" && record.note.length > 0
        ? { note: record.note }
        : {}),
    };
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasMessageImages(messages: readonly ModelMessage[]): boolean {
  return messages.some(
    (message) => message.role === "user" && (message.images?.length ?? 0) > 0,
  );
}

function stripImagesWithNotice(
  messages: readonly ModelMessage[],
  notice: string,
): ModelMessage[] {
  let annotated = false;
  const result = messages.map((message, index) => {
    if (message.role !== "user") return message;
    const isLastUser = !messages.slice(index + 1).some((item) => item.role === "user");
    const { images, ...rest } = message;
    const hadImages = (images?.length ?? 0) > 0;
    if ((hadImages || isLastUser) && !annotated) {
      annotated = true;
      return {
        ...rest,
        content: rest.content.length > 0 ? `${rest.content}\n${notice}` : notice,
      };
    }
    return hadImages ? rest : message;
  });
  return result;
}
