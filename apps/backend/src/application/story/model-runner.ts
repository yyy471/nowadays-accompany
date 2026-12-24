import { randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { isIncompleteCompletion, type ModelPort, type ModelMessage, type ModelToolCall, type ModelToolSpec, type ModelUsage } from "../../domain/model.js";
import type { StoryModel, StoryPurpose } from "../../domain/story.js";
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
  user: string;
  signal: AbortSignal;
  onText?: (chunk: string) => void;
}
interface Writer {
  adapter: ModelPort;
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

  async text(task: TextTask): Promise<string> {
    return (await this.step(task, [{ role: "user", content: task.user }], [])).content;
  }

  async step(task: TextTask, messages: ModelMessage[], tools: ModelToolSpec[]): Promise<Extract<ModelMessage, {role: "assistant"}>> {
    task.signal.throwIfAborted();
    let writer: Writer;
    try { writer = this.resolve(task.model); }
    catch (error) { throw storyFailure(error); }
    if (writer.maxInput && task.system.length + (tools.length ? JSON.stringify([messages, tools]).length : task.user.length) > writer.maxInput) {
      throw new AppError(409, "STORY_CONTEXT_FULL", "核心设定与近期经历超出当前模型容量，请精简设定或更换长上下文模型。");
    }
    const direct = task.purpose === "director" || task.purpose === "visual-plan";
    const analysis = task.purpose === "extract" || task.purpose === "style";
    const signal = AbortSignal.any([task.signal, AbortSignal.timeout(direct ? 30000 : analysis ? 300000 : 155000)]);
    return this.run(task, async report => {
      let text = "";
      let finished = false;
      const calls: ModelToolCall[] = [];
      const answer: Extract<ModelMessage, {role: "assistant"}> = { role: "assistant", content: "" };
      try {
        for await (const event of writer.adapter.stream({
          modelName: task.model.modelName, resourceId: task.model.resourceId, sessionId: "story:" + task.owner,
          system: task.system, messages, tools,
          sampling: { reasoningEffort: "low" },
          // 预算约束为协议安全阈值，与叙事长短无关。
          maxOutputTokens: Math.min(writer.maxOutput ?? Infinity, direct || task.purpose === "ideas" ? 2048 :
            task.purpose === "discuss" ? 4096 : 12288),
          signal,
        })) {
          if (event.type === "usage") { report.usage(event); continue; }
          signal.throwIfAborted();
          if (event.type === "text_delta" && event.text) {
            report.first();
            text += event.text;
            task.onText?.(event.text);
          }
          if (event.type === "tool_call" && tools.length) {
            report.first();
            calls.push({ callId: event.callId, name: event.name, arguments: event.arguments });
          }
          if (event.type === "completed") {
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
