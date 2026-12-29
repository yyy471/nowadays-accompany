import assert from "node:assert/strict";
import test from "node:test";
import {
  createEmptyWindowSceneState,
  effectiveSceneLedgerEnabled,
  extractWorldbookCluesFromScene,
  filterSceneStateForSceneImage,
  formatSceneStateForPrompt,
  isSceneLedgerEmpty,
  mergeSceneLedgerPatch,
  normalizeWindowSceneState,
  prepareSceneForNextTurn,
  sceneLedgerPatchSchema,
  windowSceneStateSchema,
  type SceneLedgerPatch,
} from "../../src/domain/scene-ledger.js";

/** 通过 Zod 归一化构造补丁，避免测试里手写全部默认字段。 */
function patch(raw: unknown): SceneLedgerPatch {
  return sceneLedgerPatchSchema.parse(raw);
}

test("连续穿脱、临时衣物和完整复原保留当前在身与原套装基准", () => {
  let state = createEmptyWindowSceneState("story");
  const apply = (roleAttire: unknown) => {
    const result = mergeSceneLedgerPatch(state, patch({ roleAttire }));
    state = result.state;
    return result.changeFlags.outfitChanged;
  };
  assert.equal(apply({ state: "intact", baseOutfitId: "wardrobe-a", hairAndBodyDelta: "高马尾" }), true);
  assert.equal(apply({ state: "modified", effectiveClothing: "上衣上移，仍穿裙子与棉袜" }), true);
  assert.equal(apply({ effectiveClothing: "只穿棉袜" }), true);
  assert.equal(state.roleAttire?.state, "modified");
  assert.equal(state.roleAttire?.baseOutfitId, "wardrobe-a");
  assert.equal(apply({ state: "nude", occlusionNote: "浴水遮挡" }), true);
  assert.equal(state.roleAttire?.effectiveClothing, "");
  assert.equal(apply({ state: "custom", effectiveClothing: "裹着浴巾" }), true);
  assert.equal(apply({ state: "modified", effectiveClothing: "只披着白衬衫", occlusionNote: "" }), true);
  assert.equal(apply({ state: "intact" }), true);
  assert.deepEqual(state.roleAttire, {
    state: "intact", baseOutfitId: "wardrobe-a", effectiveClothing: "", occlusionNote: "", hairAndBodyDelta: "高马尾",
  });
});

test("在场名单重列和瞬时动作保留本人造型，恢复可分步进行", () => {
  const role = { name: "阿澄", kind: "role" };
  const npc = { name: "小乔", kind: "npc" };
  let state = createEmptyWindowSceneState("story");
  const apply = (raw: unknown) => { state = mergeSceneLedgerPatch(state, patch(raw)).state; };
  apply({ present: [{ ...role, appearanceDelta: "高马尾，已脱下开衫" }, { ...npc, appearanceDelta: "戴帽" }] });
  apply({ upsertPresent: [{ name: role.name, action: "拨发" }] });
  apply({ present: [npc, role] });
  assert.deepEqual(state.present.map(p => p.appearanceDelta), ["戴帽", "高马尾，已脱下开衫"]);
  apply({ upsertPresent: [{ name: role.name, appearanceDelta: "高马尾" }] });
  assert.equal(state.present[1]?.appearanceDelta, "高马尾");
  apply({ present: [{ ...npc }, { ...role, appearanceDelta: "" }] });
  assert.deepEqual(state.present.map(p => p.appearanceDelta), ["戴帽", ""]);
  apply({ present: [{ ...npc, kind: "role" }] });
  assert.equal(state.present[0]?.appearanceDelta, "");
});

test("重列保留同一人的手持物与持续动作，显式结束后停止续记，禁用分组保持原状", () => {
  const previous = mergeSceneLedgerPatch(createEmptyWindowSceneState("story"), patch({
    present: [
      { name: "阿青", kind: "role", action: "牵着马", actionOngoing: true, holding: "缰绳" },
      { name: "我", kind: "protagonist", action: "点头" },
    ],
  })).state;
  const disabled = prepareSceneForNextTurn(previous, { allowedBuiltinGroups: new Set(["time_and_scene"]) });
  assert.equal(disabled.present[1]?.action, "点头");
  const next = prepareSceneForNextTurn(previous);
  assert.equal(next.present[1]?.action, "");
  assert.equal(previous.present[1]?.action, "点头");
  const relisted = mergeSceneLedgerPatch(next, patch({ present: [{ name: "阿青" }] })).state;
  assert.equal(relisted.present[0]?.holding, "缰绳");
  assert.equal(relisted.present[0]?.actionOngoing, true);
  assert.match(formatSceneStateForPrompt(relisted), /持续动作：牵着马/);
  const ended = mergeSceneLedgerPatch(relisted, patch({
    upsertPresent: [{ name: "阿青", action: "", holding: "" }],
  })).state;
  assert.equal(ended.present[0]?.actionOngoing, undefined);
  assert.doesNotMatch(formatSceneStateForPrompt(ended), /牵着马|缰绳/);
  const stopped = mergeSceneLedgerPatch(relisted, patch({
    upsertPresent: [{ name: "阿青", actionOngoing: false }],
  })).state;
  assert.equal(stopped.present[0]?.action, "");
  assert.equal(stopped.present[0]?.holding, "缰绳");
  assert.equal(filterSceneStateForSceneImage(stopped, new Set(["present_and_spatial"])).present[0]?.action, "");
});

test("空账本按对话模式选择时钟，且除时钟与锁定区外视为空", () => {
  const chat = createEmptyWindowSceneState("chat");
  const story = createEmptyWindowSceneState("story");
  assert.equal(chat.timeAndScene.clockMode, "realtime");
  assert.equal(story.timeAndScene.clockMode, "story");
  assert.equal(isSceneLedgerEmpty(chat), true);
  assert.deepEqual(chat.notes, []);
  assert.deepEqual(chat.present, []);

  // 用户锁定区与时钟模式不算实质内容。
  chat.userLocked.windowRules = ["先敲门再进入"];
  assert.equal(isSceneLedgerEmpty(chat), true);
  chat.timeAndScene.location = "书房";
  assert.equal(isSceneLedgerEmpty(chat), false);
});

test("泛泛的相处描述只保留一份既有约定，改口、清除或拒绝不会复活旧条件", () => {
  const state = createEmptyWindowSceneState("chat");
  const old = "双方约好以后寄送样品之前先询问收件人。";
  state.relationshipAndTone.relationshipDynamics = old;
  const update = (previous: typeof state, relationshipDynamics: string) =>
    mergeSceneLedgerPatch(previous, patch({ relationshipAndTone: { relationshipDynamics } }),
      { relationshipEvidence: { verified: relationshipDynamics } }).state;
  const familiar = update(state, "多年同事，配合默契");
  for (const agreement of ["两人说好只在碰面时使用暗号，手机照常聊天。", "双方约定正式展览先问本人，内部互看打样不用问。",
    "商定收发室的信件由本人签收。"]) {
    const next = update(update(update(state, agreement), "相处融洽"), "更熟络");
    assert.equal(next.relationshipAndTone.relationshipDynamics, "更熟络\n" + agreement);
    const changed = update(next, "双方约好只在值班室交接。");
    assert.equal(update(changed, "配合默契").relationshipAndTone.relationshipDynamics, "配合默契\n双方约好只在值班室交接。");
    assert.equal(update(update(changed, "取消之前的约定"), "相处融洽").relationshipAndTone.relationshipDynamics, "相处融洽");
  }
  const closer = update(familiar, "彼此熟悉，能随意开玩笑");
  assert.equal(closer.relationshipAndTone.relationshipDynamics, "彼此熟悉，能随意开玩笑\n" + old);
  for (const line of ["", "关系亲近了，但对方拒绝再收样品", "双方说好改为本人上门领取",
    "仍然熟悉，原来的约定已取消", "配合默契，今后只在展期邮寄"]) {
    assert.equal(update(closer, line).relationshipAndTone.relationshipDynamics, line);
  }
  assert.equal(update(update(closer, "约定已取消"), "相处融洽").relationshipAndTone.relationshipDynamics, "相处融洽");
  assert.equal(update(update(closer, "提议以后每次都由本人签收，尚未答应"), "更熟络").relationshipAndTone.relationshipDynamics, "更熟络");
});

test("新的相处事实不能被旧约拼回，单改气氛和省略关系字段不动原记录", () => {
  const initial = createEmptyWindowSceneState("chat");
  const first = "双方约好每次出门提前说一声";
  const second = "两人说好今后有客人来访要先征得同意";
  initial.relationshipAndTone.relationshipDynamics = first + "\n" + second;
  const merge = (previous: typeof initial, update: { relationshipDynamics?: string; tone?: string }) =>
    mergeSceneLedgerPatch(previous, patch({ relationshipAndTone: update }),
      { relationshipEvidence: update.relationshipDynamics === undefined ? {} : { verified: update.relationshipDynamics } }).state;
  const read = (s: typeof initial) => s.relationshipAndTone.relationshipDynamics;
  for (const update of [{}, { tone: "轻松" }]) {
    assert.equal(read(merge(initial, update)), read(initial));
  }
  for (const line of [
    "双方继续信任，出门报备已经废止",
    "报平安的事就此打住。彼此更加亲近。",
    "两人相处融洽，出门报备限于远行",
    "彼此熟悉，报备还是他一厢情愿",
    "依然信任彼此，出门报备到此为止\n" + second,
  ]) {
    const revised = merge(initial, { relationshipDynamics: line });
    assert.equal(read(revised), line);
    const later = read(merge(revised, { relationshipDynamics: "相处融洽" }));
    assert.ok(!later.includes(first));
    if (line.includes(second)) assert.ok(later.includes(second));
  }
  assert.equal(read(merge(initial, { relationshipDynamics: "" })), "");
});

test("纯气氛更新不截取多行约定中的半句话，也不挤掉第二条有效条件", () => {
  const state = createEmptyWindowSceneState("chat");
  const terms = "双方约定今后共用工具。\n仅限值班期间。\n双方说好每次借用记名。";
  state.relationshipAndTone.relationshipDynamics = terms;
  const update = (previous: typeof state, value: string) =>
    mergeSceneLedgerPatch(previous, patch({ relationshipAndTone: { relationshipDynamics: value } }),
      { relationshipEvidence: { verified: value } }).state;
  const next = update(update(state, "相处融洽"), "彼此信任");
  assert.equal(next.relationshipAndTone.relationshipDynamics, "彼此信任\n" + terms);
  // 即使关系字段接近上限，也不能为一行新的气氛截断或挤掉末尾条件。
  const full = terms.padStart(800, "甲");
  state.relationshipAndTone.relationshipDynamics = full;
  assert.equal(update(state, "关系自然").relationshipAndTone.relationshipDynamics, full);
});

test("增量补丁只覆盖显式字段并生成变化标记", () => {
  const previous = createEmptyWindowSceneState("story");
  previous.timeAndScene.location = "书房";
  previous.timeAndScene.weather = "小雨";
  previous.timeAndScene.lightingAndEnv = "暖黄台灯";

  const { state, changeFlags } = mergeSceneLedgerPatch(
    previous,
    patch({ timeAndScene: { subLocation: "靠窗书桌" } }),
  );
  assert.equal(state.timeAndScene.location, "书房");
  assert.equal(state.timeAndScene.subLocation, "靠窗书桌");
  assert.equal(state.timeAndScene.weather, "小雨");
  assert.equal(changeFlags.locationChanged, true);
  assert.match(changeFlags.summary, /地点/);
});

test("换地点只清理旧环境与站位，显式新值、随身物、人物档案与造型继续生效", () => {
  const previous = windowSceneStateSchema.parse({
    timeAndScene: {
      location: "钟表店", subLocation: "柜台后", backgroundCategory: "indoor",
      fixedAppearance: "墙上挂满摆钟", lightingAndEnv: "橘色台灯", weather: "小雨",
    },
    spatialRelations: "隔着柜台",
    present: [
      { name: "言初", kind: "role", position: "柜台后", action: "抬眼", holding: "钥匙", appearanceDelta: "披肩" },
      { name: "我", kind: "protagonist", position: "店门口" },
    ],
    roleAttire: { baseOutfitId: "coat", hairAndBodyDelta: "短发" },
    characterProfiles: [{ name: "店员", clothing: "白衬衫" }],
    userLocked: { windowRules: ["不用昵称"] },
  });
  const move = patch({
    timeAndScene: { location: "码头" },
    upsertPresent: [{ name: "言初", position: "栈桥上" }],
  });
  const { state, changeFlags } = mergeSceneLedgerPatch(previous, move);
  assert.deepEqual(state.timeAndScene, {
    clockMode: "realtime", location: "码头", subLocation: "", storyTime: "",
    fixedAppearance: "", lightingAndEnv: "", weather: "小雨",
  });
  assert.equal(state.spatialRelations, "");
  assert.equal(state.present[1]?.position, "");
  assert.deepEqual(state.present[0], { ...previous.present[0], position: "栈桥上", action: "" });
  assert.deepEqual(state.characterProfiles, previous.characterProfiles);
  assert.deepEqual(state.roleAttire, previous.roleAttire);
  assert.deepEqual(state.userLocked, previous.userLocked);
  assert.equal(changeFlags.locationChanged, true);
  assert.equal(changeFlags.lightingChanged, true);
  assert.equal(changeFlags.outfitChanged, false);
  assert.deepEqual(extractWorldbookCluesFromScene(state), ["码头", "言初"]);
  assert.doesNotMatch(formatSceneStateForPrompt(state), /店门口|摆钟|柜台|台灯/);
  const explicit = mergeSceneLedgerPatch(previous, patch({
    timeAndScene: { location: "码头", subLocation: "北岸", fixedAppearance: "石栏杆", lightingAndEnv: "晨雾", backgroundCategory: "outdoor" },
    spatialRelations: "并肩",
  })).state;
  assert.equal(explicit.timeAndScene.fixedAppearance, "石栏杆");
  assert.equal(explicit.timeAndScene.subLocation, "北岸");
  assert.equal(explicit.timeAndScene.backgroundCategory, "outdoor");
  assert.equal(explicit.timeAndScene.lightingAndEnv, "晨雾");
  assert.equal(explicit.spatialRelations, "并肩");
  const local = mergeSceneLedgerPatch(previous, patch({ timeAndScene: { location: "钟表店", subLocation: "橱窗" } })).state;
  assert.equal(local.timeAndScene.fixedAppearance, "墙上挂满摆钟");
  assert.equal(local.timeAndScene.backgroundCategory, undefined);
  const filtered = mergeSceneLedgerPatch(previous, move, { allowedBuiltinGroups: new Set(["time_and_scene"]) }).state;
  assert.deepEqual(filtered.present, previous.present);
  assert.equal(filtered.spatialRelations, "隔着柜台");
  assert.equal(previous.timeAndScene.subLocation, "柜台后");
});

test("模型只能记角色自己的潜台词，未标明身份、改名目或重列均不能冒写主角内心", () => {
  const initial = mergeSceneLedgerPatch(createEmptyWindowSceneState("story"), patch({
    present: [
      { name: "阿青", kind: "role", subtext: "想先道歉" },
      { name: "我", kind: "protagonist", subtext: "其实我在怕" },
      { name: "路人", kind: "npc", subtext: "认出我了" },
    ],
  })).state;
  assert.deepEqual(initial.present.map(entry => entry.subtext), ["想先道歉", "", ""]);
  const manual = normalizeWindowSceneState({
    ...initial,
    present: initial.present.map(entry => entry.kind === "protagonist" ? { ...entry, subtext: "私密备注" } : entry),
  });
  const updated = mergeSceneLedgerPatch(manual, patch({
    upsertPresent: [
      { name: "阿青", subtext: "还是再等等" },
      { name: "我", subtext: "越权猜测" },
      { name: "我", kind: "role", subtext: "越权改身份", mood: "低头" },
      { name: "访客", kind: "protagonist", subtext: "越权新增" },
    ],
  })).state;
  assert.equal(updated.present[1]?.kind, "protagonist");
  assert.deepEqual(updated.present.map(entry => entry.subtext), ["还是再等等", "私密备注", "", ""]);
  assert.match(formatSceneStateForPrompt(updated), /还是再等等/);
  assert.doesNotMatch(formatSceneStateForPrompt(updated), /越权|私密备注/);
  const projected = filterSceneStateForSceneImage(updated, new Set(["present_and_spatial"]));
  assert.ok(projected.present.every(entry => entry.subtext === ""));
  const relisted = mergeSceneLedgerPatch(updated, patch({ present: [{ name: "我", subtext: "越权重列" }] })).state;
  assert.equal(relisted.present[0]?.kind, "protagonist");
  assert.equal(relisted.present[0]?.subtext, "私密备注");
  assert.doesNotMatch(formatSceneStateForPrompt(relisted), /越权|私密备注/);
});

test("补丁中的 userLocked 被 Schema 剥离，合并时不可改动用户锁定区", () => {
  const previous = createEmptyWindowSceneState("story");
  previous.userLocked = {
    windowRules: ["保持第一人称", "不替主角决定台词"],
    protagonistAppearance: "黑色短发，灰色风衣",
  };

  // Zod 默认剥离未知键：模型即使误传 userLocked 也不会进入补丁。
  const parsed = sceneLedgerPatchSchema.parse({
    timeAndScene: { location: "庭院" },
    userLocked: {
      windowRules: ["模型篡改"],
      protagonistAppearance: "模型篡改外观",
    },
  });
  assert.equal(Object.hasOwn(parsed, "userLocked"), false);

  const { state } = mergeSceneLedgerPatch(previous, parsed);
  assert.deepEqual(state.userLocked, {
    windowRules: ["保持第一人称", "不替主角决定台词"],
    protagonistAppearance: "黑色短发，灰色风衣",
  });
  assert.equal(state.timeAndScene.location, "庭院");
});

test("配角档案按 name 合并，离场配角不因本轮未提及而丢失", () => {
  const previous = createEmptyWindowSceneState("story");
  previous.characterProfiles = [
    {
      name: "管家",
      appearance: "银白头发",
      clothing: "黑色燕尾服",
      status: "offscreen",
      offscreenLocation: "厨房",
      offscreenActivity: "准备晚餐",
      knowledgeBoundary: "只知道老爷的安排",
    },
  ];
  previous.present = [
    {
      name: "少爷",
      kind: "role",
      position: "门口",
      action: "摘下手套",
      holding: "",
      appearanceDelta: "",
      mood: "冷淡",
      subtext: "",
    },
  ];

  const { state } = mergeSceneLedgerPatch(
    previous,
    patch({ timeAndScene: { location: "客厅" } }),
  );
  assert.equal(state.characterProfiles.length, 1);
  assert.equal(state.characterProfiles[0]?.name, "管家");
  assert.equal(state.characterProfiles[0]?.status, "offscreen");

  // 只补充部分档案字段时，既有离场信息保持不动。
  const updated = mergeSceneLedgerPatch(
    previous,
    patch({ characterProfiles: [{ name: "管家", offscreenActivity: "端茶走来" }] }),
  ).state;
  assert.equal(updated.characterProfiles[0]?.offscreenActivity, "端茶走来");
  assert.equal(updated.characterProfiles[0]?.offscreenLocation, "厨房");
  assert.equal(updated.characterProfiles[0]?.clothing, "黑色燕尾服");
});

test("配角离场与返场同时更新档案和现场，未提及的同行者不受影响", () => {
  const before = windowSceneStateSchema.parse({
    timeAndScene: { location: "车站" },
    present: [
      { name: "阿青", kind: "role" },
      { name: "店员", kind: "npc", action: "看报", actionOngoing: true },
      { name: "向导", kind: "npc", holding: "地图" },
    ],
    characterProfiles: [{ name: "店员", clothing: "蓝背心" }, { name: "向导", clothing: "雨衣" }],
    spatialRelations: "店员坐在窗边",
  });
  const leaving = patch({
    timeAndScene: { location: "岸边" },
    characterProfiles: [{ name: "店员", status: "offscreen", offscreenLocation: "值班室" }],
  });
  const { state, changeFlags } = mergeSceneLedgerPatch(before, leaving);
  assert.equal(changeFlags.charactersChanged, true);
  assert.deepEqual(extractWorldbookCluesFromScene(state), ["岸边", "阿青", "向导"]);
  assert.equal(state.present[1]?.holding, "地图");
  assert.match(formatSceneStateForPrompt(state), /店员（离场）：蓝背心/);
  assert.doesNotMatch(formatSceneStateForPrompt(state), /店员（配角）|看报|值班室/);
  assert.deepEqual(filterSceneStateForSceneImage(state, new Set(["present_and_spatial"])).present, state.present);
  const returned = mergeSceneLedgerPatch(state, patch({ upsertPresent: [{ name: "店员", position: "码头" }] })).state;
  assert.equal(returned.characterProfiles[0]?.status, "present");
  assert.equal(returned.characterProfiles[0]?.clothing, "蓝背心");
  assert.equal(returned.present.at(-1)?.action, "");
  const removed = mergeSceneLedgerPatch(before, patch({ removePresentNames: ["店员"] })).state;
  assert.equal(removed.characterProfiles[0]?.status, "offscreen");
  assert.equal(removed.spatialRelations, "");
  const roster = mergeSceneLedgerPatch(before, patch({ present: [{ name: "向导" }, { name: "阿青" }] })).state;
  assert.equal(roster.characterProfiles[0]?.status, "offscreen");
  assert.equal(roster.characterProfiles[1]?.status, "present");
  const isolated = mergeSceneLedgerPatch(before, leaving, { allowedBuiltinGroups: new Set(["character_profiles"]) });
  assert.deepEqual(isolated.state.present, before.present);
  assert.equal(isolated.state.spatialRelations, before.spatialRelations);
});

test("便签最多保留 10 条，超出时裁掉最旧", () => {
  const previous = createEmptyWindowSceneState("story");
  previous.notes = Array.from({ length: 10 }, (_, index) => `旧便签${index + 1}`);

  const { state } = mergeSceneLedgerPatch(
    previous,
    patch({ appendNotes: ["新便签1", "新便签2"] }),
  );
  assert.equal(state.notes.length, 10);
  assert.equal(state.notes[0], "旧便签3");
  assert.deepEqual(state.notes.slice(-2), ["新便签1", "新便签2"]);

  const normalized = normalizeWindowSceneState({
    notes: Array.from({ length: 12 }, (_, index) => `n${index + 1}`),
  });
  assert.equal(normalized.notes.length, 10);
  assert.equal(normalized.notes[0], "n3");
});

test("目标超限时优先清理已完成的旧目标", () => {
  const previous = createEmptyWindowSceneState("story");
  const goals = Array.from({ length: 22 }, (_, index) => ({
    title: `目标${index + 1}`,
    status: index < 2 ? "completed" : "active",
  }));
  const { state } = mergeSceneLedgerPatch(previous, patch({ goals }));
  assert.equal(state.goals.length, 20);
  assert.equal(state.goals[0]?.title, "目标3");
  assert.equal(state.goals.some((goal) => goal.title === "目标1"), false);
  assert.equal(state.goals.some((goal) => goal.title === "目标2"), false);
});

test("目标满额时先淘汰此前已完成的事项，保留本轮完成结果及原有顺序", () => {
  for (const justFinished of [1, 20]) {
    const titles = Array.from({ length: 20 }, (_, i) => `事项${i + 1}`);
    const before = mergeSceneLedgerPatch(createEmptyWindowSceneState("story"), patch({
      goals: titles.map(title => ({ title, status: ["事项5", "事项8"].includes(title) ? "completed" : "active" })),
    })).state;
    const { state, changeFlags } = mergeSceneLedgerPatch(before, patch({
      upsertGoals: [{ title: `事项${justFinished}`, status: "completed", progress: "已交付" }, { title: "新事项" }],
    }));
    assert.deepEqual(state.goals.map(goal => goal.title), [...titles.filter(title => title !== "事项5"), "新事项"]);
    assert.equal(state.goals.find(goal => goal.title === `事项${justFinished}`)?.progress, "已交付");
    assert.equal(changeFlags.majorBeat, true);
  }
});

test("目标全部占满时仍先保留进行项，完成节点不因容量裁剪而漏报", () => {
  const goals = Array.from({ length: 20 }, (_, i) => ({ title: `事项${i + 1}` }));
  const before = mergeSceneLedgerPatch(createEmptyWindowSceneState("story"), patch({ goals })).state;
  const { state, changeFlags } = mergeSceneLedgerPatch(before, patch({
    upsertGoals: [{ title: "事项2", status: "completed" }, { title: "新增甲" }, { title: "新增乙" }],
  }));
  assert.deepEqual(state.goals.map(goal => goal.title), [...goals.slice(2).map(goal => goal.title), "新增甲", "新增乙"]);
  assert.equal(changeFlags.majorBeat, true);
});

test("世界书线索提取地点、非主角在场人物与活跃目标并去重", () => {
  const state = createEmptyWindowSceneState("story");
  state.timeAndScene.location = "古宅";
  state.timeAndScene.subLocation = "书房";
  state.present = [
    { name: "少爷", kind: "role", position: "", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" },
    { name: "主角", kind: "protagonist", position: "", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" },
    { name: "管家", kind: "npc", position: "", action: "", holding: "", appearanceDelta: "", mood: "", subtext: "" },
  ];
  state.goals = [
    { title: "找出密室钥匙", progress: "", status: "active" },
    { title: "喝早茶", progress: "", status: "completed" },
    { title: "古宅", progress: "", status: "active" },
  ];
  assert.deepEqual(extractWorldbookCluesFromScene(state), [
    "古宅",
    "书房",
    "少爷",
    "管家",
    "找出密室钥匙",
  ]);
});

test("提示词格式化跳过空区块并覆盖主要板块", () => {
  const state = createEmptyWindowSceneState("story");
  state.timeAndScene.storyTime = "黄昏";
  state.timeAndScene.location = "庭院";
  state.timeAndScene.fixedAppearance = "青石地面与六角亭";
  state.present = [
    { name: "沈砚", kind: "role", position: "亭下", action: "合上折扇", holding: "折扇", appearanceDelta: "披着外袍", mood: "戒备", subtext: "试探" },
  ];
  state.spatialRelations = "两人相距三步，面对面";
  state.characterProfiles = [
    { name: "管家", appearance: "", clothing: "黑色燕尾服", status: "offscreen", offscreenLocation: "厨房", offscreenActivity: "备茶", knowledgeBoundary: "不知今夜来客" },
  ];
  state.goals = [{ title: "找出密室钥匙", progress: "已找到线索一", status: "active" }];
  state.relationshipAndTone = { tone: "紧张", relationshipDynamics: "信任尚未建立" };
  state.userLocked = { windowRules: ["保持第一人称"], protagonistAppearance: "灰色风衣" };
  state.notes = ["钥匙可能在账房"];

  const text = formatSceneStateForPrompt(state);
  assert.match(text, /【时空与场景】/);
  assert.match(text, /庭院/);
  assert.match(text, /固定样貌：青石地面与六角亭/);
  assert.match(text, /【在场人物】沈砚（角色）：亭下，手持折扇/);
  assert.doesNotMatch(text, /合上折扇/);
  assert.match(text, /【空间关系】两人相距三步/);
  assert.match(text, /【人物档案】管家（离场）：黑色燕尾服，知情边界：不知今夜来客/);
  assert.doesNotMatch(text, /厨房|备茶/);
  assert.match(text, /【目标账本】找出密室钥匙（进行中：已找到线索一）/);
  assert.match(text, /【关系与基调】紧张/);
  assert.match(text, /【用户锁定】窗口规则：保持第一人称/);
  assert.match(text, /【便签】钥匙可能在账房/);

  assert.equal(formatSceneStateForPrompt(createEmptyWindowSceneState("chat")), "");
});

test("归一化补齐缺失板块、保留无效输入回退与故事时钟", () => {
  const partial = normalizeWindowSceneState(
    { timeAndScene: { location: "码头" }, present: [{ name: "船员" }] },
    "story",
  );
  assert.equal(partial.timeAndScene.location, "码头");
  assert.equal(partial.timeAndScene.clockMode, "story");
  assert.equal(partial.present[0]?.kind, "npc");

  const invalid = normalizeWindowSceneState("不是对象", "chat");
  assert.equal(isSceneLedgerEmpty(invalid), true);
  assert.equal(invalid.timeAndScene.clockMode, "realtime");

  const fromRawStory = windowSceneStateSchema.parse({
    timeAndScene: { clockMode: "story", location: "船舱" },
  });
  assert.equal(fromRawStory.timeAndScene.clockMode, "story");
  assert.equal(fromRawStory.timeAndScene.location, "船舱");

  const tail = "外套已经脱下，只穿蓝衬衫";
  const prefix = "微湿的高马尾搭在肩头，脸颊泛着薄红。".repeat(30);
  const nearLimitAppearance = `${prefix.slice(0, 498 - tail.length)}${tail}`;
  assert.equal(nearLimitAppearance.length, 498);
  const legacy = normalizeWindowSceneState({
    present: [{ name: "阿澄", kind: "role", appearanceDelta: nearLimitAppearance }],
  }, "story");
  assert.equal(legacy.roleAttire?.hairAndBodyDelta, nearLimitAppearance);
  assert.ok(legacy.roleAttire?.hairAndBodyDelta.endsWith(tail));
});

test("场景账本开关：显式值优先，否则按故事模式默认", () => {
  assert.equal(effectiveSceneLedgerEnabled(true, "chat"), true);
  assert.equal(effectiveSceneLedgerEnabled(false, "story"), false);
  assert.equal(effectiveSceneLedgerEnabled(null, "story"), true);
  assert.equal(effectiveSceneLedgerEnabled(null, "chat"), false);
});

test("B3 upsertPresent / upsertGoals、custom 字段增删、白名单过滤与下游过滤", () => {
  const prev = createEmptyWindowSceneState("story");
  prev.present = [
    { name: "阿澄", kind: "role", position: "窗边", action: "喝咖啡", holding: "咖啡杯", appearanceDelta: "", mood: "开心", subtext: "" },
    { name: "主角", kind: "protagonist", position: "沙发", action: "看手机", holding: "手机", appearanceDelta: "", mood: "平静", subtext: "" },
  ];
  prev.goals = [
    { title: "完成调查", progress: "刚开始", status: "active" },
    { title: "购置车票", progress: "已预订", status: "active" },
  ];

  const allowedGroups = new Set(["present_and_spatial", "goals"] as const);
  const allowedCustom = new Map([
    ["hp", { key: "hp", valueKind: "text" as const }],
    ["stats", { key: "stats", valueKind: "kv" as const }],
    ["bag", { key: "bag", valueKind: "list" as const }],
  ]);

  const { state } = mergeSceneLedgerPatch(
    prev,
    patch({
      timeAndScene: { location: "应当被白名单拦截的地点" },
      upsertPresent: [{ name: "阿澄", action: "跌倒在地上", holding: "空手", mood: "糟糕" }],
      upsertGoals: [{ title: "完成调查", progress: "已获取线索", status: "completed" }],
      custom: {
        hp: "65/100",
        stats: { 等级: "3", 力量: "12" },
        bag: ["手电筒", "旧钥匙"],
        undeclared: "应当被过滤",
      },
    }),
    { allowedBuiltinGroups: allowedGroups, allowedCustomSchemas: allowedCustom },
  );

  assert.equal(state.timeAndScene.location, "");
  assert.equal(state.present.length, 2);
  assert.equal(state.present[0]?.action, "跌倒在地上");
  assert.equal(state.present[1]?.holding, "手机");
  assert.equal(state.goals.length, 2);
  assert.equal(state.goals[0]?.status, "completed");
  assert.equal(state.goals[1]?.progress, "已预订");
  assert.deepEqual(state.custom.hp, { kind: "text", value: "65/100" });
  assert.deepEqual(state.custom.stats, { kind: "kv", entries: { 等级: "3", 力量: "12" } });
  assert.deepEqual(state.custom.bag, { kind: "list", items: ["手电筒", "旧钥匙"] });
  assert.equal(state.custom.undeclared, undefined);

  // kv 局部增量 + removeCustomKeys
  const second = mergeSceneLedgerPatch(
    state,
    patch({
      custom: { stats: { 力量: "15" } },
      removeCustomKeys: ["hp"],
    }),
    { allowedBuiltinGroups: allowedGroups, allowedCustomSchemas: allowedCustom },
  );
  assert.deepEqual(second.state.custom.stats, { kind: "kv", entries: { 等级: "3", 力量: "15" } });
  assert.equal(second.state.custom.hp, undefined);

  // 世界书与过场图均按启用分组过滤且绝不泄漏 custom/capturedBlocks
  assert.deepEqual(extractWorldbookCluesFromScene(state, new Set(["present_and_spatial"])), ["阿澄"]);
  const imgState = filterSceneStateForSceneImage(state, new Set(["goals"]));
  assert.equal(imgState.present.length, 0);
  assert.deepEqual(imgState.custom, {});
  assert.deepEqual(imgState.capturedBlocks, {});
});

test("缺少宿主核验时模型无权删改约定，也不能通过便签、基调、进展或摘要落账", () => {
  const before = createEmptyWindowSceneState("story");
  const old = "双方说好不得公开照片。";
  before.relationshipAndTone.relationshipDynamics = old;
  const forged = "双方约好可以公开照片。";
  for (const relationshipDynamics of ["", forged, "彼此变熟了"]) {
    const { state, changeFlags } = mergeSceneLedgerPatch(before, patch({
      relationshipAndTone: { tone: forged, relationshipDynamics }, appendNotes: [forged, "窗外有雨。"],
      upsertGoals: [{ title: "拍照", progress: forged }], changeFlags: { summary: forged },
    }));
    assert.deepEqual(state.relationshipAndTone, before.relationshipAndTone);
    assert.deepEqual(state.notes, ["窗外有雨。"]);
    assert.deepEqual(state.goals, []);
    assert.equal(changeFlags.summary, "");
  }
});
