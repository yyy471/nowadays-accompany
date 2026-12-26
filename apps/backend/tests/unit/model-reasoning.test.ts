import assert from "node:assert/strict";
import test from "node:test";
import type { ModelProtocol } from "../../src/domain/model.js";
import { VERTEX_EXPRESS_MODELS, type ModelProvider } from "../../src/domain/model-providers.js";
import { reasoningProfile, reasoningLevels, type ReasoningLevel } from "../../src/domain/reasoning.js";
import { inspectSamplingCompatibility } from "../../src/domain/model-sampling.js";
import { modelSamplingParamsSchema } from "../../src/domain/dialogue-preset.js";
import { storyOptions } from "../../src/domain/story.js";
import { serializeModelRequest } from "../../src/model/protocols.js";

const google: Record<typeof VERTEX_EXPRESS_MODELS[number], string> = {
  "gemini-4-neon": "low medium high xhigh",
  "gemini-helium": "minimal low medium high xhigh",
  "gemini-4-hydrogen": "low medium high xhigh",
  "gemini-4-carbon": "low medium high",
  "gemini-4-argon": "low medium high",
  "gemini-3.8-flash": "low medium high",
  "gemini-3.5-flash": "minimal low medium high",
  "gemini-3.1-pro-preview": "low medium high",
  "gemini-3-flash-preview": "minimal low medium high",
  "gemini-3.5-flash-lite": "minimal low medium high",
  "gemini-3.1-flash-lite": "minimal low medium high",
};

type Case = [ModelProtocol, string, string, ModelProvider?];
const cases: Case[] = [
  ...VERTEX_EXPRESS_MODELS.map((id): Case => ["google-gemini", id, google[id]]),
  ["google-gemini", "models/gemini-3-pro-preview", "low high", "google-ai-studio"],
  ["google-gemini", "gemini-2.5-flash", "off low medium high"],
  ["google-gemini", "gemini-2.5-pro", "low medium high"],
  ["openai-responses", "gpt-5-mini", "minimal low medium high"],
  ["openai-responses", "gpt-5-pro", "high"],
  ["openai-responses", "gpt-5.1", "off low medium high"],
  ["openai-responses", "gpt-5.2-pro", "medium high xhigh"],
  ["openai-responses", "gpt-5.3-codex", "low medium high xhigh"],
  ["openai-chat", "gpt-5.4-mini-2026-03-17", "off low medium high xhigh"],
  ["openai-chat", "gpt-5.5", "off low medium high xhigh"],
  ["openai-responses", "gpt-6-sol", "off low medium high xhigh max"],
  ["openai-responses", "gpt-6.3-astra", "low medium high xhigh max"],
  ["openai-chat", "o4-mini", "low medium high"],
  ["openai-responses", "grok-4.3", "off low medium", "xai"],
  ["openai-responses", "grok-4.5", "low medium high", "xai"],
  ["openai-responses", "grok-4.7", "low medium high xhigh", "xai"],
  ["anthropic-messages", "claude-sonnet-4-5-20250929", "off low medium high"],
  ["anthropic-messages", "claude-sonnet-4-6", "off low medium high max"],
  ["anthropic-messages", "claude-opus-4-8", "off low medium high xhigh max"],
  ["anthropic-messages", "claude-sonnet-5-6", "low medium high xhigh max"],
  ["openai-chat", "deepseek-flash", "off low high max", "deepseek"],
  ["openai-chat", "deepseek-v4-pro", "off low high max", "deepseek"],
  ["openai-chat", "deepseek-v4-pro", "off high max", "bailian"],
  ["openai-chat", "glm-4.7", "off on", "zai"],
  ["openai-chat", "glm-5.2", "off high max", "zai"],
  ["openai-chat", "glm-5.3-flash", "low high max", "zai"],
  ["openai-chat", "glm-5.4", "low high max", "bailian"],
  ["openai-chat", "qwen3-8b", "off on", "bailian"],
  ["openai-chat", "qwen3.7-max", "off on", "bailian"],
  ["openai-chat", "qwen3.8-max", "off low medium xhigh", "bailian"],
  ["openai-chat", "qwen4-max", "off low high xhigh", "bailian"],
  ["openai-chat", "kimi-k3.1-pro", "off low medium high max", "bailian"],
  ["openai-chat", "Pro/deepseek-ai/DeepSeek-V3.2", "off on", "siliconflow"],
  ["openai-chat", "MiniMax/MiniMax-M3", "off on", "bailian"],
  ["openai-chat", "siliconflow/deepseek-v3.2", "off on", "bailian"],
  ["openai-chat", "doubao-seed-2-0-pro-260215", "off low medium high", "ark"],
  ["openai-chat", "doubao-seed-2-1-lite-260915", "off low medium high", "ark"],
  ["openai-chat", "doubao-seed-2-2-turbo-261215", "off low high max", "ark"],
  ["openai-chat", "doubao-seed-evolving", "off low high max", "ark"],
  ["openai-chat", "glm-5-4-261123", "low high max", "ark"],
  ["openai-chat", "glm-5-2-260617", "off high max", "ark"],
  ["openai-chat", "kimi-k3-1-pro-261024", "low high max", "ark"],
  ["openai-chat", "deepseek-v4-1-flash-economy-261214", "off low high max", "ark"],
  ["openai-chat", "deepseek-v4-pro-ga-260813", "off low high max", "ark"],
  ["openai-chat", "hunyuan-a13b", "off on", "hunyuan"],
  ["openai-chat", "mimo-v2.6-pro-ultraspeed", "off on", "mimo"],
  ["openai-chat", "gpt-oss:20b", "low medium high", "ollama"],
  ["openai-chat", "openai/gpt-5.4", "off low medium high xhigh", "openrouter"],
];

test("全部可选思考档位能通过角色和故事校验，旧作仍可读", () => {
  for (const level of [...reasoningLevels, "default"]) {
    assert.equal(modelSamplingParamsSchema.parse({ reasoningEffort: level }).reasoningEffort, level);
    assert.equal(storyOptions.parse({ writeReasoningEffort: level }).writeReasoningEffort, level);
  }
  assert.equal(storyOptions.safeParse({ analysisReasoningEffort: "auto" }).success, false);
  assert.equal(modelSamplingParamsSchema.safeParse({ reasoningEffort: "recommended" }).success, false);
});

for (const [protocol, modelName, expected, provider] of cases) {
  test([provider ?? protocol, modelName, expected].join(" · "), () => {
    const maxOutputTokens = 10000;
    const levels = reasoningProfile({ protocol, provider, modelName, maxOutputTokens })?.levels;
    assert.deepEqual(levels, expected.split(" "));
    const outputs = new Set<string>();
    for (const reasoningEffort of reasoningLevels) {
      const input = { modelName, maxOutputTokens, sampling: { reasoningEffort } };
      const report = inspectSamplingCompatibility(protocol, input, provider);
      const body = JSON.parse(serializeModelRequest(protocol, "http://offline.invalid",
        { ...input, system: "", messages: [], tools: [] }, provider));
      const sent = body.generationConfig ?? body;
      for (const key of ["thinking", "thinkingConfig", "enable_thinking", "reasoning_effort", "reasoning", "output_config"]) {
        assert.deepEqual(sent[key], report.applied[key], key);
      }
      if (!levels?.includes(reasoningEffort)) {
        assert.deepEqual(report.applied, {});
        assert.equal(report.omitted[0]?.field, "reasoningEffort");
      } else {
        assert.notDeepEqual(report.applied, {});
        assert.deepEqual(report.omitted, []);
        outputs.add(JSON.stringify(report.applied));
      }
    }
    assert.equal(outputs.size, levels.length, "可选档位不能对应相同请求");
  });
}

test("校验真实协议字段、预算空间与旧偏好不降档", () => {
  const payload = (protocol: ModelProtocol, modelName: string, reasoningEffort: ReasoningLevel, provider?: ModelProvider) =>
    inspectSamplingCompatibility(protocol, { modelName, maxOutputTokens: 2048, sampling: { reasoningEffort } }, provider).applied;
  assert.deepEqual(payload("google-gemini", "gemini-4-neon", "xhigh"), { thinkingConfig: { thinkingLevel: "XHIGH" } });
  assert.deepEqual(payload("google-gemini", "gemini-2.5-flash", "low"), { thinkingConfig: { thinkingBudget: 1024 } });
  assert.deepEqual(payload("google-gemini", "gemini-2.5-flash", "high"), {});
  assert.deepEqual(payload("anthropic-messages", "claude-sonnet-4-6", "max"),
    { thinking: { type: "adaptive" }, output_config: { effort: "max" } });
  assert.deepEqual(payload("openai-chat", "deepseek-v4-pro", "max", "deepseek"),
    { thinking: { type: "enabled" }, reasoning_effort: "max" });
  assert.deepEqual(payload("openai-chat", "glm-5.3", "high", "zai"), { reasoning_effort: "high" });
  assert.deepEqual(payload("openai-chat", "qwen3-8b", "off", "bailian"), { enable_thinking: false });
  assert.deepEqual(payload("openai-chat", "qwen3.8-flash", "xhigh", "bailian"), { reasoning_effort: "xhigh" });
  assert.deepEqual(payload("openai-chat", "kimi-k3.1-pro", "low", "bailian"), { enable_thinking: true, reasoning_effort: "low" });
  assert.deepEqual(payload("openai-responses", "gpt-5.4", "off"), { reasoning: { effort: "none" } });
  assert.deepEqual(payload("openai-chat", "gpt-5.4", "off"), { reasoning_effort: "none" });
  assert.deepEqual(payload("openai-chat", "gpt-5.4", "off", "opencode-go"), {});
  assert.deepEqual(payload("google-gemini", "gemini-3-flash-image-preview", "low"), {});
  assert.deepEqual(payload("openai-chat", "qwen3.7-max-2026-05-17", "off", "bailian"), {});
  assert.deepEqual(payload("openai-chat", "gpt-5.4-pro", "high"), {});
  assert.deepEqual(payload("openai-chat", "gpt-99", "high"), {});
  assert.deepEqual(payload("openai-chat", "MiniMax/MiniMax-M3", "on", "bailian"), { thinking: { type: "adaptive" } });
  assert.deepEqual(payload("openai-chat", "doubao-seed-2-2-turbo-261215", "medium", "ark"), {});
  assert.deepEqual(payload("openai-chat", "doubao-seed-2-1-lite-260915", "off", "ark"), { thinking: { type: "disabled" } });
  assert.deepEqual(payload("openai-chat", "kimi-k3-1-pro-261024", "low", "ark"), { reasoning_effort: "low" });
  assert.deepEqual(payload("openai-chat", "ep-custom", "low", "ark"), {});
});
