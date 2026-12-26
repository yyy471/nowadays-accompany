import type { ModelProtocol, ModelRequest, ModelSamplingParams } from "./model.js";
import type { ModelProvider } from "./model-providers.js";
import { explicitEffort, reasoningProfile, type ReasoningLevel, type ReasoningProfile } from "./reasoning.js";

export interface SamplingAdjustment {
  field: string;
  from: unknown;
  to: unknown;
  reason: string;
}

export interface SamplingOmission {
  field: string;
  requested: unknown;
  reason: string;
}

export interface SamplingResolutionReport {
  protocol: ModelProtocol;
  modelName: string;
  provider?: ModelProvider;
  requested: ModelSamplingParams;
  applied: Record<string, unknown>;
  omitted: SamplingOmission[];
  adjusted: SamplingAdjustment[];
}

/** 模板只覆盖指定的字段，旧模板中的 default 视为未指定。 */
export function applySamplingDefaults(current?: ModelSamplingParams, defaults?: ModelSamplingParams) {
  if (!defaults) return current;
  const { reasoningEffort, ...numbers } = defaults;
  return { ...current, ...numbers, ...(explicitEffort(reasoningEffort) && { reasoningEffort }) };
}

function reasoningFields(profile: ReasoningProfile, effort: ReasoningLevel): Record<string, unknown> {
  const off = effort === "off";
  const level = off ? "none" : effort;
  const thinking = { type: off ? "disabled" : "enabled" };
  switch (profile.mode) {
    case "level": return { thinkingConfig: { thinkingLevel: effort.toUpperCase() } };
    case "budget": return { thinkingConfig: { thinkingBudget: off ? 0 : profile.budgets?.[effort] } };
    case "manual": return { thinking: off ? thinking : { ...thinking, budget_tokens: profile.budgets?.[effort] } };
    case "adaptive": return off ? { thinking } : { thinking: { type: "adaptive" }, output_config: { effort } };
    case "chat": case "effort-only": return { reasoning_effort: level };
    case "responses": return { reasoning: { effort: level } };
    case "toggle": return { thinking };
    case "adaptive-toggle": return { thinking: { type: off ? "disabled" : "adaptive" } };
    // Ollama 的 OpenAI 兼容层将具名档位转为布尔开启，none 才是关闭。
    case "ollama-toggle": return { reasoning_effort: off ? "none" : "high" };
    case "boolean": return { enable_thinking: !off };
    case "boolean-effort": return { enable_thinking: !off, ...(!off && { reasoning_effort: level }) };
    case "thinking-effort": return { thinking, ...(!off && { reasoning_effort: level }) };
  }
}

/** 前端预览与序列化共用，未支持的偏好留在配置中，不替用户改成别的档位。 */
export function inspectSamplingCompatibility(
  protocol: ModelProtocol,
  request: Pick<ModelRequest, "modelName" | "sampling" | "maxOutputTokens" | "declaredLevels">,
  provider?: ModelProvider,
): SamplingResolutionReport {
  const { modelName, sampling, maxOutputTokens } = request;
  const report: SamplingResolutionReport = {
    protocol, modelName, ...(provider && { provider }), requested: { ...sampling },
    applied: {}, omitted: [], adjusted: [],
  };
  if (!sampling) return report;
  const model = modelName.toLowerCase().split("/").at(-1) ?? "";
  const profile = reasoningProfile({ protocol, modelName, provider, maxOutputTokens, declaredLevels: request.declaredLevels });
  const selected = explicitEffort(sampling.reasoningEffort);
  const effort = selected && profile?.levels.includes(selected) ? selected : undefined;
  const active = !!effort && effort !== "off";
  const { temperature, topP, frequencyPenalty, presencePenalty } = sampling;
  const omit = (key: keyof ModelSamplingParams, reason: string) => {
    const requested = sampling[key];
    if (requested !== undefined) report.omitted.push({ field: key, requested, reason });
  };
  const adjust = (field: string, from: number, to: number, reason: string) => {
    if (to !== from) report.adjusted.push({ field, from, to, reason });
    return to;
  };
  if (profile && effort) {
    report.applied = reasoningFields(profile, effort);
    if (effort === "off" && (profile.mode === "responses" || profile.mode === "chat")) {
      report.adjusted.push({ field: "reasoningEffort", from: "off", to: "none", reason: "PROVIDER_EFFORT_REMAPPED" });
    }
    if (profile.budgets && (effort === "low" || effort === "medium" || effort === "high")) {
      adjust(profile.mode === "budget" ? "thinkingBudget" : "thinking.budget_tokens",
        { low: 1024, medium: 4096, high: 8192 }[effort], profile.budgets[effort]!, "OUTPUT_RESERVE_CLAMPED");
    }
  } else if (selected) {
    omit("reasoningEffort", profile?.budgets ? "OUTPUT_BUDGET_OR_LEVEL_UNAVAILABLE" : "MODEL_OR_PROVIDER_UNSUPPORTED_EFFORT");
  }

  const out = report.applied;
  if (protocol === "google-gemini") {
    if (/^gemini-(?:helium|4-(?:neon|carbon|argon|hydrogen)|3\.[678]-flash)(?:-|$)/.test(model)) {
      omit("temperature", "GEMINI_FIXED_SAMPLING_MODEL");
      omit("topP", "GEMINI_FIXED_SAMPLING_MODEL");
    } else {
      if (temperature !== undefined) out.temperature = temperature;
      if (topP !== undefined) out.topP = topP;
    }
    omit("frequencyPenalty", "GEMINI_UNSUPPORTED_FIELD");
    omit("presencePenalty", "GEMINI_UNSUPPORTED_FIELD");
    return report;
  }

  if (protocol === "anthropic-messages") {
    const fixed = profile?.mode === "adaptive" && !/-4[-.]6(?:-|$)/.test(model);
    if (active || fixed) {
      const reason = active ? "THINKING_ACTIVE_DISABLES_SAMPLING" : "ADAPTIVE_THINKING_FIXED_SAMPLING";
      omit("temperature", reason);
      omit("topP", reason);
    } else if (temperature !== undefined) {
      out.temperature = adjust("temperature", temperature, Math.min(1, temperature), "ANTHROPIC_MAX_TEMPERATURE_1");
      omit("topP", "ANTHROPIC_TEMPERATURE_SUPERSEDES_TOP_P");
    } else if (topP !== undefined) out.top_p = topP;
    omit("frequencyPenalty", "ANTHROPIC_UNSUPPORTED_FIELD");
    omit("presencePenalty", "ANTHROPIC_UNSUPPORTED_FIELD");
    return report;
  }

  const openAi = /^(?:gpt-(?:[5-9]|[1-9]\d+)(?:[.-]|$)|o[1-9](?:-|$))/.test(model) && !model.includes("chat-latest");
  const deepSeek = effort !== "off" && /^deepseek-(?:reasoner|r1|v4|flash|pro)/.test(model);
  const grok = provider === "xai" && (/^grok-4(?:[.-]|$)/.test(model) || active);
  const fixed = openAi && effort !== "off" ? "OPENAI_REASONING_FIXED_SAMPLING"
    : deepSeek ? "DEEPSEEK_REASONING_FIXED_SAMPLING"
    : grok ? "XAI_REASONING_FIXED_SAMPLING"
    : provider === "bailian" && /^kimi-k3/.test(model) ? "KIMI_FIXED_SAMPLING"
    : !effort && (provider === "mimo" && /^mimo-/.test(model) || provider === "zai" && /^glm-[45]/.test(model))
      ? "PROVIDER_DEFAULT_THINKING_FIXED_SAMPLING"
    : active && (provider === "deepseek" || provider === "mimo" || provider === "zai" || provider === "openrouter")
      ? "THINKING_ACTIVE_DISABLES_SAMPLING" : undefined;
  if (fixed) {
    omit("temperature", fixed);
    if (provider === "deepseek" && /^deepseek-(?:flash|v4-flash(?:-vision-exp)?)$/.test(model) && topP !== undefined) {
      out.top_p = adjust("topP", topP, Math.max(0.95, topP), "DEEPSEEK_THINKING_TOP_P_MINIMUM");
    } else omit("topP", fixed);
  } else {
    if (temperature !== undefined) {
      const limit = provider === "zai" ? Math.min(1, Math.max(0.01, temperature))
        : provider === "mimo" ? Math.min(1.5, temperature) : temperature;
      out.temperature = adjust("temperature", temperature, limit, "PROVIDER_TEMPERATURE_CLAMPED");
    }
    if (topP !== undefined) out.top_p = topP;
  }
  const penaltyReason = protocol === "openai-responses" ? "RESPONSES_UNSUPPORTED_FIELD"
    : provider === "zai" ? "ZAI_UNSUPPORTED_PENALTY" : fixed;
  if (penaltyReason) {
    omit("frequencyPenalty", penaltyReason);
    omit("presencePenalty", penaltyReason);
  } else {
    if (frequencyPenalty !== undefined) out.frequency_penalty = frequencyPenalty;
    if (presencePenalty !== undefined) out.presence_penalty = presencePenalty;
  }
  return report;
}
