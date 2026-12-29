import { mobileInteractionState } from "../../src/storage/conversation/mobile-room-interactions.js";
import { publishMobileTurn } from "../../src/application/conversation/mobile-room-cognition.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { roomInteractionSignals } from "../../src/application/conversation/room-interactions.js";
import { freezeAudience } from "../../src/domain/room-audience.js";
import { resolveInteractionParts } from "../../src/domain/room-exchange.js";
import type { RoomState, RoomTurn } from "../../src/domain/room-turn.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
const cast = ["阿澄", "晓枫", "远山"].map((name, i) => ({ name, roleId: "abc"[i]!, present: true, assetId: null }));
const abc = cast.map(s => s.roleId);
const now = "2026-12-19T00:00:00Z";
const initial: RoomState = { seats: cast, ready: false, version: 0, used: 0, pending: null, presented: null, waitReason: null };
function storage(t: TestContext) {
  const store = new RoomStore(":memory:", { name: "门口", roomId: "r", createdAt: now, metadataRevision: 0,
    directorModelName: null, directorResourceId: null }, initial);
  t.after(() => store.db.close());
  return store;
}
function line(text: string, speakerRoleId: string | null = null, ids = abc, epoch = 0, reply?: RoomTurn): RoomTurn {
  const turnId = randomUUID();
  const name = cast.find(s => s.roleId === speakerRoleId)?.name ?? "玩家";
  return { turnId, speakerRoleId, name, channel: "scene", status: "completed", content: text, seq: 0,
    trigger: speakerRoleId ? "director" : "user", assetId: null, kind: speakerRoleId ? "role" : "user",
    ...(reply && { replyToTurnId: reply.turnId, replyToRevision: reply.revision }), witnesses: ids,
    audienceSnapshot: freezeAudience({ ...initial, audienceEpoch: epoch }, "scene", ids.map(roleId => ({ roleId }))),
    before: { cast: cast.filter(s => ids.includes(s.roleId)), background: null, present: ids },
    revision: 1, sealed: false, deliveryPending: false, createdAt: now,
    segments: [{ text, kind: "speech", segmentId: turnId + "/1/0", startOffset: 0, endOffset: text.length }] };
}
function record(room: RoomStore, turn: RoomTurn) {
  room.insert(turn);
  room.interactions.record(turn, roomInteractionSignals(turn), room.recent(), now);
  return turn;
}
test("是非问允许明确短答，完整陈述必须与对应子问共享动作或对象", () => {
  const q = line("晓枫，你带伞了吗？几点出发？");
  const parts = roomInteractionSignals(q).parts;
  const answered = (text: string) => resolveInteractionParts(parts, line(text, "b", abc, 0, q), q)
    .map(result => result.part.expectedAnswerType);
  for (const text of ["带了", "没带", "是的", "不是", "有", "没有", "好", "不行", "我已经带了", "我已经把伞收好了"])
    assert.deepEqual(answered(text), ["boolean"], text);
  for (const text of ["我已经吃饭了", "我没有吃饭", "我已经出发了"]) assert.deepEqual(answered(text), [], text);
});

test("手机和桌面群聊逐问结算，到站不回答出发时间，含糊回应不清空待答项", t => {
  const room = storage(t);
  const question = "晓枫，你带伞了吗？几点出发？";
  const q = record(room, line(question));
  record(room, line("我已经吃饭了", "b", abc, 0, q));
  assert.equal(room.interactions.openFor(abc, 10).length, 2);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_interaction_resolutions").pluck().get(), 0);
  record(room, line("我八点到站。", "b", abc, 0, q));
  assert.equal(room.interactions.openFor(abc, 10).length, 2);
  const mobile = { hostId: "h", deviceId: "d", chatId: "c", roomId: "r", scopeVersion: 1,
    fromSequence: 1, audienceVersion: "v", action: "send" as const };
  const recent: RoomTurn[] = [];
  const publish = (turn: RoomTurn) => {
    const phone: RoomTurn = { ...turn, witnesses: [], mobileWitnesses: abc, mobile, channel: "phone" };
    room.insert(phone);
    publishMobileTurn(room, phone);
    recent.push(phone);
    return phone;
  };
  const source = publish(line(question));
  const count = () => mobileInteractionState(room, mobile, recent, abc).interactions.length;
  assert.equal(count(), 2);
  for (const text of ["我已经吃饭了", "我不知道。", "我八点到站。"]) {
    publish(line(text, "b", abc, 0, source));
    assert.equal(count(), 2);
  }
  publish(line("我带伞了，伞带好了。", "b", abc, 0, source));
  assert.equal(count(), 1);
  publish(line("我八点出发。", "b", abc, 0, source));
  assert.equal(count(), 0);
});

