import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState, mergeSceneLedgerPatch, normalizeWindowSceneState } from "../../src/domain/scene-ledger.js";
import {
  buildSceneExtractionPrompt, canExtractScene, extractedPatch, parseSceneExtraction, type SceneExtractionInput,
} from "../../src/application/conversation/roleplay/scene-extraction/index.js";

function input(reply = "*她走进车站。*", userLines: string[] = []): SceneExtractionInput {
  const config = createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" });
  return {
    roleName: "小舟", userLines, reply,
    scene: createEmptyWindowSceneState("story"), preset: resolveEffectiveRolePreset(config),
  };
}

const location = { field: "location", value: "车站", source: "R1", quote: "走进车站" };
const holding = { field: "holding", value: "短笛", source: "R1", quote: "她握着短笛" };
function parse(turn: SceneExtractionInput, ...changes: unknown[]) {
  return parseSceneExtraction(turn, JSON.stringify({ changes }));
}

test("提示仅含启用字段必要前态和本轮编号原文，移除原补丁、演出、思考及临时事实", () => {
  const turn = input(
    "<think>秘密推理</think><nd-continuity>秘密事实</nd-continuity>[[nd:sprite=秘密差分]]*她走进车站。*" +
    '[[nd:scene]]{"userLocked":{},"timeAndScene":{"location":"秘密补丁"}}[[/nd:scene]]',
    ["我站在站台。", "‘明天’只是提议。"],
  );
  const scene = normalizeWindowSceneState({
    timeAndScene: { location: "公园", fixedAppearance: "秘密固定陈设" },
    progression: { currentStageId: "秘密阶段" },
    present: [{ name: "小舟", kind: "role", position: "湖边", subtext: "秘密潜台词", mood: "秘密心情" }],
    characterProfiles: [{ name: "小鱼", knowledgeBoundary: "秘密知情区", offscreenActivity: "秘密活动" }],
    relationshipAndTone: { relationshipDynamics: "秘密关系" },
    goals: [{ title: "还书", progress: "秘密进展" }, { title: "秘密旧事", status: "completed" }],
    userLocked: { windowRules: ["秘密限制"], protagonistAppearance: "秘密设定" },
    notes: ["秘密便签"], custom: { unknown: { kind: "text", value: "秘密扩展" } },
    capturedBlocks: { hidden: "秘密捕获" },
  });
  const preset = { ...turn.preset, presetName: "秘密模板", effectiveItems: [], presetText: "秘密作者资料" };
  const prompt = buildSceneExtractionPrompt({ ...turn, scene, preset });
  assert.ok(prompt);
  assert.doesNotMatch(JSON.stringify(prompt), /秘密|\[\[nd:|<think>/u);
  const user = JSON.parse(prompt.user);
  assert.deepEqual(user.sources, { U1: "我站在站台。", U2: "‘明天’只是提议。", R1: "*她走进车站。*" });
  assert.equal(user.before.location, "公园");
  assert.equal(user.before.present[0].position, "湖边");
  assert.deepEqual(user.before.goals, [{ title: "还书", step: "unknown", source: "unknown" }]);
  assert.deepEqual(parse({ ...turn, scene, preset }, location).patch, { timeAndScene: { location: "车站" } });
});

test("停用组不传前态也不可写，只有锁定区、外部捕获、自定义字段或超长输入不发请求", () => {
  const turn = input();
  const config = createDefaultRoleDialoguePresetConfig();
  config.builtinGroups.user_locked.enabled = true;
  assert.equal(canExtractScene(resolveEffectiveRolePreset(config)), false);
  config.builtinGroups.present_and_spatial.enabled = true;
  const limited = { ...turn, preset: resolveEffectiveRolePreset(config) };
  limited.scene.timeAndScene.location = "图书馆";
  const prompt = buildSceneExtractionPrompt(limited);
  assert.ok(prompt);
  assert.doesNotMatch(JSON.stringify(prompt), /location|图书馆|goal|tone|note/u);
  assert.deepEqual(parse(limited, location), { patch: null, rejected: ["DISABLED_GROUP"] });
  assert.equal(canExtractScene({ ...turn.preset, tagCaptureItems: [{
    id: "tag", title: "专用", text: "专用", showInDialogue: false, captureTags: { open: "<tag>", close: "</tag>" },
  }] }), false);
  assert.equal(canExtractScene({ ...turn.preset, customSceneItems: [{
    id: "custom", title: "专用", text: "专用", showInDialogue: false, customSchema: { key: "custom", valueKind: "text", description: "" },
  }] }), false);
  for (const invalid of [input(""), input("<think>无公开文</think>"), input("长".repeat(8193)), input("*回复*", Array(33).fill("来信"))]) {
    assert.equal(buildSceneExtractionPrompt(invalid), null);
    assert.deepEqual(parse(invalid, location), { patch: null, rejected: ["INPUT_UNAVAILABLE"] });
  }
});

test("区分明确无变化和格式失败，拒绝过大、截断、附加指令和未知数据", () => {
  const turn = input();
  assert.deepEqual(parse(turn), { patch: null, rejected: [] });
  assert.deepEqual(parseSceneExtraction(turn, '```json\n{"changes":[]}\n```'), { patch: null, rejected: [] });
  for (const raw of ["", "{}", "[]", '{"changes":[', '{"changes":[]} 多余', '{"changes":[],"stageProposal":{}}',
    JSON.stringify({ changes: Array(13).fill(location) }), "x".repeat(6145)]) {
    const result = parseSceneExtraction(turn, raw);
    assert.equal(result.patch, null);
    assert.equal(result.rejected.length, 1);
  }
  for (const invalid of [null, {}, { ...location, value: "" }, { ...location, quote: "车".repeat(97) },
    { ...location, source: "R2" }, { ...location, quote: "车" }, { ...location, name: "秘密" },
    { ...location, userLocked: "秘密" }, { ...location, source: "U1" }]) {
    const result = parse(turn, invalid);
    assert.equal(result.patch, null);
    assert.equal(result.rejected.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /秘密|车站/u);
  }
});

test("同一人物同一字段冲突拒绝，保留独立字段，禁止超出白名单及覆盖身份", () => {
  const turn = input("*她走进车站。她握着短笛。*");
  const mixed = parse(turn, location, holding, { ...location, field: "weather", value: "大雨" });
  assert.deepEqual(mixed.patch, {
    timeAndScene: { location: "车站" }, upsertPresent: [{ name: "小舟", kind: "role", holding: "短笛" }],
  });
  assert.deepEqual(mixed.rejected, ["INVALID_EVIDENCE"]);
  assert.deepEqual(parse(turn, location, location), { patch: null, rejected: ["CONFLICTING_CHANGE"] });
  for (const field of ["userLocked", "progression", "stageProposal", "subtext", "mood", "roleAttire", "role",
    "contactPresence", "custom", "capturedBlocks", "relationshipDynamics", "__proto__", "constructor"]) {
    assert.deepEqual(parse(turn, { ...location, field }), { patch: null, rejected: ["UNKNOWN_FIELD"] });
  }
  const scene = normalizeWindowSceneState({ present: [{ name: "小舟", kind: "protagonist" }] });
  assert.equal(parse({ ...turn, scene }, holding).patch, null);
});

test("引文必须逐字定位到本轮正确编号，前态、台词、否定、计划、假设或旧地点不证明抵达", () => {
  for (const reply of [
    "*她没有走进车站。*", "*她并未走进车站。*", "*如果她走进车站就会迷路。*", "*她想走进车站。*",
    "*她打算走进车站。*", "*她差点走进车站。*", "*她回忆昨天走进车站。*", "*她只是提到走进车站。*",
    "“我刚走进车站。”", "路人：“我走进车站。”", "*她走进车站。她走进车站。*", "*她走进车站。随后又走进书店。*",
    "*她离开车站。*", "*她谈到车站。*", "*她望着车站。*", "*等她走进车站再来。*",
  ]) {
    const turn = input(reply);
    turn.scene.timeAndScene.location = "车站";
    assert.equal(parse(turn, location).patch, null, reply);
  }
  const turn = input("*她转身。*", ["我走进车站。"]);
  assert.equal(parse(turn, location).patch, null);
  assert.equal(parse(input("*她走进车站。*"), { ...location, value: "广场" }).patch, null);
  assert.equal(parse(input("*她转身。*", ["他说：“我走进车站。”"]), { ...location, source: "U1" }).patch, null);
  assert.deepEqual(parse(turn, { ...location, source: "U1" }).patch, { timeAndScene: { location: "车站" } });
});

test("两人持物、动作和站位逐人合并，原文可带完整表演标记，其他场景内容保持原状", () => {
  const turn = input("*她握着短笛。她站在窗边。*", ["我提着灯笼。"]);
  const scene = normalizeWindowSceneState({
    present: [{ name: "访客", kind: "protagonist" }, { name: "小舟", kind: "role", subtext: "不公开" }],
    userLocked: { windowRules: ["保留"] },
  });
  const result = parse({ ...turn, scene }, holding, { ...holding, field: "action", value: "握着短笛" },
    { field: "position", value: "窗边", source: "R1", quote: "她站在窗边" },
    { field: "holding", value: "灯笼", source: "U1", quote: "我提着灯笼" });
  assert.deepEqual(result, {
    patch: { upsertPresent: [{ name: "小舟", kind: "role", holding: "短笛", action: "握着短笛", position: "窗边" },
      { name: "访客", kind: "protagonist", holding: "灯笼" }] },
    rejected: [],
  });
  const next = mergeSceneLedgerPatch(scene, result.patch!).state;
  assert.deepEqual(next.userLocked, scene.userLocked);
  assert.equal(next.present[1]?.subtext, "不公开");
  assert.equal(scene.present[0]?.holding, "");
  assert.deepEqual(parse(input(), { ...location, quote: "*她走进车站。*" }).patch, { timeAndScene: { location: "车站" } });
});

test("目标以完整原话作依据，当事人的意向、提议和当场动作独立核验", () => {
  const turn = input("“我打算折纸船。”", ["我们去海边吗？"]);
  const intent = { field: "goal", value: "折纸船", source: "R1", quote: "我打算折纸船", step: "intent" };
  const proposal = { field: "goal", value: "去海边", source: "U1", quote: "我们去海边吗", step: "proposal" };
  const result = parse(turn, intent, proposal);
  assert.deepEqual(result.rejected, []);
  assert.deepEqual(result.patch?.upsertGoals, [
    { title: "折纸船", progress: intent.quote, basis: intent.quote, step: "intent", status: "active" },
    { title: "去海边", progress: proposal.quote, basis: proposal.quote, step: "proposal", status: "active" },
  ]);
  const started = { ...intent, step: "started", quote: "她开始折纸船" };
  assert.equal(parse(input("*她开始折纸船。*"), started).patch?.upsertGoals?.[0]?.step, "started");
  assert.equal(parse(input("“她开始折纸船。”"), started).patch, null);
  const done = { ...intent, step: "done", quote: "她完成了折纸船" };
  const complete = parse(input("*她完成了折纸船。*"), done);
  assert.equal(complete.patch?.upsertGoals?.[0]?.status, "completed");
  assert.equal(parse(input("“她完成了折纸船。”"), done).patch, null);
  assert.equal(parse(input("*她看着折纸船。*"), { ...started, quote: "她看着折纸船" }).patch, null);
  assert.equal(parse(turn, { ...intent, step: "done" }).patch, null);
  assert.equal(parse(turn, { ...intent, step: "accepted" }).patch, null);
  assert.equal(parse(turn, { ...intent, value: "折纸船", quote: "纸船" }).patch, null);
  assert.equal(parse(input("“我打算折纸船。算了。”"), intent).patch, null);
  assert.equal(parse(input("“我打算折纸船。”", ["我打算折纸船。"]), intent).patch, null);
});

test("原文中自报的许可、工具、外部成功和内心不得借合法字段写入", () => {
  for (const quote of [
    "她获得了授权", "她已经得到许可", "她答应了", "她进入第二阶段", "她的好感上升", "她心里很高兴", "她暗自窃喜",
    "她调用工具完成任务", "她已经发送邮件", "她转账成功", "她完成了支付", "她执行了脚本", "她更新了真实库存",
  ]) {
    const result = parse(input("*" + quote + "。*"), ...["note", "lightingAndEnv", "action"].map(field =>
      ({ field, source: "R1", quote, value: quote })));
    assert.equal(result.patch, null, quote);
    assert.equal(result.rejected.length, 3);
  }
});

test("同一人两项互相冲突的动作不影响另一人持物和省略主语的站位", () => {
  const turn = input("*站在门廊内侧，转头看向过道。随后指了指入口旁的架子。*", [
    "我们还在大厅。我手里提着手袋。等会儿交给你保管吗？",
  ]);
  const person = { field: "holding", value: "手袋", source: "U1", quote: "我手里提着手袋" };
  const action = { field: "action", value: "转头看向过道", source: "R1", quote: "转头看向过道" };
  const result = parse(turn, { field: "location", value: "大厅", source: "U1", quote: "我们还在大厅" },
    person, { field: "position", value: "门廊内侧", source: "R1", quote: "站在门廊内侧" },
    action, { ...action, value: "指了指入口旁的架子", quote: "随后指了指入口旁的架子" });
  assert.deepEqual(result, {
    patch: { timeAndScene: { location: "大厅" }, upsertPresent: [
      { name: "用户", kind: "protagonist", holding: "手袋" },
      { name: "小舟", kind: "role", position: "门廊内侧" },
    ] },
    rejected: ["CONFLICTING_CHANGE"],
  });
  assert.equal(parse(turn, { field: "position", value: "入口旁的架子", source: "R1", quote: "指了指入口旁的架子" }).patch, null);
});

test("交出证据按原持有者核对，接收方的错误、放下或相互矛盾不能污染另一人的结果", () => {
  const prior = normalizeWindowSceneState({ present: [{ name: "访客", kind: "protagonist", holding: "一支竹笛" }] });
  const turn = { ...input("*接过带着凉意的笛子，顺手把它放回盒子里。*", ["我在门边坐下，把竹笛交到你手里。"]), scene: prior };
  const receipt = { field: "holding", source: "R1", quote: "接过带着凉意的笛子", value: "竹笛" };
  const putDown = { ...receipt, field: "release", quote: "顺手把它放回盒子里" };
  const update = parse(turn, receipt, putDown);
  assert.deepEqual(update, {
    patch: { upsertPresent: [{ name: "访客", kind: "protagonist", holding: "" }] },
    rejected: ["CONFLICTING_CHANGE"],
  });
  assert.equal(parse(turn, { ...receipt, value: "笛子" }).patch?.upsertPresent?.[0]?.holding, "");
  assert.deepEqual(parse(turn), { patch: null, rejected: [] });
  for (const text of ["我准备把竹笛交到你手里。", "我没有把竹笛交到你手里。", "我把竹笛递到你面前。", "我把木笛交给你。",
    "她说：“我把竹笛交到你手里。”", "我把竹笛交到你手里，然后又拿回来了。"]) {
    assert.equal(parse({ ...turn, userLines: [text] }, receipt, putDown).patch, null, text);
  }
  const multiple = normalizeWindowSceneState({ present: [{ name: "访客", kind: "protagonist", holding: "纸张和竹笛" }] });
  assert.equal(parse({ ...turn, scene: multiple }, receipt, putDown).patch, null);
  assert.equal(prior.present[0]?.holding, "一支竹笛");
});

test("显式放下只清空已持有的物品，禁止借清空语义改写旧物品及代人演出", () => {
  const scene = normalizeWindowSceneState({ present: [{ name: "用户", kind: "protagonist", holding: "钥匙" }] });
  const turn = { ...input("*她望向桌面。*", ["我把钥匙放在桌上。"]), scene };
  const release = { field: "release", source: "U1", value: "钥匙", quote: "我把钥匙放在桌上。" };
  assert.deepEqual(parse(turn, release, { ...release, field: "spatialRelations", value: "桌上" }).patch, {
    upsertPresent: [{ name: "用户", kind: "protagonist", holding: "" }], spatialRelations: "桌上",
  });
  assert.equal(parse(turn, { ...release, value: "" }).patch, null);
  assert.equal(parse({ ...turn, scene: createEmptyWindowSceneState("story") }, release).patch, null);
  assert.equal(parse({ ...turn, reply: "*你把钥匙放在桌上。*" }, { ...release, source: "R1", quote: "你把钥匙放在桌上" }).patch, null);
});

test("将本人交出的原物误报为持有时仍能清空，保留收回、歧义、真实持物和冲突的边界", () => {
  const scene = normalizeWindowSceneState({
    present: [{ name: "旅人", kind: "protagonist", holding: "一条丝巾" }],
    userLocked: { windowRules: ["保持原样"] },
  });
  const turn = { ...input("*她微微点头。*", ["我走近一步，把丝巾递到你手里。"]), scene };
  const mistaken = { field: "holding", source: "U1", quote: "把丝巾递到你手里", value: "丝巾" };
  const result = parse(turn, mistaken);
  assert.deepEqual(result, {
    patch: { upsertPresent: [{ name: "旅人", kind: "protagonist", holding: "" }] },
    rejected: ["INVALID_EVIDENCE"],
  });
  assert.deepEqual(mergeSceneLedgerPatch(scene, result.patch!).state.userLocked, scene.userLocked);
  assert.equal(scene.present[0]?.holding, "一条丝巾");
  assert.deepEqual(parse(turn), { patch: null, rejected: [] });
  for (const text of ["我打算把丝巾递到你手里。", "我把丝巾递到你手里，又拿回来了。",
    "我把丝巾递到你手里，又把钥匙递给你。"]) {
    assert.equal(parse({ ...turn, userLines: [text] }, mistaken).patch, null, text);
  }
  assert.equal(parse(turn, { ...mistaken, value: "钥匙" }).patch, null);
  const changed = { ...turn, userLines: ["我把丝巾递到你手里。我握着口琴。"] };
  const actual = { field: "holding", source: "U1", quote: "我握着口琴", value: "口琴" };
  assert.equal(parse(changed, actual).patch?.upsertPresent?.[0]?.holding, "口琴");
  assert.deepEqual(parse(changed, actual, { ...mistaken, field: "release" }),
    { patch: null, rejected: ["CONFLICTING_CHANGE"] });
});

test("可观察的时段、陈设、天气、光照、语气、近处物件和已有在场配角的外观可用原话登记", () => {
  const scene = normalizeWindowSceneState({ characterProfiles: [
    { name: "阿南", status: "present" }, { name: "小乐", status: "offscreen" },
  ] });
  const rows = [
    ["storyTime", "傍晚", "天色已是傍晚"],
    ["fixedAppearance", "墙边有木柜", "墙边有木柜"],
    ["weather", "小雨", "窗外下着小雨"],
    ["lightingAndEnv", "灯光昏黄", "灯光昏黄"],
    ["tone", "平缓", "她语气平缓"],
    ["note", "桌上还有一张纸条", "桌上还有一张纸条"],
    ["clothing", "短袄", "阿南穿着短袄", "阿南"],
    ["appearance", "白发", "阿南留着白发", "阿南"],
    ["appearance", "蓝眼睛", "小乐是蓝眼睛", "小乐"],
  ];
  const turn = { ...input("*" + rows.map(r => r[2]).join("。") + "。*"), scene };
  const result = parse(turn, ...rows.map(([field, value, quote, name]) => ({ field, value, source: "R1", quote, name })));
  assert.deepEqual(result, {
    patch: {
      timeAndScene: { storyTime: "傍晚", fixedAppearance: "墙边有木柜", weather: "小雨", lightingAndEnv: "灯光昏黄" },
      relationshipAndTone: { tone: "平缓" }, appendNotes: ["桌上还有一张纸条"],
      characterProfiles: [{ name: "阿南", clothing: "短袄", appearance: "白发" }],
    },
    rejected: ["INVALID_EVIDENCE"],
  });
  scene.notes.push("桌上还有一张纸条");
  const dupe = parse(turn, { field: "note", source: "R1", quote: "桌上还有一张纸条", value: "桌上还有一张纸条" },
    { field: "weather", source: "R1", quote: "窗外下着小雨", value: "小雨" });
  assert.deepEqual(dupe.patch, { timeAndScene: { weather: "小雨" } });
});

test("宿主接收的候选也按严格嵌套白名单校验，不能恢复被禁用的写法", () => {
  for (const invalid of [
    { timeAndScene: { clockMode: "story" } }, { timeAndScene: { location: "书房", backgroundCategory: "indoor" } },
    { upsertPresent: [{ kind: "role", name: "小舟", subtext: "秘密", holding: "笔" }] },
    { upsertPresent: [{ kind: "npc", name: "小舟", holding: "笔" }] },
    { characterProfiles: [{ name: "阿南", appearance: "黑发", knowledgeBoundary: "秘密" }] },
    { relationshipAndTone: { tone: "轻松", relationshipDynamics: "对方接受" } },
    { upsertGoals: [{ title: "折纸船", step: "intent", basis: "我打算折纸船", progress: "我打算折纸船", status: "completed" }] },
    { upsertGoals: [{ title: "折纸船", step: "done", basis: "开始折纸船", progress: "折完", status: "completed" }] },
    { userLocked: {} }, { stageProposal: {} }, { present: [] }, { roleAttire: {} }, { custom: {} },
  ]) assert.equal(extractedPatch.safeParse(invalid).success, false);
});
