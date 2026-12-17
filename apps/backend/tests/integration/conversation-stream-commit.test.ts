import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { StreamEventsInput } from "../../src/application/conversation/conversation-internal-types.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { appendStreamEvent } from "../../src/storage/conversation/stream-event.js";
import { StreamReplay } from "../../src/storage/conversation/stream-replay.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

function setup(t: TestContext) {
  const fixture = createFixture([]);
  const { roleId, windowId, app } = fixture;
  const lease = app.roleAccess.borrow(roleId);
  const { business } = lease.storage;
  const { db } = business;
  const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
  const store = new ConversationStore(db, roleId);
  const request = new EventEmitter(), frames: string[] = [];
  const response = Object.assign(new EventEmitter(), {
    writeHead() {}, end() {}, write(frame: string) { frames.push(frame); return true; },
  });
  const read = t.mock.method(StreamReplay.prototype, "listStreamEventsAfter");
  const done = app.conversation.streamEvents({ request, response, roleId, windowId, after: null, clientId: null } as unknown as StreamEventsInput);
  t.after(async () => {
    request.emit("close");
    await done;
    lease.release();
    await fixture.close();
  });
  function append(text: string, target: string | null = windowId) {
    const event = { windowId: target, executionId, type: "message_delta" as const, payload: { text }, now: new Date().toISOString() };
    return target === null ? appendStreamEvent(db, roleId, event) : store.appendStreamEvent(event);
  }
  return { db, append, read, frames, done, app, roleId };
}

test("stream_wakes_after_committed_transaction", async t => {
  const f = setup(t);
  f.db.transaction(() => {
    f.append("一");
    f.db.transaction(() => f.append("二"))();
    assert.deepEqual(f.frames, []);
    assert.equal(f.read.mock.callCount(), 1);
  })();
  // 较晚的回滚不能吞掉同批已提交的两条记录。
  assert.throws(f.db.transaction(() => { f.append("回滚"); throw new Error("ROLLBACK"); }));
  await tick();
  assert.equal(f.frames.length, 2);
  assert.match(f.frames[0]!, /一/u);
  assert.match(f.frames[1]!, /二/u);
  assert.equal(f.read.mock.callCount(), 2);
  f.append("三");
  await tick();
  assert.equal(f.frames.length, 3);
});

test("角色停止时释放已进入长等待的直聊连接", async t => {
  const f = setup(t);
  f.app.services.activity.requestStop(f.roleId);
  await f.done;
  assert.equal(f.read.mock.callCount(), 1);
  f.append("已断开");
  await tick();
  assert.deepEqual(f.frames, []);
});

test("stream_rollback_never_delivers_event", async t => {
  const f = setup(t);
  assert.throws(f.db.transaction(() => { f.append("回滚"); throw new Error("ROLLBACK"); }));
  f.append("内部", null);
  await tick();
  assert.deepEqual(f.frames, []);
  assert.equal(f.read.mock.callCount(), 1);
  f.append("已提交");
  await tick();
  assert.equal(f.frames.length, 1);
  assert.match(f.frames[0]!, /已提交/u);
  assert.doesNotMatch(f.frames[0]!, /回滚|内部/u);
});
