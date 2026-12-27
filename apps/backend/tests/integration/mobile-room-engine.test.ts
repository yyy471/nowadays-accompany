import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelPort, ModelRequest } from "../../src/domain/model.js";
import type { MobileRoomCommand, MobileRoomScope, RoomTurn } from "../../src/application/conversation/group-rooms.js";
import { mobileRoomVisible } from "../../src/application/conversation/room-mobile-scope.js";
import { recordRoomRequest, roomMessageRead, roomRequest } from "../../src/storage/conversation/mobile-room-data.js";
import { GatedChatModel } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

function setup(t: TestContext, model?: ModelPort) {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture(model ?? { async *stream(request) {
    wire.push(request);
    yield { type: "text_delta", text: request.system.includes("你是群聊导演") ? "{}" :
      request.system.includes("手机群聊里发") ? "群里答复627。\n晚点见。" : "桌面回复。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, secondId } = f, { rooms } = app.services;
  const cast = [roleId, secondId];
  const { roomId } = rooms.create("测试群", cast, null, "isolated", { premise: "秘密设定934" });
  const room = rooms.mobileStore(roomId);
  const scope: MobileRoomScope = { hostId: randomUUID(), deviceId: randomUUID(), chatId: randomUUID(),
    roomId, fromSequence: 1, scopeVersion: 1, action: "send" };
  rooms.setMobileAuthority(s => s.chatId === scope.chatId && s.roomId === roomId);
  const version = () => room.read().version;
  function commit(change: MobileRoomCommand, id = randomUUID(), fail = false) {
    const owner = { ...scope, action: change.kind };
    return rooms.mobileCommand(owner, change, {
      replay(store) {
        const saved = roomRequest(store, owner, id);
        return saved && (saved.turnId ?? id);
      },
      record(store, sent) {
        assert.ok(store.db.inTransaction);
        recordRoomRequest(store, owner, id, "hash", sent?.turnId);
        if (fail) throw new Error("ROLLBACK");
        return sent?.turnId ?? id;
      },
    });
  }
  async function settled(status: RoomTurn["status"] = "completed") {
    for (let i = 0; i < 250; ++i) {
      const turn = room.latest();
      if (turn?.kind === "role" && turn.status === status && !cast.some(id => rooms.isRunning(id))) return turn;
      await delay(15);
    }
    assert.fail(`没有收到 ${status}，当前为 ${room.latest()?.status} / ${room.read().waitReason}`);
  }
  function plant(text: string, channel: "scene" | "phone", witnesses = cast) {
    const turn: RoomTurn = {
      turnId: randomUUID(), revision: 1, seq: 0, name: "我", kind: "user", trigger: "user", speakerRoleId: null,
      content: text, channel, witnesses, createdAt: new Date().toISOString(), status: "completed",
      assetId: null, sealed: true, deliveryPending: false, segments: [],
    };
    room.insert(turn);
    return turn;
  }
  return { ...f, wire, rooms, room, roomId, cast, scope, version, commit, settled, plant };
}

const ref = ({ turnId, revision }: RoomTurn) => ({ turnId, revision });

test("手机原文、引用、角色回复限于本授权手机群，桌面安全回看且不回流到角色工具与记忆", async t => {
  const { cast, roomId, rooms, room, scope, version, commit, settled, plant, wire, app, secondId } = setup(t);
  plant("过早文字401", "phone");
  scope.fromSequence = 2;
  const scene = plant("现场秘闻702", "scene");
  plant("未共同见证736", "phone", [secondId]);
  const source = plant("可见原话743", "phone");
  const state = room.read();
  for (const seat of state.seats) Object.assign(seat, { summary: "私人摘要481", subtext: "心声192" });
  room.save(state);
  const oldVersion = version(), id = randomUUID();
  const change = { kind: "send", text: "@晓枫 手机原话510（我心想：原文发送）", expectedVersion: oldVersion,
    mentions: [secondId], replyTo: ref(source) } as const;
  assert.throws(() => commit({ ...change, replyTo: ref(scene) }), { code: "MOBILE_ROOM_CHANGED" });
  assert.throws(() => commit({ ...change, mentions: [cast[0]!] }), { code: "MOBILE_INVALID_REQUEST" });
  assert.throws(() => commit(change, id, true), /ROLLBACK/);
  assert.equal(room.latest()!.turnId, source.turnId);
  assert.equal(version(), oldVersion);
  const sent = commit(change, id);
  assert.equal(commit(change, id), sent);
  const answer = await settled();
  assert.equal(answer.replyToTurnId, sent);
  assert.equal(answer.speakerRoleId, secondId);
  assert.equal(room.find(sent)!.replyToTurnId, source.turnId);
  assert.deepEqual(room.find(sent)!.addressedTo, [secondId]);
  assert.equal(wire.length, 1);
  assert.deepEqual(wire[0]!.tools, []);
  assert.match(wire[0]!.system, /你是晓枫/);
  assert.match(JSON.stringify(wire), /可见原话743/);
  assert.match(JSON.stringify(wire), /手机原话510（我心想：原文发送）/);
  assert.doesNotMatch(JSON.stringify(wire), /过早文字401|现场秘闻702|未共同见证736|秘密设定934|私人摘要481|心声192/);
  for (const id of [scope.hostId, scope.deviceId, scope.chatId, roomId, ...cast])
    assert.equal(JSON.stringify(wire).includes(id), false);
  assert.equal(mobileRoomVisible(answer, scope, cast), true);
  assert.equal(mobileRoomVisible(answer, { ...scope, scopeVersion: 2 }, cast), true);
  assert.equal(mobileRoomVisible(answer, scope, []), false);
  assert.equal(mobileRoomVisible(answer, scope, [...cast, "new-seat"]), false);
  for (const field of ["hostId", "deviceId", "chatId", "roomId", "fromSequence"])
    assert.equal(mobileRoomVisible(answer, { ...scope, [field]: "other" }, cast), false);
  rooms.end(roomId, randomUUID());
  assert.doesNotMatch(JSON.stringify(rooms.view(roomId)), /mobileWitnesses|deviceId|chatId|scopeVersion/);
  for (const actor of cast) {
    assert.equal(room.actorHistory(actor, answer.seq + 1).some(turn => turn.mobile), false);
    app.roleAccess.withStore(actor, ({ business: { db } }) => {
      assert.equal(db.prepare("SELECT count(*) FROM group_turn_mirrors WHERE turnId IN (?,?)").pluck()
        .get(sent, answer.turnId), 0);
    });
  }
  wire.length = 0;
  rooms.submit(roomId, randomUUID(), "说说接下来的安排。", "scene");
  await settled();
  assert.ok(wire.length > 0);
  assert.doesNotMatch(JSON.stringify(wire), /手机原话510|群里答复627/);
});

test("点名、末段确认和继续只推进一次，过期版本拒绝，桌面确认也沿用受限来源", async t => {
  const { roleId, secondId, roomId, rooms, room, scope, version, commit, settled, wire } = setup(t);
  const change = { kind: "nominate", roleId: secondId, expectedVersion: version(), expected: null } as const;
  const id = randomUUID();
  commit(change, id);
  const first = await settled();
  assert.equal(first.speakerRoleId, secondId);
  assert.equal(commit(change, id), id);
  assert.equal(wire.length, 1);
  assert.throws(() => commit(change), { code: "MOBILE_ROOM_CHANGED" });
  const next = { ...scope, scopeVersion: 2, action: "continue" } as const;
  const v = version(), segment = first.segments.at(-1)!.segmentId;
  const confirm = (last: string) => rooms.mobilePresented(next, first.turnId, first.revision, last, v);
  assert.throws(() => confirm("not-final"), { code: "MOBILE_ROOM_CHANGED" });
  assert.equal(confirm(segment), true);
  assert.equal(confirm(segment), false);
  rooms.presented(roomId, first.turnId, first.revision, segment);
  const second = await settled();
  assert.equal(second.speakerRoleId, roleId);
  assert.equal(wire.length, 2);
  rooms.presented(roomId, second.turnId, second.revision, second.segments.at(-1)!.segmentId);
  assert.equal(room.read().waitReason, "PLAYER");
  assert.throws(() => commit({ kind: "continue", expectedVersion: version(), expected: ref(first) }),
    { code: "MOBILE_ROOM_CHANGED" });
  commit({ kind: "continue", expectedVersion: version(), expected: ref(second) });
  const third = await settled();
  assert.equal(third.speakerRoleId, secondId);
  assert.equal(wire.length, 3);
  assert.ok(room.recent().every(t => t.kind === "role" && t.channel === "phone" && t.mobile));
  assert.ok(wire.every(req => !req.tools?.length && req.system.includes("手机群聊里发")));
});

test("桌面发言运行时手机不能插入，手机派发后撤权丢弃迟到结果且重演不降级", { timeout: 15000 }, async t => {
  const model = new GatedChatModel();
  const { roleId, app, roomId, rooms, room, scope, version, commit, settled } = setup(t, model);
  const busy = t.mock.method(app.conversation, "isRunning", () => true);
  rooms.submit(roomId, randomUUID(), "@阿澄 桌面正在调度", "scene");
  assert.throws(() => commit({ kind: "send", text: "不要中断现场", expectedVersion: version() }), { code: "MOBILE_ROOM_BUSY" });
  rooms.end(roomId, randomUUID());
  rooms.input(roomId, "desktop", false);
  commit({ kind: "nominate", roleId, expected: null, expectedVersion: version() });
  assert.equal(room.read().waitReason, "ROLE_BUSY");
  rooms.setMobileAuthority(() => false);
  busy.mock.restore();
  rooms.input(roomId, "desktop", false);
  assert.equal(room.read().waitReason, "INTERRUPTED");
  assert.equal(model.requests.length, 0);
  rooms.setMobileAuthority(s => s.deviceId === scope.deviceId);
  try {
    commit({ kind: "send", text: "现在发", expectedVersion: version() });
    await model.started.promise;
    rooms.setMobileAuthority(() => false);
  } finally { model.release.resolve(); }
  const interrupted = await settled("interrupted");
  assert.equal(interrupted.content, "");
  assert.equal(interrupted.segments.length, 0);
  assert.throws(() => rooms.revise(roomId, randomUUID(), interrupted.turnId, 1, "regenerate"), { code: "ROOM_STATE_CHANGED" });
  assert.equal(model.requests.length, 1);
});

test("重启时断电的手机生成和未领取的点名均停在原房间，不恢复普通执行", async t => {
  const { app, rooms, roomId, room, cast, roleId, scope, version, commit, settled, model, wire } = setup(t);
  commit({ kind: "send", text: "重启前", expectedVersion: version() });
  const first = await settled();
  room.update({ ...first, status: "generating", content: "", segments: [] });
  const waiting = rooms.create("等候点名", cast).roomId;
  const other = rooms.mobileStore(waiting);
  other.save({ ...other.read(), channel: "phone", ready: true, pending: roleId, waitReason: "ROLE_BUSY",
    mobile: { ...scope, roomId: waiting, action: "nominate" } });
  await app.close();
  const reopened = createBackendApp(app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => model });
  try {
    const restored = reopened.services.rooms;
    restored.setMobileAuthority(() => true);
    restored.input(roomId, "desktop", false);
    restored.input(waiting, "desktop", false);
    assert.equal(restored.view(roomId).turns.at(-1)?.status, "interrupted");
    assert.equal(restored.view(waiting).waitReason, "INTERRUPTED");
    assert.equal(restored.view(waiting).pending, null);
    assert.equal(wire.length, 1);
  } finally { await reopened.close(); }
});

test("意外工具帧不落半条消息，重演仍是原授权和纯文字模型", async t => {
  const requests: ModelRequest[] = [];
  const { rooms, roomId, room, roleId, commit, settled, version } = setup(t, { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: "text_delta", text: "半条未完成" };
      yield { type: "tool_call", name: "read_file", callId: "forbidden", arguments: {} };
    } else {
      yield { type: "text_delta", text: "<think>隐藏推理</think>重新发一条。" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  commit({ kind: "nominate", expected: null, roleId, expectedVersion: version() });
  const failed = await settled("failed");
  assert.equal(failed.content, "");
  assert.equal(failed.segments.length, 0);
  assert.equal(room.read().waitReason, "ACTOR_FAILED");
  rooms.revise(roomId, randomUUID(), failed.turnId, failed.revision, "regenerate");
  const success = await settled();
  assert.equal(success.turnId, failed.turnId);
  assert.equal(success.revision, failed.revision + 1);
  assert.deepEqual(success.mobile, failed.mobile);
  assert.equal(success.content, "重新发一条。");
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.tools?.length === 0));
});

test("等待点名时换人不能改派，缺少同事务回执的原话不能触发模型", async t => {
  const { rooms, roomId, roleId, app, room, scope, commit, wire, version } = setup(t);
  const busy = t.mock.method(app.conversation, "isRunning", () => true);
  commit({ kind: "nominate", expected: null, roleId, expectedVersion: version() });
  assert.equal(room.read().waitReason, "ROLE_BUSY");
  rooms.presence(roomId, randomUUID(), roleId, false, "phone");
  busy.mock.restore();
  rooms.input(roomId, "desktop", false);
  assert.equal(room.read().waitReason, "INTERRUPTED");
  assert.equal(room.latest(), undefined);
  rooms.mobileCommand(scope, { kind: "send", expectedVersion: version(), text: "缺少来源映射的异常行" }, {
    replay: () => undefined, record: () => null,
  });
  assert.equal(room.read().ready, false);
  assert.equal(room.latest()?.kind, "user");
  assert.equal(wire.length, 0);
});

test("提及不能保留旧的短名字或猜测同名席位，桌面确认仍须有自由接话权限", async t => {
  const { rooms, roomId, roleId, secondId, room, commit, version, settled, wire } = setup(t);
  rooms.setMobileAuthority(scope => scope.action !== "continue");
  const state = room.read();
  state.seats[0]!.name = "Alice";
  state.seats[1]!.name = "AliceXu";
  room.save(state);
  const send = { kind: "send", text: "@AliceXu 你好", expectedVersion: version(), mentions: [roleId] } as const;
  assert.throws(() => commit(send), { code: "MOBILE_INVALID_REQUEST" });
  state.seats[0]!.name = "AliceXu";
  room.save(state);
  assert.throws(() => commit(send), { code: "MOBILE_INVALID_REQUEST" });
  state.seats[0]!.name = "Alice";
  room.save(state);
  commit({ ...send, mentions: [secondId] });
  const first = await settled();
  assert.equal(first.speakerRoleId, secondId);
  commit({ kind: "nominate", expectedVersion: version(), expected: ref(first), roleId });
  assert.ok(roomMessageRead(room, first));
  const second = await settled();
  assert.equal(second.speakerRoleId, roleId);
  const unread = () => {
    const item = rooms.summaries().find(value => value.roomId === roomId);
    assert.ok(item && "summary" in item);
    return item.summary.unread;
  };
  assert.equal(unread(), true);
  rooms.presented(roomId, second.turnId, second.revision, second.segments.at(-1)!.segmentId);
  assert.ok(roomMessageRead(room, second));
  assert.equal(unread(), false);
  assert.equal(room.read().ready, false);
  assert.equal(room.read().waitReason, "PLAYER");
  assert.equal(room.latest()?.turnId, second.turnId);
  assert.equal(wire.length, 2);
});
