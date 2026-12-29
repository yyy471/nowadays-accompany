import type { AgentExecutionState, AgentRunResult, AgentReplyStageContext, AgentSegmentStopKind, BackgroundToolSettlement,
  ConversationTool, ConversationToolOutcome, ExecutionNode, ToolCheckKind } from "../../domain/conversation.js";
import type { MemoryDelivery, ModelMessage, ModelPort, ModelProtocol, ModelSamplingParams, ModelUsage, ModelVisionSupport } from "../../domain/model.js";
import type { InlinePerformanceDirective, InlinePerformanceTagOptions } from "../../domain/inline-performance-tags.js";
import type { CapturedTagBlock, CaptureTagSpec } from "../../domain/inline-capture-tags.js";
import type { SceneLedgerPatch } from "../../domain/scene-ledger.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import type { ModelProvider, VertexSafetyLevel } from "../../domain/model-providers.js";
import type { WorldbookSelection } from "../../domain/worldbook.js";
import type { AgentSystemPrompt } from "./agent-context.js";
import type { StaticTokenCountCache } from "./context-budget.js";

export interface TurnInput {
  executionId: string;
  roleId: string;
  windowId: string;
  messages: ModelMessage[];
  taskId?: string | null;
  resume?: boolean;
  replyStage?: AgentReplyStageContext;
  sceneOutput?: AgentExecutionState["sceneOutput"];
}

/** 宿主一次只委托一段角色决策。返回意图，任务状态与业务提交仍由宿主裁定。 */
export interface TurnEngine {
  run(input: TurnInput): Promise<AgentRunResult>;
}

export interface TurnCheckpoints {
  loadLatestCheckpoint(executionId: string): { step: number; nextNode: ExecutionNode; state: AgentExecutionState } | null;
  saveCheckpoint(step: number, next: ExecutionNode, state: AgentExecutionState, at: string): void;
}

export type TurnEngineFactory = (deps: TurnEngineDeps, checkpoints: TurnCheckpoints) => TurnEngine;

type TurnCall = { executionId: string; taskId: string | null; purpose: "user_chat" | "autonomous" };
export interface TurnModelRegistration {
  matchesResource(modelCallId: string, resourceId: string): boolean;
  start(input: TurnCall & { resourceId: string; modelName: string; protocol: ModelProtocol;
    callKind: "primary_decision" | "other"; counted: boolean; now: string }): string;
}
export interface TurnModelSettlement {
  status(input: { executionId: string; windowId: string; payload: Record<string, unknown>; now: string }): void;
  finish(input: { modelCallId: string; status: "succeeded" | "failed"; errorCode: string | null;
    usage?: ModelUsage | null; rawResponse?: unknown; continuation?: unknown; now: string }): void;
  attachWireCallIds(modelCallId: string, mapping: Record<string, string>): void;
}

export interface TurnModelCalls extends TurnModelRegistration, TurnModelSettlement {}

export interface TurnTaskSteps {
  checkActive(roleId: string, taskId: string | null): void;
  bind(input: { taskId: string; executionId: string; name: string; args: Record<string, unknown>; receiptKey: string;
    internal: boolean; kinds: readonly ToolCheckKind[]; readOnly: boolean; delivers: boolean }): string | null;
  hasUnsettledAction(roleId: string, taskId: string): boolean;
  failureStreak(roleId: string, taskId: string): { count: number; toolName: string; code: string } | null;
}

type ToolStep = { executionId: string; stepKey: string; toolName: string };
type InternalStep = TurnCall & ToolStep & { windowId: string; now: string };
type ToolEvent = { windowId: string; executionId: string; toolCallId: string; toolName: string; now: string };
export interface TurnToolCalls {
  prepareOutcome?(outcome: ConversationToolOutcome): Promise<ConversationToolOutcome>;
  recover(roleId: string, step: ToolStep): { toolCallId: string; outcome: ConversationToolOutcome | null } | null;
  /** 有回执或已派发则只复用结果。只有当前步骤尚未派发的登记允许继续执行。 */
  begin(input: ToolStep & { roleId: string; taskId: string; args: Record<string, unknown>; effect?: "read" | "action";
    dialogueAction?: { occurrence: number; agreementSequences: readonly number[] } }):
    { toolCallId: string; duplicate: boolean; outcome: ConversationToolOutcome | null };
  started(input: ToolEvent): void;
  dispatched(roleId: string, toolCallId: string): void;
  background(roleId: string, input: ToolEvent): void;
  settle(input: BackgroundToolSettlement, now: string): boolean;
  beginInternal(input: InternalStep, count: () => boolean): { counted: boolean; outcome: ConversationToolOutcome | null };
  settleInternal(input: InternalStep & { counted: boolean; outcome: ConversationToolOutcome }): void;
}

export interface AgentModelHandle {
  declaredLevels?: readonly string[];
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
  onBlocks?: (blocks: readonly import("../../domain/inline-scene-tags.js").SceneBlockResult[]) => void;
  /** 仅单聊可写场记允许用已发布单元证明正文已完。 */
  allowTruncatedTail?: boolean;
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

export interface TurnModelLifecycle {
  sampling?: ModelSamplingParams;
  modelCalls: TurnModelCalls;
  resolveModel: () => AgentModelHandle;
  beforeModelDispatch?: () => void;
  prepareModelMessages?: (
    messages: readonly ModelMessage[],
    options?: { visionSupported: boolean },
  ) => ModelMessage[] | Promise<ModelMessage[]>;
  onModelAccepted?: (input: {
    retainedBlocks: readonly string[];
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
  purpose?: "user_chat" | "autonomous";
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
}

export interface TurnContext {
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
  /** 实例级静态块 token 计数缓存（DL-202）。 */
  tokenCountCache?: StaticTokenCountCache;
  /** 本轮上下文接近有效预算上限时回调，供窗口周期提前安排滚动摘要（DL-202）。 */
  onContextBudgetPressure?: (info: {
    used: number;
    limit: number;
    mode: "tokens" | "chars";
  }) => void;
}

export interface TurnToolExecution {
  toolCalls: TurnToolCalls;
  taskSteps: TurnTaskSteps;
  tools: ConversationTool[];
  replyOnly?: boolean;
  executionChannel?: "mobile" | "desktop_rp_readonly" | "desktop_privileged";
  dispatchPolicy?: "singleAttempt";
  capabilities?: Readonly<Record<"tools" | "taskWrite" | "stateWrite" | "memoryWrite" | "delegation", false>>;
  /** 外部工具派发前的检查；转后台后由服务改用新的存储句柄核对任务。 */
  checkDispatch?: (toolCallId?: string) => void;
  markToolDispatched?: (toolCallId: string) => void;
  ensureTask: () => string;
  maxToolRounds?: number;
  /** 外部工具前台等待窗口（毫秒），0 表示不启用自动转后台。 */
  toolForegroundWaitMs?: number;
  /** 慢工具在后台结算（真实结果已保存）后的回调。 */
  onBackgroundToolSettled?: (settlement: BackgroundToolSettlement) => void;
  /** 工具越过前台窗口转入后台时通知服务更新派发检查上下文。 */
  onToolBackgrounded?: () => void;
  /** 转后台时登记仍在执行的工具 promise，供空闲判断与退出时等待结算。 */
  registerBackgroundTool?: (settlement: Promise<void>, roleId: string) => void;
}

export interface TurnRunControl {
  signal: AbortSignal;
  checkRunning: () => void;
  /** 可保存节点入口的停止检查；中途吐字不检查，避免半句落库。 */
  checkStopBoundary?: () => void;
  now: () => Date;
  /** 本轮开始决策时的业务本地日期。 */
  localDate?: string;
  meter?: AgentCallMeter | null;
  /** 本段即将收尾（轮次上限、显式续行、暂停或熔断）时通知服务调整系统提示。 */
  onSegmentHalt?: (kind: AgentSegmentStopKind) => void;
}

export interface TurnPresentation {
  emitDelta: (text: string) => void;
  /** 断流前净正文与已识别的隐藏协议块之间有明确分隔。 */
  onTrailingControlBlock?: () => boolean | void;
  stripReplyChannelHeader?: boolean;
  /** 主直接对话显式开启内联演出标签解析；缺省时正文原样透传（DL-206）。 */
  inlinePerformanceTags?: AgentInlinePerformanceOptions;
  /** 主直接对话显式开启内联场景账本标签解析；缺省时不剥离、不收集补丁（DL-210）。 */
  inlineSceneTags?: AgentInlineSceneOptions;
  /** 主直接对话开启自定义起止标签抓取（B3）。 */
  inlineCaptureTags?: AgentInlineCaptureOptions;
}

/** 宿主组合各阶段的最小能力。执行器入口与已有实现共用相同的调用契约。 */
export interface TurnEngineDeps extends TurnModelLifecycle, TurnContext, TurnToolExecution, TurnRunControl, TurnPresentation {}

/** 办事任务单段执行上限；达到后提交进度回复并自动切段续行（DL-154）。 */
export const DEFAULT_MAX_TOOL_ROUNDS = 15;

/** 同一工具／错误码连续失败达到该次数即熔断（DL-154）。 */
export const CIRCUIT_FAILURE_THRESHOLD = 3;
