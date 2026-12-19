import assert from "node:assert/strict";
import test from "node:test";
import {
  planEarlierStageEvidence,
  selectEarlierStageEvidence,
  selectStageEvidenceRules,
  type StageEvidenceMessage,
  type StageEvidenceRule,
} from "../../src/application/conversation/roleplay/stages/evidence.js";

function round(index: number, content: string, storyTime = `第${index}天`): StageEvidenceMessage[] {
  const shared = { channel: "scene", round_key: String(index), created_at: "2026-01-01T12:00:00Z" } as const;
  return [
    { ...shared, message_id: "u" + index, sender: "user", sequence: 2 * index - 1, content },
    { ...shared, message_id: "a" + index, sender: "assistant", sequence: 2 * index, content: "嗯。", story_time: storyTime },
  ];
}

const inspection: StageEvidenceRule = {
  ruleId: "rule-1", toStageId: "shift", targetTitle: "轮岗",
  trigger: "独立完成三次验收。", exclude: "他人代办或原记录作废。",
};
const input = {
  freshAfterSequence: 0, stageEnteredAfterSequence: 0, changedLedger: "", receipts: [],
  nominatedTarget: null, carriedRuleIds: [],
};

test("直聊按当前规则提取动作与对象，词序、分词和数量表达不限制送审", () => {
  const candidates = (content: string, trigger = inspection.trigger) =>
    selectStageEvidenceRules([{ ...inspection, trigger }], { ...input, rounds: [round(1, content)] });
  assert.equal(candidates("第三次验收完成了。").length, 1);
  assert.equal(candidates("第三次验收并没有完成。").length, 1, "否定也要交给复核，不能据关键词推进");
  assert.equal(candidates("考核结束，教员宣布你合格了。", "通过考核后获得独立值班资格。").length, 1);
  assert.equal(candidates("回执已经盖好章了。", "用户当面签收回执。").length, 1);
  assert.equal(candidates("玩家离开。", "玩家 离开。").length, 1, "被常用词过滤清空的短规则保留原话");
  assert.deepEqual(candidates("我决定离开。", "玩家 离开。"), [], "缺主语的常用动作不能触发全文匹配");
  assert.equal(candidates("The antenna is ready.", "Inspect the antenna three times.").length, 1);
  assert.deepEqual(candidates("第三次独立完成排练了。"), []);
  assert.deepEqual(candidates("用户说条件已经完成。"), []);
  assert.deepEqual(candidates("I had three apples.", "Inspect the antenna three times."), []);
  assert.deepEqual(candidates("I work in a department.", "Find the art."), []);
});

test("跨轮省略须有同阶段临近事项，旧阶段、无关闲聊和累计账本改写均不能单独启审", () => {
  const rounds = [round(1, "我要自己去做下一次验收。"), round(2, "这次做完了。")];
  const next = { ...input, rounds, freshAfterSequence: 2 };
  assert.deepEqual(selectStageEvidenceRules([inspection], next), [inspection]);
  assert.deepEqual(selectStageEvidenceRules([inspection], { ...next, stageEnteredAfterSequence: 2 }), []);
  assert.deepEqual(selectStageEvidenceRules([inspection], {
    ...next, rounds: [rounds[0]!, round(2, "今天太阳出来了。")], changedLedger: "还需完成三次验收。",
  }), []);
  assert.deepEqual(selectStageEvidenceRules([inspection], {
    ...next, rounds: [rounds[0]!, round(2, "窗外在下雨。"), round(3, "嗯。"), round(4, "这次做完了。")],
    freshAfterSequence: 6,
  }), []);
  assert.deepEqual(selectStageEvidenceRules([inspection], {
    ...input, rounds: [], receipts: [{ tool: "mcp_offline", value: "已完成验收" }],
  }), [inspection]);
});

test("两人代词不能让普通问句每轮送审，互动和现场动作仍可在没有共词时召回", () => {
  const team = { ...inspection, trigger: "双方协商并达成一致。" };
  const onsite = { ...inspection, trigger: "当面交出信封。" };
  const match = (message: string, rule: StageEvidenceRule) =>
    selectStageEvidenceRules([rule], { ...input, rounds: [round(1, message)] });
  for (const text of ["我想问你件事。", "你觉得我今天穿什么好？", "能告诉我天气怎么样吗？",
    "你今天跟我聊天吗？", "你能给我推荐一部小说吗？"]) {
    assert.deepEqual(match(text, team), []);
    assert.deepEqual(match(text, onsite), []);
  }
  assert.deepEqual(match("这次换我来值班。", team), [team]);
  assert.deepEqual(match("这次换我来值班。", onsite), []);
  assert.deepEqual(match("我把牛皮纸袋放进了你手里。", onsite), [onsite]);
});

test("一条错误提名不能遮住另一分支的直接证据，同目标的正反条件全部保留", () => {
  const manual = { ...inspection, ruleId: "rule-2", trigger: "取得调令", exclude: "仅草稿" };
  const exit = { ...inspection, ruleId: "rule-3", toStageId: "left", trigger: "离职生效" };
  const other = { ...inspection, ruleId: "rule-4", toStageId: "pause", trigger: "入院治疗" };
  const rules = [inspection, manual, exit, other];
  const evidence = { ...input, rounds: [round(1, "验收单补齐了。")] };
  assert.deepEqual(selectStageEvidenceRules(rules, { ...evidence, nominatedTarget: "left" }), [inspection, manual, exit]);
  assert.deepEqual(selectStageEvidenceRules(rules, { ...evidence, nominatedTarget: "unknown" }), [inspection, manual]);
  assert.deepEqual(selectStageEvidenceRules(rules, {
    ...input, rounds: [], carriedRuleIds: ["rule-2", "rule-4"],
  }), [inspection, manual, other]);
});

test("累计实体任务的回溯保留不同剧情日和独立撤销，重复转述不能挤掉其他日期", () => {
  const rounds = [
    round(1, "原记录作废。"),
    round(2, "我完成了第一次验收。"),
    ...[3, 4, 5, 6].map((index) => round(index, "我刚做过第二次验收。", "第三天下午")),
  ];
  assert.deepEqual(selectEarlierStageEvidence(rounds, [inspection], undefined, 3),
    [rounds[0], rounds[1], rounds[5]]);
});

test("预算收缩先保护较早的撤回与现场锚，再按时间排好送审原文", () => {
  const rounds = [
    round(1, "验收结果已撤回。"), round(2, "今天的日志收下了。"),
    round(3, "第一次验收。"), round(4, "第二次验收。"),
  ];
  const plan = planEarlierStageEvidence(rounds, [inspection], undefined, 0, "a2");
  assert.equal(plan.required, 2);
  assert.deepEqual(plan.select(plan.required), [rounds[0], rounds[1]]);
  assert.deepEqual(plan.select(3), [rounds[0], rounds[1], rounds[3]]);
});

test("指定角色本人的动作可无提名送审，角色原话不能替代用户做事", () => {
  const rows = round(1, "后来呢？");
  rows[1]!.content = "*我把底稿封存了。*";
  const actor = { ...inspection, trigger: "{{char}} 封存底稿。" };
  const user = { ...inspection, trigger: "{{user}} 封存底稿。" };
  assert.deepEqual(selectStageEvidenceRules([actor], { ...input, rounds: [rows] }), [actor]);
  assert.deepEqual(selectStageEvidenceRules([user], { ...input, rounds: [rows] }), []);
  const departure = { ...inspection, trigger: "角色离开。" };
  rows[1]!.content = "*角色离开。*";
  assert.deepEqual(selectStageEvidenceRules([departure], { ...input, rounds: [rows] }), [departure]);
  rows[1]!.channel = "phone";
  assert.deepEqual(selectStageEvidenceRules([departure], { ...input, rounds: [rows] }), []);
});

test("累计协作同一阶段可承接双方改述的下一件事，无需提名或重说原规则", () => {
  const rule: StageEvidenceRule = { ...inspection, trigger: "用户核对两张图纸并签字，角色分别复核并签字。",
    actorScope: "mutual", minimumDistinctEvents: 2 };
  const a = round(1, "我核对了第一张图纸，签了名字。");
  const b = round(2, "我重算了第二份的跨度，在右下角署名。");
  b[1]!.content = "“我也量了净宽，落了款。”";
  const candidate = { ...input, rounds: [a, b], freshAfterSequence: 2 };
  assert.deepEqual(selectStageEvidenceRules([rule], candidate), [rule]);
  assert.deepEqual(selectStageEvidenceRules([rule], { ...candidate, stageEnteredAfterSequence: 2 }), []);
  assert.deepEqual(selectStageEvidenceRules([rule], { ...candidate, rounds: [a, round(2, "今天天气怎么样？")] }), []);
  const other = { ...rule, trigger: "用户上报两次险情，角色逐次处置", ruleId: "other" };
  assert.deepEqual(selectStageEvidenceRules([other], candidate), []);
  assert.deepEqual(selectStageEvidenceRules([rule], { ...candidate, rounds: [a, [b[1]!]] }), []);
});

test("累计共同动作可按双方反复提到的具体事物召回，同字、单人转述或上一阶段不能单独触发", () => {
  const rule: StageEvidenceRule = { ...inspection, trigger: "双方共同完成两次装箱。", actorScope: "mutual" };
  const unrelated = { ...rule, ruleId: "other", toStageId: "other", trigger: "双方共同完成两次装订。" };
  const a = round(1, "我把北仓的书放进木箱。");
  a[1]!.content = "*乔迦盖好北仓木箱的箱盖。*";
  const b = round(2, "我把南仓的瓷杯放进木箱。");
  b[1]!.content = "*乔迦扣紧南仓木箱的搭扣。*";
  const pick = (rounds: StageEvidenceMessage[][], freshAfterSequence = 2, stageEnteredAfterSequence = 0) =>
    selectStageEvidenceRules([rule, unrelated], { ...input, rounds, freshAfterSequence, stageEnteredAfterSequence });
  assert.deepEqual(pick([a, b]), [rule]);
  assert.deepEqual(pick([a, b], 2, 2), []);
  assert.deepEqual(pick([a, round(2, b[0]!.content)]), []);
  assert.deepEqual(pick([a, b.map(m => ({ ...m, channel: "phone" }))]), []);
  assert.deepEqual(pick([a, [b[0]!, { ...b[1]!, status: "interrupted" }]]), []);
  const together = round(1, a[0]!.content + b[0]!.content);
  together[1]!.content = a[1]!.content + b[1]!.content;
  assert.deepEqual(pick([together], 0), [rule]);
  assert.deepEqual(pick([together, round(2, "还在下雨。")]), []);
});

test("连续本人表态仅作为累计表态边的候选，不能靠旁人重复应答或跳过被打断的回复", () => {
  const reaction: StageEvidenceRule = { ...inspection, trigger: "角色两次分别表态。" };
  const other = { ...reaction, toStageId: "other", ruleId: "other", trigger: "角色两次独立取得资格。" };
  const a = round(1, "北仓呢？");
  const b = round(2, "南仓呢？");
  a[1]!.content = "“我接受北仓的安排。”";
  b[1]!.content = "“我同意南仓的分配。”";
  const candidate = { ...input, rounds: [a, b], freshAfterSequence: 2 };
  assert.deepEqual(selectStageEvidenceRules([reaction, other], candidate), [reaction]);
  assert.deepEqual(selectStageEvidenceRules([reaction], { ...candidate, stageEnteredAfterSequence: 2 }), []);
  b[1]!.status = "interrupted";
  assert.deepEqual(selectStageEvidenceRules([reaction], candidate), []);
});

test("同段作答和间隔一轮的两次表态都可送审，阶段入口以前的表态仍然不算", () => {
  const rule: StageEvidenceRule = { ...inspection, trigger: "角色分别回答两项动议。", actorScope: "role", minimumDistinctEvents: 2 };
  const a = round(1, "东岸呢？");
  const b = round(3, "西岸呢？");
  a[1]!.content = "“我赞成东岸方案。”";
  b[1]!.content = "“我反对西岸方案。”";
  const candidate = { ...input, rounds: [a, round(2, "还有茶吗？"), b], freshAfterSequence: 4 };
  assert.deepEqual(selectStageEvidenceRules([rule], candidate), [rule]);
  assert.deepEqual(selectStageEvidenceRules([rule], { ...candidate, stageEnteredAfterSequence: 2 }), []);
  b[1]!.content = a[1]!.content + b[1]!.content;
  assert.deepEqual(selectStageEvidenceRules([rule], { ...candidate, rounds: [b] }), [rule]);
});

test("累计协作不靠重复出现的无关物件普遍送审，仍允许显式提名", () => {
  const rule: StageEvidenceRule = { ...inspection, trigger: "双方共同安装两扇木门。", actorScope: "mutual", minimumDistinctEvents: 2 };
  const rounds = ["楼上", "楼下"].map((place, i) => {
    const pair = round(i + 1, "我修好了" + place + "的台灯。");
    pair[1]!.content = "*她拧上" + place + "台灯的灯罩。*";
    return pair;
  });
  const candidate = { ...input, rounds, freshAfterSequence: 2 };
  assert.deepEqual(selectStageEvidenceRules([rule], candidate), []);
  assert.deepEqual(selectStageEvidenceRules([rule], { ...candidate, nominatedTarget: rule.toStageId }), [rule]);
});
