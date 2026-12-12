import type { AgentExecutionState, AgentRunResult, AgentReplyStageContext, AgentSegmentStopKind, BackgroundToolSettlement, ConversationTool } from "../../domain/conversation.js";
import type { MemoryDelivery, ModelMessage, ModelPort, ModelProtocol, ModelSamplingParams, ModelVisionSupport } from "../../domain/model.js";
import type { InlinePerformanceDirective, InlinePerformanceTagOptions } from "../../domain/inline-performance-tags.js";
import type { CapturedTagBlock, CaptureTagSpec } from "../../domain/inline-capture-tags.js";
import type { SceneLedgerPatch } from "../../domain/scene-ledger.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import type { ModelProvider, VertexSafetyLevel } from "../../domain/model-providers.js";
import type { WorldbookSelection } from "../../domain/worldbook.js";
import type { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { CheckpointStore } from "../../storage/conversation/checkpoint-store.js";
import type { RoleStore } from "../../storage/role/role-store.js";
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
}

/** 宿主一次只委托一段角色决策。返回意图，任务状态与业务提交仍由宿主裁定。 */
export interface TurnEngine {
  run(input: TurnInput): Promise<AgentRunResult>;
}

export type TurnEngineFactory = (deps: TurnEngineDeps, checkpoints: CheckpointStore) => TurnEngine;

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

export interface TurnEngineDeps {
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
  markToolDispatched?: (toolCallId: string) => void;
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
