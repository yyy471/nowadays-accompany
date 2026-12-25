import type { ModelProtocol, ModelRequest } from "../domain/model.js";
import type { ModelProvider } from "../domain/model-providers.js";

type Effort = NonNullable<NonNullable<ModelRequest["sampling"]>["reasoningEffort"]>;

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
  requested: Partial<NonNullable<ModelRequest["sampling"]>>;
  applied: Record<string, unknown>;
  omitted: SamplingOmission[];
  adjusted: SamplingAdjustment[];
}

function isOpenAiReasoningModel(model: string): boolean {
  return /^(?:gpt-(?:[5-9]|[1-9]\d+)(?:[.-]|$)|o[1-9](?:-|$))/u.test(model) && !model.includes("chat-latest");
}

function openAiEffort(model: string, effort: Effort): string | undefined {
  if (!isOpenAiReasoningModel(model)) return undefined;
  if (effort === "default" || model.startsWith("o1-mini") || model.startsWith("o1-preview")) return undefined;
  if (effort !== "off") return effort;
  if (/^gpt-5\.[12](?:$|-)/u.test(model) && !model.includes("pro") && !model.includes("codex")) return "none";
  if (/^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/u.test(model)) return "minimal";
  return undefined;
}

function chatThinking(
  model: string,
  provider: ModelProvider | undefined,
  effort: Effort,
): Record<string, unknown> {
  if (effort === "default") return {};
  if (provider === "deepseek" && effort !== "off" && /^deepseek-(?:v4|flash|pro)/u.test(model)) {
    return { thinking: { type: "enabled" }, reasoning_effort: effort === "low" ? "low" : "high" };
  }
  if (provider === "deepseek" || provider === "mimo" || provider === "zai") {
    return { thinking: { type: effort === "off" ? "disabled" : "enabled" } };
  }
  if (provider === "bailian" && /^qwen(?:3\.(?:5|6|8)-(?:plus|max|flash)|3-(?:0\.6|1\.7|4|8|14|32)b|plus-2025-04-28)(?:$|-\d)/i.test(model)) return { enable_thinking: effort !== "off" };
  if (provider === "openrouter") return { reasoning: { effort: effort === "off" ? "none" : effort } };
  if (provider === "opencode-go" || provider === "xai") return {};
  const mapped = openAiEffort(model, effort);
  return mapped === undefined ? {} : { reasoning_effort: mapped };
}

function resolveNonGeminiSampling(
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages",
  request: ModelRequest,
  provider?: ModelProvider,
): SamplingResolutionReport {
  const sampling = request.sampling;
  const base: SamplingResolutionReport = {
    protocol,
    modelName: request.modelName,
    ...(provider === undefined ? {} : { provider }),
    requested: sampling ? { ...sampling } : {},
    applied: {},
    omitted: [],
    adjusted: [],
  };
  if (!sampling) return base;
  const model = request.modelName.toLowerCase().split("/").at(-1) ?? "";
  const effort = sampling.reasoningEffort ?? "default";
  const activeEffort = effort === "low" || effort === "medium" || effort === "high";
  const { temperature, topP, frequencyPenalty, presencePenalty } = sampling;
  const omitIfDefined = (field: string, requested: unknown, reason: string) => {
    if (requested !== undefined) base.omitted.push({ field, requested, reason });
  };

  if (protocol === "anthropic-messages") {
    const manualThinking = /^claude-(?:3-7-sonnet|(?:sonnet|opus|haiku)-4(?:-(?:[0-6]|20\d{6})|$))/u.test(model);
    const adaptiveThinking = /^claude-(?:(?:sonnet|opus)-4-[78]|(?:sonnet|opus)-5)(?:-|$)/u.test(model);
    if (adaptiveThinking) {
      if (activeEffort) {
        base.applied = { thinking: { type: "adaptive" }, output_config: { effort } };
      } else if (effort === "off") {
        base.omitted.push({ field: "reasoningEffort", requested: effort, reason: "ADAPTIVE_THINKING_NO_OFF_SWITCH" });
      }
      const reason = activeEffort ? "THINKING_ACTIVE_DISABLES_SAMPLING" : "ADAPTIVE_THINKING_FIXED_SAMPLING";
      omitIfDefined("temperature", temperature, reason);
      omitIfDefined("topP", topP, reason);
      omitIfDefined("frequencyPenalty", frequencyPenalty, "ANTHROPIC_UNSUPPORTED_FIELD");
      omitIfDefined("presencePenalty", presencePenalty, "ANTHROPIC_UNSUPPORTED_FIELD");
      return base;
    }
    const available = (request.maxOutputTokens ?? 4096) - 1024;
    if (manualThinking && activeEffort && available >= 1024) {
      const desired = { low: 1024, medium: 4096, high: 8192 }[effort];
      const budget = Math.min(desired, available);
      if (budget < desired) {
        base.adjusted.push({ field: "thinking.budget_tokens", from: desired, to: budget, reason: "OUTPUT_RESERVE_CLAMPED" });
      }
      base.applied = { thinking: { type: "enabled", budget_tokens: budget } };
      omitIfDefined("temperature", temperature, "THINKING_ACTIVE_DISABLES_SAMPLING");
      omitIfDefined("topP", topP, "THINKING_ACTIVE_DISABLES_SAMPLING");
      omitIfDefined("frequencyPenalty", frequencyPenalty, "ANTHROPIC_UNSUPPORTED_FIELD");
      omitIfDefined("presencePenalty", presencePenalty, "ANTHROPIC_UNSUPPORTED_FIELD");
      return base;
    }
    if (activeEffort) {
      base.omitted.push({
        field: "reasoningEffort",
        requested: effort,
        reason: manualThinking ? "OUTPUT_BUDGET_TOO_SMALL_FOR_THINKING" : "MODEL_UNSUPPORTED_THINKING",
      });
    } else if (effort === "off") {
      base.omitted.push({ field: "reasoningEffort", requested: effort, reason: "ANTHROPIC_DEFAULT_OFF" });
    }
    if (temperature !== undefined) {
      const clamped = Math.min(1, temperature);
      if (clamped !== temperature) {
        base.adjusted.push({ field: "temperature", from: temperature, to: clamped, reason: "ANTHROPIC_MAX_TEMPERATURE_1" });
      }
      base.applied.temperature = clamped;
      omitIfDefined("topP", topP, "ANTHROPIC_TEMPERATURE_SUPERSEDES_TOP_P");
    } else if (topP !== undefined) {
      base.applied.top_p = topP;
    }
    omitIfDefined("frequencyPenalty", frequencyPenalty, "ANTHROPIC_UNSUPPORTED_FIELD");
    omitIfDefined("presencePenalty", presencePenalty, "ANTHROPIC_UNSUPPORTED_FIELD");
    return base;
  }

  const openAiReasoning = isOpenAiReasoningModel(model);
  const deepSeekReasoning = /(?:deepseek-reasoner|deepseek-r1)/u.test(model) ||
    (effort !== "off" && /deepseek-(?:v4|flash|pro)/u.test(model));
  if (protocol === "openai-responses") {
    const mapped = provider === "xai"
      ? /^grok-4\.(?:3|5|6|7)(?:-|$)/u.test(model)
        ? activeEffort ? effort : effort === "off" && /^grok-4\.3(?:-|$)/u.test(model) ? "none" : undefined
        : /^grok-3-mini(?:-|$)/u.test(model) && activeEffort
        ? effort === "low" ? "low" : "high"
        : undefined
      : /^gpt-(?:[5-9]|[1-9]\d+)(?:\.\d+)?-pro(?:-|$)/u.test(model)
        // GPT-5+ Pro 仅接受 high；未显式要求推理档位时沿用服务端默认。
        ? activeEffort ? "high" : undefined
        : openAiEffort(model, effort);
    const grokReasoning = /^grok-4(?:[.-]|$)/u.test(model) || (/^grok-3-mini(?:-|$)/u.test(model) && activeEffort);
    const permitSampling = (!openAiReasoning || mapped === "none") && !deepSeekReasoning && !grokReasoning;
    if (permitSampling) {
      if (temperature !== undefined) base.applied.temperature = temperature;
      if (topP !== undefined) base.applied.top_p = topP;
    } else {
      const reason = openAiReasoning ? "OPENAI_REASONING_FIXED_SAMPLING"
        : deepSeekReasoning ? "DEEPSEEK_REASONING_FIXED_SAMPLING" : "XAI_REASONING_FIXED_SAMPLING";
      omitIfDefined("temperature", temperature, reason);
      omitIfDefined("topP", topP, reason);
    }
    omitIfDefined("frequencyPenalty", frequencyPenalty, "RESPONSES_UNSUPPORTED_FIELD");
    omitIfDefined("presencePenalty", presencePenalty, "RESPONSES_UNSUPPORTED_FIELD");
    if (mapped !== undefined) {
      base.applied.reasoning = { effort: mapped };
      if (effort !== mapped) {
        base.adjusted.push({ field: "reasoningEffort", from: effort, to: mapped, reason: "PROVIDER_EFFORT_REMAPPED" });
      }
    } else if (effort !== "default") {
      base.omitted.push({ field: "reasoningEffort", requested: effort, reason: "MODEL_UNSUPPORTED_REASONING_EFFORT" });
    }
    return base;
  }

  const thinking = chatThinking(model, provider, effort);
  const nativeToggle = provider === "deepseek" || provider === "mimo" || provider === "zai";
  const defaultThinking = effort === "default" &&
    ((provider === "mimo" && /^mimo-/u.test(model)) || (provider === "zai" && /^glm-[45]/u.test(model)));
  const permitSampling = !openAiReasoning && !deepSeekReasoning && !(nativeToggle && activeEffort) &&
    !defaultThinking && !(provider === "openrouter" && activeEffort);
  const clampedTemperature = temperature === undefined ? undefined : provider === "zai"
    ? Math.min(1, Math.max(0.01, temperature)) : provider === "mimo" ? Math.min(1.5, temperature) : temperature;
  if (permitSampling) {
    if (clampedTemperature !== undefined) {
      if (clampedTemperature !== temperature) {
        base.adjusted.push({ field: "temperature", from: temperature, to: clampedTemperature, reason: "PROVIDER_TEMPERATURE_CLAMPED" });
      }
      base.applied.temperature = clampedTemperature;
    }
    if (topP !== undefined) base.applied.top_p = topP;
    if (provider === "zai") {
      omitIfDefined("frequencyPenalty", frequencyPenalty, "ZAI_UNSUPPORTED_PENALTY");
      omitIfDefined("presencePenalty", presencePenalty, "ZAI_UNSUPPORTED_PENALTY");
    } else {
      if (frequencyPenalty !== undefined) base.applied.frequency_penalty = frequencyPenalty;
      if (presencePenalty !== undefined) base.applied.presence_penalty = presencePenalty;
    }
  } else {
    const reason = openAiReasoning ? "OPENAI_CHAT_REASONING_FIXED_SAMPLING"
      : deepSeekReasoning ? "DEEPSEEK_REASONING_FIXED_SAMPLING"
      : defaultThinking ? "PROVIDER_DEFAULT_THINKING_FIXED_SAMPLING"
      : "THINKING_ACTIVE_DISABLES_SAMPLING";
    omitIfDefined("temperature", temperature, reason);
    omitIfDefined("topP", topP, reason);
    omitIfDefined("frequencyPenalty", frequencyPenalty, reason);
    omitIfDefined("presencePenalty", presencePenalty, reason);
  }
  Object.assign(base.applied, thinking);
  if (effort !== "default") {
    if (Object.keys(thinking).length === 0) {
      base.omitted.push({ field: "reasoningEffort", requested: effort, reason: "MODEL_OR_PROVIDER_UNSUPPORTED_EFFORT" });
    } else if ("reasoning_effort" in thinking && thinking.reasoning_effort !== effort) {
      base.adjusted.push({
        field: "reasoningEffort",
        from: effort,
        to: thinking.reasoning_effort,
        reason: "PROVIDER_EFFORT_REMAPPED",
      });
    } else if ("reasoning" in thinking && typeof thinking.reasoning === "object" && thinking.reasoning !== null &&
      "effort" in thinking.reasoning && (thinking.reasoning as { effort?: unknown }).effort !== effort) {
      base.adjusted.push({
        field: "reasoningEffort",
        from: effort,
        to: (thinking.reasoning as { effort?: unknown }).effort,
        reason: "PROVIDER_EFFORT_REMAPPED",
      });
    } else if (!("reasoning_effort" in thinking) && !("reasoning" in thinking) &&
      "thinking" in thinking && typeof thinking.thinking === "object" && thinking.thinking !== null &&
      "type" in thinking.thinking) {
      const toggle = (thinking.thinking as { type?: unknown }).type;
      if (toggle === "enabled" && (effort === "low" || effort === "medium" || effort === "high")) {
        base.adjusted.push({
          field: "reasoningEffort",
          from: effort,
          to: "enabled",
          reason: "PROVIDER_EFFORT_COLLAPSED_TO_TOGGLE",
        });
      }
    }
  }
  return base;
}

export function samplingFields(
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages",
  request: ModelRequest,
  provider?: ModelProvider,
): Record<string, unknown> {
  return resolveNonGeminiSampling(protocol, request, provider).applied;
}

function resolveGeminiSampling(
  modelName: string,
  sampling: ModelRequest["sampling"],
  provider?: ModelProvider,
): SamplingResolutionReport {
  const base: SamplingResolutionReport = {
    protocol: "google-gemini",
    modelName,
    ...(provider === undefined ? {} : { provider }),
    requested: sampling ? { ...sampling } : {},
    applied: {},
    omitted: [],
    adjusted: [],
  };
  if (!sampling) return base;
  const effort = sampling.reasoningEffort ?? "default";
  const model = modelName.toLowerCase().split("/").at(-1) ?? "";
  let thinkingConfig: Record<string, unknown> | undefined;
  if (effort !== "default" && /^gemini-2\.5-(?:flash|pro)(?:-|$)/u.test(model)) {
    const pro = model.startsWith("gemini-2.5-pro");
    if (effort !== "off" || !pro) {
      thinkingConfig = { thinkingBudget: { off: 0, low: 1024, medium: 4096, high: 8192 }[effort] };
    }
  }
  const helium = /^gemini-helium(?:-|$)/u.test(model);
  const gemini4 = /^gemini-4-(?:hydrogen|carbon|argon|neon)(?:-|$)/u.test(model);
  const gemini3Minimal = /^gemini-(?:3-flash|3\.6-flash|3\.5-flash-lite|3\.1-flash-lite)(?:-(?!image)|$)/u.test(model);
  const gemini3Pro = /^gemini-3-pro(?:-|$)/u.test(model);
  const gemini3LateFlash = /^gemini-3\.[78]-flash(?:-|$)/u.test(model);
  const gemini3MoreLevels = gemini3LateFlash || /^gemini-3\.1-pro(?:-|$)/u.test(model);
  // Gemini 3.6 Flash 及后续已确认的型号固定采样，推理档位仍独立生效。
  const fixedSampling = helium || gemini4 || gemini3LateFlash || /^gemini-3\.6-flash(?:-|$)/u.test(model);
  if (effort === "off" && (helium || gemini3Minimal)) {
    thinkingConfig = { thinkingLevel: "MINIMAL" };
    base.adjusted.push({ field: "reasoningEffort", from: "off", to: "MINIMAL", reason: "GEMINI_OFF_MAPPED_TO_MINIMAL" });
  } else if (effort !== "default" && effort !== "off" && (helium || gemini4 || gemini3Minimal || gemini3Pro || gemini3MoreLevels)) {
    const level = gemini3Pro && effort === "medium" ? "LOW" : effort.toUpperCase();
    thinkingConfig = { thinkingLevel: level };
    if (gemini3Pro && effort === "medium") {
      base.adjusted.push({ field: "reasoningEffort", from: "medium", to: "LOW", reason: "GEMINI_3_PRO_MEDIUM_MAPPED_TO_LOW" });
    }
  } else if (effort !== "default" && thinkingConfig === undefined) {
    base.omitted.push({ field: "reasoningEffort", requested: effort, reason: "GEMINI_MODEL_UNSUPPORTED_EFFORT" });
  }
  if (!fixedSampling) {
    if (sampling.temperature !== undefined) base.applied.temperature = sampling.temperature;
    if (sampling.topP !== undefined) base.applied.topP = sampling.topP;
  } else {
    if (sampling.temperature !== undefined) {
      base.omitted.push({ field: "temperature", requested: sampling.temperature, reason: "GEMINI_FIXED_SAMPLING_MODEL" });
    }
    if (sampling.topP !== undefined) {
      base.omitted.push({ field: "topP", requested: sampling.topP, reason: "GEMINI_FIXED_SAMPLING_MODEL" });
    }
  }
  if (sampling.frequencyPenalty !== undefined) {
    base.omitted.push({ field: "frequencyPenalty", requested: sampling.frequencyPenalty, reason: "GEMINI_UNSUPPORTED_FIELD" });
  }
  if (sampling.presencePenalty !== undefined) {
    base.omitted.push({ field: "presencePenalty", requested: sampling.presencePenalty, reason: "GEMINI_UNSUPPORTED_FIELD" });
  }
  if (thinkingConfig !== undefined) base.applied.thinkingConfig = thinkingConfig;
  return base;
}

export function geminiSamplingFields(
  modelName: string,
  sampling: ModelRequest["sampling"],
): Record<string, unknown> {
  return resolveGeminiSampling(modelName, sampling).applied;
}

/** 统一返回用户采样特调在指定协议/厂商/型号下的实际生效、改写与省略报告，与真实出站序列化共用同一映射。 */
export function inspectSamplingCompatibility(
  protocol: ModelProtocol,
  request: ModelRequest,
  provider?: ModelProvider,
): SamplingResolutionReport {
  return protocol === "google-gemini"
    ? resolveGeminiSampling(request.modelName, request.sampling, provider)
    : resolveNonGeminiSampling(protocol, request, provider);
}

export function geminiDialogueSampling(modelName: string, preset?: ModelRequest["sampling"], verifier = false) {
  if (preset?.reasoningEffort !== undefined) return preset;
  if (verifier && "thinkingConfig" in geminiSamplingFields(modelName, { reasoningEffort: "off" })) {
    return { ...preset, reasoningEffort: "off" as const };
  }
  const low = { ...preset, reasoningEffort: "low" as const };
  return "thinkingConfig" in geminiSamplingFields(modelName, low) ? low : preset;
}
