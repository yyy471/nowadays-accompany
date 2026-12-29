import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { segmentMessage } from "../../src/domain/message-segments.js";
import type { GroupRooms } from "../../src/application/conversation/group-rooms.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

test("群头像随房间保存，按需取图，覆盖和移除校验版本且不推进对话", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 48, height: 48, channels: 3, background: "teal" } }).png().toBuffer();
  const avatar = "data:image/png;base64," + png.toString("base64");
  const port = await listen(f.app.server, 0, "127.0.0.1");
  const base = "http://127.0.0.1:" + port + "/v1/rooms";
  const rooms = f.app.services.rooms;
  const other = rooms.create("另一个房间", [f.secondId]);
  assert.equal(other.avatarId, null);
  const write = (path: string, body: object) => fetch(base + path, {
    method: path ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const start = { name: "车站", roleIds: [f.roleId] };
  assert.equal((await write("", { ...start, avatar: "data:image/png;base64,AAAA" })).status, 400);
  assert.equal(rooms.list().length, 1);
  const created = await write("", { ...start, avatar });
  assert.equal(created.status, 201);
  const room = await created.json() as ReturnType<GroupRooms["view"]>;
  assert.ok(room.avatarId);
  const path = "/" + room.roomId + "/avatar";
  const source = base + path + "/" + room.avatarId;
  const image = await fetch(source);
  assert.equal(image.headers.get("content-type"), "image/webp");
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.equal((await sharp(bytes).metadata()).width, 48);
  assert.equal((await fetch(base + "/" + other.roomId + "/avatar/" + room.avatarId)).status, 404);
  const listing = await (await fetch(base)).text();
  assert.ok(listing.includes(room.avatarId) && !listing.includes("base64") && !listing.includes('"type":"Buffer"'));
  assert.equal((await write(path, { avatar: "invalid", metadataRevision: 0 })).status, 400);
  assert.equal((await fetch(source)).status, 200);
  const saved = await write(path, { avatar, metadataRevision: 0 });
  assert.equal(saved.status, 200);
  const next = rooms.view(room.roomId);
  assert.ok(next.avatarId && next.avatarId !== room.avatarId);
  assert.equal(next.version, room.version);
  assert.equal((await fetch(source)).status, 404);
  assert.equal((await write(path, { avatar: null, metadataRevision: 0 })).status, 409);
  assert.deepEqual(rooms.avatar(room.roomId, next.avatarId), bytes);
  await f.app.close();
  const reopened = createBackendApp(f.app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => f.model });
  try {
    const again = reopened.services.rooms;
    assert.equal(again.view(room.roomId).avatarId, next.avatarId);
    assert.deepEqual(again.avatar(room.roomId, next.avatarId), bytes);
    const removed = again.setAvatar(room.roomId, null, next.metadataRevision);
    assert.equal(removed.avatarId, null);
    assert.throws(() => again.avatar(room.roomId, next.avatarId!), { code: "ROOM_AVATAR_NOT_FOUND" });
  } finally { await reopened.close(); }
});

test("封存只能确认看到的末次发言，版本冲突不写入，重复回执不影响下一场", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const rooms = f.app.services.rooms;
  const { roomId } = rooms.create("确认封存", [f.roleId]);
  const port = await listen(f.app.server, 0, "127.0.0.1");
  const key = randomUUID();
  const submit = (turnId: string, revision?: number) =>
    fetch(`http://127.0.0.1:${port}/v1/rooms/${roomId}/end`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: key, turnId, revision }),
    }).then(response => response.status);
  rooms.submit(roomId, randomUUID(), "第一句");
  const latest = () => rooms.view(roomId).turns.at(-1)!;
  const first = latest();
  rooms.submit(roomId, randomUUID(), "刚收到的新消息");
  // 确认窗口停在第二句，避免导演自行推进到第三句。
  rooms.input(roomId, "confirm", true);
  const current = latest();
  assert.equal(await submit(first.turnId, first.revision), 409);
  assert.equal(await submit(current.turnId), 400);
  assert.equal(await submit(current.turnId, current.revision + 1), 409);
  assert.equal(latest().sealed, false);
  assert.equal(await submit(current.turnId, current.revision), 200);
  assert.equal(latest().sealed, true);
  rooms.submit(roomId, randomUUID(), "下一场");
  assert.equal(await submit(current.turnId, current.revision), 200);
  assert.equal(latest().sealed, false);
  assert.equal(await submit(latest().turnId, latest().revision), 409);
});

test("自动候选不能越过已经受理、正在等输入结束的直聊", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { conversation, services: { rooms } } = f.app;
  const { roleId, windowId } = f;
  const { roomId } = rooms.create("等候", [roleId]);
  conversation.updateInputState({ roleId, windowId, clientId: "c", typing: true });
  conversation.submitMessage(roleId, windowId, {
    content: "先看这里。", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  assert.equal(conversation.isRunning(roleId), false);
  rooms.submit(roomId, randomUUID(), "谁在？");
  assert.equal(rooms.view(roomId).waitReason, "ROLE_BUSY");
  assert.equal(rooms.isRunning(roleId), false);
  conversation.updateInputState({ roleId, windowId, clientId: "c", typing: false });
  await conversation.waitForIdle(roleId);
  assert.equal(f.app.services.messages.list(roleId, windowId, 0, 10).items.at(-1)?.sender, "assistant");
  rooms.input(roomId, "c", false);
  for (let i = 0; i < 100 && rooms.view(roomId).turns[1]?.status !== "completed"; i++) await delay(20);
  assert.equal(rooms.view(roomId).turns[1]?.status, "completed");
});

test("导演选定忙碌角色后等待同一棒，空闲时保留原场控且只消耗一次额度", async t => {
  let speaker = "", calls = 0;
  const f = createRoomFixture({ async *stream(req) {
    const director = req.system.includes("你是群聊导演");
    if (director) calls++;
    yield { type: "text_delta", text: director ? JSON.stringify({ nextSpeakerRoleId: speaker, beatIntent: "看天" }) : "晴了。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  speaker = f.secondId;
  let busy = true;
  const check = t.mock.method(f.app.conversation, "isRunning", (id: string) => id === speaker && busy);
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("等待", [f.roleId, speaker]);
  rooms.submit(roomId, randomUUID(), "天气怎样？");
  for (let i = 0; i < 100 && rooms.view(roomId).waitReason !== "ROLE_BUSY"; i++) await delay(25);
  assert.equal(rooms.view(roomId).waitReason, "ROLE_BUSY");
  rooms.presence(roomId, randomUUID(), speaker, true);
  const count = check.mock.calls.length;
  for (let i = 0; i < 100 && check.mock.calls.length === count; i++) await delay(25);
  assert.ok(check.mock.calls.length > count);
  busy = false;
  rooms.input(roomId, "test", false);
  for (let i = 0; i < 100 && rooms.view(roomId).turns[1]?.status !== "completed"; i++) await delay(25);
  const view = rooms.view(roomId);
  assert.equal(view.turns[1]?.speakerRoleId, speaker);
  assert.equal(view.turns[1]?.trigger, "director");
  assert.equal(view.turns[1]?.beatIntent, "看天");
  assert.equal(view.used, 1);
  assert.equal(calls, 1);
});

test("调度检查异常记录房间和递增的退避，不因输入事件并发重试", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const rooms = f.app.services.rooms;
  const { roomId } = rooms.create("故障恢复", [f.roleId]);
  const warnings = t.mock.method(console, "warn", () => {});
  const busy = t.mock.method(f.app.conversation, "isRunning", () => { throw new Error("模拟调度异常"); });
  rooms.submit(roomId, randomUUID(), "还在吗？");
  await delay(0);
  rooms.input(roomId, "a", false);
  rooms.input(roomId, "b", false);
  assert.equal(busy.mock.calls.length, 1);
  for (let i = 0; i < 100 && busy.mock.calls.length < 2; i++) await delay(25);
  const retries = warnings.mock.calls.filter(call => call.arguments[0] === "ROOM_SCHEDULER_FAILED");
  assert.deepEqual(retries.map(call => [call.arguments[1], call.arguments[2].delayMs]), [[roomId, 1000], [roomId, 2000]]);
  busy.mock.restore();
  rooms.nominate(roomId, randomUUID(), f.roleId, rooms.view(roomId).turns[0]!.turnId, 1);
  for (let i = 0; i < 100 && rooms.view(roomId).turns[1]?.status !== "completed"; i++) await delay(25);
  assert.equal(rooms.view(roomId).turns[1]?.status, "completed");
});

test("房间过场图只允许通过有效发言版本读取，撤回并重启后也失效",async t=>{
  const f = createRoomFixture(undefined,true);
  t.after(()=>f.close());
  const {rooms} = f.app.services;
  const {roomId} = rooms.create("雨后",[f.roleId,f.secondId]);
  rooms.submit(roomId,randomUUID(),"看屋檐。");
  for (let n=0;n<300 && rooms.view(roomId).turns[1]?.status!=="completed";n++) await delay(30);
  const turn=rooms.view(roomId).turns[1]!;
  const deadlines = t.mock.method(AbortSignal, "timeout");
  const scene=await rooms.generateScene(roomId,turn.turnId,turn.revision,"background");
  assert.ok(deadlines.mock.calls.some(call => call.arguments[0] === 240_000));
  assert.ok(!deadlines.mock.calls.some(call => call.arguments[0] === 120_000));
  deadlines.mock.restore();
  const asset=scene.turns[1]!.scene!.assetId;
  assert.ok(rooms.sceneAsset(roomId,asset).data.length);
  rooms.revise(roomId,randomUUID(),turn.turnId,turn.revision,"retract");
  const verify=(service:GroupRooms)=>assert.throws(()=>service.sceneAsset(roomId,asset),{code:"ROOM_ASSET_NOT_FOUND"});
  verify(rooms);
  await f.app.close();
  const reopened=createBackendApp(f.app.config,{disableMemoryRuntime:true,disablePresetAssistant:true,modelPortFactory:()=>f.model});
  try {verify(reopened.services.rooms);} finally {await reopened.close();}
});
test("重开旧房间修正店员和纸面文字的归属，保留段号与本人语气", async () => {
  const content = "店员：「请进。」\n纸条上写着“打烊”。\n“我们明天再来。”";
  const f = createRoomFixture({ async *stream(req) {
    yield { type: "text_delta", text: req.system.includes("你是群聊导演") ? "{}" : content };
    yield { type: "completed", stopReason: "stop" };
  } });
  let app = f.app;
  try {
    const rooms = app.services.rooms;
    const { roomId } = rooms.create("书店", [f.roleId, f.secondId]);
    rooms.submit(roomId, randomUUID(), "进门吧。");
    for (let n = 0; n < 120 && rooms.view(roomId).turns[1]?.status !== "completed"; n++) await delay(30);
    const turn = rooms.view(roomId).turns[1]!;
    assert.equal(turn.status, "completed");
    await app.close();
    // 复原旧版把署名、引文和说话都存成可配音片段的房间数据。
    const segments = segmentMessage(content, "phone").map(s => ({
      ...s, segmentId: turn.turnId + "/1/" + s.ordinal, voice: "旧语气",
    }));
    const db = new Database(join(app.config.dataRoot, "rooms", roomId, "room.sqlite"));
    try {
      // 还原 V0 的真实表集合，避免把新版本的投递与策略伪装成旧房间已有的授权。
      db.exec(`DROP TABLE room_continuity_facts; DROP TABLE room_continuity_index; DROP TABLE room_relation_pulses;
        DROP TABLE room_public_profiles; DROP TABLE room_summary_checkpoints;
        DROP TABLE room_interaction_resolutions; DROP TABLE room_interaction_parts;
        DROP TABLE room_fact_sources; DROP TABLE room_fact_events; DROP TABLE room_observation_index;
        DROP TABLE room_audience_events; DROP TABLE room_mobile_reads; DROP TABLE room_mobile_requests;
        DROP TABLE room_player_inputs; DROP TABLE room_interaction_witnesses; DROP TABLE room_open_interactions; DROP TABLE room_speaker_activity;
        DROP TABLE room_stage_evidence_outbox; DROP TABLE room_stage_policy;
        DROP TABLE room_published_units; DROP TABLE room_image_jobs;
        DROP TABLE room_presentation_acks; DROP TABLE room_effect_candidates;
        DROP TABLE room_deliveries; DROP TABLE room_scene_images;`);
      db.pragma("user_version = 0");
      db.prepare("UPDATE group_turns SET data=? WHERE turnId=?")
        .run(JSON.stringify({ ...turn, segments }), turn.turnId);
    } finally {
      db.close();
    }
    app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => f.model });
    const restored = app.services.rooms.view(roomId);
    assert.equal(restored.stageEvidencePolicy, "isolated");
    const saved = restored.turns[1]!.segments;
    assert.deepEqual(saved.map(s => s.segmentId), segments.map(s => s.segmentId));
    const guest = saved.find(s => s.text === "请进。");
    assert.equal(guest?.otherSpeaker, "店员");
    assert.equal(guest?.voice, undefined);
    const sign = saved.find(s => s.text === "打烊");
    assert.equal(sign?.kind, "narration");
    assert.equal(sign?.voice, undefined);
    assert.equal(saved.at(-1)?.voice, "旧语气");
  } finally {
    await app.close();
    await f.close();
  }
});

test("房间沿用在场表情的语气，同一角色只在换到另一张差分时起动作", async () => {
  let speaker = "";
  const f = createRoomFixture({ async *stream(req) {
    const text = req.system.includes("你是群聊导演")
      ? JSON.stringify({ nextSpeakerRoleId: speaker })
      : "“没事。”[[nd:sprite=欣喜;voice=严肃]]“真的？”\n“太好了。”";
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    speaker = f.roleId;
    const data = readFileSync(new URL("../../examples/role-materials/nowadays-files/outfits/everyday/home.webp", import.meta.url));
    const { appearance, roles, rooms } = f.app.services;
    const outfit = await appearance.importOutfit(speaker, {
      name: "日常", home: { fileName: "主页.webp", data },
      sprites: [{ fileName: "平静.webp", data }, { fileName: "欣喜.webp", data }],
    });
    await appearance.renameOutfit(speaker, outfit.outfitId, { spritePerformances: {
      [outfit.sprites[0]!.assetId]: { voice: "平和", motion: "nod" },
      [outfit.sprites[1]!.assetId]: { voice: "轻快", motion: "hop" },
    }});
    roles.setState(speaker, { state: { outfitId: outfit.outfitId } });
    const { roomId } = rooms.create("雨后", [speaker, f.secondId]);
    rooms.submit(roomId, randomUUID(), "花开了。");
    for (let n = 0; n < 120 && rooms.view(roomId).turns[1]?.status !== "completed"; n++) await delay(30);
    const turn = rooms.view(roomId).turns[1]!;
    assert.equal(turn.status, "completed");
    assert.deepEqual(turn.segments.map(s => [s.text, s.voice, s.spriteMotion]), [
      ["没事。", "平和", undefined], ["真的？", "轻快", "hop"], ["太好了。", "轻快", undefined],
    ]);
  } finally {
    await f.close();
  }
});

test("群聊 HTTP 从玩家发言、改点、末段确认到重启，证据只回流给见证者", async () => {
  const f = createRoomFixture();
  let app = f.app;
  try {
    let port = await listen(app.server, 0, "127.0.0.1");
    const request = async (route: string, body?: unknown) => {
      const res = await fetch("http://127.0.0.1:" + port + "/v1/rooms" + route, body === undefined ? {} : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
      });
      const value = await res.json();
      assert.ok(res.ok, JSON.stringify(value));
      return value as ReturnType<GroupRooms["view"]>;
    };
    const director = { resourceId: app.services.resources.listBindings(f.roleId)[0]!.resourceId, modelName: "offline-director" };
    const room = await request("", { name: "候车室", roleIds: [f.roleId, f.secondId], directorModelBinding: director });
    assert.equal(room.directorModelName, director.modelName);
    const path = "/" + room.roomId;
    const post = (route: string, body: unknown) => request(path + "/" + route, body);
    const wait = async (count: number) => {
      for (let n = 0; n < 120; n++) {
        const snap = await request(path);
        if (snap.turns.length === count && snap.turns.at(-1)?.status === "completed")
          return snap;
        await delay(30);
      }
      assert.fail("等待房间发言超时 " + JSON.stringify(await request(path)));
    };
    const message = { submissionId: randomUUID(), text: "我们在哪里碰面？" };
    await post("messages", message);
    await post("messages", message);
    const first = await wait(2), a = first.turns[1]!;
    assert.equal(a.speakerRoleId, f.roleId);
    assert.deepEqual(a.addressedTo, ["player"]);
    assert.equal(a.replyToTurnId, first.turns[0]!.turnId);
    assert.equal(a.segments[0]?.kind, "speech");
    assert.equal(first.used, 1);
    const nomination = { idempotencyKey: randomUUID(), basedOnTurnId: a.turnId, basedOnRevision: a.revision, roleId: f.secondId };
    await post("nominate", nomination);
    await post("nominate", nomination);
    assert.equal((await request(path)).turns.length, 2);
    const presented = { turnId: a.turnId, revision: a.revision, segmentId: a.segments.at(-1)!.segmentId };
    // 第二个见证者暂时不可写，房间交棒仍成功；重启按原编号补投。
    app.roleAccess.withStore(f.secondId,s=>s.business.db.exec("CREATE TRIGGER delay_room_delivery BEFORE INSERT ON group_turn_mirrors BEGIN SELECT RAISE(ABORT,'ROOM_TEST_BUSY'); END"));
    await post("presented", presented);
    await post("presented", presented);
    const next = await wait(3);
    assert.equal(next.turns[2]!.speakerRoleId, f.secondId);
    assert.equal(next.used, 1);
    const b = next.turns[2]!;
    assert.equal(b.replyToTurnId, a.turnId);
    assert.deepEqual(b.addressedTo, [f.roleId]);
    await post("regenerate", { turnId: b.turnId, revision: b.revision, idempotencyKey: randomUUID() });
    const replacement = await wait(3);
    assert.equal(replacement.turns[2]!.revision, 2);
    assert.equal(replacement.turns[2]!.turnId, b.turnId);
    assert.equal(replacement.used, 1);
    await post("retract", { turnId: b.turnId, revision: 2, idempotencyKey: randomUUID() });
    assert.equal((await request(path)).turns.at(-1)?.deleted, true);
    app.roleAccess.withStore(f.secondId,s=>s.business.db.exec("DROP TRIGGER delay_room_delivery"));
    const old = await request(path);
    const renamed = await post("rename", { name: "  新候车室  " });
    assert.deepEqual(renamed, { roomId: room.roomId, name: "新候车室", metadataRevision: old.metadataRevision + 1 });
    assert.deepEqual(await request(path), { ...old, ...renamed });
    assert.equal(app.services.rooms.list().find(item => item.roomId === room.roomId)?.name, "新候车室");
    await assert.rejects(post("rename", { name: " " }), /INVALID_REQUEST/);
    const before = next.turns.map(t => t.turnId);
    await app.close();
    app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => f.model });
    port = await listen(app.server, 0, "127.0.0.1");
    assert.equal((await request(path)).name, "新候车室");
    assert.equal((await request(path)).directorModelName, director.modelName);
    assert.deepEqual((await request(path)).turns.map(t => t.turnId), before);
    for (const id of [f.roleId, f.secondId])
      app.roleAccess.withStore(id, s => {
        const db = s.business.db;
        assert.equal((db.prepare("SELECT count(*) n FROM group_turn_mirrors WHERE turnId=?").get(a.turnId) as {
          n: number;
        }).n, 1);
        assert.equal((db.prepare("SELECT count(*) n FROM evidence_records WHERE source_kind='group_turn' AND source_id=?").get(a.turnId) as {
          n: number;
        }).n, 1);
        assert.equal(db.prepare("SELECT 1 FROM messages WHERE content=?").get(message.text), undefined);
        const record = db.prepare("SELECT execution_id,window_id FROM executions WHERE room_id=? AND status='completed' LIMIT 1").get(room.roomId) as {
          execution_id: string;
          window_id: string | null;
        };
        assert.equal(record.window_id, null);
        assert.ok(s.checkpoint.countCheckpoints(record.execution_id) > 0);
        assert.equal(db.prepare("SELECT 1 FROM group_turn_mirrors WHERE turnId=?").get(before[2]), undefined);
      });
    await post("presence", { idempotencyKey: randomUUID(), roleId: f.secondId, present: false });
    await post("messages", { submissionId: randomUUID(), text: "只有我们听到下一站。" });
    const alone = await wait(5);
    assert.deepEqual(alone.turns[3]!.witnesses, [f.roleId]);
    await post("presence", { idempotencyKey: randomUUID(), roleId: f.secondId, present: true });
    const hidden = alone.turns[3]!;
    assert.equal(app.roleAccess.withStore(f.secondId, s => s.business.db.prepare("SELECT 1 FROM group_turn_mirrors WHERE turnId=?").get(hidden.turnId)), undefined);
  }
  finally {
    await app.close();
    await f.close();
  }
});

test("空库、坏文件、坏末棒、缺文件和高版本隔离，重启不覆盖，修好可单房重试", async t => {
  const f = createRoomFixture();
  let app = f.app;
  t.after(async () => { await app.close(); await f.close(); });
  const rooms = app.services.rooms;
  const healthy = rooms.create("正常", [f.roleId]).roomId;
  const cases = ["empty", "corrupt", "turn", "missing", "future"].map(kind => {
    const id = rooms.create(kind, [f.roleId, f.secondId]).roomId;
    rooms.submit(id, randomUUID(), "保留原话");
    rooms.end(id, randomUUID());
    return { kind, id, path: join(app.config.dataRoot, "rooms", id, "room.sqlite") };
  });
  await app.close();
  const originals = cases.map(({ kind, path }) => {
    const original = readFileSync(path);
    if (kind === "missing") renameSync(path, path + ".bak");
    else if (kind === "empty" || kind === "corrupt") writeFileSync(path, kind === "empty" ? "" : "损坏");
    else {
      const db = new Database(path);
      try {
        if (kind === "future") db.pragma("user_version = 999");
        else db.exec("UPDATE group_turns SET data='{'");
      } finally { db.close(); }
    }
    return { original, damaged: existsSync(path) ? readFileSync(path) : null };
  });
  for (let round = 0; round < 2; round++) {
    app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => f.model });
    const port = await listen(app.server, 0, "127.0.0.1");
    const url = "http://127.0.0.1:" + port + "/v1/";
    assert.equal((await fetch(url + "roles/" + f.roleId + "/windows")).status, 200);
    assert.equal((await fetch(url + "rooms/" + healthy)).status, 200);
    for (const [i, { id, kind, path }] of cases.entries()) {
      const code = kind === "missing" ? "ROOM_STORAGE_MISSING" : kind === "future" ? "ROOM_VERSION_UNSUPPORTED" : "ROOM_STORAGE_DAMAGED";
      assert.throws(() => app.services.rooms.view(id), { code });
      const api = url + "rooms/" + id;
      assert.equal((await fetch(api)).status, 503);
      assert.equal((await fetch(api + "/retry", { method: "POST" })).status, 503);
      assert.deepEqual(existsSync(path) ? readFileSync(path) : null, originals[i]!.damaged);
      if (round === 1) {
        writeFileSync(path, originals[i]!.original);
        assert.equal((await fetch(api + "/retry", { method: "POST" })).status, 200);
        assert.equal(app.services.rooms.view(id).turns[0]!.content, "保留原话");
      }
    }
    await app.close();
  }
});

test("首位见证者持续失败时其他人按序收到两条，跨重启仅补投缺项", async t => {
  const f = createRoomFixture();
  let app = f.app;
  t.after(async () => { await app.close(); await f.close(); });
  const rooms = app.services.rooms;
  const { roomId } = rooms.create("投递", [f.roleId, f.secondId]);
  const mirrors = (id: string) => app.roleAccess.withStore(id, s => s.business.db
    .prepare("SELECT content FROM group_turn_mirrors WHERE roomId=? ORDER BY rowid").pluck().all(roomId));
  app.roleAccess.withStore(f.roleId, s => s.business.db.exec(
    "CREATE TRIGGER fail_first BEFORE INSERT ON group_turn_mirrors BEGIN SELECT RAISE(ABORT,'BUSY'); END"));
  for (const text of ["一", "二"]) {
    rooms.submit(roomId, randomUUID(), text);
    rooms.end(roomId, randomUUID());
  }
  assert.deepEqual(mirrors(f.roleId), []);
  assert.deepEqual(mirrors(f.secondId), ["一", "二"]);
  app.roleAccess.withStore(f.secondId, s => s.business.db.exec(
    "CREATE TRIGGER no_duplicate BEFORE INSERT ON group_turn_mirrors BEGIN SELECT RAISE(ABORT,'DUPLICATE'); END"));
  app.roleAccess.withStore(f.roleId, s => s.business.db.exec("DROP TRIGGER fail_first"));
  await app.close();
  app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => f.model });
  for (const id of [f.roleId, f.secondId]) assert.deepEqual(mirrors(id), ["一", "二"]);
  assert.ok(app.services.rooms.view(roomId).turns.every(turn => !turn.deliveryPending));
});

test("长房间按游标回看，八棒导演和语音精确定位，不遗漏长期旁听者的未摘要亲历", async t => {
  const f = createRoomFixture();
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("记录", [f.roleId, f.secondId]);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  db.db.transaction(() => {
    for (let seq = 1; seq <= 129; seq++) db.insert({
      turnId: "t" + seq, revision: 1, seq, speakerRoleId: f.roleId, name: "发言人", kind: "role", trigger: "director",
      content: String(seq), segments: [], assetId: null, status: "completed", witnesses: [f.roleId, f.secondId],
      sealed: true, deliveryPending: false, deleted: seq === 128, createdAt: new Date().toISOString(),
    });
  })();
  const snap = rooms.view(roomId);
  assert.equal(snap.turns.length, 40);
  assert.equal(snap.nextBefore, 90);
  assert.deepEqual(db.recent().map(turn => turn.seq), [121, 122, 123, 124, 125, 126, 127, 129]);
  const first = db.summaryBatch(f.secondId, [f.roleId], 10, 130, 60);
  assert.equal(first.length, 60);
  const history = first.concat(db.summaryBatch(f.secondId, [f.roleId], first.at(-1)!.seq, 130, 60));
  assert.equal(history.length, 118);
  assert.equal(history[0]?.seq, 11);
  assert.equal(history.at(-1)?.seq, 129);
  assert.equal(db.actorHistory(f.secondId, 130).length, 12);
  const reviewHistory = db.actorHistory(f.secondId, 130, 80);
  assert.equal(reviewHistory.length, 80);
  assert.equal(reviewHistory[0]?.seq, 49);
  assert.ok(reviewHistory.every(t => !t.deleted));
  assert.equal(rooms.speechTurn(roomId, "t1", 1)?.content, "1");
  assert.equal(rooms.speechTurn(roomId, "t1", 2), undefined);
  assert.equal(rooms.speechTurn(roomId, "t128", 1), undefined);
  const port = await listen(f.app.server, 0, "127.0.0.1");
  const api = "http://127.0.0.1:" + port + "/v1/rooms/" + roomId;
  const search = async (query: string, before?: number) => (await (await fetch(api + "/history/search", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, before, limit: 2, channel: "scene", speaker: "role:" + f.roleId })
  })).json()) as ReturnType<GroupRooms["history"]>;
  const matches = await search("12");
  assert.deepEqual(matches.turns.map(t => t.seq), [127, 129]);
  assert.equal(matches.nextBefore, 127);
  assert.deepEqual((await search("12", 127)).turns.map(t => t.seq), [125, 126]);
  assert.deepEqual((await search("128")).turns, []);
  const historyUrl = api + "/history?before=" + snap.nextBefore;
  assert.equal((await fetch(historyUrl + "&limit=81")).status, 400);
  const page = await (await fetch(historyUrl + "&limit=3")).json() as ReturnType<GroupRooms["history"]>;
  assert.deepEqual(page.turns.map(turn => turn.seq), [87, 88, 89]);
  assert.equal(page.nextBefore, 87);
  const abort = new AbortController();
  const response = await fetch(api + "/events", { signal: abort.signal });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function frame() {
    while (!buffer.includes("\n\n")) {
      const result = await reader.read();
      if (result.done) assert.fail("房间事件流提前断开");
      buffer += result.value;
    }
    const index = buffer.indexOf("\n\n");
    const event = buffer.slice(0, index);
    buffer = buffer.slice(index + 2);
    return event;
  }
  try {
    assert.match(await frame(), /event: snapshot/);
    assert.deepEqual(rooms.rename(roomId, "新名"), { name: "新名", roomId, metadataRevision: 1 });
    const metadata = await frame();
    assert.match(metadata, /event: metadata/);
    assert.doesNotMatch(metadata, /"turns"/);
    rooms.presence(roomId, randomUUID(), f.secondId, false);
    const delta = await frame();
    assert.match(delta, /event: delta/);
    assert.equal(JSON.parse(delta.split("data: ")[1]!).turns.length, 2);
    assert.equal(rooms.streamUpdate(roomId, -2).event, "snapshot");
  } finally { abort.abort(); await reader.cancel().catch(() => {}); }
});

test("旧版导演资源失效不会转自动，损坏房间仍能按目录修订解除引用", async t => {
  const f = createRoomFixture();
  let app = f.app;
  t.after(async () => { await app.close(); await f.close(); });
  const director = { resourceId: app.services.resources.listBindings(f.roleId)[0]!.resourceId, modelName: "offline-chat" };
  const missing = app.services.rooms.create("离线", [f.roleId, f.secondId], director).roomId;
  const orphan = app.services.rooms.create("旧版", [f.roleId, f.secondId], director).roomId;
  app.appStore.db.prepare("UPDATE group_rooms SET directorResourceId=NULL WHERE roomId=?").run(orphan);
  await app.close();
  const path = join(app.config.dataRoot, "rooms", missing, "room.sqlite");
  renameSync(path, path + ".bak");
  app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => f.model });
  const { rooms } = app.services;
  rooms.submit(orphan, randomUUID(), "不会自动切换");
  await delay(0);
  assert.equal(rooms.view(orphan).waitReason, "ROOM_DIRECTOR_UNAVAILABLE");
  assert.equal(rooms.view(orphan).turns.length, 1);
  assert.equal(rooms.setDirector(missing, null, 0).directorResourceId, null);
  assert.equal(existsSync(path), false);
  assert.throws(() => rooms.setDirector(missing, director, 0), { code: "ROOM_STATE_CHANGED" });
  assert.equal(rooms.setDirector(orphan, null, 0).directorModelName, null);
  assert.equal(rooms.setDirector(orphan, director, 1).metadataRevision, 2);
  assert.equal(rooms.view(orphan).directorResourceId, director.resourceId);
});
