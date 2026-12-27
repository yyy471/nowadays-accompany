import assert from "node:assert/strict";
import test from "node:test";
import { stageEvidenceFingerprint, type MainStageScope } from "../../src/domain/stage-evidence-scope.js";
import { evaluateRoomStage, permitsSeatEvidence, type RoomStageProof } from "../../src/application/conversation/roleplay/stages/evidence-policy.js";

function proof(): RoomStageProof {
  const scope: MainStageScope = { roleId: "a", target: "main", windowId: "w", roomId: "r", currentStageId: "friends",
    stageEntryId: "entry", cardRevision: 8, policy: "allow_main_auto_apply", policyRevision: 2,
    ledgerVersion: 3, evidenceVersion: 2 };
  const rule = { ruleId: "rule-1", trigger: "玩家当面向角色表白", exclude: "排练", toStageId: "love", targetTitle: "恋人" };
  return {
    frozen: { ...scope }, current: scope, rules: [rule], ruleId: rule.ruleId, proposedStageId: "love",
    policy: { policy: scope.policy, revision: 2, updatedAt: "now" }, locked: false, consumed: false, corrections: [],
    sources: [{
      turn: { seq: 3, kind: "user", trigger: "user", turnId: "t", revision: 2, witnesses: ["a"], addressedTo: ["a"],
        speakerRoleId: null, assetId: null, name: "我", sealed: true, content: "阿澄，我当面向你表白。", segments: [],
        before: { cast: [{ name: "阿澄", roleId: "a" }], present: ["a"], background: null },
        status: "completed", deliveryPending: false, createdAt: "now" },
      ref: { evidenceId: "e", roleId: "a", sourceId: "t", sourceRevision: 2, status: "completed", witnessIds: ["a", "player"],
        actorId: "player", recipientIds: ["a"], occurredAt: "now", contentHash: "hash", scope: { kind: "room", roomId: "r", revision: 2 } },
    }],
  };
}

test("证据指纹与投递顺序、重复项无关，区分原件、内容和修订", () => {
  const a = proof().sources[0]!.ref, b = { ...a, evidenceId: "b" };
  assert.equal(stageEvidenceFingerprint([a, b]), stageEvidenceFingerprint([b, a, b]));
  for (const changed of [b, { ...a, sourceId: "different" }, { ...a, contentHash: "other" }, { ...a, sourceRevision: 3 }])
    assert.notEqual(stageEvidenceFingerprint([a]), stageEvidenceFingerprint([changed]));
});

test("策略授权与复核相互独立，缺少任一主线条件不能提交", () => {
  const p = proof();
  assert.equal(evaluateRoomStage(p), "verify");
  p.verified = true;
  assert.equal(evaluateRoomStage(p), "apply");
  p.frozen.policy = "allow_main_review";
  assert.equal(evaluateRoomStage(p), "review_required");
  assert.equal(evaluateRoomStage({ ...p, confirmed: true }), "apply");
  for (const patch of [{ policy: "isolated" as const }, { policyRevision: 1 }, { roleId: "other" }, { windowId: "x" },
    { stageEntryId: "former" }, { cardRevision: 7 }, { ledgerVersion: 1 }, { evidenceVersion: 1 }, { currentStageId: "other" }])
    assert.equal(evaluateRoomStage({ ...p, confirmed: true, frozen: { ...p.frozen, ...patch } }), "stale");
  for (const patch of [{ locked: true }, { consumed: true }, { ruleId: "missing" }, { proposedStageId: "seat" }])
    assert.equal(evaluateRoomStage({ ...p, confirmed: true, ...patch }), "stale");
});

test("不采信未封存、失效、错版、未投递、导演、转述、错人和排除项，强行批准也无效", () => {
  const p = proof();
  const { turn, ref } = p.sources[0]!;
  const verify = (source: typeof p.sources[number]) =>
    evaluateRoomStage({ ...p, verified: true, sources: [source] });
  for (const patch of [{ sealed: false }, { deleted: true }, { revision: 1 }, { status: "interrupted" as const },
    { witnesses: [] }, { addressedTo: ["b"] }, { kind: "narrator" as const }, { kind: "role" as const },
    ...["我听说他向你表白。", "我替别人向你表白。", "导演建议我向你表白。", "阿澄，我向她表白了。",
      "阿澄，阿明向你表白了。", "阿澄，我向小美表白了。", "阿澄，他当面向你表白。",
      "阿澄，排练的时候我向你表白。", "如果我向你表白呢？", "阿澄，我没向你表白。"].map(content => ({ content }))])
    assert.equal(verify({ turn: { ...turn, ...patch }, ref }), "stale", JSON.stringify(patch));
  for (const patch of [{ roleId: "b" }, { actorId: "b" }, { recipientIds: ["b"] }, { witnessIds: ["player"] },
    { sourceId: "x" }, { sourceRevision: 1 }, { status: "revoked" as const }])
    assert.equal(verify({ turn, ref: { ...ref, ...patch } }), "stale");
  assert.equal(evaluateRoomStage({ ...p, verified: true, corrections: [{ ...turn, seq: 4, content: "刚才开玩笑的，当我没说。" }] }), "stale");
  assert.equal(evaluateRoomStage({ ...p, verified: true, rules: [{ ...p.rules[0]!, trigger: "角色向玩家表白" }] }), "stale");
});

test("在场快照核实独处、公开与同名歧义，点名不等同于私下相处", () => {
  const p = proof();
  p.verified = true;
  const { turn, ref } = p.sources[0]!;
  p.rules[0]!.trigger = "玩家当众向角色表白";
  assert.equal(evaluateRoomStage(p), "stale");
  turn.before!.present.push("b");
  turn.before!.cast!.push({ name: "晓枫", roleId: "b" });
  turn.witnesses.push("b");
  ref.witnessIds = [...ref.witnessIds, "b"];
  assert.equal(evaluateRoomStage(p), "apply");
  p.rules[0]!.trigger = "玩家与角色独处时表白";
  assert.equal(evaluateRoomStage(p), "stale");
  p.rules[0]!.trigger = "玩家向角色表白";
  turn.before!.cast![1]!.name = "阿澄";
  assert.equal(evaluateRoomStage(p), "stale");
});

test("手机可以约好见面，不能抵作实际出席或身体接触，来源渠道不一致拒绝推进", () => {
  const p = proof(), rule = p.rules[0]!;
  const { turn, ref } = p.sources[0]!;
  const permits = (trigger: string) => permitsSeatEvidence({ ...rule, trigger }, turn, "a",
    { start: 0, end: turn.content.length });
  if (ref.scope.kind !== "room") assert.fail();
  ref.scope.channel = "phone";
  assert.equal(evaluateRoomStage(p), "stale");
  turn.channel = "phone";
  assert.equal(evaluateRoomStage(p), "stale");
  turn.content = "阿澄，我们约好了周六见面。";
  assert.equal(permits("玩家与角色约好下次见面时间"), true);
  for (const trigger of ["玩家和角色见面", "角色亲手递交纪念品", "约好见面后两人拥抱", "玩家与角色独处",
    "玩家当面向角色表白", "the two meet in person"]) assert.equal(permits(trigger), false, trigger);
  turn.channel = "scene";
  assert.equal(permits("玩家和角色见面"), true);
});
