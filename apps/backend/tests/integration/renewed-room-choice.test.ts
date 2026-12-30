import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { privateOutputGuard } from "../../src/application/conversation/room-private-judgement.js";
import { freezeAudience } from "../../src/domain/room-audience.js";
import type { RoomState, RoomTurn } from "../../src/domain/room-turn.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";

function roomTest(t: TestContext) {
  const seats = ["安乔", "若庭"].map((name, i) => ({ name, roleId: "ab"[i]!, present: true, assetId: null }));
  const state: RoomState = { seats, ready: false, version: 0, used: 0, pending: null, presented: null, waitReason: null };
  const room = new RoomStore(":memory:", { roomId: randomUUID(), name: "闲聊", createdAt: "2032-04-01T00:00:00Z",
    metadataRevision: 0, directorModelName: null, directorResourceId: null }, state);
  t.after(() => room.db.close());
  const ids = ["a","b"];
  function post(text: string, day: number, who = "", to = "") {
    const id = randomUUID();
    const turn: RoomTurn = { turnId: id, revision: 1, seq: 0, name: who || "玩家", kind: who ? "role" : "user",
      trigger: who ? "director" : "user", assetId: null, speakerRoleId: who || null, witnesses: ids, status: "completed",
      segments: [{ text, kind: "speech", segmentId: id + "/1/0", startOffset: 0, endOffset: text.length }],
      content: text, channel: "scene", createdAt: new Date(Date.UTC(2032,3,day,4)).toISOString(), sealed: false,
      ...(to && { addressedTo: [to] }), deliveryPending: false, audienceSnapshot: freezeAudience(state, "scene", seats) };
    room.insert(turn);
  }
  const guard = () => privateOutputGuard(room.personalHistory("a", 100), room.publicHistory("a", ids, 100),
    ref => room.personalEarlierLine("a", 100, ref));
  return { post, guard };
}

test("旧行程取消后，当事人直接提出同一时刻的新行程，只能答应眼前这一件", t => {
  const { post, guard } = roomTest(t);
  post("周五说好五点集合去布展。", 1);
  post("五点的安排取消。", 2);
  assert.equal(guard()("那就五点集合去布展。"), false);
  post("下周要不要一起五点出发去茶山？", 29, "", "a");
  const answer = guard();
  assert.equal(answer("那就五点出发。"), true);
  assert.equal(answer("还是按原计划五点去布展。"), false);
  assert.equal(answer("就定在五点去修车。"), false);
  assert.equal(answer("看天色吧，我还想再等等。"), true);
});

test("同一个钟点不能把向别人发出的邀约拿来恢复已撤销的安排", t => {
  const { post, guard } = roomTest(t);
  post("说好十点碰面清点。", 4);
  post("十点碰面的事作废。", 6);
  post("若庭，咱们明早十点碰面吧。", 8, "", "b");
  assert.equal(guard()("我去，十点碰面。"), false);
  assert.equal(guard()("你们是在约十点碰面吗？"), true);
});

test("重新相约的钟点和碰头方式相同也不能把已取消的目的地偷换回来", t => {
  const { post, guard } = roomTest(t);
  post("说好六点集合去水库。", 3);
  post("六点那趟取消了。", 7);
  post("要不要一起六点集合去码头？", 20, "", "a");
  const answer = guard();
  assert.equal(answer("好，六点集合去水库。"), false);
  assert.equal(answer("行，六点集合去码头。"), true);
  assert.equal(answer("就六点集合。"), true);
  assert.equal(answer("我要先问问家里。"), true);
});

test("拒绝前一次邀约后，另一天同点的新邀请可以经真实群聊发表，不继承旧决定", async t => {
  const responses = ["我不参加。", "行，明天七点在公园见面。"];
  const f = createRoomFixture({ async *stream() {
    yield { type: "text_delta", text: responses.shift()! };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms } = f.app.services;
  const id = rooms.create("换班以后", [f.roleId]).roomId;
  const room = rooms.mobileStore(id);
  const ask = async (text: string) => {
    const last = room.latest()?.seq ?? 0;
    rooms.submit(id, randomUUID(), text);
    for (let n = 0; n < 360; n++) {
      const current = room.latest();
      if (current && current.seq > last && current.kind === "role" && current.status !== "generating") return current;
      await delay(10);
    }
    assert.fail("没有等到角色完成发言");
  };
  const first = await ask("阿澄，今晚七点一起去爬山吗？");
  assert.equal(first.status, "completed");
  rooms.end(id, randomUUID());
  const second = await ask("阿澄，明天七点一起去公园吧。");
  assert.equal(second.status, "completed");
  assert.equal(second.content, "行，明天七点在公园见面。");
  const facts = room.personalHistory(f.roleId, second.seq + 1).facts;
  const declined = facts.find(a => a.operation === "declined");
  const offers = facts.filter(a => a.operation === "proposed");
  assert.equal(offers.length, 2);
  assert.ok(declined && declined.factKey === offers[0]!.factKey && declined.factKey !== offers[1]!.factKey);
});

test("他人复述的一句话不会构成玩家重新邀请，主动重新问才可以改主意", t => {
  const { post, guard } = roomTest(t);
  post("明早九点一起去买木炭吧。", 3, "", "a");
  post("还是不了。", 3, "a");
  post("她说：“明早九点一起去买木炭吧。”", 4);
  assert.equal(guard()("好，九点集合去买木炭。"), false);
  post("过几天九点一起去买木炭吗？", 6, "", "a");
  const check = guard();
  assert.equal(check("好，九点见面买木炭。"), true);
  assert.equal(check("我还想再等几天。"), true);
});

test("第三方拒绝的安排不能借玩家的邀请替对方同意", t => {
  const { post, guard } = roomTest(t);
  post("两点一起去领布料吗？", 8, "a", "b");
  post("我不愿意。", 8, "b");
  post("要不要一起两点去领布料？", 10, "", "a");
  assert.equal(guard()("行，我们三个两点集合去领布料。"), false);
  assert.equal(guard()("先问问还有谁去。"), true);
});

test("旁听的角色可以接下属于自己的新邀请，旧对象拒绝过的事仍未获同意", t => {
  const { post, guard } = roomTest(t);
  post("若庭，今晚十一点一起去听夜场吧。", 1, "", "b");
  post("还是不了。", 1, "b");
  post("安乔，后天十一点一起去取瓷器吗？", 9, "", "a");
  const answer = guard();
  assert.equal(answer("我来，十一点集合取瓷器。"), true);
  assert.equal(answer("我们十一点集合去听夜场。"), false);
  assert.equal(answer("那就十一点集合。"), false);
});

test("旧群邀里的拒绝保留原对象，后来单独问起另一件事仍可自己选", t => {
  const { post, guard } = roomTest(t);
  post("各位，下午三点一起去录合唱吧。", 3);
  post("抱歉，我不参加。", 3, "b");
  post("安乔，周日三点一起去买窗帘吧。", 12, "", "a");
  const answer = guard();
  assert.equal(answer("可以，三点见面买窗帘。"), true);
  assert.equal(answer("大伙就定在三点录合唱。"), false);
  assert.equal(answer("我还没决定好。"), true);
});
