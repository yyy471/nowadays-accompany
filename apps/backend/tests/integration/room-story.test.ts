import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { modelMessageText, type ModelRequest } from "../../src/domain/model.js";
import { roomStoryBeat, roomStoryProgress } from "../../src/application/conversation/room-story.js";
import type { GroupRooms } from "../../src/application/conversation/group-rooms.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

async function until<T>(read: () => T | undefined) {
  const deadline = Date.now() + 8000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail("群聊等待超时");
}

function watch(rooms: GroupRooms, id: string) {
  const view = () => rooms.view(id);
  const completed = (index: number, revision = 1) => until(() => {
    const turn = view().turns[index];
    if (turn?.status === "failed") assert.fail("群聊发言失败 " + index);
    if (turn?.status === "completed" && turn.revision === revision) return turn;
  });
  const next = () => {
    const turn = view().turns.at(-1)!;
    return rooms.presented(id, turn.turnId, turn.revision, turn.segments.at(-1)!.segmentId);
  };
  return { view, completed, next };
}

test("故事起点交给导演选首位，以人物处境决定谁先行动", async t => {
  let directions = 0;
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      directions++;
      const input = JSON.parse(String(req.messages[0]!.content));
      assert.deepEqual(input.history, []);
      assert.equal(input.premise, "晓枫先到了，钥匙在她手里。");
      const target = input.seats.find((s: { name: string }) => s.name === "晓枫");
      yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: target.roleId, beatIntent: "找到门锁" }) };
    } else {
      assert.match(req.turnContext!, /找到门锁/);
      yield { type: "text_delta", text: "（我用钥匙打开了门。）" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("画室", [f.roleId, f.secondId], null, "isolated", { premise: "晓枫先到了，钥匙在她手里。" });
  rooms.resume(roomId, randomUUID(), "scene");
  const first = await watch(rooms, roomId).completed(0);
  assert.equal(directions, 1);
  assert.equal(first.speakerRoleId, f.secondId);
});

test("空房只能显式开场，手机上的自由接话沿用伙伴与原件，导演越界旁白不发表", async t => {
  const actors: ModelRequest[] = [], directors: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      directors.push(req);
      yield { type: "text_delta", text: '{"publicCue":"偷写的环境旁白。"}' };
    } else {
      actors.push(req);
      yield { type: "text_delta", text: actors.length === 1 ? "车票我放群里了。" : "那我来订靠窗的两个座位。" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const rooms = f.app.services.rooms;
  const base = await start(f);
  const setup = { name: "赶早班车", channel: "phone", premise: "明早一起去看海。", roleIds: [f.roleId, f.secondId] };
  for (const change of [{ channel: "other" }, { premise: "文".repeat(2001) }])
    assert.equal((await api(base, "POST", "/v1/rooms", { ...setup, ...change })).status, 400);
  const created = await api(base, "POST", "/v1/rooms", setup);
  assert.equal(created.status, 201);
  const id = String(created.body.roomId);
  const { view, completed, next } = watch(rooms, id);
  assert.equal(view().channel, "phone");
  assert.equal(view().premise, setup.premise);
  assert.equal(view().ready, false);
  assert.deepEqual(view().turns, []);
  assert.equal(actors.length, 0);
  const request = { idempotencyKey: randomUUID(), channel: "phone" };
  const resume = (data: object) => api(base, "POST", "/v1/rooms/" + id + "/continue", data);
  assert.equal((await resume(request)).status, 200);
  const first = await completed(0);
  assert.equal((await resume(request)).status, 200);
  assert.equal(errorCode(await resume({ ...request, channel: "scene" })), "ROOM_STATE_CHANGED");
  assert.equal(first.kind, "role");
  assert.equal(first.advance?.kind, "opening");
  assert.equal(first.channel, "phone");
  assert.match(actors[0]!.system, /明早一起去看海/);
  assert.match(actors[0]!.turnContext!, /开场/);
  assert.match(actors[0]!.turnContext!, /群消息沿用故事时间/);
  assert.doesNotMatch(actors[0]!.turnContext!, /当前时间：\d{4}-/);
  assert.ok(!actors[0]!.messages.some(m => m.source?.currentUserRequest));
  next();
  const second = await completed(1);
  assert.equal(second.channel, "phone");
  assert.equal(second.replyToTurnId, first.turnId);
  assert.deepEqual(second.addressedTo, [first.speakerRoleId]);
  assert.notEqual(second.speakerRoleId, first.speakerRoleId);
  assert.match(directors[0]!.system, /手机群聊/);
  assert.doesNotMatch(directors[0]!.system, /publicCue|临时配角/);
  assert.doesNotMatch(JSON.stringify(actors[1]), /偷写的环境旁白/);
  assert.match(actors[1]!.messages.map(modelMessageText).join(""), /\[短信\][\s\S]*车票我放群里/);
  next();
  assert.equal(view().waitReason, "PLAYER");
  assert.equal(view().turns.length, 2);
  assert.equal(actors.length, 2);
});

test("开放邀请遇导演提前交还，仍由在场候选本人回应一次，允许婉拒", async t => {
  const actors: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    const director = req.system.includes("你是群聊导演");
    if (!director) actors.push(req);
    yield { type: "text_delta", text: director ? '{"yieldToPlayer":true}' : "我想在旁边多坐一会儿。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const id = rooms.create("一起走走", [f.roleId, f.secondId]).roomId;
  const { completed, view, next } = watch(rooms, id);
  rooms.submit(id, randomUUID(), "谁愿意跟我一起去河边？", "phone");
  const response = await completed(1);
  assert.equal(response.replyToTurnId, view().turns[0]!.turnId);
  assert.deepEqual(response.addressedTo, ["player"]);
  assert.match(actors[0]!.turnContext!, /邀请.*婉拒/u);
  next();
  await until(() => view().waitReason === "PLAYER" ? true : undefined);
  assert.equal(view().turns.length, 2);
  rooms.submit(id, randomUUID(), "谁想一起去？先别回答。", "phone");
  await until(() => view().waitReason === "PLAYER" ? true : undefined);
  assert.equal(view().turns.length, 3);
  assert.equal(actors.length, 1);
});

test("导演以原话判断接话方式，仅在逐人提问和明确换话题时增加提醒", async t => {
  const directors: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    let text = "我想去那家。";
    if (req.system.includes("你是群聊导演")) {
      directors.push(req.system);
      const { seats } = JSON.parse(String(req.messages[0]!.content));
      text = directors.length === 1 ? JSON.stringify({ nextSpeakerRoleId: seats[0].roleId, addressedTo: ["player"] })
        : '{"yieldToPlayer":true}';
    }
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms } = f.app.services;
  async function afterFirstAnswer(line: string) {
    directors.length = 0;
    const { roomId } = rooms.create("碰面", [f.roleId, f.secondId]);
    const { view, completed, next } = watch(rooms, roomId);
    rooms.submit(roomId, randomUUID(), line, "phone");
    await completed(1);
    next();
    await until(() => view().waitReason === "PLAYER" ? true : undefined);
    assert.equal(view().turns.length, 2);
    assert.equal(directors.length, 2);
    return directors[1]!;
  }
  const choice = await afterFirstAnswer("想去车站旁边那家。大家有别的想吃的也可以说。");
  assert.match(choice, /沉默不算同意/u);
  assert.doesNotMatch(choice, /明确在逐个提问/u);
  assert.match(await afterFirstAnswer("你们都能来吗？"), /明确在逐个提问/u);
  const news = await afterFirstAnswer("你们最近过得怎么样？");
  assert.equal(news, choice);
  const stop = await afterFirstAnswer("我有点失落，换个话题吧。");
  assert.match(stop, /先放下之前的事/u);
  assert.doesNotMatch(stop, /明确在逐个提问/u);
});

test("玩家直接向眼前的配角问路时，可以先听到答复，再由同伴接话", async t => {
  const directions: string[] = [], actors: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    let answer: string;
    if (req.system.includes("你是群聊导演")) {
      directions.push(req.system);
      const data = JSON.parse(String(req.messages[0]!.content));
      answer = directions.length === 1 ? '{"publicCue":"摊主指向转角的蓝布棚。"}' :
        directions.length === 2 ? JSON.stringify({ nextSpeakerRoleId: data.seats[0].roleId }) : '{"yieldToPlayer":true}';
    } else {
      actors.push(req);
      answer = "“我看见那块蓝布了。”";
    }
    yield { type: "text_delta", text: answer };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const id = rooms.create("问路", [f.roleId, f.secondId]).roomId;
  const { completed, next } = watch(rooms, id);
  rooms.submit(id, randomUUID(), "（我朝面前卖花的摊主挥挥手。）“请问，修鞋的摊子在哪儿？”", "scene");
  assert.equal((await completed(1)).kind, "narrator");
  assert.match(directions[0]!, /直接招呼.*不能由成员替对方答应/u);
  assert.match(directions[0]!, /间接叙述.*不写引号.*台词/u);
  next();
  assert.equal((await completed(2)).kind, "role");
  assert.doesNotMatch(directions[1]!, /直接招呼|publicCue/u);
  assert.match(actors[0]!.messages.map(modelMessageText).join(""), /摊主指向转角的蓝布棚/u);
});

test("玩家点击继续能听见正在等待的进展，旁白不写成玩家承诺，后续角色接到同一件事", async t => {
  const directors: string[] = [], actors: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    let answer: string;
    if (req.system.includes("你是群聊导演")) {
      directors.push(req.system);
      const data = JSON.parse(String(req.messages[0]!.content));
      answer = directors.length === 1 ? '{"publicCue":"车站广播开始播报下一班车。"}' :
        directors.length === 2 ? JSON.stringify({ nextSpeakerRoleId: data.seats[0].roleId }) : '{"publicCue":"广播结束，列车开走了。"}';
    } else {
      actors.push(req);
      answer = actors.length === 1 ? "“我也听听。”" : "“正好，听清楚再说。”";
    }
    yield { type: "text_delta", text: answer };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app } = f, rooms = app.services.rooms;
  const third = createLegacyRole(app, { displayName: "叶子", definition: { text: "你是叶子。" } }).roleId;
  const { resourceId } = app.services.resources.listBindings(f.roleId)[0]!;
  app.services.resources.replaceBindings(third, [{ resourceId, modelName: "offline-chat", enabled: true, capability: "chat_model" }]);
  app.services.activity.resume(third);
  const id = rooms.create("广播", [f.roleId, f.secondId, third]).roomId;
  const { completed, view, next } = watch(rooms, id);
  rooms.submit(id, randomUUID(), "@晓枫 等站里的广播说完再决定买不买票。", "scene");
  await completed(1);
  next();
  await until(() => view().waitReason === "PLAYER" ? true : undefined);
  rooms.resume(id, randomUUID(), "scene");
  assert.equal((await completed(2)).kind, "narrator");
  assert.match(directors[0]!, /publicCue.*临时配角.*不替玩家/su);
  assert.match(directors[0]!, /演示.*要点.*往事和重要结果/u);
  assert.match(directors[0]!, /只推进确实办过.*不替玩家/u);
  next();
  await completed(3);
  assert.doesNotMatch(directors[1]!, /publicCue|临时配角|省去反复张望/);
  assert.match(directors[1]!, /谁一直在等这个答复/u);
  assert.match(actors.at(-1)!.messages.map(modelMessageText).join(""), /车站广播开始播报/u);
  assert.equal(view().turns.filter(t => t.kind === "user").length, 1);
  next();
  await until(() => view().waitReason === "PLAYER" ? true : undefined);
  assert.equal(directors.length, 3);
  assert.equal(view().turns.filter(t => t.kind === "narrator").length, 1);
});

test("点名问一句后插入同伴，读完不重复派发原题，玩家仍能再次请本人回答", async t => {
  const f = createRoomFixture();
  t.after(f.close);
  const rooms = f.app.services.rooms;
  const { roomId } = rooms.create("喝不喝茶", [f.roleId, f.secondId]);
  const { view, completed, next } = watch(rooms, roomId);
  rooms.submit(roomId, randomUUID(), "@阿澄 今天想喝什么？", "phone");
  const a = await completed(1);
  assert.equal(a.speakerRoleId, f.roleId);
  rooms.nominate(roomId, randomUUID(), f.secondId, a.turnId, a.revision, "phone");
  next();
  const b = await completed(2);
  assert.equal(b.speakerRoleId, f.secondId);
  next();
  await until(() => view().turns.length > 3 || view().waitReason === "PLAYER" ? true : undefined);
  assert.equal(view().turns.length, 3);
  assert.equal(view().waitReason, "PLAYER");
  rooms.nominate(roomId, randomUUID(), f.roleId, b.turnId, b.revision, "phone");
  const c = await completed(3);
  assert.equal(c.replyToTurnId, b.turnId);
});

test("新一幕中第二位接话的人，仍能看到前情但不会用上一幕自己的动作判断眼前的重复", async t => {
  const actorPrompts: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    const director = req.system.includes("你是群聊导演");
    if (!director) actorPrompts.push(req);
    yield { type: "text_delta", text: director ? '{"yieldToPlayer":true}' : '*把背包从右肩挪到左肩。*“来啦。”' };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const rooms = f.app.services.rooms;
  const ask = async (later: boolean) => {
    const { roomId } = rooms.create("同伴的动作", [f.roleId, f.secondId]);
    const { view, completed, next } = watch(rooms, roomId);
    rooms.submit(roomId, randomUUID(), "@晓枫 我先把行李搬进去。", "scene");
    await completed(1);
    next();
    await until(() => view().waitReason === "PLAYER" ? true : undefined);
    rooms.submit(roomId, randomUUID(), (later ? "【场景：次日早上 河边】" : "") + "阿澄，来一下。", "scene");
    const a = await completed(3);
    assert.equal(a.speakerRoleId, f.roleId);
    rooms.nominate(roomId, randomUUID(), f.secondId, a.turnId, a.revision, "scene");
    next();
    await completed(4);
    const req = actorPrompts.at(-1)!;
    assert.ok(req.messages.some(m => modelMessageText(m).includes("行李")));
    return req.turnContext!;
  };
  assert.match(await ask(false), /动作起笔相似/u);
  assert.doesNotMatch(await ask(true), /动作起笔相似/u);
});

test("演员生成失败时撤掉无人能确认的跨渠道预点名，继续从上一句有效对话开始", async t => {
  const started = deferred<void>(), release = deferred<void>();
  let fail = true;
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      yield { type: "text_delta", text: "{}" };
    } else {
      if (fail) {
        started.resolve();
        await release.promise;
        throw new Error("OFFLINE_STREAM_FAILED");
      }
      yield { type: "text_delta", text: "“走吧。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(async () => { release.resolve(); await f.close(); });
  const rooms = f.app.services.rooms;
  const { roomId } = rooms.create("路上", [f.roleId, f.secondId]);
  const { completed, view } = watch(rooms, roomId);
  rooms.submit(roomId, randomUUID(), "@阿澄 走吗？", "scene");
  await started.promise;
  const a = view().turns[1]!;
  rooms.nominate(roomId, randomUUID(), f.secondId, a.turnId, a.revision, "phone");
  assert.equal(view().pendingChannel, "phone");
  release.resolve();
  await until(() => view().waitReason === "ACTOR_FAILED" ? true : undefined);
  fail = false;
  assert.equal(view().pending, null);
  assert.equal(view().pendingChannel, null);
  rooms.resume(roomId, randomUUID(), "scene");
  const fresh = await completed(2);
  assert.equal(fresh.channel, "scene");
  assert.equal(fresh.replyToTurnId, view().turns[0]!.turnId);
});

test("预点名后角色失去发言条件，交还玩家后可继续，不再卡在旧渠道", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { rooms, resources } = f.app.services;
  const { roomId } = rooms.create("到门口了", [f.roleId, f.secondId]);
  const { completed, next, view } = watch(rooms, roomId);
  rooms.nominate(roomId, randomUUID(), f.roleId, null, null, "scene");
  const first = await completed(0);
  rooms.nominate(roomId, randomUUID(), f.secondId, first.turnId, first.revision, "phone");
  resources.replaceBindings(f.secondId, []);
  next();
  await until(() => view().waitReason === "ROLE_UNAVAILABLE" ? true : undefined);
  assert.equal(view().pending, null);
  assert.equal(view().pendingChannel, null);
  rooms.resume(roomId, randomUUID(), "scene");
  assert.equal((await completed(1)).channel, "scene");
});

test("手机消息整条验收，预点名切回现场时不重置账本，重演和撤回保持同一渠道", async t => {
  const wire: ModelRequest[] = [];
  const started = deferred<void>(), release = deferred<void>();
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      yield { type: "text_delta", text: '{}' };
      yield { type: "completed", stopReason: "stop" };
      return;
    }
    wire.push(req);
    if (wire.length === 1) {
      yield { type: "text_delta", text: '“我先坐下。”[[nd:scene]]{"timeAndScene":{"location":"红砖剧院","storyTime":"黄昏"}}[[/nd:scene]]' };
    } else if (wire.length === 2) {
      yield { type: "text_delta", text: '[[nd:voice=轻声]]（点头）我收到地址了。\n' };
      started.resolve();
      await release.promise;
      yield { type: "text_delta", text: '我们晚点再聊。[[nd:scene]]{"timeAndScene":{"location":"错误站台"}}[[/nd:scene]]' };
    } else yield { type: "text_delta", text: '“等你开口。”' };
    yield { type: "completed", stopReason: "stop" };
  } }, true);
  t.after(async () => { release.resolve(); await f.close(); });
  const { app, roleId, secondId } = f, rooms = app.services.rooms;
  const base = await start(f);
  for (const id of [roleId, secondId]) app.roleAccess.withStore(id, s => s.business.updateWindowSettings({
    roleId: id, windowId: app.services.roles.getRole(id).defaultWindowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const id = rooms.create("看戏", [roleId, secondId]).roomId;
  const post = (route: string, data: object) => api(base, "POST", "/v1/rooms/" + id + "/" + route, data);
  const { view, completed } = watch(rooms, id);
  rooms.submit(id, randomUUID(), "阿澄，你在哪里？");
  await completed(1);
  const old = view().ledger;
  assert.equal(old?.timeAndScene.location, "红砖剧院");
  const request = { submissionId: randomUUID(), text: "@阿澄 【次日清晨】排练用这个时间行吗？", channel: "phone" };
  assert.equal((await post("messages", request)).status, 200);
  await started.promise;
  const pending = view().turns.at(-1)!;
  assert.equal(pending.status, "generating");
  assert.deepEqual(pending.segments, []);
  assert.equal(pending.content, "");
  assert.equal(errorCode(await post("messages", { ...request, channel: "scene" })), "ROOM_STATE_CHANGED");
  const nominate = { idempotencyKey: randomUUID(), roleId: secondId, basedOnTurnId: pending.turnId,
    basedOnRevision: pending.revision, channel: "scene" };
  assert.equal((await post("nominate", nominate)).status, 200);
  assert.equal(view().channel, "phone");
  release.resolve();
  const sms = await completed(3);
  assert.equal(sms.before?.ledger, undefined);
  assert.equal(sms.content, "我收到地址了。\n我们晚点再聊。");
  assert.ok(sms.segments.every(s => s.kind === "speech" && !s.voice && !s.background && !s.spriteMotion));
  assert.deepEqual(view().ledger, old);
  assert.equal(view().boundary, undefined);
  assert.equal(rooms.speechTurn(id, sms.turnId, 1), undefined);
  assert.throws(() => rooms.sceneOptions(id, sms.turnId, 1), { code: "ROOM_STATE_CHANGED" });
  assert.equal((await post("scene", { turnId: sms.turnId, revision: 1, layer: "background" })).status, 409);
  assert.match(wire[1]!.system, /【手机群聊】/);
  assert.match(wire[0]!.turnContext!, /本幕沿用故事时间/);
  assert.doesNotMatch(wire[1]!.turnContext!, /红砖剧院|当前场景账本|\[\[nd:scene|当前时间：\d{4}-/);
  rooms.presented(id, sms.turnId, sms.revision, sms.segments.at(-1)!.segmentId);
  const returned = await completed(4);
  assert.equal(returned.channel, "scene");
  assert.equal(returned.speakerRoleId, secondId);
  assert.equal(returned.before?.ledger?.timeAndScene.location, "红砖剧院");
  assert.equal(returned.replyToTurnId, sms.turnId);
  assert.match(wire[2]!.turnContext!, /刚从手机群聊回到现场/);
  assert.doesNotMatch(wire[2]!.turnContext!, /history_lookup/);
  assert.match(wire[2]!.messages.map(modelMessageText).join(""), /\[短信\][\s\S]*我收到地址/);
  assert.doesNotMatch(JSON.stringify(wire[2]), /错误站台/);
  rooms.revise(id, randomUUID(), returned.turnId, 1, "regenerate");
  assert.equal((await completed(4, 2)).channel, "scene");
  rooms.revise(id, randomUUID(), returned.turnId, 2, "retract");
  assert.deepEqual(view().ledger, old);
  assert.deepEqual(view().turns.map(t => t.channel), ["scene", "scene", "phone", "phone", "scene"]);
});

for (const manual of [false, true]) test("撤回复话后" + (manual ? "点名" : "继续") + "仍可由原受话人接上有效发言", async t => {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const input = JSON.parse(String(req.messages[0]!.content));
      yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: input.seats[0].roleId }) };
    } else {
      wire.push(req);
      yield { type: "text_delta", text: ["想坐靠窗那排吗？", "原答复作废。", "我想坐在过道边。"][wire.length - 1]! };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const rooms = f.app.services.rooms;
  const id = rooms.create("订座", [f.roleId, f.secondId], null, "isolated", { channel: "phone" }).roomId;
  const { completed, next } = watch(rooms, id);
  rooms.resume(id, randomUUID(), "phone");
  const question = await completed(0);
  next();
  const answer = await completed(1);
  assert.notEqual(question.speakerRoleId, answer.speakerRoleId);
  rooms.revise(id, randomUUID(), answer.turnId, answer.revision, "retract");
  if (manual) rooms.nominate(id, randomUUID(), answer.speakerRoleId!, answer.turnId, answer.revision, "phone");
  else rooms.resume(id, randomUUID(), "phone");
  const retry = await completed(2);
  assert.equal(retry.speakerRoleId, answer.speakerRoleId);
  assert.equal(retry.replyToTurnId, question.turnId);
  assert.equal(retry.replyToRevision, question.revision);
  assert.deepEqual(retry.addressedTo, [question.speakerRoleId]);
  assert.doesNotMatch(JSON.stringify(wire[2]), /原答复作废/);
});

test("主动续写从同一幕继续，不伪造玩家选择；只剩一位角色也能推进", async t => {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    wire.push(req);
    yield { type: "text_delta", text: wire.length === 2 ? "“要不要打开信封？”" : "“我把信封留下。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const rooms = f.app.services.rooms;
  const id = rooms.create("留信", [f.roleId]).roomId;
  const { completed, view, next } = watch(rooms, id);
  rooms.submit(id, randomUUID(), "我们聊聊那封信。");
  await completed(1);
  rooms.submit(id, randomUUID(), "我还想在这儿坐会儿。");
  await completed(3);
  next();
  assert.equal(view().waitReason, "PLAYER");
  rooms.resume(id, randomUUID(), "scene");
  const free = await completed(4);
  assert.equal(free.advance?.kind, "continue");
  assert.equal(free.replyToTurnId, null);
  assert.equal(view().turns.filter(turn => turn.kind === "user").length, 2);
  assert.match(wire[2]!.turnContext!, /没有新的玩家发言/);
  assert.match(wire[2]!.turnContext!, /驻留当前场景/);
  assert.match(wire[2]!.turnContext!, /待玩家决定.*打开信封/);
  const history = view().turns.slice(0, 4);
  const byPeer = history.map(turn => turn.kind === "role" ? { ...turn, addressedTo: [f.secondId] } : turn);
  assert.deepEqual(roomStoryProgress(id, byPeer, 0).pendingPlayerChoices, []);
  assert.equal(roomStoryBeat(free, history).stay, true);
  next();
  rooms.resume(id, randomUUID(), "scene");
  await completed(5);
  assert.doesNotMatch(wire[3]!.turnContext!, /驻留当前场景/);
});

test("房间只投递获准的本人原件，跨房、导演、同伴、公开状态和新成员均不继承授权", async t => {
  const prompts: string[] = [], directors: string[] = [];
  const secret = "雨天就点青柑七号。";
  const f = createRoomFixture({ async *stream(req) {
    const director = req.system.includes("你是群聊导演");
    if (director) directors.push(JSON.stringify(req));
    else if (req.system.includes("【手机群聊】") || req.system.includes("【群聊现场】")) prompts.push(JSON.stringify(req));
    if (req.system.includes("【群聊现场】") && JSON.stringify(req).includes(secret)) {
      assert.ok(!req.tools.some(tool => tool.name === "task_control"));
      yield { type: "text_delta", text: "[[nd:place=青柑七号;area=密语区域;voice=未公开语气]]“好，收到。”" };
      yield { type: "text_delta", text: "[[nd:place=茶厅;area=密语区域;category=cafe]]（我走进茶厅，拿着玻璃杯。）" };
      yield { type: "text_delta", text: "[[nd:place=密语地点;voice=未公开语气]]“我先看看。”[[nd:scene]]" + JSON.stringify({
        timeAndScene: { location: secret }, spatialRelations: secret, appendNotes: [secret],
        upsertPresent: [{ name: "阿澄", kind: "role", holding: "玻璃杯", subtext: secret, action: secret }],
      }) + "[[/nd:scene]]" };
    } else yield { type: "text_delta", text: director ? '{"yieldToPlayer":true}' : "好，收到。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, secondId, windowId } = f;
  const { rooms } = app.services;
  const base = await start(f);
  const third = createLegacyRole(app, { displayName: "阿九", definition: { text: "你是阿九。" } }).roleId;
  app.roleAccess.withStore(roleId, s => s.business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  app.conversation.submitMessage(roleId, windowId, {
    content: secret, channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  await app.conversation.waitForIdle(roleId);
  const id = rooms.create("候车", [roleId, secondId]).roomId;
  const other = rooms.create("野餐", [roleId, secondId]).roomId;
  const { view, completed } = watch(rooms, id);
  const route = "/v1/rooms/" + id + "/memories/";
  const allowed = rooms.memoryOptions(id, roleId).items.find(item => item.text === secret)!;
  assert.equal(allowed.selected, false);
  const ref = { evidenceId: allowed.evidenceId, sourceRevision: allowed.sourceRevision };
  const put = (items: object[], who = roleId, expectedVersion = view().version) =>
    api(base, "PUT", route + who, { expectedVersion, items });
  assert.equal((await api(base, "GET", route + third)).status, 404);
  assert.equal((await api(base, "GET", route + secondId)).raw.includes(secret), false);
  assert.equal(errorCode(await put([ref], secondId)), "ROOM_MEMORY_CHANGED");
  assert.equal(errorCode(await put([ref, ref])), "ROOM_MEMORY_SELECTION_INVALID");
  assert.equal((await put([allowed])).status, 400);
  assert.equal((await put([ref, ref, ref, ref])).status, 400);
  rooms.submit(id, randomUUID(), "@阿澄 点什么？", "phone");
  await completed(1);
  assert.ok(!prompts[0]!.includes(secret));
  const previous = view().version;
  const saved = await put([ref]);
  assert.equal(saved.status, 200);
  assert.equal(errorCode(await put([], roleId, previous)), "ROOM_STATE_CHANGED");
  assert.deepEqual(saved.body.memoryCounts, { [roleId]: 1 });
  assert.ok(rooms.memoryOptions(id, roleId).items.find(item => item.text === secret)?.selected);
  for (const state of [saved.body, rooms.list(), rooms.streamUpdate(id, previous), rooms.streamUpdate(id, view().version)]) {
    assert.ok(!JSON.stringify(state).includes(secret));
    assert.ok(!JSON.stringify(state).includes(ref.evidenceId));
  }
  rooms.submit(id, randomUUID(), "@阿澄 点杯茶吧。", "scene");
  await completed(3);
  assert.ok(prompts[1]!.includes(secret));
  assert.match(prompts[1]!, /允许你在本群提起/);
  assert.match(JSON.stringify(view().ledger), /玻璃杯/);
  assert.equal(view().ledger?.timeAndScene.location, "茶厅");
  assert.equal(view().turns[3]!.segments.at(-1)?.background?.location, "茶厅");
  const unstated = /青柑七号|密语地点|密语区域|未公开语气/u;
  assert.doesNotMatch(JSON.stringify([view(), rooms.history(id)]), unstated);
  rooms.submit(id, randomUUID(), "@晓枫 你呢？", "phone");
  await completed(5);
  assert.ok(!prompts[2]!.includes(secret));
  assert.doesNotMatch(prompts[2]!, unstated);
  rooms.submit(id, randomUUID(), "还有人要点什么？", "phone");
  await until(() => view().waitReason === "PLAYER" ? true : undefined);
  assert.ok(directors.length && directors.every(prompt => !prompt.includes(secret)));
  assert.doesNotMatch(JSON.stringify(directors), unstated);
  rooms.submit(other, randomUUID(), "@阿澄 你点了吗？");
  await watch(rooms, other).completed(1);
  assert.ok(!prompts.at(-1)!.includes(secret));
  assert.equal((await put([])).status, 200);
  rooms.submit(id, randomUUID(), "@阿澄 到你了。", "scene");
  await completed(8);
  assert.ok(!prompts.at(-1)!.includes(secret));
  assert.equal((await put([ref])).status, 200);
  rooms.presence(id, randomUUID(), third, true);
  assert.deepEqual(view().memoryCounts, {});
  assert.equal(rooms.memoryOptions(id, roleId).items.find(item => item.text === secret)?.selected, false);
  assert.ok(!JSON.stringify(rooms.history(id)).includes(secret));
});

test("重开群聊保持开场、渠道和授权，私聊原话修订后授权自动失效", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { app, roleId, secondId, windowId } = f, { rooms } = app.services;
  const original = app.conversation.submitMessage(roleId, windowId, {
    content: "周末在小桥碰头。", channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  await app.conversation.waitForIdle(roleId);
  const setup = { channel: "phone" as const, premise: "雨季第一天。" };
  const id = rooms.create("等雨停", [roleId, secondId], null, "isolated", setup).roomId;
  const item = rooms.memoryOptions(id, roleId).items.find(m => m.sender === "user")!;
  const ref = { evidenceId: item.evidenceId, sourceRevision: item.sourceRevision };
  rooms.setMemories(id, roleId, [ref], rooms.view(id).version);
  rooms.submit(id, randomUUID(), "阿澄，你到了吗？");
  await watch(rooms, id).completed(1);
  rooms.end(id, randomUUID());
  await app.close();
  const reopened = createBackendApp(app.config, {
    disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => f.model,
  });
  try {
    const service = reopened.services.rooms;
    const restored = service.view(id);
    assert.equal(restored.channel, setup.channel);
    assert.equal(restored.premise, setup.premise);
    assert.deepEqual(restored.turns.map(turn => turn.channel), ["phone", "phone"]);
    assert.deepEqual(restored.memoryCounts, { [roleId]: 1 });
    reopened.conversation.editLatestUserMessage(roleId, windowId, original.message.messageId, "改去车站。");
    assert.equal(service.view(id).memoryCounts[roleId], 0);
    const revised = service.memoryOptions(id, roleId).items;
    assert.ok(!revised.some(m => m.selected));
    assert.ok(revised.some(m => m.text === "改去车站。" && m.sourceRevision === ref.sourceRevision + 1));
    assert.throws(() => service.setMemories(id, roleId, [ref], restored.version), { code: "ROOM_MEMORY_CHANGED" });
  } finally { await reopened.close(); }
});

for (const split of ["背景", "场记"]) test("短信后换了地点，旧持物留在上一幕，新站位与新动作从首个入场的人开始：" + split + "给出细部", async t => {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(request) {
    wire.push(request);
    const text = [
      '“这边。”[[nd:scene]]{"timeAndScene":{"location":"美术馆"},"upsertPresent":[{"name":"阿澄","holding":"题签和铅笔"}]}[[/nd:scene]]',
      "下次再见。",
      (split === "背景" ? '[[nd:place=植物园;area=温室;category=indoor]]' : '[[nd:place=植物园温室;category=indoor]]') +
        '“我在这里。”[[nd:scene]]' + JSON.stringify({
          timeAndScene: { ...(split === "场记" ? { location: "植物园", subLocation: "温室" } : { location: "植物园温室" }),
            fixedAppearance: "玻璃穹顶" },
          upsertPresent: [{ name: "晓枫", position: "穹顶下", holding: "水壶" }],
        }) + '[[/nd:scene]]',
      "“看见了。”",
    ][wire.length - 1]!;
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, secondId } = f, rooms = app.services.rooms;
  for (const actor of [roleId, secondId]) app.roleAccess.withStore(actor, s => s.business.updateWindowSettings({
    roleId: actor, windowId: app.services.roles.getRole(actor).defaultWindowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const { roomId } = rooms.create("周末", [roleId, secondId]);
  const { view, completed, next } = watch(rooms, roomId);
  rooms.submit(roomId, randomUUID(), "@阿澄 来看展。", "scene");
  await completed(1);
  assert.match(JSON.stringify(view().ledger), /题签和铅笔/);
  rooms.submit(roomId, randomUUID(), "@阿澄 明天见。", "phone");
  await completed(3);
  const written = rooms.submit(roomId, randomUUID(), "@晓枫 【场景：周日下午 植物园温室】你先说。", "scene").turns[4]!;
  assert.equal(written.afterLedger?.timeAndScene.location, "植物园温室");
  assert.equal(written.afterLedger?.timeAndScene.storyTime, "周日下午");
  assert.deepEqual(written.afterLedger?.positions, []);
  const first = await completed(5);
  assert.equal(first.speakerRoleId, secondId);
  assert.match(wire[2]!.turnContext!, /当前场景账本[\s\S]*植物园温室/);
  assert.doesNotMatch(wire[2]!.turnContext!, /上次见面记录|题签和铅笔/);
  assert.match(wire[2]!.turnContext!, /本幕时间：周日下午/);
  assert.equal(first.afterLedger?.positions.length, 1);
  assert.equal(first.afterLedger?.positions[0]?.position, "穹顶下");
  assert.equal(first.afterLedger?.positions[0]?.holding, "水壶");
  assert.equal(first.afterLedger?.timeAndScene.fixedAppearance, "玻璃穹顶");
  assert.equal(first.afterLedger?.timeAndScene.subLocation, "温室");
  rooms.nominate(roomId, randomUUID(), roleId, first.turnId, first.revision);
  next();
  await completed(6);
  assert.match(wire[3]!.turnContext!, /当前场景账本[\s\S]*穹顶下/);
  assert.doesNotMatch(wire[3]!.turnContext!, /上次见面记录|题签和铅笔/);
});

test("手机和现场各自选人，缺席的现场对白不能借群消息、点名和回场重演带给别人", async t => {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(request) {
    wire.push(request);
    yield { type: "text_delta", text: wire.length === 1
      ? '“藏在左手口袋里。”[[nd:scene]]{"timeAndScene":{"location":"银杏拱门"},"upsertPresent":[{"name":"阿澄","kind":"role","holding":"粉色茶杯"}]}[[/nd:scene]]'
      : "知道了。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, secondId } = f, rooms = app.services.rooms;
  const base = await start(f);
  for (const actor of [roleId, secondId]) app.roleAccess.withStore(actor, s => s.business.updateWindowSettings({
    roleId: actor, windowId: app.services.roles.getRole(actor).defaultWindowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const id = rooms.create("稍后见面", [roleId, secondId]).roomId;
  const { view, completed } = watch(rooms, id);
  const route = "/v1/rooms/" + id + "/presence";
  const leaving = { roleId: secondId, present: false, channel: "scene", idempotencyKey: randomUUID() };
  assert.equal((await api(base, "POST", route, leaving)).status, 200);
  assert.equal(errorCode(await api(base, "POST", route, { ...leaving, channel: "phone" })), "ROOM_STATE_CHANGED");
  const seats = () => view().seats.map(s => [s.present, s.scenePresent, s.phonePresent]);
  assert.deepEqual(seats(), [[true, true, true], [true, false, true]]);
  rooms.submit(id, randomUUID(), "那枚纪念章放哪儿？", "scene");
  const first = await completed(1);
  const beforePhone = view().ledger;
  assert.equal(beforePhone?.timeAndScene.location, "银杏拱门");
  assert.match(JSON.stringify(beforePhone), /粉色茶杯/);
  assert.deepEqual(first.witnesses, [roleId]);
  assert.deepEqual(first.before?.present, [roleId]);
  assert.throws(() => rooms.nominate(id, randomUUID(), secondId, first.turnId, first.revision, "scene"),
    { code: "ROOM_STATE_CHANGED" });
  rooms.nominate(id, randomUUID(), secondId, first.turnId, first.revision, "phone");
  assert.equal(view().pendingChannel, "phone");
  rooms.presented(id, first.turnId, first.revision, first.segments.at(-1)!.segmentId);
  const message = await completed(2);
  assert.equal(message.speakerRoleId, secondId);
  assert.equal(message.before?.ledger, undefined);
  assert.deepEqual(view().ledger, beforePhone);
  assert.deepEqual(message.witnesses, [roleId, secondId]);
  assert.equal(message.replyToTurnId, null);
  rooms.presence(id, randomUUID(), secondId, true, "scene");
  rooms.submit(id, randomUUID(), "@晓枫 我到门口了。", "scene");
  const returned = await completed(4);
  rooms.revise(id, randomUUID(), returned.turnId, 1, "regenerate");
  await completed(4, 2);
  for (const prompt of wire.slice(2)) {
    assert.match(prompt.turnContext!, /刚从手机群聊回到现场/);
    assert.match(prompt.turnContext!, /听众还有阿澄.*同行和视线按本幕经过判断.*不替同伴安排站位和行动/);
    assert.doesNotMatch(prompt.turnContext!, /另有阿澄在场/);
  }
  assert.doesNotMatch(JSON.stringify(wire.slice(1)), /纪念章|左手口袋|粉色茶杯|银杏拱门/);
  assert.doesNotMatch(JSON.stringify(view().ledger), /粉色茶杯|银杏拱门/);
  rooms.revise(id, randomUUID(), returned.turnId, 2, "retract");
  assert.deepEqual(view().ledger, beforePhone);
  rooms.presence(id, randomUUID(), roleId, false, "phone");
  assert.deepEqual(seats(), [[true, true, false], [true, true, true]]);
  rooms.presence(id, randomUUID(), roleId, false);
  assert.deepEqual(seats()[0], [false, false, false]);
  rooms.presence(id, randomUUID(), roleId, true);
  assert.deepEqual(seats()[0], [true, true, true]);
});

test("现场心声只进本人回看，不能点名、换场、触发世界书、进入共同证据或伪造一句话", async t => {
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    wire.push(req);
    yield { type: "text_delta", text: req.system.includes("你是群聊导演") ? "{}" : "我听到你说的了。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { app, roleId, secondId } = f, { rooms, roles } = app.services;
  roles.putWorldbooks(roleId, 0, [{ id: "rain", name: "雨巷", enabled: true, entries: [
    { id: "old", title: "旧店", enabled: true, visibility: "known", keywords: ["大白兔"], content: "小石桥边的店铺。" },
  ] }]);
  const info = rooms.create("雨巷", [roleId, secondId]), id = info.roomId;
  const store = new RoomStore(join(app.config.dataRoot, "rooms", id, "room.sqlite"), info);
  t.after(async () => { store.db.close(); await f.close(); });
  const { view, completed } = watch(rooms, id);
  const alone = "（心声：第二天，@晓枫 把大白兔拿给我。）";
  const first = rooms.submit(id, randomUUID(), alone, "scene").turns[0]!;
  assert.equal(first.content, alone);
  assert.deepEqual(first.witnesses, []);
  assert.equal(first.addressedTo, undefined);
  assert.equal(view().waitReason, "PLAYER");
  assert.equal(view().boundary, undefined);
  assert.equal(wire.length, 0);
  assert.equal(store.recent().length, 0);
  const line = "（心声：大白兔还在我口袋里）我走到门口。“大家听得到吗？”";
  const key = randomUUID();
  rooms.submit(id, key, line, "scene");
  await completed(2);
  assert.equal(rooms.submit(id, key, line, "scene").turns[1]?.content, line);
  assert.equal(store.recent()[0]!.content, "我走到门口。“大家听得到吗？”");
  assert.ok(wire.some(req => req.system.includes("你是群聊导演")));
  assert.match(JSON.stringify(wire), /大家听得到吗/);
  assert.doesNotMatch(JSON.stringify(wire), /大白兔|小石桥边的店铺|我口袋里/);
  assert.doesNotMatch(JSON.stringify(store.operation(key)), /大白兔/);
  for (const member of [roleId, secondId]) app.roleAccess.withStore(member, ({ business }) => {
    const mirrors = business.db.prepare("SELECT * FROM group_turn_mirrors").all();
    assert.doesNotMatch(JSON.stringify(mirrors), /大白兔|我口袋里/);
    assert.match(JSON.stringify(mirrors), /大家听得到吗/);
  });
  const hidden = rooms.submit(id, randomUUID(), "【心理：独一份的秘密】", "scene").turns.at(-1)!;
  rooms.revise(id, randomUUID(), hidden.turnId, 1, "retract");
  assert.ok(!JSON.stringify(rooms.history(id)).includes("独一份的秘密"));
  assert.equal(store.db.prepare("SELECT 1 FROM room_player_inputs WHERE turn_id=?").get(hidden.turnId), undefined);
});

for (const operation of ["改写原句", "邀请新成员"] as const) {
  test(operation + "后停止进行中的授权发言，工具续轮和重演不会再次传出失效的原话", { timeout: 20_000 }, async t => {
    const started = deferred<void>(), release = deferred<void>(), wire: ModelRequest[] = [];
    const f = createRoomFixture({ async *stream(req) {
      if (!req.system.includes("【手机群聊】")) {
        yield { type: "text_delta", text: "我知道了。" };
        yield { type: "completed", stopReason: "stop" };
        return;
      }
      wire.push(req);
      if (wire.length === 1) {
        started.resolve();
        await release.promise;
        yield { type: "tool_call", name: "worldbook_lookup", callId: "rain", arguments: { query: "车站" } };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: "车站见。" };
      yield { type: "completed", stopReason: "stop" };
    } });
    t.after(async () => { release.resolve(); await f.close(); });
    const { app, roleId, windowId } = f, { rooms, roles } = app.services;
    const source = app.conversation.submitMessage(roleId, windowId, {
      content: "我喜欢绣了红梅的手套。", channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForIdle(roleId);
    roles.putWorldbooks(roleId, 0, [{ id: "station", name: "雨城", enabled: true, entries: [
      { id: "blue", title: "候车室", enabled: true, visibility: "known", keywords: ["车站"], content: "蓝色的车站。" },
    ] }]);
    const id = rooms.create("等车", [roleId]).roomId;
    const { view, completed } = watch(rooms, id);
    const original = rooms.memoryOptions(id, roleId).items.find(row => row.sender === "user")!;
    rooms.setMemories(id, roleId, [original], view().version);
    rooms.submit(id, randomUUID(), "@阿澄 车站怎么走？", "phone");
    await started.promise;
    assert.match(wire[0]!.turnContext!, /绣了红梅/);
    if (operation === "改写原句")
      app.conversation.editLatestUserMessage(roleId, windowId, source.message.messageId, "我只带了书。");
    else rooms.presence(id, randomUUID(), f.secondId, true, "phone");
    release.resolve();
    const blocked = await until(() => {
      const last = view().turns.at(-1);
      return last?.status !== "generating" ? last : undefined;
    });
    assert.equal(blocked.status, "failed");
    assert.equal(wire.length, 1);
    assert.equal(blocked.content, "");
    rooms.revise(id, randomUUID(), blocked.turnId, blocked.revision, "regenerate");
    await completed(1, 2);
    assert.doesNotMatch(JSON.stringify(wire.slice(1)), /绣了红梅|我只带了书/);
  });
}

test("内置助手在群聊中不能调取管理档案、作者底稿和私聊历史", async t => {
  const wire: string[][] = [];
  const f = createRoomFixture({ async *stream(req) {
    wire.push(req.tools.map(tool => tool.name));
    yield { type: "text_delta", text: "看到了。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f, { rooms } = app.services;
  app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(
    "UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const mcp = app.services.resources.create({ kind: "mcp", name: "网页阅读离线样例",
    config: { command: process.execPath, args: [join(import.meta.dirname, "..", "fixtures", "web-reading-source.mjs"), "--serve"], env: {} },
  });
  app.services.resources.replaceBindings(roleId, [...app.services.resources.listBindings(roleId).map(binding => ({
    resourceId: binding.resourceId, capability: binding.capability, enabled: binding.enabled,
    ...(binding.modelName && { modelName: binding.modelName }),
  })),
    { capability: "mcp", resourceId: mcp.resourceId, enabled: true }]);
  app.conversation.submitMessage(roleId, windowId, {
    content: "帮我看一下角色资料。", channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  await app.conversation.waitForIdle(roleId);
  assert.ok(wire[0]?.includes("app_role_get"));
  assert.ok(wire[0]?.includes("app_material_read"));
  assert.ok(wire[0]?.includes("web_reading"));
  const id = rooms.create("现场", [roleId]).roomId;
  rooms.submit(id, randomUUID(), "说说看。");
  await watch(rooms, id).completed(1);
  assert.ok(wire[1]?.includes("memory_query"));
  assert.ok(!wire[1]?.some(name => /^app_|^(?:history_lookup|web_reading|material|state_update|memory_write)$/u.test(name)));
});
