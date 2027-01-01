import assert from "node:assert/strict";
import test from "node:test";
import { ChannelPolicyFactory } from "../../src/application/conversation/roleplay/channel-policy.js";
import { createFrame } from "../../src/application/conversation/roleplay/roleplay-frame.js";
import { RoleplayRuntimeFactory } from "../../src/application/conversation/roleplay/roleplay-runtime.js";
import type { CardExtensionSlot } from "../../src/application/conversation/roleplay/card-runtime.js";
import type { RoleContext, RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { buildManualDialoguePreset, createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { XIA_CHENG_BUILTIN_KEY } from "../../src/domain/admin-seat.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { replayDialogueFacts } from "../../src/domain/dialogue-facts.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { resolveUserProfile, type RoleProfile } from "../../src/domain/user-profile.js";
import { renderPromptMacros } from "../../src/domain/prompt-macros.js";
import { parseDialogueExampleBlocks } from "../../src/domain/stage-card-markdown.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";

const now = () => new Date("2026-12-16T03:00:00Z");
const settings = { now, timeZone: "Asia/Shanghai", maxToolRounds: 5 };
const identity = { roleId: "role-1", definitionRevision: 8 };
const textRole: RoleContext = {
  displayName: "拾音器", builtinKey: null, isBuiltin: false, bioText: "",
  definitionText: "台上的旧拾音器，按听见的内容播报。", definitionPayload: {}, state: {}, stateVersion: 1,
};

function structured(staged: boolean, style = "用极简的现场韵文。") {
  const stages = [
    { stageId: "a", order: 1, title: "试机", profile: "只接收信号。", style, phoneVoiceHint: "短信只传短码",
      examples: [{ user: "听得见吗", assistant: "「回声。」" }],
      transitions: staged ? [{ toStageId: "b", trigger: "{{user}}在场完成校准", exclude: "口头承诺不算" }] : [] },
    ...staged ? [{ stageId: "b", order: 2, title: "播音许可", profile: "将接收的信号转播出去。",
      examples: [{ user: "听得见吗", assistant: "「传入会场。」" }], transitions: [] }] : [],
  ];
  return { ...textRole, definitionPayload: {
    stageCardSet: { spec: STAGE_CARD_BUNDLE_SPEC, name: "拾音器", defaultStageId: "a", stages, greetings: [] },
  } };
}

function input(roleContext: RoleContext, content = "你选哪个？"): RoleplayPromptInput {
  return {
    roleContext, recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    pendingMessages: [{ content, sequence: 1, messageId: "m", windowId: "w", createdAt: now().toISOString() }],
    taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
    replyChannel: "scene", dialogueMode: "chat",
    sceneLedger: { enabled: false, state: createEmptyWindowSceneState("chat") },
  };
}

test("两种用户宏只展开一次，示例中的双括号说话人仍属于用户", () => {
  assert.equal(renderPromptMacros("{{user}} / (( USER )) / {{char}}", { roleName: "林", userName: "{{date}}$1" }),
    "{{date}}$1 / {{date}}$1 / 林");
  assert.equal(renderPromptMacros("((user)) {{user}}", { roleName: "林", userName: "   " }), "你 你");
  assert.deepEqual(parseDialogueExampleBlocks("<START>\n((user))：早。\n{{char}}：早啊，((user))。"),
    [{ user: "早。", assistant: "早啊，((user))。" }]);
});

test("DL-279 每种渠道和卡片均按角色注入一次用户设定，关闭和自然认识不投递正文", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const global = () => ({ revision: 1, profile: { callName: "林远", persona: "隐藏的全局背景" } });
  const role: RoleProfile = { revision: 1, source: "custom", knowledge: "known",
    profile: { callName: "冬青", persona: "一段独立设定\n保留 ((user)) 原文。" } };
  const off = resolveUserProfile({ ...role, source: "off" }, () => assert.fail("关闭时不能读取全局"), "旧名");
  const custom = resolveUserProfile(role, () => assert.fail("独立资料不能读取全局"));
  const natural = resolveUserProfile({ ...role, source: "global", knowledge: "natural" }, global);
  const staged = structured(true);
  staged.definitionPayload.stageCardSet.stages[0]!.profile = "来客是((user))，代号{{user}}。";
  const text = { ...textRole, definitionText: "来客是((user))，代号{{user}}。",
    definitionPayload: { userCallName: "旧名", note: "转交给((user))" } };
  const autonomy = { intent: "散步", resumed: false };
  const scenes: Partial<RoleplayPromptInput>[] = [
    {}, { replyChannel: "phone" }, { dialogueMode: "story", storyContinue: true }, { groupChat: true },
    { autonomy }, { autonomy, tools: [{ source: "autonomy", name: "role_chat_reply", description: "", inputSchema: {},
      execute: async () => { throw new Error("UNEXPECTED_TOOL"); } }] },
  ];
  for (const card of [text, staged, { ...text, isBuiltin: true, builtinKey: XIA_CHENG_BUILTIN_KEY }]) {
    for (const scene of scenes) {
      for (const [profile, name] of [[custom, "冬青"], [natural, "林远"], [off, "你"]] as const) {
        const prompt = runtime.create({ ...input(card), ...scene, ...profile });
        assert.ok(prompt.stablePrefix?.includes(`来客是${name}，代号${name}。`));
        assert.equal(prompt.stablePrefix!.split(role.profile.persona).length, profile === custom ? 2 : 1);
        assert.doesNotMatch(JSON.stringify(prompt), /隐藏的全局背景|旧名/u);
        if (profile !== custom) assert.doesNotMatch(JSON.stringify(prompt), /一段独立设定/u);
      }
    }
  }
});

test("没有占位符的卡也注入已知正文，预设的静态与动态条目沿用同一称呼", () => {
  const preset = createDefaultRoleDialoguePresetConfig();
  preset.presetSnapshot = buildManualDialoguePreset({ name: "称呼测试", description: "", items: [
    { id: "one", title: "固定", kind: "prompt", text: "等待((user))", enabled: true, channelScope: "all" },
    { id: "two", title: "时间", kind: "prompt", text: "{{time}}问候{{user}}", enabled: true, channelScope: "all" },
  ] });
  preset.presetId = preset.presetSnapshot.id;
  const runtime = new RoleplayRuntimeFactory(settings);
  const base = input(textRole);
  const snapshot = { ...base, dialoguePreset: resolveEffectiveRolePreset(preset), userCallName: "星竹", userPersona: "喜欢海浪。" };
  const execution = runtime.forExecution(snapshot);
  snapshot.userCallName = "新称呼";
  snapshot.userPersona = "新背景";
  for (const stateVersion of [1, 2]) {
    const prompt = execution.assembleRound({ ...base, roleState: { state: {}, stateVersion } });
    assert.match(prompt.stablePrefix!, /喜欢海浪。/u);
    assert.match(prompt.sessionStable!, /等待星竹/u);
    assert.match(prompt.turnRequired!, /11:00问候星竹/u);
    assert.doesNotMatch(JSON.stringify(prompt), /新称呼|新背景/u);
  }
});

test("原话出处只标注已入选的当窗材料，不越过专门答复、群聊或守则开关", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const sample = input(textRole);
  const speakerEvidence = [
    { id: "source-one", who: "用户现场输入", quotes: "“合照不拍了。”" },
    { id: "source-two", who: "用户当时的短信问句", quotes: "我可以寄信吗？" },
  ];
  const block = (change: Partial<RoleplayPromptInput>) => runtime.create({ ...sample, speakerEvidence, ...change })
    .contextBlocks?.find(b => b.id === "history.speakers");
  const current = block({ replyChannel: "phone" })!;
  assert.equal(current.required, false);
  assert.equal(current.renderEvidence!(() => false), "");
  const visible = current.renderEvidence!(key => key === "message:source-two");
  assert.match(visible, /短信问句.*寄信/u);
  assert.doesNotMatch(visible, /合照|source-one|source-two/u);
  assert.ok(!JSON.stringify(current).includes("source-one"));
  const config = createDefaultRoleDialoguePresetConfig();
  config.guardrailRules.antiOmniscience = false;
  for (const change of [
    { dialoguePreset: resolveEffectiveRolePreset(config) }, { groupChat: true }, { agreement: "最新约定" },
    { priorExchange: "已澄清" }, { autonomy: { intent: "整理", resumed: false } },
  ]) assert.equal(block(change), undefined);
});

test("事实状态对所有直聊卡同构，禁止越过守则、活动渠道或专门的约定核对", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const facts = replayDialogueFacts("w", [{
    sender: "user", status: "received", messageId: "private-id", windowId: "w", createdAt: now().toISOString(),
    sequence: 1, channel: "phone", content: "我只负责前半程。",
  }], true);
  const projection = (data: RoleplayPromptInput) => {
    const prompt = runtime.create({ ...data, facts });
    assert.doesNotMatch(prompt.stablePrefix! + prompt.sessionStable + prompt.cycleStable, /前半程|事实状态/u);
    assert.doesNotMatch(JSON.stringify(prompt), /private-id/u);
    return prompt.contextBlocks?.find(b => b.id === "history.facts");
  };
  const sample = input(textRole);
  for (const card of [textRole, structured(false), structured(true)]) {
    for (const replyChannel of ["scene", "phone"] as const) {
      const block = projection({ ...input(card), replyChannel });
      assert.match(block!.content, /对方短信.*我只负责前半程/u);
      assert.equal(block!.layer, "optional");
    }
  }
  const config = createDefaultRoleDialoguePresetConfig();
  config.guardrailRules.antiOmniscience = false;
  for (const scenario of [
    { dialoguePreset: resolveEffectiveRolePreset(config) }, { groupChat: true }, { agreement: "较新的答复" },
    { priorExchange: "核对过的更正" }, { autonomy: { intent: "整理", resumed: false } },
    { roleContext: { ...textRole, builtinKey: XIA_CHENG_BUILTIN_KEY, isBuiltin: true } },
  ]) assert.equal(projection({ ...sample, ...scenario }), undefined);
});

test("工厂只按有效阶段数量选能力，单张结构卡仍编译原文、例句和渠道口吻", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const single = structured(false);
  const invalid = structured(true);
  invalid.definitionPayload.stageCardSet.stages[1]!.stageId = "a";
  for (const role of [textRole, single, invalid]) {
    const card = runtime.cards.create(role);
    assert.equal(card.kind, "standard");
    assert.equal(card.transition.canReview("scene", false), false);
    assert.equal(card.transition.accepts("b"), false);
    const prompt = runtime.create(input(role));
    assert.doesNotMatch(JSON.stringify(prompt), /stageProposal|可达转换|将接收的信号转播出去|口头承诺不算/);
    assert.ok(!prompt.contextBlocks?.some(b => b.source === "stage"));
  }
  const scene = runtime.create(input(single));
  assert.match(scene.stablePrefix!, /只接收信号/);
  assert.match(scene.sessionStable!, /现场韵文[\s\S]*「回声。」/);
  const phone = runtime.create({ ...input(single, "读出角色卡原文"), replyChannel: "phone" });
  assert.match(phone.sessionStable!, /短信只传短码/);
  assert.doesNotMatch(JSON.stringify(phone), /现场韵文|回声。/);
});

test("有向边只交给未锁定的直聊现场，末阶段、跨渠道、回退和宿主权限各自独立", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const role = structured(true);
  const card = runtime.cards.create(role, "missing");
  assert.equal(card.kind, "staged");
  assert.equal(card.activeStageId, "a");
  assert.ok(card.transition.accepts("b"));
  assert.ok(!card.transition.accepts("a"));
  assert.ok(!card.transition.canReview("scene", true));
  const base = input(role);
  const scene = runtime.create({ ...base, userCallName: "维护员" });
  assert.match(scene.sessionStable!, /stageProposal/);
  assert.match(scene.turnRequired!, /目标 b.*维护员在场完成校准.*口头承诺不算/);
  assert.doesNotMatch(JSON.stringify(scene), /播音许可|转播出去|传入会场|证据要求=/);
  const limited = structured(true);
  Object.assign(limited.definitionPayload.stageCardSet.stages[0]!.transitions[0]!, {
    actorScope: "mutual", evidenceMode: "progressive", minimumDistinctEvents: 3,
  });
  assert.match(runtime.create(input(limited)).turnRequired!, /双方各自参与.*渐进变化.*至少 3 件独立事件/);
  assert.doesNotMatch(JSON.stringify(runtime.create({ ...input(limited), replyChannel: "phone" })), /证据要求=/);
  const state = createEmptyWindowSceneState("chat");
  state.progression = { currentStageId: "a", stageLocked: true };
  const autonomy = { intent: "整理日志", resumed: false };
  const admin = { ...role, builtinKey: XIA_CHENG_BUILTIN_KEY, isBuiltin: true };
  const variants: Partial<RoleplayPromptInput>[] = [
    { replyChannel: "phone" }, { groupChat: true }, { autonomy }, { roleContext: admin },
    { sceneLedger: { enabled: true, state } }, { activeStageId: "b" },
    { autonomy, tools: [{ source: "autonomy", name: "role_chat_reply", description: "", inputSchema: {},
      execute: async () => { throw new Error("UNEXPECTED_TOOL"); } }] },
  ];
  for (const variant of variants) {
    const prompt = runtime.create({ ...base, ...variant });
    assert.doesNotMatch(JSON.stringify(prompt), /stageProposal|完成校准|口头承诺不算/);
    assert.ok(!prompt.contextBlocks?.some(b => b.id === "stage.rules" || b.id === "stage.proposal"));
  }
  const end = runtime.create({ ...base, activeStageId: "b" });
  assert.match(end.stablePrefix!, /转播出去/);
  assert.match(end.sessionStable!, /传入会场/);
  assert.doesNotMatch(JSON.stringify(end), /只接收信号|回声。/);
});

test("同一执行冻结已解析的阶段，后续工具轮只更新角色状态和本轮请求材料", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const role = structured(true);
  const cardRuntime = runtime.cards.create(role, "a", identity);
  const first = runtime.create({ ...input(role), cardRuntime });
  role.definitionPayload.stageCardSet.stages[0]!.profile = "后来改动的卡";
  const second = runtime.create({ ...input({ ...role, state: { gain: 12 }, stateVersion: 2 }, "读出角色卡原文"),
    activeStageId: "b", cardRuntime });
  assert.equal(second.stablePrefix, first.stablePrefix);
  assert.equal(second.sessionStable, first.sessionStable);
  assert.match(second.turnRequired!, /"gain":12[\s\S]*当前阶段原文[\s\S]*只接收信号/);
  assert.doesNotMatch(JSON.stringify(second), /后来改动的卡|转播出去/);
  assert.match(runtime.create(input(role)).stablePrefix!, /后来改动的卡/);
});

test("单卡扩展只在精确修订上追加可裁剪说明，不能接触原运行时，默认没有任何额外材料", () => {
  const calls: string[] = [];
  const slot: CardExtensionSlot = { ...identity, supplement(base) {
    assert.equal(this, undefined);
    assert.ok(Object.isFrozen(base));
    assert.deepEqual(Object.keys(base).sort(), ["channel", "kind", "stageId"]);
    calls.push([base.kind, base.stageId, base.channel].join("/"));
    return "模拟的附加口吻";
  } };
  const factory = new RoleplayRuntimeFactory(settings, slot);
  const defaultFactory = new RoleplayRuntimeFactory(settings);
  for (const role of [textRole, structured(true)]) {
    const base = input(role);
    const cardRuntime = factory.cards.create(role, null, identity);
    const active = factory.create({ ...base, cardRuntime });
    const standard = defaultFactory.create(base);
    assert.deepEqual(active.optional, [...standard.optional, "模拟的附加口吻"]);
    assert.deepEqual(active.contextBlocks?.filter(b => b.id !== "card.supplement"), standard.contextBlocks);
    assert.equal(active.contextBlocks?.find(b => b.id === "card.supplement")?.required, false);
    for (const binding of [undefined, { ...identity, roleId: "role-2" }, { ...identity, definitionRevision: 9 }]) {
      assert.deepEqual(factory.create({ ...base, cardRuntime: factory.cards.create(role, null, binding) }), standard);
    }
    for (const variant of [{ groupChat: true }, { autonomy: { intent: "整理", resumed: true } }]) {
      assert.doesNotMatch(JSON.stringify(factory.create({ ...base, cardRuntime, ...variant })), /模拟的附加口吻/);
    }
    factory.create({ ...base, cardRuntime, replyChannel: "phone" });
  }
  const admin = { ...textRole, builtinKey: XIA_CHENG_BUILTIN_KEY, isBuiltin: true };
  assert.equal(factory.cards.create(admin, null, identity).supplement, undefined);
  assert.deepEqual(calls, ["standard//scene", "standard//phone", "staged/a/scene", "staged/a/phone"]);
});

test("文风保留作者的条件和例外，改名或改写题材不触发另一套直聊指令", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const styles = ["日常以现代白话为主，禁用古装腔。动作和台词1:1。", "只在下雨时才用长句。", "Only use notation during a recital."];
  const prompts = styles.map((style, i) => {
    const role = { ...structured(true, style), displayName: "设备" + i };
    const prompt = runtime.create(input(role, "我只剩一次机会，你选哪一个？"));
    assert.ok(prompt.sessionStable?.includes(style));
    assert.doesNotMatch(JSON.stringify(prompt), /按作者的一对一节拍|先想这句话平时会怎么说|此刻的取舍|自己拿主意|最舍不得放弃/);
    assert.ok(!prompt.contextBlocks?.some(b => b.id === "history.stance"));
    return prompt.requiredFooter;
  });
  assert.equal(new Set(prompts).size, 1);
});

test("选择文风后，现场直聊保留作者节奏，群聊隔离原始场面，纯台词和手机均使用短句规则", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const dialoguePreset = { ...resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig()),
    writing: { card: { ...builtinWritingStyles[0]!, core: "先描写晨雾。", short: "短消息用常用词。" }, extra: "不要擅自送礼。" } };
  const style = "日常以现代白话为主，禁用古装腔。动作和台词1:1。禁止模糊化描写。";
  const base = { ...input(structured(true, style)), dialoguePreset };
  for (const args of [base, { ...base, groupChat: true, room: { cast: ["本人在场"], replyHint: "" } }]) {
    const turn = runtime.create(args);
    assert.match(turn.requiredFooter!, /先描写晨雾/);
    assert.match(turn.requiredFooter!, /不要擅自送礼/);
    assert.match(JSON.stringify(turn), /禁止模糊化描写/);
    if ("groupChat" in args) assert.doesNotMatch(turn.sessionStable!, /按作者的一对一节拍|<scene_examples>/);
    else assert.match(turn.sessionStable!, /动作和台词1:1[\s\S]*「回声。」/);
  }
  const lines = runtime.create({ ...input(structured(true, "只写台词。不写旁白。")), dialoguePreset });
  const phone = runtime.create({ ...base, replyChannel: "phone" });
  for (const request of [lines, phone]) {
    assert.match(request.requiredFooter!, /短消息用常用词/);
    assert.match(request.requiredFooter!, /不要擅自送礼/);
    assert.doesNotMatch(request.requiredFooter!, /先描写晨雾|叙述写法/);
  }
});

test("正常陪伴现场从文风库取整段示例，手机、纯台词、简短、默认群聊和小说场景各自隔离", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const sample = "*他沿着褶痕把纸船折回去。*\n“先看这一折。”";
  const card = { ...builtinWritingStyles[0]!, sceneExample: sample };
  const dialoguePreset = { ...resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig()),
    writing: { card, extra: "禁止模糊描写。" } };
  const base = { ...input(structured(true, "要求逐句用押韵句式。")), dialoguePreset };
  for (const replyPacing of ["auto", "balanced", "rich"] as const) {
    const result = runtime.create({ ...base, dialoguePreset: { ...dialoguePreset, replyPacing } });
    assert.ok(result.requiredFooter!.includes(sample));
    assert.match(result.requiredFooter!, /原声语感.*回声。/);
    assert.match(result.sessionStable!, /押韵句式/);
    const reduction = result.sessionReductions!.find(red => red.full.includes(sample))!;
    assert.ok(!reduction.compact.includes(sample) && reduction.compact.includes(card.core));
    assert.match(reduction.compact, /禁止模糊描写/);
  }
  const story = runtime.create({ ...base, dialogueMode: "story" });
  assert.ok(story.requiredFooter!.includes(card.storyExample!));
  assert.match(story.requiredFooter!, /只写能确认的结果/);
  assert.doesNotMatch(runtime.create(base).requiredFooter!, /只写能确认的结果/);
  assert.ok(!story.requiredFooter!.includes(card.scene!));
  const excluded = [
    runtime.create({ ...base, replyChannel: "phone" }),
    runtime.create({ ...input(structured(true, "只写台词。不写旁白。")), dialoguePreset }),
    runtime.create({ ...base, dialoguePreset: { ...dialoguePreset, replyPacing: "concise" } }),
    runtime.create({ ...base, groupChat: true, room: { cast: ["本人在场"], replyHint: "" } }),
    runtime.create({ ...base, dialogueMode: "story" }),
  ];
  for (const turn of excluded) assert.doesNotMatch(JSON.stringify(turn), /纸船折回去|先看这一折/);
});

test("日常现场允许在场配角接话，故事沿用本人视角，续写保留玩家的拒绝和待选", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const preset = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig());
  const card = builtinWritingStyles.find(style => style.id === "world")!;
  const extra = "只写屋里听得见的动静。";
  const dialoguePreset = { ...preset, narrationPov: "first_person" as const, writing: { card, extra } };
  const base = { ...input(textRole, "*修琴师放下了刨子。*"), dialogueMode: "story" as const, dialoguePreset };
  const live = runtime.create({ ...base, dialogueMode: "chat" });
  assert.match(live.sessionStable!, /在场配角.*接话.*谁在说.*旧事.*场外结果/);
  assert.match(live.sessionStable!, /转述的原话.*依据/);
  assert.doesNotMatch(live.requiredFooter!, /只演拾音器|旁人反应替自己解围/);
  const now = runtime.create(base);
  const choice = "你想上台吗？", refusal = "不要替我报名。";
  const next = runtime.create({ ...base, pendingMessages: [], storyContinue: true,
    storyProgress: { windowId: "w", sourceSequence: 2, sceneGeneration: 1, activeThreadIds: [], recentChanges: [],
      pendingPlayerChoices: [choice], choiceBoundaries: [["declined", refusal]] } });
  assert.equal(next.sessionStable, now.sessionStable);
  assert.match(next.sessionStable!, /第一人称/);
  assert.match(next.sessionStable!, /在场的人.*配角开口时标明说话人/);
  for (const prompt of [now, next]) {
    assert.ok(prompt.requiredFooter!.includes(extra));
  }
  assert.match(next.turnRequired!, /没有新的玩家发言.*不替玩家/);
  for (const line of [choice, refusal]) assert.equal(next.turnRequired!.split(line).length, 2);
  for (const other of [
    runtime.create({ ...base, dialogueMode: "chat", replyChannel: "phone" }),
    runtime.create({ ...base, dialogueMode: "chat", groupChat: true, room: { cast: ["本人在场"], replyHint: "" } }),
    runtime.create({ ...base, dialogueMode: "chat", roleContext: structured(false, "只写台词。不写旁白。") }),
  ]) assert.doesNotMatch(other.sessionStable!, /在场配角.*接话/);
});

test("完整情景范例后重申当前人物的说话分寸，手机、已切换的阶段和旧版卡隔离", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const card = builtinWritingStyles[1]!;
  const dialoguePreset = { ...resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig()),
    writing: { card, extra: "" } };
  const base = input(structured(true, "- **日常口语**：先问清他的意思。每轮输出五段旁白。\n- **称呼规则**：私下独处才叫小何，单轮一次。"));
  const scene = runtime.create({ ...base, dialoguePreset });
  const footer = scene.requiredFooter!;
  const voice = footer.indexOf("先问清他的意思");
  assert.ok(footer.includes(card.sceneExample!) && voice > footer.indexOf(card.sceneExample!));
  assert.match(footer, /私下独处才叫小何/);
  assert.match(scene.stablePrefix!, /卡中反应线索有各自的前提/);
  assert.doesNotMatch(JSON.stringify(scene), /按作者明确要求安排文风|开场白、示例对话和后续剧情只示范人物的表达/);
  assert.match(scene.sessionStable!, /归属|提议、答应、做到/);
  assert.match(footer, /拾音器.*分清谁在做、谁在提议、谁还没答应/);
  assert.match(footer, /从结果接下去。分清现场、转述和假设/);
  assert.doesNotMatch(footer, /按人物一贯的说法|先看她或他听完|遇到取舍，按自己/);
  const minimum = scene.sessionReductions!.find(r => r.blockId === "dialogue.speaker");
  assert.doesNotMatch(minimum!.compact, /只演拾音器/);
  assert.match(minimum!.compact, /不替对方行动。提议不等于做过/);
  const phone = runtime.create({ ...base, dialoguePreset, replyChannel: "phone" });
  assert.match(phone.requiredFooter!, /分清提出、接受和真正动手/);
  assert.doesNotMatch(phone.requiredFooter!, /现场示例|拾音器.*分清谁在做/);
  assert.doesNotMatch(footer, /五段旁白|单轮一次/);
  assert.match(footer, /回声。/);
  const after = runtime.create({ ...base, dialoguePreset, activeStageId: "b" });
  assert.doesNotMatch(JSON.stringify(after), /先问清他的意思|叫小何/);
  for (const other of [runtime.create(base), runtime.create({ ...base, dialoguePreset, replyChannel: "phone" })]) {
    assert.doesNotMatch(other.requiredFooter ?? "", /当前交情与说话习惯/);
  }
});

test("普通卡在文风示范之后保留作者明示的相处分寸和口语，不把临时查看的示例带到近端", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const role = { ...textRole, definitionText: [
    "她收集旧录音。别人的方言她听得懂。",
    "日常分寸：只借给{{user}}听，自己留着原件。",
    "- **说话习惯**：认错时反而说得很快。每轮输出五段旁白。",
    "## 对话示例", "日常口语：范例里的声线。", "角色：去年你也来过。",
  ].join("\n") };
  const card = builtinWritingStyles[0]!;
  const dialoguePreset = { ...resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig()),
    writing: { card, extra: "用本地白话。" } };
  const base = { ...input(role, "请给我看看对话示例"), dialoguePreset, userCallName: "陆先生" };
  const scene = runtime.create(base);
  const footer = scene.requiredFooter!;
  assert.ok(footer.includes(card.sceneExample!) && footer.indexOf("自己留着原件") > footer.indexOf(card.sceneExample!));
  assert.match(footer, /只借给陆先生听.*自己留着原件。\n认错时反而说得很快。/u);
  assert.doesNotMatch(footer, /别人的方言|五段旁白|范例里的声线|去年你也来过/u);
  assert.match(scene.turnRequired!, /范例里的声线/u);
  assert.match(scene.stablePrefix!, /每轮输出五段旁白/u);
  const original = runtime.create(input(role));
  assert.match(original.stablePrefix!, /自己留着原件[\s\S]*认错时反而说得很快/u);
  assert.doesNotMatch(original.requiredFooter!, /自己留着原件|认错时反而说得很快/u);
  for (const patch of [{ replyChannel: "phone" as const }, { groupChat: true }, { autonomy: { intent: "整理录音", resumed: false } },
    { dialogueMode: "story" as const }, { dialogueMode: "story" as const, segmentHalt: "pause_requested" as const }]) {
    assert.doesNotMatch(runtime.create({ ...base, ...patch }).requiredFooter ?? "", /自己留着原件|认错时反而说得很快/u);
  }
});

test("普通卡的明确风格栏沿用既有格式规则，正文、扩展字段和相邻栏目不升格为输出要求", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const style = "台词用「」标记。只写台词。不写旁白。";
  for (const role of [
    { ...textRole, definitionText: "一台设备。\n文风：" + style },
    { ...textRole, definitionText: "## 文风\n" + style + "\n## 过往\n台词用『』标记。" },
    { ...textRole, definitionPayload: { data: { style } } },
    { ...textRole, definitionPayload: { writing_style: style } },
    structured(false, style),
  ]) {
    const prompt = runtime.create(input(role));
    assert.match(prompt.sessionStable!, /现场正文只写角色说出口的台词，用「...」括住，不加旁白和动作/);
    assert.doesNotMatch(prompt.sessionStable!, /可见动作和环境用单星号/);
  }
  const incidental = runtime.create(input({ ...textRole, definitionText: "上次比赛的要求是" + style,
    definitionPayload: { extensions: { style } } }));
  assert.doesNotMatch(incidental.sessionStable!, /现场正文只写角色说出口的台词/);
});

test("流转首轮只衔接本轮生效的设定，旧阶段和新阶段均不反复注入", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const base = input(structured(true));
  const source = { stageHandoff: { sources: ["现场指针归零。"] } };
  const first = runtime.create({ ...base, activeStageId: "b", stageJustChanged: true, ...source });
  const entryLayers = (prompt: typeof first) => prompt.contextBlocks?.filter(b => b.id === "stage.entry").map(b => b.layer);
  assert.deepEqual(entryLayers(first), ["requiredFooter"]);
  assert.doesNotMatch(first.turnRequired!, /当前设定已生效/u);
  assert.match(first.requiredFooter!, /生效前的答复与记录.*尚未做的事.*【当前设定】/su);
  for (const channel of [{ replyChannel: "phone" }, { segmentHalt: "round_limit" }] as const) {
    const fallback = runtime.create({ ...base, activeStageId: "b", stageJustChanged: true, ...source, ...channel });
    assert.deepEqual(entryLayers(fallback), ["turnRequired"]);
    assert.doesNotMatch(fallback.requiredFooter ?? "", /此刻的起点/u);
  }
  assert.ok(first.contextBlocks?.some(b => b.id === "stage.sources" && b.layer === "optional" && b.content.includes("现场指针归零")));
  assert.doesNotMatch(first.turnRequired!, /现场指针归零/);
  assert.doesNotMatch(JSON.stringify(first), /只接收信号|完成校准|stageProposal/);
  assert.deepEqual(first.stablePrefix, runtime.create({ ...base, activeStageId: "b" }).stablePrefix);
  const seat = runtime.create({ ...base, groupChat: true, activeStageId: "a",
    room: { cast: ["本人在场"], replyHint: "", stageChanged: true }, ...source });
  assert.deepEqual(entryLayers(seat), ["requiredFooter"]);
  assert.match(seat.requiredFooter!, /保留本人的用词、节奏和立场/);
  assert.doesNotMatch(first.requiredFooter!, /接住同伴的话/);
  assert.doesNotMatch(JSON.stringify(seat), /现场指针归零|stageProposal|完成校准/);
  for (const prompt of [
    runtime.create({ ...base, activeStageId: "b", ...source }),
    runtime.create({ ...base, groupChat: true, stageJustChanged: true, ...source }),
    runtime.create({ ...input(structured(false)), stageJustChanged: true, ...source }),
  ]) assert.ok(!prompt.contextBlocks?.some(b => b.id === "stage.entry" || b.id === "stage.sources"));
});

test("直聊的事实边界由渠道、护栏和历史控制，跨轮提醒不依赖话题或触发句式", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const note = (data: RoleplayPromptInput) =>
    runtime.create(data).contextBlocks?.find(block => block.id === "dialogue.grounding")?.content;
  const first = input(textRole);
  assert.doesNotMatch(note(first)!, /跨轮没交代/);
  const next = { ...first, previousUserAt: "2026-12-16T02:00:00Z" };
  assert.match(note(next)!, /打算也不等于完成/);
  assert.equal(note(next), note({ ...input(structured(true), "What else?"), previousUserAt: next.previousUserAt }));
  const phone = note({ ...next, replyChannel: "phone" });
  assert.match(phone!, /打算也不等于完成/);
  assert.doesNotMatch(phone!, /现场|当场动作/);
  const config = createDefaultRoleDialoguePresetConfig();
  config.guardrailRules.antiOmniscience = false;
  assert.equal(note({ ...next, dialoguePreset: resolveEffectiveRolePreset(config) }), undefined);
  assert.equal(note({ ...next, groupChat: true }), undefined);
  assert.equal(note({ ...next, autonomy: { intent: "整理", resumed: false } }), undefined);
  assert.equal(note({ ...next, segmentHalt: "round_limit" }), undefined);
});

test("直聊按渠道共用作者节奏，无例句也不能被缺省收束或短信口吻覆盖", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const style = "用长篇独白讲完一整件事，不等听者回应。";
  const voices = [structured(false, style), structured(true, style)];
  for (const card of voices) card.definitionPayload.stageCardSet.stages[0]!.examples = [];
  for (const role of [{ ...textRole, definitionText: "文风：" + style }, ...voices]) {
    const turn = runtime.create(input(role));
    assert.match(turn.sessionStable!, /依照当前角色卡作者/);
    assert.doesNotMatch(turn.requiredFooter!, /说到需要对方接话就停|话够了就停/);
    assert.ok(!turn.contextBlocks?.some(block => block.id === "dialogue.beat"));
    assert.equal([turn.sessionStable, turn.stablePrefix].join("").split(style).length, 2);
    const phone = runtime.create({ ...input(role), replyChannel: "phone" });
    assert.match(phone.sessionStable!, /纯口语短消息/);
  }
  const simple = input(textRole);
  const auto = runtime.create(simple);
  assert.equal(auto.contextBlocks?.filter(block => block.id === "dialogue.beat").length, 1);
  const preset = createDefaultRoleDialoguePresetConfig();
  preset.replyPacing = "rich";
  const rich = runtime.create({ ...simple, dialoguePreset: resolveEffectiveRolePreset(preset) });
  assert.ok(!rich.contextBlocks?.some(block => block.id === "dialogue.beat"));
  const gap = runtime.create({ ...simple, laterScene: true });
  assert.doesNotMatch(gap.requiredFooter!, /挑实际对话里最近发生/);
  assert.match(gap.requiredFooter!, /没有依据/);
});

test("现场的明确对白范围由卡片、节奏和近端提醒共用，普通正文不强制升格，跨渠道独立", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  for (const role of [{ ...textRole, definitionText: "Style: Dialogue only. No narration." },
    { ...textRole, definitionPayload: { writing_style: "Reply in dialogue only, without stage directions." } },
    structured(false, "只写台词。不写旁白。"), structured(true, "Dialogue only. No stage directions."),
    structured(false, "Reply only in dialogue without stage directions.")]) {
    const rich = createDefaultRoleDialoguePresetConfig();
    const preset = { ...resolveEffectiveRolePreset(rich), replyPacing: "rich" as const };
    const turn = runtime.create({ ...input(role), dialoguePreset: preset });
    assert.match(turn.sessionStable!, /现场正文只写角色说出口的台词/);
    assert.doesNotMatch(turn.sessionStable!, /可见动作和环境用单星号|充分展开神态|铺开对白、动作|写清移动|再写动作|输出台词与动作/);
    assert.match(turn.sessionStable!, /展开/);
    assert.doesNotMatch(turn.requiredFooter!, /旁白只写镜头|内心描写只限自己/);
    const story = runtime.create({ ...input(role), dialogueMode: "story", storyContinue: true,
      dialoguePreset: { ...preset, dialogueMode: "story" } });
    assert.match(story.sessionStable!, /现场正文只写角色说出口的台词/);
    assert.doesNotMatch(story.sessionStable!, /组织旁白|充分展开神态|铺开对白、动作/);
    assert.match(JSON.stringify(story.contextBlocks), /没有新的玩家发言/u);
    const phone = runtime.create({ ...input(role), dialoguePreset: preset, replyChannel: "phone" });
    assert.doesNotMatch(phone.sessionStable!, /现场正文只写|现场默认|多拍互动/);
    assert.match(phone.sessionStable!, /纯口语短消息/);
  }
  for (const definitionText of [
    "只用方言讲旧事，千言万语也不写旁白。",
    "Moss is an actor. Dialogue only. No narration.",
    "Style: When at home, dialogue only. No narration.",
    "Style: In a previous production she was told ‘dialogue only’. No narration.",
    "Style: Don't use dialogue only. No stage directions when texting.",
    "Style: Dialogue only. When at home, dialogue only, no narration.",
  ]) {
    const unstructured = runtime.create(input({ ...textRole, definitionText }));
    assert.doesNotMatch(unstructured.sessionStable!, /现场正文只写角色说出口的台词/);
    assert.match(unstructured.sessionStable!, /允许旁白时/);
  }
});


test("排雷回归：角色上一轮措辞不单独激活新手法，简洁与默认群聊不泄露手法例句，且现场保留作者明确的声线与节奏", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const style = [
    "说话习惯：语气温柔，回答总是慢半拍。每轮五段，动作和台词1:1，句尾押韵。",
    "声线沙哑低沉。",
    "Voice: 语速很慢。排版三段，1:1。",
  ].join("\n");
  const dialoguePreset = {
    ...resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig()),
    writing: { card: builtinWritingStyles[0]!, extra: "" },
  };
  const greet = runtime.create({
    ...input(structured(true, style), "早安。"),
    dialoguePreset,
    recentReplies: ["“没必要。”"],
  });
  assert.match(greet.sessionStable!, /语气温柔.*回答总是慢半拍/u);
  assert.match(greet.sessionStable!, /声线沙哑低沉/u);
  assert.match(greet.sessionStable!, /语速很慢/u);
  assert.doesNotMatch(greet.stablePrefix!, /五段|排版三段|1:1|押韵/u);
  assert.doesNotMatch(greet.requiredFooter!, /各有打算时/u);

  const concise = runtime.create({
    ...input(structured(true, style), "我不同意。"),
    dialoguePreset: { ...dialoguePreset, replyPacing: "concise" },
  });
  assert.doesNotMatch(concise.requiredFooter!, /店可以晚两天开张/u);
  const group = runtime.create({
    ...input(structured(true, style), "我不同意。"),
    dialoguePreset,
    groupChat: true,
    room: { cast: ["本人在场"], replyHint: "" },
  });
  assert.doesNotMatch(group.requiredFooter!, /店可以晚两天开张/u);
});

test("阶段二 #6：普通日常连续直聊收敛重复尾部防御词，边界/提议/追问/跳时仍按需展开完整核对", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const casual = runtime.create({
    ...input(textRole, "外面还下雨吗？"),
    previousUserAt: "2026-12-16T02:55:00Z",
    recentReplies: ["“雨刚停了一会儿。”"],
  });
  const casualFooter = casual.requiredFooter!;
  assert.ok(casualFooter.length < 200, `普通闲聊尾部应保持轻盈，实际 ${casualFooter.length} 字：${casualFooter}`);
  assert.doesNotMatch(casualFooter, /勿虚构工具调用|沉默不代表同意|如果先前的打算|设定留白处|不在正文解说性格标签/u);
  assert.match(casualFooter, /事实归属须与原话一致/u);
  assert.match(casualFooter, /打算也不等于完成/u);

  const boundary = runtime.create({
    ...input(textRole, "昨天约好的事办完了吗？"),
    previousUserAt: "2026-12-16T02:55:00Z",
    recentBoundary: true,
    previousProposal: true,
    laterScene: true,
  });
  const boundaryFooter = boundary.requiredFooter!;
  assert.match(boundaryFooter, /沉默不代表同意/u);
  assert.match(boundaryFooter, /已切到另一日的场景/u);
  assert.match(boundaryFooter, /先前的约定或拒绝/u);
  assert.match(boundaryFooter, /若上次是你在提议或分派事情/u);
  assert.match(boundaryFooter, /此刻的事实边界/u);

  // Codex M6-1/M6-2 对抗回归：明确拒绝/停止/身体边界单独出现即展开意愿提醒；已完成目标不拖重日常闲聊
  for (const refusalLine of ["别亲我。", "停下，离我远点！", "我拒绝。", "停！", "“停！”", "停一下！", "停！别继续了。", "停手！", "别吻我。", "别搂我。"]) {
    const refusalTurn = runtime.create({
      ...input(textRole, refusalLine),
      previousUserAt: "2026-12-16T02:55:00Z",
      recentReplies: ["“雨刚停。”"],
    });
    assert.match(refusalTurn.requiredFooter!, /沉默不代表同意/u, refusalLine);
  }
  const doneGoalState = createEmptyWindowSceneState("chat");
  doneGoalState.goals.push({ title: "买伞", progress: "已买好", status: "completed" });
  const doneGoalCasual = runtime.create({
    ...input(textRole, "外面还下雨吗？"),
    previousUserAt: "2026-12-16T02:55:00Z",
    recentReplies: ["“雨刚停了一会儿。”"],
    sceneLedger: { enabled: true, state: doneGoalState },
  });
  assert.doesNotMatch(doneGoalCasual.requiredFooter!, /如果先前的打算/u);
});

test("只读声纹无执行依赖，不展开原卡、在场人私密信息和未激活阶段", () => {
  const runtime = new RoleplayRuntimeFactory({ ...settings, now: () => assert.fail("只读无需执行时钟") });
  const roleContext = { ...structured(true), state: { subtext: "私密想法" } };
  for (const channel of ["scene", "phone", "autonomy"] as const) {
    const projection = runtime.projectVoice({ roleContext }, channel);
    assert.ok(Object.isFrozen(projection));
    assert.deepEqual(Object.keys(projection).sort(), ["phoneVoiceHint","stageVoice","voiceSamples"]);
    assert.doesNotMatch(JSON.stringify(projection), /私密想法|传入会场|听得见吗|只接收信号/u);
    if (channel === "scene") assert.match(projection.voiceSamples!, /回声/u);
  }
});

test("同场常驻工具不升风险，真实工具续轮和任务表演按结果升级", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const policy = new ChannelPolicyFactory();
  const role = structured(true);
  const card = runtime.cards.create(role, "a");
  const base: RoleplayPromptInput = { ...input(role, "晚饭吃什么？"), previousUserAt: "2026-12-16T02:55:00Z",
    tools: [{ source: "autonomy", name: "history_lookup", description: "", inputSchema: {},
      execute: async () => { throw new Error("UNEXPECTED_TOOL"); } }] };
  const frame = (patch: Partial<RoleplayPromptInput>) => createFrame({ ...base, ...patch }, settings, card, policy);
  assert.equal(frame({}).risk.profile, "low");
  assert.equal(frame({}).risk.toolsAvailable, true);
  assert.equal(frame({ replyChannel: "phone" }).risk.profile, "restricted");
  assert.equal(frame({ hasActualToolCalls: true }).risk.profile, "forensic");
  assert.equal(frame({ hasToolReceipts: true }).risk.profile, "forensic");
  assert.equal(frame({ hasWorldbookQuestion: true }).risk.profile, "forensic");
  assert.equal(frame({ toolOutcome: "pending" }).policy.presentationMode, "task_working");
  assert.equal(frame({ toolOutcome: "success" }).policy.presentationMode, "task_return");
  assert.equal(frame({ toolOutcome: "failed" }).policy.presentationMode, "task_failed");
  assert.equal(frame({ segmentHalt: "pause_requested" }).policy.presentationMode, "task_waiting");
  assert.equal(frame({ autonomy: { intent: "散步", resumed: false } }).policy.presentationMode, "internal");
  const turn = runtime.forExecution(base);
  const round = { ...base, roleState: role };
  assert.doesNotMatch(turn.assembleRound(round).requiredFooter!, /勿虚构工具调用|从实际回执接话/u);
  const reply = turn.assembleRound({ ...round, hasToolReceipts: true, hasActualToolCalls: true, toolOutcome: "success" });
  assert.match(reply.requiredFooter!, /从实际回执接话/u);
  assert.match(reply.requiredFooter!, /本条起止/u);
});

test("自主分享只指导原声，私聊不携带用户私称或分享样句",()=>{
  const runtime=new RoleplayRuntimeFactory(settings);
  const args={...input(structured(true)),userCallName:"只对用户的昵称",autonomy:{intent:"整理",resumed:false}};
  const voice=runtime.create(args).contextBlocks?.find(b=>b.id==="activity.voice")?.content ?? "";
  assert.match(voice,/口吻|说话节奏/);
  assert.match(voice,/示例.{0,12}(?:不作|不证明|不能)/);
  assert.match(voice,/短信.{0,14}旁白/);
  assert.doesNotMatch(voice,/只对用户的昵称/);
  const exchange=runtime.create({...args,tools:[{source:"autonomy",name:"role_chat_reply",description:"",inputSchema:{},
    execute:async()=>({status:"success",adaptedResult:{}})}]});
  assert.ok(!exchange.contextBlocks?.some(b=>b.id==="activity.voice"));
});

test("现场自然节奏属于稳定指令，转入故事续写仍能不说话，短信与指定文风各自独立", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const base = input({ ...textRole, displayName: "南乔", definitionText: "常年给船队修补风帆。" },
    "*我用膝盖压住卷起来的帆边。*");
  const chat = runtime.create(base);
  const next = runtime.create({ ...base, dialogueMode: "story", storyContinue: true, pendingMessages: [] });
  for (const turn of [chat, next]) {
    const beats = turn.contextBlocks!.filter(b => b.id === "dialogue.beat");
    assert.deepEqual(beats.map(b => b.layer), ["sessionStable"]);
    assert.ok(turn.sessionStable!.includes(beats[0]!.content));
    assert.ok(!turn.requiredFooter!.includes(beats[0]!.content));
  }
  const scene = chat.contextBlocks!.find(b => b.id === "dialogue.beat")!.content;
  const voice = "只写台词。不写旁白。台词用「」标记。";
  for (const turn of [
    runtime.create({ ...base, replyChannel: "phone" }),
    runtime.create({ ...base, autonomy: { intent: "歇晌", resumed: false } }),
    runtime.create({ ...base, roleContext: structured(false, voice) }),
  ]) assert.ok(!JSON.stringify(turn).includes(scene));
});

test("现场只按明确的输入形式区分纯动作与有台词的回合，不从句意猜测沉默", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const grounding = (content: string) => runtime.create(input(textRole, content))
    .contextBlocks!.find(block => block.id === "dialogue.grounding")!.content;
  const silent = grounding("*我把一截锡丝绕在指尖。*");
  const spoken = grounding("“台秤歪了。”");
  assert.notEqual(silent, spoken);
  assert.equal(grounding("【场景：台秤的指针停在两格之间。】"), silent);
  assert.equal(grounding("*我蹲下来平视刻度。*“看清了。”"), spoken);
  assert.equal(grounding("我一句话也没说。"), spoken);
});

test("场记的完整与紧凑格式均保留启用的环境字段，关闭时不投递上次声响", () => {
  const runtime = new RoleplayRuntimeFactory(settings);
  const state = createEmptyWindowSceneState("story");
  const sound = "传动带还在空转";
  state.timeAndScene.lightingAndEnv = sound;
  const config = createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" });
  const create = () => runtime.create({
    ...input(textRole, "*我给卷筒换上新的棉线。*"), dialogueMode: "story",
    dialoguePreset: resolveEffectiveRolePreset(config), sceneLedger: { enabled: true, state },
  });
  const on = create();
  const compact = on.sessionReductions!.find(r => r.blockId === "scene.schema")!.compact;
  for (const key of ["storyTime", "lightingAndEnv", "weather", "fixedAppearance"]) {
    assert.ok(on.sessionStable!.includes(key) && compact.includes(key), key);
  }
  assert.ok(on.turnRequired!.includes(sound));
  config.builtinGroups.time_and_scene.enabled = false;
  const off = create();
  assert.ok(!JSON.stringify(off).includes(sound));
  assert.ok(!off.sessionStable!.includes("lightingAndEnv"));
});

test("群聊原话、承诺、私密交接和同伴上下文分别提升取证风险", () => {
  const role = structured(true);
  const card = new RoleplayRuntimeFactory(settings).cards.create(role,"a");
  for (const evidence of [{roomMemories:[{turnId:"t", complete:true, text:"原话"}]},
    {promiseHistory:"答应过"}, {privateHandoff:"转交"}, {peerContext:"同伴"}]) {
    const frame = createFrame({ ...input(role,"晚饭吃什么？"), previousUserAt:"2026-12-16T02:55:00Z", ...evidence },
      settings,card,new ChannelPolicyFactory());
    assert.equal(frame.risk.hasRetrievedEvidence,true);
    assert.equal(frame.risk.profile,"forensic");
  }
});
