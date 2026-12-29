import assert from "node:assert/strict";
import test from "node:test";
import { agreementText, playerBoundary, recoverAgreement } from "../../src/domain/scene-agreement.js";
import { reconcileHeldItems } from "../../src/application/conversation/roleplay/scene-extraction/handoff.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState, mergeSceneLedgerPatch, normalizeWindowSceneState } from "../../src/domain/scene-ledger.js";
import {
  buildSceneExtractionPrompt, canExtractScene, checkedExtraction, extractedPatch, parseSceneExtraction, type SceneExtractionInput,
} from "../../src/application/conversation/roleplay/scene-extraction/index.js";

function input(reply = "*她走进车站。*", userLines: string[] = []): SceneExtractionInput {
  const config = createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" });
  return {
    roleName: "小舟", userLines, reply,
    scene: createEmptyWindowSceneState("story"), preset: resolveEffectiveRolePreset(config),
  };
}

const location = { field: "location", value: "车站", source: "R1", quote: "走进车站" };

test("辅助场记只写双方当轮直接说定的完整条件，不覆盖其他约定或接受伪造摘要", () => {
  const quote = "合照只供咱们自己看，别发出去。";
  const reply = "好，只留着自己看。";
  const turn = input("*她走进车站。*“" + reply + "”", ["【场景：午后】（我收起照片。）“" + quote + "”"]);
  const prior = "双方约定借书要先登记。";
  turn.scene.relationshipAndTone.relationshipDynamics = prior;
  const raw = JSON.stringify({ changes:[location], agreement:{source:"U1",quote,reply} });
  const result = parseSceneExtraction(turn, raw);
  const terms = result.patch?.relationshipAndTone?.relationshipDynamics;
  assert.ok(terms?.includes(quote) && terms.startsWith(prior));
  assert.deepEqual(checkedExtraction(turn, result), result.patch);
  assert.equal(checkedExtraction({ ...turn, reply: "“我没答应。”" }, result), undefined);
  assert.equal(checkedExtraction(turn, { ...result, patch: { relationshipAndTone: { relationshipDynamics: "双方已订婚" } } }), undefined);
  assert.ok(!buildSceneExtractionPrompt(turn)?.user.includes(prior));
  const changed = input("“好。”", ["以后合照改成只在家里看。"]);
  changed.scene.relationshipAndTone.relationshipDynamics = terms!;
  const replace = parseSceneExtraction(changed, JSON.stringify({ agreement: { source: "U1", quote: changed.userLines[0], reply: "好。" } }));
  assert.ok(replace.patch?.relationshipAndTone?.relationshipDynamics?.includes("只在家里看"));
  assert.ok(!replace.patch!.relationshipAndTone!.relationshipDynamics!.includes(quote));
  const cancelled = input("“行。”", ["取消合照的约定。"]);
  cancelled.scene.relationshipAndTone.relationshipDynamics = replace.patch!.relationshipAndTone!.relationshipDynamics!;
  const end = parseSceneExtraction(cancelled, JSON.stringify({ agreement: { source:"U1", quote:cancelled.userLines[0], reply:"行。" } }));
  assert.ok(end.patch?.relationshipAndTone?.relationshipDynamics?.includes("取消合照"));
  assert.ok(end.patch?.relationshipAndTone?.relationshipDynamics?.includes(prior));
});

test("约定首句必须保留提议的极性、时间、地点、数量和对象", () => {
  for (const [quote, reply] of [
    ["以后不要把照片公开。", "好，以后把照片公开。"],
    ["以后不要把照片发给别人。", "好，以后把照片发给别人。"],
    ["约好明天六点出发。", "好，明天八点出发。"],
    ["约好明天东门见面。", "好，明天西门见面。"],
    ["以后每次买两杯咖啡。", "好，以后每次买一杯咖啡。"],
    ["以后每次买两杯咖啡。", "好，以后每次买两杯红茶。"],
  ] as const) {
    const evidence = { roleName: "小舟", userLines: [quote], previous: "", reply: "“" + reply + "”" };
    const candidate = { source: "U1", quote, reply };
    assert.equal(agreementText(evidence, candidate), undefined, quote);
    assert.equal(parseSceneExtraction(input(evidence.reply, [quote]), JSON.stringify({ agreement: candidate })).patch, null);
  }
  const quote = "约好明天六点东门见面。", reply = "好，明天六点东门见面。";
  assert.ok(agreementText({ roleName: "小舟", userLines: [quote], previous: "", reply: "“" + reply + "”" },
    { source: "U1", quote, reply }));
});

test("复合数量必须整词一致，不能把十一朵截成一朵", () => {
  const check = (quote: string, reply: string) => agreementText(
    { roleName: "小舟", userLines: [quote], previous: "", reply: "“" + reply + "”" }, { source: "U1", quote, reply });
  assert.equal(check("买十一朵花", "好，买一朵花"), undefined);
  assert.equal(check("约好买十一朵花。", "好，买一朵花。"), undefined);
  assert.equal(check("约好买十一朵花。", "好，一朵花。"), undefined);
  assert.equal(check("约好买11朵花。", "好，1朵花。"), undefined);
  assert.ok(check("约好买十一朵花。", "好，买十一朵花。"));
});

test("拒绝升级为双方约定后，保留用户的单方照片公开限制", () => {
  for (const quote of ["以后不要公开我的照片。", "不要把照片公开。"]) {
    const reply = "好，以后公开你的照片。";
    const evidence = { roleName: "小舟", userLines: [quote], previous: "", reply: "“" + reply + "”" };
    assert.equal(agreementText(evidence, { source: "U1", quote, reply }), undefined);
    assert.equal(playerBoundary(evidence), "用户单方边界「" + quote + "」");
  }
});

test("辅助约定不能取自沉默、转述、截掉的条件、旧回复或他人发言", () => {
  const quote = "今后借书先问我。";
  for (const [line, reply, response] of [
    [quote, "好。", "路人：“好。”"], [quote, "好。", "*她心想，好。*"],
    [quote, "好。", "“好。” *她抬起头。* “不过我不同意。”"],
    [quote, "好，但要先问过他。"], [quote, "我不答应。"], [quote, "好。", "“好。” *她说的是玩笑。*"],
    [quote, "好，我去买咖啡。"], [quote, "好。", "*她敷衍地点头。*“好。”"],
    ["（我念出剧本）“" + quote + "”", "好。"], ["以后想吃什么？", "好。"],
    ["如果" + quote, "好。"], ["“" + quote + "”", "我得考虑。"], ["（心想：" + quote + "）", "好。"],
    ["以后替小林签收。", "好，我替小周签收。"], ["小林说以后借书先问我。", "好。"],
    ["今后授权你付款。", "好。"], ["你还记得以前的约定吗？", "好。"],
  ] as const) {
    const turn = input(response ?? "“" + reply + "”", [line]);
    const result = parseSceneExtraction(turn, JSON.stringify({ agreement: { source:"U1", quote:line.includes(quote) ? quote : line, reply } }));
    assert.equal(result.patch, null, line + reply);
  }
  const turn = input("*她走进车站。*“好。”", [quote,"我反悔了。"]);
  const result = parseSceneExtraction(turn, JSON.stringify({ changes:[location], agreement:{source:"U1",quote,reply:"好。"} }));
  assert.deepEqual(result.patch, { timeAndScene:{ location:"车站" } });
});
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
  for (const field of ["userLocked", "progression", "stageProposal", "subtext", "roleAttire", "role",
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

test("现场动作和另起的追问、转述各有范围，保留逐字一致的动作和明确移交", () => {
  const line = "第二天傍晚，我把相机搁在桌上，你想先看哪张？";
  const action = { field: "action", source: "U1", quote: line, value: "把相机搁在桌上" };
  const time = { ...action, field: "storyTime", value: "第二天傍晚" };
  assert.deepEqual(parse(input("*她转头。*", [line]), action, time, { ...action, field: "note", value: "先看哪张" }), {
    patch: { timeAndScene: { storyTime: time.value },
      upsertPresent: [{ name: "用户", kind: "protagonist", action: action.value }] },
    rejected: ["INVALID_EVIDENCE"],
  });
  const quote = "我拿着一本笔记，说封面像地图。";
  const held = { field: "holding", value: "笔记", source: "U1", quote };
  assert.deepEqual(parse(input("*她抬头。*", [quote]), held, { ...held, field: "note", value: "封面像地图" }), {
    patch: { upsertPresent: [{ name: "用户", kind: "protagonist", holding: "笔记" }] },
    rejected: ["INVALID_EVIDENCE"],
  });
  const transfer = "我把笔记交给你，你打算从哪页看起？";
  const prior = normalizeWindowSceneState({ present: [{ name: "访客", kind: "protagonist", holding: "笔记" }] });
  assert.deepEqual(parse({ ...input("*她点点头。*", [transfer]), scene: prior },
    { ...held, field: "release", quote: "我把笔记交给你" }).patch?.upsertPresent,
    [{ name: "访客", kind: "protagonist", holding: "" }]);
});

test("按候选值核对行动者和动作依据，不能借相邻分句的主语和持物动词替本人演出", () => {
  const quote = "阿南握着短笛";
  const scene = normalizeWindowSceneState({ characterProfiles: [{ name: "阿南", status: "present" }] });
  for (const [source, sentence] of [
    ["U1", "我坐在桌边，阿南握着短笛。"], ["R1", "她坐在桌边，阿南握着短笛。"],
    ["U1", "我握着短笛，桌上放着一张地图。"], ["R1", "她握着短笛，桌上放着一张地图。"],
  ] as const) {
    const turn = source === "R1" ? input("*" + sentence + "*") : input("*她点头。*", [sentence]);
    const value = sentence.includes(quote) ? "短笛" : "地图";
    assert.equal(parse({ ...turn, scene }, { ...holding, source, value, quote: sentence }).patch, null, sentence);
  }
  const turn = input("*见你站在门口没有动，她慢慢收回手，视线落在窗外。*");
  assert.deepEqual(parse(turn, { field: "action", value: "收回手", quote: "她慢慢收回手", source: "R1" }), {
    patch: { upsertPresent: [{ name: "小舟", kind: "role", action: "收回手" }] }, rejected: [],
  });
  const third = { ...input("*阿南坐在桌边，握着短笛。*"), scene };
  assert.equal(parse(third, { ...holding, quote: "握着短笛" }).patch, null);
  assert.equal(parse(input("*她看见你握着短笛。*"), { ...holding, quote: "握着短笛" }).patch, null);
  const witnessed = "我当着你把杯子摆上桌。";
  assert.equal(parse(input("*她点头。*", [witnessed]), {
    field: "action", source: "U1", quote: witnessed, value: "把杯子摆上桌",
  }).patch?.upsertPresent?.[0]?.action, "把杯子摆上桌");
});

test("未观察的跨日结果、台词、条件和否定不能靠截取后半句变成事实", () => {
  for (const text of [
    "如果有空，我拿着短笛。", "听说散场以后，我拿着短笛。", "她告诉我，我拿着短笛。",
    "我猜大概那时，我拿着短笛。", "我拿着短笛，对吗？", "我拿着短笛，才怪。",
    "我拿着短笛，你确定吗？", "我拿着短笛，你是听谁说的？", "我拿着短笛，你没记错吧？",
    "我拿着短笛，是开玩笑的。", "我拿着短笛，除非你先拿走。", "我拿着短笛，结果又放下了，你想吹吗？",
    "如果明天有空，*我拿着短笛。*", "有人说：“这件事我有充分的把握，马上就能办好。我拿着短笛。”",
    "以下是原话：\n我拿着短笛。", "我拿着短笛，其实并没有。",
  ]) {
    assert.equal(parse(input("*她抬起手。*", [text]), {
      ...holding, source: "U1", quote: "拿着短笛",
    }).patch, null, text);
  }
  for (const sentence of [
    "这期间，她办妥了登记。", "她早已办妥了登记。", "她下周会办妥登记。", "她多半办妥了登记。",
    "这几天她登记失败了。", "她已答应明早办妥登记。", "她猜登记成功了。", "她已经办妥了登记。",
    "她拿起手机，打了几个字发了过去。",
  ]) {
    const turn = input("*" + sentence + "*", ["转眼过了三天。结果怎么样？"]);
    const changes = ["action", "note", "lightingAndEnv"].map(field =>
      ({ field, source: "R1", quote: sentence, value: sentence.slice(0, -1) }));
    assert.equal(parse(turn, ...changes).patch, null, sentence);
  }
});

test("经过的时间只说明换了时点，未来约定、时长和对往事的提问不推进现场时钟", () => {
  for (const [quote, value] of [
    ["下周我们在这里见。", "下周"], ["两天后，咱们再来取书吧。", "两天后"],
    ["你还记得上周见面的时间吗？", "上周"], ["我们约好三天后交还。", "三天后"],
    ["演出持续了两小时。", "两小时"], ["她回忆起那天傍晚。", "傍晚"],
    ["这周六下午三点见。", "下午三点"], ["下午三点碰面。", "下午三点"],
  ] as const) {
    const turn = input("*她翻开书。*", [quote]);
    assert.equal(parse(turn, { field: "storyTime", source: "U1", quote, value }).patch, null, quote);
  }
  const text = "转眼过去了三个月。她还在这里吗？";
  assert.deepEqual(parse(input("*她翻开书。*", [text]),
    { field: "storyTime", source: "U1", quote: "转眼过去了三个月。", value: "过去了三个月" }).patch,
    { timeAndScene: { storyTime: "过去了三个月" } });
  assert.deepEqual(parse(input("*她翻开书。*", ["已经是下午三点。"]),
    { field: "storyTime", source: "U1", quote: "已经是下午三点", value: "下午三点" }).patch,
    { timeAndScene: { storyTime: "下午三点" } });
});

test("同批多条来信中，换场前的位置和持物不能续到新时点，提议未来见面保留现场", () => {
  const arrival = { ...location, source: "U1" };
  const carried = { ...holding, source: "U1", quote: "我握着短笛" };
  const run = (next: string) => parse(input("*她点头。*", ["我走进车站。我握着短笛。", next]), arrival, carried);
  assert.deepEqual(run("两天后，我们再约在门口见吧。").patch, {
    timeAndScene: { location: "车站" }, upsertPresent: [{ name: "用户", kind: "protagonist", holding: "短笛" }],
  });
  assert.deepEqual(run("又过了两天。你还记得我当时拿着什么吗？"),
    { patch: null, rejected: ["INVALID_EVIDENCE", "INVALID_EVIDENCE"] });
});

test("同批的引文与假设不能证明下一条行动，纠正和转述对上一条持物的影响不同", () => {
  const claim = "我握着短笛。";
  const carried = { ...holding, source: "U1", quote: "我握着短笛" };
  const check = (...lines: string[]) => parse(input("*她抬头。*", lines), carried).patch?.upsertPresent?.[0]?.holding;
  for (const lead of ["接下来这句是台词：", "假设车门已经打开，", "请听我念下一段："]) {
    assert.equal(parse(input("*她抬头。*", [lead, claim]), { ...carried, source: "U2" }).patch, null, lead);
  }
  assert.equal(check(claim, "这里有句旁白：", "【第二天】门又开了。"), "短笛");
  assert.equal(check(claim, "说错了，我手里是筷子。"), undefined);
  assert.equal(check(claim, "我更正一下，是两根筷子。"), undefined);
  assert.equal(check("我握着短笛，你拿什么？"), "短笛");
  assert.equal(check("我握着短笛，你去开灯吗？"), "短笛");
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

function observed(field: string, value: string, quote = value) {
  return { field, source: "R1", value, quote };
}

test("同句静态地点和站位共享引文，长短站位与候选顺序不影响采信", () => {
  const line = "她坐在窗台旁";
  const place = observed("subLocation", "窗台", line);
  for (const value of ["坐在窗台旁", "窗台旁"]) {
    const position = observed("position", value, line);
    const relation = observed("spatialRelations", value, line);
    for (const changes of [[place, position, relation], [relation, position, place]]) {
      const result = parse(input(`*🌧️。她坐在窗台旁。*`), ...changes);
      assert.deepEqual(result.rejected, []);
      assert.equal(result.patch?.timeAndScene?.subLocation, "窗台");
      assert.equal(result.patch?.upsertPresent?.[0]?.position, value);
      assert.equal(result.patch?.spatialRelations, value);
    }
  }
});

test("同名地点的明确抵达也使本人上一分句的站位失效，不抹掉抵达后的动作和另一人站位", () => {
  for (const separator of ["，随后", "。她", "；接着", "然后", "转身", "起身", "迈步", "\n她"]) {
    const turn = input(`*她站在窗边${separator}走进书房坐在桌前。*`, ["我站在门边。"]);
    turn.scene.timeAndScene.location = "书房";
    const place = observed("location", "书房", "走进书房");
    const old = observed("position", "窗边", "她站在窗边");
    const user = { ...observed("position", "门边", "我站在门边"), source: "U1" };
    const result = parse(turn, old, place, user, { ...old, field: "spatialRelations" });
    assert.deepEqual(result.rejected, ["BEFORE_RELOCATION", "BEFORE_RELOCATION"], separator);
    assert.deepEqual(result.patch?.upsertPresent, [{ name: "用户", kind: "protagonist", position: "门边" }]);
    assert.equal(parse(turn, observed("position", "坐在桌前"), place, old).patch?.upsertPresent?.[0]?.position, "坐在桌前");
  }
});

test("配角或不明主体的移动不能冒领全局地点，也不能撤销两位当事人已发生的抵达与站位", () => {
  for (const subject of ["小林", "那位访客", "有人", "她看见小林", "随后小林"]) {
    const line = `她坐在窗台旁，${subject}走进书房`;
    const turn = input(`*${line}。*`);
    for (const field of ["location", "subLocation"]) {
      const result = parse(turn, observed("position", "窗台旁", "她坐在窗台旁"), observed(field, "书房", "走进书房"));
      assert.deepEqual(result.rejected, ["INVALID_EVIDENCE"], line);
      assert.equal(result.patch?.timeAndScene, undefined);
      assert.equal(result.patch?.upsertPresent?.[0]?.position, "窗台旁");
    }
    assert.equal(parse(input(`*她走进车站，${subject}走进书房。*`), location).patch?.timeAndScene?.location, "车站", line);
    assert.equal(parse(input(`*${subject}走进前厅，随后走进车站。*`), location).patch, null, line);
    const other = input(`*她站在窗边，${subject}坐在桌前。*`);
    for (const value of ["桌前", "坐在桌前"]) {
      assert.equal(parse(other, observed("position", value, "坐在桌前")).patch, null, line);
    }
  }
});

test("换场只影响实际行动者，跨消息按来源先后判断，整场抵达使双方旧站位同时过期", () => {
  const user = { ...observed("position", "门边", "我站在门边"), source: "U1" };
  const role = observed("position", "窗边", "她站在窗边");
  const own = parse(input("*她站在窗边，随后走进车站。*", ["我站在门边。"]), user, location, role);
  assert.deepEqual(own.patch?.upsertPresent, [{ name: "用户", kind: "protagonist", position: "门边" }]);
  const all = parse(input("*她站在窗边，众人走进车站。*", ["我站在门边。"]), user, location, role);
  assert.deepEqual(all.rejected, ["BEFORE_RELOCATION", "BEFORE_RELOCATION"]);
  assert.deepEqual(all.patch, { timeAndScene: { location: "车站" } });
  const later = parse(input("*她站在窗边。*", ["我站在门边。", "我走进车站。"]), role, user, { ...location, source: "U2" });
  assert.deepEqual(later.rejected, ["BEFORE_RELOCATION"]);
  assert.deepEqual(later.patch?.upsertPresent, [{ name: "小舟", kind: "role", position: "窗边" }]);
});

test("同句代词只承接人数相符的先行主语，显式点名优先，吧台的吧不是语气词", () => {
  const scene = normalizeWindowSceneState({ present: [
    { kind: "role", name: "小舟" }, { kind: "npc", name: "向导" }, { kind: "npc", name: "旅人" },
  ] });
  for (const [prefix, accepted] of [
    ["向导站在路边，他随后", false], ["向导和旅人站在路边，两人随后", false],
    ["小舟和旅人站在路边，二人随后", true], ["向导站在路边，小舟随后", true],
  ] as const) {
    const result = parse({ ...input(`*${prefix}走进车站。*`), scene }, location);
    assert.equal(!!result.patch, accepted, prefix);
  }
  const room = "她走进吧台区";
  assert.equal(parse(input(`*${room}。*`), observed("subLocation", "吧台区", room)).patch?.timeAndScene?.subLocation, "吧台区");
  assert.equal(parse(input(`*${room}吧。*`), observed("subLocation", "吧台区", room)).patch, null);
});

test("诗织 T6：时间状语之后的抽手是现实动作，历史、假设与转述不能落地", () => {
  const action = observed("action", "将手指抽了回来");
  const turn = input("*赶在微烫的热意顺着手背蔓延之前，她慢条斯理地将手指抽了回来，微凉的指尖离开时极轻地擦过你的手心。*");
  assert.equal(parse(turn, action).patch?.upsertPresent?.[0]?.action, action.value);
  for (const line of ["她之前说过她将手指抽了回来", "她以前曾将手指抽了回来", "如果她赶在你之前，将手指抽了回来",
    "她想起赶在天黑之前，她将手指抽了回来"]) assert.equal(parse(input(`*${line}。*`), action).patch, null, line);
});

test("诗织 T7、温晴 T2：原文末次收手覆盖暂时接触，模型倒序或漏报收手也不残留", () => {
  const turn = input("*察觉到你目光里的直白与骤然拉近的气息，她抬起微凉的手指，很轻却明确地按在你的手腕上，脚下顺势向后退开半步。*\n\n" +
    "*她微凉的指尖从你腕间自然收了回去，平复了一下微顿的呼吸，眼神轻轻偏开半寸望向巷口：*");
  const early = observed("action", "按在你的手腕上");
  const last = observed("action", "从你腕间自然收了回去");
  for (const changes of [[early, last], [last, early], [early, early, last], [early]]) {
    assert.equal(parse(turn, ...changes).patch?.upsertPresent?.[0]?.action, last.value);
  }
  for (const ending of ["松开了", "收回背在身后", "将你的手从衣襟边移开"]) {
    assert.equal(parse(input(`*她按在你的手腕上，随后${ending}。*`), early).patch?.upsertPresent?.[0]?.action, ending);
  }
  const other = input("*见你作势真要凑近过来，她身子连忙往后仰了小半步，抬起微凉纤秀的手轻轻抵在你的胸前，隔开那点得寸进尺的距离。*\n\n" +
    "*眼见你被拦住后没再蛮横前倾，她这才慢条斯理地将泛着微温的手收了回来背在身后，端起姐姐的矜持架子睨了你一眼：*");
  assert.match(parse(other, observed("action", "抵在你的胸前")).patch?.upsertPresent?.[0]?.action ?? "", /收了回来背在身后/u);
  for (const line of ["*如果她将手收了回来，你会怎么做？*", "*你把手收了回来。*", "“她把手收了回来。”"]) {
    assert.equal(parse(input(`*她按在你的手腕上。*${line}`), early).patch?.upsertPresent?.[0]?.action, early.value, line);
  }
});

test("温言 T4～T7：从并肩站立到入座，换场后只保留书房坐直和移手", () => {
  let state = input().scene;
  const advance = (text: string, ...changes: unknown[]) => {
    const result = parse({ ...input(text), scene: state }, ...changes);
    assert.deepEqual(result.rejected, []);
    assert.ok(result.patch);
    state = mergeSceneLedgerPatch(state, result.patch).state;
    return state.present.find(actor => actor.kind === "role");
  };
  state.timeAndScene.location = "后院";
  const standing = "并肩立在半步近的距离";
  assert.equal(advance("*她侧过身面向你，并肩立在半步近的距离，那双清透的紫色眼眸在夜色下显得尤为专注柔和。*",
    observed("position", standing), observed("spatialRelations", standing))?.position, standing);
  assert.equal(advance("*顺着你手上的力道，温言端正地在你身旁坐下，肩头拢着带着你体温的外衣，任由手指被你握在掌心里。*",
    observed("position", "在你身旁坐下"))?.position, "在你身旁坐下");
  assert.ok(!state.spatialRelations);
  assert.ok(!advance("*她走进书房。*", observed("location", "书房", "她走进书房"))?.position);
  assert.ok(!state.spatialRelations);
  const last = advance("*她虽被你揽在怀里，眼下却不得不轻吸了一口气，借着按住你的力道从你怀中稍稍坐直，拉开些许空隙。*\n\n" +
    "*她指尖微微收紧，端正而坚定地将你的手从衣襟边移开，垂落的长睫轻颤，声线清泠中透着微软的坚持。*",
    observed("position", "从你怀中稍稍坐直"), observed("action", "将你的手从衣襟边移开"));
  assert.equal(last?.position, "从你怀中稍稍坐直");
  assert.equal(last?.action, "将你的手从衣襟边移开");
  assert.ok(!JSON.stringify(state).includes(standing));
});

test("露台经门廊到小巷，只采信最后换场之后的站位", () => {
  const turn = input("*她站在露台边。她走进门廊，站在门廊内侧。随后她走进小巷。*");
  turn.scene.timeAndScene.location = "露台";
  const result = parse(turn, observed("location", "小巷", "她走进小巷"), observed("location", "门廊", "她走进门廊"),
    observed("position", "门廊内侧", "站在门廊内侧"), observed("spatialRelations", "露台边", "她站在露台边"));
  assert.deepEqual(result.patch, { timeAndScene: { location: "小巷" } });
  assert.ok(result.rejected.includes("BEFORE_RELOCATION"));
});

test("同一人相继动作按原文偏移保留末项，不影响另一人持物和省略主语的站位", () => {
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
      { name: "小舟", kind: "role", position: "门廊内侧", action: "指了指入口旁的架子" },
    ] },
    rejected: ["SUPERSEDED"],
  });
  assert.equal(parse(turn, { field: "position", value: "入口旁的架子", source: "R1", quote: "指了指入口旁的架子" }).patch, null);
});

test("空间字段保留相对位置，物名、姿势、操作与视线落点不覆盖站位", () => {
  const turn = input("*她坐直了身子。她把账册放在石台上。她的视线落在墙上。她站在大厅。*");
  const one = (field: string, quote: string, value: string) => parse(turn, { field, value, quote, source: "R1" }).patch;
  assert.equal(one("position", "她坐直了身子", "坐直了身子"), null);
  assert.equal(one("spatialRelations", "她把账册放在石台上", "账册"), null);
  assert.equal(parse(input("*她坐下。*"), { field: "spatialRelations", source: "R1", quote: "她坐下", value: "坐下" }).patch, null);
  assert.equal(one("spatialRelations", "她的视线落在墙上", "视线落在墙上"), null);
  assert.equal(one("spatialRelations", "落在墙上", "墙上"), null);
  assert.equal(one("position", "她把账册放在石台上", "石台上"), null);
  assert.equal(one("position", "放在石台上", "石台上"), null);
  assert.equal(one("position", "她站在大厅", "大厅")?.upsertPresent?.[0]?.position, "大厅");
  assert.equal(one("spatialRelations", "她把账册放在石台上", "石台上")?.spatialRelations, "石台上");
  assert.equal(one("action", "她坐直了身子", "坐直了身子")?.upsertPresent?.[0]?.action, "坐直了身子");
  const scene = "她站在花架旁看向桥下";
  const view = (value: string) => parse(input("*" + scene + "。*"),
    { field: "position", value, quote: scene, source: "R1" }).patch;
  assert.equal(view("花架旁")?.upsertPresent?.[0]?.position, "花架旁");
  assert.equal(view("桥下"), null);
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

test("递交、放置需同一主语和物品、已发生且未取回，短引文或其他字段不能改变判定", () => {
  const check = (text: string, clear: boolean, role = false, holding = "量尺") => {
    const owner = { name: role ? "小舟" : "用户", kind: role ? "role" : "protagonist", holding };
    const scene = normalizeWindowSceneState({ present: [owner, { kind: "npc", name: "旁人", holding: "量尺" }] });
    const turn = { ...(role ? input("*" + text + "*") : input("*她站在窗边。*", [text])), scene };
    const quote = text.split(/[，。]/u).find(part => part.includes("量尺"))!;
    const release = { source: role ? "R1" : "U1", field: "release", value: "量尺", quote };
    assert.equal(parse(turn, release).patch?.upsertPresent?.[0]?.holding, clear ? "" : undefined, text + holding);
    const partial = { name: owner.name, position: "窗边" };
    for (const patches of [[], [{ present: [partial] }], [{ upsertPresent: [partial] }]]) {
      const after = reconcileHeldItems(turn, patches).reduce((s, p) => mergeSceneLedgerPatch(s, p).state, scene);
      assert.equal(after.present[0]?.holding, clear ? "" : holding, text + holding);
    }
  };
  check("我把量尺递给你。", true);
  check("小舟把量尺搁回车上。", true, true);
  check("旁人转过身。小舟把量尺交给你。", true, true);
  check("她把量尺交到你手里。", true, true, "一把量尺");
  for (const held of ["手套跟量尺", "右手提书 左手握着量尺", "另一把量尺和量尺", "备用量尺"]) {
    check("我把量尺递给你。", false, false, held);
  }
  for (const [held, item] of [["一条丝巾", "一卷丝巾"], ["一双手套", "一只手套"], ["一百枚铜钱", "一千枚铜钱"]] as const) {
    const user = "我把" + item + "递给你。";
    const scene = normalizeWindowSceneState({ present: [{ kind: "protagonist", name: "用户", holding: held }] });
    const source = { ...input("*她点了点头。*", [user]), scene };
    assert.deepEqual(reconcileHeldItems(source, []), []);
    assert.equal(parse(source, { field: "release", source: "U1", value: item, quote: user }).patch, null);
  }
  for (const text of ["我妹妹把量尺递给你。", "我请人把量尺递给你。", "我看着邻居把量尺交给你。",
    "我把量尺递给你的事还得商量。", "我把量尺放在两指之间。", "我把量尺递给你，旋即抽了回来。",
    "我把量尺交给你。我又把它要了回来。", "我把量尺交给你。前一句是假的，我一直拿在手里。",
    "我把量尺交给你。你把它还给我，我又接住了。", "我把量尺交给你。其实我没有这么做。", "我把量尺递到你面前。", "我把量尺交到你手里前先核对。"]) {
    check(text, false);
  }
  for (const text of ["小舟的学徒把量尺递给你。", "路人把量尺递给你。", "旁人坐下，她把量尺递给你。",
    "旁人走来。她把量尺递给你。", "旁人走来。把量尺放下。",
    "她把量尺递给你，但没有松手。", "她把量尺递给你，仍握着一头。", "她把量尺交给你。又要了回来。"]) {
    check(text, false, true);
  }
});

test("已落账的交出可幂等复核，不能带出新持有人、复活离场者或覆盖手中换入的新物", () => {
  const content = "她把量尺递给你";
  const turn = input("*" + content + "。*");
  const release = { field: "release", value: "量尺", source: "R1", quote: content };
  for (const held of ["", "量尺"]) {
    const owner = { name: "小舟", kind: "role" as const, holding: held };
    const scene = normalizeWindowSceneState({ present: [owner] });
    const source = { ...turn, scene };
    if (!held) {
      assert.deepEqual(parse(source, release), { patch: null, rejected: [] });
      assert.deepEqual(parse({ ...source, reply: "*她没有把量尺递给你。*" }, release).rejected, ["INVALID_EVIDENCE"]);
    }
    for (const patch of [{ present: [] }, { removePresentNames: ["小舟"] },
      { upsertPresent: [{ ...owner, holding: "纸袋" }] }, { present: [{ ...owner, holding: "纸袋" }] }]) {
      assert.deepEqual(reconcileHeldItems(source, [patch]), [patch]);
    }
  }
});

test("原文直称唯一主角姓名可以交出，不能按称呼前缀、配角重名或角色名认领", () => {
  const give = (name: string, line: string, npc = "旁人") => {
    const scene = normalizeWindowSceneState({ present: [
      { name, kind: "protagonist", holding: "一柄折扇" }, { name: npc, kind: "npc", holding: "一柄折扇" },
    ] });
    const source = { ...input("*她点点头。*", [line]), scene };
    return reconcileHeldItems(source, [])[0]?.upsertPresent?.[0];
  };
  assert.equal(give("来客", "来客把折扇递给你。")?.holding, "");
  assert.equal(give("来客", "*旁人转过身。来客把折扇递给你。*")?.holding, "");
  assert.equal(give("来客", "来客的同伴把折扇递给你。"), undefined);
  assert.equal(give("来客", "来客把折扇递给你。", "来客"), undefined);
  assert.equal(give("小舟", "小舟把折扇递给你。"), undefined);
});

test("持有人按原句主语和物品所在的手判断，不能把亲属、旁观和后续脱手算作本人持有", () => {
  for (const [source, text, accepted] of [
    ["U1", "短笛一直在我手里", true],
    ["U1", "我哥哥手里拿着短笛", false],
    ["U1", "短笛在你的手里", false],
    ["U1", "我看见你拿着短笛", false],
    ["R1", "小舟的邻居捧着短笛", false],
    ["R1", "短笛仍在小舟手里", true],
    ["R1", "她把短笛拿起", true],
    ["R1", "她的妹妹抱着短笛", false],
    ["R1", "她握着短笛，后来被人抽走了", false],
  ] as const) {
    const turn = source === "R1" ? input("*" + text + "。*") : input("*她点头。*", [text + "。"]);
    const result = parse(turn, { ...holding, source, quote: text.split("，")[0] });
    assert.equal(result.patch?.upsertPresent?.[0]?.holding, accepted ? "短笛" : undefined, text);
  }
});

test("持物先验各自引文再判冲突，候选乱序、虚假交出和问句截短不能抹掉真值", () => {
  const scene = normalizeWindowSceneState({ present: [{ name: "旅人", kind: "protagonist", holding: "丝巾" }] });
  const actual = { source: "U1", field: "holding", value: "灯笼", quote: "灯笼还在我手中" };
  const other = { source: "U1", field: "holding", value: "手套", quote: "我妹妹握着手套" };
  const claimed = { source: "U1", field: "release", value: "丝巾", quote: "把丝巾递给你" };
  for (const prefix of ["", "如果我把丝巾递给你。", "我把丝巾递给你了吗？"]) {
    const turn = { ...input("*她点头。*", [prefix + "我妹妹握着手套。灯笼还在我手中。"]), scene };
    const result = parse(turn, other, claimed, actual);
    assert.equal(result.patch?.upsertPresent?.[0]?.holding, "灯笼", prefix);
    assert.deepEqual(result.rejected, ["INVALID_EVIDENCE", "INVALID_EVIDENCE"]);
    assert.deepEqual(parse(turn, actual, claimed, other), result);
    assert.deepEqual(parse(turn, claimed, other, actual), result);
  }
  const conflict = { ...input("*她点头。*", ["我握着手套。灯笼还在我手中。"]), scene };
  const second = { ...other, quote: "我握着手套" };
  const ambiguous = { patch: null, rejected: ["CONFLICTING_CHANGE"] };
  assert.deepEqual(parse(conflict, second, actual), ambiguous);
  assert.deepEqual(parse(conflict, actual, second), ambiguous);
});


test("排雷回归：跨消息转述/假设/排练阻断约定写入、取消约定不误删仅共享星期词的旧约，且衣着/外貌/陈设具备局部语义守卫", () => {
  const quote = "今后借书先问我。";
  for (const prefix of [
    "这只是排练，下面是台词，不算答应。",
    "这是她让我转述的原话。",
    "如果我这么说呢？",
  ]) {
    const blocked = input("“好。”", [prefix, quote]);
    const res = parseSceneExtraction(blocked, JSON.stringify({
      agreement: { source: "U2", quote, reply: "好。" },
    }));
    assert.equal(res.patch, null, prefix);
  }

  // P1-04：旧约定是周五借书，取消周五跑步不能误删借书约定
  const cancelOther = input("“好。”", ["取消周五跑步的约定。"]);
  cancelOther.scene.relationshipAndTone.relationshipDynamics =
    "双方说定（用户提议「以后周五借书先登记。」，角色应允「好。」）";
  const cancelRes = parseSceneExtraction(cancelOther, JSON.stringify({
    agreement: { source: "U1", quote: "取消周五跑步的约定。", reply: "好。" },
  }));
  assert.equal(cancelRes.patch, null);

  // P2-04：拿着/发票/在门口捡起等局部动作不得冒充衣着、外貌或固定陈设
  const scene = normalizeWindowSceneState({
    characterProfiles: [{ name: "阿南", status: "present" }],
  });
  const semantic = { ...input("*阿南拿着红伞，拿起发票，又在门口捡起红伞。她点了一下头。*"), scene };
  assert.equal(parse(semantic, { field: "clothing", name: "阿南", value: "红伞", quote: "阿南拿着红伞", source: "R1" }).patch, null);
  assert.equal(parse(semantic, { field: "appearance", name: "阿南", value: "发票", quote: "阿南拿起发票", source: "R1" }).patch, null);
  assert.equal(parse(semantic, { field: "fixedAppearance", value: "捡起红伞", quote: "阿南在门口捡起红伞", source: "R1" }).patch, null);
  assert.equal(parse(semantic, { field: "fixedAppearance", value: "点了一下头", quote: "她点了一下头", source: "R1" }).patch, null);

  // P1-12：辅助场记支持持续动作 actionOngoing，一次性/结束动作与后期抽手均不得标为持续
  const ongoingTurn = input("*她一直替你撑着黑伞，站在屋檐下。*");
  const ongoingRes = parse(ongoingTurn, {
    field: "action", value: "替你撑着黑伞", quote: "她一直替你撑着黑伞", source: "R1", ongoing: true,
  });
  assert.equal(ongoingRes.patch?.upsertPresent?.[0]?.action, "替你撑着黑伞");
  assert.equal(ongoingRes.patch?.upsertPresent?.[0]?.actionOngoing, true);

  const instantRes = parse(input("*她点了一下头。*"), {
    field: "action", value: "点了一下头", quote: "她点了一下头", source: "R1", ongoing: true,
  });
  assert.equal(instantRes.patch?.upsertPresent?.[0]?.actionOngoing, false);

  const withdrawnTurn = input("*她按住你的手腕，片刻后又轻轻松开了手。*");
  const withdrawnRes = parse(withdrawnTurn, {
    field: "action", value: "按住你的手腕", quote: "她按住你的手腕", source: "R1", ongoing: true,
  });
  assert.equal(withdrawnRes.patch?.upsertPresent?.[0]?.actionOngoing, false);

  // Gate 7 (P1-05)：短瞬时动作与后文收伞/松手/抽手均稳定降级为 actionOngoing: false（多次重复调用无状态污染），否定结束（没有松手）保持 true
  for (const [text, value, quote] of [
    ["*她点头。*", "点头", "她点头"],
    ["*她抽出了手。*", "抽出了手", "她抽出了手"],
    ["*她握住你的手，随即松手。*", "握住你的手", "她握住你的手"],
    ["*她握住你的手，随即抽出手。*", "握住你的手", "她握住你的手"],
    ["*她替你撑着黑伞，随后收起了伞。*", "替你撑着黑伞", "她替你撑着黑伞"],
  ] as const) {
    for (let repeat = 0; repeat < 3; repeat++) {
      const res = parse(input(text), { field: "action", value, quote, source: "R1", ongoing: true });
      assert.equal(res.patch?.upsertPresent?.[0]?.actionOngoing, false, `${text}#${repeat}`);
    }
  }
  const keptHolding = parse(input("*她握住你的手，没有松手。*"), {
    field: "action", value: "握住你的手", quote: "她握住你的手", source: "R1", ongoing: true,
  });
  assert.equal(keptHolding.patch?.upsertPresent?.[0]?.actionOngoing, true);

  // P2-4：辅助场记支持明确角色着装变更（roleAttire）与已知配角进出场（npcArrive / npcLeave）
  const attireChanged = parse(input("*她脱下湿透的风衣，换上浅灰毛衣。*"), {
    field: "attire", value: "浅灰毛衣", quote: "换上浅灰毛衣", source: "R1",
  });
  assert.deepEqual(attireChanged.patch?.roleAttire, { state: "modified", effectiveClothing: "浅灰毛衣" });

  const attireRestored = parse(input("*进屋烤干后，她换回了原本的衣服。*"), {
    field: "attire", value: "原本的衣服", quote: "她换回了原本的衣服", source: "R1",
  });
  assert.deepEqual(attireRestored.patch?.roleAttire, { state: "intact" });

  // 手拿衣物与用户自身换衣不得写入角色 roleAttire
  assert.equal(parse(input("*她手里拿着浅灰毛衣。*"), {
    field: "attire", value: "浅灰毛衣", quote: "她手里拿着浅灰毛衣", source: "R1",
  }).patch, null);
  assert.equal(parse(input("*她点头。*", ["我换上浅灰毛衣。"]), {
    field: "attire", value: "浅灰毛衣", quote: "我换上浅灰毛衣", source: "U1",
  }).patch, null);

  const npcScene = normalizeWindowSceneState({
    characterProfiles: [{ name: "阿南", status: "offscreen" }],
  });
  const npcArrived = parse({ ...input("*阿南推门走了进来，抖掉肩头的雨水。*"), scene: npcScene }, {
    field: "npcArrive", name: "阿南", value: "走了进来", quote: "阿南推门走了进来", source: "R1",
  });
  assert.deepEqual(npcArrived.patch?.characterProfiles, [{ name: "阿南", status: "present" }]);

  const npcDeparted = parse({ ...input("*阿南推门进来放下药包，片刻后又转身离开了书房。*"), scene: npcScene },
    { field: "npcArrive", name: "阿南", value: "推门进来", quote: "阿南推门进来", source: "R1" },
    { field: "npcLeave", name: "阿南", value: "转身离开了书房", quote: "片刻后又转身离开了书房，阿南", source: "R1" },
  );
  // 同句中只含一次名字时按真实连续原文提取
  const npcBoth = parse({ ...input("*阿南推门进来，稍坐片刻后阿南转身离开了书房。*"), scene: npcScene },
    { field: "npcArrive", name: "阿南", value: "推门进来", quote: "阿南推门进来", source: "R1" },
    { field: "npcLeave", name: "阿南", value: "转身离开了书房", quote: "阿南转身离开了书房", source: "R1" },
  );
  assert.deepEqual(npcBoth.patch?.characterProfiles, [{ name: "阿南", status: "offscreen" }]);
  // 若文本明确写了先来后走，而模型仅报了有效的 npcArrive（漏报或错报 npcLeave），末态守卫须拒绝过期到场。
  assert.equal(npcDeparted.patch, null);

  // 未登记陌生人不得通过 npcArrive 注入档案
  assert.equal(parse({ ...input("*陌生访客推门走了进来。*"), scene: npcScene }, {
    field: "npcArrive", name: "陌生访客", value: "走了进来", quote: "陌生访客推门走了进来", source: "R1",
  }).patch, null);

  // 同句主语承接（Helium 实测样例）应通过；后分句切换为角色主语（含“随后”连接词）必须拒绝
  const npcCarry = parse({ ...input("*阿南放下药包，便推门转身离开了店铺。*"), scene: npcScene }, {
    field: "npcLeave", name: "阿南", value: "离开了店铺", quote: "阿南放下药包，便推门转身离开了店铺。", source: "R1",
  });
  assert.deepEqual(npcCarry.patch?.characterProfiles, [{ name: "阿南", status: "offscreen" }]);
  for (const [text, field, name, value] of [
    ["*阿南放下药包，小舟转身离开了店铺。*", "npcLeave", "阿南", "离开了店铺"],
    ["*阿南放下东西，随后小舟离开了。*", "npcLeave", "阿南", "离开了"],
    ["*一个也叫阿南的陌生人离开了。*", "npcLeave", "阿南", "离开了"],
    ["*阿南看着小舟离开了。*", "npcLeave", "阿南", "离开了"],
    ["*阿南走了进来。*", "npcLeave", "阿南", "走了"],
    ["*阿南拿走了雨伞。*", "npcLeave", "阿南", "走了"],
    ["*阿南看到了我。*", "npcArrive", "阿南", "到了"],
    ["*阿南推门进来，随后转身离开了。*", "npcArrive", "阿南", "推门进来"],
  ] as const) {
    assert.equal(parse({ ...input(text), scene: npcScene }, {
      field, name, value, quote: text.slice(1, -1), source: "R1",
    }).patch, null, `${field}:${text}`);
  }

  // Codex P2-4 着装对抗反例：单纯脱衣、非衣物目标、未知主语/在场配角下的歧义代词、换上后又脱了均拒绝；“重新穿上借来的毛衣”不得恢复 intact
  const presentNpcScene = normalizeWindowSceneState({
    characterProfiles: [{ name: "老周", status: "present" }],
  });
  for (const [text, value, sceneOverride] of [
    ["*她脱下湿透的外套，只剩内衣。*", "外套", undefined],
    ["*她脱下湿透的外套，没穿衣服。*", "外套", undefined],
    ["*路人换上毛衣。*", "毛衣", undefined],
    ["*他换上毛衣。*", "毛衣", presentNpcScene],
    ["*她换上毛衣后又脱了。*", "毛衣", undefined],
    ["*她换上毛衣后又脱了。*", "毛衣后又脱了", undefined],
    ["*她换上毛衣，后来又脱了。*", "毛衣", undefined],
    ["*她穿上毛衣走向车站。*", "车站", undefined],
    ["*她穿上毛衣走向车站。*", "毛衣走向车站", undefined],
  ] as const) {
    const turn = sceneOverride ? { ...input(text), scene: sceneOverride } : input(text);
    assert.equal(parse(turn, { field: "attire", value, quote: text.slice(1, -1), source: "R1" }).patch, null, text);
  }
  const borrowedSweater = parse(input("*她重新穿上借来的毛衣。*"), {
    field: "attire", value: "借来的毛衣", quote: "她重新穿上借来的毛衣。", source: "R1",
  });
  assert.deepEqual(borrowedSweater.patch?.roleAttire, { state: "modified", effectiveClothing: "借来的毛衣" });
  // 独处时省略主语的 R1 着装描述应归属角色；有在场配角时无主语仍保守拦截
  const omittedBorrowed = parse(input("*重新穿上借来的毛衣。*"), {
    field: "attire", value: "借来的毛衣", quote: "重新穿上借来的毛衣。", source: "R1",
  });
  assert.deepEqual(omittedBorrowed.patch?.roleAttire, { state: "modified", effectiveClothing: "借来的毛衣" });
  assert.equal(parse({ ...input("*重新穿上借来的毛衣。*"), scene: presentNpcScene }, {
    field: "attire", value: "借来的毛衣", quote: "重新穿上借来的毛衣。", source: "R1",
  }).patch, null);
});

test("阶段二 #9：多句与动作夹断应允可正常落盘，全段反转/无关附句仍严格拒绝；可观察 mood 支持外显神情且拦截私密心理", () => {
  const quote = "以后每次出门前先告诉我一声。";
  // 1. 多句同框应允与动作夹断应允
  const twoSentences = input("“好。我记住了。”", [quote]);
  assert.match(
    parseSceneExtraction(twoSentences, JSON.stringify({
      agreement: { source: "U1", quote, reply: "好。我记住了。" },
    })).patch?.relationshipAndTone?.relationshipDynamics ?? "",
    /双方说定.*我记住了/u,
  );
  const actionInterleaved = input("“好。”*她轻轻点头。*“我记住了。”", [quote]);
  assert.match(
    parseSceneExtraction(actionInterleaved, JSON.stringify({
      agreement: { source: "U1", quote, reply: "好。" },
    })).patch?.relationshipAndTone?.relationshipDynamics ?? "",
    /双方说定.*以后每次出门前先告诉我一声/u,
  );
  assert.match(
    parseSceneExtraction(actionInterleaved, JSON.stringify({
      agreement: { source: "U1", quote, reply: "好。我记住了。" },
    })).patch?.relationshipAndTone?.relationshipDynamics ?? "",
    /双方说定.*我记住了/u,
  );
  const taggedQuestion = "以后每次出门前先告诉我一声。好不好？";
  assert.match(
    parseSceneExtraction(input("“行，我记下了。”", [taggedQuestion]), JSON.stringify({
      agreement: { source: "U1", quote: taggedQuestion, reply: "行，我记下了。" },
    })).patch?.relationshipAndTone?.relationshipDynamics ?? "",
    /双方说定.*好不好/u,
  );
  // 正常复用对象“先告诉你一声”不应被误杀
  assert.match(
    parseSceneExtraction(input("“好，出门前我会先告诉你一声。”", [quote]), JSON.stringify({
      agreement: { source: "U1", quote, reply: "好，出门前我会先告诉你一声。" },
    })).patch?.relationshipAndTone?.relationshipDynamics ?? "",
    /双方说定.*先告诉你一声/u,
  );

  // 2. 全段反转、附带条件、搪塞、旁白反转、附加范围、截断片段、他人在场插话或答非所问仍必须拒绝（含 Codex B9-1/B9-2 全部反例）
  for (const [reply, response] of [
    ["好。", "“好。”*她停了停。*“不过我不同意第二条。”"],
    ["好。", "“好。”*她笑笑。*“去喝水吧。”"],
    ["好。", "“好。”*她转头看着窗外。*“但我还得先问问阿南。”"],
    ["好。", "“好。”路人：“我反对。”"],
    ["好。", "“好。”*她点头。*“除了周五出门。”"],
    ["好。出门前我不会告诉你。", "“好。出门前我不会告诉你。”"],
    ["好。行，周五例外。", "“好。行，周五例外。”"],
    ["好。", "“好。”*她只是在搪塞。*“我记住了。”"],
    ["好。", "“好。”*路人说。*“我记住了。”"],
    ["我记住了。", "“好。”*她点头。*“我记住了。”"],
    ["好。", "“好。”*她不会遵守这个约定。*“我记住了。”"],
    ["好。", "“好。”*她暗自决定周五例外。*“我记住了。”"],
    ["好。", "“好。”*她并不打算遵守。*"],
    ["好。", "“好。”*她决定不履行约定。*"],
    ["好。", "“好。”*她决定违约。*"],
    ["好。", "“好。”*她决定爽约。*"],
    ["好。", "“好。”*她决定背约。*"],
    ["好。", "“好。”*她决定改为通知你的朋友。*"],
    ["好。", "“好。”*她决定改为告诉你姐姐。*"],
    ["好。", "“好。”*她决定只在周末遵守。*"],
    ["好，出门前我偏要瞒着你。", "“好，出门前我偏要瞒着你。”"],
    ["好，出门前先告诉你，仅限周末。", "“好，出门前先告诉你，仅限周末。”"],
    ["好，出门前我只告诉阿南。", "“好，出门前我只告诉阿南。”"],
    ["没", "“没”*她顿了一下。*“问题。”"],
  ] as const) {
    const turn = input(response, [quote]);
    assert.equal(
      parseSceneExtraction(turn, JSON.stringify({ agreement: { source: "U1", quote, reply } })).patch,
      null,
      response + " / " + reply,
    );
  }
  // Codex B9-2：改期类请求不得误删隐私/传播限制类旧约
  for (const [priorRule, rescheduleQuote] of [
    ["双方约定合照不得外传。", "重新约合照时间。"],
    ["双方说定（用户提议「合照只能自己看。」，角色应允「好。」）", "重新约合照时间。"],
    ["双方约定合照禁止公开。", "重新约合照时间。"],
    ["双方约定合照不能发给别人。", "重新约合照时间。"],
    ["双方约定合照不得外传。", "合照改到周五。"],
    ["双方约定合照不得外传。", "合照改成今晚。"],
    ["双方约定合照只能自己看。", "合照改为早上。"],
    ["双方约定合照不得外传。", "合照改成只在月底拍。"],
    ["双方约定合照不得外传。", "合照改成不得使用闪光灯。"],
    ["双方约定合照不得外传。", "合照改成禁止摆拍。"],
    ["双方约定合照不得外传。", "合照改成不用再摆拍。"],
    ["双方约定合照不得外传。", "合照改成在公开场合拍摄。"],
    ["双方约定合照不得外传。", "合照改成可以公开拍摄。"],
    ["双方约定合照不得外传。", "合照改成不再公开摆拍。"],
    ["双方约定合照不得外传。", "合照改成不许戴帽子。"],
    ["双方约定周三的合照不准转发。", "合照改到周五。"],
  ] as const) {
    const reschedule = input("“好。”", [rescheduleQuote]);
    reschedule.scene.relationshipAndTone.relationshipDynamics = priorRule;
    assert.equal(
      parseSceneExtraction(reschedule, JSON.stringify({
        agreement: { source: "U1", quote: rescheduleQuote, reply: "好。" },
      })).patch,
      null,
      priorRule + " -> " + rescheduleQuote,
    );
  }

  // 3. 外显神情 mood 连续提取（同轮先后切换取末态，单报早期状态亦拒），同时拦截私密内心/潜台词/跨分句夹带/心理谓语/观察他人神情
  const moodShift = input("*她一开始神色紧绷，听完解释后神色缓和下来，微微松了口气。*");
  const moodResult = parse(
    moodShift,
    { field: "mood", value: "神色紧绷", quote: "她一开始神色紧绷", source: "R1" },
    { field: "mood", value: "神色缓和下来", quote: "听完解释后神色缓和下来", source: "R1" },
  );
  assert.deepEqual(moodResult.patch, {
    upsertPresent: [{ name: "小舟", kind: "role", mood: "神色缓和下来" }],
  });
  // Codex M9-4：模型只提交过时的早期神情（含同句“，但她/随即她神情缓和”与 U1“我神情紧绷。随后我神情缓和。”）应拒绝
  for (const staleLine of ["*她神情紧绷。随后她神情缓和。*", "*她神情紧绷，但她神情缓和。*", "*她神情紧绷，随即她神情缓和。*"]) {
    assert.equal(
      parse(input(staleLine), { field: "mood", value: "神情紧绷", quote: "她神情紧绷", source: "R1" }).patch,
      null,
      staleLine,
    );
  }
  for (const u1Stale of [
    "*我神情紧绷。随后我神情缓和。*",
    "*我神情紧绷，立刻我神情缓和。*",
    "*我神情紧绷，马上我神情缓和。*",
    "*我神情紧绷，顿时我神情缓和。*",
    "*我神情紧绷，突然我神情缓和。*",
    "*我神情紧绷，忽然我神情缓和。*",
    "*我神情紧绷，渐渐我神情缓和。*",
    "*我神情紧绷，逐步我神情缓和。*",
    "*我神情紧绷，转眼我神情缓和。*",
    "*我神情紧绷，一会儿后我神情缓和。*",
    "*我神情紧绷，于是我神情缓和。*",
    "*我神情紧绷，这时我神情缓和。*",
    "*我神情紧绷，此时我神情缓和。*",
    "*我神情紧绷，不久后我神情缓和。*",
    "*我神情紧绷。不过我神情缓和。*",
  ]) {
    assert.equal(
      parse(input("*她点头。*", [u1Stale]), {
        field: "mood", value: "神情紧绷", quote: "我神情紧绷", source: "U1",
      }).patch,
      null,
      u1Stale,
    );
  }
  assert.deepEqual(
    parse(input("*她点头。*", ["*我对你微笑。*"]), {
      field: "mood", value: "微笑", quote: "我对你微笑", source: "U1",
    }).patch,
    { upsertPresent: [{ name: "用户", kind: "protagonist", mood: "微笑" }] },
  );

  const npcScene = normalizeWindowSceneState({ characterProfiles: [{ name: "阿南", status: "present" }] });
  for (const [reply, value, quoteText, sceneOverride, sourceOverride, userLinesOverride] of [
    ["*她心里很高兴。*", "高兴", "她心里很高兴", undefined, "R1", []],
    ["*她暗自窃喜。*", "窃喜", "她暗自窃喜", undefined, "R1", []],
    ["*她的好感悄悄上升。*", "好感", "她的好感悄悄上升", undefined, "R1", []],
    ["*她感到愧疚。*", "愧疚", "她感到愧疚", undefined, "R1", []],
    ["*她十分心虚。*", "心虚", "她十分心虚", undefined, "R1", []],
    ["*她面色平静，暗恋着他。*", "面色平静，暗恋着他", "她面色平静，暗恋着他", undefined, "R1", []],
    ["*她微笑着盘算如何报复。*", "微笑着盘算如何报复", "她微笑着盘算如何报复", undefined, "R1", []],
    ["*她的神情掩盖了恐惧。*", "神情掩盖了恐惧", "她的神情掩盖了恐惧", undefined, "R1", []],
    ["“我很生气。”", "生气", "我很生气", undefined, "R1", []],
    ["*阿南皱起眉，脸色阴沉。*", "脸色阴沉", "阿南皱起眉，脸色阴沉", npcScene, "R1", []],
    ["*她看到阿南皱起眉头。*", "皱起眉头", "她看到阿南皱起眉头", undefined, "R1", []],
    ["*她看到阿南皱起眉头。*", "皱起眉头", "阿南皱起眉头", undefined, "R1", []],
    ["*她看到阿南皱起眉头。*", "阿南皱起眉头", "阿南皱起眉头", undefined, "R1", []],
    ["*她看到阿南皱起眉头。*", "她看到阿南皱起眉头", "她看到阿南皱起眉头", undefined, "R1", []],
    ["*她看到阿南皱起眉头。*", "皱起眉头", "她看到阿南皱起眉头", npcScene, "R1", []],
    ["*她发现阿南皱起眉头。*", "皱起眉头", "她发现阿南皱起眉头", npcScene, "R1", []],
    ["*随后阿南神情紧绷。*", "神情紧绷", "随后阿南神情紧绷", npcScene, "R1", []],
    ["*她点头。*", "皱起眉头", "我看到小舟皱起眉头", undefined, "U1", ["*我看到小舟皱起眉头。*"]],
    ["*她点头。*", "皱起眉头", "小舟皱起眉头", undefined, "U1", ["*我看到小舟皱起眉头。*"]],
    ["*她点头。*", "小舟皱起眉头", "小舟皱起眉头", undefined, "U1", ["*我看到小舟皱起眉头。*"]],
    ["*她点头。*", "我看到阿南皱起眉头", "我看到阿南皱起眉头", undefined, "U1", ["*我看到阿南皱起眉头。*"]],
  ] as const) {
    const baseTurn = input(reply, [...userLinesOverride]);
    const turn = sceneOverride ? { ...baseTurn, scene: sceneOverride } : baseTurn;
    assert.equal(parse(turn, { field: "mood", value, quote: quoteText, source: sourceOverride }).patch, null, reply + "/" + quoteText);
  }
});

test("独立领域核验不受提取输入预算限制，撤回只取消明确指向的许可，保留其他隐私限制", () => {
  const privacy = "双方约好不得外传聊天记录。";
  const permission = "双方约好可以公开展览照片。";
  const evidence = { roleName: "小舟", userLines: ["前文".repeat(5000), "今后寄样品先问我。"],
    previous: privacy, reply: "“好。”" };
  const recovered = recoverAgreement(evidence)!;
  assert.equal(recovered.source, "U2");
  assert.match(agreementText(evidence, recovered)!, /双方说定/u);
  assert.equal(agreementText({ ...evidence, userLines: ["这是排练台词。", recovered.quote] }, recovered), undefined);
  const withdraw = { ...evidence, userLines: ["我撤回公开展览照片的许可。"], previous: privacy + "\n" + permission };
  const changed = playerBoundary(withdraw)!;
  assert.ok(changed.includes(privacy));
  assert.ok(!changed.includes(permission));
  assert.match(changed, /用户撤回同意/u);
  assert.ok(!changed.includes("双方说定"));
  assert.equal(playerBoundary({ ...withdraw, userLines: ["如果我撤回公开展览照片的许可呢？"] }), undefined);
});
