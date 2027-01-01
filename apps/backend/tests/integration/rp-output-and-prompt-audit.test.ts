import assert from "node:assert/strict";
import test from "node:test";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";
import { createFixture, seedEvent, withStorage } from "../fixtures/conversation-fixture.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { selectAgentContext, type AgentSystemPrompt } from "../../src/application/conversation/agent-context.js";
import { compareWirePrefixes, estimateTextTokens, estimateWireRequestTokens } from "../../src/application/conversation/context-budget.js";
import type { RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { planSceneOutput, SceneOutputDraft } from "../../src/application/conversation/roleplay/scene-output.js";
import { turnSources } from "../../src/application/conversation/roleplay/scene-extraction/prompt.js";
import { defaultStageCardDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import type { ConversationMessageView, RpOutputMode } from "../../src/domain/conversation.js";
import type { ModelProtocol } from "../../src/domain/model.js";
import { messageSource } from "../../src/domain/prompt-budget.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";

const nowIso = "2026-12-15T10:05:00.000Z";
const builder = createPromptBuilder({ now: () => new Date(nowIso), timeZone: "Asia/Shanghai" });
const preset = resolveEffectiveRolePreset(defaultStageCardDialoguePresetConfig());
const baseUrl = "https://offline.invalid/v1";
const models = { "openai-chat": "gpt-4o", "openai-responses": "gpt-4o",
  "anthropic-messages": "claude-3-5-sonnet", "google-gemini": "gemini-2.5-flash" };
const protocols = Object.keys(models) as ModelProtocol[];
const tool = { name: "history_lookup", description: "按编号查回原文", inputSchema: { type: "object", properties: {} } };
const author = ["“潮头一寸。灯，低些。”", "她把纸翻到背面。“多余的字，让海自己补。”"];
const role = {
  displayName: "泊舟", isBuiltin: false, builtinKey: null, bioText: "", definitionText: "",
  definitionPayload: { stageCardSet: { spec: STAGE_CARD_BUNDLE_SPEC, name: "泊舟", defaultStageId: "a", greetings: [],
    stages: [
      { stageId: "a", order: 1, title: "值守", profile: "见习灯塔员。只负责报潮。", style: "一长一短，照潮汐断句。",
        phoneVoiceHint: "短信称对方为船长。",
        examples: author.map((assistant, i) => ({ user: "问潮" + i, assistant })),
        transitions: [{ toStageId: "b", trigger: "亲手交还铜钥匙" }] },
      { stageId: "b", order: 2, title: "未来章名", profile: "秘密继任者。", examples: [{ user: "机密", assistant: "未来对白" }], transitions: [] },
    ] } },
  state: { mood: "灯下犹疑" }, stateVersion: 1,
};
const original = "铜钥匙装在我的左袋。";
function history(n: number, content: string): ConversationMessageView {
  return { messageId: "m" + n, windowId: "w", sequence: n, channel: "scene", createdAt: nowIso,
    content, sender: n % 2 ? "user" : "assistant", status: n % 2 ? "received" : "completed" };
}
const pending = [history(101, "后来有进展了吗？")];
function prompt(mode: RpOutputMode, overrides: Partial<RoleplayPromptInput> = {}) {
  const scene = createEmptyWindowSceneState("chat");
  scene.timeAndScene.location = "石塔内侧";
  return builder.buildSystemPrompt({
    roleContext: role, pendingMessages: pending, dialogueMode: "chat", dialoguePreset: preset,
    replyChannel: "scene", sceneOutputMode: mode, nowIso, sceneLedger: { enabled: true, state: scene },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    taskBrief: null, continuation: null, autonomy: null, segmentHalt: null, allowContinuityRecord: true,
    outfitBrief: { current: null, items: [{ outfitId: "coat", name: "大衣", sprites: [] }] },
    inlinePerformance: { sprites: [{ assetId: "light", displayName: "望海" }], voiceEmotion: true },
    windowContextState: { windowId: "w", roleId: "r", summaryVersion: 2, summaryText: "昨日已经点灯。",
      coveredUntilSequence: 9, historyLeftSequence: 10, cycleStartSequence: 10, updatedAt: nowIso },
    ...overrides,
  });
}
const book = { revision: 1, bookId: "tower", entryId: "door", title: "塔门", content: "塔门只在退潮时开启。", messageIds: ["m101"] };

function measure(protocol: ModelProtocol, built: AgentSystemPrompt, recent = [history(99, original)], limit = 32000) {
  const modelName = models[protocol];
  const result = selectAgentContext({ protocol, baseUrl, prompt: built,
    request: { modelName, system: "", tools: [tool], messages: builder.buildMessages(recent, pending) },
    maxInputTokens: limit, maxOutputTokens: 1024, resuming: false, evidenceQuery: "" });
  const wire = serializeModelRequest(protocol, baseUrl, result);
  const blocks = built.contextBlocks!.filter(b => ["scene.schema", "stage.proposal", "performance.tags", "performance.place"].includes(b.id));
  const instructions = blocks.map(b => b.content).join("\n");
  const cost = {
    instructions: estimateTextTokens(instructions, protocol, modelName),
    system: estimateTextTokens(result.system, protocol, modelName),
    wire: estimateWireRequestTokens(wire, protocol, modelName),
    breakpoints: wire.match(/"cache_control"/gu)?.length ?? 0,
  };
  assert.equal(result.promptBudgetReport.used, cost.wire);
  assert.ok(cost.wire <= limit);
  return { result, wire, cost };
}

test("强风格卡按实际协议计量，辅助与延后只保留轻量信号和必要工具，影子模式保持内联", t => {
  for (const protocol of protocols) {
    const inline = measure(protocol, prompt("inline"));
    const light = measure(protocol, prompt("assisted"));
    assert.equal(measure(protocol, prompt("shadow")).wire, inline.wire);
    assert.equal(measure(protocol, prompt("deferred")).wire, light.wire);
    assert.deepEqual(light.result.tools, inline.result.tools);
    assert.deepEqual(light.result.messages, inline.result.messages);
    assert.match(inline.wire, /upsertPresent/u);
    assert.doesNotMatch(light.wire, /upsertPresent|正文结束后附增量|nd-continuity|未来章名|秘密继任者|未来对白/u);
    for (const item of ["nd:sprite", "nd:voice", "nd:outfit", "nd:place", "stageProposal", "亲手交还铜钥匙",
      "见习灯塔员", "石塔内侧", "按编号查回原文", ...author]) assert.ok(light.wire.includes(item), item);
    assert.equal(light.cost.breakpoints, protocol === "anthropic-messages" ? 4 : 0);
    assert.equal(light.cost.breakpoints, inline.cost.breakpoints);
    // 在协议请求中核对保留下来的事实边界。上游只生成一份时，不再要求预算器丢弃第二份。
    assert.equal(light.result.promptBudgetReport.duplicateSources.includes("rule:causality"), false);
    assert.equal(light.wire.match(/承诺不等于履行/gu)?.length, 1);
    assert.match(light.wire, /旧事以本人见闻和确证为准.*跳时则留白/u);
    assert.ok(light.cost.instructions < inline.cost.instructions * 0.4);
    assert.ok(light.cost.wire < inline.cost.wire);
    t.diagnostic(JSON.stringify({ protocol, inline: inline.cost, assistedAndDeferred: light.cost }));
  }
});

test("业务库原件只有在听众可见且摘要就是原话时才等价，独立经历概况不被吞掉", async () => {
  const fixture = createFixture([]);
  try {
    const event = seedEvent(fixture, { content: original, title: "铜钥匙", summary: original, occurredAt: nowIso });
    const resolve = (snippet: string) => withStorage(fixture, ({ business }) => {
      const resolver = new ExperienceResolver(business.db, fixture.roleId, directAudience(fixture.roleId, fixture.windowId, "scene"));
      return resolver.prompt({ briefs: [{ id: event.eventId, type: "event", title: "铜钥匙", snippet }] }, nowIso);
    });
    const recent = [{ ...history(99, original), messageId: event.messageId, windowId: fixture.windowId }];
    const same = measure("openai-chat", prompt("assisted", resolve(original)), recent);
    assert.equal(same.wire.split(original).length, 2);
    assert.ok(same.result.promptBudgetReport.duplicateSources.includes(messageSource(event.messageId)));
    assert.deepEqual(same.result.memoryReads, []);
    const distinct = measure("openai-chat", prompt("assisted", resolve("保管时心里忐忑。")), recent);
    assert.match(distinct.wire, /保管时心里忐忑/u);
    assert.ok(distinct.result.memoryReads.some(read => read.id === event.eventId));
  } finally {
    await fixture.close();
  }
});

test("无授权或有自定义字段、捕获时完整回退，纯正文须双重显式选择，保留 32 条边界和长文原件", () => {
  const draft = new SceneOutputDraft(planSceneOutput({
    execution: { roleId: "r", windowId: "w", executionId: "e", triggerType: "user_message", triggerMessageId: "m101",
      status: "running", stateVersionLoaded: 0, stateVersionCommitted: null, decisionRound: null,
      createdAt: nowIso, updatedAt: nowIso, dialoguePresetVersion: preset.version },
    scene: { version: 1, stageEntryId: "first" }, definitionRevision: 1, nowIso, pendingMessages: pending,
    replyChannel: "scene", adminSeat: false, preset, resume: false, saved: undefined, resolve: () => null,
  }));
  assert.equal(draft.mode, "inline");
  assert.match(prompt(draft.mode).sessionStable!, /upsertPresent/u);
  assert.match(prompt("prose_experiment").sessionStable!, /upsertPresent/u);
  const prose = measure("openai-chat", prompt("prose_experiment", { comparisonEvaluation: true }));
  assert.doesNotMatch(prose.wire, /nd:|nd-continuity|stageProposal|upsertPresent/u);
  const item = { id: "item", title: "海图", text: "原图编号", showInDialogue: false };
  const custom = { ...preset, customSceneItems: [{ ...item, customSchema: { key: "chart", valueKind: "text" as const } }] };
  const capture = { ...preset, tagCaptureItems: [{ ...item, captureTags: { open: "<chart>", close: "</chart>" } }] };
  for (const dialoguePreset of [custom, capture]) {
    for (const mode of ["assisted", "deferred", "prose_experiment"] as const) {
      const built = prompt(mode, { dialoguePreset, comparisonEvaluation: true });
      assert.match(built.sessionStable!, /upsertPresent/u);
      assert.match(built.sessionStable!, dialoguePreset === custom ? /chart/u : /<chart>.*<\/chart>/u);
    }
  }
  const materials = { preset, roleName: "泊舟", scene: createEmptyWindowSceneState("chat"), reply: "答", userLines: ["原文"] };
  assert.ok(turnSources({ ...materials, userLines: Array(32).fill("句") }));
  assert.ok(turnSources({ ...materials, userLines: ["甲".repeat(8191)] }));
  assert.equal(turnSources({ ...materials, userLines: Array(33).fill("句") }), null);
  assert.equal(turnSources({ ...materials, userLines: ["甲".repeat(8192)] })?.get("U1")?.length, 8192);
  for (const p of [custom, capture]) assert.equal(turnSources({ ...materials, preset: p }), null);
});

test("卡核、作者示例、预设和自定义协议中的时钟跨日只改变动态尾部", () => {
  const roleContext = structuredClone(role);
  const stage = roleContext.definitionPayload.stageCardSet.stages[0]!;
  stage.profile += "值守日期{{today}}";
  stage.examples[1]!.assistant += "报时{{time}}";
  stage.phoneVoiceHint = "短信落款{{weekday}}";
  const dialoguePreset = { ...preset,
    promptItems: [{ id: "clock", title: "时钟", text: "日历{{date}}", channelScope: "all" as const }],
    customSceneItems: [{ id: "tide", title: "退潮", text: "核对{{time}}", showInDialogue: false,
      customSchema: { key: "tide", valueKind: "text" as const } }],
  };
  for (const replyChannel of ["scene", "phone"] as const) {
    const build = (time: string) => prompt("assisted", { roleContext, dialoguePreset, replyChannel, nowIso: time });
    const first = build(nowIso);
    const second = build("2026-12-16T02:08:00.000Z");
    for (const key of ["stablePrefix", "sessionStable", "cycleStable"] as const) {
      assert.equal(first[key], second[key]);
      assert.doesNotMatch(first[key] ?? "", /18:05|2026-12-15|周二|\{\{(?:time|weekday|date|today)\}\}/u);
    }
    assert.match(first.turnRequired!, /值守日期2026-12-15/u);
    assert.match(second.turnRequired!, /日历2026-12-16/u);
    if (replyChannel === "phone") {
      assert.match(second.turnRequired!, /短信落款周三/u);
      assert.doesNotMatch(second.turnRequired!, /报时|upsertPresent/u);
    } else {
      assert.match(first.turnRequired!, /报时18:05.*核对18:05/su);
      assert.match(second.turnRequired!, /报时10:08.*核对10:08/su);
      assert.equal(measure("openai-responses", second).result.promptBudgetReport.protectedExamples, 2);
    }
  }
});

test("四协议长历史与动态世界书竞争时完整保留当前阶段，必需内容超限给出明确错误", () => {
  const recent = Array.from({ length: 90 }, (_, i) => history(i + 10, "旧事" + i + "。" + "潮".repeat(360)));
  const built = prompt("deferred");
  const pressured = { ...built, worldbook: [{ ...book, content: "潮汐表".repeat(1000) }] };
  for (const protocol of protocols) {
    const limit = measure(protocol, built, []).cost.wire + 850;
    const { result, wire } = measure(protocol, pressured, recent, limit);
    assert.equal(result.promptBudgetReport.protectedExamples, author.length);
    assert.ok(result.promptBudgetReport.omittedBlocks.some(id => id.startsWith("history.message.")));
    assert.ok(result.promptBudgetReport.omittedBlocks.includes("worldbook.auto.0"));
    assert.match(wire, /见习灯塔员/u);
    assert.match(wire, /后来有进展了吗/u);
    for (const line of author) assert.equal(wire.split(line).length, 2);
    assert.doesNotMatch(wire, /未来章名|秘密继任者|未来对白/u);
    assert.throws(() => measure(protocol, pressured, recent, 160), { code: "MODEL_CONTEXT_EXCEEDED" });
  }
  assert.ok(recent[0]!.content.endsWith("潮".repeat(360)));
});

test("原文、阶段交接和召回按来源只投递一次，跨时间、场景和世界书变动保持四协议历史前缀", () => {
  const evidenceId = messageSource("m99");
  const variant = (second: boolean) => {
    const built = prompt("assisted", {
      stageJustChanged: true, stageHandoff: { sources: [original, "新交接的独立原话。"], messageIds: ["m99", "m6"] },
      recallBriefs: [{ type: "event", id: "same", title: "重引", snippet: original, evidenceIds: [evidenceId] }],
      memoryFacts: [second ? "改过的短期记忆" : "本轮短期记忆"],
      nowIso: second ? "2026-12-15T11:06:00.000Z" : nowIso,
      roleContext: { ...role, state: { mood: second ? "已经放心" : "灯下犹疑" } },
    });
    const match = { ...book, content: second ? "塔门关闭。" : book.content };
    return { ...built, worldbook: [match, match] };
  };
  for (const protocol of protocols) {
    const a = measure(protocol, variant(false));
    const b = measure(protocol, variant(true));
    assert.deepEqual(a.result.systemBlocks, b.result.systemBlocks);
    assert.doesNotMatch(a.result.system, /2026-12-15|18:05|灯下犹疑|短期记忆|塔门|新交接/u);
    assert.match(a.result.turnContext!, /18:05/u);
    assert.match(b.result.turnContext!, /19:06/u);
    assert.match(a.wire, /新交接的独立原话/u);
    assert.equal(a.wire.split(original).length, 2);
    assert.equal(a.wire.split(book.content).length, 2);
    const report = a.result.promptBudgetReport;
    assert.ok(report.duplicateSources.includes(evidenceId));
    assert.ok(report.duplicateSources.some(k => k.startsWith("worldbook:")));
    assert.deepEqual(a.result.memoryReads, []);
    assert.doesNotMatch(a.wire, /自动召回的相关长期记忆概况|重引|duplicateSources/u);
    assert.ok(compareWirePrefixes(a.wire, b.wire).commonPrefixLength >= a.wire.indexOf(original) + original.length, protocol);
  }
});

test("简略卡保留表达依据，手机、独处与角色互聊不注入现场协议，群聊受话人与接续放在尾部", () => {
  for (const definitionText of ["木工。", "在海边修船，答话慢，总是先听潮声。"]) {
    const simple = prompt("inline", { roleContext: { ...role, definitionText, definitionPayload: {} }, dialoguePreset: null, sceneLedger: null });
    assert.ok(simple.stablePrefix!.includes(definitionText));
    assert.match(simple.requiredFooter!, /眼下的小偏好/u);
  }
  const phone = prompt("deferred", { replyChannel: "phone" });
  assert.match(phone.sessionStable!, /短信称对方为船长/u);
  const solo = prompt("assisted", { autonomy: { intent: "整理桌面", resumed: false } });
  const exchange = prompt("assisted", { tools: [{ ...tool, name: "role_chat_reply", source: "autonomy",
    async execute() { throw new Error("UNEXPECTED_TOOL"); } }] });
  for (const built of [phone, solo, exchange]) {
    const text = measure("openai-chat", built).wire;
    assert.doesNotMatch(text, /nd:|upsertPresent|stageProposal|潮头一寸|石塔内侧|秘密继任者/u);
    assert.ok(text.includes("见习灯塔员"));
  }
  const room = { cast: ["本席泊舟，受话人柳青。"], replyHint: "接续柳青问潮的发言。", suggestion: "临时建议先停一拍" };
  const group = prompt("inline", { groupChat: true, room });
  const { result, wire } = measure("anthropic-messages", group);
  assert.doesNotMatch(result.system, /柳青|临时建议/u);
  assert.match(result.turnContext!, /受话人柳青.*接续柳青.*临时建议/su);
  assert.doesNotMatch(wire, /stageProposal|秘密继任者|未来章名/u);
  const tight = prompt("inline", { groupChat: true, room: { ...room, suggestion: "闲话".repeat(4000) } });
  const limited = measure("anthropic-messages", tight, [], result.budgetUsed).result;
  assert.ok(limited.promptBudgetReport.omittedBlocks.includes("group.direction"));
  assert.match(limited.turnContext!, /受话人柳青.*接续柳青/su);
});
