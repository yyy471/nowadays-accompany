import assert from "node:assert/strict";
import test from "node:test";
import { roomInteractionSignals } from "../../src/application/conversation/room-interactions.js";
import { fastDecision, speakerEligibility } from "../../src/application/conversation/room-speaker-funnel.js";
import { speakerActivity, type OpenInteraction } from "../../src/domain/room-interaction.js";
import { projectRoomHistory } from "../../src/application/conversation/room-actor.js";
import { localDecision, rankSpeakers } from "../../src/domain/room-speaker.js";
import type { RoomSeat, RoomState, RoomTurn } from "../../src/domain/room-turn.js";

const cast = ["阿澄", "晓枫", "青山", "远海"].map((name, index) => ({ name, roleId: String(index) }));
const ids = cast.map(seat => seat.roleId);
const seats: RoomSeat[] = cast.map(seat => ({ ...seat, present: true, assetId: null }));
const state: RoomState = { seats, used: 0, pending: null, presented: null, ready: true, version: 1, waitReason: null };

function turn(seq: number, content: string, speakerRoleId: string | null = null): RoomTurn {
  return { seq, content, speakerRoleId, turnId: String(seq), revision: 1, kind: speakerRoleId ? "role" : "user",
    name: "发言人", trigger: speakerRoleId ? "director" : "user", status: "completed", witnesses: ids, sealed: false,
    deleted: false, before: { cast, present: ids, background: null }, deliveryPending: false, assetId: null,
    segments: [{ segmentId: "s", text: content, kind: "speech" }], createdAt: "2026-12-17" };
}

test("同一玩家棒分句识别四类短期关系，拒绝不变成新问题，转述与旁白不派单", () => {
  const source = turn(1, "阿澄，几点结束？晓枫，要不要一起去？青山，我不同意。远海，你先说。");
  assert.deepEqual(roomInteractionSignals(source).requests, [
    { kind: "question", targetId: "0" }, { kind: "invitation", targetId: "1" },
    { kind: "disagreement", targetId: "2" }, { kind: "handoff", targetId: "3" },
  ]);
  const actor = turn(2, "我不想回答。", "0");
  actor.segments.push({ segmentId: "npc", text: "晓枫，你呢？", otherSpeaker: "路人" },
    { segmentId: "stage", kind: "narration", text: "青山，你呢？" });
  assert.deepEqual(roomInteractionSignals(actor), { requests: [], declined: true });
  assert.deepEqual(roomInteractionSignals(turn(3, "她说过“晓枫，你呢？”")).requests, []);
  assert.deepEqual(roomInteractionSignals({ ...source, status: "interrupted" }).requests, []);
  assert.deepEqual(roomInteractionSignals({ ...source, witnesses: ["1"] }).requests, [{ kind: "invitation", targetId: "1" }]);
});

test("L0 过滤静默、排除与维护席位；L1 点名和指定顺序优先，单候选开放交接仍可交给导演", () => {
  const player = turn(1, "阿澄别发言。除了晓枫以外，大家说说？");
  const select = (source: RoomTurn, used = 0) => speakerEligibility({ ...state, used }, source, source, null, seats, id => id !== "3");
  assert.deepEqual(select(player).candidates.map(seat => seat.roleId), ["2"]);
  const reply = turn(2, "回复晓枫：你觉得呢？");
  assert.equal(select(reply).manual, true);
  assert.deepEqual(fastDecision(select(reply).requested, reply, [], reply, 0),
    { kind: "speak", roleId: "1", replyToTurnId: "2", addressedTo: ["player"] });
  const order = turn(3, "晓枫先说，阿澄接着说。");
  assert.equal(select(order).requested, "1");
  assert.equal(select(order, 1).requested, "0");
  assert.deepEqual(select(order, 2).candidates, []);
  const actor = turn(4, "到你了。", "0");
  const ranked = () => rankSpeakers(["1"], ids, [actor], [], new Map());
  assert.equal(fastDecision(undefined, undefined, ranked(), actor, 1), undefined);
  actor.addressedTo = ["1"];
  assert.deepEqual(fastDecision(undefined, undefined, ranked(), actor, 1), { kind: "speak", roleId: "1" });
});

test("L2 只计共同见证、来源修订吻合的本人责任，明确交棒胜过活跃度和连发惩罚", () => {
  const history = [turn(1, "一", "0"), turn(2, "二", "1"), turn(3, "三", "1"), turn(4, "四", "1")];
  const active = speakerActivity("1", history);
  assert.deepEqual(active, { roleId: "1", activityBand: "active", lastSpokeSequence: 4, recentTurnsCount: 3, consecutiveTurns: 3 });
  assert.equal(speakerActivity("2", history).activityBand, "quiet");
  const activity = new Map([["1", active]]);
  history.push(turn(5, "晓枫，你来答。", "0"));
  const interaction: OpenInteraction = { interactionId: "one", roomId: "r", sourceTurnId: "5", sourceRevision: 1,
    createdAtSequence: 5, expiresAfterSequence: 13, initiatorId: "0", targetIds: ["1"], witnessIds: ids, kind: "handoff", status: "open" };
  const ranked = rankSpeakers(["2", "3", "1"], ids, history, [interaction, { ...interaction, sourceRevision: 2 },
    { ...interaction, witnessIds: ["1", "0"] }, { ...interaction, status: "expired" }], activity);
  assert.equal(ranked[0]?.roleId, "1");
  assert.equal(ranked[0]?.recentSpeakingShare, 3 / 5);
  assert.equal(ranked[0]?.openInteractionCount, 1);
  assert.equal(ranked[0]?.handoff, true);
  assert.deepEqual(localDecision(ranked, true), { kind: "speak", roleId: "1", replyToTurnId: "5" });
  const hidden = history.map(item => ({ ...item, witnesses: ["0", "1"] }));
  assert.deepEqual(rankSpeakers(ids, ids, hidden, [interaction], activity), rankSpeakers(ids, ids, [], [], new Map()));
});

test("同话题的公开往来可影响排序，不能抢走点名、打破沉默或通过旁白与缺席内容加权", () => {
  const prior = { ...turn(1, "“我会修那座灯塔。”", "2"), addressedTo: ["0"] };
  const other = turn(2, "“我去买船票。”", "1");
  other.segments.push({ segmentId: "npc", text: "先去看看灯塔。", otherSpeaker: "船长" });
  const latest = turn(3, "“灯塔的事有进展吗？”", "0");
  const rank = (first = prior, last = latest) => rankSpeakers(["1", "2"], ids, [first, other, last], [], new Map());
  assert.equal(rank()[0]?.roleId, "2");
  assert.equal(rank()[0]?.topicLink, "exchanged");
  assert.equal(rank()[1]?.topicLink, undefined);
  assert.equal(rank({ ...prior, addressedTo: [] })[0]?.topicLink, "spoke");
  assert.equal(localDecision(rank(), true).kind, "yield");
  assert.equal(rank(prior, { ...latest, addressedTo: ["1"] })[0]?.roleId, "1");
  for (const first of [{ ...prior, witnesses: ["0", "2"] }, { ...prior, deleted: true },
    { ...prior, segments: [{ segmentId: "n", text: prior.content, kind: "narration" as const }] }]) {
    assert.ok(rank(first).every(seat => !seat.topicLink));
  }
  assert.ok(rank(prior, turn(4, "“现在几点了？”", "0")).every(seat => !seat.topicLink));
});

test("P1-5 群聊成员重入场导致摘要隐藏时，回填全体共同见证的合法历史而非清空", () => {
  const mkTurn = (seq: number, witnesses: string[], content: string): RoomTurn => ({
    ...turn(seq, content, seq % 2 === 1 ? undefined : "A"),
    witnesses,
    before: { background: null, present: witnesses, cast: witnesses.map(id => ({ roleId: id, name: id })) },
  });
  const history = [
    ...Array.from({ length: 5 }, (_, i) => mkTurn(i + 1, ["A", "B", "C"], `共同经历${i + 1}`)),
    ...Array.from({ length: 5 }, (_, i) => mkTurn(i + 6, ["A", "B"], `私密经历${i + 6}`)),
  ];
  const currentTurn: RoomTurn = {
    ...mkTurn(11, ["A", "B", "C"], ""),
    kind: "role", speakerRoleId: "A", status: "generating",
  };
  const projected = projectRoomHistory({
    roomId: "r1", name: "测试房",
    seat: {
      roleId: "A", name: "甲", present: true, assetId: null,
      summary: "仅A和B在场时的摘要", summarizedThrough: 8, summaryWitnessIds: ["A", "B"],
    },
    turn: currentTurn, history, signal: new AbortController().signal,
    publication: { onDelta() {}, onSegment() {}, onDirective() {} } as never,
    releaseSlot() {}, async reclaimSlot() {},
  }, 20);
  // 摘要对 C 不可见时，应回填 A/B/C 共同见证的 1..5 棒，同时依然隔离 6..10 棒私密历史。
  assert.equal(projected.committed.length, 5);
  assert.ok(projected.committed.every(m => typeof m.content === "string" && m.content.includes("共同经历")));
  assert.ok(projected.committed.every(m => typeof m.content === "string" && !m.content.includes("私密经历")));
});
