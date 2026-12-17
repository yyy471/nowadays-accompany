import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { StreamReplay } from "../../src/storage/conversation/stream-replay.js";
import Database from "better-sqlite3";
import { ConversationStreamHub } from "../../src/application/conversation/conversation-stream-hub.js";
import { ConversationStreamWake } from "../../src/application/conversation/conversation-stream-wake.js";
import type { StreamEventsInput } from "../../src/application/conversation/conversation-internal-types.js";

class Response extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  writableNeedDrain = false;
  ids: number[] = [];
  heartbeats = 0;
  writeHead() {}
  write(frame: string) {
    if (frame.startsWith(": heartbeat")) { this.heartbeats++; return true; }
    this.ids.push(Number(frame.split("\n")[0]!.slice(4)));
    return !this.writableNeedDrain;
  }
  end() { this.writableEnded = true; }
  destroy() { this.destroyed = true; }
}

function subscription(t: TestContext) {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE execution_stream_events(stream_event_id INTEGER PRIMARY KEY, role_id TEXT, window_id TEXT,
    execution_id TEXT, event_type TEXT, payload_json TEXT, created_at TEXT)`);
  const state = { activeStreams: new Map<() => void, string>(), closed: false };
  const wake = new ConversationStreamWake();
  const wait = t.mock.method(wake, "wait");
  const read = t.mock.method(StreamReplay.prototype, "listStreamEventsAfter");
  let leases = 0;
  const hub = new ConversationStreamHub({
    state, streamWake: wake, timeZone: undefined, schedule: () => true, inputStates: { clearClient() {} },
    roleAccess: { borrow: () => {
      leases++;
      return { storage: { business: { db } }, release() { leases--; } } as ReturnType<ConstructorParameters<typeof ConversationStreamHub>[0]["roleAccess"]["borrow"]>;
    } },
  });
  t.after(() => { hub.closeStreams("r"); wake.close(); db.close(); });
  function start(windowId = "w", blocked = false) {
    const response = new Response();
    response.writableNeedDrain = blocked;
    const request = new EventEmitter();
    const done = hub.streamEvents({ roleId: "r", windowId, after: 0, clientId: null, request, response } as unknown as StreamEventsInput);
    return { response, request, done };
  }
  function append(windowId = "w", notify = true) {
    db.prepare("INSERT INTO execution_stream_events VALUES(NULL,'r',?,'e','message_delta','{}','now')").run(windowId);
    if (notify) wake.notify({ roleId: "r", windowId });
  }
  return { start, append, read, wait, wake, hub, state, leases: () => leases };
}

test("stream_idle_does_not_poll_every_100ms", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = subscription(t);
  f.start();
  for (let i = 0; i < 100; ++i) { t.mock.timers.tick(100); await Promise.resolve(); }
  assert.equal(f.read.mock.callCount(), 1);
  assert.equal(f.wait.mock.calls[0]!.arguments[3], 15_000);
});

test("stream_heartbeat_recovers_missing_notification", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = subscription(t);
  const { response } = f.start();
  f.append("w", false);
  t.mock.timers.tick(14_999);
  await tick();
  assert.deepEqual(response.ids, []);
  t.mock.timers.tick(1);
  await tick();
  await tick();
  assert.deepEqual(response.ids, [1]);
  assert.equal(response.heartbeats, 1);
});

test("stream_append_between_read_and_wait_is_not_lost", async t => {
  const f = subscription(t);
  const wait = ConversationStreamWake.prototype.wait.bind(f.wake);
  f.wait.mock.mockImplementationOnce((...args) => {
    f.append();
    return wait(...args);
  });
  const { response } = f.start();
  await tick();
  assert.deepEqual(response.ids, [1]);
});

test("stream_backpressure_advances_cursor_once", async t => {
  const f = subscription(t);
  f.append();
  const { response } = f.start("w", true);
  f.append();
  response.writableNeedDrain = false;
  response.emit("drain");
  await tick();
  await tick();
  assert.deepEqual(response.ids, [1, 2]);
  assert.equal(f.read.mock.calls[1]!.arguments[1], 1);
});

test("stream_slow_subscriber_does_not_block_other_windows", async t => {
  const f = subscription(t);
  const slow = f.start("w", true), fast = f.start("other");
  f.append();
  f.append();
  f.append("other");
  await tick();
  assert.deepEqual(slow.response.ids, [1]);
  assert.deepEqual(fast.response.ids, [3]);
});

test("stream_close_releases_waiters_and_lease", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = subscription(t);
  const a = f.start(), b = f.start();
  const signal = f.wait.mock.calls[0]!.arguments[2];
  assert.equal(getEventListeners(signal, "abort").length, 1);
  a.request.emit("close");
  await a.done;
  assert.equal(f.leases(), 1);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  f.hub.closeStreams("r");
  await b.done;
  assert.equal(f.leases(), 0);
  assert.equal(f.state.activeStreams.size, 0);
  assert.equal(f.wake["roles"].size, 0);
  t.mock.timers.tick(30_000);
  assert.equal(f.read.mock.callCount(), 2);
});

test("直聊慢订阅者按 drain 逐帧恢复，不阻塞其他窗口，分页让出事件循环并释放租约", async t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE execution_stream_events(stream_event_id INTEGER PRIMARY KEY, role_id TEXT, window_id TEXT,
    execution_id TEXT, event_type TEXT, payload_json TEXT, created_at TEXT);
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<405)
    INSERT INTO execution_stream_events SELECT n,'r','w','e','message_delta','{}','now' FROM ids;`);
  const state = { activeStreams: new Map<() => void, string>(), closed: false };
  let leases = 0, clears = 0;
  const hub = new ConversationStreamHub({
    state, streamWake: new ConversationStreamWake(), timeZone: undefined, schedule: () => true, inputStates: { clearClient() { clears++; } },
    roleAccess: { borrow: () => {
      leases++;
      return { storage: { business: { db } }, release() { leases--; } } as ReturnType<ConstructorParameters<typeof ConversationStreamHub>[0]["roleAccess"]["borrow"]>;
    } },
  });
  function start(response: Response, after = 0) {
    return hub.streamEvents({ roleId: "r", windowId: "w", after, clientId: "c",
      request: new EventEmitter(), response } as unknown as StreamEventsInput);
  }
  const slow = new Response(), fast = new Response();
  slow.writableNeedDrain = true;
  const waiting = start(slow);
  const active = start(fast);
  assert.deepEqual(slow.ids, [1]);
  assert.equal(fast.ids.length, 200);
  slow.emit("drain");
  await tick();
  assert.deepEqual(slow.ids, [1, 2]);
  assert.equal(fast.ids.length, 400);
  await tick();
  assert.deepEqual(fast.ids, Array.from({ length: 405 }, (_, i) => i + 1));
  fast.emit("close");
  await active;
  assert.equal(leases, 1);
  hub.closeStreams("r");
  await waiting;
  assert.equal(slow.listenerCount("drain"), 0);
  assert.equal(slow.destroyed, true);
  const resumed = new Response();
  resumed.writableNeedDrain = true;
  const reconnect = start(resumed, 2);
  assert.deepEqual(resumed.ids, [3]);
  resumed.emit("error", new Error("断开"));
  await reconnect;
  const stopping = new Response();
  stopping.writableNeedDrain = true;
  const shutdown = start(stopping, 404);
  state.closed = true;
  for (const cleanup of state.activeStreams.keys()) cleanup();
  await shutdown;
  assert.equal(stopping.destroyed, true);
  assert.equal(state.activeStreams.size, 0);
  assert.equal(clears, 4);
  assert.equal(leases, 0);
  await assert.rejects(start(new Response(), 999));
  assert.equal(leases, 0);
});
