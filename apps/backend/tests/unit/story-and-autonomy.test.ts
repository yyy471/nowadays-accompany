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
