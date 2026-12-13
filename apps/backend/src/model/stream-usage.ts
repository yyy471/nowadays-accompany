import type { ModelProtocol, ModelUsage } from "../domain/model.js";
import type { ModelProvider } from "../domain/model-providers.js";
import { isRecord, normalizeUsage } from "./sse-reader.js";

const empty: Readonly<Record<string, unknown>> = Object.freeze({});
const fields = (value: unknown) => isRecord(value) ? value : empty;

/** 每次上游请求独享。各帧是累计读数，只更新本帧给出的有效字段，最后再折算总量。 */
export class ModelStreamUsage {
  private readonly counts: ModelUsage = {};

  constructor(private readonly protocol: ModelProtocol, private readonly provider?: ModelProvider) {}

  private set(field: keyof ModelUsage, value: unknown) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) this.counts[field] = value;
  }

  observe(chunk: Record<string, unknown>) {
    if (this.protocol === "google-gemini") {
      const usage = fields(chunk.usageMetadata);
      this.set("inputTokens", usage.promptTokenCount);
      this.set("cachedTokens", usage.cachedContentTokenCount);
      this.set("visibleOutputTokens", usage.candidatesTokenCount);
      this.set("reasoningTokens", usage.thoughtsTokenCount);
      return;
    }
    if (this.protocol === "anthropic-messages") {
      const usage = fields(chunk.usage ?? fields(chunk.message).usage);
      this.set("inputTokens", usage.input_tokens);
      this.set("cachedTokens", usage.cache_read_input_tokens);
      this.set("cacheCreationTokens", usage.cache_creation_input_tokens);
      this.set("outputTokens", usage.output_tokens);
      return;
    }
    const responses = this.protocol === "openai-responses";
    const usage = responses ? fields(fields(chunk.response).usage ?? chunk.usage) : fields(chunk.usage);
    if (usage === empty) return;
    this.set("inputTokens", responses ? usage.input_tokens ?? usage.prompt_tokens : usage.prompt_tokens ?? usage.input_tokens);
    this.set("outputTokens", responses ? usage.output_tokens ?? usage.completion_tokens : usage.completion_tokens ?? usage.output_tokens);
    const prompt = fields(usage.prompt_tokens_details), input = fields(usage.input_tokens_details);
    const completion = fields(usage.completion_tokens_details), output = fields(usage.output_tokens_details);
    this.set("cachedTokens", (responses ? input.cached_tokens ?? prompt.cached_tokens : prompt.cached_tokens ?? input.cached_tokens)
      ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens);
    this.set("reasoningTokens", responses ? output.reasoning_tokens ?? completion.reasoning_tokens
      : completion.reasoning_tokens ?? output.reasoning_tokens);
    // 仅信任实际路由选定的厂商，不从响应正文、模型名或兼容端点猜测货币。
    if (this.provider === "openrouter") this.set("costUsd", usage.cost);
  }

  result(): ModelUsage | null {
    const { cachedTokens, cacheCreationTokens, visibleOutputTokens, reasoningTokens, costUsd } = this.counts;
    let { inputTokens, outputTokens } = this.counts;
    if (this.protocol === "anthropic-messages" &&
        (inputTokens !== undefined || cachedTokens !== undefined || cacheCreationTokens !== undefined)) {
      inputTokens = (inputTokens ?? 0) + (cachedTokens ?? 0) + (cacheCreationTokens ?? 0);
    }
    if (this.protocol === "google-gemini" && (visibleOutputTokens !== undefined || reasoningTokens !== undefined)) {
      outputTokens = (visibleOutputTokens ?? 0) + (reasoningTokens ?? 0);
    }
    const usage = normalizeUsage({ inputTokens, outputTokens, cachedTokens, cacheCreationTokens });
    if (!usage) return null;
    if (visibleOutputTokens !== undefined) usage.visibleOutputTokens = visibleOutputTokens;
    if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
    if (costUsd !== undefined) usage.costUsd = costUsd;
    return usage;
  }
}
