import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import Database from "better-sqlite3";
import { ConversationStreamHub } from "../../src/application/conversation/conversation-stream-hub.js";
import type { StreamEventsInput } from "../../src/application/conversation/conversation-internal-types.js";

class Response extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  writableNeedDrain = false;
  ids: number[] = [];
  writeHead() {}
  write(frame: string) {
    this.ids.push(Number(frame.split("\n")[0]!.slice(4)));
    return !this.writableNeedDrain;
  }
  end() { this.writableEnded = true; }
  destroy() { this.destroyed = true; }
}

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
    state, timeZone: undefined, schedule: () => true, inputStates: { clearClient() { clears++; } },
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
