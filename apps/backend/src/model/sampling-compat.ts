import type { ModelRequest } from "../domain/model.js";
import type { ModelProvider } from "../domain/model-providers.js";
import { inspectSamplingCompatibility } from "../domain/model-sampling.js";
import { reasoningProfile } from "../domain/reasoning.js";

export * from "../domain/model-sampling.js";

export function samplingFields(
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages",
  request: ModelRequest,
  provider?: ModelProvider,
) {
  return inspectSamplingCompatibility(protocol, request, provider).applied;
}

export function geminiSamplingFields(modelName: string, sampling: ModelRequest["sampling"], maxOutputTokens?: number, declaredLevels?: readonly string[]) {
  return inspectSamplingCompatibility("google-gemini", {
    modelName, ...(declaredLevels && { declaredLevels }), ...(sampling && { sampling }), ...(maxOutputTokens !== undefined && { maxOutputTokens }),
  }).applied;
}

/** 只有独立的阶段复核任务使用最低可用预算。角色发言直接采用角色设置。 */
export function geminiVerifierSampling(modelName: string) {
  const reasoningEffort = reasoningProfile({ protocol: "google-gemini", modelName })?.levels[0];
  return reasoningEffort && { reasoningEffort };
}
