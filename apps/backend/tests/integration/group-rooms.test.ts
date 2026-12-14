import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { segmentMessage } from "../../src/domain/message-segments.js";
import type { GroupRooms } from "../../src/application/conversation/group-rooms.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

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
      db.pragma("user_version = 0");
      db.prepare("UPDATE group_turns SET data=? WHERE turnId=?")
        .run(JSON.stringify({ ...turn, segments }), turn.turnId);
    } finally {
      db.close();
    }
    app = createBackendApp(app.config, { disablePresetAssistant: true, disableMemoryRuntime: true, modelPortFactory: () => f.model });
    const saved = app.services.rooms.view(roomId).turns[1]!.segments;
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
    assert.deepEqual(renamed, { ...old, name: "新候车室" });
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
