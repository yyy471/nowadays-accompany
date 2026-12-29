import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { rethinkSchema } from "../../src/domain/memory-rethink.js";
import { reviewShare, type ProactiveShareCandidate, type ShareContext } from "../../src/domain/proactive-share.js";
import { projectStoryProgress, type StoryLine } from "../../src/domain/story-progress.js";

test("故事只引用中断前已闭合的句子，问句保留到玩家再次发言，关注线不决定剧情", () => {
  const lines: StoryLine[] = [
    {sequence:1, sender:"assistant", status:"interrupted", createdAt:"2026-12-01", content:"下雨了。你要回去吗？他替你决定"},
    {sequence:2, sender:"assistant", status:"interrupted", createdAt:"2026-12-02", content:"还没完成的动作"},
  ];
  const p = projectStoryProgress("w", lines, 8, [{text:"已确认 地点 茶店",at:"2026-12-03"}], ["t"]);
  assert.deepEqual(p.pendingPlayerChoices, ["你要回去吗？"]);
  assert.deepEqual(p.activeThreadIds, ["t"]);
  assert.equal(p.lastMeaningfulChangeAt, "2026-12-03");
  assert.doesNotMatch(JSON.stringify(p), /替你决定|还没完成/);
  lines.push({sequence:3, sender:"user",status:"received",createdAt:"2026-12-04",content:"我们走吧。"});
  assert.deepEqual(projectStoryProgress("w", lines, 8, [], []).pendingPlayerChoices, []);
});

test("阶段三 #10：窗口故事待选跨环境闲聊与追问保持存活，明确表态清除且不因轮次自动过期", () => {
  const base: StoryLine[] = [
    { sequence: 1, sender: "assistant", status: "completed", createdAt: "2026-12-01", content: "桌上有封蓝信。你要不要拆开那封蓝信？" },
  ];
  // 纯环境闲聊不清空待选
  const afterRain = projectStoryProgress("w", [
    ...base,
    { sequence: 2, sender: "user", status: "received", createdAt: "2026-12-02", content: "窗外下雨了。" },
  ], 1, [], []);
  assert.deepEqual(afterRain.pendingPlayerChoices, ["你要不要拆开那封蓝信？"]);

  // 追问细节不清空待选
  const afterAsk = projectStoryProgress("w", [
    ...base,
    { sequence: 2, sender: "user", status: "received", createdAt: "2026-12-02", content: "那封蓝信是谁寄来的？" },
  ], 1, [], []);
  assert.deepEqual(afterAsk.pendingPlayerChoices, ["你要不要拆开那封蓝信？"]);

  // 针对话题的非疑问行动或明确表态清除待选
  const afterDecide = projectStoryProgress("w", [
    ...base,
    { sequence: 2, sender: "user", status: "received", createdAt: "2026-12-02", content: "我拆开蓝信看看。" },
  ], 1, [], []);
  assert.deepEqual(afterDecide.pendingPlayerChoices, []);

  // 后续 3 轮正文未再重提也不能代替玩家决定
  const aged = projectStoryProgress("w", [
    ...base,
    { sequence: 2, sender: "assistant", status: "completed", createdAt: "2026-12-02", content: "雨越下越大。" },
    { sequence: 3, sender: "assistant", status: "completed", createdAt: "2026-12-03", content: "壶里的水开了。" },
    { sequence: 4, sender: "assistant", status: "completed", createdAt: "2026-12-04", content: "天色渐渐暗下来。" },
  ], 1, [], []);
  assert.deepEqual(aged.pendingPlayerChoices, ["你要不要拆开那封蓝信？"]);

  // Codex M10-1：反例矩阵（程度副词“好”、无关/同色不同对象动作、微信/短信子串与明确决定、纯观赏/需要陈述、否定离场、条件句与犹豫句须保留）
  for (const keepInput of [
    "好冷啊。",
    "我好饿。",
    "我打开窗户。",
    "我打开蓝色雨伞。",
    "我打开微信。",
    "我打开手机短信。",
    "我决定打开微信。",
    "我决定打开手机短信。",
    "我决定了，先打开微信。",
    "我决定了，先打开手机短信。",
    "我不想回家。",
    "我暂时不打算回家。",
    "我还没决定要不要拆开蓝信。",
    "我还没有决定要不要拆开蓝信。",
    "我没有决定要不要拆开蓝信。",
    "我还没选好要不要拆开蓝信。",
    "我不知道要不要打开微信。",
    "我在考虑拆开蓝信。",
    "我还在想要不要拆开蓝信。",
    "如果雨停了，我就拆开蓝信。",
    "我还没决定要不要回家。",
  ]) {
    const kept = projectStoryProgress("w", [
      ...base,
      { sequence: 2, sender: "user", status: "received", createdAt: "2026-12-02", content: keepInput },
    ], 1, [], []);
    assert.deepEqual(kept.pendingPlayerChoices, ["你要不要拆开那封蓝信？"], `应保留待选: ${keepInput}`);
  }
  // 双待选并存时，问句切分出的“你要/不要”不得导致未选表达同时误清两条待选；逗号拆分决策+无关目标也不得误清
  const dualBase: StoryLine[] = [
    { sequence: 1, sender: "assistant", status: "completed", createdAt: "2026-12-01", content: "你要不要拆开那封蓝信？" },
    { sequence: 2, sender: "assistant", status: "completed", createdAt: "2026-12-02", content: "你要不要打开蓝色盒子？" },
  ];
  for (const dualKeep of [
    "我还没选好要不要打开蓝色盒子。",
    "我不知道要不要打开微信。",
    "我决定了，先打开微信。",
    "我决定了，先打开手机短信。",
    "我决定，先打开门。",
    "我不知道该拆开蓝信，还是打开蓝色盒子。",
    "我还没想清楚是拆开蓝信，还是打开蓝色盒子。",
    "我不知道该不该打开蓝色盒子。",
    "我还没想清楚要不要拆开蓝信。",
    "我还没做出决定，是拆开蓝信，还是打开蓝色盒子。",
    "我还没做出决定，是拆开蓝信，还是打开蓝色盒子？",
    "我在思考该拆开蓝信，还是打开蓝色盒子。",
    "我不知道应不应该打开蓝色盒子。",
  ]) {
    const keptBoth = projectStoryProgress("w", [
      ...dualBase,
      { sequence: 3, sender: "user", status: "received", createdAt: "2026-12-03", content: dualKeep },
    ], 1, [], []);
    assert.deepEqual(keptBoth.pendingPlayerChoices, ["你要不要拆开那封蓝信？", "你要不要打开蓝色盒子？"], `双待选均应保留: ${dualKeep}`);
  }
  const decidedLatest = projectStoryProgress("w", [
    ...dualBase,
    { sequence: 3, sender: "user", status: "received", createdAt: "2026-12-03", content: "我决定了。" },
  ], 1, [], []);
  assert.deepEqual(decidedLatest.pendingPlayerChoices, ["你要不要拆开那封蓝信？", "你要不要打开蓝色盒子？"], "未说明对象的决定不能消解多项待选");
  // 同动词不同对象、无关对象明确决定、纯需要陈述、纯赞美与纯观察均不得误清待选
  for (const boxKeep of [
    "我打开窗户。",
    "我打开蓝色雨伞。",
    "我决定打开蓝色雨伞。",
    "我决定打开门。",
    "蓝色盒子需要钥匙。",
    "我还没有决定要不要打开蓝色盒子。",
    "我没有决定要不要打开蓝色盒子。",
    "我暂时不打算回家。",
    "蓝色盒子真漂亮。",
    "我看看蓝色盒子。",
  ]) {
    const kept = projectStoryProgress("w", [
      { sequence: 1, sender: "assistant", status: "completed", createdAt: "2026-12-01", content: "你要不要打开蓝色盒子？" },
      { sequence: 2, sender: "user", status: "received", createdAt: "2026-12-02", content: boxKeep },
    ], 1, [], []);
    assert.deepEqual(kept.pendingPlayerChoices, ["你要不要打开蓝色盒子？"], `应保留蓝色盒子待选: ${boxKeep}`);
  }
  for (const clearInput of ["不拆。", "不。", "我撕开信封。", "我拆开了信。", "我拆开过信。", "不拆。是谁送来的？", "我决定拆开，钥匙在哪？"]) {
    const cleared = projectStoryProgress("w", [
      ...base,
      { sequence: 2, sender: "user", status: "received", createdAt: "2026-12-02", content: clearInput },
    ], 1, [], []);
    assert.deepEqual(cleared.pendingPlayerChoices, [], `应清除待选: ${clearInput}`);
  }
  // 两个待选并存时，未指明对象的简短表态不能替玩家消解其中一项
  const twoChoices = projectStoryProgress("w", [
    { sequence: 1, sender: "assistant", status: "completed", createdAt: "2026-12-01", content: "你要不要拆开那封蓝信？" },
    { sequence: 2, sender: "assistant", status: "completed", createdAt: "2026-12-02", content: "你要先喝杯热茶吗？" },
    { sequence: 3, sender: "user", status: "received", createdAt: "2026-12-03", content: "好。" },
  ], 1, [], []);
  assert.deepEqual(twoChoices.pendingPlayerChoices, ["你要不要拆开那封蓝信？", "你要先喝杯热茶吗？"]);
});

test("主动分享只把同话题的明确答复算作已解决，问句、未完成和无关话题仍可跟进", () => {
  const candidate: ProactiveShareCandidate = {
    candidateId:"c",roleId:"r",executionId:"e",preferredChannel:"phone",sourceEvidenceIds:[],status:"pending",
    topicKey:"取快递",content:"下班记得取快递。",createdAt:"2026-12-01",conversationRevision:3,
  };
  function check(content: string, previous = "") {
    const recent: ShareContext["recent"] = [{sender:"user",content},{sender:"assistant",content:previous}];
    return reviewShare(candidate, {recent,now:"2026-12-02",revision:3,typing:false,pendingUser:false,edited:false});
  }
  assert.equal(check("已经取快递了吗？"), undefined);
  assert.equal(check("我的快递还没取。"), undefined);
  assert.equal(check("我已经吃过饭了。"), undefined);
  assert.equal(check("不用再提醒我喝水了。"), undefined);
  assert.equal(check("我已经取过了。", "快递取了吗？")?.status, "superseded");
  assert.equal(check("以后不用再提醒了。", "今天记得取快递。")?.status, "cancelled");
});

test("后台巩固契约限制数量、拒绝无原件事实、锁定和越权操作", () => {
  const result = {factCandidates:[],threadCandidates:[],preferenceCandidates:[],unresolvedConflicts:[]};
  assert.ok(rethinkSchema.safeParse(result).success);
  const candidate = {subjectId:"player",predicate:"饮品",value:"红茶",confidence:0.4,scopeKey:"direct",
    modality:"fact",timeDomain:"real_utc",cardinality:"single",validFrom:"2026-12-01T08:00:00.000Z",sourceEvidenceIds:[randomUUID()]};
  const parse = (input: unknown) => rethinkSchema.safeParse(input).success;
  assert.ok(parse({...result,factCandidates:[candidate]}));
  for (const extra of [{sourceEvidenceIds:[]},{locked:true},{kind:"delete"}])
    assert.equal(parse({...result,factCandidates:[{...candidate,...extra}]}), false);
  assert.equal(parse({...result,factCandidates:Array(5).fill(candidate)}), false);
  assert.equal(parse({...result,unresolvedConflicts:Array(9).fill("待确认")}), false);
});
