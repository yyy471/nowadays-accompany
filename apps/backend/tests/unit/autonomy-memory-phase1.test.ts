import assert from "node:assert/strict";
import test from "node:test";
import { concernTopics } from "../../src/domain/concern-signal.js";
import { directPlayerClauses } from "../../src/domain/direct-player-clauses.js";
import { reviewShare, type ProactiveShareCandidate, type ShareContext } from "../../src/domain/proactive-share.js";
import { formationClues, coversClue } from "../../src/application/memory/memory-formation-coverage.js";
import { parseFormationResponse } from "../../src/application/memory/memory-formation-parser.js";

test("委托只接受该版之后同主题的真实取消或完成，输入和无关变化只让路", () => {
  const delegatedAt = "2026-12-08T01:00:00.000Z";
  const now = "2026-12-08T02:00:00.000Z";
  const c: ProactiveShareCandidate = {
    candidateId: "c", executionId: "e", roleId: "r", topicKey: "取快递", content: "记得取快递。",
    scheduleId: "s", scheduleRevision: 2, delegatedAt, createdAt: now,
    preferredChannel: "phone", conversationRevision: 5, sourceEvidenceIds: [], status: "pending",
  };
  const context = (content: string, createdAt = now): ShareContext => ({
    now, revision: 8, pendingUser: false, edited: true, typing: false,
    recent: [{ sender: "user", content, createdAt }],
  });
  assert.equal(reviewShare(c, context("取消取快递的提醒", delegatedAt)), undefined);
  assert.equal(reviewShare(c, context("不要再提醒我去取书")), undefined);
  assert.equal(reviewShare(c, context("别取消取快递的提醒")), undefined);
  assert.equal(reviewShare(c, context("我还没取快递")), undefined);
  assert.equal(reviewShare(c, context("别再提醒我取快递"))?.status, "cancelled");
  assert.equal(reviewShare(c, context("我已经取快递了"))?.status, "superseded");
  assert.equal(reviewShare(c, { ...context("你好"), pendingUser: true })?.status, "scheduled");
});

test("本地关怀分清主体、事件、改口和拒绝", () => {
  assert.deepEqual(concernTopics("我头疼，而且明天下午还要面试").map(t => t.topicKey), ["头疼", "面试"]);
  assert.deepEqual(concernTopics("头不疼了").map(t => [t.topicKey, t.closed]), [["头疼", true]]);
  for (const text of ["同事不舒服", "如果我头疼", "小明说我头疼", "我头疼，不用问我", "你头疼吗？"])
    assert.ok(!concernTopics(text).some(t => !t.closed), text);
});

test("本人 RP 台词保留既成事实和完整的时间、事件分句", () => {
  const rp = "*揉了揉太阳穴，靠在椅背上* “我今天胃疼得不行，明天上午还要去复诊，如果雨下太大我就打车过去。”";
  assert.deepEqual(concernTopics(rp), [
    { kind: "health", topicKey: "胃疼", closed: false, clause: "我今天胃疼得不行" },
    { kind: "event", topicKey: "复诊", closed: false, clause: "明天上午还要去复诊" },
  ]);
  const long = "……我今天偏头疼得厉害，太阳穴一跳一跳的……偏偏明天下午还有一场重要面试，我其实已经准备了好几天……对了，刚才还听说我同事昨天感冒了但跟我没关系……";
  assert.deepEqual(concernTopics(long).map(t => [t.topicKey, t.closed]), [["头疼", false], ["面试", false]]);
  assert.match(concernTopics(long)[1]!.clause, /明天下午还有一场重要面试/u);
  assert.deepEqual(concernTopics("「我头疼」*翻开日历*『后天还有复诊』").map(t => t.topicKey), ["头疼", "复诊"]);
  assert.deepEqual(concernTopics("“我头疼”").map(t => t.topicKey), ["头疼"]);
  assert.deepEqual(concernTopics("我今天胃疼，明天复诊，如果雨大我就打车").map(t => t.topicKey), ["胃疼", "复诊"]);
});

test("引述中的第一人称、拒绝和跨逗号的假设都不能冒充本人事实", () => {
  for (const lead of ["他说", "她说", "朋友说", "同事说", "老板说", "别人说", "听说", "转述", "写着", "消息说", "原话是", "老板发消息说"]) {
    const text = `${lead}：“我今天头疼，明天下午还有面试。别再问我。”我今天胃疼。`;
    assert.deepEqual(concernTopics(text).map(t => [t.topicKey, t.closed]), [["胃疼", false]], text);
  }
  for (const word of ["假如", "假设", "要是", "如果", "举个例子", "比如说", "万一", "打个比方"]) {
    const text = `${word}我明天头疼，我就请假，明天下午去复诊。今天我胃疼。`;
    assert.deepEqual(concernTopics(text).map(t => t.topicKey), ["胃疼"], text);
  }
  for (const text of ["假如我明天头疼，我就请假", "老板发消息说“明天准时到”", "朋友说「我头痛，明天复诊」",
    "“同事不舒服，朋友说他头痛”", "*他说* 『我头疼』", "“会不会头疼？”", "他说“我头疼，明天复诊",
    "老板说：“我今天头疼。”“我明天还要复诊。”", "“今天我发烧，明天复诊”，她说。"])
    assert.deepEqual(concernTopics(text), [], text);
  assert.deepEqual(concernTopics("*叹了口气* “老板发消息说「我发烧，明天复诊」，我今天头疼。”").map(t => t.topicKey), ["头疼"]);
  assert.deepEqual(concernTopics("“我头疼，不用关心我”").map(t => [t.topicKey, t.closed]), [["头疼", true]]);
});

test("日程只能从本人的明确台词中选取委托分句", () => {
  const rp = "*放下画册* “半小时后提醒我去江北美术馆取装裱好的样张吧，如果我忙忘了你叫我一声。”";
  assert.deepEqual(directPlayerClauses(rp).clauses, ["半小时后提醒我去江北美术馆取装裱好的样张吧"]);
  assert.deepEqual(directPlayerClauses("我同事刚才说他要去美术馆，你半小时后提醒我取样张。").clauses, ["你半小时后提醒我取样张"]);
  for (const text of ["朋友说提醒他取书", "老板发消息说“明天准时到，提醒我取书”", "“提醒我取书”是朋友说的。",
    "如果明天有空再提醒我取书", "假设有空，明早提醒我取书", "转述：\n「提醒我取书」"])
    assert.deepEqual(directPlayerClauses(text).clauses, [], text);
});

test("线索范围按码点和分句记录，不能用另一条约定覆盖", () => {
  const text = "🌙我答应取书。约好去看画展。";
  const units = formationClues(text, 12, false);
  assert.equal(units.length, 2);
  const second = units[1]!;
  const sentence = Array.from(text).slice(second.start - 12, second.end - 12).join("");
  assert.equal(sentence, "约好去看画展");
  assert.equal(coversClue(second.key, "约好取书", sentence), false);
  assert.equal(coversClue(second.key, "我们准备周日看画展", sentence), true);
});

test("损坏的互聊域报告原始路径，顶层非对象和超限数组整次拒绝", () => {
  const parsed = parseFormationResponse({ operations: [], peerUpdates: [{}], decisions: "broken" });
  assert.ok(parsed.issues.some(issue => issue.path.startsWith("peerUpdates.0.")));
  assert.ok(parsed.issues.some(issue => issue.path === "decisions"));
  assert.throws(() => parseFormationResponse([]));
  assert.throws(() => parseFormationResponse({ operations: Array(101).fill({}) }));
});
