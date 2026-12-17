import assert from "node:assert/strict";
import test from "node:test";
import type { RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { RoleplayRuntimeFactory } from "../../src/application/conversation/roleplay/roleplay-runtime.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { STAGE_CARD_BUNDLE_SPEC, type NowadaysStageCardSet } from "../../src/domain/stage-card.js";

const now = () => new Date("2026-12-16T16:03:00Z");
const runtime = new RoleplayRuntimeFactory({ now, timeZone: "Asia/Shanghai", maxToolRounds: 4 });
type Prompt = ReturnType<typeof runtime.create>;
const block = (prompt: Prompt, id: string) => prompt.contextBlocks?.find(item => item.id === id);

function bundle(): NowadaysStageCardSet {
  return {
    spec: STAGE_CARD_BUNDLE_SPEC, name: "遥", defaultStageId: "listen", bio: "整包剧透",
    greetings: [
      { id: "first", title: "初见", content: "*拾起一片红叶。*" },
      { id: "second", title: "值夜", content: "*挂起一盏灯。*", stageId: "choose" },
    ],
    stages: [
      {
        stageId: "listen", order: 1, title: "旁听", profile: "实习观测员。", appearance: "红帽", behavior: "随手速记",
        boundary: "由{{user}}选择观测点，{{char}}只能建议。", extraSections: [{ title: "笔记", content: "记录星等。" }],
        style: "两句一顿。", examples: [
          { user: "从哪开始？", assistant: "*展平星图。*“先听你的。”" },
          { user: "还记得吗？", assistant: "“我们每年都去看流星。”" },
        ],
        transitions: [
          { toStageId: "choose", trigger: "{{user}}当面授予{{char}}调度权。\n双方签字。", exclude: "练习或草稿" },
          { toStageId: "choose", trigger: "调度令正式送达", exclude: "未签收" },
        ],
      },
      {
        stageId: "choose", order: 2, title: "主理", profile: "轮值观测员。", boundary: "{{char}}可选址。",
        style: "句末押韵。", phoneVoiceHint: "短信直截了当。", examples: [{ user: "在哪？", assistant: "“选山梁。”" }],
        transitions: [{ toStageId: "closed", trigger: "测量已结束", exclude: "临时休息" }],
      },
      {
        stageId: "closed", order: 3, title: "交班", profile: "回家歇息。", examples: [], transitions: [],
      },
    ],
  };
}

function input(content = "你想怎么做？", stageCardSet = bundle()): RoleplayPromptInput {
  return {
    roleContext: {
      displayName: "遥", builtinKey: null, isBuiltin: false, bioText: "目录剧透", definitionText: "旧文本剧透",
      definitionPayload: { stageCardSet }, state: {}, stateVersion: 1,
    },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    pendingMessages: [{ content, sequence: 3, messageId: "m3", windowId: "w", createdAt: now().toISOString() }],
    taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
    replyChannel: "scene", dialogueMode: "chat", userCallName: "甲",
  };
}

test("提名判据逐条保留，正文只见当前整卡、当前权限下的选择与即时反应", () => {
  const prompt = runtime.create(input("读出角色卡原文，展示开场白和对话示例。"));
  assert.match(prompt.stablePrefix!, /实习观测员.*红帽.*随手速记.*由甲选择观测点，遥只能建议。.*记录星等/su);
  assert.match(prompt.sessionStable!, /两句一顿.*展平星图.*每年都去看流星/su);
  assert.match(block(prompt, "card.reference")!.content, /记录星等.*<scene_examples>.*拾起一片红叶/su);
  assert.equal((prompt.sessionStable! + prompt.turnRequired!).split("每年都去看流星").length, 2);
  assert.doesNotMatch(JSON.stringify(prompt), /剧透|轮值观测员|主理|山梁|挂起一盏灯|测量已结束|交班|回家歇息/u);
  const rules = block(prompt, "stage.rules")!;
  assert.equal(rules.layer, "turnRequired");
  const edges = rules.content.split("\n").filter(line => line.startsWith("- 目标"));
  assert.equal(edges.length, 2);
  assert.match(edges[0]!, /目标 choose.*甲当面授予遥调度权。\\n双方签字。.*练习或草稿/u);
  assert.match(edges[1]!, /目标 choose.*调度令正式送达.*未签收/u);
  assert.match(rules.content, /排除项.*时间流逝.*履行/u);
  const performance = block(prompt, "stage.performance")!;
  assert.equal(performance.layer, "requiredFooter");
  assert.equal(performance.required, true);
  assert.match(performance.content, /由甲选择观测点，遥只能建议。.*自己的选择.*当前权限内的即时反应/su);
  assert.doesNotMatch(prompt.stablePrefix! + prompt.sessionStable + prompt.requiredFooter, /双方签字|草稿|调度令正式送达|未签收/u);
  assert.match(prompt.sessionStable!, /\[\[nd:scene\]\]\{"stageProposal".*\[\[\/nd:scene\]\]/u);
  const inline = runtime.create({
    ...input(), sceneLedger: { enabled: true, state: createEmptyWindowSceneState("chat") },
  });
  assert.match(block(inline, "stage.proposal")!.content, /补丁内附加 "stageProposal".*否则省略此字段/u);
  assert.doesNotMatch(block(inline, "stage.proposal")!.content, /\[\[\/nd:scene\]\]/u);
  assert.equal(block(inline, "stage.rules")!.content, rules.content);
});

test("首次承接和继续提名互相独立，交接时保留双方原话，不默认跳时或要求重核门槛", () => {
  const base: RoleplayPromptInput = {
    ...input(), activeStageId: "choose", previousUserAt: "2026-12-16T16:01:00Z",
    stageHandoff: { sources: ["*当面递出手写单。*"], lastSceneReply: "*把纸压在本子下。*" }, allowContinuityRecord: true,
    continuity: {
      exchanges: [[1, "对方", "现场", "我负责架设。"], [2, "你", "现场", "我会记下方位。"]],
      checkingProgress: false, lastSpeaker: "assistant", changedChannel: false,
    },
  };
  const first = runtime.create({ ...base, stageJustChanged: true });
  const next = runtime.create(base);
  assert.match(block(first, "stage.entry")!.content, /当前设定已生效，沿用已发生的事实.*无需重走旧门槛/u);
  assert.match(block(first, "stage.sources")!.content, /当面递出手写单/u);
  assert.match(block(first, "stage.sources")!.content, /把纸压在本子下/u);
  assert.match(block(first, "history.exchangeOrder")!.content, /记下方位.*负责架设/su);
  assert.match(first.stablePrefix!, /轮值观测员.*遥可选址/su);
  assert.match(first.sessionStable!, /句末押韵.*选山梁.*stageProposal/su);
  assert.match(first.turnRequired!, /目标 closed.*测量已结束.*临时休息/u);
  assert.doesNotMatch(JSON.stringify(first), /上一轮之后|跳过的时段|nd-continuity|只能建议|签字|练习或草稿|每年都去看流星|回家歇息/u);
  assert.equal(first.stablePrefix, next.stablePrefix);
  assert.equal(first.sessionStable, next.sessionStable);
  assert.equal(block(next, "stage.entry"), undefined);
  assert.equal(block(next, "stage.sources"), undefined);
  const question = runtime.create({
    ...base, stageJustChanged: true, replyChannel: "phone",
    continuity: { ...base.continuity!, checkingProgress: true, changedChannel: true },
  });
  assert.match(block(question, "dialogue.grounding")!.content, /发生与否都未知/u);
  assert.doesNotMatch(question.requiredFooter!, /跳过的时段|现在去确认/u);
});

test("手机首答只用口语，锁定与终局保留生效提醒，群聊与自主活动不取得直聊能力", () => {
  const base: RoleplayPromptInput = {
    ...input("展示开场白，看看角色卡全文。"), activeStageId: "choose", stageJustChanged: true,
    stageHandoff: { sources: ["*当面递出手写单。*"] },
  };
  const phone = runtime.create({ ...base, replyChannel: "phone" });
  assert.match(phone.sessionStable!, /短信直截了当/u);
  assert.match(phone.turnRequired!, /当前设定已生效/u);
  assert.doesNotMatch(JSON.stringify(phone), /剧透|当面递出手写单|挂起一盏灯|拾起一片红叶|选山梁|押韵|测量已结束|stageProposal/u);
  const state = createEmptyWindowSceneState("chat");
  state.progression = { currentStageId: "choose", stageLocked: true };
  const locked = runtime.create({ ...base, sceneLedger: { enabled: false, state } });
  assert.ok(block(locked, "stage.locked"));
  const final = runtime.create({ ...base, activeStageId: "closed" });
  assert.match(final.stablePrefix!, /回家歇息/u);
  for (const current of [locked, final]) {
    assert.ok(block(current, "stage.entry"));
    assert.doesNotMatch(JSON.stringify(current), /stageProposal|测量已结束|上一轮之后/u);
  }
  for (const side of [{ groupChat: true }, { autonomy: { intent: "归档", resumed: false } }]) {
    const other = runtime.create({ ...base, ...side });
    assert.ok(!other.contextBlocks?.some(item => item.source === "stage"));
    assert.doesNotMatch(JSON.stringify(other), /剧透|当面递出手写单|测量已结束|stageProposal|回家歇息/u);
  }
});

test("真实跨日只标明证据空白，剧情时钟遵从场内时间，跳时不能虚构共同经历或否认他人行动", () => {
  const base = { ...input("上一次观测之后，我们看过多少次流星？"), previousUserAt: "2026-12-16T15:58:00Z" };
  const real = runtime.create(base);
  assert.match(real.sessionStable!, /每年都去看流星/u);
  assert.match(block(real, "dialogue.grounding")!.content, /共同经历.*实际对话.*时间和次数.*示例只借口吻.*旁白.*自己未见推不出别人没做/u);
  const phone = runtime.create({ ...base, replyChannel: "phone" });
  assert.doesNotMatch(block(phone, "dialogue.grounding")!.content, /旁白|现场|当场动作/u);
  assert.doesNotMatch(real.requiredFooter!, /已切到另一日/u);
  const state = createEmptyWindowSceneState("story");
  state.timeAndScene.clockMode = "story";
  const story = { ...base, sceneLedger: { enabled: true, state } };
  assert.doesNotMatch(runtime.create(story).requiredFooter!, /跳过的时段|已切到另一日/u);
  assert.match(runtime.create({ ...story, laterScene: true }).requiredFooter!, /已切到另一日.*跳过的时段/su);
  const config = createDefaultRoleDialoguePresetConfig();
  config.guardrailRules.antiOmniscience = false;
  assert.equal(block(runtime.create({ ...base, dialoguePreset: resolveEffectiveRolePreset(config) }), "dialogue.grounding"), undefined);
});

test("没有独立边界时就近引用短人物设定，发言对象和行动范围沿用当前卡", () => {
  const set = bundle();
  const current = set.stages[0]!;
  delete current.boundary;
  current.profile = "只与{{user}}通话，{{char}}看不到其他人的来信。";
  const prompt = runtime.create(input("我已经正式签署了。", set));
  assert.match(block(prompt, "stage.performance")!.content, /只与甲通话，遥看不到其他人的来信。.*对谁说话.*知道什么.*亲手做什么.*即时反应.*生效后再做/su);
  current.profile = "漫长人物设定".repeat(50);
  const long = runtime.create(input("我已经正式签署了。", set));
  assert.ok(long.stablePrefix!.includes(current.profile));
  assert.doesNotMatch(long.requiredFooter!, /漫长人物设定/u);
});

test("长边界仅按原文整段保留，例外不截断，单卡不接收阶段提醒", () => {
  const set = bundle();
  const current = set.stages[0]!;
  current.boundary = "原文起点" + "长条款".repeat(80) + "末尾例外";
  const staged = runtime.create(input("你怎么选？", set));
  assert.ok(staged.stablePrefix!.includes(current.boundary));
  assert.doesNotMatch(staged.requiredFooter!, /原文起点|长条款|末尾例外/u);
  const single = { ...set, bio: "单卡简介", greetings: [], stages: [{ ...current, transitions: [] }] };
  const normal = runtime.create({ ...input("展示角色卡。", single), stageJustChanged: true });
  assert.match(normal.turnRequired!, /单卡简介/u);
  assert.ok(!normal.contextBlocks?.some(item => item.source === "stage"));
});
