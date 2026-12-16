import assert from "node:assert/strict";
import test from "node:test";
import { decisionContext } from "../../src/application/conversation/role-decision.js";

const scene = (text: string) => ({ text, phone: false });
const question = "你选南山野营还是留家？";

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
