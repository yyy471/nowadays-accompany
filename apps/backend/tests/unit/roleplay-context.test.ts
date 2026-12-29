import assert from "node:assert/strict";
import test from "node:test";
import { selectAgentContext, type AgentSystemPrompt } from "../../src/application/conversation/agent-context.js";
import { appendTurnBlock, ContextAssembler } from "../../src/application/conversation/roleplay/context/context-assembler.js";
import type { ContextBlock } from "../../src/application/conversation/roleplay/context/context-block.js";
import type { RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { XIA_CHENG_BUILTIN_KEY } from "../../src/domain/admin-seat.js";
import type { ConversationTool } from "../../src/domain/conversation.js";
import type { ModelProtocol } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocols.js";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";

const assembler = new ContextAssembler();
const baseUrl = "https://offline.invalid/v1";
const reserve = 100;
const protocols: ModelProtocol[] = ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"];
function block(layer: ContextBlock["layer"], id: string, content: string, priority = 0): ContextBlock {
  return { layer, id, content, priority, required: layer !== "optional", source: "offline-source", reason: "本地测试元数据" };
}
function select(prompt: AgentSystemPrompt, maxInputChars = 48_000, protocol: ModelProtocol = "openai-chat") {
  return selectAgentContext({
    prompt, protocol, baseUrl, maxInputChars, maxOutputChars: reserve, resuming: false, evidenceQuery: "",
    request: {
      system: "", modelName: "offline", tools: [],
      messages: [{ role: "user", content: "当前来句", source: { currentUserRequest: true } }],
    },
  });
}

test("平台办理提示依赖实际席位和工具，逐卡审稿只进入当前制卡任务", () => {
  const builder = createPromptBuilder({ now: () => new Date("2026-12-20T10:00:00Z") });
  const tool = (name: string, source: ConversationTool["source"]): ConversationTool => ({
    name, source, description: "离线样例", inputSchema: { type: "object" },
    async execute() { throw new Error("UNEXPECTED_TOOL_CALL"); },
  });
  const read = tool("skill_read", "skill");
  const core: RoleplayPromptInput = {
    roleContext: {
      builtinKey: XIA_CHENG_BUILTIN_KEY, isBuiltin: true, displayName: "小夏", bioText: "",
      definitionText: "平时喜欢散步。", definitionPayload: {}, state: {}, stateVersion: 1,
    },
    tools: [read, tool("material", "skill"), tool("app_confirm_action", "admin")],
    skillBriefs: [{ name: "nowadays", official: true, resourceId: "official-source", directory: "", description: "手册" }],
    recallBriefs: [], recallWarning: null, warnings: [], pendingMessages: [], taskBrief: null,
    continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
  };
  const prompt = (patch: Partial<RoleplayPromptInput>) => builder.buildSystemPrompt({ ...core, ...patch });
  const direct = prompt({}).stablePrefix!;
  assert.match(direct, /app_confirm_action/);
  assert.match(direct, /resourceId=official-source/);
  assert.doesNotMatch(direct, /review\.pass/);
  assert.match(prompt({ skillBriefs: [] }).stablePrefix!, /app_confirm_action/);
  for (const patch of [
    { groupChat: true },
    { tools: [...core.tools, tool("role_chat_reply", "admin")] },
    { tools: [read, tool("app_confirm_action", "mcp")] },
    { roleContext: { ...core.roleContext, builtinKey: null, isBuiltin: false } },
  ]) {
    const prefix = prompt(patch).stablePrefix!;
    assert.match(prefix, /平时喜欢散步/);
    assert.doesNotMatch(prefix, /app_confirm_action|平台管理者/);
  }
  const taskBrief = {
    taskId: "draft", goal: "完善作品", status: "active", origin: "user", notes: [], toolCalls: [],
    draft: { id: "work", revision: 1, cardType: "环境与状态", approved: null },
  };
  const writing = prompt({ taskBrief });
  assert.equal(writing.stablePrefix, direct);
  assert.match(writing.turnRequired!, /review\.pass/);
  const book = { ...taskBrief, draft: { ...taskBrief.draft, cardType: null } };
  assert.doesNotMatch(prompt({ taskBrief: book }).turnRequired!, /review\.pass/);
  assert.doesNotMatch(prompt({ taskBrief, skillBriefs: [{ ...core.skillBriefs[0]!, official: false }] }).turnRequired!, /review\.pass/);
});

test("临时场记须通过输入与输出预算，过滤开关仅在实际装入后生效，不传到模型协议", () => {
  const prompt = assembler.assemble([
    block("stablePrefix", "core", "角色设定"),
    { ...block("optional", "record", "本轮场记" + "摘".repeat(1500)), discardContinuity: true },
  ]);
  for (const [limits, admitted] of [
    [{ maxInputChars: 10_000, maxOutputChars: 799 }, false],
    [{ maxInputChars: 10_000, maxOutputChars: 800 }, true],
    [{ maxInputChars: 1_800, maxOutputChars: 800 }, false],
    [{ contextWindowTokens: 10_000, maxOutputTokens: 511 }, false],
    [{ contextWindowTokens: 10_000, maxOutputTokens: 512 }, true],
  ] as const) {
    const selection = selectAgentContext({
      prompt, protocol: "openai-chat", baseUrl, resuming: false, evidenceQuery: "", ...limits,
      request: { system: "", modelName: "offline", tools: [], messages: [{ role: "user", content: "后来呢？" }] },
    });
    assert.equal(!!selection.turnContext?.includes("本轮场记"), admitted);
    assert.equal(!!selection.stripContinuityTags, admitted);
    assert.equal(Object.hasOwn({ ...selection }, "stripContinuityTags"), false);
  }
});

test("上下文按层组装，同优先级保留提供顺序，四协议请求和展开后的对象不包含诊断字段", () => {
  const blocks = [
    block("optional", "hint", "一些细节", 90), block("sessionStable", "session", "渠道"),
    block("stablePrefix", "first", "甲"), block("turnRequired", "turn", "今早"),
    block("stablePrefix", "higher", "核心", 10), block("stablePrefix", "empty", " \n "),
    block("requiredFooter", "footer", "最后"), block("stablePrefix", "next", "乙"),
    block("cycleStable", "cycle", "过去"),
  ];
  const prompt = assembler.assemble(blocks);
  assert.equal(prompt.stablePrefix, "核心\n甲\n乙");
  assert.equal(prompt.required, prompt.stablePrefix);
  assert.equal(blocks[0]?.id, "hint");
  const { contextBlocks, ...legacy } = prompt;
  assert.deepEqual(contextBlocks?.map(b => b.id), ["higher", "first", "next", "session", "cycle", "turn", "hint", "footer"]);
  for (const protocol of protocols) {
    const selected = select(prompt, 48_000, protocol);
    const old = select(legacy, 48_000, protocol);
    assert.equal(selected.system, "核心\n甲\n乙\n\n渠道\n\n过去");
    assert.equal(selected.turnContext, "今早\n一些细节\n最后");
    assert.equal(selected.contextTrace?.length, 8);
    assert.ok(selected.contextTrace?.every(item => item.status === "included" && item.chars === item.selectedChars));
    assert.equal(old.contextTrace, undefined);
    assert.doesNotMatch(JSON.stringify(selected.contextTrace), /核心|今早|一些细节|当前来句/);
    assert.ok(!("contextTrace" in { ...selected }));
    assert.equal(serializeModelRequest(protocol, baseUrl, selected), serializeModelRequest(protocol, baseUrl, old));
  }
  assert.throws(() => assembler.assemble([{ ...blocks[0]!, required: true }]), /INVALID_CONTEXT_BLOCK_LAYER/);
});

test("同一段原文有多个来源，按实际准入下标标记降级，不根据出站文本猜测", () => {
  const core = block("stablePrefix", "core", "核心");
  const text = "不能混淆的相同内容";
  const high = block("optional", "prior", text, 20);
  const low = block("optional", "other", text);
  const limit = select(assembler.assemble([core, high])).budgetUsed + reserve;
  const selected = select(assembler.assemble([core, low, high]), limit);
  assert.equal(selected.turnContext, text);
  assert.deepEqual(selected.contextTrace?.slice(1).map(t => [t.id, t.status, t.selectedChars, t.cause]), [
    ["prior", "included", text.length, undefined], ["other", "omitted", 0, "budget"],
  ]);
});

test("召回显式分组，标题与尾注随最后一条记录回滚，其他提示和实际送达凭证独立", () => {
  const independent = block("optional", "other", "原约定");
  const heading = { ...block("optional", "heading", "自定义标题"), recallPart: "heading" as const };
  const footer = { ...block("optional", "footer", "自定义尾注"), recallPart: "footer" as const };
  const large = { ...block("optional", "long", "内容".repeat(1500)), recall: { type: "event" as const, id: "private-1" } };
  const small = { ...block("optional", "short", "短条"), recall: { type: "event" as const, id: "private-2" } };
  const warning = block("optional", "after", "无关提示");
  const empty = select(assembler.assemble([independent, heading, large, footer, warning]), 1_000);
  assert.equal(empty.turnContext, "原约定\n无关提示");
  assert.deepEqual(empty.memoryReads, []);
  assert.deepEqual(empty.contextTrace?.map(t => t.cause), [undefined, "recall_empty", "budget", "recall_empty", undefined]);
  const partial = select(assembler.assemble([independent, heading, large, small, footer, warning]), 1_000);
  assert.equal(partial.turnContext, "原约定\n自定义标题\n短条\n自定义尾注\n无关提示");
  assert.deepEqual(partial.memoryReads, [small.recall]);
  assert.doesNotMatch(JSON.stringify(partial.contextTrace), /private-2|短条/);
  const noHeading = select(assembler.assemble([independent, large, warning]), 1_000);
  assert.equal(noHeading.turnContext, "原约定\n无关提示");
});

test("逐次压缩编译示例后仍保留群聊追加的说明，替换的旧摘要不算送达", () => {
  const first = "第一个示例".repeat(80);
  const full = first + "第二个示例".repeat(200);
  const prompt = assembler.assemble([
    block("sessionStable", "examples", full), block("sessionStable", "boundaries", "边界"),
    block("cycleStable", "summary", "旧摘要"), block("requiredFooter", "footer", "提醒"),
  ]);
  prompt.sessionReductions = [{ full, compact: first }, { full: first, compact: "", pressure: "L3" }];
  prompt.sessionStable += "\n房间规则";
  prompt.cycleStable = "成员的本房亲历";
  prompt.requiredFooter += "仅本人";
  const selected = select(prompt, select({ ...prompt, sessionStable: "边界\n房间规则" }).budgetUsed + reserve);
  assert.equal(selected.system, "边界\n房间规则\n\n成员的本房亲历");
  assert.equal(selected.turnContext, "提醒仅本人");
  const byId = new Map(selected.contextTrace?.map(item => [item.id, item]));
  assert.equal(byId.get("examples")?.status, "omitted");
  assert.equal(byId.get("summary")?.cause, "replaced");
  assert.equal(byId.get("host.sessionStable")?.selectedChars, "房间规则".length);
  assert.equal(byId.get("host.cycleStable")?.selectedChars, "成员的本房亲历".length);
  assert.equal(byId.get("host.requiredFooter")?.selectedChars, "仅本人".length);
  assert.ok(prompt.sessionStable?.includes(full));
});

test("只有世界书条目实际恢复时才采纳示例压缩分支，落选分支不污染诊断", () => {
  const full = "作者的示例".repeat(200);
  const compact = "保留首条";
  const prompt = assembler.assemble([block("sessionStable", "examples", full)]);
  prompt.sessionReductions = [{ full, compact }];
  const limit = select(prompt).budgetUsed + reserve;
  const worldbook = { revision: 1, bookId: "book", entryId: "one", title: "地标", messageIds: ["m"] };
  const selected = select({ ...prompt, worldbook: [{ ...worldbook, content: "小店开业" }] }, limit);
  assert.equal(selected.worldbookSelection[0]?.status, "included");
  assert.equal(selected.contextTrace?.find(item => item.id === "worldbook.auto.0")?.status, "included");
  assert.equal(selected.contextTrace?.[0]?.status, "compacted");
  assert.equal(selected.contextTrace?.[0]?.selectedChars, compact.length);
  assert.equal(selected.system, compact);
  const rejected = select({ ...prompt, worldbook: [{ ...worldbook, content: "木".repeat(1600) }] }, limit);
  assert.equal(rejected.worldbookSelection[0]?.status, "budget_omitted");
  assert.equal(rejected.contextTrace?.find(item => item.id === "worldbook.auto.0")?.status, "omitted");
  assert.equal(rejected.contextTrace?.[0]?.status, "included");
  assert.equal(rejected.system, full);
});

test("极小窗口只压缩重复的末尾提醒，先保留卡核、判据与整组作者示例", () => {
  const full = "甲负责值班。".repeat(50);
  const examples = "场景示例".repeat(45);
  const compact = "守住当前权限。";
  const prompt = assembler.assemble([
    block("stablePrefix", "card.core", full),
    block("sessionStable", "card.scene", examples),
    block("turnRequired", "stage.rules", "需当面签收。"),
    block("requiredFooter", "stage.performance", full),
  ]);
  prompt.sessionReductions = [
    { full: examples, compact: "示例首句", pressure: "L3" },
    { layer: "requiredFooter", full, compact, pressure: "L1" },
  ];
  for (const protocol of protocols) {
    const fullRequest = select(prompt, 48_000, protocol);
    const small = select(prompt, fullRequest.budgetUsed + reserve - 1, protocol);
    assert.equal(small.system, fullRequest.system);
    assert.equal(small.turnContext, "需当面签收。\n" + compact);
    assert.equal(small.contextTrace?.find(c => c.id === "stage.performance")?.status, "compacted");
    assert.equal(small.contextTrace?.find(c => c.id === "card.core")?.status, "included");
    assert.equal(prompt.requiredFooter, full);
  }
});

test("运行器追加信息与预算器动态材料按送达顺序留痕，派生轮次不改变原提示", () => {
  const base = assembler.assemble([
    block("turnRequired", "base", "本轮状态"), block("optional", "prior", "上一轮"), block("requiredFooter", "end", "只说自己的话"),
  ]);
  const prompt = { ...base, remindWhenWorldbookAbsent: true, dialogueClock: { today: "2026-12-13", timeZone: "Asia/Shanghai" } };
  appendTurnBlock(prompt, "tools.receipt", "工程回执", "未完成");
  appendTurnBlock(prompt, "scene.location", "当前地点", "站台");
  appendTurnBlock(prompt, "scene.empty", "空材料", "  ");
  assert.equal(base.turnRequired, "本轮状态");
  assert.equal(base.contextBlocks?.length, 3);
  const selected = selectAgentContext({
    prompt, protocol: "google-gemini", baseUrl, maxInputTokens: 4096, resuming: false, evidenceQuery: "",
    request: { modelName: "gemini", system: "", tools: [], messages: [
      { role: "assistant", content: "明天见", source: { messageChannel: "phone", sentAt: "2026-12-12T05:01:00Z" } },
      { role: "user", content: "你好", source: { currentUserRequest: true, messageChannel: "scene" } },
    ] },
  });
  assert.match(selected.turnContext ?? "", /^本轮状态\n未完成\n站台\n本轮当地日期/);
  assert.deepEqual(selected.contextTrace?.map(t => t.id), [
    "base", "tools.receipt", "scene.location", "history.date", "history.channel", "prior", "worldbook.reminder", "end",
  ]);
  assert.equal(selected.contextTrace?.[1]?.source, "tools");
  assert.doesNotMatch(JSON.stringify(selected.contextTrace), /明天见|未完成|站台|2026-12/);
});

test("自主回顾只在必要上下文放不下时压缩原话，并按实际投递量追踪", () => {
  const compact = "日记编号 27\n［节选］仍未交接";
  const full = "日记编号 27\n" + "一段当天的经历。".repeat(300) + "仍未交接";
  const prompt = assembler.assemble([
    block("stablePrefix", "card.core", "主线当前阶段与风格"),
    block("turnRequired", "activity.autonomy", "清点记录"),
    { ...block("turnRequired", "activity.reflection", full), reductionPolicy: "bounded" },
  ]);
  prompt.sessionReductions = [{ layer: "turnRequired", full, compact, pressure: "L3" }];
  for (const protocol of protocols) {
    const actual = select(prompt, 48_000, protocol);
    assert.ok(actual.turnContext?.includes(full));
    const small = select(prompt, actual.budgetUsed + reserve - 1, protocol);
    assert.equal(small.system, actual.system);
    assert.equal(small.turnContext, "清点记录\n" + compact);
    const item = small.contextTrace?.find(row => row.id === "activity.reflection");
    assert.equal(item?.status, "compacted");
    assert.equal(item?.selectedChars, compact.length);
    assert.ok(prompt.turnRequired?.includes(full));
  }
});


test("排雷回归：L3 缩减项排在前面时不得阻塞文风示例让出预算，优先保留近期真实回复", () => {
  const schema = "场景协议".repeat(80);
  const fullWriting = "文风总则\n" + "示例段落".repeat(120);
  const briefWriting = "文风总则";
  const prompt = assembler.assemble([
    block("stablePrefix", "core", "核心设定"),
    { ...block("sessionStable", "scene.schema", schema), reductionPolicy: "bounded" },
    { ...block("requiredFooter", "dialogue.writing", fullWriting), reductionPolicy: "bounded" },
  ]);
  prompt.sessionReductions = [
    { layer: "sessionStable", full: schema, compact: "简写协议", pressure: "L3" },
    { layer: "requiredFooter", full: fullWriting, compact: briefWriting },
  ];
  const replyText = "我不同意把这封信交给外人，今天先到此为止。".repeat(6);
  const baseRequest = {
    system: "", modelName: "offline", tools: [],
    messages: [
      { role: "user" as const, content: "先把信交出来吧。" },
      { role: "assistant" as const, content: replyText },
      { role: "user" as const, content: "早安。", source: { currentUserRequest: true } },
    ],
  };
  const withFull = selectAgentContext({
    prompt, protocol: "openai-chat", baseUrl, maxInputChars: 48_000, maxOutputChars: reserve,
    resuming: false, evidenceQuery: "", request: baseRequest,
  });
  const limit = withFull.budgetUsed + reserve - (fullWriting.length - briefWriting.length) + 40;
  const tight = selectAgentContext({
    prompt, protocol: "openai-chat", baseUrl, maxInputChars: limit, maxOutputChars: reserve,
    resuming: false, evidenceQuery: "", request: baseRequest,
  });
  assert.ok(tight.messages.some(m => m.content === replyText));
  assert.ok(!tight.turnContext?.includes("示例段落"));
  assert.ok(tight.system.includes(schema));
});

test("同层同文只替换指定的通用示例，受保护作者原文与诊断相符", () => {
  const text = "先落笔，再说话。".repeat(60);
  const prompt = assembler.assemble([
    { ...block("sessionStable", "card.scene", text), protectedExamples: 1, reductionPolicy: "never" },
    { ...block("sessionStable", "scene.schema", text), reductionPolicy: "bounded" },
  ]);
  prompt.sessionReductions = [{ blockId: "scene.schema", pressure: "L2", full: text, compact: "后附场记。" }];
  const full = select(prompt);
  const reduced = select(prompt, full.budgetUsed + reserve - 1);
  assert.equal(reduced.system, text + "\n后附场记。");
  assert.equal(reduced.promptBudgetReport.protectedBlockViolation, false);
  assert.equal(reduced.contextTrace?.find(entry => entry.id === "card.scene")?.status, "included");
});
