import assert from "node:assert/strict";
import test from "node:test";
import { type GoalEvidenceContext, groundedGoal } from "../../src/domain/goal-evidence.js";
import { createEmptyWindowSceneState, mergeSceneLedgerPatch, sceneLedgerPatchSchema } from "../../src/domain/scene-ledger.js";

const goal = { title: "联系主办方", progress: "准备询问", status: "active" as const };
const turn = (user: string, self: string, checkProgress = true): GoalEvidenceContext => ({
  checkProgress,
  lines: [{ source: "user", text: user, sequence: 11 }, { source: "self", text: self, sequence: 12 }],
});

test("跨场旧事不能靠后台补写、无关引文或本人过场台词完成", () => {
  const ctx = turn("三天后，我带来纸笔。", "*他合上门。*“昨天已经提交材料，等通知就好。”");
  for (const change of [
    { progress: "已经和主办方约好时间" },
    { progress: "已提交材料", status: "completed", basis: "我带来纸笔", step: "done" },
    { progress: "交给了主办方", basis: "此前说好交材料", step: "started" },
    { progress: "已提交材料", basis: "已经提交材料", step: "started" },
    { progress: "已提交材料", basis: "已经提交材料", step: "intent" },
  ] as const) assert.deepEqual(groundedGoal(goal, { title: goal.title, ...change }, ctx), goal);
});

test("只有提议的场景保留提议，表达意图时不提前落实", () => {
  const ctx = turn("咱们先把要问的话商量好吧。", "“我会写信问问。”");
  const proposed = groundedGoal(undefined, { ...goal, step: "accepted", basis: "把要问的话商量好吧" }, ctx);
  assert.deepEqual(proposed?.lastStep, { step: "proposal", source: "user", sequence: 11 });
  assert.equal(groundedGoal(undefined, {
    ...goal, progress: "答应先商量询问事项", step: "accepted", basis: "把要问的话商量好吧",
  }, ctx), undefined);
  const plan = groundedGoal(proposed, { ...goal, progress: "本人想写信", step: "accepted", basis: "我会写信问问" }, ctx);
  assert.deepEqual(plan?.lastStep, { step: "intent", source: "self", sequence: 12 });
  assert.equal(plan?.status, "active");
});

test("不认断章取义的否定、转述、问话、冒充用户的角色原话和旁人证词", () => {
  for (const phrase of ["我没有答应", "我答应了吗？", "他说我答应了", "我可能答应", "同事说：“我答应了。”"]) {
    const ctx = turn(phrase, "你再想想。", false);
    assert.equal(groundedGoal(goal, { ...goal, progress: "用户答应", step: "accepted", basis: "答应" }, ctx), goal);
  }
  for (const source of ["self", "peer"] as const) {
    const ctx = { checkProgress: false, lines: [{ source, text: "我答应去帮忙。", sequence: 7 }] };
    assert.equal(groundedGoal(goal, { ...goal, progress: "用户答应帮忙", step: "accepted", basis: "我答应去帮忙" }, ctx), goal);
  }
  const ctx = turn("我答应帮忙，限周末。", "知道了。", false);
  const yes = groundedGoal(goal, { ...goal, progress: "用户已同意周末帮忙", step: "accepted", basis: "我答应帮忙，限周末" }, ctx);
  assert.deepEqual(yes?.lastStep, { step: "accepted", source: "user", sequence: 11 });
});

test("实际交付和当场执行可以推进，模型不能自行指定来源，原文不跟入快照", () => {
  const ctx = turn("快递员当面送来了签收单。", "*她签好单子，把签收单放进盒子里。*");
  const patch = sceneLedgerPatchSchema.parse({ upsertGoals: [
    { ...goal, status: "completed", progress: "签收单到了", step: "confirmed", basis: "送来了签收单",
      lastStep: { source: "peer", sequence: 900, step: "intent" } },
    { title: "收存单据", progress: "收起了签收单", status: "completed", step: "done", basis: "把签收单放进盒子里" },
  ] });
  const { state } = mergeSceneLedgerPatch(createEmptyWindowSceneState("story"), patch, { goalEvidence: ctx });
  assert.deepEqual(state.goals.map(item => item.lastStep), [
    { source: "user", sequence: 11, step: "confirmed" },
    { source: "self", sequence: 12, step: "done" },
  ]);
  assert.doesNotMatch(JSON.stringify(state), /送来了签收单|放进盒子里|basis/u);
});

test("全量与增量写入都只忽略无据变更，正常字段、移除及未开核验的旧格式照常工作", () => {
  const base = { ...createEmptyWindowSceneState("story"), goals: [goal] };
  for (const key of ["goals", "upsertGoals"]) {
    const patch = sceneLedgerPatchSchema.parse({
      [key]: [{ ...goal, progress: "已告知", status: "completed" }], timeAndScene: { location: "小屋" },
    });
    const { state, changeFlags } = mergeSceneLedgerPatch(base, patch, { goalEvidence: turn("后来呢？", "喝茶吧。") });
    assert.deepEqual(state.goals, [goal]);
    assert.equal(state.timeAndScene.location, "小屋");
    assert.equal(changeFlags.majorBeat, false);
    assert.equal(mergeSceneLedgerPatch(base, patch).state.goals[0]!.status, "completed");
    assert.equal(mergeSceneLedgerPatch(base, { removeGoalTitles: [goal.title] }).state.goals.length, 0);
  }
});

test("行动依据不接受承诺、单字否定、口头猜测或不同的事件，后续改口优先", () => {
  const before = { title: "提交表格", progress: "准备提交", status: "active" as const };
  const done = { ...before, progress: "用户已提交表格", status: "completed", step: "done" } as const;
  for (const phrase of ["我答应去提交表格。", "我没提交表格。", "我同意提交表格。", "我将提交表格。", "我已经拿到钥匙。",
    "我不提交表格。","你去提交表格吧。","我拒绝提交表格。","我需要表格。","我拒绝了提交表格的提议。"]) {
    assert.equal(groundedGoal(before, { ...done, basis: phrase }, turn(phrase, "好。")), before, phrase);
  }
  const change = { ...before, progress: "用户答应提交表格", step: "accepted" } as const;
  for (const phrase of ["我答应去买茶。", "我答应去提交表格，但只负责打印，不负责送。"]) {
    assert.equal(groundedGoal(before, { ...change, basis: phrase }, turn(phrase, "知道了。")), before);
  }
  const first = "我答应提交表格。";
  const ctx = turn(first, "好。");
  const later = { source: "user" as const, text: "算了，刚才说的作废。", sequence: 13 };
  assert.equal(groundedGoal(before, { ...change, basis: first }, { ...ctx, lines: [...ctx.lines, later] }), before);
  assert.equal(groundedGoal(before, { ...change, basis: first }, turn(first + later.text,"好。")), before);
});

test("提出后续安排时不能顺带把跳过的过程判成一直没做", () => {
  const basis = "要不现在去问问？";
  const update = { title: goal.title, progress: "此前尚未联系，现在提议去问", step: "proposal", basis } as const;
  assert.equal(groundedGoal(goal, update, turn("后来呢？", basis)), goal);
  assert.equal(groundedGoal(goal, { ...update, progress: "提议现在去问" }, turn("后来呢？", basis))?.lastStep?.step, "proposal");
  const suggestion = { ...update, step: "started" as const, progress: "提议现在去问", basis: "我现在去问" };
  assert.equal(groundedGoal(goal, suggestion, turn("后来呢？", "“我现在去问。”"))?.lastStep?.step, "proposal");
});

test("在场确认的障碍可以记入进度，不把未来可能性一并写成结果", () => {
  const title = "安排展厅";
  const basis = "经理刚刚当着我们的面来电话，说这周没有合适的展厅，下周才可能有。";
  const change = { title, step: "confirmed", progress: "电话确认暂无合适的展厅，下周一定能租到", basis } as const;
  const next = groundedGoal(undefined, change, turn(basis, "知道了。"));
  assert.deepEqual(next, {
    title, status: "active", progress: "电话确认暂无合适的展厅",
    lastStep: { source: "user", sequence: 11, step: "confirmed" },
  });
  for (const text of ["听说现在没有合适的展厅。", "现在没有合适的展厅吗？", "要是现在没有合适的展厅。", "现在没有司机。"]) {
    assert.equal(groundedGoal(undefined, { ...change, basis: text }, turn(text, "好。")), undefined);
  }
  assert.equal(groundedGoal(undefined, { ...change, status: "completed" }, turn(basis, "好。")), undefined);
  assert.equal(groundedGoal(undefined, change, turn("现在怎么样？", basis)), undefined);
  for (const progress of ["下周没有合适的展厅", "目前没有合适的司机"]) {
    assert.equal(groundedGoal(undefined, { ...change, progress }, turn(basis, "好。")), undefined);
  }
  for (const state of ["暂无", "暂时无", "还没有", "尚未找到"]) {
    const text = "我刚刚确认" + state + "合适的展厅。";
    for (const step of ["confirmed", "done"] as const) {
      assert.equal(groundedGoal(undefined, {
        title, step, status: "completed", progress: "展厅已租到", basis: text,
      }, turn(text, "好。")), undefined, text);
    }
  }
});

test("区分取消和刚刚完成，不能只根据句末语气判断", () => {
  const done = { title: "递送海报", progress: "用户已送海报", status: "completed", step: "done" } as const;
  for (const text of ["我不送海报了。", "我答应去送海报。可是我想了想，还是不送了。"]) {
    assert.equal(groundedGoal(undefined, { ...done, basis: "送海报" }, turn(text, "好。")), undefined);
  }
  const text = "我刚送完海报。";
  assert.equal(groundedGoal(undefined, { ...done, basis: text }, turn(text, "好。"))?.lastStep?.step, "done");
  const witness = "他当着我们的面把海报交给门卫。";
  const result = { ...done, progress: "海报已送达", step: "confirmed", basis: witness } as const;
  assert.equal(groundedGoal(undefined, result, turn(witness, "好。"))?.lastStep?.step, "confirmed");
});

test("交给对方不代表对方已经接过。支持群聊筛过的半角标点及带星号的动作", () => {
  const text = "*她把回执递给你。*";
  const give = { title: "递出回执", progress: "已递出回执给你", step: "done", status: "completed", basis: text } as const;
  assert.equal(groundedGoal(undefined, give, turn("拿来吧。", text))?.lastStep?.source, "self");
  assert.equal(groundedGoal(undefined, { ...give, progress: "用户已接过回执" }, turn("拿来吧。", text)), undefined);
  const offer = { title: "接待客人", progress: "用户答应接待客人", step: "accepted", basis: "小东，我答应接待客人。" } as const;
  assert.equal(groundedGoal(undefined, offer, turn("小东,我答应接待客人。","好。"))?.lastStep?.source,"user");
});

test("错误的整组替换不挤掉旧事项，明确移除仍有效", () => {
  const before = { ...createEmptyWindowSceneState("story"), goals:[goal, { ...goal, title:"买礼物" }] };
  const patch = sceneLedgerPatchSchema.parse({goals:[
    { title: "交接", status: "completed", basis: "做完了" },
    { title: "休息", progress: "想小憩片刻", step:"intent", basis:"我想歇会儿" },
  ]});
  const options = {goalEvidence:turn("第二天。","我想歇会儿。")};
  const kept = mergeSceneLedgerPatch(before,patch,options).state.goals.map(g=>g.title);
  assert.deepEqual(kept, ["联系主办方", "买礼物", "休息"]);
  const smaller = mergeSceneLedgerPatch(before,{...patch,removeGoalTitles:["买礼物"]},options).state.goals;
  assert.deepEqual(smaller.map(g=>g.title), ["联系主办方","休息"]);
});

test("将字既可以描述眼前动作也可以表示将来，不独自把原进度改写为计划", () => {
  const current = { title: "装订相册", status: "active" as const, progress: "正在排版" };
  for (const basis of ["我将那张合影夹进末页。", "我将装订相册。"]) {
    const next = { title: current.title, progress: "合影放进相册", step: "started" as const, basis };
    assert.equal(groundedGoal(current, next, turn(basis, "好。")), current);
    assert.equal(groundedGoal(undefined, next, turn(basis, "好。")), undefined);
  }
  const plan = "我打算明天装订相册。";
  assert.equal(groundedGoal(undefined, { title: current.title, step: "started", basis: plan, progress: plan },
    turn(plan, "好。"))?.lastStep?.step, "intent");
});

test("许可、打算和未交付的外部操作不能借完成体升级为已做，现场动作照常入账", () => {
  const finish = (title: string, basis: string, speaker: "self" | "user", checkProgress = false) => {
    const ctx = speaker === "user" ? turn(basis, "好。", checkProgress) : turn("怎么样？", basis, checkProgress);
    return groundedGoal(undefined, { title, status: "completed", step: "done", progress: basis, basis }, ctx);
  };
  for (const check of [false, true]) {
    for (const text of ["你可以整理相册了。", "我允许你整理相册了。", "你已经可以整理相册了。",
      "我想好了，要整理相册。", "我刚说过会整理相册。", "我答应整理相册了。"]) {
      assert.equal(finish("整理相册", text, "user", check), undefined, text);
    }
    assert.equal(finish("整理相册", "*她决定了要整理相册。*", "self", check), undefined);
    assert.equal(finish("发送邮件", "*她完成了发送邮件。*", "self", check), undefined);
    assert.equal(finish("发送邮件", "我已经允许你发送邮件了。", "user", check), undefined);
    assert.equal(finish("整理相册", "*她完成了整理相册。*", "self", check)?.lastStep?.source, "self");
    assert.equal(finish("整理相册", "我完成了整理相册。", "user", check)?.lastStep?.source, "user");
    assert.equal(finish("归档", "*她把文件放回抽屉。*", "self", check)?.lastStep?.source, "self");
  }
  const ctx = turn("你可以整理相册了。", "好。", false);
  assert.equal(groundedGoal(undefined, { title: "整理相册", status: "completed", progress: "你可以整理相册了。" }, ctx), undefined);
});

test("处置句里的将不抹掉已经演出的动作，未来式、条件与许可仍不能作为已做", () => {
  for (const check of [false, true]) {
    const done = (basis: string, self = true) => groundedGoal(undefined, {
      title: "收好合影", progress: "合影整理好", status: "completed", step: "done", basis,
    }, self ? turn("怎么样？", `*${basis}*`, check) : turn(basis, "好。", check));
    assert.equal(done("她将那张合影夹进了相册。")?.lastStep?.source, "self");
    assert.equal(done("他将合影整理好了。")?.lastStep?.source, "self");
    assert.equal(done("我将合影夹进了相册。", false)?.lastStep?.source, "user");
    for (const line of ["她将整理合影。", "她将要整理合影了。", "她将来会整理合影了。",
      "她将明天整理合影了。", "她将整理褪色了的合影。", "她将合影交给他就可以了。", "她想要整理合影了。"]) {
      assert.equal(done(line), undefined, line);
    }
  }
});

test("旧版整组快照可以保留普通剧情结果，增量、承诺、外部操作和追问结果都要核对", () => {
  const snapshot = { title: "拼图", status: "completed" as const, progress: "拼完了" };
  const quiet = turn("接着讲。", "灯还亮着。", false);
  assert.deepEqual(groundedGoal(undefined, snapshot, quiet, true), snapshot);
  assert.equal(groundedGoal(undefined, snapshot, quiet), undefined);
  assert.equal(groundedGoal(undefined, snapshot, { ...quiet, checkProgress: true }, true), undefined);
  for (const change of [{ title: "发邮件", progress: "发送完毕" }, { title: "等用户签字" },
    { progress: "我决定拼图了" }, { progress: "已经拼完了" }, { step: "done" as const }]) {
    assert.equal(groundedGoal(undefined, { ...snapshot, ...change }, quiet, true), undefined);
  }
  const before = { title: "拼图", status: "active" as const, progress: "答应拼图" };
  assert.equal(groundedGoal(before, snapshot, quiet, true), before);
  assert.equal(groundedGoal(undefined, snapshot, turn("你可以拼图了。", "好。", false), true), undefined);
});
