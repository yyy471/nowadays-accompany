import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { threadMatches, threadWeight, type ThreadProposal } from "../../src/domain/character-thread.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { CharacterThreadStore } from "../../src/storage/memory/character-thread-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";

test("人称与安排动词不能让无关近况接管决定，具体话题仍能接回", () => {
  const prior = "我准备把新做的陶杯留给自己。";
  assert.equal(threadMatches(prior, "手头的事你自己安排就行。"), false);
  assert.equal(threadMatches(prior, "明天准备做点什么？"), false);
  assert.equal(threadMatches(prior, "那个陶杯最后给谁了？"), true);
});

const start = "2026-11-01T00:00:00.000Z", day = "2026-11-02T00:00:00.000Z", later = "2026-11-25T00:00:00.000Z";
function setup(t: TestContext) {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const roleId = randomUUID(), { db } = business;
  const { window: { windowId } } = business.createRoleRecord({ roleId, displayName: "旅人", definitionText: "旅人", definitionPayload: {}, initialState: {} });
  const source = (text: string, at = start) => interactionMessage(business, roleId, windowId, text, at);
  const service = new CharacterThreadService(db, roleId);
  const proposal: ThreadProposal = {
    kind: "promise", subjectIds: ["player"], description: "明天记得带上合唱谱",
    sourceEvidenceIds: [source("我们说好明天带合唱谱。")], salience: 0.9, storyDeadline: "明天"
  };
  return { roleId, db, source, service, proposal, store: new CharacterThreadStore(db, roleId), audience: directAudience(roleId, windowId, "scene") };
}

test("剧情期限不安排现实唤醒，提及才冷却，重复交付幂等，回应不会静默核销承诺", t => {
  const { db, service, proposal, store, audience } = setup(t);
  const item = service.propose(proposal, start)!;
  assert.equal(item.nextEligibleAt, undefined);
  assert.equal(item.storyDeadline, "明天");
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes").pluck().get(), 0);
  assert.equal(service.propose(proposal, start)?.threadId, item.threadId);
  assert.equal(service.project(audience, start, "天气", false).length, 0);
  assert.equal(service.project(audience, start, "合唱谱", false).length, 1);
  service.delivered(item, start);
  service.delivered(item, start);
  const once = store.get(item.threadId)!;
  assert.equal(once.ignoredCount, 0);
  assert.equal(once.revision, item.revision + 1);
  assert.deepEqual(service.project(audience, start, "合唱谱", false), []);
  service.delivered(once, day);
  assert.equal(store.get(item.threadId)?.status, "active");
  assert.equal(service.project(audience, later, "合唱谱", false).length, 1);
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes").pluck().get(), 0);
});

test("同一承诺有新原话时只补依据，不能靠换标点重置冷却或重复催促", t => {
  const { service, proposal, store, source, audience } = setup(t);
  const first = service.propose(proposal, start)!;
  service.delivered(first, start);
  const cooled = store.get(first.threadId)!;
  const other = source("记得带上合唱谱。");
  const again = { ...proposal, description: proposal.description + "！", sourceEvidenceIds: [other] };
  const merged = service.propose(again, start)!;
  assert.equal(merged.threadId, first.threadId);
  assert.equal(merged.sourceEvidenceIds.length, 2);
  assert.equal(merged.nextEligibleAt, cooled.nextEligibleAt);
  assert.equal(merged.ignoredCount, cooled.ignoredCount);
  assert.equal(service.propose(again, start)?.revision, merged.revision);
  assert.equal(service.project(audience, start, "合唱谱", false).length, 0);
  assert.equal(service.project(audience, day, "合唱谱", false).length, 1);
  assert.doesNotMatch(service.recallPromise("约好的合唱谱", audience, day)!, /source_added/);
});

test("原始时间算短期状态和半衰期，直聊两条、自主一条，实际听众和撤销即时限制投影", t => {
  const { db, roleId, source, service, proposal, store, audience } = setup(t);
  const short = service.propose({ ...proposal, kind: "concern", description: "头疼", sourceEvidenceIds: [source("头疼")] }, day)!;
  assert.equal(threadWeight(short, "2026-11-01T08:00:00.000Z"), 0.45);
  assert.deepEqual(service.project(audience, day, "头疼", false), []);
  const threads = [1, 2, 3].map(i => service.propose({
    ...proposal, kind: "open_loop", description: "旅行地图" + i,
    sourceEvidenceIds: [source("旅行地图" + i)]
  }, start)!);
  assert.equal(service.project(audience, start, "旅行地图", false).length, 2);
  assert.equal(service.project(audience, start, "旅行地图", true).length, 1);
  assert.equal(service.project({ ...audience, presentIds: [roleId, "陌生人"] }, start, "旅行地图", false).length, 0);
  const invalid = new MemoryInvalidationService(db, roleId);
  for (const thread of threads) invalid.revoke(thread.sourceEvidenceIds[0]!, "撤回", start);
  assert.equal(service.project(audience, start, "旅行地图", false).length, 0);
  assert.equal(invalid.drain(day), 3);
  assert.ok(threads.every(row => store.get(row.threadId)?.status === "revoked"));
  assert.equal(invalid.drain(day), 0);
});

test("履行承诺需独立原话，回查保留剧情时间而不据此安排调度", t => {
  const { db, service, proposal, source, audience } = setup(t);
  db.prepare("UPDATE experience_references SET story_time=? WHERE evidence_id=?")
    .run("冬至前夜", proposal.sourceEvidenceIds[0]);
  const item = service.propose(proposal, start)!;
  const evidenceId = source("合唱谱我已经带来了。", day);
  db.prepare("UPDATE experience_references SET story_time=? WHERE evidence_id=?").run("冬至前夜", evidenceId);
  const resolved = service.change({
    threadId: item.threadId, expectedRevision: item.revision, status: "resolved", evidenceId, reason: "带来了谱子",
  }, day);
  assert.equal(resolved?.status, "resolved");
  assert.equal(resolved?.nextEligibleAt, undefined);
  assert.match(service.recallPromise("说好的合唱谱呢", { ...audience, storyTime: "冬至前夜" }, later)!, /剧情时间 冬至前夜.*已经带来了/);
  assert.deepEqual(service.project(audience, later, "合唱谱", false), []);
});

test("明确承诺放弃须有新原话，旧约定仍可查证原话、时间和改变；个人兴趣可放弃", t => {
  const { service, proposal, source, audience } = setup(t);
  const t1 = service.propose(proposal, start)!;
  const change = {
    threadId: t1.threadId, expectedRevision: t1.revision, status: "abandoned" as const,
    evidenceId: source("今天天气不错", day), reason: "双方取消约定"
  };
  assert.equal(service.change(change, day), undefined);
  for (const text of ["合唱谱已经完成了吗？", "合唱谱已经没做完。", "合唱谱还没完成。", "合唱谱明天带。雨伞已经还了。"]) {
    assert.equal(service.change({ ...change, evidenceId: source(text, day), status: "resolved" }, day), undefined);
  }
  const evidenceId = source("合唱谱不用带了，约定取消。", day);
  assert.equal(service.change({ ...change, evidenceId, status: "drifted" }, day), undefined);
  assert.equal(service.change({ ...change, evidenceId }, day)?.status, "abandoned");
  const history = service.history(t1.threadId, audience)!;
  assert.equal(history.transitions.at(-1)?.createdAt, day);
  assert.equal(history.transitions.at(-1)?.evidenceId, evidenceId);
  assert.match(service.recallPromise("以前答应我的合唱谱呢", audience, later)!, /我们说好明天带合唱谱.*双方取消约定.*不用带了/);
  assert.equal(service.project(audience, later, "合唱谱", false).length, 0);
  const wish = service.propose({ ...proposal, kind: "personal_wish", description: "学习绘画", sourceEvidenceIds: [source("学绘画")] }, start)!;
  assert.equal(service.change({ ...change, threadId: wish.threadId, evidenceId: source("先不学了", day), reason: "想改学音乐" }, day)?.status, "abandoned");
});

test("牵挂注明涉及对象，回查单列真实发言者和晚于句首的更正，均不得暴露编号", t => {
  const { roleId, service, source, proposal, audience } = setup(t);
  const text = "明天我带合唱谱。" + "🎼".repeat(140) + "说错了，只答应帮你询问谱子。";
  const thread = service.propose({ ...proposal, subjectIds: [roleId, "player"], sourceEvidenceIds: [source(text)] }, start)!;
  const hint = service.describe(thread);
  assert.deepEqual(JSON.parse(hint).涉及, ["本人", "用户"]);
  const history = service.recallPromise("约好的合唱谱呢", audience, day)!;
  assert.match(history, /用户原话.*我带合唱谱.*［中段省略］.*说错了/u);
  assert.doesNotMatch(history, /[\uD800-\uDFFF]/u);
  assert.ok(![roleId, thread.threadId, ...thread.sourceEvidenceIds].some(id => (history + hint).includes(id)));
});

test("第三幕原话不能复核、检索或核销现实承诺", t => {
  const { db, service, proposal, source, audience } = setup(t);
  const real = service.propose(proposal, start)!;
  const evidenceId = source("合唱谱我已经带来了。", day);
  db.prepare("UPDATE experience_references SET story_time='第三幕' WHERE evidence_id=?").run(evidenceId);
  const story = { ...audience, storyTime: "第三幕" };
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: [...proposal.sourceEvidenceIds, evidenceId] }, day), undefined);
  assert.deepEqual(service.review("合唱谱", day, null, [evidenceId]), []);
  assert.equal(service.review("合唱谱", day, null, proposal.sourceEvidenceIds).length, 1);
  assert.equal(service.change({ threadId: real.threadId, expectedRevision: real.revision, status: "resolved",
    evidenceId, reason: "剧情中带来了谱子" }, day), undefined);
  assert.deepEqual(service.project(story, day, "合唱谱", false), []);
  assert.equal(service.history(real.threadId, story), undefined);
  assert.equal(service.recallPromise("说好的合唱谱", story, day), undefined);
  assert.match(service.recallPromise("说好的合唱谱", audience, later)!, /我们说好明天带合唱谱/);
});
