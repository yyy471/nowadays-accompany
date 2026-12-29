import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

type DirectorInput = {
  seats: { roleId: string; openInteractionCount?: number }[];
  present: { roleId: string }[];
  history: { turnId: string; content: string }[];
  remaining: number;
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("等待房间状态超时：" + check.toString());
}

function fixture(context: TestContext, decide: (input: DirectorInput, count: number) => unknown,
    replies: string[] = [], extra = 0) {
  const calls: DirectorInput[] = [], actors: string[] = [];
  const pending = deferred<void>();
  let block = false;
  const base = createRoomFixture({ async *stream(request) {
    if (request.system.includes("你是群聊导演")) {
      const input = JSON.parse(String(request.messages[0]!.content));
      calls.push(input);
      const result = decide(input, calls.length);
      if (block) await pending.promise;
      yield { type: "text_delta", text: typeof result === "string" ? result : JSON.stringify(result) };
    } else {
      actors.push(JSON.stringify([request.system, request.turnContext, request.messages]));
      yield { type: "text_delta", text: replies.shift() ?? "“听见了。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  const { app, roleId, secondId } = base;
  const { rooms, resources, activity } = app.services;
  const ids = [roleId, secondId];
  for (const name of ["远山", "小满"].slice(0, extra)) {
    const member = createLegacyRole(app, { displayName: name, definition: { text: "你是" + name } });
    resources.replaceBindings(member.roleId, [{ resourceId: resources.listBindings(roleId)[0]!.resourceId,
      modelName: "offline-chat", enabled: true, capability: "chat_model" }]);
    activity.resume(member.roleId);
    ids.push(member.roleId);
  }
  const info = rooms.create("站台", ids), id = info.roomId;
  const room = new RoomStore(join(app.config.dataRoot, "rooms", id, "room.sqlite"), info);
  const release = () => { block = false; pending.resolve(); };
  context.after(async () => { release(); room.db.close(); await base.close(); });
  const view = () => rooms.view(id);
  const send = (text: string) => rooms.submit(id, randomUUID(), text);
  const completed = async (index: number, revision = 1) => {
    await until(() => view().turns[index]?.status === "completed" && view().turns[index]?.revision === revision);
    return view().turns[index]!;
  };
  const next = () => {
    const last = view().turns.at(-1)!;
    rooms.presented(id, last.turnId, last.revision, last.segments.at(-1)!.segmentId);
  };
  return { ...base, room, rooms, view, send, completed, next, id, calls, actors, ids, release, hold: () => { block = true; } };
}

test("多目标同棒独立答复或拒绝；重演与撤回只补偿对应修订和活跃度", async context => {
  const fixtureRoom = fixture(context, input => ({ kind: "speak", roleId: input.present[0]!.roleId }),
    ["“我不想回答。”", "“九点。阿澄，要不要一起去？”", "“我拒绝。阿澄，你呢？”"]);
  const { send, view, completed, next, calls, room, rooms, id, roleId, secondId } = fixtureRoom;
  const question = send("阿澄，你带伞了吗？晓枫，几点出发？").turns[0]!;
  const statuses = (source: string) => room.db.prepare(`SELECT target_role_id AS target, source_revision AS revision,
    status FROM room_open_interactions WHERE source_turn_id=? ORDER BY source_revision,target_role_id`).all(source);
  await completed(1);
  assert.deepEqual(calls[0]?.seats.map(seat => seat.openInteractionCount), [1, 1]);
  assert.deepEqual(room.interactions.openFor([roleId, secondId], 2).map(item => item.targetIds), [[secondId]]);
  next();
  const reply = await completed(2);
  assert.equal(reply.replyToTurnId, question.turnId);
  assert.equal(calls.length, 1);
  assert.deepEqual(statuses(question.turnId), [
    { target: roleId, status: "declined", revision: 1 }, { target: secondId, status: "answered", revision: 1 },
  ].sort((left, right) => left.target.localeCompare(right.target)));
  assert.deepEqual(statuses(reply.turnId), [{ target: roleId, status: "open", revision: 1 }]);
  rooms.revise(id, randomUUID(), reply.turnId, 1, "regenerate");
  await completed(2, 2);
  assert.deepEqual(statuses(reply.turnId), [
    { target: roleId, status: "revoked", revision: 1 }, { target: roleId, status: "open", revision: 2 },
  ]);
  assert.equal(room.interactions.activity([secondId]).get(secondId)?.recentTurnsCount, 1);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_open_interactions WHERE status='declined'").pluck().get(), 2);
  rooms.revise(id, randomUUID(), reply.turnId, 2, "retract");
  assert.deepEqual(room.interactions.openFor([roleId, secondId], 3).map(item => item.targetIds), [[secondId]]);
  assert.equal(room.interactions.activity([secondId]).get(secondId)?.recentTurnsCount, 0);
  assert.equal(room.interactions.activity([secondId]).get(secondId)?.lastSpokeSequence, undefined);
  assert.equal(view().used, 1);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_open_interactions WHERE status='revoked'").pluck().get(), 2);
});

test("未答交互到期、撤回到期棒与来源撤销可区分；见证关联随原件级联删除", async context => {
  const { send, room, rooms, id, view, ids } = fixture(context, () => ({ yieldToPlayer: true }));
  send("阿澄，你去哪？晓枫，你去哪？");
  await until(() => view().waitReason === "PLAYER");
  const [item] = room.interactions.openFor(ids, 1);
  assert.ok(item);
  assert.equal(room.interactions.openFor(["新人"], 1).length, 0);
  assert.equal(room.interactions.openFor([...ids, "新人"], 1).length, 0);
  for (let seq = 2; seq <= item.expiresAfterSequence + 1; seq++) {
    send("远处传来第" + seq + "声钟响。");
    await until(() => view().waitReason === "PLAYER");
  }
  assert.equal(room.db.prepare("SELECT count(*) FROM room_open_interactions WHERE status='expired'").pluck().get(), 2);
  const last = room.latest()!;
  rooms.revise(id, randomUUID(), last.turnId, 1, "retract");
  assert.equal(room.interactions.openFor(ids, item.expiresAfterSequence).length, 2);
  room.db.prepare("DELETE FROM room_open_interactions WHERE interaction_id=?").run(item.interactionId);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_interaction_witnesses").pluck().get(), 2);
  assert.throws(() => room.db.exec("UPDATE room_open_interactions SET kind='thread'"), /CHECK/);
  assert.throws(() => room.db.exec("UPDATE room_open_interactions SET status='done'"), /CHECK/);
  assert.throws(() => room.db.exec("UPDATE room_speaker_activity SET activity_band='always'"), /CHECK/);
});

test("四人可重复选角且只领一棒，点名不打断或扣费，旁白用完第 N 格后不再问导演", async context => {
  const { send, view, completed, next, rooms, id, ids, calls } = fixture(context, (input, count) => count === 4
    ? { kind: "public_cue", text: "车灯亮了。" }
    : { kind: "speak", roleId: input.present[count === 2 ? 1 : 0]!.roleId, beats: [{ kind: "public_cue", text: "不应提交" }] }, [], 2);
  send("大家聊聊吧。");
  const first = await completed(1);
  rooms.nominate(id, randomUUID(), ids[3]!, first.turnId, 1);
  assert.equal(view().turns.length, 2);
  assert.equal(view().used, 1);
  next();
  assert.equal((await completed(2)).trigger, "nomination");
  assert.equal(view().used, 1);
  assert.equal(calls.length, 1);
  for (const index of [3, 4, 5]) { next(); await completed(index); }
  next();
  assert.equal(view().waitReason, "PLAYER");
  assert.deepEqual(view().turns.slice(1).map(turn => turn.speakerRoleId), [ids[0], ids[3], ids[1], ids[0], null]);
  assert.equal(view().turns.at(-1)?.content, "车灯亮了。");
  assert.equal(view().used, 4);
  assert.deepEqual(calls.map(input => input.remaining), [4, 3, 2, 1]);
  rooms.nominate(id, randomUUID(), ids[2]!, view().turns.at(-1)!.turnId, 1);
  await completed(6);
  next();
  assert.equal(view().used, 4);
  send("回复晓枫：你先来吧。");
  assert.equal((await completed(8)).speakerRoleId, ids[1]);
  assert.equal(view().used, 0);
  assert.equal(calls.length, 4);
});

test("导演故障和非法提名都只能降级到 L0 过滤后的席位", async context => {
  const { send, completed, ids, calls } = fixture(context, (input, count) => count === 1 ? "{" :
    { nextSpeakerRoleId: input.present[1]!.roleId, beatIntent: "错误候选" }, [], 2);
  for (const index of [1, 3]) {
    send("阿澄先别回答。除了晓枫以外，大家说说？");
    const actor = await completed(index);
    assert.ok(ids.slice(2).includes(actor.speakerRoleId!));
    assert.equal(actor.beatIntent, "");
    assert.deepEqual(new Set(calls.at(-1)?.seats.map(seat => seat.roleId)), new Set(ids.slice(2)));
  }
  assert.equal(calls.length, 2);
});

test("新人和缺席后回场者看不到旧交互，空共有历史只给导演最少资格，演员不能接续旧秘密", async context => {
  let hidden = "";
  const { send, completed, rooms, room, id, ids, view, calls, actors, app } = fixture(context, (input, count) => count === 1
    ? { yieldToPlayer: true } : { nextSpeakerRoleId: input.present.at(-1)!.roleId, replyToTurnId: hidden, beatIntent: "说出朱砂暗号" }, [], 1);
  rooms.presence(id, randomUUID(), ids[2]!, false);
  hidden = send("阿澄，暗号是朱砂吗？晓枫，红伞带了吗？").turns[0]!.turnId;
  await until(() => view().waitReason === "PLAYER");
  assert.equal(room.interactions.openFor(ids.slice(0, 2), 1).length, 2);
  rooms.presence(id, randomUUID(), ids[2]!, true);
  assert.deepEqual(room.interactions.openFor(ids, 1), []);
  const newcomer = createLegacyRole(app, { displayName: "后来者", definition: { text: "刚到站台。" } });
  app.services.resources.replaceBindings(newcomer.roleId, [{ resourceId: app.services.resources.listBindings(ids[0]!)[0]!.resourceId,
    modelName: "offline-chat", enabled: true, capability: "chat_model" }]);
  app.services.activity.resume(newcomer.roleId);
  rooms.presence(id, randomUUID(), newcomer.roleId, true);
  assert.deepEqual(room.interactions.openFor([...ids.slice(0, 2), newcomer.roleId], 1), []);
  rooms.resume(id, randomUUID());
  const actor = await completed(1);
  const minimal = [...ids, newcomer.roleId].map(roleId => ({ roleId }));
  assert.deepEqual(calls[1], { history: [], seats: minimal, present: minimal, remaining: 4 });
  assert.equal(actor.speakerRoleId, newcomer.roleId);
  assert.equal(actor.replyToTurnId, null);
  assert.equal(actor.beatIntent, "");
  assert.doesNotMatch(actors[0]!, /暗号|朱砂|红伞|openInteraction|interactionId/);
  assert.ok(!actors[0]!.includes(hidden));
});

test("实际发送抢先点名，迟到的上一轮公开旁白和节拍均无效", async context => {
  const { hold, send, release, calls, actors, completed, view, secondId } = fixture(context, () =>
    ({ publicCue: "旧旁白", beats: [{ beatIntent: "旧建议" }] }));
  hold();
  send("要在哪等车？");
  await until(() => calls.length === 1);
  send("晓枫，你来回答。");
  release();
  const actor = await completed(2);
  assert.equal(actor.speakerRoleId, secondId);
  assert.equal(view().used, 0);
  assert.equal(view().turns.length, 3);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify([actors, view()]), /旧旁白|旧建议/);
});

test("重演使上一修订的在途导演失效，原发言人在原棒重演，读完后重新决策", async context => {
  const { hold, send, next, rooms, release, calls, completed, view, id } = fixture(context, (input, count) =>
    count === 1 ? { nextSpeakerRoleId: input.present[0]!.roleId } : count === 2 ? { publicCue: "已过期" } : { yieldToPlayer: true }, [], 1);
  send("大家好。");
  const previous = await completed(1);
  hold();
  next();
  await until(() => calls.length === 2);
  rooms.revise(id, randomUUID(), previous.turnId, 1, "regenerate");
  release();
  const revised = await completed(1, 2);
  assert.equal(revised.speakerRoleId, previous.speakerRoleId);
  assert.equal(view().used, 1);
  next();
  await until(() => view().waitReason === "PLAYER");
  assert.equal(calls.length, 3);
  assert.equal(view().turns.length, 2);
});

for (const reason of ["出场", "入场", "停用", "房间版本", "改点"] as const) {
  test(reason + "后等待执行槽的旧人选和场控作废，只领取重新判断的一棒", async context => {
    const { send, view, completed, room, calls, id, rooms, app, roleId, secondId, ids } = fixture(context, (input, count) =>
      ({ nextSpeakerRoleId: input.present[count === 1 ? 0 : 1]!.roleId, beatIntent: count === 1 ? "过期节拍" : "新建议" }), [], 2);
    context.mock.method(app.conversation, "isRunning", (candidate: string) => candidate === roleId);
    if (reason === "入场") rooms.presence(id, randomUUID(), ids[3]!, false);
    const player = send("下一站是哪儿？").turns[0]!;
    await until(() => view().waitReason === "ROLE_BUSY");
    assert.equal(view().used, 0);
    assert.equal(room.read().planned?.direction.kind, "speak");
    if (reason === "停用") app.services.activity.requestStop(ids[3]!);
    else if (reason === "改点") rooms.nominate(id, randomUUID(), secondId, player.turnId, 1);
    else if (reason === "房间版本") {
      const state = room.read();
      room.save({ ...state, version: state.version + 1 });
      rooms.input(id, "test", false);
    } else rooms.presence(id, randomUUID(), ids[3]!, reason === "入场");
    const actor = await completed(1);
    assert.equal(actor.speakerRoleId, secondId);
    assert.equal(actor.beatIntent, reason === "改点" || reason === "入场" ? "" : "新建议");
    if (reason === "入场") assert.deepEqual(calls[1]?.history, []);
    assert.equal(view().used, reason === "改点" ? 0 : 1);
    assert.equal(calls.length, reason === "改点" ? 1 : 2);
    assert.equal(room.read().planned, undefined);
  });
}

test("导演已决定但玩家仍在输入时暂不领棒，真实直聊来信先执行，原候选只领取一次", async context => {
  const { hold, send, release, room, calls, rooms, view, id, app, roleId, windowId, completed } = fixture(context,
    input => ({ nextSpeakerRoleId: input.present[0]!.roleId, beatIntent: "回应站台问题" }));
  hold();
  send("站台在哪里？");
  await until(() => calls.length === 1);
  rooms.input(id, "room", true);
  release();
  await until(() => !!room.read().planned);
  assert.equal(view().turns.length, 1);
  const direct = { roleId, windowId, clientId: "direct" };
  app.conversation.updateInputState({ ...direct, typing: true });
  app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays", content: "先看私信。" });
  rooms.input(id, "room", false);
  assert.equal(view().waitReason, "ROLE_BUSY");
  assert.equal(view().used, 0);
  assert.equal(rooms.isRunning(roleId), false);
  app.conversation.updateInputState({ ...direct, typing: false });
  await app.conversation.waitForIdle(roleId);
  assert.equal(app.services.messages.list(roleId, windowId, 0, 10).items.at(-1)?.sender, "assistant");
  rooms.input(id, "room", false);
  assert.equal((await completed(1)).beatIntent, "回应站台问题");
  assert.equal(calls.length, 1);
  assert.equal(view().used, 1);
});

test("未绑定且所有自动导演解析失败，按见证未答数选人而不按席位轮转", async context => {
  const { send, completed, secondId, calls, room, ids } = fixture(context, () => ({ yieldToPlayer: true }), ["“我六点到，茶带了。”"]);
  context.mock.method(ModelBindingResolver.prototype, "resolveChat", () => { throw new Error("无导演"); }, { times: 2 });
  const question = send("阿澄，你几点到？晓枫，你呢？晓枫，带茶吗？").turns[0]!;
  const reply = await completed(1);
  assert.equal(reply.speakerRoleId, secondId);
  assert.equal(reply.replyToTurnId, question.turnId);
  assert.equal(calls.length, 0);
  assert.deepEqual(room.interactions.openFor(ids, 2).map(item => item.targetIds), [[ids[0]]]);
});

test("显式导演在候选等待期间进入维护，不复用旧建议，解除绑定后可显式继续", async context => {
  const { send, view, rooms, room, id, calls, app, roleId } = fixture(context, (input, count) => count === 1
    ? { nextSpeakerRoleId: input.present[0]!.roleId, beatIntent: "维护前" } : { yieldToPlayer: true });
  const { resources } = app.services;
  const { resourceId } = resources.create({ kind: "model", name: "临时导演",
    config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" } });
  rooms.setDirector(id, { resourceId, modelName: "director" }, 0);
  context.mock.method(app.conversation, "isRunning", (candidate: string) => candidate === roleId);
  send("谁先来？");
  await until(() => view().waitReason === "ROLE_BUSY");
  context.mock.method(resources, "isUnderMaintenance", (resource: string) => resource === resourceId);
  rooms.input(id, "room", false);
  await until(() => view().waitReason === "ROOM_DIRECTOR_UNAVAILABLE");
  assert.equal(room.read().planned, undefined);
  assert.equal(view().used, 0);
  assert.equal(view().directorResourceId, resourceId);
  assert.equal(calls.length, 1);
  rooms.setDirector(id, null, 1);
  rooms.resume(id, randomUUID());
  await until(() => view().waitReason === "PLAYER");
  assert.equal(calls.length, 2);
});
