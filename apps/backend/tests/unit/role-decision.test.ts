import assert from "node:assert/strict";
import test from "node:test";
import { decisionContext, decisionEvidence } from "../../src/application/conversation/role-decision.js";

const scene = (text: string) => ({ text, phone: false });
const phone = (text: string) => ({ text, phone: true });
const question = "你选南山野营还是留家？";

test("直聊不靠邀约或利害词触发，普通发言只回看相关原话和完整条件", () => {
  const reply = scene("“空气轴承已经磨损。”*我把表翻到下一页。*“除非做完试压，否则不开。”");
  const query = "三号机的空气轴承送过来了。";
  const cue = decisionEvidence(query, [reply], [], false);
  assert.match(cue, /本人现场台词.*空气轴承已经磨损。.*除非做完试压，否则不开。/u);
  assert.doesNotMatch(cue, /下一页|坚持|让步|选择|性格/u);
  assert.equal(decisionEvidence(query, [reply], [], true), "");
  assert.equal(decisionEvidence("只剩最后一份，你自己选还是我来定？", [reply], [], false), "");
  assert.equal(decisionEvidence(question, [], [], false), "");
  assert.equal(decisionEvidence("你想去哪儿？", [scene("“你想来就来。”")], [], false), "");
});

test("直聊按消息时间保留后续改口，既不截掉限定，也不跨越来源不明的发言", () => {
  const prior = phone("我想去南山野营。");
  const update = phone("刚才那句作废，我改主意了。");
  const cue = decisionEvidence(question, [prior, update], [], false);
  assert.match(cue, /本人短信.*我想去南山野营。.*刚才那句作废，我改主意了。/u);
  assert.doesNotMatch(cue, /决定去|自己拿主意/u);
  const fresh = phone("南山野营我已经不去了。");
  assert.doesNotMatch(decisionEvidence(question, [prior, fresh], [], false), /我想去/u);
  assert.match(decisionEvidence(question, [prior, fresh], [], false), /我已经不去了/u);
  for (const later of [
    scene("“改主意了。”"), phone("这回南山野营你想去吗？"),
    phone("“我想去南山野营。”"), phone("我想去南山野营。" + "慢".repeat(180) + "但要等雨停。"),
  ]) assert.equal(decisionEvidence(question, [prior, later], [], false), "");
});

test("英文和无人物偏好的设备场景按完整词定位，署名、转述和疑问不作为本人的表态", () => {
  const query = "The TRANSPONDER blinks again.";
  const line = "I'd check the transponder at 08:00 if you waited.";
  assert.ok(decisionEvidence(query, [phone(line)], [], false).includes(line));
  assert.ok(decisionEvidence(query, [scene("“" + line + "”")], [], false).includes(line));
  for (const reply of [
    scene("Helen: “" + line + "”"), scene("She said, “" + line + "”"), scene("“Check the transponder?”"),
    phone("Helen: " + line), phone("Crew 2: " + line), phone("Two transponders."), scene("*I pick up the transponder.*“No.”"),
  ]) assert.equal(decisionEvidence(query, [reply], [], false), "");
  for (const text of ["他刚打电话说：“我想去南山野营。”", "小吴：“我要去南山野营。”", "“我要去南山野营，你呢？”"]) {
    assert.equal(decisionEvidence(question, [scene(text)], [], false), "");
  }
});

test("只列唯一相关的可见进行中目标，保留原提议的来源和条件", () => {
  const goal = {
    title: "空气轴承试压", progress: "要等校准单", status: "active" as const,
    lastStep: { source: "user" as const, sequence: 3, step: "proposal" as const },
  };
  const query = "三号机的空气轴承送过来了。";
  const other = { ...goal, title: "空气轴承补货" };
  const cue = decisionEvidence(query, [], [goal, { ...other, status: "completed" }], false);
  assert.match(cue, /账本.*空气轴承试压.*仅为提议.*用户第3条.*要等校准单/u);
  assert.doesNotMatch(cue, /补货|还惦记着/u);
  assert.equal(decisionEvidence(query, [], [goal, other], false), "");
  assert.equal(decisionEvidence(query, [], [{ ...goal, progress: "要".repeat(120) + "等校准单" }], false), "");
  assert.equal(decisionEvidence("还是你来拿主意？", [], [goal], false), "");
});

test("临时取舍保留完整条件，转述、疑问以及无关话题不算本人的选择", () => {
  const reply = scene("“我想去南山野营。”*她指着大雨。*“但下雨不去。”");
  assert.match(decisionContext(question, [reply], [], false), /我想去南山野营。…但下雨不去。/u);
  for (const text of ["他刚打电话说：“我想去南山。”", "“我想去南山，你呢？”", "“我想买牛肉。”"]) {
    assert.doesNotMatch(decisionContext(question, [scene(text)], [], false), /先前的说法/u);
  }
  assert.equal(decisionContext("今天天气真不错。", [reply], [], false), "");
  assert.equal(decisionContext(question, [reply], [], true), "");
});

test("最新决定优先，不能把长句中的限制截掉，也不把已结束的目标拿来施压", () => {
  const wants = { phone: true, text: "我想去南山野营。" };
  const updated = { phone: true, text: "我决定留家，不去了。" };
  const goals = [
    { title: "南山野营", progress: "", status: "active" as const },
    { title: "南山观星", progress: "", status: "completed" as const },
  ];
  const cue = decisionContext(question, [wants, updated], goals, false);
  assert.match(cue, /我决定留家，不去了/u);
  assert.match(cue, /还惦记着.*南山野营/u);
  assert.doesNotMatch(cue, /我想去南山|观星/u);
  assert.doesNotMatch(decisionContext(question, [wants, { phone: true, text: wants.text + "很".repeat(160) + "难去。" }], [], false), /先前的说法/u);
  assert.match(decisionContext("那你怎么选？", [wants], [], false), /我想去南山/u);
});
