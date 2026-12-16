import assert from "node:assert/strict";
import test from "node:test";
import { groundedGoal, type GoalEvidenceContext } from "../../src/domain/goal-evidence.js";
import { createEmptyWindowSceneState, mergeSceneLedgerPatch } from "../../src/domain/scene-ledger.js";

type Goal = NonNullable<ReturnType<typeof groundedGoal>>;
type Step = NonNullable<Goal["lastStep"]>["step"];
type Line = GoalEvidenceContext["lines"][number];
const title = "核对清单";
const line = (source: Line["source"], text: string, sequence = 31): Line => ({ source, text, sequence });
const change = (step: Step, basis: string, name = title) => ({
  title: name, progress: basis, basis, step, status: step === "done" ? "completed" as const : "active" as const,
});
const check = (step: Step, proof: Line, previous?: Goal, basis = proof.text, name = title, ...other: Line[]) =>
  groundedGoal(previous, change(step, basis, name), { assisted: true, checkProgress: false, lines: [proof, ...other] });

test("同一个目标的意向、提议、本人应允、实际开工和完成不能互相替代", () => {
  const cases: [Step, Line][] = [
    ["intent", line("user", "我计划明天核对清单")],
    ["intent", line("self", "“我打算核对清单。”")],
    ["proposal", line("user", "我们核对清单吗？")],
    ["proposal", line("user", "要不咱们一起核对清单？")],
    ["proposal", line("self", "「麻烦你核对清单。」")],
    ["accepted", line("user", "我负责核对清单")],
    ["accepted", line("self", '"我已经答应核对清单。"')],
    ["started", line("user", "我正在核对清单")],
    ["started", line("self", "*她开始核对清单。*")],
    ["done", line("self", "*我完成了核对清单。*")],
    ["done", line("user", "我当场完成了核对清单。")],
    ["done", line("user", "我把核对清单做完了。")],
  ];
  for (const [expected, proof] of cases) {
    for (const step of ["intent", "proposal", "accepted", "started", "done", "confirmed"] as const) {
      const actual = check(step, proof);
      if (step !== expected) assert.equal(actual, undefined, proof.text + step);
      else assert.deepEqual(actual, {
        title, progress: proof.text, status: step === "done" ? "completed" : "active",
        lastStep: { source: proof.source, step, sequence: proof.sequence },
      }, proof.text);
    }
  }
});

test("明确邀请的题名可从求助词或后面的动作开始，能力问句和不完整的目标不能作为提议", () => {
  for (const source of ["self", "user"] as const) {
    const proof = line(source, "你能帮忙核对清单吗？");
    for (const name of ["帮忙核对清单", "核对清单"]) {
      const result = check("proposal", proof, undefined, proof.text, name);
      assert.deepEqual(result?.lastStep, { step: "proposal", source, sequence: 31 });
      assert.equal(result?.title, name);
      assert.equal(check("accepted", proof, undefined, proof.text, name), undefined);
    }
    assert.equal(check("proposal", proof, undefined, proof.text, "清单"), undefined);
    assert.equal(check("proposal", line(source, "你能看见吗？"), undefined, "你能看见吗？", "看见"), undefined);
  }
});

test("只认整句且在所有原始消息中唯一出现的证据，星号、引号和句末标点可保留", () => {
  const quote = "我承诺核对清单";
  for (const wrapper of ["“”", "「」", "『』", '""']) {
    const sentence = wrapper[0] + quote + "。" + wrapper[1];
    const proof = line("self", "*我抬头。*" + sentence);
    for (const basis of [quote, quote + "。", sentence]) {
      assert.equal(check("accepted", proof, undefined, basis)?.progress, basis);
    }
  }
  for (const text of ["如果你有空，" + quote, "他说：“" + quote + "。”", "同事：“" + quote + "。”",
    "“" + quote + "？”", "“" + quote + "。算了。”", "原话：" + quote, quote + "，但得先问问",
    "“" + quote + "，只负责第一页。”", "我从没说过" + quote, quote + "。" + quote]) {
    assert.equal(check("accepted", line("self", text), undefined, quote), undefined, text);
  }
  const proof = line("user", quote);
  assert.equal(check("accepted", proof, undefined, quote, title, line("self", "“" + quote + "。”", 32)), undefined);
  assert.equal(check("accepted", proof, undefined, quote, title, line("user", "刚才说的作废。", 32)), undefined);
  assert.equal(check("accepted", line("peer", quote)), undefined);
  assert.equal(check("accepted", line("user", "“" + quote + "。”")), undefined);
  assert.equal(check("accepted", line("self", "*我点头。*“好。”"), undefined, "好。"), undefined);
});

test("署名、旁人引入的第三人称与同一句段内的第三人称不能归给本人", () => {
  for (const text of ["[甲]“我负责核对清单。”", "【值班员】“我负责核对清单。”", "*有人走过来。*“我负责核对清单。”",
    "“我负责核对清单。”小陈笑了笑。"]) {
    assert.equal(check("accepted", line("self", text), undefined, "我负责核对清单。"), undefined, text);
  }
  for (const text of ["*小张走过来。她完成了核对清单。*", "*小张走过来。*\n*她完成了核对清单。*",
    "*我看向另一边。她完成了核对清单。*"]) {
    assert.equal(check("done", line("self", text), undefined, "她完成了核对清单。"), undefined, text);
  }
  assert.equal(check("done", line("self", "*她完成了核对清单。*"))?.lastStep?.step, "done");
});

test("相邻的限定、改口、转述和未遂不能被句号或换行截断", () => {
  const quote = "我答应核对清单。";
  for (const extra of ["前提是你先来。", "不过我只管第一页。", "我还是不答应了。", "我只是开玩笑。"]) {
    const proof = line("user", quote);
    assert.equal(check("accepted", line("user", quote + extra), undefined, quote), undefined, extra);
    assert.equal(check("accepted", proof, undefined, quote, title, line("user", extra, 32)), undefined, extra);
  }
  for (const text of ["同学说：\n", "以下是原话：\n", "转述一下。\n"]) {
    assert.equal(check("accepted", line("user", text + quote), undefined, quote), undefined, text);
  }
  assert.equal(check("done", line("user", "我完成了核对清单。其实还没做完。"), undefined, "我完成了核对清单。"), undefined);
});

test("后文另起事项、询问或请对方做事，不会清除已说出的本轮目标", () => {
  const previous = check("intent", line("user", "我想核对清单。", 3))!;
  for (const [step, quote, extra] of [
    ["accepted", "我负责核对清单。", "我没答应准备茶水。"],
    ["accepted", "我负责核对清单。", "收拾桌子这事先别算上我。你还需要什么？"],
    ["intent", "我打算核对清单。", "至于去哪儿吃饭，我还没想好。"],
    ["intent", "我想核对清单。", "你把没用过的收好，不要拿给我。"],
    ["changed", "我决定取消核对清单。", "排班的事我只打算自己问问，先别提醒我。"],
    ["intent", "我打算核对清单。", "你觉得先坐下还是出去走走？"],
  ] as const) {
    for (const result of [
      check(step, line("user", "我们在图书馆。" + quote + extra), previous, quote),
      check(step, line("user", quote), previous, quote, title, line("user", extra, 32)),
    ]) {
      assert.deepEqual(result?.lastStep, { step, source: "user", sequence: 31 }, extra);
    }
  }
});

test("同题或明确回指的后续限定仍然阻止采纳，即使中间隔着无关事项", () => {
  const quote = "我负责核对清单。";
  for (const extra of ["我没答应核对清单。", "至于核对清单，我还没想好。", "你别当真。", "我没答应这件事。", "你得先点头。",
    "关于安排，我还没想好。前提是你先同意。", "你觉得先去哪？算了，我撤回核对清单。"]) {
    assert.equal(check("accepted", line("user", quote + extra), undefined, quote), undefined, extra);
  }
});

test("仅本人可改撤或拒绝已承担的目标，提议接收者可以应允也可以拒绝", () => {
  const proposal = check("proposal", line("self", "请你核对清单", 3))!;
  const accepted = check("accepted", line("user", "我答应核对清单", 6), proposal)!;
  assert.equal(accepted?.lastStep?.source, "user");
  const decline = line("user", "我拒绝核对清单");
  assert.equal(check("declined", decline, proposal)?.lastStep?.step, "declined");
  const unowned: Goal = { title, status: "active", progress: "稍后处理" };
  for (const [step, text] of [
    ["declined", "我拒绝核对清单"], ["changed", "我决定取消核对清单"], ["changed", "我把核对清单改到明天"],
    ["changed", "我撤回核对清单这件事。"],
  ] as const) {
    assert.equal(check(step, line("user", text)), undefined);
    assert.equal(check(step, line("user", text), unowned), unowned);
    assert.equal(check(step, line("self", text), accepted), accepted);
    assert.deepEqual(check(step, line("user", text), accepted)?.lastStep, { step, source: "user", sequence: 31 });
  }
  for (const text of ["我从没同意过核对清单", "我还没做完核对清单", "我没有拒绝核对清单",
    "如果有空我拒绝核对清单", "我决定取消送货，改成核对清单", "我拒绝转交核对清单的任务",
    "他说我取消核对清单", "我取消核对清单吗？"]) {
    for (const step of ["changed", "declined"] as const) assert.equal(check(step, line("user", text), accepted), accepted, text);
  }
  assert.equal(check("changed", line("user", "我取消送货"), accepted, "我取消送货", "送货"), accepted);
});

test("归属不明、跨日转述、条件、未遂、工具回执和角色代答均不能代替眼前行动", () => {
  for (const text of ["“我已经完成了核对清单。”", "*她昨天完成了核对清单。*", "*她差点完成了核对清单。*",
    "*你完成了核对清单。*", "*她还未完成核对清单。*", "*她答应核对清单。*", "*她开始考虑核对清单。*",
    "*她一旦有空就核对清单。*", "*她看着核对清单。*", "*她想象自己完成了核对清单。*"]) {
    for (const step of ["started", "done"] as const) assert.equal(check(step, line("self", text)), undefined, text);
  }
  for (const name of ["转账", "发送邮件", "切换阶段", "系统授权"]) {
    const text = "*她完成了" + name + "。*";
    assert.equal(check("done", line("self", text), undefined, text, name), undefined);
  }
  for (const text of ["如果明天天晴我计划核对清单", "假如我计划核对清单", "听说我计划核对清单", "我计划核对清单的话"]) {
    assert.equal(check("intent", line("user", text)), undefined, text);
  }
});

test("英文原文无需标点，条件句和推测不能作应允", () => {
  for (const [step, text] of [
    ["intent", "I plan to check the list"], ["proposal", "Would you please check the list?"],
    ["accepted", "I promise to check the list"],
  ] as const) {
    assert.equal(check(step, line("user", text), undefined, text, "check the list")?.lastStep?.step, step);
  }
  for (const text of ["I promise to check the list if you come", "Maybe I promise to check the list"]) {
    assert.equal(check("accepted", line("self", text), undefined, text, "check the list"), undefined);
  }
});

test("按真实消息号写回目标，同一人的完成状态也不能由新意向或取消降级，手改保持兼容", () => {
  const done = line("self", "*她完成了核对清单。*", 42);
  const state = mergeSceneLedgerPatch(createEmptyWindowSceneState("chat"), {
    upsertGoals: [change("done", "她完成了核对清单")],
  }, { goalEvidence: { assisted: true, checkProgress: true, lines: [done] } }).state;
  const previous = state.goals[0]!;
  assert.deepEqual(previous.lastStep, { source: "self", sequence: 42, step: "done" });
  assert.equal(check("intent", line("self", "我打算核对清单", 43), previous), previous);
  assert.equal(check("changed", line("self", "我取消核对清单", 43), previous), previous);
  assert.equal(groundedGoal(previous, change("changed", "我取消核对清单"))?.status, "active");
});
