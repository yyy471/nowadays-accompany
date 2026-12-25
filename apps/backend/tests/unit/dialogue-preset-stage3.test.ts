import assert from "node:assert/strict";
import test from "node:test";
import { geminiDialogueSampling, inspectSamplingCompatibility } from "../../src/model/sampling-compat.js";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { buildManualDialoguePreset, createDefaultRoleDialoguePresetConfig, importDialoguePreset, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import type { ModelProtocol, ModelRequest } from "../../src/domain/model.js";
import type { ModelProvider } from "../../src/domain/model-providers.js";
import { serializeModelRequest } from "../../src/model/protocols.js";

const request: ModelRequest = { modelName: "plain-chat", system: "test", messages: [], tools: [] };
const sampling = { temperature: 1.8, topP: 0.8, presencePenalty: 0.5, frequencyPenalty: -0.1 } as const;

function body(protocol: ModelProtocol, modelName: string, options: Partial<ModelRequest> = {}, provider?: ModelProvider) {
  return JSON.parse(serializeModelRequest(protocol, "http://offline.invalid/v1", { ...request, modelName, ...options }, provider));
}

test("Gemini 对话只补缺省预算，复核只发送型号支持的最小思考配置", () => {
  const config = (model: string, verifier: boolean) => body("google-gemini", model, {
    sampling: geminiDialogueSampling(model, { temperature: 0.6 }, verifier)!,
  }).generationConfig;
  for (const verifier of [true, false]) {
    assert.deepEqual(config("gemini-3.8-flash", verifier), { thinkingConfig: { thinkingLevel: "LOW" } });
    assert.equal(config("gemini-2.5-pro", verifier).thinkingConfig.thinkingBudget > 0, true);
  }
  assert.deepEqual(config("gemini-3-flash", true).thinkingConfig, { thinkingLevel: "MINIMAL" });
  assert.deepEqual(config("gemini-2.5-flash", true).thinkingConfig, { thinkingBudget: 0 });
  assert.equal(geminiDialogueSampling("offline-model"), undefined);
  for (const reasoningEffort of ["default", "off", "low", "medium", "high"] as const) {
    const preset = { temperature: 0.6, reasoningEffort };
    assert.deepEqual(geminiDialogueSampling("gemini-3.8-flash", preset), preset);
  }
});

test("empty and default effort keep the same wire bytes across protocols", () => {
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"] as const) {
    const model = { ...request, maxOutputTokens: 512 };
    const serialize = (value: ModelRequest) => serializeModelRequest(protocol, "http://offline.invalid", value);
    assert.equal(serialize({ ...model, sampling: {} }), serialize(model));
    assert.equal(serialize({ ...model, sampling: { reasoningEffort: "default" } }), serialize(model));
  }
});

test("chat and Responses omit conflicting and unsupported fields", () => {
  const plain = body("openai-chat", "gpt-4.1", { sampling });
  assert.equal(plain.frequency_penalty, -0.1);
  assert.equal(plain.top_p, 0.8);
  const deep = body("openai-chat", "deepseek-v4-pro", { sampling: { ...sampling, reasoningEffort: "high" } }, "deepseek");
  assert.deepEqual(deep.thinking, { type: "enabled" });
  assert.equal(deep.temperature, undefined);
  assert.equal(deep.top_p, undefined);
  const zai = body("openai-chat", "glm-4.7", { sampling: { ...sampling, reasoningEffort: "off", temperature: 0 } }, "zai");
  assert.deepEqual(zai.thinking, { type: "disabled" });
  assert.equal(zai.temperature, 0.01);
  assert.equal(zai.frequency_penalty, undefined);
  const router = body("openai-chat", "openai/gpt-5", { sampling: { ...sampling, reasoningEffort: "low" } }, "openrouter");
  assert.deepEqual(router.reasoning, { effort: "low" });
  assert.equal(router.top_p, undefined);
  const responses = body("openai-responses", "gpt-5", { sampling: { ...sampling, reasoningEffort: "medium" } });
  assert.deepEqual(responses.reasoning, { effort: "medium" });
  assert.equal(responses.frequency_penalty, undefined);
  assert.equal(responses.temperature, undefined);
  assert.equal(responses.top_p, undefined);
  assert.equal(body("openai-responses", "grok-4", { sampling: { reasoningEffort: "low" } }, "xai").reasoning, undefined);
  assert.deepEqual(body("openai-responses", "grok-3-mini", { sampling: { reasoningEffort: "medium" } }, "xai").reasoning, { effort: "high" });
});

test("Anthropic thinking protects its output reserve and Gemini merges generation fields", () => {
  const anthropic = (maxOutputTokens: number) =>
    body("anthropic-messages", "claude-sonnet-4-6", { maxOutputTokens, sampling: { ...sampling, reasoningEffort: "high" } });
  assert.deepEqual(anthropic(2048).thinking, { type: "enabled", budget_tokens: 1024 });
  assert.deepEqual(anthropic(5000).thinking, { type: "enabled", budget_tokens: 3976 });
  assert.equal(anthropic(5000).temperature, undefined);
  assert.equal(anthropic(5000).top_p, undefined);
  assert.equal(anthropic(1536).thinking, undefined);
  assert.equal(anthropic(1536).temperature, 1);
  assert.equal(anthropic(1536).top_p, undefined);
  const gemini = (modelName: string, reasoningEffort: "off" | "low" | "high") =>
    body("google-gemini", modelName, { maxOutputTokens: 4096, sampling: { ...sampling, reasoningEffort } }).generationConfig;
  assert.deepEqual(gemini("gemini-2.5-flash", "off"), { maxOutputTokens: 4096, temperature: 1.8, topP: 0.8, thinkingConfig: { thinkingBudget: 0 } });
  assert.equal(gemini("gemini-2.5-pro", "off").thinkingConfig, undefined);
  assert.deepEqual(gemini("gemini-3-flash", "off").thinkingConfig, { thinkingLevel: "MINIMAL" });
  assert.equal(gemini("gemini-4-flash", "off").thinkingConfig, undefined);
  assert.deepEqual(gemini("gemini-4-hydrogen", "high").thinkingConfig, { thinkingLevel: "HIGH" });
  assert.deepEqual(gemini("gemini-helium", "low"), { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: "LOW" } });
  assert.deepEqual(gemini("gemini-helium", "off").thinkingConfig, { thinkingLevel: "MINIMAL" });
});

test("固定采样型号只调整出站参数，切回支持型号仍可使用同一预设", () => {
  const preset = createDefaultRoleDialoguePresetConfig();
  preset.sampling = { ...sampling, reasoningEffort: "medium" };
  const configured = resolveEffectiveRolePreset(preset).sampling!;
  const serialize = (protocol: ModelProtocol, modelName: string, modelSampling?: ModelRequest["sampling"]) =>
    serializeModelRequest(protocol, "http://offline.invalid", {
      ...request, modelName, ...(modelSampling === undefined ? {} : { sampling: modelSampling }),
    });

  for (const model of ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash", "publishers/google/models/gemini-3.8-flash", "gemini-4-hydrogen", "gemini-helium"]) {
    assert.deepEqual(JSON.parse(serialize("google-gemini", model, configured)).generationConfig, { thinkingConfig: { thinkingLevel: "MEDIUM" } });
    assert.equal(serialize("google-gemini", model, { ...sampling, reasoningEffort: "default" }), serialize("google-gemini", model));
  }
  for (const model of ["gemini-3.7-flash", "gemini-3.8-flash"]) {
    assert.equal(serialize("google-gemini", model, { reasoningEffort: "off" }), serialize("google-gemini", model));
  }
  assert.deepEqual(JSON.parse(serialize("google-gemini", "gemini-2.5-flash", configured)).generationConfig,
    { temperature: 1.8, topP: 0.8, thinkingConfig: { thinkingBudget: 4096 } });
  assert.deepEqual(JSON.parse(serialize("openai-responses", "gpt-5", configured)).reasoning, { effort: "medium" });
  assert.deepEqual(preset.sampling, { ...sampling, reasoningEffort: "medium" });

  for (const model of ["gpt-5-pro", "gpt-5-pro-2025-10-06", "gpt-6-pro"]) {
    for (const reasoningEffort of ["low", "medium", "high"] as const) {
      const output = JSON.parse(serialize("openai-responses", model, { ...sampling, reasoningEffort }));
      assert.deepEqual(output.reasoning, { effort: "high" });
      assert.equal(output.temperature, undefined);
      assert.equal(output.top_p, undefined);
    }
    for (const reasoningEffort of ["default", "off"] as const) {
      assert.equal(serialize("openai-responses", model, { ...sampling, reasoningEffort }), serialize("openai-responses", model));
    }
  }
  for (const model of ["gpt-6-sol", "gpt-6.2-sol", "o5"]) {
    const chat = JSON.parse(serialize("openai-chat", model, { ...sampling, reasoningEffort: "medium" }));
    assert.equal(chat.reasoning_effort, "medium");
    assert.equal(chat.temperature, undefined);
    assert.equal(chat.top_p, undefined);
    assert.equal(chat.frequency_penalty, undefined);
    assert.equal(chat.presence_penalty, undefined);
    const resp = JSON.parse(serialize("openai-responses", model, { ...sampling, reasoningEffort: "medium" }));
    assert.deepEqual(resp.reasoning, { effort: "medium" });
    assert.equal(resp.temperature, undefined);
    assert.equal(resp.top_p, undefined);
  }
});

test("SillyTavern converts shallow reminders, preserves order and reports skips and approximations", () => {
  const template = importDialoguePreset("Tavern.json", {
    temperature: 1.1, top_p: 0.85, frequency_penalty: 0.3, presence_penalty: -0.2,
    prompts: [
      { identifier: "A", content: "{{// {{unsafe}} comment }}, {{date}} {{time}} {{weekday}}" },
      { identifier: "B", injection_position: 1, injection_depth: 4, role: "system", content: "Remember <think>." },
      { identifier: "C", injection_position: 1, injection_depth: 0, content: "R".repeat(395) },
      { identifier: "D", role: "assistant", content: "Prefill" },
      { identifier: "E", injection_position: 1, injection_depth: 8, content: "Too deep" },
      { identifier: "F", marker: true },
      { identifier: "G", content: "{{unsafe}}" },
      { identifier: "H", injection_position: 1, injection_depth: 0, content: "太".repeat(401) },
    ],
    prompt_order: [{ identifier: "B", enabled: true }, { identifier: "C", enabled: true }, { identifier: "A", enabled: true }],
  });
  assert.deepEqual(template.items.map((item) => [item.id, item.kind, item.enabled]), [
    ["B", "recency", true], ["C", "recency", false], ["A", "prompt", true],
  ]);
  assert.match(template.items[2]!.text, /{{date}} {{time}} {{weekday}}/);
  assert.doesNotMatch(template.items[2]!.text, /unsafe|comment/);
  assert.deepEqual(template.skipped, ["D", "E", "F", "G", "H"]);
  assert.deepEqual(template.defaultSampling, { temperature: 1.1, topP: 0.85, frequencyPenalty: 0.3, presencePenalty: -0.2 });
  assert.ok(template.warnings?.some(({ reason }) => reason.includes("近似")));
  assert.ok(template.warnings?.some(({ reason }) => reason.includes("思考标签")));
  assert.ok(template.warnings?.some(({ reason }) => reason.includes("默认停用")));
  assert.throws(() => buildManualDialoguePreset({
    name: "over ceiling", description: "", items: [
      { id: "a", title: "A", kind: "recency", text: "a".repeat(200), enabled: true },
      { id: "b", title: "B", kind: "recency", text: "b".repeat(200), enabled: true },
    ],
  }), /400/);
});


test("当前阶段作者节拍、完整示例、手机与全关守则各自生效", () => {
  const builder = createPromptBuilder({
    now: () => new Date("2026-12-08T12:05:00Z"), timeZone: "Asia/Shanghai",
  });
  const cardSet = {
    spec: STAGE_CARD_BUNDLE_SPEC,
    name: "阿澄", defaultStageId: "arrival", greetings: [],
    stages: [
      {
        stageId: "arrival", order: 1, title: "到访", profile: "卡核称呼 {{user}}，当地时间 {{time}}。",
        style: "作者笔调独白三拍", phoneVoiceHint: "手机只称名字。",
        authorNotes: "仅作者可见的手记",
        examples: [
          { category: "作者分类一", user: "甲", assistant: "原样例甲" },
          { category: "作者分类二", user: "乙", assistant: "原样例乙" },
        ],
        transitions: [{ toStageId: "departure", trigger: "明确离港" }],
      },
      {
        stageId: "departure", order: 2, title: "离港", profile: "未激活阶段专属秘密",
        style: "未激活阶段文风",
        examples: [], transitions: [],
      },
    ],
  };
  const preset = createDefaultRoleDialoguePresetConfig();
  preset.presetSnapshot = buildManualDialoguePreset({
    name: "测试", description: "",
    items: [
      { id: "one", title: "通用", kind: "recency", text: "{{user}}".repeat(25), enabled: true, channelScope: "all" },
      { id: "two", title: "现场", kind: "prompt", text: "现场扩展写法", enabled: true },
    ],
  });
  preset.presetId = preset.presetSnapshot.id;
  const build = (mode: "chat" | "story", channel: "scene" | "phone", withCard = true) => builder.buildSystemPrompt({
    roleContext: {
      builtinKey: null, isBuiltin: false, displayName: "阿澄", bioText: "",
      definitionText: "普通设定",
      definitionPayload: withCard ? { stageCardSet: cardSet, userCallName: "长".repeat(80) } : {},
      state: {}, stateVersion: 1,
    },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    pendingMessages: [], taskBrief: null, continuation: null, autonomy: null, outfitBrief: null,
    segmentHalt: null, dialogueMode: mode, replyChannel: channel, storyContinue: mode === "story",
    dialoguePreset: resolveEffectiveRolePreset(preset),
  });
  const scene = build("story", "scene");
  assert.match(scene.turnRequired ?? "", /卡核称呼 长+，当地时间 20:05/u);
  assert.doesNotMatch(scene.stablePrefix ?? "", /20:05/u);
  assert.match(scene.sessionStable ?? "", /作者笔调独白三拍[\s\S]*作者分类一[\s\S]*原样例甲[\s\S]*作者分类二[\s\S]*原样例乙/u);
  assert.match(scene.sessionStable ?? "", /作者的叙事风格与示例节拍/u);
  assert.doesNotMatch(scene.sessionStable ?? "", /几段自然连贯/u);
  assert.doesNotMatch(JSON.stringify(scene), /仅作者可见的手记|未激活阶段/u);
  assert.equal(scene.requiredFooter?.split("\n")[1]?.length, 400);
  const phone = build("chat", "phone");
  assert.match(phone.sessionStable ?? "", /手机只称名字/u);
  assert.doesNotMatch(JSON.stringify(phone), /现场扩展写法|作者笔调|原样例|仅作者可见/u);

  for (const mode of ["chat", "story"] as const) {
    const instruction = [];
    for (const pace of ["auto", "concise", "balanced", "rich"] as const) {
      preset.replyPacing = pace;
      instruction.push(build(mode, "scene", false).sessionStable);
    }
    assert.equal(new Set(instruction).size, 4);
  }
  preset.guardrailRules.antiRepetition = false;
  let disabled = build("story", "scene");
  assert.doesNotMatch(JSON.stringify(disabled), /鲜活表达|招牌动作|避免复述旧段/u);
  preset.guardrailsEnabled = false;
  preset.builtinGroups.present_and_spatial.enabled = true;
  disabled = build("story", "scene");
  assert.doesNotMatch(JSON.stringify(disabled), /空间与物理连续性|场景一致性约束|避免复述旧段|着装暴露与阶段边界/u);
});


test("未知的既有事实与现场即兴分开，角色心理与动作节拍受独立守则控制", () => {
  const builder = createPromptBuilder({
    now: () => new Date("2026-12-08T12:05:00Z"), timeZone: "Asia/Shanghai",
  });
  const preset = createDefaultRoleDialoguePresetConfig();
  const build = (replyChannel: "scene" | "phone") => builder.buildSystemPrompt({
    roleContext: {
      builtinKey: null, isBuiltin: false, displayName: "阿澄", bioText: "",
      definitionText: "写作风格：对白和动作按作者指定的格式组织。",
      definitionPayload: {}, state: {}, stateVersion: 1,
    },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    pendingMessages: [], taskBrief: null, continuation: null, autonomy: null, outfitBrief: null,
    segmentHalt: null, dialogueMode: "chat", replyChannel,
    dialoguePreset: resolveEffectiveRolePreset(preset),
    inlinePerformance: { sprites: [{ assetId: "pose", displayName: "差分" }], voiceEmotion: true },
  });

  const scene = build("scene");
  assert.match(scene.stablePrefix ?? "", /按作者指定的格式组织/);
  assert.match(scene.sessionStable ?? "", /可核实.*依据当前角色实际见闻.*承认不清楚/u);
  assert.match(scene.sessionStable ?? "", /可以即兴描写此刻发生的新动作.*早已知道/u);
  assert.match(scene.sessionStable ?? "", /他人内心由本人表达.*推测保持为推测/u);
  assert.match(scene.sessionStable ?? "", /已有的位置、接触或姿态可自然持续.*切换差分/u);
  assert.match(scene.sessionStable ?? "", /日常问答和小决定可以只写台词.*作者明确要求/u);
  assert.match(scene.sessionStable ?? "", /需要表现语气变化时在对应台词前/u);
  const factGuard = /谁做的、谁亲眼见到、谁只提议过.*事实归属仍和原话一致.*没看到的结果、别人的私下交流，留着问本人/u;
  assert.match(scene.requiredFooter ?? "", factGuard);

  const phone = build("phone");
  assert.match(phone.sessionStable ?? "", /反全知与信息差.*实际见闻/u);
  assert.match(phone.requiredFooter ?? "", factGuard);
  assert.equal(phone.remindWhenWorldbookAbsent, true);
  assert.doesNotMatch(phone.sessionStable ?? "", /voice=|nd:sprite/u);
  preset.guardrailRules.antiOmniscience = false;
  for (const channel of ["scene", "phone"] as const) {
    const prompt = build(channel);
    assert.doesNotMatch(JSON.stringify(prompt), /可核实|自然发问或核实|他人内心由本人表达|谁亲眼见到|事实归属|留着问本人/u);
    assert.equal(prompt.remindWhenWorldbookAbsent, undefined);
    assert.match(prompt.sessionStable ?? "", /日常问答和小决定可以只写台词/u);
  }
  preset.guardrailRules.antiOmniscience = true;
  preset.guardrailRules.antiRepetition = false;
  assert.doesNotMatch(build("scene").sessionStable ?? "", /反复描写|日常问答和小决定/u);
  assert.match(build("scene").requiredFooter ?? "", factGuard);

  preset.guardrailRules.antiRepetition = true;
  preset.guardrailsEnabled = false;
  preset.builtinGroups.present_and_spatial.enabled = true;
  for (const channel of ["scene", "phone"] as const) {
    assert.doesNotMatch(JSON.stringify(build(channel)), /场景一致性约束|反全知|鲜活表达|可核实|自然发问或核实|谁亲眼见到|事实归属|留着问本人|日常问答和小决定/u);
  }
});

test("采样兼容报告与真实出站序列化严格一致，显式披露省略、限幅与档位重映射", () => {
  const baseReq = (modelName: string, sampling: NonNullable<ModelRequest["sampling"]>): ModelRequest => ({
    modelName,
    resourceId: "res",
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    sampling,
    maxOutputTokens: 4096,
  });

  // Claude Opus 4.7 adaptiveThinking: off/default 固定采样并明确报告省略原因
  const claudeOff = inspectSamplingCompatibility(
    "anthropic-messages",
    baseReq("claude-opus-4-7", { temperature: 0.7, topP: 0.8, reasoningEffort: "off" }),
  );
  assert.deepEqual(claudeOff.applied, {});
  assert.ok(claudeOff.omitted.some(o => o.field === "temperature" && o.reason === "ADAPTIVE_THINKING_FIXED_SAMPLING"));
  assert.ok(claudeOff.omitted.some(o => o.field === "reasoningEffort" && o.reason === "ADAPTIVE_THINKING_NO_OFF_SWITCH"));

  // DeepSeek V4 Pro medium 重映射到 high 并省略采样
  const ds = inspectSamplingCompatibility(
    "openai-chat",
    baseReq("deepseek-v4-pro", { temperature: 0.7, reasoningEffort: "medium" }),
    "deepseek",
  );
  assert.equal(ds.applied.reasoning_effort, "high");
  assert.ok(ds.adjusted.some(a => a.field === "reasoningEffort" && a.from === "medium" && a.to === "high"));
  assert.ok(ds.omitted.some(o => o.field === "temperature"));

  // GPT-5.2 off 在 Responses 放行采样、在 Chat 省略采样，报告均准确匹配
  const gptResp = inspectSamplingCompatibility(
    "openai-responses",
    baseReq("gpt-5.2", { temperature: 0.7, topP: 0.8, reasoningEffort: "off" }),
  );
  assert.equal(gptResp.applied.temperature, 0.7);
  assert.deepEqual(gptResp.applied.reasoning, { effort: "none" });
  const gptChat = inspectSamplingCompatibility(
    "openai-chat",
    baseReq("gpt-5.2", { temperature: 0.7, reasoningEffort: "off" }),
  );
  assert.equal(gptChat.applied.temperature, undefined);
  assert.ok(gptChat.omitted.some(o => o.field === "temperature"));

  // Gemini 3.8 Flash 固定采样、Gemini 3 Pro medium -> LOW
  const g38 = inspectSamplingCompatibility(
    "google-gemini",
    baseReq("gemini-3.8-flash", { temperature: 0.7, reasoningEffort: "low" }),
  );
  assert.deepEqual(g38.applied, { thinkingConfig: { thinkingLevel: "LOW" } });
  assert.ok(g38.omitted.some(o => o.field === "temperature" && o.reason === "GEMINI_FIXED_SAMPLING_MODEL"));
  const g3p = inspectSamplingCompatibility(
    "google-gemini",
    baseReq("gemini-3-pro", { reasoningEffort: "medium" }),
  );
  assert.ok(g3p.adjusted.some(a => a.field === "reasoningEffort" && a.to === "LOW"));

  // P2-2：仅支持开关的厂商（如 deepseek-chat / mimo）将 medium 折叠为 enabled 时须显式披露，但原生档位模型（deepseek-v4-pro low/high）不得误报折叠
  const dsToggle = inspectSamplingCompatibility(
    "openai-chat",
    baseReq("deepseek-chat", { temperature: 0.7, reasoningEffort: "medium" }),
    "deepseek",
  );
  assert.deepEqual(dsToggle.applied.thinking, { type: "enabled" });
  assert.ok(dsToggle.adjusted.some(a => a.field === "reasoningEffort" && a.from === "medium" && a.to === "enabled" && a.reason === "PROVIDER_EFFORT_COLLAPSED_TO_TOGGLE"));
  for (const nativeEffort of ["low", "high"] as const) {
    const dsNative = inspectSamplingCompatibility(
      "openai-chat",
      baseReq("deepseek-v4-pro", { reasoningEffort: nativeEffort }),
      "deepseek",
    );
    assert.equal(dsNative.applied.reasoning_effort, nativeEffort);
    assert.ok(!dsNative.adjusted.some(a => a.reason === "PROVIDER_EFFORT_COLLAPSED_TO_TOGGLE"), nativeEffort);
  }
});
