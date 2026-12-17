import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { EmbeddingPort } from "../../src/application/memory/memory-hybrid-search.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixtureWithModel, deferred, ScriptedChatModel, seedEvent, type Fixture } from "../fixtures/conversation-fixture.js";

const reply: ModelEvent[] = [{ type: "text_delta", text: "收到新消息。" }, { type: "completed", stopReason: "stop" }];
const timing = { timeout: 10_000 };

function setup(t: TestContext, blockedCall = 1, scripts = [reply], timeout = 30_000) {
  const model = new ScriptedChatModel(scripts);
  const started = deferred<AbortSignal>(), release = deferred<void>();
  const calls: string[][] = [];
  const port: EmbeddingPort = {
    modelKey: "offline:cancellation",
    async embed(texts, signal) {
      calls.push([...texts]);
      if (calls.length === blockedCall) {
        assert.ok(signal);
        started.resolve(signal);
        // 故意不理会取消。旧轮必须在端口返回之前就完成收尾。
        await release.promise;
      }
      return texts.map(() => new Float32Array([1, 0]));
    },
  };
  const f = createFixtureWithModel(model, {
    embeddingPort: port, embeddingBatchSize: 1, embeddingQueryTimeoutMs: timeout,
    embeddingBatchTimeoutMs: timeout, typingMs: 30_000,
  });
  t.after(async () => { release.resolve(); await f.close(); });
  const query = (sql: string) => f.app.roleAccess.withStore(f.roleId, s => s.business.db.prepare(sql).all());
  const submit = (content: string) => f.app.conversation.submitMessage(f.roleId, f.windowId, {
    content, sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  const typing = (value: boolean) => f.app.conversation.updateInputState({
    roleId: f.roleId, windowId: f.windowId, clientId: "test", typing: value,
  });
  return { ...f, model, calls, started: started.promise, release: () => release.resolve(), submit, typing, query };
}

function seed(f: Fixture, title = "江边的灯塔") {
  return seedEvent(f, { title, content: title, summary: "那天我们一起去了" + title, occurredAt: "2026-11-03T01:00:00.000Z" });
}

test("auto_recall_aborts_query_embedding_on_supersede", timing, async t => {
  const f = setup(t);
  f.submit("还记得那天的灯塔吗？");
  const signal = await f.started;
  f.submit("先说新的安排。");
  assert.equal(signal.aborted, true);
  await f.app.conversation.waitForIdle(f.roleId, 2500);
  assert.equal(f.model.requests.length, 1);
  assert.match(JSON.stringify(f.model.requests[0]!.messages), /新的安排/u);
  assert.deepEqual(f.query("SELECT status FROM executions ORDER BY rowid"), [{ status: "superseded" }, { status: "completed" }]);
});

test("auto_recall_aborts_online_backfill", timing, async t => {
  const f = setup(t, 2);
  seed(f);
  seed(f, "江边的渡口");
  const controller = new AbortController();
  const result = f.app.services.memory.searchHybrid(f.roleId, { query: "江边" }, { mode: "auto", signal: controller.signal });
  const signal = await f.started;
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(signal.aborted, true);
  f.release();
  await tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.app.services.memory.isBackfilling(f.roleId), false);
  assert.deepEqual(f.query("SELECT * FROM memory_search_embeddings"), []);
  assert.deepEqual(f.query("SELECT * FROM retrieval_queries"), []);
});

test("aborted_recall_never_falls_back_to_fts", timing, async t => {
  const f = setup(t);
  const memory = f.app.services.memory;
  const fallback = t.mock.method(memory, "search");
  const controller = new AbortController();
  const run = () => memory.searchHybrid(f.roleId, { query: "江边" }, { mode: "auto", signal: controller.signal });
  const result = run();
  await f.started;
  controller.abort(new Error("TEST_SUPERSEDED"));
  await assert.rejects(result, /TEST_SUPERSEDED/u);
  await assert.rejects(run(), /TEST_SUPERSEDED/u);
  assert.equal(f.calls.length, 1);
  assert.equal(fallback.mock.callCount(), 0);
});

test("embedding_timeout_still_uses_fts", timing, async t => {
  const f = setup(t, 1, [reply], 20);
  const event = seed(f);
  const memory = f.app.services.memory;
  const fallback = t.mock.method(memory, "search");
  const result = await memory.searchHybrid(f.roleId, { query: "江边的灯塔" }, { mode: "auto", signal: new AbortController().signal });
  assert.equal((await f.started).aborted, true);
  assert.equal(fallback.mock.callCount(), 1);
  assert.equal(result.items[0]?.id, event.eventId);
});

test("aborted_recall_does_not_record_delivery", timing, async t => {
  const f = setup(t);
  seed(f);
  f.submit("还记得江边的灯塔吗？");
  await f.started;
  f.typing(true);
  f.submit("等等。");
  await f.app.conversation.waitForQuiescent(f.roleId, 2500);
  assert.deepEqual(f.query("SELECT * FROM retrieval_queries"), []);
  assert.deepEqual(f.query("SELECT * FROM memory_recalls"), []);
  assert.equal(f.model.requests.length, 0);
});

test("room_actor_abort_cancels_recall", timing, async t => {
  const f = setup(t);
  const rooms = f.app.services.rooms;
  const { roomId } = rooms.create("岸边", [f.roleId]);
  rooms.submit(roomId, randomUUID(), "还记得江边的灯塔吗？");
  const signal = await f.started;
  rooms.stopRole(f.roleId);
  assert.equal(signal.aborted, true);
  await tick();
  assert.equal(rooms.isRunning(f.roleId), false);
  assert.equal(rooms.view(roomId).turns.at(-1)?.status, "interrupted");
  assert.deepEqual(f.query("SELECT * FROM retrieval_queries"), []);
  assert.equal(f.model.requests.length, 0);
});

test("typing_does_not_abort_active_recall", timing, async t => {
  const f = setup(t);
  f.submit("一起去灯塔吧。");
  const signal = await f.started;
  f.typing(true);
  assert.equal(signal.aborted, false);
  f.release();
  await f.app.conversation.waitForIdle(f.roleId);
  assert.equal(f.model.requests.length, 1);
  assert.equal(signal.aborted, false);
});

test("late_embedding_result_cannot_resume_execution", timing, async t => {
  const f = setup(t);
  f.submit("旧请求");
  await f.started;
  f.submit("新请求");
  await f.app.conversation.waitForIdle(f.roleId, 2500);
  f.release();
  await tick();
  assert.equal(f.model.requests.length, 1);
  assert.deepEqual(f.query("SELECT e.status FROM retrieval_queries q JOIN executions e USING(execution_id)"), [{ status: "completed" }]);
});

test("步骤补召回也由原执行取消，迟到结果不能进入工具续轮", timing, async t => {
  const f = setup(t, 2, [[
    { type: "tool_call", callId: "step", name: "task_control", arguments: { action: "progress", note: "检查版权页版次" } },
    { type: "completed", stopReason: "tool_calls" },
  ], reply]);
  f.submit("帮我估价。");
  const signal = await f.started;
  assert.match(f.calls[1]![0]!, /检查版权页版次/u);
  f.typing(true);
  f.submit("先暂停。");
  assert.equal(signal.aborted, true);
  await f.app.conversation.waitForQuiescent(f.roleId, 2500);
  f.release();
  await tick();
  assert.equal(f.model.requests.length, 1);
  assert.equal(f.query("SELECT * FROM retrieval_queries").length, 1);
});
