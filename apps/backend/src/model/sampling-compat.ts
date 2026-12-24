import type { ModelRequest } from "../domain/model.js";
import type { ModelProvider } from "../domain/model-providers.js";

type Effort = NonNullable<NonNullable<ModelRequest["sampling"]>["reasoningEffort"]>;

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

export function samplingFields(
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages",
  request: ModelRequest,
  provider?: ModelProvider,
): Record<string, unknown> {
  const sampling = request.sampling;
  if (!sampling) return {};
  const model = request.modelName.toLowerCase().split("/").at(-1) ?? "";
  const effort = sampling.reasoningEffort ?? "default";
  const activeEffort = effort === "low" || effort === "medium" || effort === "high";
  const { temperature, topP, frequencyPenalty, presencePenalty } = sampling;

  if (protocol === "anthropic-messages") {
    const manualThinking = /^claude-(?:3-7-sonnet|(?:sonnet|opus|haiku)-4(?:-(?:[0-6]|20\d{6})|$))/u.test(model);
    const adaptiveThinking = /^claude-(?:(?:sonnet|opus)-4-[78]|(?:sonnet|opus)-5)(?:-|$)/u.test(model);
    if (adaptiveThinking) {
      return activeEffort ? { thinking: { type: "adaptive" }, output_config: { effort } } : {};
    }
    const available = (request.maxOutputTokens ?? 4096) - 1024;
    if (manualThinking && activeEffort && available >= 1024) {
      const desired = { low: 1024, medium: 4096, high: 8192 }[effort];
      return { thinking: { type: "enabled", budget_tokens: Math.min(desired, available) } };
    }
    return {
      ...(temperature === undefined ? {} : { temperature: Math.min(1, temperature) }),
      ...(temperature !== undefined || topP === undefined ? {} : { top_p: topP }),
    };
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
    return {
      ...(permitSampling && temperature !== undefined ? { temperature } : {}),
      ...(permitSampling && topP !== undefined ? { top_p: topP } : {}),
      ...(mapped === undefined ? {} : { reasoning: { effort: mapped } }),
    };
  }
  const thinking = chatThinking(model, provider, effort);
  const nativeToggle = provider === "deepseek" || provider === "mimo" || provider === "zai";
  const defaultThinking = effort === "default" &&
    ((provider === "mimo" && /^mimo-/u.test(model)) || (provider === "zai" && /^glm-[45]/u.test(model)));
  const permitSampling = !openAiReasoning && !deepSeekReasoning && !(nativeToggle && activeEffort) &&
    !defaultThinking && !(provider === "openrouter" && activeEffort);
  const clampedTemperature = temperature === undefined ? undefined : provider === "zai"
    ? Math.min(1, Math.max(0.01, temperature)) : provider === "mimo" ? Math.min(1.5, temperature) : temperature;
  return {
    ...(permitSampling && clampedTemperature !== undefined ? { temperature: clampedTemperature } : {}),
    ...(permitSampling && topP !== undefined ? { top_p: topP } : {}),
    ...(permitSampling && provider !== "zai" && frequencyPenalty !== undefined ? { frequency_penalty: frequencyPenalty } : {}),
    ...(permitSampling && provider !== "zai" && presencePenalty !== undefined ? { presence_penalty: presencePenalty } : {}),
    ...thinking,
  };
}

export function geminiSamplingFields(
  modelName: string,
  sampling: ModelRequest["sampling"],
): Record<string, unknown> {
  if (!sampling) return {};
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
  } else if (effort !== "default" && effort !== "off" && (helium || gemini4 || gemini3Minimal || gemini3Pro || gemini3MoreLevels)) {
    thinkingConfig = { thinkingLevel: gemini3Pro && effort === "medium" ? "LOW" : effort.toUpperCase() };
  }
  return {
    ...(!fixedSampling && sampling.temperature !== undefined ? { temperature: sampling.temperature } : {}),
    ...(!fixedSampling && sampling.topP !== undefined ? { topP: sampling.topP } : {}),
    ...(thinkingConfig === undefined ? {} : { thinkingConfig }),
  };
}

export function geminiDialogueSampling(modelName: string, preset?: ModelRequest["sampling"], verifier = false) {
  if (preset?.reasoningEffort !== undefined) return preset;
  if (verifier && "thinkingConfig" in geminiSamplingFields(modelName, { reasoningEffort: "off" })) {
    return { ...preset, reasoningEffort: "off" as const };
  }
  const low = { ...preset, reasoningEffort: "low" as const };
  return "thinkingConfig" in geminiSamplingFields(modelName, low) ? low : preset;
}
