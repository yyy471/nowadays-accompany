import { storyOutputTokens } from "../../domain/story.js";
import { explicitEffort, reasoningProfile } from "../../domain/reasoning.js";
import { randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { InlineThinkTagParser } from "../../domain/inline-think-tags.js";
import { isIncompleteCompletion, type ModelPort, type ModelMessage, type ModelProtocol, type ModelSystemBlock, type ModelToolCall, type ModelToolSpec, type ModelUsage } from "../../domain/model.js";
import type { ModelProvider } from "../../domain/model-providers.js";
import { estimateTextTokens } from "../conversation/context-budget.js";
import type { StoryBudget } from "../../domain/story-continuity.js";
import type { StoryModel, StoryOptions, StoryPurpose, StoryReasoningEffort } from "../../domain/story.js";
import { mergeModelUsage } from "../../domain/token-usage.js";
import type { StoryCalls } from "../../storage/story/story-calls.js";

interface CallContext {
  owner: string;
  volume: number;
  purpose: StoryPurpose;
  model: StoryModel;
  automatic?: boolean;
  callId?: string;
}
export interface TextTask extends CallContext {
  system: string;
  /** 可选分层系统块（用于 Anthropic/OpenAI/Gemini 稳定前缀缓存）；未传时沿用纯 system。 */
  systemBlocks?: readonly ModelSystemBlock[] | undefined;
  /** 来自作品设置的具体思考等级。 */
  reasoningEffort?: StoryReasoningEffort | undefined;
  user: string;
  signal: AbortSignal;
  onText?: (chunk: string) => void;
}

const ANALYSIS_PURPOSES = new Set<StoryPurpose>([
  "plan", "world", "cast", "discuss", "extract", "style", "chronicle", "event", "fact-check", "director", "ideas", "visual-plan",
]);

/** 开篇与续写使用正文档，其余辅助文字工作使用规划档。 */
export function resolveStoryReasoningEffort(
  purpose: StoryPurpose,
  options?: Pick<StoryOptions, "writeReasoningEffort" | "analysisReasoningEffort" | "directorReasoningEffort" | "visualReasoningEffort">,
  assigned?: "director" | "visualDirector",
): StoryReasoningEffort | undefined {
  if (assigned === "director") return explicitEffort(options?.directorReasoningEffort);
  if (assigned === "visualDirector") return explicitEffort(options?.visualReasoningEffort);
  return explicitEffort(ANALYSIS_PURPOSES.has(purpose) ? options?.analysisReasoningEffort : options?.writeReasoningEffort);
}
interface Writer {
  adapter: ModelPort;
  protocol?: ModelProtocol | undefined;
  provider?: ModelProvider | undefined;
  contextWindowTokens?: number | undefined;
  maxInputTokens?: number | undefined;
  maxInputChars?: number | undefined;
  /** 兼容旧测试与无协议元数据的调用方（按字符上限处理）。 */
  maxInput?: number | undefined;
  maxOutput?: number | undefined;
}
interface Accounting {
  first(): void;
  usage(value: ModelUsage): void;
  estimate(usd: number): void;
}

export function storyFailure(error: unknown): AppError {
  if (error instanceof AppError && (/^(?:STORY|NOVEL|WRITING)_/.test(error.code) || error.code === "MODEL_CHOICE_UNAVAILABLE" || error.code === "IMAGE_REFERENCE_REJECTED")) return error;
  if (error instanceof Error && error.name === "AbortError") return new AppError(409, "STORY_CANCELLED", "已停止，保留原有故事。");
  if (error instanceof Error && error.name === "TimeoutError") return new AppError(504, "STORY_TIMEOUT", "这次等待过久，已保留原稿。");
  if (error instanceof AppError) {
    const status = Number((error.details as {status?: number} | undefined)?.status ?? error.status);
    if (status === 401 || status === 403 || error.code.includes("CREDENTIAL")) {
      return new AppError(403, "STORY_AUTH", "服务凭据或模型权限不可用，请检查模型设置。");
    }
    if (status === 404 || /MISSING|DISABLED|NOT_FOUND/.test(error.code)) {
      return new AppError(409, "STORY_MODEL_UNAVAILABLE", "指定服务或型号不可用，请重新选择。");
    }
    if (status === 429) return new AppError(429, "STORY_RATE_LIMIT", "模型暂时限流，请稍后再试。");
    if (status === 400) return new AppError(400, "STORY_MODEL_ARGUMENTS", "服务不接受本次请求，请检查型号和上下文长度。");
  }
  return new AppError(502, "STORY_MODEL_FAILED", "未能取得完整结果，原内容已保留。请检查服务连接后重试。");
}

/** 绑定的服务与租约由宿主提供。每次外发先登记，错误或取消也结算已到达的用量。 */
export class StoryModels {
  constructor(
    private readonly calls: StoryCalls,
    private readonly claim: (id: string) => { admitted: boolean; release: () => void },
    private readonly resolve: (model: StoryModel) => Writer,
    private readonly now: () => Date,
  ) {}

  async run<T>(task: CallContext, work: (report: Accounting) => Promise<T>): Promise<T> {
    const lease = this.claim(task.model.resourceId);
    if (!lease.admitted) throw new AppError(409, "STORY_SERVICE_BUSY", "模型服务正在维护，请稍后再试。");
    try {
      const callId = task.callId ?? randomUUID();
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      let firstMs: number | null = null;
      let usage: ModelUsage | null = null;
      let estimatedUsd: number | null = null;
      let status: "failed" | "succeeded" | "cancelled" = "failed";
      this.calls.start(callId, task.owner, task.volume, task.purpose, !!task.automatic, task.model, this.now().toISOString());
      try {
        const value = await work({
          first: () => { firstMs ??= elapsed(); },
          usage: value => { usage = mergeModelUsage(usage, value); },
          estimate: usd => { if (Number.isFinite(usd) && usd >= 0) estimatedUsd = usd; },
        });
        status = "succeeded";
        return value;
      } catch (error) {
        const failure = storyFailure(error);
        if (failure.code === "STORY_CANCELLED") status = "cancelled";
        throw failure;
      } finally {
        this.calls.settle(callId, { status, firstMs, elapsedMs: elapsed(), usage, estimatedUsd, now: this.now().toISOString() });
      }
    } finally { lease.release(); }
  }

  /** 按与真实发送一致的容量规则，向故事提示词构造器提供自适应输入预算。 */
  inputBudgetFor(model: StoryModel, purpose: StoryPurpose): StoryBudget | undefined {
    let writer: Writer;
    try { writer = this.resolve(model); }
    catch { return undefined; }
    const maxOutputTokens = storyOutputTokens(purpose, writer.maxOutput, writer.contextWindowTokens);
    const charLimit = writer.maxInputChars ?? (writer.maxInputTokens === undefined && writer.contextWindowTokens === undefined ? writer.maxInput : undefined);
    const protocolOverheadTokens = 64;
    const windowInputLimit = writer.contextWindowTokens === undefined
      ? Infinity
      : Math.max(0, writer.contextWindowTokens - maxOutputTokens - protocolOverheadTokens);
    const explicitInputLimit = writer.maxInputTokens === undefined
      ? Infinity
      : Math.max(0, writer.maxInputTokens - protocolOverheadTokens);
    const mergedTokenLimit = Math.min(explicitInputLimit, windowInputLimit);
    const tokenLimit = Number.isFinite(mergedTokenLimit) ? mergedTokenLimit : undefined;
    if (charLimit === undefined && tokenLimit === undefined) return undefined;
    return {
      ...(charLimit === undefined ? {} : { maxInputChars: charLimit }),
      ...(tokenLimit === undefined ? {} : {
        maxInputTokens: tokenLimit,
        estimateTokens: (text: string) =>
          estimateTextTokens(text, writer.protocol ?? "openai-chat", model.modelName, writer.provider),
      }),
    };
  }

  async text(task: TextTask): Promise<string> {
    return (await this.step(task, [{ role: "user", content: task.user }], [])).content;
  }

  async step(task: TextTask, messages: ModelMessage[], tools: ModelToolSpec[]): Promise<Extract<ModelMessage, {role: "assistant"}>> {
    task.signal.throwIfAborted();
    let writer: Writer;
    try { writer = this.resolve(task.model); }
    catch (error) { throw storyFailure(error); }
    const direct = task.purpose === "director" || task.purpose === "visual-plan" || task.purpose === "event" || task.purpose === "fact-check";
    const analysis = task.purpose === "extract" || task.purpose === "style";
    const maxOutputTokens = storyOutputTokens(task.purpose, writer.maxOutput, writer.contextWindowTokens);
    // 始终按实际发送的 system/systemBlocks、messages 与 tools 核算容量，避免 systemBlocks 或最后一轮空 tools 漏算预算。
    const blocksSystem = task.systemBlocks?.length ? task.systemBlocks.map(b => b.text).join("\n") : "";
    const effectiveSystem = blocksSystem.length > task.system.length ? blocksSystem : task.system;
    // 仅对纯文本无工具/无续轮/无图的多块消息（如执笔双块缓存）跳过二次 JSON 转义膨胀；含 toolCalls/tool/continuation 时恢复完整结构计量（Codex M11-4）。
    const plainTextMessagesOnly =
      tools.length === 0 &&
      messages.every(
        m =>
          m.role !== "tool" &&
          !(m.role === "assistant" && (Boolean(m.toolCalls?.length) || m.continuation !== undefined)) &&
          !(m.role === "user" && Boolean(m.images?.length)),
      );
    const payloadText = effectiveSystem + "\n" + (plainTextMessagesOnly
      ? messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n")
      : JSON.stringify([messages, tools]));
    const charLimit = writer.maxInputChars ?? (writer.maxInputTokens === undefined && writer.contextWindowTokens === undefined ? writer.maxInput : undefined);
    // 多重容量约束必须取交集，同时为协议封装预留余量，且不强行抬高 1024 下限。
    const protocolOverheadTokens = 64;
    const windowInputLimit = writer.contextWindowTokens === undefined
      ? Infinity
      : Math.max(0, writer.contextWindowTokens - maxOutputTokens - protocolOverheadTokens);
    const explicitInputLimit = writer.maxInputTokens === undefined
      ? Infinity
      : Math.max(0, writer.maxInputTokens - protocolOverheadTokens);
    const mergedTokenLimit = Math.min(explicitInputLimit, windowInputLimit);
    const tokenLimit = Number.isFinite(mergedTokenLimit) ? mergedTokenLimit : undefined;
    const exceedsChars = charLimit !== undefined && payloadText.length > charLimit;
    const exceedsTokens = tokenLimit !== undefined &&
      estimateTextTokens(payloadText, writer.protocol ?? "openai-chat", task.model.modelName, writer.provider) > tokenLimit;
    if (exceedsChars || exceedsTokens) {
      throw new AppError(409, "STORY_CONTEXT_FULL", "核心设定与近期经历超出当前模型容量，请精简设定或更换长上下文模型。");
    }
    const signal = AbortSignal.any([task.signal, AbortSignal.timeout(direct ? 30000 : analysis ? 300000 : 155000)]);
    return this.run(task, async report => {
      let text = "";
      let finished = false;
      const calls: ModelToolCall[] = [];
      const answer: Extract<ModelMessage, {role: "assistant"}> = { role: "assistant", content: "" };
      // 独立故事、试写与预览共用一致的流式思考剥离，防止 <think>/<thinking>/<thought> 草稿泄漏进正文或破坏分镜解析。
      const thinkParser = new InlineThinkTagParser({ enabled: true });
      // 长短规划任务共享一个选择。旧偏好超出短任务上限时，整组都不擅自下发。
      const requested = explicitEffort(task.reasoningEffort);
      const planning = requested && writer.protocol && ANALYSIS_PURPOSES.has(task.purpose)
        ? reasoningProfile({ protocol: writer.protocol, provider: writer.provider, modelName: task.model.modelName,
          maxOutputTokens: storyOutputTokens("ideas", writer.maxOutput, writer.contextWindowTokens) }) : undefined;
      const reasoningEffort = requested && planning?.budgets && !planning.levels.includes(requested) ? undefined : requested;
      const systemBlocks = task.systemBlocks?.length ? [...task.systemBlocks] : undefined;
      try {
        for await (const event of writer.adapter.stream({
          modelName: task.model.modelName, resourceId: task.model.resourceId, sessionId: "story:" + task.owner,
          system: task.system,
          ...(systemBlocks ? { systemBlocks, promptCaching: true } : {}),
          messages, tools,
          ...(reasoningEffort && { sampling: { reasoningEffort } }),
          // 预算约束为协议安全阈值，与叙事长短无关。
          maxOutputTokens,
          signal,
        })) {
          if (event.type === "usage") { report.usage(event); continue; }
          signal.throwIfAborted();
          if (event.type === "text_delta" && event.text) {
            const clean = thinkParser.push(event.text).text;
            if (clean) {
              report.first();
              text += clean;
              task.onText?.(clean);
            }
          }
          if (event.type === "tool_call" && tools.length) {
            report.first();
            calls.push({ callId: event.callId, name: event.name, arguments: event.arguments });
          }
          if (event.type === "completed") {
            const flushed = thinkParser.flush().text;
            if (flushed) {
              report.first();
              text += flushed;
              task.onText?.(flushed);
            }
            finished = !isIncompleteCompletion(event);
            if (event.continuation) answer.continuation = event.continuation;
          }
        }
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        throw error;
      }
      if (!finished || (!text.trim() && !calls.length)) throw new AppError(502, "STORY_INCOMPLETE", "模型未完整返回，已保留原来的故事。");
      answer.content = text.trim();
      if (calls.length) answer.toolCalls = calls;
      return answer;
    });
  }
}
