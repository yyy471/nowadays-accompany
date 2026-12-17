import assert from "node:assert/strict";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { ContextAssembler } from "../../src/application/conversation/roleplay/context/context-assembler.js";
import { addInteractionHints } from "../../src/application/conversation/roleplay/context/evidence.js";
import { ContextDraft } from "../../src/application/conversation/roleplay/context/provider.js";
import { budgetBlock, messageBlock, projectRecallEvidence } from "../../src/application/conversation/roleplay/context/prompt-budget.js";
import { messageSource, PromptSources, roomSource, type PromptBudgetReport } from "../../src/domain/prompt-budget.js";
import { AppError } from "../../src/domain/errors.js";
import type { ModelMessage, ModelProtocol } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";

const baseUrl = "https://offline.invalid/v1";
const current: ModelMessage = { role: "user", content: "眼前请求", source: { currentUserRequest: true, messageId: "now" } };
function select(draft: ContextDraft, messages: ModelMessage[], limit = 8192, protocol: ModelProtocol = "openai-chat") {
  return selectAgentContext({
    request: { modelName: "offline", system: "", messages, tools: [] },
    prompt: { ...new ContextAssembler().assemble(draft.blocks), sessionReductions: draft.reductions },
    maxInputTokens: limit, maxOutputTokens: 256, protocol, baseUrl, resuming: false, evidenceQuery: "",
  });
}

test("无关注线不占预算，预算不足时只丢弃软提示，回执不记录未投递的关注线", () => {
  const draft = new ContextDraft();
  addInteractionHints({}, draft);
  assert.equal(draft.blocks.length, 0);
  draft.add("stablePrefix", "identity", "作者卡", "守夜人");
  const base = select(draft, [current]);
  addInteractionHints({ characterThreads: ["合唱谱".repeat(55)], learnedPreferences: ["偏爱红茶".repeat(40)] }, draft);
  assert.deepEqual(draft.blocks.slice(1).map(b => budgetBlock(b).layer), ["tail", "tail"]);
  const limited = select(draft, [current], base.budgetUsed + 256 + 10);
  for (const id of ["memory.thread.0", "memory.preference.0"]) {
    assert.ok(limited.promptBudgetReport.omittedBlocks.includes(id));
    assert.ok(!limited.promptBudgetReport.retainedBlocks.includes(id));
  }
  assert.equal(limited.system, base.system);
  assert.equal(limited.turnContext, base.turnContext);
  assert.deepEqual(limited.messages, base.messages);
});

test("按职责合并规则，保留必需权限，同文异源和部分重叠的证据不能整块误删", () => {
  const draft = new ContextDraft();
  draft.add("stablePrefix", "identity", "身份", "守夜人");
  draft.add("sessionStable", "verbose", "接话", "应当耐心等候同伴亲自做决定。", 1, { sourceKey: "rule:agency" });
  draft.add("sessionStable", "short", "接话", "由同伴决定。", 1, { sourceKey: "rule:agency" });
  draft.add("cycleStable", "summary", "周期", "上回已经落锁");
  draft.add("optional", "advice", "建议", "等待", 30, { sourceKey: "rule:agency" });
  draft.add("optional", "same", "同源", "重复引用", 1, { evidenceIds: [messageSource("old")] });
  draft.add("optional", "partial", "补充", "另有第二位见证人", 0, { evidenceIds: [messageSource("old"), roomSource("old")] });
  assert.deepEqual(draft.blocks.slice(0, 5).map(b => budgetBlock(b).layer), ["core", "session", "session", "cycle", "tail"]);
  const history: ModelMessage = { role: "user", content: "同一句话", source: { messageId: "old" } };
  assert.equal(messageBlock({ messages: [history], index: 0, active: false, required: false }).layer, "history");
  const result = select(draft, [history, { ...history, source: { messageId: "other" } },
    { ...history, source: { messageId: "old", ephemeralEvidence: true } }, current]);
  assert.equal(result.messages.filter(m => m.content === history.content).length, 2);
  assert.match(result.system, /守夜人.*由同伴决定。.*上回已经落锁/su);
  assert.doesNotMatch(result.system, /耐心等候/u);
  assert.match(result.turnContext!, /另有第二位见证人/u);
  assert.doesNotMatch(result.turnContext!, /重复引用|等待/u);
  const report = result.promptBudgetReport;
  assert.deepEqual(new Set(report.duplicateSources), new Set(["rule:agency", messageSource("old")]));
  for (const id of ["verbose", "advice", "same", "tail.message.2"]) assert.ok(report.omittedBlocks.includes(id), id);
  assert.ok(report.retainedBlocks.includes("short"));
  assert.equal(report.used, result.budgetUsed);
  assert.equal(report.limit, result.budgetLimit);
  assert.doesNotMatch(JSON.stringify(result), /promptBudgetReport|duplicateSources/u);
  assert.doesNotMatch(JSON.stringify(report), /守夜人|同一句话/u);
});

test("尝试装入回执不会提前扣掉来源，保留分页新内容和渠道，不修改原始回执", () => {
  const sources = new PromptSources();
  const original = { entry: { kind: "message", id: "m", channel: "phone", content: "当时在海边。" } };
  const empty = { messages: [], corrections: [] };
  const first = projectRecallEvidence(sources, original, empty);
  assert.equal(sources.has(messageSource("m")), false);
  assert.deepEqual(first.result, original);
  first.commit();
  const next = projectRecallEvidence(sources, original, empty);
  assert.deepEqual(next.result.entry, { kind: "message", id: "m", channel: "phone", alreadyAvailable: true });
  assert.equal(sources.duplicates.size, 0);
  next.commit();
  assert.deepEqual([...sources.duplicates], [messageSource("m")]);
  assert.equal(original.entry.content, "当时在海边。");
  assert.equal(sources.has(roomSource("m")), false);
  const pages = new PromptSources();
  projectRecallEvidence(pages, { entries: [{ id: "m", snippet: "在海边" }] }, empty).commit();
  projectRecallEvidence(pages, { entry: { id: "m", content: "当时" }, nextOffset: 2 }, empty).commit();
  projectRecallEvidence(pages, { nearby: [{ id: "m", content: "当时在海", truncated: true }] }, empty).commit();
  assert.equal(pages.has(messageSource("m")), false);
  assert.deepEqual(projectRecallEvidence(pages, original, empty).result, original);
});

test("主动读取优先于同一记忆的自动召回，入选的回执和送达凭证各留一份", () => {
  const draft = new ContextDraft();
  const recall = { type: "event" as const, id: "e" };
  draft.add("stablePrefix", "identity", "身份", "值班员");
  draft.add("optional", "memory.heading", "概况", "自动召回标题", 0, { recallPart: "heading" });
  draft.add("optional", "memory.brief.0", "记忆", "灯下的倒影", 0, { recall });
  draft.add("optional", "memory.footer", "提示", "空标题和尾注不得残留", 0, { recallPart: "footer" });
  const result = select(draft, [current,
    { role: "assistant", content: "", toolCalls: [{ callId: "query", name: "memory_query", arguments: { action: "event" } }] },
    { role: "tool", toolName: "memory_query", toolCallId: "query", source: { internalStepKey: "step", memoryReads: [recall] },
      content: JSON.stringify({ status: "success", result: { action: "event", eventId: "e", summary: "灯下的倒影" } }) },
  ]);
  assert.equal(serializeModelRequest("openai-chat", baseUrl, result).split("灯下的倒影").length, 2);
  assert.deepEqual(result.memoryReads, [recall]);
  assert.deepEqual(result.promptBudgetReport.duplicateSources, ["memory:event:e"]);
  assert.doesNotMatch(result.turnContext ?? "", /自动召回标题|空标题/u);
});

test("必需块超限提供可核对的报告，缩减目标撞上完整作者示例时仍禁止截断", () => {
  const draft = new ContextDraft();
  const identity = "在电台值夜班。" + "身份约束".repeat(900);
  const example = "“潮声很近。”".repeat(150);
  draft.add("stablePrefix", "identity", "身份", identity);
  draft.add("sessionStable", "author", "作者原文", example, 0, { protectedExamples: 1, reductionPolicy: "never" });
  draft.reductions.push({ full: example, compact: "" });
  draft.add("optional", "optional", "临时建议", "不必重复");
  const full = select(draft, [current], 32000);
  assert.ok(full.system.includes(identity) && full.system.includes(example));
  assert.throws(() => select(draft, [current], full.budgetUsed - 21), error => {
    assert.ok(error instanceof AppError && error.code === "MODEL_CONTEXT_EXCEEDED");
    const { promptBudgetReport: report } = error.details as { promptBudgetReport: PromptBudgetReport };
    assert.ok(report.used > report.limit);
    assert.equal(report.protectedExamples, 1);
    assert.ok(report.retainedBlocks.includes("identity") && report.retainedBlocks.includes("author"));
    assert.ok(report.omittedBlocks.includes("optional"));
    assert.doesNotMatch(JSON.stringify(error.details), /潮声很近|身份约束/u);
    return true;
  });
});

test("四协议预算压力下工具调用与两个结果同组，不能挤掉本轮用户输入或孤立工具回执", () => {
  const draft = new ContextDraft();
  draft.add("stablePrefix", "identity", "身份", "值班员");
  const messages: ModelMessage[] = [
    { role: "user", content: "旧历史".repeat(5000), source: { messageId: "prior" } }, current,
    { role: "assistant", content: "", toolCalls: ["a", "b"].map(callId => ({ name: "lookup", callId, arguments: {} })) },
    ...["a", "b"].map(id => ({ role: "tool" as const, toolCallId: id, toolName: "lookup",
      content: JSON.stringify({ status: "success", result: "稿".repeat(8300) }), source: { internalStepKey: "step-" + id } })),
  ];
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"] as const) {
    const result = select(draft, messages, 2048, protocol);
    assert.deepEqual(result.messages.slice(-4).map(m => m.role), ["user", "assistant", "tool", "tool"]);
    assert.deepEqual(result.messages.flatMap(m => m.role === "tool" ? [m.toolCallId] : []), ["a", "b"]);
    assert.equal(result.promptBudgetReport.retainedBlocks.filter(id => id.startsWith("tools.group.")).length, 1);
    const wire = serializeModelRequest(protocol, baseUrl, result);
    assert.match(wire, /眼前请求/u);
    assert.doesNotMatch(wire, /稿{8300}/u);
    assert.ok(result.promptBudgetReport.used <= result.promptBudgetReport.limit);
  }
  assert.ok(messages[3]!.content.includes("稿".repeat(8300)));
});
