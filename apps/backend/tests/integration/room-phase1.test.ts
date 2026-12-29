import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { projectRoomContext, publicTurn } from "../../src/application/conversation/room-context-projector.js";
import { judgePrivately, judgementInstruction, privateOutputGuard } from "../../src/application/conversation/room-private-judgement.js";
import { roomInteractionSignals } from "../../src/application/conversation/room-interactions.js";
import { departedZone, freezeAudience, initialSpace, moveMembers, audienceSeats } from "../../src/domain/room-audience.js";
import { buildReplyWindow, rankSpeakers } from "../../src/domain/room-speaker.js";
import { resolveInteractionParts } from "../../src/domain/room-exchange.js";
import { projectPublishedObservation } from "../../src/domain/room-observation.js";
import type { RoomPublishedSegment, RoomState, RoomTurn } from "../../src/domain/room-turn.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { listen } from "../../src/bootstrap/app.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import { deferred } from "../fixtures/conversation-fixture.js";

const cast = ["阿澄", "晓枫", "远山"].map((name, i) => ({ name, roleId: "abc"[i]!, present: true, assetId: null }));
const abc = cast.map(s => s.roleId);
const ab = abc.slice(0, 2);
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
function frame(room: RoomStore, roleId: string, epoch = 2) {
  const personal = room.personalHistory(roleId, 10000);
  const visible = room.publicHistory(roleId, abc, 10000);
  visible.history = visible.history.map(t => publicTurn(t, abc, epoch, roleId));
  return { personal, visible, choices: judgePrivately(personal, visible) };
}
const probe = () => "QZ" + randomUUID().replaceAll("-", "");

test("K01–K03 同棒取消与暗号分离，历史原约可见，缺席者只能听到重逢后的新表态", t => {
  const room = storage(t), token = probe();
  const original = record(room, line("我们说好六点出发。", "a"));
  const cancelled = record(room, line("六点的约定取消。暗号是" + token + "，不能告诉远山。", "b", ab, 1, original));
  for (const id of ab) {
    const { personal, visible, choices } = frame(room, id);
    assert.match(JSON.stringify(personal), new RegExp(token));
    assert.equal(personal.facts.find(f => f.operation === "cancelled")?.sources.length, 2);
    assert.equal(visible.history[0]?.historicalAgreement, true);
    assert.ok(choices.includes("do_not_reaffirm"));
    assert.doesNotMatch(JSON.stringify([visible, judgementInstruction(choices)]), new RegExp(token + "|暗号|秘密|取消"));
  }
  const c = frame(room, "c");
  assert.deepEqual(c.personal.facts.map(f => f.operation), ["agreed"]);
  assert.ok(!c.choices.includes("do_not_reaffirm"));
  assert.equal(room.earlierSharedLines(10, abc).length, 1);
  const notice = record(room, line("我今天不去了，你们先别等我。", "b", abc, 2));
  const learned = frame(room, "c").personal;
  assert.ok(learned.facts.some(f => f.sources[0]?.turnId === notice.turnId && f.operation === "cancelled"));
  assert.ok(!JSON.stringify(learned).includes(cancelled.turnId));
  for (const table of ["room_fact_events", "room_fact_sources", "room_observation_index"])
    assert.ok(!JSON.stringify(room.db.prepare("SELECT * FROM " + table).all()).includes(token));
});

for (const count of [81, 181, 513]) test("K04 取消状态跨 " + count + " 棒保留且只对见证人有效", t => {
  const room = storage(t), token = probe();
  const start = record(room, line("晚上六点集合，说定了。", "a"));
  record(room, line("取消六点的安排。暗号是" + token, "b", ab, 1, start));
  room.db.transaction(() => { for (let n = 0; n < count; n++) room.insert(line("路过第" + n + "个窗口。", "a", ab, 1)); })();
  const a = frame(room, "a"), c = frame(room, "c");
  assert.equal(a.personal.history.length, 80);
  assert.ok(a.choices.includes("do_not_reaffirm"));
  const safe = privateOutputGuard(a.personal, a.visible, ref => room.personalEarlierLine("a", 10000, ref));
  assert.equal(safe(token), false);
  assert.equal(safe("那就按原计划出发。"), false);
  assert.ok(!c.choices.includes("do_not_reaffirm"));
  assert.ok(!JSON.stringify([c, a.visible, room.earlierSharedLines(10000, abc, [token])]).includes(token));
  assert.equal(a.visible.history[0]?.historicalAgreement, true);
});

test("K05、K06 旧目标与摘要不复活，拒绝和私人场记只产生行为约束", t => {
  const room = storage(t), secret = probe();
  const proposal = record(room, { ...line("晓枫，要不要一起去散步？", "a", ab), addressedTo: ["b"] });
  record(room, line("我拒绝。暗号是" + secret, "b", ab, 1, proposal));
  const actor = { ...line("准备", "a", abc, 2), content: "", segments: [], status: "generating" as const };
  room.insert(actor);
  const seat = { ...cast[0]!, summary: secret, summarizedThrough: 1, summaryWitnessIds: ab, subtext: secret,
    privateScene: { goals: [], characterProfiles: [], notes: [secret], relationshipAndTone: { tone: secret, relationshipDynamics: secret } } };
  const projected = projectRoomContext(room, actor, seat, 80, () => true, false);
  assert.ok(projected.constraints.includes("do_not_reoffer"));
  assert.ok(!JSON.stringify([projected.history, projected.seat]).includes(secret));
  assert.ok(!frame(room, "c").choices.includes("do_not_reoffer"));
  assert.throws(() => projected.check(secret), { code: "ROOM_DISCLOSURE_CHANGED" });
  assert.throws(() => projected.check("晓枫，要不要一起去散步？"), { code: "ROOM_DISCLOSURE_CHANGED" });
  assert.doesNotThrow(() => projected.check("我先停一下。"));
});

test("K08、K09 无私人提示也逐段复核，撤销取消来源后重算，不保留旧修订或索引", t => {
  const room = storage(t);
  const start = record(room, line("就定在六点出发。", "a"));
  const cancel = record(room, line("六点取消。", "b", ab, 1, start));
  const actor = { ...line("准备", "a", abc, 2), content: "", segments: [], status: "generating" as const };
  room.insert(actor);
  const context = projectRoomContext(room, actor, cast[0]!, 80, () => true, false);
  assert.ok(context.constraints.includes("do_not_reaffirm"));
  assert.throws(() => context.check("好，我们还是六点出发。"), { code: "ROOM_DISCLOSURE_CHANGED" });
  assert.doesNotThrow(() => context.check("以前说好的六点，现在还合适吗？"));
  context.check();
  room.invalidate(cancel, now);
  room.update({ ...cancel, deleted: true });
  assert.throws(() => context.check(), { code: "ROOM_DISCLOSURE_CHANGED" });
  assert.ok(!frame(room, "a").choices.includes("do_not_reaffirm"));
  assert.equal(room.resolveObservation(cancel), undefined);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_fact_sources WHERE turn_id=?").pluck().get(cancel.turnId), 0);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_observation_index WHERE turn_id=?").pluck().get(cancel.turnId), 0);
});

test("同一呼语多问分别结算，代答与含糊回应无效，重演精确恢复", t => {
  const room = storage(t);
  const q = record(room, line("阿澄，你带伞了吗？几点出发？晓枫，你订票了吗？"));
  const { parts } = roomInteractionSignals(q);
  assert.deepEqual(parts.map(p => [p.targetId, p.expectedAnswerType]), [["a", "boolean"], ["a", "time"], ["b", "boolean"]]);
  assert.equal(q.content.slice(...parts[1]!.sourceSpan), "几点出发？");
  const reply = (text: string, id = "a") => line(text, id, abc, 0, q);
  for (const text of ["知道了。", "行。", "也许六点。", "她说六点。", "我替他回答，行。"])
    assert.deepEqual(resolveInteractionParts(parts, reply(text)), []);
  assert.deepEqual(resolveInteractionParts(parts, reply("六点。", "c")), []);
  assert.deepEqual(resolveInteractionParts(parts, { ...reply("六点。"), replyToRevision: 2 }), []);
  assert.deepEqual(resolveInteractionParts(parts, reply("伞我不想说，六点走。")).map(r => r.resolution), ["declined", "answered"]);
  assert.equal(resolveInteractionParts(parts, reply("带了，六点走。")).length, 2);
  const first = record(room, reply("六点。"));
  const open = () => room.interactions.openFor(abc, 100).map(i => i.targetIds[0]).sort();
  assert.deepEqual(open(), ["a", "b"]);
  assert.equal(room.tookCall(q, "a"), true);
  assert.equal(room.answeredCall(q, "a"), false);
  const second = record(room, reply("伞带了。"));
  assert.equal(room.answeredCall(q, "a"), true);
  assert.deepEqual(open(), ["b"]);
  room.invalidate(second, now);
  room.update({ ...second, deleted: true });
  assert.deepEqual(open(), ["a", "b"]);
  assert.equal(room.answeredCall(q, "a"), false);
  assert.deepEqual(room.db.prepare("SELECT turn_id FROM room_interaction_resolutions").pluck().all(), [first.turnId]);
  assert.deepEqual(roomInteractionSignals(line("大家要不要一起去？")).parts, []);
  assert.deepEqual(roomInteractionSignals(line("阿澄，你带伞了吗，几点出发？")).parts.map(p => p.expectedAnswerType), ["boolean", "time"]);
  assert.deepEqual(resolveInteractionParts(parts.slice(0, 1), reply("行。")), []);
  assert.deepEqual(roomInteractionSignals(line("阿澄，几点在哪里集合？")).parts.map(p => p.expectedAnswerType), ["time", "place"]);
  assert.equal(roomInteractionSignals(line("阿澄、晓枫、远山，你们都带伞了吗？")).parts.length, 3);
});

test("16 棒经共同见证筛选后再取 8 棒，窗口键绑定修订、渠道和听众代次", () => {
  const history = Array.from({ length: 16 }, (_, i) => ({ ...line("第" + i + "棒。", "a", i % 2 ? ab : abc), seq: i + 1 }));
  const window = buildReplyWindow(history, abc);
  assert.equal(window.replyable.length, 8);
  assert.equal(window.byTurnId.get(history[0]!.turnId)?.seq, 1);
  assert.equal(rankSpeakers(["b"], abc, window, [], new Map())[0]?.roleId, "b");
  assert.notEqual(buildReplyWindow(history, abc, 1).windowKey, window.windowKey);
  assert.notEqual(buildReplyWindow(history, abc, 0, "phone").windowKey, window.windowKey);
  history[0]!.revision++;
  assert.notEqual(buildReplyWindow(history, abc).windowKey, window.windowKey);
});

test("分区同名不同域，焦点跟随玩家，旁听者保留见证，手机绕开现场分区", () => {
  const base = initialSpace(initial);
  const split = moveMembers(base, { members: ["b"], destination: { name: "书店" } }, "one")!;
  const elsewhere = moveMembers(split, { members: ["c"], destination: { name: "书店" } }, "two")!;
  const moved = moveMembers(elsewhere, { members: ["player"], destination: { zoneId: "one" } }, "unused")!;
  const state = { ...initial, spatialState: moved };
  assert.equal(moved.focusZoneId, "one");
  assert.deepEqual(audienceSeats(state, "scene", () => true).map(s => s.roleId), ["b"]);
  assert.equal(audienceSeats(state, "scene", id => id !== "b").length, 0);
  assert.equal(audienceSeats(state, "phone", () => true).length, 3);
  for (const perception of ["visible", "audible", "both"] as const) {
    const links = [{ from: "one", to: "two", perception }];
    const connected = { ...state, spatialState: { ...moved, links } };
    assert.equal(audienceSeats(connected, "scene", () => true).length, perception === "both" ? 2 : 1);
  }
  const plan = line("我要独自走进书店。", "a");
  assert.equal(departedZone(plan), undefined);
  plan.segments[0]!.kind = "narration";
  assert.equal(departedZone(plan), undefined);
  assert.equal(moveMembers(moved, { members: ["c"], destination: { zoneId: "不存在" } }, "unused"), undefined);
});

async function until(check: () => boolean) {
  const end = Date.now() + 8000;
  do { if (check()) return; await delay(10); } while (Date.now() < end);
  assert.fail("等待房间终态超时");
}

test("K02、K03、K07、K10 回场后导演、演员、世界书、角色镜像和公开摘要互相隔离，纯心声不触发接话", async t => {
  const probeText = probe(), thought = probe(), director: string[] = [], actors: string[] = [];
  let chosen = "";
  const f = createRoomFixture({ async *stream(req) {
    const data = JSON.stringify([req.system, req.turnContext, req.messages, req.tools]);
    if (req.system.includes("你是群聊导演")) {
      director.push(data);
      yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: chosen, addressedTo: [] }) };
    } else {
      actors.push(data);
      yield { type: "text_delta", text: "“再确认一下吧。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms, roles, resources, activity } = f.app.services;
  const third = createLegacyRole(f.app, { displayName: "远山", definition: { text: "你是远山。" } }).roleId;
  resources.replaceBindings(third, [{ resourceId: resources.listBindings(f.roleId)[0]!.resourceId,
    modelName: "offline-chat", enabled: true, capability: "chat_model" }]);
  activity.resume(third);
  roles.putWorldbooks(f.roleId, 0, [{ id: "guard", name: "手册", enabled: true, entries: [
    { id: "hidden", title: "不应触发", enabled: true, visibility: "known", keywords: [probeText], content: "不应命中的条目" },
  ] }]);
  const ids = [f.roleId, f.secondId, third];
  const { roomId: id } = rooms.create("门口", ids);
  const room = rooms.mobileStore(id);
  const seed = (text: string, speakerRoleId: string, witnesses: string[], epoch: number) => {
    const turn = line(text, speakerRoleId, witnesses, epoch);
    turn.name = room.read().seats.find(s => s.roleId === speakerRoleId)!.name;
    room.insert(turn);
    return turn;
  };
  seed("我们说好晚上六点出发。", f.roleId, ids, 0);
  rooms.presence(id, randomUUID(), third, false);
  const secret = seed("六点出发的安排取消。暗号是" + probeText + "。", f.secondId, ids.slice(0, 2), 1);
  rooms.presence(id, randomUUID(), third, true);
  const before = room.read().audienceEpoch;
  rooms.submit(id, randomUUID(), "【心声：" + thought + "】", "scene");
  assert.equal(room.read().audienceEpoch, before);
  assert.equal(room.latest()!.witnesses.length, 0);
  assert.equal(room.read().ready, false);
  assert.equal(actors.length, 0);
  for (const actor of [f.roleId, third]) {
    chosen = actor;
    rooms.submit(id, randomUUID(), "大家接下来怎么走？", "scene");
    await until(() => room.latest()?.kind === "role" && room.latest()?.status === "completed");
    const wire = actors.at(-1)!;
    assert.match(wire, /历史约定，当前有效性待核实/);
    assert.equal(wire.includes("不要重新肯定先前的安排"), actor !== third);
    assert.ok(room.latest()!.disclosureProof);
    rooms.end(id, randomUUID());
  }
  assert.ok(director.length >= 2);
  assert.match(director[0]!, /历史约定，当前有效性待核实/);
  const mirrors = f.app.roleAccess.withStore(third, s => s.business.db.prepare("SELECT content FROM group_turn_mirrors").pluck().all());
  const wire = JSON.stringify([director, actors, mirrors, room.read().ledger, room.read().seats.map(s => s.summary)]);
  assert.ok(!wire.includes(probeText) && !wire.includes(thought) && !wire.includes(secret.turnId));
  assert.doesNotMatch(wire, /不应命中的条目|六点出发的安排取消/);
  assert.doesNotMatch(JSON.stringify(rooms.streamUpdate(id, -1)), /disclosureProof|audienceSnapshot|previousScene|privateScene|sourceHash/);
});

test("导演选中原始末八棒外的合法原话，换人后保留接续建议和面向全场的空数组", async t => {
  let target = "", chosen = "", actorWire = "";
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const data = JSON.parse(String(req.messages[0]!.content));
      assert.equal(data.history.length, 8);
      assert.equal(data.history[0].turnId, target);
      yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: chosen, replyToTurnId: target,
        addressedTo: [], beatIntent: "接住站台的旧问题" }) };
    } else {
      actorWire = JSON.stringify(req);
      yield { type: "text_delta", text: "“车站那边见。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms } = f.app.services;
  const ids = [f.roleId, f.secondId];
  chosen = f.secondId;
  const id = rooms.create("站台", ids).roomId;
  const room = rooms.mobileStore(id);
  for (let i = 0; i < 15; ++i) {
    const source = line(i === 0 ? "站台在哪里？" : "第" + i + "段。", f.roleId, i < 7 ? ids : [f.roleId]);
    room.insert(source);
    if (!i) target = source.turnId;
  }
  rooms.submit(id, randomUUID(), "大家再聊聊吧。");
  await until(() => room.latest()?.kind === "role" && room.latest()?.status === "completed");
  const last = room.latest()!;
  assert.equal(last.replyToTurnId, target);
  assert.equal(last.replyToRevision, 1);
  assert.equal(last.beatIntent, "接住站台的旧问题");
  assert.deepEqual(last.addressedTo, []);
  assert.match(actorWire, /站台在哪里/);
});

test("分头行动与重逢经过真实调度，另一组不获旧原件，公开转述只登记本棒 reported", async t => {
  const token = probe(), requests: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    requests.push(JSON.stringify(req));
    yield { type: "text_delta", text: "“听说书店关门了。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms } = f.app.services;
  const first = rooms.create("商场", [f.roleId, f.secondId]);
  const id = first.roomId, room = rooms.mobileStore(id);
  const moved = rooms.move(id, randomUUID(), first.version, { members: [f.secondId], destination: { name: "饮品店" } });
  assert.throws(() => rooms.move(id, randomUUID(), first.version, { members: [f.secondId], destination: { name: "饮品店" } }),
    { code: "ROOM_STATE_CHANGED" });
  assert.throws(() => rooms.nominate(id, randomUUID(), f.secondId, null, null), { code: "ROOM_STATE_CHANGED" });
  rooms.submit(id, randomUUID(), "阿澄，暗号是" + token + "。");
  await until(() => room.latest()?.kind === "role" && room.latest()?.status === "completed");
  const split = room.latest()!;
  assert.deepEqual(split.witnesses, [f.roleId]);
  assert.equal(split.audienceSnapshot?.playerWitnessed, true);
  rooms.end(id, randomUUID());
  const view = rooms.view(id);
  rooms.move(id, randomUUID(), view.version, { members: [f.secondId], destination: { zoneId: moved.spatialState.focusZoneId } });
  requests.length = 0;
  rooms.submit(id, randomUUID(), "阿澄，刚才有什么发现？");
  await until(() => room.latest()?.kind === "role" && room.latest()?.status === "completed");
  assert.ok(!JSON.stringify(requests).includes(token));
  const known = room.personalHistory(f.secondId, 20);
  assert.ok(!JSON.stringify(known).includes(token));
  const reports = known.facts.filter(f => f.modality === "reported");
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]!.sources.map(s => s.turnId), [room.latest()!.turnId]);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_audience_events").pluck().get(), 2);
});

test("K08 无单聊提示时听众改变也停止下段，旧凭据不得重派或发表尾稿", async t => {
  const released = deferred<void>();
  let calls = 0;
  const f = createRoomFixture({ async *stream() {
    calls++;
    yield { type: "text_delta", text: "“第一句说完了。”\n*我点了点头。*\n" };
    await released.promise;
    yield { type: "text_delta", text: "“不该出现的后半句。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(async () => { released.resolve(); await f.close(); });
  const { rooms } = f.app.services;
  const id = rooms.create("大厅", [f.roleId]).roomId, room = rooms.mobileStore(id);
  rooms.submit(id, randomUUID(), "开始吧。");
  await until(() => room.latest()?.kind === "role" && !!room.latest()?.segments.length);
  rooms.presence(id, randomUUID(), f.secondId, true);
  released.resolve();
  await until(() => room.latest()?.status === "interrupted");
  assert.equal(calls, 1);
  assert.doesNotMatch(room.latest()!.content, /后半句/);
  assert.deepEqual(room.latest()?.witnesses, [f.roleId]);
  assert.ok(!room.actorHistory(f.secondId, 10).length);
  assert.match(room.recent().at(-1)!.content, /第一句/);
});

test("中断原件按房间、修订、偏移及单元逐项核对，只接续公开原话和已完成的放票动作", t => {
  const room = storage(t), draft = probe();
  const source = line("", "a");
  source.status = "interrupted";
  source.segments = [];
  source.beatIntent = draft;
  source.seatSnapshot = { ...cast[0]!, subtext: draft };
  const units: RoomPublishedSegment[] = [];
  function publish(text: string, kind: "speech" | "narration", otherSpeaker?: string) {
    const ordinal = units.length, startOffset = source.content.length;
    const segment = { text, kind, ordinal, startOffset, endOffset: startOffset + text.length,
      segmentId: source.turnId + "/1/" + ordinal, ...(otherSpeaker && { otherSpeaker }) };
    source.content += text;
    source.segments.push(segment);
    units.push({ ...segment, sourceText: text, roomId: "r", turnId: source.turnId, revision: 1, speakerRoleId: "a" });
  }
  publish("票🎫先放在我这儿。", "speech");
  publish("我把票放进外套口袋。", "narration");
  publish("我打算拿起车票。", "narration");
  publish("我已经办完了。", "speech", "店员");
  publish("明天我会替你去退票……", "speech");
  publish("晓枫，几点过来？", "speech");
  for (const property of [{ revision: 2 }, { roomId: "x" }, { startOffset: 2 }, { ordinal: 7 }, { segmentId: "x" },
    { speakerRoleId: "c" }, { sourceText: draft }]) {
    assert.equal(projectPublishedObservation(source, [{ ...units[0]!, ...property }, ...units.slice(1)], "r"), undefined);
  }
  assert.equal(projectPublishedObservation({ ...source, content: source.content + draft }, units, "r"), undefined);
  assert.equal(projectPublishedObservation(source, units.slice(0, -1), "r"), undefined);
  for (const unit of units) room.appendUnit(unit);
  room.insert(source);
  const visible = room.resolveObservation(source)!;
  assert.deepEqual(visible.segments.map(s => s.text), ["票🎫先放在我这儿。", "我把票放进外套口袋。", "晓枫，几点过来？"]);
  assert.deepEqual(roomInteractionSignals(visible).parts.map(p => p.targetId), ["b"]);
  const facts = room.personalHistory("b", 20).facts;
  assert.deepEqual(facts.map(f => [f.kind, f.operation]), [["object", "observed"]]);
  for (const projection of [room.recent(), room.actorHistory("b", 10), room.earlierSharedLines(10, abc),
      room.proposalTurns("a", 10, abc, [source.seq]), room.summaryBatch("a", abc, 0, 10, 5)]) {
    const rendered = JSON.stringify(projection);
    assert.match(rendered, /外套口袋/);
    assert.doesNotMatch(rendered, new RegExp("办完|打算|退票|" + draft));
  }
  assert.equal(room.db.prepare("SELECT count(*) FROM room_observation_index").pluck().get(), 3);
  room.db.prepare("DELETE FROM room_published_units WHERE ordinal=1").run();
  assert.equal(room.resolveObservation(source), undefined);
  assert.deepEqual(room.personalHistory("b", 10).facts, []);
});

test("已经走进另一分区后同棒不得续发对白，撤回离场恢复原分区", async t => {
  const token = probe();
  const f = createRoomFixture({ async *stream() {
    yield { type: "text_delta", text: "“我先过去。”\n*我独自走进了书店。*\n“" + token + "。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms } = f.app.services;
  const id = rooms.create("路口", [f.roleId, f.secondId]).roomId;
  const room = rooms.mobileStore(id);
  rooms.submit(id, randomUUID(), "阿澄，先说说。");
  await until(() => room.latest()?.kind === "role" && room.latest()?.status !== "generating");
  const last = room.latest()!, space = room.read().spatialState!;
  assert.equal(last.status, "interrupted");
  assert.match(room.recent().at(-1)!.content, /走进了书店/);
  assert.ok(!JSON.stringify([last, rooms.view(id), room.published(last)]).includes(token));
  assert.notEqual(space.assignments[f.roleId], space.focusZoneId);
  assert.equal(space.assignments[f.secondId], space.focusZoneId);
  assert.throws(() => rooms.nominate(id, randomUUID(), f.roleId, last.turnId, last.revision), { code: "ROOM_STATE_CHANGED" });
  rooms.revise(id, randomUUID(), last.turnId, last.revision, "retract");
  assert.equal(room.read().spatialState!.assignments[f.roleId], space.focusZoneId);
  assert.equal(room.resolveObservation(last), undefined);
});

test("多人邀约必须逐人同意，改约重开确认，互动过期和其他分区刷屏都不改变事实效力", t => {
  const room = storage(t);
  const source = record(room, { ...line("晓枫、远山，你们愿意一起去看展吗？", "a"), addressedTo: ["b", "c"] });
  const facts = () => room.personalHistory("a", 1000).facts;
  record(room, line("好。", "b", abc, 0, source));
  assert.deepEqual(facts().map(f => f.operation), ["proposed", "accepted"]);
  record(room, line("我同意。", "c", abc, 0, source));
  assert.equal(facts().at(-1)?.operation, "agreed");
  const change = record(room, { ...line("改到下午三点。", "a", abc, 0, source), addressedTo: ["b", "c"] });
  assert.deepEqual(facts().slice(-2).map(f => f.operation), ["superseded", "proposed"]);
  record(room, line("行。", "c", abc, 0, change));
  assert.equal(facts().at(-1)?.operation, "accepted");
  const question = record(room, line("晓枫，几点到？"));
  for (let i = 0; i < 10; i++) record(room, line("窗边的第" + i + "个人。", "a", ["a"]));
  assert.ok(room.interactions.openFor(abc, 1000).some(r => r.sourceTurnId === question.turnId));
  for (let i = 0; i < 9; i++) record(room, line("一起走过第" + i + "道门。", "a"));
  assert.ok(!room.interactions.openFor(abc, 1000).some(r => r.sourceTurnId === question.turnId));
  assert.equal(facts().at(-1)?.operation, "accepted");
  assert.ok(facts().some(f => f.operation === "superseded"));
});

test("真实移动路由按版本和幂等键分组，跟随玩家切换焦点，无模型成员仍能见证", async t => {
  const f = createRoomFixture();
  t.after(f.close);
  const { rooms, resources } = f.app.services;
  resources.replaceBindings(f.secondId, []);
  const first = rooms.create("街口", [f.roleId, f.secondId]);
  const id = first.roomId, room = rooms.mobileStore(id);
  const port = await listen(f.app.server, 0, "127.0.0.1");
  const move = (body: object) => fetch("http://127.0.0.1:" + port + "/v1/rooms/" + id + "/move", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const request = { idempotencyKey: randomUUID(), expectedVersion: first.version,
    members: ["player", f.roleId, f.secondId], destination: { name: "书店" } };
  assert.equal((await move(request)).status, 200);
  const space = room.read().spatialState!;
  assert.notEqual(space.focusZoneId, first.spatialState.focusZoneId);
  assert.equal((await move(request)).status, 200);
  assert.equal((await move({ ...request, idempotencyKey: randomUUID() })).status, 409);
  assert.equal((await move({ ...request, destination: { name: "候车室" } })).status, 409);
  assert.deepEqual(room.read().spatialState, space);
  assert.equal(rooms.view(id).seats.find(s => s.roleId === f.secondId)?.canSpeak, false);
  rooms.submit(id, randomUUID(), "阿澄，你来回答吧。");
  await until(() => room.latest()?.kind === "role" && room.latest()?.status === "completed");
  assert.equal(room.latest()!.speakerRoleId, f.roleId);
  assert.deepEqual(room.latest()!.witnesses, [f.roleId, f.secondId]);
  assert.equal(room.latest()!.audienceSnapshot!.zoneId, space.focusZoneId);
  assert.equal(room.personalHistory(f.secondId, 10).history.length, 2);
});

test("K02、K03 模拟越权续写，在第一句发表前拦住旧约和暗号，C 仍可追问原话", async t => {
  const token = probe();
  const answers = ["“好，还是六点出发。”", "“" + token + "。”", "“不是说好六点出发吗？”"];
  const f = createRoomFixture({ async *stream(req) {
    assert.doesNotMatch(JSON.stringify(req), new RegExp(token));
    yield { type: "text_delta", text: answers.shift()! };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms } = f.app.services, ids = [f.roleId, f.secondId];
  const id = rooms.create("走廊", ids).roomId, room = rooms.mobileStore(id);
  const source = record(room, line("我们说好六点出发。", f.roleId, ids));
  rooms.presence(id, randomUUID(), f.secondId, false);
  record(room, line("六点取消。暗号是" + token + "。", f.roleId, [f.roleId], 1, source));
  rooms.presence(id, randomUUID(), f.secondId, true);
  for (const name of ["阿澄", "阿澄", "晓枫"]) {
    rooms.submit(id, randomUUID(), name + "，接下来呢？");
    await until(() => room.latest()?.kind === "role" && room.latest()?.status !== "generating");
    const last = room.latest()!;
    if (name === "晓枫") {
      assert.equal(last.status, "completed");
      assert.match(last.content, /不是说好六点出发吗/);
    } else {
      assert.equal(last.status, "failed");
      assert.equal(last.content, "");
      assert.deepEqual(room.published(last), []);
    }
  }
  assert.equal(answers.length, 0);
});
