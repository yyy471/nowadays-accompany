// DL-210：窗口场景账本纯逻辑。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/api.ts";
import type { WindowSceneState } from "../src/conversation/api-types.ts";
import * as target from "../src/conversation/scene-state.ts";
import { buildSnapshot } from "../src/conversation/session-snapshot.ts";
import { createEmptyState } from "../src/conversation/session-types.ts";

const empty = () => target.createEmptyWindowSceneState();

test("空账本按对话模式选择默认时钟，字段完整", () => {
  const chat = target.createEmptyWindowSceneState();
  assert.equal(chat.timeAndScene.clockMode, "realtime");
  assert.deepEqual(chat.present, []);
  assert.equal(chat.spatialRelations, "");
  assert.deepEqual(chat.characterProfiles, []);
  assert.deepEqual(chat.goals, []);
  assert.equal(chat.relationshipAndTone.tone, "");
  assert.deepEqual(chat.userLocked, { windowRules: [], protagonistAppearance: "" });
  assert.deepEqual(chat.notes, []);
  assert.equal(target.createEmptyWindowSceneState("story").timeAndScene.clockMode, "story");
});

test("克隆是深层复制，改草稿不会影响已保存状态", () => {
  const saved = empty();
  saved.timeAndScene.location = "书房";
  saved.present.push({ name: "林夏", kind: "role", position: "窗边", action: "翻书", holding: "钢笔", appearanceDelta: "", mood: "平静", subtext: "" });
  saved.userLocked.windowRules.push("保持第一人称");
  saved.notes.push("今晚有雨");
  const draft = target.cloneWindowSceneState(saved);
  assert.notEqual(draft, saved);
  assert.notEqual(draft.timeAndScene, saved.timeAndScene);
  assert.notEqual(draft.present, saved.present);
  assert.notEqual(draft.present[0], saved.present[0]);
  assert.notEqual(draft.userLocked.windowRules, saved.userLocked.windowRules);
  assert.notEqual(draft.notes, saved.notes);
  draft.timeAndScene.location = "露台";
  draft.present[0].action = "发呆";
  draft.userLocked.windowRules.push("保持第三人称");
  draft.notes.push("雨停了");
  assert.equal(saved.timeAndScene.location, "书房");
  assert.equal(saved.present[0].action, "翻书");
  assert.deepEqual(saved.userLocked.windowRules, ["保持第一人称"]);
  assert.deepEqual(saved.notes, ["今晚有雨"]);
});

test("生效开关：显式值优先，未设置时故事默认开、聊天默认关", () => {
  assert.equal(target.effectiveSceneLedgerEnabled("story", null), true);
  assert.equal(target.effectiveSceneLedgerEnabled("story", undefined), true);
  assert.equal(target.effectiveSceneLedgerEnabled("chat", null), false);
  assert.equal(target.effectiveSceneLedgerEnabled("chat", undefined), false);
  assert.equal(target.effectiveSceneLedgerEnabled("story", false), false);
  assert.equal(target.effectiveSceneLedgerEnabled("chat", true), true);
});

test("开关说明区分手动设置与跟随默认", () => {
  assert.match(target.sceneLedgerModeSummary("story", null), /故事模式默认开启/);
  assert.match(target.sceneLedgerModeSummary("chat", null), /普通聊天默认关闭/);
  assert.match(target.sceneLedgerModeSummary("chat", true), /手动开启/);
  assert.match(target.sceneLedgerModeSummary("story", false), /手动关闭/);
});

test("多行文本转换去空行、去首尾空白并支持上限", () => {
  assert.deepEqual(target.linesToList(" 第一条 \n\n  第二条  \r\n第三条\n"), ["第一条", "第二条", "第三条"]);
  assert.deepEqual(target.linesToList("一\n二\n三\n四", 2), ["一", "二"]);
  assert.deepEqual(target.linesToList(""), []);
  assert.deepEqual(target.linesToList("   \n\t\n"), []);
  assert.equal(target.listToLines([" 一 ", "", "二 "], 2), "一\n二");
  assert.equal(target.listToLines([]), "");
});

test("保存归一化去掉空条目并裁剪窗口规则与便签上限", () => {
  const state = empty();
  state.timeAndScene.storyTime = "  傍晚  ";
  state.timeAndScene.location = "  书房 ";
  state.timeAndScene.clockMode = "story";
  state.present.push(
    { name: "  林夏 ", kind: "role", position: " 窗边 ", action: " 翻书 ", holding: "", appearanceDelta: "", mood: " 平静 ", subtext: "" },
    { name: "   ", kind: "npc", position: "", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" }
  );
  state.characterProfiles.push(
    { name: " 沈砚 ", appearance: " 高个 ", clothing: " 风衣 ", status: "offscreen", offscreenLocation: " 门厅 ", offscreenActivity: " 等雨 ", knowledgeBoundary: " 不知情 " },
    { name: "", appearance: "", clothing: "", status: "present", offscreenLocation: "", offscreenActivity: "", knowledgeBoundary: "" }
  );
  state.goals.push(
    { title: " 找到信 ", progress: " 三成 ", status: "active" },
    { title: "   ", progress: "", status: "completed" }
  );
  state.relationshipAndTone.tone = " 试探 ";
  state.userLocked.windowRules = Array.from({ length: 24 }, (_, index) => ` 规则${index} `);
  state.userLocked.protagonistAppearance = " 黑发 ";
  state.relationshipAndTone.relationshipDynamics = " 保持距离 ";
  state.notes = Array.from({ length: 14 }, (_, index) => ` 便签${index} `);
  state.spatialRelations = " 两人隔桌 ";
  state.timeAndScene.weather = " 小雨 ";

  const normalized = target.normalizeWindowSceneStateForSave(state);
  assert.equal(normalized.timeAndScene.storyTime, "傍晚");
  assert.equal(normalized.timeAndScene.location, "书房");
  assert.equal(normalized.timeAndScene.clockMode, "story");
  assert.equal(normalized.present.length, 1);
  assert.equal(normalized.present[0].name, "林夏");
  assert.equal(normalized.present[0].position, "窗边");
  assert.equal(normalized.present[0].mood, "平静");
  assert.equal(normalized.characterProfiles.length, 1);
  assert.equal(normalized.characterProfiles[0].name, "沈砚");
  assert.equal(normalized.characterProfiles[0].status, "offscreen");
  assert.equal(normalized.characterProfiles[0].knowledgeBoundary, "不知情");
  assert.equal(normalized.goals.length, 1);
  assert.equal(normalized.goals[0].title, "找到信");
  assert.equal(normalized.relationshipAndTone.tone, "试探");
  assert.equal(normalized.relationshipAndTone.relationshipDynamics, "保持距离");
  assert.equal(normalized.userLocked.windowRules.length, 20);
  assert.equal(normalized.userLocked.windowRules[0], "规则0");
  assert.equal(normalized.userLocked.windowRules[19], "规则19");
  assert.equal(normalized.userLocked.protagonistAppearance, "黑发");
  assert.equal(normalized.notes.length, 10);
  assert.equal(normalized.notes[9], "便签9");
  assert.equal(normalized.spatialRelations, "两人隔桌");
  assert.equal(normalized.timeAndScene.weather, "小雨");
  // 归一化不修改输入对象。
  assert.equal(state.present.length, 2);
  assert.equal(state.userLocked.windowRules.length, 24);
});

test("非法的枚举值回落到安全默认", () => {
  const state = empty();
  (state.timeAndScene as { clockMode: string }).clockMode = "unknown";
  state.present = [{ name: "甲", kind: "unknown", position: "", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" } as unknown as WindowSceneState["present"][number]];
  state.characterProfiles = [{ name: "乙", appearance: "", clothing: "", status: "unknown", offscreenLocation: "", offscreenActivity: "", knowledgeBoundary: "" } as unknown as WindowSceneState["characterProfiles"][number]];
  state.goals = [{ title: "目标", progress: "", status: "unknown" } as unknown as WindowSceneState["goals"][number]];
  const normalized = target.normalizeWindowSceneStateForSave(state);
  assert.equal(normalized.timeAndScene.clockMode, "realtime");
  assert.equal(normalized.present[0].kind, "npc");
  assert.equal(normalized.characterProfiles[0].status, "present");
  assert.equal(normalized.goals[0].status, "active");
});

test("脏检查基于归一化结果：空白差异不算修改", () => {
  const saved = empty();
  saved.timeAndScene.location = "书房";
  saved.present.push({ name: "林夏", kind: "role", position: "", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" });
  const same = target.cloneWindowSceneState(saved);
  same.timeAndScene.location = "  书房  ";
  same.present.push({ name: "   ", kind: "npc", position: "  ", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" });
  assert.equal(target.isSceneStateDirty(saved, same), false);

  const changed = target.cloneWindowSceneState(saved);
  changed.timeAndScene.location = "露台";
  assert.equal(target.isSceneStateDirty(saved, changed), true);

  const moodChanged = target.cloneWindowSceneState(saved);
  moodChanged.present[0].mood = "微笑";
  assert.equal(target.isSceneStateDirty(saved, moodChanged), true);

  const ruleChanged = target.cloneWindowSceneState(saved);
  ruleChanged.userLocked.windowRules.push("保持第一人称");
  assert.equal(target.isSceneStateDirty(saved, ruleChanged), true);
});

test("场景错误文案识别生成中与版本冲突，其余回退通用提示", () => {
  assert.match(target.sceneStateErrorText(new ApiError("busy", 409, "WINDOW_GENERATING")), /正在生成回复/);
  assert.match(target.sceneStateErrorText(new ApiError("conflict", 409, "SCENE_STATE_VERSION_CONFLICT")), /载入最新状态/);
  assert.equal(target.sceneStateErrorText(new ApiError("场景已关闭", 409, "SCENE_LEDGER_DISABLED")), "场景已关闭");
  assert.equal(target.sceneStateErrorText(new Error("boom")), "操作暂时未完成，请稍后重试");
  assert.equal(target.sceneStateErrorText("plain"), "操作暂时未完成，请稍后重试");
});

test("roleAttire 保存归一化、内容检测与脏检查一致", () => {
  const saved = empty();
  const untouchedDefault = target.cloneWindowSceneState(saved);
  untouchedDefault.roleAttire = {
    state: "intact",
    baseOutfitId: null,
    effectiveClothing: "  会被清空 ",
    occlusionNote: "  也会被清空 ",
    hairAndBodyDelta: "   "
  };
  const normalizedDefault = target.normalizeWindowSceneStateForSave(untouchedDefault);
  assert.equal(normalizedDefault.roleAttire, undefined);
  assert.equal(target.isSceneStateDirty(saved, untouchedDefault), false);
  assert.equal(target.hasBuiltinGroupContent(untouchedDefault, "present_and_spatial"), false);

  const modified = target.cloneWindowSceneState(saved);
  modified.roleAttire = {
    state: "modified",
    baseOutfitId: " outfit-1 ",
    effectiveClothing: " 只穿白衬衫 ",
    occlusionNote: " 被单遮挡 ",
    hairAndBodyDelta: " 高马尾 "
  };
  const normalizedModified = target.normalizeWindowSceneStateForSave(modified);
  assert.deepEqual(normalizedModified.roleAttire, {
    state: "modified",
    baseOutfitId: "outfit-1",
    effectiveClothing: "只穿白衬衫",
    occlusionNote: "被单遮挡",
    hairAndBodyDelta: "高马尾"
  });
  assert.equal(target.isSceneStateDirty(saved, modified), true);
  assert.equal(target.hasBuiltinGroupContent(modified, "present_and_spatial"), true);

  const nude = target.cloneWindowSceneState(saved);
  nude.roleAttire = {
    state: "nude",
    baseOutfitId: null,
    effectiveClothing: "不应保留",
    occlusionNote: " 浴水遮挡 ",
    hairAndBodyDelta: ""
  };
  assert.deepEqual(target.normalizeWindowSceneStateForSave(nude).roleAttire, {
    state: "nude",
    baseOutfitId: null,
    effectiveClothing: "",
    occlusionNote: "浴水遮挡",
    hairAndBodyDelta: ""
  });
});

test("DL-235：cloneWindowSceneState 与 normalizeWindowSceneStateForSave 保留 progression 阶段进度", () => {
  const saved = empty();
  saved.progression = {
    currentStageId: "stage_2",
    stageLocked: true,
    lastTransitionMessageId: "msg-22"
  };
  const cloned = target.cloneWindowSceneState(saved);
  assert.deepEqual(cloned.progression, saved.progression);
  cloned.progression!.currentStageId = "stage_3";
  assert.equal(saved.progression.currentStageId, "stage_2");

  const dirtyDraft = target.cloneWindowSceneState(saved);
  dirtyDraft.progression = {
    currentStageId: " stage_2 ",
    stageLocked: true,
    lastTransitionMessageId: "msg-22"
  };
  const normalized = target.normalizeWindowSceneStateForSave(dirtyDraft);
  assert.deepEqual(normalized.progression, {
    currentStageId: "stage_2",
    stageLocked: true,
    lastTransitionMessageId: "msg-22"
  });
  assert.equal(target.isSceneStateDirty(saved, dirtyDraft), false);
  assert.match(
    target.sceneStateErrorText(new ApiError("locked", 409, "OPENING_LOCKED_AFTER_USER_MESSAGE")),
    /真实对话/,
  );
});

test("DL-235 P2R-02：canSwitchOpening 在等待态与权威 openingLocked 下严格关闭", () => {
  const state = createEmptyState();
  state.windowId = "win-1";
  state.windows = [
    { windowId: "win-1", roleId: "role-1", source: "nowadays", kind: "main", dialogueMode: "chat", storyAutoContinue: false, createdAt: "2026-12-08T00:00:00Z", updatedAt: "2026-12-08T00:00:00Z" },
  ];
  state.messages.set("m-open", {
    record: {
      messageId: "m-open",
      windowId: "win-1",
      sender: "assistant",
      content: "开场白内容",
      status: "completed",
      sequence: 1,
      isOpening: true,
      createdAt: "2026-12-08T00:00:00Z",
    },
    segments: [],
  });
  const baseSnap = buildSnapshot(state, () => 1, "role-1");
  assert.equal(baseSnap.canSwitchOpening, true);
  assert.equal(baseSnap.activeOpeningContent, "开场白内容");

  state.wait = { kind: "message", reason: "ROLE_STOPPED", submissionId: "sub-1", content: "hi" };
  assert.equal(buildSnapshot(state, () => 1, "role-1").canSwitchOpening, false);

  state.wait = null;
  state.openingLocked = true;
  assert.equal(buildSnapshot(state, () => 1, "role-1").canSwitchOpening, false);
});

test("跨轮未核实提示独立于最近一次错误，保存其他字段不会清空历史持物", () => {
  const notice = target.sceneTrustNotice({ uncertainFields: ["手持物", "站位"], lastScenePatchInvalid: false });
  assert.match(notice, /手持物、站位尚未核实.*上次记录.*暂不作为当前事实/u);
  assert.equal(target.sceneTrustNotice({}), "");
  assert.match(target.sceneTrustNotice({ lastScenePatchInvalid: true }), /未通过核验/u);
  const saved = empty();
  saved.present.push({ name: "阿澄", kind: "role", holding: "茶杯", position: "窗边", mood: "迟疑", action: "", appearanceDelta: "", subtext: "" });
  const draft = target.cloneWindowSceneState(saved);
  draft.notes.push("只改便签");
  assert.deepEqual(target.normalizeWindowSceneStateForSave(draft).present, saved.present);
});
