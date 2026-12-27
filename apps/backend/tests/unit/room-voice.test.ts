import assert from "node:assert/strict";
import test from "node:test";
import { RoleplayRuntimeFactory } from "../../src/application/conversation/roleplay/roleplay-runtime.js";
import { buildSceneOutputInstructions } from "../../src/application/conversation/roleplay/context/scene-output.js";
import type { RoleContext, RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";

const runtime = new RoleplayRuntimeFactory({
  now: () => new Date("2026-01-01T10:00:00Z"), timeZone: "Asia/Shanghai", maxToolRounds: 3,
});
const preset = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig());
const role: RoleContext = {
  displayName: "阿舟", builtinKey: null, isBuiltin: false, bioText: "",
  definitionText: "在码头修船。", definitionPayload: {}, state: {}, stateVersion: 1,
};
const room = { cast: ["两人在场"], replyHint: "回答对方的问题。" };
const staged = {
  ...role, definitionPayload: { stageCardSet: {
    spec: STAGE_CARD_BUNDLE_SPEC, name: role.displayName, defaultStageId: "a", greetings: [],
    stages: [
      { stageId: "a", order: 1, title: "学徒", profile: "做事很慢。",
        style: "说话方式：只在私下打趣。禁止说反话。平时简短。A_LABEL。\n日常以现代白话为主。",
        phoneVoiceHint: "手机上直截了当。", examples: [{ user: "例句", assistant: "「示例里的船号。」" }],
        transitions: [{ toStageId: "b", trigger: "考试通过" }] },
      { stageId: "b", order: 2, title: "船长", profile: "接手了新船。\n口吻：俏皮。B_LABEL。",
        examples: [], transitions: [] },
    ],
  } },
};

function build(patch: Partial<RoleplayPromptInput> = {}) {
  return runtime.create({
    roleContext: role, groupChat: true, room, dialoguePreset: preset, dialogueMode: "story", replyChannel: "scene",
    pendingMessages: [], recallBriefs: [], recallWarning: null, skillBriefs: [], tools: [], warnings: [],
    taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null, ...patch,
  });
}
function hint(patch: Partial<RoleplayPromptInput>) {
  return build(patch).contextBlocks?.find(b => b.id === "group.voice")?.content ?? "";
}

test("群聊场记只写自己的交接结果，小上下文与完整场记一致，单聊仍可记录双方", () => {
  const config = createDefaultRoleDialoguePresetConfig();
  config.builtinGroups.present_and_spatial.enabled = true;
  const dialoguePreset = resolveEffectiveRolePreset(config);
  const member = buildSceneOutputInstructions(dialoguePreset, role.displayName, undefined, true);
  for (const text of [member.full, member.compact]) {
    assert.match(text, /本人最后的 position 和 holding.*其他成员由各自更新/u);
    assert.doesNotMatch(text, /同步更新双方/u);
  }
  const group = build({ dialoguePreset }).sessionStable!;
  const ending = (patch: Partial<RoleplayPromptInput>) =>
    build({ dialoguePreset, ...patch }).contextBlocks?.find(b => b.id === "dialogue.reminders")?.content ?? "";
  assert.ok(ending({}).includes('[[nd:scene]]{}[[/nd:scene]]'));
  assert.match(ending({}), /移动或拿放物品.*upsertPresent.*"kind":"role"/u);
  assert.doesNotMatch(ending({ replyChannel: "phone" }), /nd:scene|upsertPresent/u);
  assert.doesNotMatch(ending({ groupChat: false }), /移动或拿放物品/u);
  assert.match(group, /本人最后的 position 和 holding/u);
  assert.match(group, /"upsertPresent":\[\{"name":"阿舟"/u);
  assert.doesNotMatch(group, /同步更新双方/u);
  const direct = build({ dialoguePreset, groupChat: false }).sessionStable!;
  assert.match(direct, /同步更新双方/u);
  assert.doesNotMatch(direct, /边聊边办|其他成员由各自更新/u);
  config.builtinGroups.present_and_spatial.enabled = false;
  config.builtinGroups.time_and_scene.enabled = true;
  assert.doesNotMatch(ending({ dialoguePreset: resolveEffectiveRolePreset(config) }), /upsertPresent/u);
  const timeOnly = buildSceneOutputInstructions(resolveEffectiveRolePreset(config), role.displayName, undefined, true);
  for (const text of [timeOnly.full, timeOnly.compact, build({ dialoguePreset, replyChannel: "phone" }).sessionStable!]) {
    assert.doesNotMatch(text, /本人最后的 position|upsertPresent/u);
  }
});

test("只有本席还拿着东西时考虑腾手，未核实的现场、纯台词、手机和关闭空间守则时不提醒", () => {
  const config = createDefaultRoleDialoguePresetConfig();
  config.builtinGroups.present_and_spatial.enabled = true;
  const dialoguePreset = resolveEffectiveRolePreset(config);
  const state = createEmptyWindowSceneState("story");
  const sceneLedger = { enabled: true, state };
  const cue = (patch: Partial<RoleplayPromptInput> = {}) =>
    build({ sceneLedger, dialoguePreset, ...patch }).contextBlocks?.find(b => b.id === "group.holding")?.content ?? "";
  state.present.push({ kind: "role", name: "别人", position: "", action: "", holding: "旧报纸", subtext: "", mood: "", appearanceDelta: "" });
  assert.equal(cue(), "");
  state.present[0]!.name = role.displayName;
  assert.match(cue(), /收好.*不再算手持.*upsertPresent.*holding.*空手填 ""/u);
  assert.doesNotMatch(cue(), /报纸/u);
  for (const patch of [{ replyChannel: "phone" as const }, { laterScene: true }, { returningFromPhone: true },
    { roleContext: { ...role, definitionText: "文风：只写台词，不写旁白。" } }, { sceneLedger: { ...sceneLedger, incomplete: true } },
    { dialoguePreset: { ...dialoguePreset, guardrailRules: { ...dialoguePreset.guardrailRules, spatialContinuity: false } } },
    { dialoguePreset: { ...dialoguePreset, guardrailsEnabled: false } }]) assert.equal(cue(patch), "");
  state.present[0]!.holding = "";
  assert.equal(cue(), "");
});

test("文风池里为当前席位保留口吻样本，不把私下称谓当作群里叫人的示范", () => {
  const set = structuredClone(staged);
  const card = set.definitionPayload.stageCardSet.stages[0]!;
  card.profile = "二人独处才唤对方小船长。";
  card.examples = [{ user: "例句", assistant: "「小船长，再睡一会儿。」「我想留到涨潮。」「交给我吧，小船长。」" }];
  const options = { roleContext: set, activeStageId: "a", dialoguePreset: {
    ...preset, writing: { card: builtinWritingStyles[0]!, extra: "" },
  } };
  const group = build(options);
  assert.match(group.requiredFooter!, /只参考用词和断句.*我想留到涨潮/u);
  assert.doesNotMatch(group.requiredFooter!, /小船长/u);
  assert.match(build({ ...options, groupChat: false }).requiredFooter!, /小船长，再睡一会儿/u);
  assert.doesNotMatch(build({ ...options, replyChannel: "phone" }).requiredFooter!, /留到涨潮/u);
});

test("角色表达沿用当前阶段和渠道，不根据口吻关键词追加另一套性格", () => {
  const current = { roleContext: staged, activeStageId: "a" };
  assert.match(JSON.stringify(build(current)), /A_LABEL/u);
  assert.doesNotMatch(JSON.stringify(build(current)), /B_LABEL/u);
  const phone = { ...current, replyChannel: "phone" as const };
  assert.match(build(phone).sessionStable!, /手机上直截了当/u);
  assert.doesNotMatch(JSON.stringify(build(phone)), /A_LABEL|B_LABEL|示例里的船号/u);
  const next = { ...current, activeStageId: "b", room: { ...room, stageChanged: true } };
  assert.match(JSON.stringify(build(next)), /B_LABEL/u);
  assert.doesNotMatch(JSON.stringify(build(next)), /A_LABEL|示例里的船号/u);
  for (const patch of [current, phone, next]) assert.equal(hint(patch), "");

  for (const speech of ["听得出弦外之音。打趣时给自己讨点便宜。", "能听懂暗示。开玩笑时给自己争取点好处。", "话短，常留白。"]) {
    const set = structuredClone(staged);
    const stage = set.definitionPayload.stageCardSet.stages[0]!;
    stage.profile = "日常口语：" + speech;
    stage.phoneVoiceHint = "看见消息时第一句想说什么，就发那句。";
    const options = { ...phone, roleContext: set };
    assert.match(JSON.stringify(build(options)), /第一句想说什么/u);
    assert.equal(hint(options), "");
    assert.equal(hint({ ...options, replyChannel: "scene" }), "");
  }
});

test("跨演员重复须有两条独立正文，裁剪时可放弃提醒，同伴原文不回贴到任一层", () => {
  const first = "“等我忙完了再一起去。PEER_ONLY”";
  const second = "“等我忙完了再回来。”";
  assert.equal(hint({ room: { ...room, recentPeerReplies: [first] } }), "");
  const recent = { ...room, recentPeerReplies: [first, second] };
  const result = build({ room: recent });
  const voice = result.contextBlocks?.find(b => b.id === "group.voice");
  assert.equal(voice?.layer, "optional");
  assert.match(voice!.content, /开头很像/u);
  assert.doesNotMatch(JSON.stringify(result), /PEER_ONLY|等我忙完/u);
  assert.equal(result.stablePrefix, build().stablePrefix);
  assert.equal(result.sessionStable, build().sessionStable);
  assert.equal(hint({ room: { ...room, recentPeerReplies: ["不可以。", "可以吗？"] } }), "");
  const onePeer = { ...room, recentPeerReplies: [second] };
  assert.match(hint({ room: onePeer, recentReplies: [first] }), /开头很像/u);
  for (const reset of [{ laterScene: true }, { returningFromPhone: true }]) {
    assert.equal(hint({ room: onePeer, recentReplies: [first], ...reset }), "");
  }
  assert.doesNotMatch(hint({ roleContext: staged, room: { ...onePeer, stageChanged: true }, recentReplies: [first] }), /开头很像/u);
});

test("短答、同一话题和共同偏好不触发防复读，连续两个相同分句开头才提醒", () => {
  const sms = (...recentPeerReplies: string[]) => hint({ replyChannel: "phone", room: { ...room, recentPeerReplies } });
  assert.equal(sms("没借。", "没借。"), "");
  assert.equal(sms("没借，明天就回。", "没借，换家店试试。"), "");
  assert.equal(sms("我喜欢那种颜色。", "我也喜欢深色。"), "");
  assert.equal(sms("别急，慢慢来。", "你先休息。"), "");
  const cue = sms("没借，明早就回。", "没借，明早还要上班。");
  assert.match(cue, /语序/u);
  assert.doesNotMatch(cue, /明早|借|上班/u);
  assert.equal(sms("这轮到我签收。", "这轮到我签字。"), cue);
});

test("同幕重复的动作只在可表演动作的现场提醒，不给一次动作规定后续情节", () => {
  const first = "*拿起桌边的铅笔。*“找到了。”";
  const recent = { ...room, recentPeerReplies: [first, "*拿起桌边的茶杯。*“还热着。”"] };
  assert.match(hint({ room: recent }), /动作起笔相似/u);
  assert.equal(hint({ room: { ...room, recentPeerReplies: [first] } }), "");
  assert.doesNotMatch(hint({ room: recent, replyChannel: "phone" }), /动作|站位/u);
  const only = { ...role, definitionText: "文风：只写台词，不写旁白。" };
  const plain = build({ roleContext: only, room: recent });
  assert.match(plain.sessionStable!, /只写角色说出口的台词/u);
  assert.doesNotMatch(plain.sessionStable!, /可只用动作|边聊边办/u);
  assert.equal(hint({ roleContext: only, room: recent }), "");
  assert.equal(hint({ room: recent, dialoguePreset: {
    ...preset, guardrailRules: { ...preset.guardrailRules, antiRepetition: false },
  } }), "");
});

test("群聊守则分别控制人物取舍和防复读，直聊与任务收尾不带入，早前引文独立让出预算", () => {
  const options = { roleContext: staged, room: { ...room, recentPeerReplies: ["“今天过得怎么样？”", "“今天过得怎么样呀？”"],
    earlier: [{ turnId: "HIDDEN_KEY", text: "ROOM_ONLY" }] } };
  const antiOff = { ...preset, guardrailRules: { ...preset.guardrailRules, antiRepetition: false } };
  const driveOff = { ...preset, guardrailRules: { ...preset.guardrailRules, emotionalDrive: false } };
  assert.equal(hint({ ...options, dialoguePreset: antiOff }), hint({ roleContext: staged }));
  assert.match(hint({ ...options, dialoguePreset: driveOff }), /开头很像/u);
  assert.doesNotMatch(hint({ ...options, dialoguePreset: driveOff }), /细节/u);
  assert.equal(hint({ ...options, dialoguePreset: { ...preset, guardrailsEnabled: false } }), "");
  assert.equal(hint({ ...options, segmentHalt: "round_limit" }), "");
  const direct = build({ ...options, groupChat: false });
  assert.ok(!direct.contextBlocks?.some(b => b.id.startsWith("group.")));
  assert.doesNotMatch(JSON.stringify(direct), /ROOM_ONLY/u);
  const roomPrompt = build(options);
  const earlier = roomPrompt.contextBlocks?.find(b => b.id === "group.earlier");
  assert.equal(earlier?.layer, "optional");
  assert.match(earlier!.content, /ROOM_ONLY/u);
  assert.doesNotMatch(JSON.stringify(roomPrompt), /HIDDEN_KEY/u);
  assert.ok(earlier!.priority > roomPrompt.contextBlocks!.find(b => b.id === "group.voice")!.priority);
  assert.doesNotMatch((roomPrompt.stablePrefix ?? "") + roomPrompt.sessionStable + roomPrompt.requiredFooter, /ROOM_ONLY/u);
});
