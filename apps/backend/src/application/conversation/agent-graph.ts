import { startTurnModelCall } from "./turn-model-call.js";
import { modelFailureDiagnostics, safeModelStopReason } from "./conversation-failure-diagnostics.js";
import { needsCredentialEntry } from "../role/admin-credentials.js";
import { runIsolatedRound } from "./isolated-model-round.js";
import { DEFAULT_MAX_TOOL_ROUNDS, CIRCUIT_FAILURE_THRESHOLD } from "./turn-engine.js";
import type { TurnCheckpoints, TurnEngine, TurnInput, AgentToolReservation, AgentInlinePerformanceOptions,
  AgentInlineSceneOptions, AgentInlineCaptureOptions, TurnEngineDeps as AgentGraphDeps } from "./turn-engine.js";
import { uniqueToolMap } from "../../mcp/tool-catalog.js";
import { legacyEngineeringTool } from "../../mcp/engineering-tools.js";
import { legacyMcpTool, toolDispatchPolicy } from "./tool-dispatcher.js";
import {
  AppError,
  AutonomyBudgetExhaustedError,
  ExecutionSupersededError,
  ModelRequestFailedError,
  TaskEndedError,
  ToolBackgroundedError,
} from "../../domain/errors.js";
import type {
  AgentExecutionState,
  AgentRunResult,
  AgentSegmentStopKind,
  AgentTaskAction,
  AgentToolCallRecord,
  BackgroundToolSettlement,
  ConversationTool,
  ConversationToolContext,
  ConversationToolOutcome,
  ExecutionNode,
  PendingToolCall,
} from "../../domain/conversation.js";
import {
  isIncompleteCompletion,
  isLengthStop,
  isVisionUnsupportedError,
  type ModelContinuation,
  type ModelMessage,
  type ModelMessageSource,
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
import { InlineThinkTagParser, type InlineProtocolFault } from "../../domain/inline-think-tags.js";
import { ReplyChannelHeaderParser } from "../../domain/reply-channel-header.js";
import {
  InlineSceneTagParser,
  type InlineSceneTagOptions,
  type SceneBlockResult,
} from "../../domain/inline-scene-tags.js";
import {
  InlineCaptureTagParser,
  type CapturedTagBlock,
  type InlineCaptureTagOptions,
} from "../../domain/inline-capture-tags.js";
import type { SceneLedgerPatch } from "../../domain/scene-ledger.js";
import { mergeModelUsage } from "../../domain/token-usage.js";
import { webReadingReference } from "../../domain/web-reading.js";
import { decisionQuery, selectAgentContext } from "./agent-context.js";

export { DEFAULT_MAX_TOOL_ROUNDS, CIRCUIT_FAILURE_THRESHOLD } from "./turn-engine.js";
export type { AgentModelHandle, AgentToolReservation, AgentCallMeter, AgentInlinePerformanceOptions, AgentRoundPrompt, AgentInlineSceneOptions, AgentInlineCaptureOptions, TurnEngineDeps as AgentGraphDeps } from "./turn-engine.js";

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

export class AgentGraphRunner implements TurnEngine {
  private toolMap: Map<string, ConversationTool>;
  private readonly maxToolRounds: number;
  private resuming = false;
  private firstModelBoundary = true;
  private visionUnsupportedInRun = false;
  private currentModelVision: ModelVisionSupport = "unknown";
  /** 本次执行开始时的任务编号；用于判断轮次上限后能否续行。 */
  private initialTaskId: string | null = null;

  constructor(
    private readonly deps: AgentGraphDeps,
    private readonly checkpoints: TurnCheckpoints,
  ) {
    this.toolMap = uniqueToolMap(deps.replyOnly ? [] : deps.tools);
    this.maxToolRounds = deps.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  }

  async run(input: TurnInput): Promise<AgentRunResult> {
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
    if (!saved && input.sceneOutput !== undefined) {
      state = { ...state, sceneOutput: input.sceneOutput };
    }
    let step = saved?.step ?? 0;
    let nextNode: ExecutionNode = saved?.nextNode ?? "model";
    // 只读回复只有一个模型节点，唯一合法的持久化边界是已完成的纯文字。
    // 不从旧检查点恢复任务、工具节点、调用上下文或待提交的状态。
    if (this.deps.replyOnly && (
      input.taskId != null || state.taskId !== null || state.taskAction !== null ||
      state.executionId !== input.executionId || state.roleId !== input.roleId || state.windowId !== input.windowId ||
      (saved && (nextNode !== "done" || state.round !== 1 || !state.modelCallId)) ||
      state.pendingCalls.length || state.rounds.length || Object.keys(state.wireMapping).length ||
      Object.keys(state.statePatch).length || state.stopKind !== null || state.successfulToolCalls || state.progressNotes ||
      state.messages.some(message => message.role === "tool" ||
        (message.role === "assistant" && (message.toolCalls?.length || message.continuation)))
    )) throw new AppError(409, "REPLY_ONLY_STATE_INVALID", "只读回复无法接续任务或工具状态");
    if (saved?.state.stopKind && nextNode !== "done") this.deps.onSegmentHalt?.(saved.state.stopKind);
    while (nextNode !== "done") {
      if (nextNode === "model") {
        state = { ...state, ...await this.modelNode(state) };
        nextNode = state.pendingCalls.length > 0 ? "tools" : "done";
      } else if (nextNode === "tools") {
        state = { ...state, ...await this.toolsNode(state) };
        // 角色互聊的发言已由工具双边提交，直接交回调度层。
        if (state.taskAction?.kind === "finish" && (
          state.taskAction.endReason === "ROLE_EXCHANGE_DELIVERED" && state.rounds.at(-1)?.toolCalls.at(-1)?.name === "role_chat_reply" ||
          state.taskAction.endReason === "AUTONOMY_FINISHED" && state.rounds.at(-1)?.toolCalls.at(-1)?.name === "autonomy_finish")) {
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
    this.deps.taskSteps.checkActive(state.roleId, state.taskId);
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
      ? this.deps.modelCalls.matchesResource(state.modelCallId, current.resourceId)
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
            "[当前对话模型不支持视觉识图，无法直接查看图片内容，请勿编造画面。本轮无法查看图片，不得编造]",
          )
        : rawPrepared;
    const sampling = this.deps.sampling;
    const {
      worldbookSelection,
      promptBudgetReport,
      memoryReads,
      budgetMode,
      budgetUsed,
      budgetLimit,
      stripContinuityTags = typeof prompt !== "string" && prompt.stripContinuityTags === true,
      ...request
    } = selectAgentContext({
      request: {
        modelName: current.modelName,
        ...(current.declaredLevels && { declaredLevels: current.declaredLevels }),
        resourceId: current.resourceId,
        sessionId: `${state.roleId}/${state.windowId}`,
        ...(sampling === undefined ? {} : { sampling }),
        system: "",
        messages: preparedMessages,
        // 收尾仍提供工具定义；返回的调用一律不派发。
        tools: this.toolSpecs(this.deps.purpose==="autonomous" && (current.contextWindowTokens ?? Infinity)<=8192),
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
    let protocolFault: InlineProtocolFault | undefined;
    let thinkParser: InlineThinkTagParser | null = null;
    let sceneParser: InlineSceneTagParser | null = null;
    let captureParser: InlineCaptureTagParser | null = null;
    let inlineParser: InlinePerformanceTagParser | null = null;
    const inlineScene = this.deps.inlineSceneTags;
    const inlineCapture = this.deps.inlineCaptureTags;
    // 请求生成短场记和保护私密边界是两个独立决定。字面讨论、裁切或同名捕获都不取消保护。
    const privateOpen = () => thinkParser?.inPrivateBlock === true;
    const overflowed = () => thinkParser?.sawOverflow === true;
    const hasPrivateRecord = () => stripContinuityTags || thinkParser?.sawContinuity === true;
    // 只将成功尝试的隐藏候选交回宿主。已经发布的正文和演出偏移仍按原时序保留。
    const blocks: SceneBlockResult[] = [];
    const patches: SceneLedgerPatch[] = [];
    const captures: CapturedTagBlock[] = [];
    let invalidScene = false;
    let trailingSceneBlock = false;
    let truncatedTail = false;
    let unsafeTool = false;
    let truncatedCapture = false;
    const resetInlineParsers = (): void => {
      protocolFault = undefined;
      blocks.length = 0;
      truncatedTail = unsafeTool = false;
      patches.length = 0;
      captures.length = 0;
      invalidScene = truncatedCapture = false;
      trailingSceneBlock = false;
      thinkParser = new InlineThinkTagParser({ enabled: stripThinkingTags, continuity: true });
      sceneParser = inlineScene === undefined
        ? null
        : new InlineSceneTagParser({ ...sceneTagParserOptions(inlineScene), onBlock: block => blocks.push(block) });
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
    // 严格流水线顺序：InlineThinkTagParser -> InlineSceneTagParser -> InlineCaptureTagParser -> InlinePerformanceTagParser（B-11）。
    const pushDownstreamTags = (text: string): void => {
      let remainder = text;
      if (sceneParser !== null) {
        const sceneChunk = sceneParser.push(remainder);
        patches.push(...sceneChunk.patches);
        remainder = sceneChunk.text;
      }
      if (captureParser !== null) {
        const captureChunk = captureParser.push(remainder);
        captures.push(...captureChunk.captures);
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
      const chunk = thinkParser?.push(text);
      protocolFault ??= chunk?.fault;
      const cleaned = chunk?.text ?? text;
      if (cleaned) pushDownstreamTags(cleaned);
    };
    const flushInlineTags = (): void => {
      if (inlineFlushed) return;
      inlineFlushed = true;
      let tailText = "";
      if (thinkParser !== null) {
        const { text: thinkTail, fault } = thinkParser.flush();
        protocolFault ??= fault;
        if (thinkTail.length > 0) {
          if (sceneParser !== null) {
            const sHead = sceneParser.push(thinkTail);
            patches.push(...sHead.patches);
            tailText = sHead.text;
          } else {
            tailText = thinkTail;
          }
        }
      }
      if (sceneParser !== null) {
        truncatedTail = sceneParser.inSceneTail;
        const sceneTail = sceneParser.flush();
        trailingSceneBlock = sceneParser.endsWithBlock;
        patches.push(...sceneTail.patches);
        invalidScene = sceneParser.invalidCount > 0;
        tailText = `${tailText}${sceneTail.text}`;
      }
      if (captureParser !== null) {
        if (tailText.length > 0) {
          const capHead = captureParser.push(tailText);
          captures.push(...capHead.captures);
          tailText = capHead.text;
        }
        const capTail = captureParser.flush();
        captures.push(...capTail.captures);
        truncatedCapture = captureParser.truncatedCount > 0;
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
    let thoughtStart: number | undefined;
    let routing: { route: "proxy" | "direct"; routeSource?: string } | undefined;
    const vertex = current.protocol === "google-gemini" && /^https:\/\/(?:[\w-]+-)?aiplatform\.googleapis\.com\//u.test(current.baseUrl ?? "");
    const endpoint = !vertex ? undefined : current.baseUrl?.includes("/locations/global/")
      ? "global" : current.baseUrl?.includes("/locations/") ? "regional" : "express";
    const elapsed = (): number => Math.round(performance.now() - started);
    const reportModelStatus = (stage: string, diagnostics: Record<string, unknown> = {}): void => {
      try {
        this.deps.modelCalls.status({
          windowId: state.windowId, executionId: state.executionId,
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
        retainedBlocks: promptBudgetReport.retainedBlocks,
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
    for (let attempt = 0; attempt < (this.deps.dispatchPolicy === "singleAttempt" ? 1 : 2); attempt += 1) {
      // 图片被拒后的纯文本重试也是新派发，等待期间原请求可能已停止或撤权。
      if (attempt > 0) this.deps.checkRunning();
      const attemptMessages = attempt === 0
        ? request.messages
        : stripImagesWithNotice(
            request.messages,
            "[模型拒绝接收图片输入（可能不支持识图），已自动退回纯文本继续回答，请如实说明无法查看图片]",
          );
      const call = startTurnModelCall(this.deps, state, current, attempt === 0 && counted);
      callId = call.callId;
      roundText = "";
      comparingPrefix = previous.length > 0;
      echoChars = 0;
      pendingInlineDirectives = [];
      resetInlineParsers();
      inlineFlushed = false;
      accepted = false;
      worldbookConsumed = false;
      started = performance.now();
      headersMs = firstEventMs = firstTextMs = thoughtStart = undefined;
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
          ...(this.deps.beforeModelDispatch && { beforeDispatch: this.deps.beforeModelDispatch }),
          onAccepted: () => {
            headersMs ??= elapsed();
            reportModelStatus("connected", { headersMs });
            if (!this.deps.signal.aborted) onAccepted();
          },
          onStreamEvent: () => { firstEventMs ??= elapsed(); },
          onReasoning: () => { if (firstTextMs === undefined) thoughtStart ??= elapsed(); },
          onOutboundRoute: (route) => { routing = route; },
        })) {
          // 无 HTTP 生命周期的适配器以首个模型事件确认接受；世界书在有模型事件后计入使用。
          if (!this.deps.signal.aborted) {
            onAccepted();
            onWorldbookConsumed();
          }
          // 隔离后只读计量与终态。此批工具未派发，也不能进入下轮或检查点。
          if (protocolFault && (event.type === "text_delta" || event.type === "tool_call")) continue;
          if (event.type === "text_delta") {
            publishModelText(event.text);
            continue;
          }
          if (event.type === "tool_call") {
            if (privateOpen() || containsPrivateMarker(event)) {
              unsafeTool = true;
              continue;
            }
            // 未声明工具的只读请求只接受文字。忽略上游越界的调用及其原生续轮材料。
            if (this.deps.replyOnly) continue;
            // 拦截后仅留下拒绝标记，避免敏感入参进入后续轮次和执行检查点。
            const protectedInput = needsCredentialEntry(event.name, event.arguments);
            if (calls.some(call => call.wireCallId === event.callId)) {
              throw new ModelRequestFailedError("模型在同一批返回重复工具调用号", { reason: "DUPLICATE_TOOL_CALL_ID" });
            }
            calls.push({
              wireCallId: event.callId,
              name: event.name,
              ...(event.name.startsWith("mcp_") && { mcpIdentity: "resource-v1" as const }),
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
            ...(this.deps.replyOnly || event.continuation === undefined || calls.some(c => needsCredentialEntry(c.name, c.arguments))
              ? {}
              : { continuation: { ...event.continuation, resourceId: current.resourceId } }),
            // 原始协议分片可能包含临时场记。该轮只保存净化过的续轮材料及计量。
            ...(this.deps.replyOnly || event.rawResponse === undefined || hasPrivateRecord() || containsPrivateMarker(event.rawResponse) ||
              calls.some(c => needsCredentialEntry(c.name, c.arguments))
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
        if (unsafeTool || (overflowed() && calls.length)) protocolFault ??= "CONTINUITY_TOOL_CONFLICT";
        if (overflowed()) {
          delete completed.rawResponse;
          delete completed.continuation;
        }
        // 只有明确长度终帧、首轮无工具、严格尾标记、分段器已发布全部正文才可正常结束。
        const tailOnly = isLengthStop(completed.stopReason) && inlineScene?.allowTruncatedTail && truncatedTail &&
          !protocolFault && !overflowed() && !calls.length && !completed.continuation && !state.round &&
          !state.taskId && !state.pendingCalls.length && !state.successfulToolCalls && !truncatedCapture &&
          !!roundText.slice(echoChars).trim() && this.deps.onTrailingControlBlock?.() === true;
        if (tailOnly) {
          patches.length = captures.length = 0;
          blocks.splice(0, blocks.length, { patch: {}, rejectedKeys: [], structuralFault: true, truncated: true, empty: false });
          invalidScene = true;
          delete completed.rawResponse;
        } else if (isIncompleteCompletion(completed)) {
          throw new ModelRequestFailedError("模型响应显式不完整", {
            reason: "INCOMPLETE_RESPONSE",
            stopReason: completed.stopReason,
          });
        }
        // 续轮材料中的可见正文同样先剥标签，避免下一轮把标签回放给模型；
        // 工具事实、思考内容与签名等非可见字段保持原样。
        if (!protocolFault && completed.continuation !== undefined) {
          let continuationHasRecord = false;
          let continuationOverflow = false;
          const sanitized = stripInlineVisibleTagsFromContinuation(
            completed.continuation,
            {
              stripThinkingTags,
              onOverflow: () => { continuationOverflow = true; },
              onContinuity: () => { continuationHasRecord = true; },
              onFault: fault => { protocolFault ??= fault; },
              stripReplyChannelHeader: this.deps.stripReplyChannelHeader === true,
              ...(inlinePerformance === undefined
                ? {}
                : { performance: inlinePerformance }),
              ...(inlineScene === undefined ? {} : { scene: inlineScene }),
              ...(inlineCapture === undefined ? {} : { capture: inlineCapture }),
            },
          );
          if (continuationHasRecord) delete completed.rawResponse;
          if (continuationOverflow && calls.length) protocolFault ??= "CONTINUITY_TOOL_CONFLICT";
          if (!sanitized || continuationOverflow || (!calls.length && hasPrivateRecord() && !continuationHasRecord)) {
            const { continuation: _continuation, ...rest } = completed;
            completed = rest;
          } else {
            completed = { ...completed, continuation: sanitized };
          }
        }
      } catch (error) {
        streamFailure = { error };
        // 不完整终帧可能在续轮净化之前抛错，失败结算只保留终态与用量。
        if (completed) {
          delete completed.rawResponse;
          delete completed.continuation;
        }
        // 断流也须检查未闭合场记。下游发布失败不能跳过本次调用结算。
        if (!this.deps.signal.aborted) {
          try {
            flushInlineTags();
            flushPartialPrefix();
          } catch (publishError) {
            streamFailure = { error: publishError };
          }
        }
      }
      if (protocolFault) {
        // 取消与上游终帧可能同时到达，未净化的原生续轮在任何情况下都不能按成功保存。
        completed = null;
        streamFailure = { error: new ModelRequestFailedError("临时场记协议损坏", { reason: protocolFault }) };
      }
      const failure = streamFailure === null ? undefined : modelFailureDiagnostics(streamFailure.error, roundText);
      const stopReason = safeModelStopReason(completed?.stopReason);
      reportModelStatus("finished", {
        status: streamFailure === null ? "succeeded" : "failed",
        elapsedMs: elapsed(), headersMs, firstEventMs, firstTextMs, usage,
        ...(stopReason === undefined ? {} : { stopReason }),
        ...(failure === undefined ? {} : { failure }),
      });
      call.finish({ completed, streamFailure, usage,
        diagnostics: () => ({
          elapsedMs: elapsed(),
          ...(firstTextMs === undefined ? {} : { firstTextMs }),
          ...(thoughtStart === undefined ? {} : { reasoningMs: Math.max(0, (firstTextMs ?? elapsed()) - thoughtStart) }),
          ...(failure && { failure: failure.reason ?? (failure.httpStatus ? "HTTP_" + failure.httpStatus : failure.stage), rateLimited: failure.httpStatus === 429 }),
        }),
      });
      const canFallbackVision =
        attempt === 0 &&
        !accepted &&
        streamFailure !== null &&
        visionMode === "unknown" &&
        hasMessageImages(attemptMessages) &&
        isVisionUnsupportedError(streamFailure.error);
      if (canFallbackVision && this.deps.dispatchPolicy === "singleAttempt") {
        throw new AppError(422, "MOBILE_IMAGE_REJECTED", "本轮未能识图，未自动重试。可选择仅根据配文继续");
      }
      if (canFallbackVision) {
        this.visionUnsupportedInRun = true;
        continue;
      }
      break;
    }
    if (streamFailure !== null) {
      // 隔离后不再有可见后继，仅传递明确分隔事实。取消不触发任何补发。
      if (!this.deps.signal.aborted && roundText.length > echoChars && (protocolFault || trailingSceneBlock || truncatedTail)) {
        this.deps.onTrailingControlBlock?.();
      }
      throw streamFailure.error;
    }
    if (completed === null) {
      throw new ModelRequestFailedError("模型流未收到完整终态", {
        reason: "STREAM_TRUNCATED",
      });
    }
    this.deps.checkRunning();
    if (blocks.length) inlineScene?.onBlocks?.(blocks);
    if (patches.length) inlineScene?.onPatches?.(patches);
    if (invalidScene) inlineScene?.onInvalidPatch?.();
    if (captures.length) inlineCapture?.onCaptures?.(captures);
    if (truncatedCapture) inlineCapture?.onTruncated?.();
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
    if (this.deps.replyOnly) throw new AppError(403, "REPLY_ONLY_TOOL_FORBIDDEN", "只读回复不能调用工具");
    this.deps.checkStopBoundary?.();
    this.deps.checkRunning();
    this.deps.taskSteps.checkActive(state.roleId, state.taskId);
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
      this.deps.taskSteps.checkActive(state.roleId, taskId);
    };
    for (const [index, call] of state.pendingCalls.entries()) {
      this.deps.checkRunning();
      this.deps.taskSteps.checkActive(state.roleId, taskId);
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
      const restoring = this.resuming && this.firstModelBoundary;
      const legacy = restoring && call.name.startsWith("mcp_") && call.mcpIdentity === undefined;
      const tool = legacy ? legacyMcpTool(this.toolMap.values(), call.name)
        : this.toolMap.get(call.name) ?? legacyEngineeringTool(this.toolMap, call.name);
      if (!tool) {
        // 当前目录可能已移除旧服务。优先取原步骤回执，不能确认目标时禁止外发。
        const previous = restoring ? this.deps.toolCalls.recover(state.roleId, {
          executionId: state.executionId, stepKey: `${state.executionId}:round-${state.round}:call-${index}`, toolName: call.name,
        }) : null;
        const missing = legacy
          ? failedOutcome("MCP_TOOL_IDENTITY_UNVERIFIED", "旧检查点无法唯一确认原 MCP 服务，请先核查原操作，切勿直接重试")
          : failedOutcome(call.name.startsWith("ext_") ? "EXTENSION_UNAVAILABLE" : "UNKNOWN_TOOL", `模型请求了不存在的工具 ${call.name}`);
        const outcome = previous ? previous.outcome ??
          { ...missing, status: "unknown" as const } : missing;
        if (previous) mapping[call.wireCallId] = previous.toolCallId;
        roundRecords.push({
          wireCallId: call.wireCallId,
          toolCallId: previous?.toolCallId ?? null,
          name: call.name,
          arguments: call.arguments,
          result: outcome,
        });
        toolMessages.push(toolResultMessage(normalizeCallIds && previous ? { ...call, wireCallId: previous.toolCallId } : call, outcome));
        continue;
      }
      const inputArgs = asObject(call.arguments);
      const policy = toolDispatchPolicy(tool, inputArgs ?? {});
      if (policy.requiresTask && inputArgs) taskId ??= this.deps.ensureTask();
      if (taskId && inputArgs && tool.source !== "task" && tool.source !== "state") {
        const args = inputArgs;
        const internal = !policy.recorded;
        const problem = this.deps.taskSteps.bind({
          taskId, executionId: state.executionId, name: call.name, args, internal,
          receiptKey: internal ? internalToolStepKey(state, index, call.name)
            : `${state.executionId}:round-${state.round}:call-${index}`,
          kinds: policy.kinds, readOnly: policy.readOnly, delivers: policy.delivers,
        });
        if (problem) {
          const outcome = failedOutcome("TASK_STEP_UNVERIFIED", problem);
          roundRecords.push({ ...call, toolCallId: null, result: outcome });
          toolMessages.push(toolResultMessage(call, outcome));
          continue;
        }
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
      if (!policy.recorded) {
        const outcome = await this.executeInternal(tool, call, state, taskId, index, checkDispatch);
        if (policy.countsAsProgress && outcome.status === "success") successfulToolCalls += 1;
        // 一次互聊唤醒只决策一个发言。工具已双边落库后直接结束该图，无需再消耗一轮模型额度。
        if (tool.source==="autonomy" && tool.name==="autonomy_finish" && outcome.status==="success") {
          roundRecords.push({wireCallId:call.wireCallId,toolCallId:null,name:call.name,arguments:call.arguments,result:outcome});
          taskAction={kind:"finish",status:"completed",endReason:"AUTONOMY_FINISHED"};
          break;
        }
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
      const { args, dialogueAction } = actionArguments(inputArgs, trackAction, tool, policy.effect);
      taskId ??= this.deps.ensureTask();
      const stepKey = `${state.executionId}:round-${state.round}:call-${index}`;
      const begun = this.deps.toolCalls.begin({
        roleId: state.roleId,
        taskId,
        executionId: state.executionId,
        stepKey,
        toolName: call.name,
        args,
        ...(policy.effect === undefined ? {} : { effect: policy.effect }),
        ...(dialogueAction === undefined ? {} : { dialogueAction }),
      });
      const { toolCallId } = begun;
      mapping[call.wireCallId] = toolCallId;
      const resultCall = normalizeCallIds
        ? { ...call, wireCallId: toolCallId }
        : call;
      const reused = begun.outcome !== null;
      let outcome: ConversationToolOutcome;
      if (begun.outcome) {
        outcome = begun.outcome;
      } else {
        const reservation = this.reserveToolMeter(toolCallId);
        try {
          outcome = await this.executeExternalTracked(tool, call, args, state, taskId, toolCallId, reservation, () => {
            if (state.modelCallId !== null) this.deps.modelCalls.attachWireCallIds(state.modelCallId, mapping);
          });
        } catch (error) {
          if (!(error instanceof ToolBackgroundedError)) reservation?.cancel();
          throw error;
        }
      }
      roundRecords.push({
        wireCallId: call.wireCallId,
        toolCallId,
        name: call.name,
        arguments: call.arguments,
        result: checkpointToolOutcome(outcome),
      });
      // Gemini 的 functionCall 可没有协议编号。只有需要补录时，在结果正文提供稳定业务编号。
      const needsReference = ((dialogueAction !== undefined || policy.effect === "action") && (reused || outcome.status === "unknown")) ||
        (policy.effect === "read" && outcome.status === "success" && this.deps.taskSteps.hasUnsettledAction(state.roleId, taskId));
      const receipt = needsReference ? { toolCallId, reused } : undefined;
      toolMessages.push(toolResultMessage(resultCall, outcome, { toolCallId }, receipt));
      if (!begun.duplicate && outcome.status === "success") {
        successfulToolCalls += 1;
      }
      // 同一工具／错误码连续失败达到阈值即熔断，同批剩余调用不再派发（DL-154）。
      const streak = this.deps.taskSteps.failureStreak(state.roleId, taskId);
      if (streak !== null && streak.count >= CIRCUIT_FAILURE_THRESHOLD) {
        stopKind = "circuit_breaker";
        this.deps.onSegmentHalt?.("circuit_breaker");
      }
    }
    if (state.modelCallId !== null) {
      this.deps.modelCalls.attachWireCallIds(state.modelCallId, mapping);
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

  private currentVisionSupported(_roleId: string): boolean {
    if (this.visionUnsupportedInRun) return false;
    return this.currentModelVision !== "unsupported";
  }

  /** 同一调用只执行一次。超出前台等待窗口后，改由宿主借用新连接保存同一份回执。 */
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
    const { roleId, executionId, windowId } = state;
    const purpose = this.deps.purpose ?? "user_chat";
    let backgrounded = false;
    let dispatched = false;
    const checkDispatch = () => {
      if (this.deps.checkDispatch) return this.deps.checkDispatch(toolCallId);
      this.deps.checkRunning();
      this.deps.taskSteps.checkActive(roleId, taskId);
    };
    const context: ConversationToolContext = {
      roleId, windowId, executionId, taskId, toolCallId, autonomous: purpose === "autonomous",
      ...(this.deps.localDate === undefined ? {} : { localDate: this.deps.localDate }),
      visionSupported: this.currentVisionSupported(roleId), signal: this.deps.signal,
      checkDispatch,
      onDispatch: () => {
        if (dispatched) throw new Error("TOOL_ALREADY_DISPATCHED");
        checkDispatch();
        if (this.deps.markToolDispatched) this.deps.markToolDispatched(toolCallId);
        else this.deps.toolCalls.dispatched(roleId, toolCallId);
        reservation?.commit();
        dispatched = true;
      },
    };
    this.deps.toolCalls.started({
      windowId, executionId, toolCallId, toolName: call.name,
      now: this.deps.now().toISOString(),
    });
    const execute = async (): Promise<ConversationToolOutcome> => {
      let outcome: ConversationToolOutcome;
      let interruption: unknown;
      try {
        outcome = await tool.execute(args, context);
        if (this.deps.toolCalls.prepareOutcome) outcome = await this.deps.toolCalls.prepareOutcome(outcome);
      } catch (error) {
        if (error instanceof TaskEndedError || error instanceof ExecutionSupersededError ||
          error instanceof AutonomyBudgetExhaustedError) interruption = error;
        const failure = failedOutcome(
          error instanceof Error && "code" in error ? String(error.code) : "TOOL_EXECUTION_FAILED",
          error instanceof Error ? error.message : "工具执行失败",
        );
        outcome = dispatched ? { ...failure, status: "unknown" } : failure;
      }
      if (!dispatched) reservation?.cancel();
      const settlement: BackgroundToolSettlement = {
        roleId, taskId, executionId, windowId, toolCallId, toolName: call.name, purpose,
        outcome, counted: reservation?.counted ?? false, committed: dispatched,
      };
      if (backgrounded) this.deps.onBackgroundToolSettled?.(settlement);
      else this.deps.toolCalls.settle(settlement, this.deps.now().toISOString());
      if (interruption) throw interruption;
      return outcome;
    };
    const executePromise = execute();
    const waitMs = this.deps.toolForegroundWaitMs ?? 0;
    // 直聊代办的确认预览和附件都绑定原执行，不能在后台换一个执行交付。
    if (tool.directOnly || !(waitMs > 0)) return executePromise;
    let timer: NodeJS.Timeout | null = null;
    const waitPromise = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), waitMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([executePromise, waitPromise]);
      if (outcome !== null) return outcome;
      try {
        this.deps.checkRunning();
      } catch {
        // 新消息打断或任务已结束时等回执落盘，防止原执行先排队又派发一次。
        return await executePromise;
      }
      backgrounded = true;
      this.deps.onToolBackgrounded?.();
      this.deps.toolCalls.background(roleId, {
        windowId, executionId, toolCallId, toolName: call.name, now: this.deps.now().toISOString(),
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

  private toolSpecs(compact=false): ModelToolSpec[] {
    if (this.deps.replyOnly) return [];
    const tools = [...this.deps.tools].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    this.toolMap = uniqueToolMap(tools);
    return tools.map((tool) => ({
      name: tool.name,
      // 小上下文独处仍保留完整参数契约，压缩冗长的目录说明为首句。
      description: compact && tool.description.length>45 ? tool.description.split(/(?<=[。；])/u)[0]! : tool.description,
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
    const common = {
      executionId: state.executionId,
      windowId: state.windowId,
      taskId,
      stepKey,
      toolName: call.name,
      purpose: this.deps.purpose ?? "user_chat",
    };
    const { counted, outcome: prior } = this.deps.toolCalls.beginInternal(
      { ...common, now: this.deps.now().toISOString() }, () => this.meterTool());
    if (prior) return prior;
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
        ...((tool.source === "memory" && tool.name === "memory_write" || tool.source === "autonomy" && (tool.name === "autonomy_share" || tool.name.startsWith("autonomy_schedule")))
          ? { internalStepKey: stepKey } : {}),
        ...(tool.source === "task" && tool.isolatedRounds === "review" ? {
          internalStepKey: stepKey,
          reviewRound: request => runIsolatedRound(this.deps, state, taskId, checkDispatch, request),
        } : {}),
        ...(tool.source === "skill" && tool.isolatedRounds === "authoring" ? {
          materialRound: request => runIsolatedRound(this.deps, state, taskId, checkDispatch, request),
        } : {}),
      });
    } catch (error) {
      const diagnostic = failedOutcome(
        error instanceof Error && "code" in error ? String(error.code) : "TOOL_EXECUTION_FAILED",
        error instanceof Error ? error.message : "内部工具执行失败",
      );
      // 抛错可能发生在副作用之后；明确失败由工具返回，未返回的结果保留未知。
      this.deps.toolCalls.settleInternal({ ...common, counted, outcome: { ...diagnostic, status: "unknown" }, now: this.deps.now().toISOString() });
      throw error;
    }
    this.deps.toolCalls.settleInternal({ ...common, counted, outcome, now: this.deps.now().toISOString() });
    return outcome;
  }
}

function containsPrivateMarker(value: unknown): boolean {
  // 结构化工具与厂商原始材料无法安全改写或重新签名。跨块拼合后查保留标记，命中即整份隔离。
  let tail = "";
  function inspect(item: unknown): boolean {
    if (typeof item === "string") {
      if (/<\/?nd-continuity/iu.test(item) || /<\/?nd-continuity/iu.test(tail + item.slice(0, 16))) return true;
      tail = (tail + item.slice(-16)).slice(-16);
      return false;
    }
    return !!item && typeof item === "object" && Object.values(item).some(inspect);
  }
  return inspect(value);
}

export interface ContinuationVisibleTagOptions {
  stripThinkingTags?: boolean;
  stripContinuityTags?: boolean;
  onContinuity?: () => void;
  onOverflow?: () => void;
  onFault?: (fault: InlineProtocolFault) => void;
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
  const clean = (texts: readonly string[]) => cleanContinuationTexts(
    texts, performanceOptions, sceneOptions, captureOptions, options,
  );
  const safe = (result: ModelContinuation | undefined) => {
    if (!result || !containsPrivateMarker(result)) return result;
    // 不改写签名、工具或推理块。残留保留标签时整份续轮均不可回放。
    options.onContinuity?.();
    options.onFault?.("CONTINUITY_NATIVE_UNSAFE");
    return undefined;
  };
  switch (continuation.protocol) {
    case "anthropic-messages":
      return safe(finishContinuation(continuation, cleanAnthropicContinuationItems(continuation.items, clean)));
    case "openai-responses":
      return safe(finishContinuation(continuation, cleanOpenAiResponsesContinuationItems(continuation.items, clean)));
    case "google-gemini":
      return safe(finishContinuation(continuation, cleanGeminiContinuationItems(continuation.items, clean)));
    default:
      // openai-chat 的可见正文不在续轮材料里，推理字段属于思考内容，保持原样。
      return safe(continuation);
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
function streamCleanTexts<P extends { push(text: string): { text: string; fault?: InlineProtocolFault }; flush(): { text: string; fault?: InlineProtocolFault } }>(
  texts: readonly string[],
  parser: P,
  onFault?: (fault: InlineProtocolFault) => void,
): string[] {
  let fault: InlineProtocolFault | undefined;
  const cleaned = texts.map(text => {
    const chunk = parser.push(text);
    fault ??= chunk.fault;
    return chunk.text;
  });
  const { text: tail, fault: atEnd } = parser.flush();
  fault ??= atEnd;
  if (fault) onFault?.(fault);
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
  options: ContinuationVisibleTagOptions,
): string[] {
  if (texts.length === 0) return [];
  const { stripThinkingTags = true, stripReplyChannelHeader } = options;
  const parser = new InlineThinkTagParser({ enabled: stripThinkingTags, continuity: true });
  let cleaned = streamCleanTexts(texts, parser, options.onFault);
  if (parser.sawContinuity) options.onContinuity?.();
  if (parser.sawOverflow) options.onOverflow?.();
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
      occurrence: { type: "integer", minimum: 1, description: "首次及补答沿用 1。明确约好重复同一操作时填次数，例如第二次切回同一标签填 2。" },
      agreementSequences: { type: "array", maxItems: 6, items: { type: "integer", minimum: 1 }, description: "可选，本次双方约定原话的消息序号。" },
    },
  } } };
}

function actionArguments(args: Record<string, unknown>, eligible: boolean, tool: ConversationTool, effect: ConversationTool["effect"]): {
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
  // 混合工具的只读操作也要剥离本地元数据，但不可据此复用旧结果。
  const dialogueAction = effect !== "read" && (effect === "action" || provenance.agreementSequences.length > 0 ||
    provenance.occurrence > 1) ? { dialogueAction: provenance } : {};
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

export function stripImagesWithNotice(
  messages: readonly ModelMessage[],
  notice: string,
): ModelMessage[] {
  const result = messages.map(message => {
    if (message.role !== "user") return message;
    const media = message.source?.media;
    const { images, ...rest } = message;
    const hadImages = (images?.length ?? 0) > 0;
    if (hadImages || (media?.mediaIntent === "currentImage" && media.mediaCount > 0)) {
      return {
        ...rest,
        ...(media && { source: { ...message.source, media: { ...media,
          imageAvailability: "unsupported" as const, imageDispatch: "omitted" as const } } }),
        content: rest.content.length > 0 ? `${rest.content}\n${notice}` : notice,
      };
    }
    return hadImages ? rest : message;
  });
  return result;
}
