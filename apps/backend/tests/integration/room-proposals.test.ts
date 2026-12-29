import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { roomProposalView } from "../../src/application/conversation/room-story.js";
import type { ModelRequest } from "../../src/domain/model.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

function proposal(sequence: number, title: string) {
  return { title, status: "active" as const, progress: "等待答复",
    lastStep: { step: "proposal" as const, source: "self" as const, sequence } };
}

function line(seq: number, content: string, witnesses: string[], patch: Partial<RoomTurn> = {}): RoomTurn {
  return { seq, turnId: "t" + seq, revision: 1, kind: "role", name: "甲", speakerRoleId: witnesses[0]!,
    addressedTo: [witnesses[1]!], trigger: "director", channel: "scene", status: "completed", assetId: null,
    witnesses, sealed: true, deliveryPending: false, createdAt: "2026-12-01T00:00:00Z",
    content, segments: [{ segmentId: "s" + seq, kind: "speech", text: content }], ...patch };
}

test("按提议一次补读原棒和接续窗口内的本人答复，逐条复核受话人、见证和修订", t => {
  const audience = ["a", "b", "c"];
  const store = new RoomStore(":memory:", { roomId: "r", name: "旧事", createdAt: "2026-12-01",
    metadataRevision: 0, directorResourceId: null, directorModelName: null },
  { ready: false, version: 0, presented: null, pending: null, used: 0, waitReason: null, seats: [] });
  t.after(() => store.db.close());
  const source = line(1, "要留座吗？", audience, { revision: 2 });
  const goals = [proposal(1, "留座")];
  const reply = (seq: number, content: string, patch: Partial<RoomTurn> = {}) =>
    line(seq, content, audience, { speakerRoleId: "b", name: "乙", addressedTo: ["a"],
      replyToTurnId: "t1", replyToRevision: 2, ...patch });
  store.insert(source);
  store.insert(reply(2, "过期答复", { replyToRevision: 1 }));
  store.insert(reply(3, "已撤回", { deleted: true }));
  store.insert(reply(4, "未说完", { status: "interrupted" }));
  store.insert(reply(5, "小范围答复，可以留座。", { witnesses: ["a", "b"] }));
  store.insert(reply(6, "说给另一人", { addressedTo: ["c"] }));
  store.insert(reply(7, "代演", { segments: [{ segmentId: "s7", text: "代演", otherSpeaker: "店员" }] }));
  for (let n = 8; n <= 10; n++) store.insert(line(n, "路过", audience));
  store.insert(reply(11, "先等通知。", { channel: "phone", seatSnapshot: {
    roleId: "b", name: "乙", present: true, assetId: null, subtext: "未公开的想法",
  } }));
  store.insert(line(12, "第八条共同见证", audience));
  store.insert(reply(13, "窗口以外"));
  const read = (before: number, ids = audience) => (seq: readonly number[]) => store.proposalTurns("a", before, ids, seq);
  assert.deepEqual(roomProposalView(goals, "a", [], read(11)), { goals, responses: [] });
  for (const text of ["知道了。", "你看那边的云。", "她说行。", "可能吧。"])
    assert.deepEqual(roomProposalView(goals, "a", [source, reply(2, text)]), { goals, responses: [] });
  assert.match(roomProposalView(goals, "a", [], read(11, ["a", "b"])).responses[0]!.response, /小范围答复，可以留座。/);
  const items = read(120)([1, 1, 120]);
  assert.doesNotMatch(JSON.stringify(items), /未公开的想法|小范围答复，可以留座。|过期答复|已撤回|未说完|窗口以外/);
  const result = roomProposalView(goals, "a", [], read(120));
  assert.deepEqual(result.goals, []);
  assert.match(result.responses[0]!.response, /短信.*乙.*先等通知/);
  assert.deepEqual(roomProposalView(goals, "a", items, () => assert.fail("原件已在历史中")), result);
  store.update({ ...source, witnesses: ["a", "b"] });
  assert.deepEqual(read(120)([1]), []);
  assert.deepEqual(roomProposalView(goals, "a", [], read(120)), { goals: [], responses: [] });
});

test("滚动摘要后，旧提议与答复仅供本人核对，不扩大历史窗口或泄露私有目标", async t => {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    wire.push(req);
    yield { type: "text_delta", text: "收到。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { app, roleId, secondId, windowId } = f;
  const { rooms } = app.services;
  const ids = [roleId, secondId];
  app.roleAccess.withStore(roleId, s => s.business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const info = rooms.create("旧城", ids), id = info.roomId;
  const store = new RoomStore(join(app.config.dataRoot, "rooms", id, "room.sqlite"), info);
  t.after(async () => { store.db.close(); await f.close(); });
  const goals = [proposal(1, "留座便签"), proposal(3, "寄存便签"), proposal(4, "缺席便签")];
  store.db.transaction(() => {
    store.insert(line(1, "早期提议原话", ids, { revision: 2 }));
    store.insert(line(2, "等车站通知。", ids, { channel: "phone", name: "晓枫", speakerRoleId: secondId,
      addressedTo: [roleId], replyToTurnId: "t1", replyToRevision: 2 }));
    store.insert(line(3, "另一条提议", ids));
    store.insert(line(4, "缺席时的提议", ids, { witnesses: [roleId], addressedTo: ["player"] }));
    for (let n = 5; n <= 110; n++) store.insert(line(n, "记录" + n, ids));
    const state = store.read();
    for (const seat of state.seats) Object.assign(seat, {
      summary: "先前有过交谈。", summaryWitnessIds: ids, summarizedThrough: 100,
    });
    state.seats[0]!.privateScene = { goals, notes: [], characterProfiles: [],
      relationshipAndTone: { tone: "", relationshipDynamics: "" } };
    store.save(state);
  })();
  const speak = async (name: string) => {
    rooms.submit(id, randomUUID(), "@" + name + " 接着说。", "scene");
    for (let i = 0; i < 400; i++) {
      const last = store.latest()!;
      if (last.kind === "role" && last.status === "completed") return wire.at(-1)!;
      await delay(10);
    }
    assert.fail("未收到点名答复");
  };
  const own = await speak("阿澄");
  assert.match(own.turnContext!, /留座便签.*短信.*晓枫.*等车站通知/);
  assert.match(own.turnContext!, /寄存便签（进行中/);
  assert.doesNotMatch(JSON.stringify(own), /缺席便签|缺席时的提议|早期提议原话|另一条提议/);
  assert.doesNotMatch(JSON.stringify(own.messages), /等车站通知/);
  assert.deepEqual(store.read().seats[0]!.privateScene!.goals, goals);
  const peer = await speak("晓枫");
  assert.doesNotMatch(JSON.stringify([peer, rooms.view(id)]), /便签|等车站通知|早期提议原话/);
});
