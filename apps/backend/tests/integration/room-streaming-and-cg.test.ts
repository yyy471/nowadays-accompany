import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

type Fixture = ReturnType<typeof createRoomFixture>;
type Snapshot = ReturnType<Fixture["app"]["services"]["rooms"]["view"]>;
const ordered = "阿澄先说，晓枫接着说。";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(15);
  }
  assert.fail("等待房间事件超时 " + check.toString());
}

function storage(t: TestContext, f: Fixture, roomId: string) {
  const room = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"),
    f.app.services.rooms.list().find(r => r.roomId === roomId)!);
  t.after(() => room.db.close());
  return room;
}

function confirmation(snapshot: Snapshot) {
  const last = snapshot.turns.at(-1)!;
  return { turnId: last.turnId, revision: last.revision, throughOrdinal: last.segments.length - 1,
    finalSegmentId: last.segments.at(-1)!.segmentId };
}

async function api(f: Fixture) {
  const port = await listen(f.app.server, 0, "127.0.0.1");
  return (id: string, route: string, body: unknown) => fetch("http://127.0.0.1:" + port + "/v1/rooms/" + id + "/" + route,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("首段事务后可读，生成中与过期末段确认都不能交棒，正式末段确认只领取一次", async t => {
  const release = deferred<void>();
  let actors = 0;
  const f = createRoomFixture({ async *stream(req) {
    assert.ok(!req.system.includes("你是群聊导演"));
    if (++actors === 1) {
      for (const text of ["[阿澄 对 玩", "家] [[nd:voice=平静]]听", "见", "了。", "还没说完"])
        yield { type: "text_delta", text };
      await release.promise;
    } else yield { type: "text_delta", text: "我来接话。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { rooms } = f.app.services;
  const { roomId: id } = rooms.create("车站", [f.roleId, f.secondId]);
  const store = storage(t, f, id);
  const post = await api(f);
  const events: Snapshot[] = [];
  let version = 0;
  const off = rooms.subscribe(id, () => {
    const frame = rooms.streamUpdate(id, version);
    if ("turns" in frame.data) {
      version = frame.data.version;
      events.push(frame.data);
    }
  });
  t.after(async () => { off(); release.resolve(); await f.close(); });
  rooms.submit(id, randomUUID(), ordered);
  await until(() => !!store.latest()?.segments.length);
  const snap = rooms.view(id), first = snap.turns.at(-1)!;
  assert.equal(first.status, "generating");
  assert.equal(first.content, "听见了。");
  assert.equal(first.segments[0]?.voice, "平静");
  assert.equal(store.published(store.latest()!)[0]?.voiceEmotion, "平静");
  assert.equal(rooms.speechTurn(id, first.turnId, 1)?.segments[0]?.text, "听见了。");
  assert.equal(events.filter(e => e.turns.at(-1)?.segments.length && e.turns.at(-1)?.kind === "role").length, 1);
  assert.equal(events.at(-1)?.baseVersion, snap.version - 1);
  const send = async (value: Snapshot, expectedVersion = value.version) => {
    const response = await post(id, "presented", { ...confirmation(value), expectedVersion, clientId: "reader" });
    assert.equal(response.status, 200);
    return await response.json() as Snapshot;
  };
  assert.equal((await send(snap)).version, snap.version);
  assert.equal(store.db.prepare("SELECT through_ordinal FROM room_presentation_acks").pluck().get(), 0);
  assert.equal(actors, 1);
  release.resolve();
  await until(() => store.latest()?.status === "completed");
  const complete = rooms.view(id);
  assert.deepEqual(complete.turns.at(-1)?.segments[0], first.segments[0]);
  assert.equal(complete.turns.at(-1)?.segments.length, 2);
  assert.equal((await send(complete, snap.version)).turns.length, 2);
  assert.equal((await send(snap, complete.version)).turns.length, 2);
  assert.equal(store.db.prepare("SELECT through_ordinal FROM room_presentation_acks").pluck().get(), 1);
  rooms.input(id, "typing", true);
  await send(complete);
  assert.equal(rooms.view(id).turns.length, 2);
  rooms.input(id, "typing", false);
  await until(() => rooms.view(id).turns[2]?.status === "completed");
  await send(complete);
  assert.equal(actors, 2);
  assert.equal(store.latest()?.speakerRoleId, f.secondId);
  assert.equal(store.db.prepare("SELECT count(*) FROM room_effect_candidates WHERE turn_id=?").pluck().get(first.turnId), 0);
});

test("同一段从生成中变为正式末段仍需独立确认，点名覆盖旧版本且不触发自动导演", async t => {
  const release = deferred<void>();
  let calls = 0;
  const f = createRoomFixture({ async *stream(request) {
    assert.ok(!request.system.includes("你是群聊导演"));
    yield { type: "text_delta", text: "已经到了。" };
    if (!calls++) await release.promise;
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(async () => { release.resolve(); await f.close(); });
  const { rooms } = f.app.services;
  const id = rooms.create("等候", [f.roleId, f.secondId]).roomId;
  rooms.submit(id, randomUUID(), ordered);
  await until(() => !!rooms.view(id).turns[1]?.segments.length);
  const streaming = rooms.view(id), position = confirmation(streaming);
  rooms.progress(id, "a", position, streaming.version);
  release.resolve();
  await until(() => rooms.view(id).turns[1]?.status === "completed");
  const done = rooms.view(id);
  assert.deepEqual(confirmation(done), position);
  assert.equal(done.turns.length, 2);
  const named = rooms.nominate(id, randomUUID(), f.roleId, position.turnId, position.revision);
  assert.equal(rooms.progress(id, "a", position, done.version).turns.length, 2);
  rooms.progress(id, "a", position, named.version);
  await until(() => rooms.view(id).turns[2]?.status === "completed");
  assert.equal(rooms.view(id).turns[2]?.speakerRoleId, f.roleId);
  assert.equal(rooms.view(id).turns[2]?.trigger, "nomination");
  assert.equal(rooms.view(id).used, 1);
});

test("跨片书面引语保持旁白，受理新消息后丢弃草稿和候选，仅向见证者投递受限中断经历", async t => {
  const release = deferred<void>();
  let calls = 0;
  const f = createRoomFixture({ async *stream() {
    if (!calls++) {
      for (const text of ["“请勿靠近”", "这行", "字被雨淋湿了。\n", "“我听到了。”\n", "*她心想明天也许会来。*", "未发布草稿"])
        yield { type: "text_delta", text };
      await release.promise;
      yield { type: "text_delta", text: "迟到的结论。[[nd:scene]]{}[[/nd:scene]]" };
    } else yield { type: "text_delta", text: "好的。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { rooms } = f.app.services;
  const { roomId: id } = rooms.create("隔离", [f.roleId]);
  const room = storage(t, f, id);
  t.after(async () => { release.resolve(); await f.close(); });
  rooms.submit(id, randomUUID(), "看清了吗？");
  await until(() => (room.latest()?.segments.length ?? 0) >= 3);
  const before = room.latest()!;
  assert.equal(before.segments[0]?.kind, "narration");
  assert.match(before.content, /我听到了/);
  assert.doesNotMatch(before.content, /草稿/);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_effect_candidates").pluck().get(), 1);
  rooms.input(id, "c", true);
  assert.equal(room.latest()?.status, "generating");
  room.db.exec("CREATE TRIGGER reject_player BEFORE INSERT ON group_turns BEGIN SELECT RAISE(ABORT,'REJECTED'); END");
  assert.throws(() => rooms.submit(id, randomUUID(), "尚未受理。"), /REJECTED/);
  room.db.exec("DROP TRIGGER reject_player");
  assert.equal(room.latest()?.status, "generating");
  assert.equal(room.db.prepare("SELECT count(*) FROM room_effect_candidates").pluck().get(), 1);
  const received = rooms.submit(id, randomUUID(), "等一下。");
  release.resolve();
  const partial = received.turns[1]!;
  assert.equal(partial.status, "interrupted");
  assert.equal(partial.sealed, true);
  assert.equal(partial.content, before.content);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_effect_candidates WHERE turn_id=?").pluck().get(before.turnId), 0);
  assert.equal(rooms.speechTurn(id, before.turnId, 1), undefined);
  const mirror = (roleId: string) => f.app.roleAccess.withStore(roleId, s => s.business.db.prepare(
    "SELECT content,speakerName,source_status FROM group_turn_mirrors JOIN evidence_records ON source_id=turnId WHERE turnId=?")
    .get(before.turnId) as { content: string; speakerName: string; source_status: string } | undefined);
  assert.equal(mirror(f.roleId)?.source_status, "interrupted");
  assert.match(mirror(f.roleId)!.speakerName, /中断/);
  assert.equal(mirror(f.roleId)?.content, "我听到了。");
  assert.equal(mirror(f.secondId), undefined);
  await until(() => room.latest()?.seq === 4 && room.latest()?.status === "completed");
  assert.equal(room.find(before.turnId)?.content, before.content);
  const resumed = room.actorHistory(f.roleId, 5).find(turn => turn.turnId === before.turnId);
  assert.equal(resumed?.publicationKind, "interrupted");
  assert.equal(resumed?.content, "我听到了。");
  assert.doesNotMatch(JSON.stringify(resumed), /未发布草稿|心想|请勿靠近|迟到的结论/);
  assert.equal(room.earlierSharedLines(5, [f.roleId]).find(t => t.turnId === before.turnId)?.content, "我听到了。");
  assert.ok(!room.actorHistory(f.secondId, 5).some(turn => turn.turnId === before.turnId));
  room.db.prepare("UPDATE room_published_units SET data=json_set(data,'$.startOffset',-1) WHERE turn_id=? AND ordinal=0").run(before.turnId);
  assert.ok(!room.actorHistory(f.roleId, 5).some(turn => turn.turnId === before.turnId));
});

function delayedImages() {
  const fake = new FakeSceneImageGenerator({ background: { width: 80, height: 48 } });
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const f = createRoomFixture(undefined, true, { async generate(input) {
    const gate = deferred<void>();
    gates.push(gate);
    await gate.promise;
    // 模拟忽略取消、仍返回实际图片的上游。
    const { signal, ...request } = input;
    return fake.generate(request);
  } });
  async function close() { gates.forEach(gate => gate.resolve()); await f.close(); }
  return { f, gates, rooms: f.app.services.rooms, close };
}

test("群聊自动生图按发言角色授权和房间冷却；查阅旧图不触发任务，手动生成不受冷却限制", async t => {
  const { f, gates, rooms, close } = delayedImages();
  const room = rooms.create("候车厅", [f.roleId]).roomId;
  const store = storage(t, f, room);
  t.after(close);
  const settings = f.app.services.sceneImageSettings;
  const change = (autoGenerateEnabled: boolean, autoCooldownMinutes = 30) =>
    settings.save(f.roleId, { ...settings.get(f.roleId).settings!, autoGenerateEnabled, autoCooldownMinutes });
  async function next() {
    const before = rooms.view(room).turns.length;
    rooms.submit(room, randomUUID(), "说说这座车站。");
    await until(() => rooms.view(room).turns[before + 1]?.status === "completed");
    return rooms.view(room).turns[before + 1]!;
  }
  const first = await next();
  assert.equal(gates.length, 0);
  assert.equal(store.read().lastAutomaticImageAt, undefined);
  change(true);
  rooms.sceneOptions(room, first.turnId, first.revision);
  assert.equal(gates.length, 0);
  const second = await next();
  await until(() => gates.length === 1);
  gates[0]!.resolve();
  await until(() => !!store.find(second.turnId)?.scene);
  const last = store.read().lastAutomaticImageAt;
  assert.ok(last);
  const third = await next();
  assert.equal(gates.length, 1);
  const manual = rooms.generateScene(room, third.turnId, third.revision, "background");
  await until(() => gates.length === 2);
  gates[1]!.resolve();
  await manual;
  assert.equal(store.read().lastAutomaticImageAt, last);
  change(false, 0);
  await next();
  assert.ok(rooms.sceneAsset(room, store.find(second.turnId)!.scene!.assetId).data.length);
  assert.equal(gates.length, 2);
  change(true, 0);
  await next();
  await until(() => gates.length === 3);
});

test("两房异步过场图独立，生成期间可读可发声可交棒，迟到结果只写回原棒", async t => {
  const { f, gates, rooms, close } = delayedImages();
  const post = await api(f);
  const a = rooms.create("甲", [f.roleId, f.secondId]).roomId;
  const b = rooms.create("乙", [f.secondId]).roomId;
  const store = storage(t, f, a);
  t.after(close);
  rooms.submit(a, randomUUID(), ordered);
  rooms.submit(b, randomUUID(), "看看车站。");
  await until(() => [a,b].every(id => rooms.view(id).turns[1]?.status === "completed"));
  const snap = rooms.view(a), turn = snap.turns[1]!, other = rooms.view(b).turns[1]!;
  assert.deepEqual(rooms.sceneOptions(a, turn.turnId, 1).layers, ["background"]);
  await assert.rejects(rooms.generateScene(a, turn.turnId, 1, "full_scene"), { code: "ROOM_SCENE_LAYER_UNAVAILABLE" });
  const scene = await post(a, "scene", { turnId: turn.turnId, revision: 1, layer: "background" });
  assert.equal(scene.status, 202);
  assert.ok(["queued","generating"].includes((await scene.json() as Snapshot).imageJob!.status));
  const first = rooms.generateScene(a, turn.turnId, 1, "background");
  const second = rooms.generateScene(b, other.turnId, 1, "background");
  await until(() => gates.length === 2);
  assert.deepEqual(store.db.prepare("SELECT status,attempt FROM room_image_jobs").all(), [{ status: "generating", attempt: 1 }]);
  assert.equal(rooms.view(a).version, snap.version);
  rooms.progress(a, "c", { turnId: turn.turnId, revision: 1, throughOrdinal: 0 }, snap.version);
  assert.equal(store.db.prepare("SELECT through_ordinal FROM room_presentation_acks").pluck().get(), 0);
  t.mock.method(f.app.services.voice, "getVoice", () => ({ voice: { enabled: true } }));
  t.mock.method(f.app.services.voice, "preview", async () => ({ data: Buffer.from("spoken"), mediaType: "audio/wav" }));
  const speech = await post(a, "speech", { turnId: turn.turnId, revision: 1, segmentId: turn.segments[0]!.segmentId });
  assert.equal(await speech.text(), "spoken");
  rooms.progress(a, "c", confirmation(snap), snap.version);
  await until(() => rooms.view(a).turns[2]?.status === "completed");
  gates[1]!.resolve();
  const imageB = (await second).turns[1]!.scene!.assetId;
  assert.ok(!rooms.view(a).turns[1]?.scene);
  assert.throws(() => rooms.sceneAsset(a, imageB), { code: "ROOM_ASSET_NOT_FOUND" });
  const current = rooms.view(a);
  gates[0]!.resolve();
  const done = await first, imageA = done.turns[1]!.scene!.assetId;
  assert.notEqual(imageA, imageB);
  assert.equal(done.version, current.version);
  assert.ok(done.mediaVersion > current.mediaVersion);
  assert.equal(rooms.streamUpdate(a, current.version, current.mediaVersion).event, "snapshot");
  assert.deepEqual(done.turns.at(-1), current.turns.at(-1));
  assert.ok(rooms.sceneAsset(a, imageA).data.length);
  assert.throws(() => rooms.sceneAsset(b, imageA), { code: "ROOM_ASSET_NOT_FOUND" });
});

for (const action of ["regenerate","retract"] as const) test(action + " 立即废弃旧版发布、进度、语音、操作和迟到图片", async t => {
  const { f, gates, rooms, close } = delayedImages();
  const id = rooms.create("雨后", [f.roleId]).roomId;
  const store = storage(t, f, id);
  t.after(close);
  rooms.submit(id, randomUUID(), "出发吧。");
  await until(() => rooms.view(id).turns[1]?.status === "completed");
  const turn = store.latest()!;
  const work = rooms.generateScene(id, turn.turnId, 1, "background");
  await until(() => gates.length === 1);
  const post = await api(f);
  const speaking = deferred<void>(), finishSpeech = deferred<void>();
  t.mock.method(f.app.services.voice, "getVoice", () => ({ voice: { enabled: true } }));
  t.mock.method(f.app.services.voice, "preview", async () => {
    speaking.resolve();
    await finishSpeech.promise;
    return { data: Buffer.from("stale"), mediaType: "audio/wav" };
  });
  const speech = post(id, "speech", { turnId: turn.turnId, revision: 1, segmentId: turn.segments[0]!.segmentId });
  await speaking.promise;
  rooms.progress(id, "c", { turnId: turn.turnId, revision: 1, throughOrdinal: 0 });
  rooms.input(id, "c", true);
  rooms.revise(id, randomUUID(), turn.turnId, 1, action);
  finishSpeech.resolve();
  assert.equal((await speech).status, 404);
  assert.equal(rooms.speechTurn(id, turn.turnId, 1), undefined);
  assert.throws(() => rooms.progress(id, "c", { turnId: turn.turnId, revision: 1, throughOrdinal: 0 }), { code: "ROOM_STATE_CHANGED" });
  gates[0]!.resolve();
  await work;
  for (const table of ["room_published_units","room_presentation_acks","room_effect_candidates"])
    assert.equal(store.db.prepare("SELECT count(*) FROM " + table + " WHERE revision=1 AND turn_id=?").pluck().get(turn.turnId), 0);
  assert.equal(store.db.prepare("SELECT status FROM room_image_jobs").pluck().get(), "discarded");
  assert.equal(store.db.prepare("SELECT count(*) FROM room_scene_images").pluck().get(), 0);
  assert.ok(!store.latest()?.scene);
  rooms.input(id, "c", false);
  if (action === "regenerate") {
    await until(() => store.latest()?.revision === 2 && store.latest()?.status === "completed");
    assert.ok(store.published(store.latest()!).every(s => s.segmentId.startsWith(turn.turnId + "/2/")));
  } else {
    assert.equal(store.latest()?.deleted, true);
    assert.throws(() => rooms.revise(id, randomUUID(), rooms.view(id).turns[0]!.turnId, 1, "retract"), { code: "ROOM_STATE_CHANGED" });
  }
});

test("角色库提交 room_result_json 后强杀，重启两次只补交一次房间终态，演员仅调用一次", { timeout: 30000 }, async t => {
  const f = createRoomFixture();
  const id = f.app.services.rooms.create("断电", [f.roleId]).roomId;
  const store = storage(t, f, id);
  t.after(() => f.close());
  await f.app.close();
  // 在真实执行器返回与房间接收结果之间硬退出，不运行 finally、close 或任何补偿。
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { writeSync } from "node:fs";
    import { createBackendApp } from "./src/bootstrap/app.ts";
    import { parseBackendConfig } from "./src/bootstrap/config.ts";
    const [root, id, roleId] = process.argv.slice(1);
    const app = createBackendApp(parseBackendConfig(["--app-root", root, "--port", "0"]), {
      disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => ({ async *stream() {
        writeSync(1, "ACTOR_CALL\\n");
        yield { type: "text_delta", text: "车到了。\\n[[nd:voice=欣喜]]“这边走！”" };
        yield { type: "completed", stopReason: "stop" };
      } }),
    });
    const run = app.conversation.runRoomActor.bind(app.conversation);
    app.conversation.runRoomActor = async input => {
      const result = await run(input);
      const committed = app.roleAccess.withStore(roleId, s => !s.business.db.inTransaction &&
        s.business.db.prepare("SELECT room_result_json FROM executions WHERE room_id=? AND room_turn_id=? AND room_turn_revision=1 AND status='completed'")
          .pluck().get(id, input.turn.turnId));
      const turn = app.services.rooms.view(id).turns.at(-1);
      if (committed && JSON.parse(committed).text === result.text && JSON.parse(committed).tail.length === 1 &&
          turn.status === "generating" && turn.segments.length === 1)
        writeSync(1, "COMMITTED_BEFORE_ROOM");
      process.kill(process.pid, "SIGKILL");
      process.exit(98);
    };
    app.services.rooms.submit(id, crypto.randomUUID(), "到了吗？");
    setTimeout(() => process.exit(99), 10000);
  `, f.root, id, f.roleId], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), windowsHide: true, encoding: "utf8", timeout: 18000,
  });
  assert.ifError(child.error);
  assert.ok(child.signal === "SIGKILL" || (process.platform === "win32" && child.status === 1), child.stdout + child.stderr);
  assert.match(child.stdout, /COMMITTED_BEFORE_ROOM/, child.stderr);
  let calls = child.stdout.match(/ACTOR_CALL/g)?.length ?? 0;
  const before = store.latest()!;
  assert.equal(before.status, "generating");
  const units = store.published(before);
  assert.equal(units.length, 1);
  for (let i = 0; i < 2; i++) {
    const app = createBackendApp(f.app.config, {
      disableMemoryRuntime: true, disablePresetAssistant: true,
      modelPortFactory: () => ({ async *stream() { calls++; throw new Error("ACTOR_REPLAYED"); } }),
    });
    try {
      const snap = app.services.rooms.view(id), last = snap.turns.at(-1)!;
      assert.equal(snap.turns.length, 2);
      assert.equal(last.status, "completed");
      assert.equal(last.turnId, before.turnId);
      assert.equal(last.content, "车到了。\n“这边走！”");
      assert.equal(last.segments.at(-1)?.voice, "欣喜");
      const recovered = store.published(before);
      assert.equal(recovered.length, 2);
      assert.deepEqual(recovered[0], units[0]);
      assert.equal(recovered[1]?.segmentId, last.segments[1]?.segmentId);
      assert.equal(app.roleAccess.withStore(f.roleId, s => s.business.db.prepare(
        "SELECT count(*) FROM executions WHERE room_turn_id=? AND room_result_json IS NOT NULL").pluck().get(last.turnId)), 1);
    } finally { await app.close(); }
  }
  assert.equal(calls, 1);
});
