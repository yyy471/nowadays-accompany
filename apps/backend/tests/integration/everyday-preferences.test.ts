import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LearnedPreferenceStore } from "../../src/storage/memory/learned-preference-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";

function setup(t: TestContext) {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const { db } = business, roleId = randomUUID();
  const { window: { windowId } } = business.createRoleRecord({
    roleId, displayName: "遥", definitionText: "遥", definitionPayload: {}, initialState: {},
  });
  const service = new LearnedPreferenceService(db, roleId);
  const audience = directAudience(roleId, windowId, "scene");
  let day = 0;
  function talk(user: string, answer: string) {
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    const at = new Date(Date.UTC(2026, 11, ++day, 10));
    const player = interactionMessage(business, roleId, windowId, user, at.toISOString());
    db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
      .run(executionId, player);
    const now = new Date(at.getTime() + 5000).toISOString();
    const message = new ConversationStore(db, roleId).appendProactiveMessage({ windowId, content: answer, executionId, now });
    const self = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(message.messageId) as string;
    return { player, self, now, capture: () => service.capture(windowId, executionId, now) };
  }
  return { talk, audience, service, roleId, store: new LearnedPreferenceStore(db, roleId) };
}

test("替对方挑选、一起去过、兴趣消退均不证明共同爱好，保留各自的选择", t => {
  const { talk, service, audience, roleId, store } = setup(t);
  const a = talk("我还是想要看木偶戏。", "你想要看木偶戏，我却不爱。我喜欢评弹。");
  const b = talk("我一直喜欢木偶戏。", "每次我们一起去看木偶戏。我偏爱评弹。");
  const c = talk("我想要看周日的木偶戏。", "木偶戏我都快看腻了。我也爱评弹。");
  const proposal = { canonicalKey: "演出:木偶戏", description: "喜欢木偶戏", confidence: 0.85 };
  const player = [a.player, b.player, c.player], self = [a.self, b.self, c.self];
  service.propose({ ...proposal, subjectId: "player", sourceEvidenceIds: player }, c.now);
  service.propose({ subjectId: "self", canonicalKey: "演出:评弹", description: "喜欢评弹", confidence: 0.9,
    sourceEvidenceIds: self }, c.now);
  const sourceEvidenceIds = [...player, ...self];
  const shared = service.propose({ ...proposal, subjectId: "shared", sourceEvidenceIds }, c.now)!;
  assert.equal(shared.status, "candidate");
  assert.deepEqual(service.relevant(audience, "木偶戏").map(p => p.subjectId), ["player"]);
  assert.deepEqual(service.relevant(audience, "评弹").map(p => p.subjectId), [roleId]);

  // 模拟旧库把混合原件算作共同偏好。读回重核两方依据，不能擅自改动用户锁定的版本。
  store.saveCandidate({ ...shared, ...proposal, sourceEvidenceIds }, c.now);
  const active = store.setStatus(store.get(shared.preferenceId)!, "active", c.now);
  assert.ok(!service.list(audience).some(p => p.subjectId === "shared"));
  const locked = store.setStatus(active, "locked", c.now);
  const view = service.list().find(p => p.subjectId === "shared")!;
  assert.equal(view.revision, locked.revision);
  assert.ok(view.locked && !view.effective);
  assert.ok(!service.list(audience).some(p => p.subjectId === "shared"));
});

test("当轮与跨日区分临时选择和改口，双方重新表态后才重新成立", t => {
  const { talk, service, audience } = setup(t);
  const a = talk("我喜欢攀岩。", "我也喜欢攀岩，但不爱游泳。");
  const b = talk("我更爱攀岩。", "周六见。");
  const shared = { subjectId: "shared", canonicalKey: "运动:攀岩", description: "喜欢攀岩", confidence: 0.78,
    sourceEvidenceIds: [a.player, a.self, b.player] };
  assert.equal(service.propose(shared, b.now)?.status, "active");
  const count = (query = "攀岩馆开了吗？") => service.relevant(audience, query).length;
  assert.equal(count(), 1);
  assert.equal(count("你不喜欢攀岩了吗？"), 1);
  assert.equal(count("今天我不想去攀岩。"), 0);
  talk("今天我不想去攀岩。", "小陶说：“我不喜欢攀岩。”").capture();
  assert.equal(count(), 1);
  assert.equal(count("攀岩，我最近有点腻了。"), 0);
  const c = talk("攀岩，我最近有点腻了。", "我还是喜欢攀岩。");
  c.capture();
  service.propose(shared, c.now);
  assert.equal(count(), 0);
  const d = talk("我现在又喜欢攀岩了。", "我也喜欢攀岩。");
  d.capture();
  assert.equal(count(), 1);
  talk("周末怎么过？", "我现在不喜欢攀岩了。").capture();
  assert.equal(count(), 0);
});

test("同批整理中另一方继续选择不能抹去反证，锁定和删除仍约束迟到的整理", t => {
  const { talk, service, audience } = setup(t);
  const a = talk("我喜欢夜市。", "我也喜欢夜市。");
  const b = talk("我更爱逛夜市。", "夜市我也喜欢。");
  const shared = { subjectId: "shared", canonicalKey: "散步:夜市", description: "喜欢夜市", confidence: 0.81,
    sourceEvidenceIds: [a.player, a.self, b.player, b.self] };
  const initial = service.propose(shared, b.now)!;
  const locked = service.manage(initial.preferenceId, initial.revision, "lock", b.now);
  const c = talk("我不太喜欢夜市了。", "我还是喜欢夜市。");
  const mixed = { ...shared, sourceEvidenceIds: [c.self, c.player] };
  c.capture();
  assert.equal(service.propose(mixed, c.now)?.revision, locked.revision);
  assert.equal(service.list(audience)[0]?.locked, true);
  service.manage(initial.preferenceId, locked.revision, "unlock", c.now);
  const changed = service.propose(mixed, c.now)!;
  assert.equal(changed.status, "candidate");
  assert.deepEqual(service.list(audience), []);
  const d = talk("我又喜欢夜市了。", "我也爱夜市。");
  const renewed = service.propose({ ...shared, sourceEvidenceIds: [d.self, d.player] }, d.now)!;
  assert.equal(renewed.status, "active");
  service.manage(renewed.preferenceId, renewed.revision, "delete", d.now);
  assert.equal(service.propose(shared, d.now), undefined);
  assert.equal(service.propose({ ...shared, canonicalKey: "闲逛:夜市", sourceEvidenceIds: [...renewed.sourceEvidenceIds] }, d.now), undefined);
  assert.deepEqual(service.list(audience), []);
});

test("口味写在名称里，反对继续喝时不能继续积累为偏爱", t => {
  const { talk, service, audience } = setup(t);
  const a = talk("我喜欢无糖酸梅汤。", "我也喜欢无糖酸梅汤。");
  const b = talk("我爱喝无糖酸梅汤。", "给你留一杯。");
  const shared = { subjectId: "shared", canonicalKey: "冷饮:酸梅汤", description: "偏爱无糖酸梅汤", confidence: 0.81,
    sourceEvidenceIds: [a.player, a.self, b.player] };
  assert.equal(service.propose(shared, b.now)?.status, "active");
  const changed = "我以后不喝无糖酸梅汤了。";
  assert.deepEqual(service.relevant(audience, changed), []);
  talk(changed, "我去换杯子。").capture();
  assert.deepEqual(service.relevant(audience, "酸梅汤还有吗？"), []);
});

test("同一条原话里愿意替人挑选，不能覆盖本人对同一物品的拒绝", t => {
  const { talk, service, audience } = setup(t);
  const a = talk("我喜欢香水。", "我不喜欢香水，但我愿意替你挑香水。");
  const b = talk("我偏爱香水。", "知道了。");
  service.propose({ subjectId: "shared", canonicalKey: "礼物:香水", description: "喜欢香水", confidence: 0.96,
    sourceEvidenceIds: [a.self, a.player, b.player] }, b.now);
  assert.deepEqual(service.relevant(audience, "香水柜在几楼？"), []);
});

test("作伴或替人安排不算双方各自的选择，后来本人选了同一项则可成立", t => {
  const { talk, service, audience } = setup(t);
  const a = talk("我喜欢观鸟。", "我愿意陪你去观鸟。");
  const b = talk("我更喜欢清早观鸟。", "我想让你试试城郊的观鸟台。");
  const proposal = { subjectId: "shared", canonicalKey: "户外:观鸟", description: "喜欢观鸟", confidence: 0.8 };
  const first = service.propose({ ...proposal, sourceEvidenceIds: [a.player, a.self, b.player, b.self] }, b.now)!;
  assert.equal(first.status, "candidate");
  assert.deepEqual(service.relevant(audience, "周末去观鸟吗？"), []);
  const c = talk("你自己周日怎么打算？", "我也喜欢观鸟。明早我一个人去。");
  c.capture();
  const [active] = service.relevant(audience, "观鸟台开门了吗？");
  assert.equal(active?.subjectId, "shared");
  assert.deepEqual(new Set(active?.sourceEvidenceIds), new Set([a.player, b.player, c.self]));
});
