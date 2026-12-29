import { PreferenceAuthorityProjection } from "../../src/domain/learned-preference.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { independentSources } from "../../src/domain/learned-preference.js";
import { LearnedPreferenceStore } from "../../src/storage/memory/learned-preference-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { interactionMessage, teaEvidence } from "../fixtures/interaction-evidence.js";

const now = "2026-11-04T00:00:00.000Z", later = "2026-11-05T00:00:00.000Z";
function setup(t: TestContext) {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const roleId = randomUUID(), { db } = business;
  const { window: { windowId } } = business.createRoleRecord({ roleId, displayName: "旅人", definitionText: "旅人", definitionPayload: {}, initialState: {} });
  return {
    business, db, roleId, windowId, proposal: teaEvidence(business, roleId, windowId),
    service: new LearnedPreferenceService(db, roleId), store: new LearnedPreferenceStore(db, roleId),
    audience: directAudience(roleId, windowId, "scene")
  };
}

test("原话重复十次只有一个候选依据，衍生物、无关原话、错误主体和单次幻觉不能补齐三条", t => {
  const { service, proposal, db, roleId } = setup(t);
  const [one, two, three] = proposal.sourceEvidenceIds;
  const first = { ...proposal, sourceEvidenceIds: [one!, one!] };
  for (let i = 0; i < 10; i++) assert.equal(service.propose(first, now)?.status, "candidate");
  assert.equal(db.prepare("SELECT count(*) FROM learned_preference_sources").pluck().get(), 1);
  assert.equal(service.list().length, 0);
  const memory = new MemoryStore(db);
  const event = memory.createEvent({
    roleId, title: "饮品", summary: "红茶", subjectiveExperience: "", occurredAtStart: now,
    occurredAtEnd: null, experienceDate: now.slice(0, 10), tags: {}, evidenceIds: [one!], currentRound: 1, now
  });
  const { summary } = memory.refineEvent({ roleId, events: [{ eventId: event.eventId, expectedVersion: 1 }], summary: "红茶", now });
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: [one!, event.eventId, summary.summaryId] }, now), undefined);
  assert.equal(service.propose({ ...proposal, canonicalKey: "饮品:牛奶", description: "偏爱牛奶" }, now), undefined);
  assert.equal(service.propose({ ...proposal, subjectId: "self" }, now), undefined);
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: [two!] }, now)?.status, "candidate");
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: [three!] }, now)?.status, "active");
  assert.equal(service.list()[0]?.sources.length, 3);
});

test("三个问题或中性提及不能凭模型归纳成偏好，有反向原话时立刻撤下有效偏好", t => {
  const { business, roleId, windowId, service, proposal } = setup(t);
  const ids = ["你喜欢红茶吗？", "桌上有红茶。", "听说她偏爱红茶。"].map((text, i) =>
    interactionMessage(business, roleId, windowId, text, "2026-11-0" + (i + 1) + "T10:00:00.000Z"));
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: ids }, now), undefined);
  assert.equal(service.propose(proposal, now)?.status, "active");
  const reversal = interactionMessage(business, roleId, windowId, "我不想喝红茶了。", later);
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: [reversal] }, later)?.status, "candidate");
  assert.deepEqual(service.list(), []);
});

test("同日同事件不达标，独立三次相处可达标；三权、有效原件与反证限制投影", t => {
  const { business, roleId, windowId, service, proposal, audience, db, store } = setup(t);
  const ids = [1, 2, 3].map(i => interactionMessage(business, roleId, windowId, "偏爱红茶" + i, now));
  assert.equal(service.propose({ ...proposal, sourceEvidenceIds: ids }, now)?.status, "candidate");
  const rows = ids.map(id => ({
    sourceId: id, evidenceId: id, content: "红茶", actorId: "player", occurredAt: now,
    localDate: now.slice(0, 10), scopeKey: "direct", eventId: randomUUID()
  }));
  assert.ok(independentSources(rows));
  assert.ok(!independentSources(rows.map(row => ({ ...row, eventId: "same" }))));
  const active = service.propose(proposal, now)!;
  assert.equal(service.list(audience).length, 1);
  assert.equal(service.list({ ...audience, recipientIds: ["陌生人"] }).length, 0);
  const invalid = new MemoryInvalidationService(db, roleId);
  invalid.revoke(ids[0]!, "withdrawn", later);
  assert.equal(service.list(audience).length, 0);
  assert.ok(invalid.drain(later) > 0);
  assert.equal(store.get(active.preferenceId)?.status, "candidate");
});

test("锁定项撤回原件后不向模型或管理列表披露旧文案，仍可按原修订删除", t => {
  const { service, proposal, audience, db, roleId } = setup(t);
  const item = service.propose(proposal, now)!;
  const locked = service.manage(item.preferenceId, item.revision, "lock", now);
  const invalidation = new MemoryInvalidationService(db, roleId);
  for (const id of proposal.sourceEvidenceIds) invalidation.revoke(id, "withdrawn", later);
  invalidation.drain(later);
  assert.deepEqual(service.list(audience), []);
  const [view] = service.list();
  assert.equal(view?.revision, locked.revision);
  assert.equal(view?.effective, false);
  assert.deepEqual(view?.sources, []);
  assert.doesNotMatch(JSON.stringify(view), /红茶/);
  assert.equal(service.manage(item.preferenceId, locked.revision, "delete", later).status, "deleted");
});

test("角色饮食不会否决用户偏好，单方原话不证明双方都喜欢，锁定仍保留", t => {
  const { business, roleId, windowId, service, proposal, store, audience } = setup(t);
  const item = service.propose(proposal, now)!;
  const shared = service.propose({ ...proposal, subjectId: "shared" }, now)!;
  assert.equal(shared.status,"candidate");
  assert.throws(()=>service.manage(shared.preferenceId,shared.revision,"lock",now));
  const locked=service.manage(item.preferenceId,item.revision,"lock",now);
  const before = business.getRole(roleId);
  const text = "旅人从不喝红茶。";
  business.updateDefinition({ roleId, definitionText:text, expectedRevision:before.definitionRevision });
  assert.equal(store.get(item.preferenceId)?.revision,locked.revision);
  assert.equal(service.list(audience)[0]?.effective,true);
  assert.equal(business.getRole(roleId).definition.text,text);
  assert.equal(business.getRole(roleId).definitionRevision,before.definitionRevision+1);
  service.manage(item.preferenceId,locked.revision,"unlock",now);
  const reversal=interactionMessage(business,roleId,windowId,"我不喜欢红茶",later);
  assert.equal(service.propose({...proposal,sourceEvidenceIds:[reversal]},later)?.status,"candidate");
});

test("锁定阻断后台写，删除在同一事务回滚；换文案、规范化键、相同指纹、晚到整理均不得复活", async t => {
  const { service, db, roleId, store, proposal, business, windowId } = setup(t);
  const memory = new MemoryService(new MemoryStore(db), {
    async form() {
      service.manage(active.preferenceId, unlocked.revision, "delete", now);
      return { operations: [], learnedPreferences: [{ ...proposal, description: "碰面总爱选红茶" }] };
    }
  }, { now: () => new Date(later) });
  const active = service.propose(proposal, now)!;
  const locked = service.manage(active.preferenceId, active.revision, "lock", now);
  const extra = interactionMessage(business, roleId, windowId, "再来一杯红茶", now);
  service.propose({ ...proposal, description: "换成红茶", sourceEvidenceIds: [extra] }, now);
  assert.equal(store.get(active.preferenceId)?.description, proposal.description);
  assert.equal(store.get(active.preferenceId)?.revision, locked.revision);
  assert.equal(store.get(active.preferenceId)?.sourceEvidenceIds.length, 3);
  const unlocked = service.manage(active.preferenceId, locked.revision, "unlock", now);
  db.exec("CREATE TRIGGER fail_suppress BEFORE INSERT ON preference_suppressions BEGIN SELECT raise(ABORT,'fault'); END");
  assert.throws(() => service.manage(active.preferenceId, unlocked.revision, "delete", now), /fault/);
  assert.equal(store.get(active.preferenceId)?.status, "active");
  assert.equal(store.get(active.preferenceId)?.revision, unlocked.revision);
  db.exec("DROP TRIGGER fail_suppress");
  memory.enqueueManual(roleId);
  assert.equal((await memory.runBatch(roleId, { includeAllPending: true })).status, "completed");
  assert.equal(store.get(active.preferenceId)?.revision, unlocked.revision + 1);
  assert.equal(store.get(active.preferenceId)?.status, "deleted");
  assert.equal(db.prepare("SELECT count(*) FROM preference_suppressions").pluck().get(), 1);
  assert.equal(service.propose({ ...proposal, subjectId: " USER ", canonicalKey: " 饮 品：红 茶 ", description: "还是爱红茶", sourceEvidenceIds: [extra] }, later), undefined);
  assert.equal(service.propose({ ...proposal, canonicalKey: "口味:红茶", sourceEvidenceIds: [...proposal.sourceEvidenceIds].reverse() }, later), undefined);
  assert.deepEqual(service.list(), []);
  assert.equal(service.propose({ ...proposal, subjectId: "shared" }, later)?.status, "candidate");
});

test("后台候选只能用本次提交的原件，越界偏好回滚，同批合法关注线保留", async t => {
  const { roleId, db, proposal } = setup(t);
  const memory = new MemoryService(new MemoryStore(db), {
    async form() {
      return {
        operations: [], characterThreads: [{
          kind: "open_loop", subjectIds: ["player"], description: "下次一起喝红茶",
          sourceEvidenceIds: proposal.sourceEvidenceIds, salience: 0.8
        }], learnedPreferences: [{ ...proposal, sourceEvidenceIds: [randomUUID()] }]
      };
    }
  });
  memory.enqueueManual(roleId);
  const batch=await memory.runBatch(roleId, { includeAllPending: true });
  assert.equal(batch.status,"partial");
  assert.equal(batch.issues?.[0]?.path,"learnedPreferences.0");
  assert.equal(db.prepare("SELECT count(*) FROM learned_preferences").pluck().get(),0);
  assert.equal(db.prepare("SELECT count(*) FROM character_threads").pluck().get(),1);
});

test("过敏、忌口、禁忌与不能碰只否决本人正向偏好", () => {
  const p = { roleId: "r", subjectId: "r", canonicalKey: "饮食:花生", description: "喜欢花生" };
  for (const text of ["我对花生过敏", "我忌口花生", "花生是我的禁忌", "我不能碰花生"]) {
    const card = new PreferenceAuthorityProjection(text, {});
    assert.equal(card.veto(p), true, text);
    assert.equal(card.veto({ ...p, description: "不吃花生" }), false);
    assert.equal(card.veto({ ...p, subjectId: "player" }), false);
  }
  assert.equal(new PreferenceAuthorityProjection("朋友对花生过敏", {}).veto(p), false);
});
