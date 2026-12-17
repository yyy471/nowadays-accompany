import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendApp, type BackendApp } from "../../src/bootstrap/app.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import { ModelBindingMissingError } from "../../src/domain/errors.js";
import type { MemoryFormationInput } from "../../src/domain/memory.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

function form(input: MemoryFormationInput) {
  const first = input.evidence[0]!;
  return { operations: [{
    op: "create_event", localKey: "room", title: "车站见闻", summary: "等车的人说起下雨",
    occurredAtStart: first.occurredAt, experienceDate: first.localDate,
    evidenceIds: input.evidence.map(e => e.evidenceId),
  }] };
}

function read(app: BackendApp, id: string) {
  return app.roleAccess.withStore(id, ({ business }) => {
    const store = new MemoryStore(business.db);
    return {
      events: store.listEvents(id), evidence: store.listEvidence(id),
      rooms: store.pendingRoomEvidenceStats(id), messages: store.pendingMessageStats(id),
      mirrors: business.db.prepare("SELECT content FROM group_turn_mirrors ORDER BY seq").pluck().all(),
      retry: store.nextFailedRetryAt(id),
    };
  });
}

function seal(app: BackendApp, roomId: string, content: string) {
  const { rooms } = app.services;
  rooms.submit(roomId, randomUUID(), content);
  rooms.end(roomId, randomUUID());
}

async function until(check: () => boolean) {
  for (let n = 0; n < 200 && !check(); n++) await delay(10);
  assert.ok(check());
}

function live(t: TestContext, windowMs: number, model: (input: MemoryFormationInput) => unknown = form, now = () => new Date()) {
  const calls: MemoryFormationInput[] = [];
  const f = createFixtureWithModel({ async *stream() { throw new Error("UNEXPECTED_CHAT"); } }, {
    disableMemoryRuntime: false, memoryRoomMergeMs: windowMs, now,
    memoryModelFactory: () => ({ async form(input) { calls.push(input); return model(input); } }),
  });
  t.after(() => f.close());
  t.mock.method(f.app.conversation, "isRunning", () => true);
  const { roomId } = f.app.services.rooms.create("车站", [f.roleId]);
  return { ...f, roomId, calls };
}

test("sealed_room_turn_forms_memory_without_direct_chat", async t => {
  const { app, roomId, roleId, calls } = live(t, 120);
  seal(app, roomId, "下雨了。");
  seal(app, roomId, "先等车吧。");
  const before = read(app, roleId);
  assert.equal(before.rooms[0]?.count, 2);
  assert.deepEqual(before.messages, []);
  assert.equal(calls.length, 0);
  await until(() => read(app, roleId).events.length === 1);
  assert.deepEqual(calls.map(c => c.evidence.length), [2]);
  assert.deepEqual(read(app, roleId).rooms, []);
});

test("room_evidence_recovers_after_restart_before_kick", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { roomId } = f.app.services.rooms.create("车站", [f.roleId]);
  await f.app.close();
  // 丢掉提交后唤醒，确认投递也已结清再强制终止。重启不能依靠补投顺带触发。
  const script = `
    import { writeSync } from "node:fs";
    import { createBackendApp } from "./src/bootstrap/app.ts";
    import { parseBackendConfig } from "./src/bootstrap/config.ts";
    import { MemoryRuntime } from "./src/application/memory/memory-runtime.ts";
    const [root, roomId, roleId] = process.argv.slice(1);
    const app = createBackendApp(parseBackendConfig(["--app-root", root, "--port", "0"]), {
      disablePresetAssistant: true, timeZone: "Asia/Shanghai",
      memoryModelFactory: () => ({ async form() { throw new Error("UNEXPECTED_DRAIN"); } }),
    });
    MemoryRuntime.prototype.kick = () => {};
    app.conversation.isRunning = () => true;
    const { rooms } = app.services;
    rooms.submit(roomId, crypto.randomUUID(), "雨停了。");
    const turn = rooms.end(roomId, crypto.randomUUID()).turns[0];
    const pending = app.roleAccess.withStore(roleId, s => s.business.db.prepare(
      "SELECT COUNT(*) FROM evidence_processing WHERE status='pending'").pluck().get());
    if (turn.sealed && !turn.deliveryPending && pending === 1) writeSync(1, "COMMITTED_BEFORE_KICK");
    process.kill(process.pid, "SIGKILL");
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    script, f.root, roomId, f.roleId], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), windowsHide: true, encoding: "utf8", timeout: 15_000,
  });
  assert.ifError(child.error);
  assert.match(child.stdout, /COMMITTED_BEFORE_KICK/, child.stderr);
  assert.notEqual(child.status, 0);
  const app = createBackendApp(f.app.config, {
    disablePresetAssistant: true, modelPortFactory: () => f.model, timeZone: "Asia/Shanghai",
    memoryRoomMergeMs: 0, memoryModelFactory: () => ({ async form(input) { return form(input); } }),
  });
  try {
    await until(() => read(app, f.roleId).events.length === 1);
    assert.equal(read(app, f.roleId).evidence[0]?.processingStatus, "processed");
  } finally { await app.close(); }
});

test("room_delivery_retry_is_idempotent", async t => {
  const f = createRoomFixture();
  t.mock.method(f.app.conversation, "isRunning", () => true);
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("车站", [f.roleId]);
  const ack = t.mock.method(RoomStore.prototype, "acknowledge", () => { throw new Error("LOST_ACK"); });
  seal(f.app, roomId, "只听一次。");
  assert.ok(rooms.view(roomId).turns[0]!.deliveryPending);
  ack.mock.restore();
  rooms.end(roomId, randomUUID());
  assert.equal(rooms.view(roomId).turns[0]!.deliveryPending, false);
  const saved = read(f.app, f.roleId);
  assert.deepEqual(saved.mirrors, ["只听一次。"]);
  assert.equal(saved.evidence.length, 1);
  assert.equal(saved.rooms[0]?.count, 1);
});

test("room_evidence_only_reaches_witnesses", async t => {
  const f = createRoomFixture();
  t.mock.method(f.app.conversation, "isRunning", () => true);
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("车站", [f.roleId, f.secondId]);
  rooms.presence(roomId, randomUUID(), f.secondId, false);
  seal(f.app, roomId, "别忘了带伞。");
  rooms.presence(roomId, randomUUID(), f.secondId, true);
  assert.equal(read(f.app, f.roleId).evidence.length, 1);
  assert.deepEqual(read(f.app, f.secondId).evidence, []);
  assert.deepEqual(read(f.app, f.secondId).mirrors, []);
});

test("unsealed_or_regenerated_room_turn_is_not_digested", async t => {
  let n = 0;
  const f = createRoomFixture({ async *stream(request) {
    yield { type: "text_delta", text: request.system.includes("你是群聊导演") ? "{}" : "第" + (++n) + "版。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("车站", [f.roleId]);
  rooms.submit(roomId, randomUUID(), "说吧。");
  const last = () => rooms.view(roomId).turns[1];
  await until(() => last()?.status === "completed");
  const turn = last()!;
  assert.deepEqual(read(f.app, f.roleId).mirrors, ["说吧。"]);
  rooms.revise(roomId, randomUUID(), turn.turnId, turn.revision, "regenerate");
  await until(() => last()?.revision === 2 && last()?.status === "completed");
  assert.deepEqual(read(f.app, f.roleId).mirrors, ["说吧。"]);
  rooms.end(roomId, randomUUID());
  assert.notEqual(last()?.content, turn.content);
  assert.deepEqual(read(f.app, f.roleId).mirrors, ["说吧。", last()?.content]);
});

function scoped(t: TestContext) {
  const f = createRoomFixture();
  t.mock.method(f.app.conversation, "isRunning", () => true);
  const { app, roleId } = f;
  const lease = app.roleAccess.borrow(roleId);
  t.after(async () => { lease.release(); await f.close(); });
  const { business } = lease.storage;
  const store = new MemoryStore(business.db);
  const calls: MemoryFormationInput[] = [];
  const service = new MemoryService(store, { async form(input) { calls.push(input); return form(input); } },
    { timeZone: "Asia/Shanghai", retainWindowBaseMessages: 60 });
  const { roomId } = app.services.rooms.create("甲站", [roleId]);
  seal(app, roomId, "等车。");
  const stats = store.pendingRoomEvidenceStats(roleId)[0]!;
  const scope = { kind: "room" as const, roomId, throughSequence: stats.lastSequence };
  return { ...f, store, service, calls, scope, business };
}

test("room_batch_keeps_direct_retention_window", async t => {
  const { roleId, windowId, store, service, scope, business } = scoped(t);
  const ids = Array.from({ length: 60 }, () => business.submitMessage(roleId, windowId, {
    content: "直聊", sourcePlatform: "nowadays", submissionId: randomUUID(),
  }).message.messageId);
  registerMessageEvidence(business.db, { roleId, messageIds: ids, executionId: null });
  const result = await service.runPending(roleId, { scope });
  assert.deepEqual(result.organizedWindows, []);
  assert.deepEqual(result.organizedRooms, [{ roomId: scope.roomId, maxEvidenceSequence: scope.throughSequence }]);
  assert.equal(store.pendingMessageStats(roleId)[0]?.count, 60);
});

test("room_batch_does_not_consume_other_triggers", async t => {
  const { roleId, windowId, store, service, scope, business } = scoped(t);
  const { taskId } = business.createTask({ roleId, goal: "核对票价" });
  for (const kind of ["manual", "idle", "task_end"] as const) {
    store.enqueueTrigger({ roleId, kind, windowId, ...(kind === "task_end" && { taskId }) });
  }
  const before = store.listPendingTriggers(roleId);
  const result = await service.runPending(roleId, { scope, includeDeferred: true, includeRefinement: true });
  assert.equal(result.evidenceProcessed, 1);
  assert.deepEqual(result.triggerKinds, []);
  assert.deepEqual(store.listPendingTriggers(roleId), before);
  assert.equal((await service.runBatch(roleId, { scope, includeRefinement: true })).status, "none");
  assert.deepEqual(store.listPendingTriggers(roleId), before);
});

test("room_batches_keep_rooms_separate", async t => {
  const { app, roleId, store, service, calls, scope } = scoped(t);
  const second = app.services.rooms.create("乙站", [roleId]);
  seal(app, second.roomId, "换乘。");
  seal(app, scope.roomId, "后来。");
  await service.runPending(roleId, { scope });
  assert.deepEqual(calls.map(c => c.evidence.length), [1]);
  assert.deepEqual(store.pendingRoomEvidenceStats(roleId).map(s => s.roomId), [second.roomId, scope.roomId]);
  const result = await service.runPending(roleId);
  assert.equal(result.organizedRooms.length, 2);
  assert.deepEqual(calls.map(c => c.evidence.length), [1, 1, 1]);
});

test("room_memory_failure_respects_backoff", async t => {
  let at = Date.now();
  const { app, roomId, roleId, calls } = live(t, 0, () => { throw new Error("OFFLINE"); }, () => new Date(at));
  seal(app, roomId, "天黑了。");
  await until(() => !!read(app, roleId).retry);
  const retry = read(app, roleId).retry!;
  assert.equal(Date.parse(retry) - at, 30_000);
  at += 29_999;
  app.conversation.wakePendingWork(roleId);
  await delay(30);
  assert.equal(calls.length, 1);
  at++;
  app.conversation.wakePendingWork(roleId);
  await until(() => calls.length === 2);
  assert.equal(Date.parse(read(app, roleId).retry!) - at, 120_000);
});

test("群聊 defer 等新证据释放，空闲唤醒和旧序号不得反复领取", async t => {
  let first = true;
  const { app, roomId, roleId, calls } = live(t, 0, input => {
    if (!first) return form(input);
    first = false;
    return { operations: [{ op: "defer", evidenceIds: [input.evidence[0]!.evidenceId] }] };
  });
  seal(app, roomId, "等等。");
  await until(() => read(app, roleId).evidence[0]?.processingStatus === "deferred");
  app.conversation.wakePendingWork(roleId);
  await delay(30);
  assert.equal(calls.length, 1);
  seal(app, roomId, "可以了。");
  await until(() => read(app, roleId).events.length === 1);
  assert.deepEqual(calls.map(c => c.evidence.length), [1, 2]);
});

test("同房间积压满一批时提前整理，不等合并窗结束", async t => {
  const { app, roomId, roleId, calls } = live(t, 60_000);
  for (let i = 0; i < 20; i++) seal(app, roomId, "报站 " + i);
  await until(() => read(app, roleId).events.length === 1);
  assert.deepEqual(calls.map(c => c.evidence.length), [20]);
});

test("群聊缺少模型绑定时不空转，退避到期可在无新消息时恢复", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  t.mock.method(f.app.conversation, "isRunning", () => true);
  const { roomId } = f.app.services.rooms.create("车站", [f.roleId]);
  seal(f.app, roomId, "只说一次。");
  await f.app.close();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const missing = t.mock.method(ModelBindingResolver.prototype, "resolveMemory", (id: string) => {
    throw new ModelBindingMissingError(id, "memory_model");
  });
  const app = createBackendApp(f.app.config, {
    disablePresetAssistant: true, modelPortFactory: () => f.model, timeZone: "Asia/Shanghai",
    memoryRoomMergeMs: 0, memoryModelFactory: () => ({ async form(input) { return form(input); } }),
  });
  try {
    await delay(0);
    const attempts = missing.mock.calls.length;
    t.mock.timers.tick(29_999);
    await delay(0);
    assert.equal(missing.mock.calls.length, attempts);
    assert.equal(read(app, f.roleId).rooms[0]?.count, 1);
    missing.mock.restore();
    t.mock.timers.tick(1);
    await delay(0);
    assert.equal(read(app, f.roleId).events.length, 1);
  } finally {
    t.mock.timers.reset();
    await app.close();
  }
});

test("停止期间保留投递的群聊证据，重新活动后自动整理", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  t.mock.method(f.app.conversation, "isRunning", () => true);
  const { roomId } = f.app.services.rooms.create("车站", [f.roleId]);
  seal(f.app, roomId, "车来了。");
  await f.app.close();
  const app = createBackendApp(f.app.config, {
    disablePresetAssistant: true, modelPortFactory: () => f.model, timeZone: "Asia/Shanghai",
    memoryRoomMergeMs: 60_000, memoryModelFactory: () => ({ async form(input) { return form(input); } }),
  });
  try {
    app.services.activity.requestStop(f.roleId);
    await until(() => app.services.activity.view(f.roleId).state === "stopped");
    app.roleAccess.withStore(f.roleId, s => s.business.db.prepare(
      "UPDATE evidence_records SET created_at=? WHERE source_kind='group_turn'",
    ).run(new Date(Date.now() - 90_000).toISOString()));
    app.conversation.wakePendingWork(f.roleId);
    await delay(30);
    assert.equal(read(app, f.roleId).rooms.length, 1);
    app.services.activity.resume(f.roleId);
    await until(() => read(app, f.roleId).events.length === 1);
  } finally { await app.close(); }
});
