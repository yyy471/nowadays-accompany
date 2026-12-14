import assert from "node:assert/strict";
import test from "node:test";
import { parseVerifierDecision } from "../../src/application/conversation/stage-progression-verifier.js";
import {
  isRelevantStageEvidence,
  selectEarlierStageEvidence,
  type StageEvidenceMessage,
  type StageEvidenceRule,
} from "../../src/application/conversation/stage-verification-evidence.js";

const relationship = {
  ruleId: "rule-1", toStageId: "close", targetTitle: "熟悉",
  trigger: "两人日常相处中逐渐建立默契。",
} satisfies StageEvidenceRule;

function round(index: number, user: string, storyTime: string): StageEvidenceMessage[] {
  const shared = { channel: "scene", round_key: String(index), created_at: "2026-01-01T12:00:00Z" } as const;
  return [
    { ...shared, message_id: "u" + index, sender: "user", sequence: 2 * index - 1, content: user },
    { ...shared, message_id: "a" + index, sender: "assistant", sequence: 2 * index, content: "好。", story_time: storyTime },
  ];
}

test("日常照应和直接表达心意都能送审，不把喜欢作品和闲聊当成关系线索", () => {
  assert.ok(isRelevantStageEvidence("我记得你怕冷，今天把暖气开早了。", relationship));
  assert.ok(isRelevantStageEvidence("这次换我来接你。", relationship));
  assert.equal(isRelevantStageEvidence("今天天色挺好。", relationship), false);
  assert.equal(isRelevantStageEvidence("先替我拿着这张牌。", relationship), false);
  const confess = { toStageId: "couple", trigger: "独处时当面表白，双方正式确立关系。" };
  for (const text of ["我喜欢你。", "我喜欢你很久了。", "我喜欢你已经三年了。", "你愿意跟我在一起吗？",
    "你愿意和我交往吗？", "做我的男朋友吧。", "咱们在一起吧。", "从今天起我们就在一起。"]) {
    assert.ok(isRelevantStageEvidence(text, confess), text);
  }
  assert.equal(isRelevantStageEvidence("我喜欢你的画。", confess), false);
  assert.equal(isRelevantStageEvidence("我们在一起做作业。", confess), false);
});

test("规则明确要求亲昵接触时能召回含蓄的邀请，不把普通的动作当作亲近", () => {
  const touch = {toStageId:"familiar",trigger:"同住期间反复亲昵试探，她不再回避。"};
  for (const text of ["能抱你一会儿吗？","我张开手等你。","他伸开双臂迎向我。","我想和你牵会儿手，行吗？","*我牵着你的手*","抱一下？"]) {
    assert.equal(isRelevantStageEvidence(text, touch), true, text);
    assert.equal(isRelevantStageEvidence(text, relationship), false, text);
  }
  for (const text of ["她张开手掌，硬币不见了。","先握住手柄。","我抱住箱子。","我抱你的猫。","我还在等你。"]) {
    assert.equal(isRelevantStageEvidence(text, touch), false, text);
  }
  const dates = ["第一天","第二天","第二天"].map((day,i) => round(i+1,"我张开手等你。",day));
  const rules = [{...relationship,...touch}];
  assert.deepEqual(selectEarlierStageEvidence(dates,rules,undefined,2),[dates[0],dates[2]]);
});

test("关系回溯优先覆盖不同剧情日期，保留本阶段未复述卡词的早期互动", () => {
  const days = [
    round(1, "我替你准备了早饭。", "第一天清晨"),
    round(2, "这次换我来。", "第二天下午"),
    round(3, "还是那回替你准备早饭的事。", "第二天晚上"),
  ];
  const picked = selectEarlierStageEvidence(days, [relationship], undefined, 2);
  assert.equal(picked[0], days[0]);
  assert.equal(picked.length, 2);
  const ordinary = [round(1, "往事", "旧日"), round(2, "窗户我关上了。", "上午"), round(3, "到我值日了。", "下午")];
  assert.deepEqual(selectEarlierStageEvidence(ordinary, [relationship], undefined, 3, 2), ordinary.slice(1));
});

test("回溯纳入独立排除事实，旧阶段证据可佐证持续状态但不能单独连跳", () => {
  const rule = { ...relationship, trigger: "交接通行证", exclude: "印章遗失" };
  const prior = [round(1, "昨天印章遗失了。", "上月"), round(2, "你好。", "昨天")];
  assert.deepEqual(selectEarlierStageEvidence(prior, [rule], undefined, 3), [prior[0]]);
  const events = [round(1, "对方明确拒绝交接。", "第一天"),
    ...[2, 3, 4].map((n) => round(n, "我持续照顾你，我们建立默契了。", "第" + n + "天"))];
  const paired = { ...relationship, trigger: "持续照顾，建立默契。", exclude: "对方明确拒绝交接" };
  const evidence = selectEarlierStageEvidence(events, [paired], undefined, 3);
  assert.equal(evidence.length, 3);
  assert.equal(evidence[0], events[0]);
  const messages = new Map([[1, "earlier"], [4, "after"]]);
  const decide = (evidenceSequences: number[]) => parseVerifierDecision(
    JSON.stringify({ approved: true, ruleId: "rule-1", evidenceSequences }), [rule], messages, 1,
  );
  assert.deepEqual(decide([1, 1]), { approved: false });
  assert.equal(decide([1, 999]), null);
  assert.deepEqual(decide([1, 4]), { approved: true, ruleId: "rule-1", evidenceMessageIds: ["earlier", "after"] });
});
