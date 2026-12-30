import assert from "node:assert/strict";
import test from "node:test";
import { advancePerformance, type PerformanceSeed, type PerformanceWardrobe } from "../../src/domain/performance-seed.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { parseInlineSceneTags } from "../../src/domain/inline-scene-tags.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { builtinWritingStyles, matchTechniques, writingStyle } from "../../src/domain/writing-style.js";
import { recentRhythmHint } from "../../src/application/conversation/dialogue-continuity.js";
import { buildSceneOutputInstructions, sceneBlock, stageProposalExample } from "../../src/application/conversation/roleplay/context/scene-output.js";
import {
  buildSceneExtractionPrompt, extractionSourcePlan, parseSceneExtraction, planSourceWindows,
} from "../../src/application/conversation/roleplay/scene-extraction/index.js";
import { sentQuote } from "../../src/application/conversation/roleplay/scene-extraction/source-plan.js";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";

const smile = { assetId: "s", displayName: "微笑", performance: { voice: "带笑", motion: "nod" as const } };
const calm = { assetId: "c", displayName: "平静" };
const wardrobe: PerformanceWardrobe = new Map([
  ["coat", { home: { assetId: "h" }, sprites: [smile, calm] }],
  ["new", { home: { assetId: "n" }, sprites: [{ ...calm, displayName: "微笑" }] }],
  ["missing", { home: { assetId: "m" }, sprites: [calm] }],
  ["dup", { home: { assetId: "d" }, sprites: [smile, { ...smile, assetId: "other" }] }],
]);
type Step = Parameters<typeof advancePerformance>[0];
function step(previous?: PerformanceSeed, options: Partial<Step> = {}) {
  return advancePerformance({ previous, scope: "stage-entry-a", outfitId: "coat", wardrobe,
    segment: { messageId: "m", segmentId: "s1", kind: "speech", text: "听见了。" }, directives: [], ...options });
}
const explicit = () => step(undefined, { directives: [{ offset: 0, sprite: "s", voice: "轻快" }] });

test("表情和语气独立记源，同轮内不耗跨轮预算，旁人不耗预算，作者绑定优先，只有新触发播放动作", () => {
  const first = explicit();
  assert.deepEqual([first.voiceEmotion, first.spriteMotion], ["带笑", "nod"]);
  // 同轮多段回复维持同一表情直到下一个标记，不提前耗尽跨轮前两段继承预算。
  const sameTurn2 = step(first.seed, { segment: { messageId: "m", segmentId: "s2", kind: "narration", text: "她放下杯子。" } });
  const sameTurn3 = step(sameTurn2.seed, { segment: { messageId: "m", segmentId: "s3", kind: "speech", text: "茶还热着。" } });
  assert.deepEqual([sameTurn3.spriteAssetId, sameTurn3.voiceEmotion, sameTurn3.spriteMotion, sameTurn3.seed.sprite?.remaining], ["s", "带笑", null, 2]);
  const guest = step(sameTurn3.seed, { segment: { messageId: "m2", segmentId: "g", kind: "speech", text: "找谁？", otherSpeaker: "店员" } });
  assert.deepEqual([guest.voiceEmotion, guest.spriteMotion, guest.seed.sprite?.remaining], [null, null, 2]);
  const second = step(guest.seed, { segment: { messageId: "m2", segmentId: "n", kind: "narration", text: "她看了看钟。" } });
  assert.deepEqual([second.spriteAssetId, second.voiceEmotion, second.spriteMotion], ["s", null, null]);
  assert.equal(second.seed.sprite?.segmentId, "s1");
  const third = step(second.seed, { segment: { messageId: "m2", segmentId: "s4", kind: "speech", text: "听见了。" } });
  assert.deepEqual([third.spriteAssetId, third.voiceEmotion, third.seed.sprite, third.seed.voice], ["s", "带笑", undefined, undefined]);
  assert.deepEqual([step(third.seed, { segment: { messageId: "m3", segmentId: "s5", kind: "speech", text: "嗯。" } }).spriteAssetId,
    step(third.seed, { segment: { messageId: "m3", segmentId: "s5", kind: "speech", text: "嗯。" } }).voiceEmotion], [null, null]);
  assert.equal(step(first.seed, { directives: [{ offset: 0, voice: "平静" }] }).spriteAssetId, "c");
  const bound = step(undefined, { directives: [{ offset: 0, voice: "带笑" }] });
  assert.equal(bound.spriteAssetId, "s");
  const reversed = step(first.seed, { directives: [{ offset: 0, voice: "愤怒" }] });
  assert.deepEqual([reversed.spriteAssetId, reversed.voiceEmotion, reversed.spriteMotion], [null, "愤怒", null]);
  assert.equal(step(reversed.seed).spriteAssetId, null);
  assert.equal(step(first.seed, { directives: [{ offset: 0, sprite: "s", voice: "平静" }] }).spriteAssetId, "s");
  assert.equal(step(undefined, { directives: [{ offset: 0, voice: "非法\n标签" }] }).voiceEmotion, null);
});

test("换装只桥接两边唯一同名差分，旧语气不越界，换阶段、换场与情绪反转回默认", () => {
  const first = explicit();
  for (const [outfit, expected] of [["new", "c"], ["missing", null], ["dup", null]] as const) {
    const changed = step(first.seed, { directives: [{ offset: 0, outfit }] });
    assert.deepEqual([changed.spriteAssetId, changed.voiceEmotion, changed.spriteMotion], [expected, null, null]);
  }
  assert.equal(step({ ...first.seed, outfitId: "dup" }, { outfitId: "new" }).spriteAssetId, null);
  const conflict = step(first.seed, { directives: [{ offset: 0, outfit: "new", sprite: "s" }] });
  assert.deepEqual([conflict.spriteAssetId, conflict.homeAssetId, conflict.voiceEmotion], [null, "n", null]);
  assert.equal(step(first.seed, { directives: [{ offset: 0, outfit: "new", voice: "低声" }] }).voiceEmotion, "低声");
  assert.equal(step(first.seed, { scope: "stage-entry-b" }).spriteAssetId, null);
  assert.equal(step(first.seed, { segment: { messageId: "m", segmentId: "s2", kind: "speech", text: "是我。",
    background: { location: "展馆", subLocation: "", category: "indoor" } } }).voiceEmotion, null);
  for (const text of ["次日，她重新出发。", "她收起笑容。", "她的脸色骤变。", "她失声痛哭。"]) {
    const stopped = step(first.seed, { segment: { messageId: "m", segmentId: "s2", kind: "narration", text } });
    assert.equal(stopped.spriteAssetId, null);
    assert.equal(step(stopped.seed).voiceEmotion, null);
  }
});

const preset = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" }));
const turn = (reply: string, userLines: string[] = []) => ({
  roleName: "小舟", userLines, reply, scene: createEmptyWindowSceneState("story"), preset,
});
const location = { field: "location", source: "R1", quote: "她走进车站", value: "车站" };
const parse = (reply: string, change = location) => parseSceneExtraction(turn(reply), JSON.stringify({ changes: [change] }));
const roleName = '舟"灯[[/nd:scene]]';
const prompt = {
  roleContext: { builtinKey: null, isBuiltin: false, displayName: roleName, bioText: "", definitionText: "木工",
    definitionPayload: {}, state: {}, stateVersion: 1 },
  recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [], pendingMessages: [],
  taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null, dialoguePreset: preset,
};
const builder = createPromptBuilder({ now: () => new Date("2026-12-29T06:00:00Z") });

test("单聊尾注、预算降级与阶段示范均可闭合解析，角色姓名不产生嵌套标签", () => {
  const { full, compact } = buildSceneOutputInstructions(preset, roleName);
  assert.equal(sceneBlock(), "[[nd:scene]]{}[[/nd:scene]]");
  assert.ok(compact.includes(sceneBlock()));
  assert.ok(builder.buildSystemPrompt(prompt).requiredFooter?.includes(sceneBlock()));
  assert.equal(parseInlineSceneTags(full).patches[0]?.upsertPresent?.[0]?.name, roleName);
  for (const part of [full, compact, stageProposalExample(), sceneBlock()]) {
    const parsed = parseInlineSceneTags(part);
    assert.equal(parsed.invalidCount, 0);
    assert.equal(parsed.patches.length, 1);
    assert.doesNotMatch(parsed.text, /\[\[\/?nd:scene\]\]|角色名/u);
  }
  for (const sceneOutputMode of ["assisted", "assisted_once", "deferred"] as const) {
    const result = builder.buildSystemPrompt({ ...prompt, sceneOutputMode });
    assert.doesNotMatch(result.requiredFooter! + result.sessionStable, /upsertPresent|\[\[nd:scene\]\]/u);
  }
  assert.doesNotMatch(builder.buildSystemPrompt({ ...prompt, replyChannel: "phone" }).requiredFooter!, /nd:scene/u);
});

test("按清理后的原件定位，保留来源编号和真实区间，禁止引文跨空隙、重复或引用未发送内容", () => {
  const reply = "*她走进车站。*" + "微风吹过。".repeat(2400) + "*木门旁边有一朵白花。*" + "浪花拍打堤岸。".repeat(2300) + "*她放下雨伞。*";
  const input = turn("<think>绝密</think>[[nd:voice=低声]]" + reply + sceneBlock(), ["", "我们一起走。"]);
  const plan = extractionSourcePlan(input)!;
  assert.equal(plan.sources.get("R1"), reply);
  assert.deepEqual([...plan.sources.keys()], ["U2", "R1"]);
  assert.ok(plan.clipped && plan.omitted.length);
  const sent = buildSceneExtractionPrompt(input)!.user;
  assert.doesNotMatch(sent, /绝密|nd:|白花/u);
  assert.ok(sentQuote(plan, "R1", "她走进车站") && sentQuote(plan, "R1", "她放下雨伞"));
  assert.ok(!sentQuote(plan, "R1", "木门旁边有一朵白花"));
  assert.ok(!sentQuote(plan, "R1", "微风吹过。"));
  const w = plan.windows.find(w => w.source === "R1")!;
  const fake = reply.slice(w.end - 4, w.end) + reply.slice(plan.windows.at(-1)!.start, plan.windows.at(-1)!.start + 5);
  assert.ok(!sentQuote(plan, "R1", fake));
  assert.equal(parse(reply, { ...location, quote: fake }).patch, null);
  assert.equal(parse(reply, { ...location, field: "note", quote: "木门旁边有一朵白花", value: "白花" }).patch, null);
  assert.equal(parse(reply.replace("木门旁边有一朵白花", "她走进车站")).patch, null);
  assert.equal(extractionSourcePlan(turn("答", Array(33).fill("来信"))), null);
  const emoji = "船" + "🌿".repeat(6000);
  const windows = planSourceWindows(new Map([["R1", emoji]])).windows;
  for (const w of windows) assert.doesNotMatch(emoji.slice(w.start, w.end), /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
});

test("中段密集的交接不挤掉首次定位、末尾提议和另一方的完整回应", () => {
  const user = "我们走进车站。" + "她把雨伞放下。".repeat(4000) + "以后借书前先问我。";
  const reply = "“好，我记住了。”" + "窗外树叶飘落。".repeat(100);
  const plan = extractionSourcePlan(turn(reply, [user]))!;
  assert.ok(sentQuote(plan, "U1", "我们走进车站"));
  assert.ok(sentQuote(plan, "U1", "以后借书前先问我。"));
  assert.ok(sentQuote(plan, "R1", "好，我记住了。"));
  assert.ok(plan.windows.reduce((n, w) => n + w.end - w.start, 0) <= 8192);
});

test("全原件末态优先，即使反证恰好未入窗也不得采用旧位置、持物或被拒的约定", () => {
  const filler = "*风吹过树梢。*".repeat(2000);
  const first = "*她走进车站。*";
  assert.equal(parse(first + filler).patch?.timeAndScene?.location, "车站");
  const hidden = first + filler + "*她又离开车站。*" + "*以后再说吧。*".repeat(2000);
  const plan = extractionSourcePlan(turn(hidden))!;
  assert.equal(sentQuote(plan, "R1", "她走进车站"), true);
  assert.equal(sentQuote(plan, "R1", "她又离开车站"), false);
  assert.equal(parse(hidden).patch, null);
  for (const end of ["*她又离开车站。*", "*她走进书店。*", "“我改口了，其实没去。”"]) {
    assert.equal(parse(first + filler + end).patch, null);
  }
  assert.equal(parse(first + filler + "*她走进书店。*", { ...location, value: "书店", quote: "她走进书店" })
    .patch?.timeAndScene?.location, "书店");
  assert.equal(parse("*她拿起铜钥匙。*" + filler + "*她把钥匙归还了。*",
    { field: "holding", source: "R1", value: "铜钥匙", quote: "她拿起铜钥匙" }).patch, null);
  const quote = "以后借书先问我。";
  const agreement = JSON.stringify({ agreement: { source: "U1", quote, reply: "好。" } });
  assert.ok(parseSceneExtraction(turn("“好。”" + filler, [quote]), agreement).patch?.relationshipAndTone?.relationshipDynamics);
  assert.equal(parseSceneExtraction(turn("“好。”" + filler + "“但周末例外。”", [quote]), agreement).patch, null);
});

test("裁剪后逐字段检查全文末态，反证不必在模型窗口，明确末态不受早期反证影响", () => {
  const filler = "*风吹过树梢。*".repeat(1100);
  const tail = "*以后再说吧。*".repeat(1300);
  const key = { field:"holding",source:"R1",value:"铜钥匙",quote:"她拿起铜钥匙" };
  for (const [candidate,changes] of [
    [location,["她跑出车站","她逃出车站","她离开车站","她换去书店","小舟移动至码头","她已身处书店","她乘车奔赴码头","她没有停下而是上了车","她改口说根本没去"]],
    [key,["她把铜钥匙扔进河里","她丢掉了铜钥匙","她抛弃了铜钥匙","她遗失了铜钥匙","她把它转交给小林","她把它递给别人","她放下了它","铜钥匙从指间溜走","她没有握着铜钥匙","钥匙已被人夺走"]],
  ] as const) for (const later of changes) {
    const text = "*"+candidate.quote+"。*"+filler+"*"+later+"。*"+tail;
    const result = parse(text,candidate);
    assert.equal(result.patch,null,later);
    assert.ok(result.rejected.includes("WINDOW_UNCERTAIN"),later);
  }
  assert.equal(parse("*她走进车站。*" + filler + "*她并没有离开车站。*").patch?.timeAndScene?.location, "车站");
  assert.equal(parse("*她拿起铜钥匙。*" + filler + "*她没有放下铜钥匙。*", key)
    .patch?.upsertPresent?.[0]?.holding, "铜钥匙");
  const independent = "*她走进车站。她拿起铜钥匙。*" + filler;
  const both = parseSceneExtraction(turn(independent), JSON.stringify({ changes: [location, key] }));
  assert.equal(both.patch?.timeAndScene?.location, "车站");
  assert.equal(both.patch?.upsertPresent?.[0]?.holding, "铜钥匙");
  const metrics = { candidateCount: 0, appliedFields: [], rejectedByField: {} as Record<string, number> };
  const onlyPlace = parseSceneExtraction(turn(independent + "*她把铜钥匙扔进河里。*" + tail),
    JSON.stringify({ changes: [location, key] }), metrics);
  assert.equal(onlyPlace.patch?.timeAndScene?.location, "车站");
  assert.equal(onlyPlace.patch?.upsertPresent, undefined);
  assert.equal(metrics.rejectedByField.holding, 1);
  assert.deepEqual(metrics.appliedFields, ["location"]);
  // 组合反证：只拒绝真正被推翻的字段，区分物品指代、状态改变与单纯再次提及。
  for (const [later, expectedLocation, expectedHolding] of [
    ["她跑出车站", undefined, "铜钥匙"],
    ["她把铜钥匙扔进河里", "车站", undefined],
    ["她拿着铜钥匙跑出车站", undefined, "铜钥匙"],
    ["她拿着钥匙跑出车站", undefined, "铜钥匙"],
    ["她没有把铜钥匙扔进河里", "车站", "铜钥匙"],
    ["手一松，钥匙沉入河底", "车站", undefined],
    ["她站在车站里把铜钥匙扔进河里", "车站", undefined],
    ["她站在车站里，钥匙从她手里滑进下水道", "车站", undefined],
  ] as const) {
    const combo = parseSceneExtraction(turn(independent + "*" + later + "。*" + tail),
      JSON.stringify({ changes: [location, key] }));
    assert.equal(combo.patch?.timeAndScene?.location, expectedLocation, later + ":location");
    assert.equal(combo.patch?.upsertPresent?.[0]?.holding, expectedHolding, later + ":holding");
  }
  const reply = "*她走进车站。*"+filler+"*她跑出车站。*"+tail+"*她走进书店。*";
  assert.equal(parse(reply,{...location,value:"书店",quote:"她走进书店"}).patch?.timeAndScene?.location,"书店");
  assert.equal(parse("*她拿起铜钥匙。*"+filler,key).patch?.upsertPresent?.[0]?.holding,"铜钥匙");
  assert.equal(parse("*她走进车站，又跑了出去。*"+filler,{...location,quote:"她走进车站，又跑了出去"}).patch,null);
});

test("单聊只给一条轻建议，豁免作者口吻、危机、短答、确认、未完句和故事意象", () => {
  const actions = ["*她放下茶杯。*“怎么会呢？”", "*她走到窗边。*“雨还没停吗？”", "*她抚平书页。*“想看下去吗？”"];
  const questions = ["“你觉得走哪边？”", "“明天还去山里吗？”", "“我给你带杯茶好吗？”"];
  assert.equal(recentRhythmHint(actions.slice(0, 2), false), "");
  const hint = recentRhythmHint(actions, false);
  assert.match(hint, /先铺动作/u);
  assert.doesNotMatch(hint, /问题收尾/u);
  assert.match(recentRhythmHint(questions, false), /问题收尾/u);
  assert.equal(recentRhythmHint(actions, false, { strong: true }), "");
  assert.equal(recentRhythmHint(actions, false, { player: "先止血！" }), "");
  assert.equal(recentRhythmHint(Array(3).fill("*她抬头。*“那边是海吗？”"), false, { player: "再抬头看。" }), "");
  assert.equal(recentRhythmHint(Array(3).fill("哼，今天又来找我吗？"), true, { author: "口头禅是哼" }), "");
  assert.equal(recentRhythmHint(questions, false, { player: "这笔转账需要确认。" }), "");
  assert.equal(recentRhythmHint(["嗯？", "好？", "谁？"], true), "");
  const catchphrase = ["小师弟呀，慢些走。", "小师弟呀，快过来。", "好。", "小师弟呀，别走。"];
  assert.match(recentRhythmHint(catchphrase, true), /过场/u);
  assert.equal(recentRhythmHint(catchphrase, true, { author: "口头禅为小师弟呀" }), "");
  assert.equal(recentRhythmHint(catchphrase, true, { author: "关系暗号是小师弟呀" }), "");
  assert.equal(recentRhythmHint([...actions, "*她站起身。*“你说的是……”"], false), "");
  assert.equal(recentRhythmHint(Array(4).fill("海风照旧吹过灯塔，远处汽笛长鸣。"), false, { story: true }), "");
  assert.match(recentRhythmHint(Array(3).fill("*她轻笑一声。*“我来吧。”"), false, { story: true }), /接写/u);
  const device = ["不是你，而是我。", "不是风声，而是水声。"];
  assert.match(recentRhythmHint(device, false, { strong: true }), /句式/u);
  assert.equal(recentRhythmHint(device, false, { player: "不是茶而是水。" }), "");
});

test("空输入故事续写不拿自己的上轮修辞再触发手法", () => {
  const card = writingStyle.parse({ ...builtinWritingStyles[0], techniques: [
    { scope: "story", when: "灯塔", cues: ["汽笛"], how: "仅本轮触发的远景手法" },
  ] });
  assert.equal(matchTechniques(card, "story", { primary: "", secondary: "灯塔汽笛" }).length, 0);
  assert.equal(matchTechniques(card, "story", { primary: "灯塔", secondary: "汽笛" }).length, 1);
  const result = builder.buildSystemPrompt({ ...prompt, dialogueMode: "story", storyContinue: true,
    dialoguePreset: { ...preset, writing: { card, extra: "" } }, recentReplies: ["灯塔旁响起汽笛。"] });
  assert.doesNotMatch(result.requiredFooter!, /仅本轮触发的远景手法/u);
});
