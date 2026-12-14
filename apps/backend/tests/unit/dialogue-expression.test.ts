import assert from "node:assert/strict";
import test from "node:test";
import { interactionHint, recentExpressionHint, voiceDirection } from "../../src/application/conversation/dialogue-continuity.js";
import { buildSceneReplyFormatInstruction } from "../../src/domain/dialogue-preset.js";
import { segmentMessage } from "../../src/domain/message-segments.js";

test("按作者明确写法使用分段器已支持的对白标记，保留无旁白的演员", () => {
  const format = (sceneStyle: string) => buildSceneReplyFormatInstruction({sceneStyle});
  const speech = format("只写一行以「」括住的台词，不写旁白。");
  assert.match(speech,/「\.\.\.」/u);
  assert.doesNotMatch(speech,/中文双引号|星号|外部可见/u);
  assert.match(format("对白用『』标出，动作另起一行。"),/『\.\.\.』.*星号/u);
  for (const example of ["「筒里风大。」","『谁问的？』"]) {
    assert.deepEqual(segmentMessage(example,"story").map(s=>s.kind),["speech"]);
  }
  for (const example of ["仅在唱戏时对白用「」。", "台词不要使用「」。","例如用「」括住台词。", "对白用「」或『』均可。"]) {
    assert.match(format(example),/中文双引号/u,example);
  }
  for (const example of [
    "短信只写以「」括住的台词，不写旁白。现场动作以星号标记。",
    "直播时，台词用「」标记，只写台词，不写旁白。",
    "不要只输出台词，不写无关旁白。",
    "只写自己这一侧的台词，不写无关旁白。",
  ]) assert.match(format(example), /中文双引号.*星号/u, example);
});

test("当前拒绝只提示核对语境，不复述玩家原话，不把期望安静套到扩写预设", () => {
  const lines = ["不用替我解释了，先放开我。", "想静一静。"];
  assert.match(interactionHint(lines,true),/最后明确.*安静/u);
  assert.doesNotMatch(interactionHint(lines,true),/替我解释/u);
  assert.equal(interactionHint(["让我静静。"],false),"");
  assert.equal(interactionHint(["你来挑今晚的曲目。"],true),"");
  const history = ["那封信到底是谁交给他的？"];
  assert.equal(interactionHint(history,true,false),"");
  assert.match(interactionHint(history,true,true),/当事人和先后.*只说自己能确认/u);
  assert.doesNotMatch(interactionHint(history,true,true),/那封信/u);
  assert.equal(interactionHint(["你明天想吃点什么？"],true,true),"");
});

test("作者条件、反例和篇幅比例不能变成每轮动作模板", () => {
  for (const style of [
    "仅在主持时动作和台词1:1。日常只答一句。",
    "若要采访，动作与台词 1:1。",
    "争辩时才让动作和台词1:1。",
    "动作与台词 1:1，仅限正式会谈时。",
    "短信动作与台词1:1。现场直接说话。",
    "动作与台词1:1，只适用庆典。",
    "动作和对白字数比例为1:1。",
    "按篇幅计算，旁白与对白 1：1。",
    "动作和台词约 1:1。",
    "不要求动作与台词 1:1。",
    "动作与台词 1:1，并非硬性规定。",
    "反例：动作与台词1:1。",
    "动作和台词 1:10。",
    "动作和台词 1:1.5。",
    "只有在电台直播时用现代白话，直播避免古装腔。",
  ]) assert.equal(voiceDirection(style, false, true), "", style);
  const style = "动作按帧拆解并与台词 1:1 实时咬合。台词用「」标记。";
  const hint = voiceDirection(style, false, true);
  assert.match(hint, /一对一/u);
  assert.doesNotMatch(hint, /\*|“|接一句|一两拍/u);
  assert.doesNotMatch(voiceDirection("先说一段长台词，再补一个动作。动作与台词1:1。", false, true), /接一句|短对白/u);
  assert.equal(voiceDirection(style, true, true), "");
  assert.match(voiceDirection("现代白话，不用古装腔，动作与台词1:1。", false, false), /白话.*一对一/u);
});

test("只禁特定称谓时保留次要语体，不将小比例白话扩大为日常主调", () => {
  const voice = "1. *日常主力（约70%现代千金纯白话）*：优雅、自然。\n" +
    "2. *雅致点睛（约15%书香半白话）*。\n3. *情绪抓手（约15%文学式调侃）*。绝不使用古装戏腔称谓。";
  const hint = voiceDirection(voice, false, true);
  assert.match(hint, /现代白话.*称谓.*雅语.*调侃/u);
  assert.doesNotMatch(hint, /其他词|把古装腔换成|古装腔一律|体贴/u);
  assert.equal(voiceDirection("约15%现代白话，严禁古装腔。", false, false), "");
  assert.doesNotMatch(voiceDirection("现代白话，严禁古装腔。", false, false), /雅语|调侃/u);
});

test("本人短动作跨回复重复才提醒，兼容作者的括号与无星号旁白", () => {
  for (const replies of [
    ["*垂下眼。*“知道。”", "（垂下眼。）「好。」"],
    ["*抬手，低头。*", "*抬手，低头。*"],
    ["*摸了摸鼻尖。*", "*她摸了摸鼻尖。*"],
    ["她把帽檐往下压了压。「在这。」", "她把帽檐往下压了压。「出发吧。」"],
    ["*轻轻皱眉。*", "她皱眉。「怎么了？」", "（皱眉）"],
  ]) assert.match(recentExpressionHint(replies, false), /近几轮重复/u);
  assert.equal(recentExpressionHint(["*垂下眼。垂下眼。*", "*摇头。*"], false), "");
  assert.equal(recentExpressionHint(["*点头。*", "*点头。*"], false), "");
});

test("保留固定称呼、姓名与对白，不把它们截成重复动作", () => {
  const name = "西园寺小百合";
  assert.equal(recentExpressionHint([`*${name}走进门。*`, `*${name}笑了。*`], false), "");
  const repeated = recentExpressionHint([`*${name}笑了一声。*`, `*${name}笑了一声。*`], false);
  assert.doesNotMatch(repeated, /百|合/u);
  assert.equal(recentExpressionHint(["“垂下眼睛，别看。”", "「垂下眼睛，别看。」"], false), "");
  assert.equal(recentExpressionHint(["店长先生您好，到了吗？", "店长先生您好，我来了。"], true), "");
  assert.equal(recentExpressionHint([`${name}，早。`, `${name}，走吧。`], true), "");
  assert.match(recentExpressionHint(["早点休息吧。", "早点休息吧。"], true), /客套/u);
});
