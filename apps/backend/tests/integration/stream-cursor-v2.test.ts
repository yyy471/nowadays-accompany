import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ConversationStreamCursorStore } from "../../src/storage/conversation/conversation-stream-cursor-store.js";
import { appendStreamEvent } from "../../src/storage/conversation/stream-event.js";
import { createFixture, createFixtureWithModel, GatedChatModel } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";

async function setup(t: TestContext) {
  const fixture = createFixture([]);
  const { app, roleId, windowId } = fixture;
  const lease = app.roleAccess.borrow(roleId);
  t.after(async () => { lease.release(); await fixture.close(); });
  const { business } = lease.storage;
  const { db } = business;
  const other = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" }).windowId;
  const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
  function append(target: string | null = windowId) {
    return appendStreamEvent(db, roleId, { windowId: target, executionId, now: new Date().toISOString(),
      type: "message_delta", payload: { delta: "一" } }).streamEventId;
  }
  const first = append(), foreign = append(other), gap = append(null), second = append(), third = append();
  const base = await start(fixture) + `/v1/roles/${roleId}/windows/${windowId}`;
  const cursors = new ConversationStreamCursorStore(db, roleId);
  const events = (query: string, last?: string) => fetch(base + "/events?" + query, {
    signal: AbortSignal.timeout(5000), ...(last === undefined ? {} : { headers: { "Last-Event-ID": last } }),
  });
  return { db, cursors, events, base, first, foreign, gap, second, third, windowId, append };
}

async function firstFrame(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let text = "";
    while (!text.includes("\n\n")) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      text += value;
    }
    const [id, event, data] = text.split("\n");
    assert.equal(event, "event: execution");
    return { id, payload: JSON.parse(data!.slice(6)) };
  } finally {
    await reader.cancel();
  }
}

test("V1 数值续传与 V2 同代双游标；另一窗口、空洞、负数、格式和上界均在发头前拒绝", async t => {
  const { events, first, second, third, gap, foreign } = await setup(t);
  const v1 = await firstFrame(await events("after=" + first, String(second)));
  assert.equal(v1.id, "id: " + third);
  assert.equal(v1.payload.streamEpoch, undefined);
  for (const [query, header] of [
    [`protocol=2&streamEpoch=1&after=${first}`, "1:" + second],
    [`streamEpoch=1&after=${second}`, "1:" + first],
    ["protocol=2", "1:" + second],
  ] as const) {
    const frame = await firstFrame(await events(query, header));
    assert.equal(frame.id, "id: 1:" + third);
    assert.equal(frame.payload.streamEventId, third);
    assert.equal(frame.payload.streamEpoch, 1);
  }
  const v2 = "protocol=2&streamEpoch=1&after=";
  const bad: [string, string?][] = [
    ["protocol=2&after=1"], ["streamEpoch=0&after=0"], ["streamEpoch=-1&after=0"],
    [v2 + "0&after=1"], [v2 + "0", "1"], [v2 + "0", "1:0:1"], [v2 + "0", "0:1"],
    [v2 + foreign, "1:" + second], [v2 + second, "1:" + gap], ["after=0", "1:1"],
  ];
  for (const value of [foreign, gap, -1, third + 1, "1.2", "1e1", "", "9007199254740992"]) {
    bad.push(["after=" + value], [v2 + value], [v2 + "0", "1:" + value]);
  }
  for (const [query, header] of bad) {
    const response = await events(query, header);
    assert.equal(response.status, 400, query + " " + header);
    const body = await response.json() as { error: { code: string } };
    assert.equal(body.error.code, "SSE_CURSOR_INVALID");
  }
});

test("惰性补齐旧库，分批推进保留线，跨代只重置，控制帧不占编号或写表，V1 仍可补读", async t => {
  const { db, cursors, events, base, first, second, third, windowId, append } = await setup(t);
  assert.equal(cursors.get(windowId)?.highWatermark, third);
  db.prepare("DELETE FROM conversation_stream_cursors WHERE window_id=?").run(windowId);
  const page = (await api(base, "GET", "/messages")).body;
  assert.deepEqual(page.streamCursor, { streamEpoch: 1, eventId: third });
  assert.equal(page.cursor, third);
  assert.equal(cursors.get(windowId)?.retainedAfter, 0);
  assert.throws(db.transaction(() => { append(); throw new Error("ABORT"); }), /ABORT/);
  assert.equal(cursors.get(windowId)?.highWatermark, third);
  assert.equal(cursors.advanceRetention(windowId, third, 1).retainedAfter, first);
  const state = cursors.advanceRetention(windowId, third, 1);
  assert.equal(state.retainedAfter, second);
  assert.throws(() => cursors.advanceRetention(windowId, third, 1001), /STREAM_POSITION_INVALID/);
  const count = () => db.prepare("SELECT count(*) FROM execution_stream_events").pluck().get();
  const before = count();
  async function reset(query: string, reason: string, epoch: number, last?: string) {
    const res = await events(query, last);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /^text\/event-stream/);
    assert.equal(await res.text(), `event: reset_required\ndata: ${JSON.stringify({ type: "reset_required", reason, streamEpoch: epoch })}\n\n`);
  }
  await reset("streamEpoch=1&after=" + first, "CURSOR_EXPIRED", 1);
  assert.equal((await firstFrame(await events("after=" + first))).id, "id: " + second);
  assert.equal((await firstFrame(await events("streamEpoch=1&after=" + second))).id, "id: 1:" + third);
  assert.equal(cursors.advance({ ...state, streamEpoch: 2 }), true);
  await reset("streamEpoch=1&after=" + third, "EPOCH_CHANGED", 2, "2:" + second);
  await reset("streamEpoch=2&after=" + third, "EPOCH_CHANGED", 2, "1:" + first);
  await reset("streamEpoch=3&after=0", "EPOCH_CHANGED", 2);
  assert.equal(count(), before);
  const next = append();
  assert.deepEqual((await api(base, "GET", "/messages")).body.streamCursor, { streamEpoch: 2, eventId: next });
  assert.equal(cursors.get(windowId)?.retainedAfter, second);
});

test("无新增事件时换代也唤醒已连接的空闲 V2 订阅", async t => {
  const { events, cursors, windowId, third } = await setup(t);
  const stream = await events("protocol=2&streamEpoch=1&after=" + third);
  assert.equal(stream.status, 200);
  cursors.advance({ ...cursors.get(windowId)!, streamEpoch: 2 });
  assert.equal(await stream.text(), 'event: reset_required\ndata: {"type":"reset_required","reason":"EPOCH_CHANGED","streamEpoch":2}\n\n');
});

test("窗口快照按客户端读取当前输出的 ACK；阅读与实播分别单调，越界和伪造归属不落库", async t => {
  const model = new GatedChatModel("第一句。\n第二句。\n第三句。\n未完成");
  const fixture = createFixtureWithModel(model);
  const { app, roleId, windowId } = fixture;
  t.after(async () => { model.release.resolve(); await fixture.close(); });
  const base = await start(fixture) + `/v1/roles/${roleId}/windows/${windowId}`;
  app.conversation.submitMessage(roleId, windowId, { content: "继续", submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await model.started.promise;
  const snapshot = async (id = "a") => (await api(base, "GET", "/messages?clientId=" + id)).body;
  const live = await snapshot();
  assert.deepEqual(live.streamCursor, { streamEpoch: 1, eventId: live.cursor });
  const { executionId, outputEpoch, segments } = live.activeReply as { executionId: string; outputEpoch: number; segments: unknown[] };
  assert.equal(outputEpoch, 1);
  assert.equal(segments.length, 3);
  assert.equal(live.presentationAck, null);
  const key = { executionId, outputEpoch, clientId: "a" };
  const ack = (fields: object) => api(base, "POST", "/presentation-ack", { ...key, throughOrdinal: 2, ...fields });
  const first = await ack({ lastAudioOrdinal: 1 });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ...key, windowId, throughOrdinal: 2, lastAudioOrdinal: 1, updatedAt: first.body.updatedAt });
  assert.equal((await ack({ throughOrdinal: 3 })).body.lastAudioOrdinal, 1);
  const latest = (await ack({ throughOrdinal: 2, lastAudioOrdinal: 2 })).body;
  assert.equal(latest.throughOrdinal, 3);
  assert.equal(latest.lastAudioOrdinal, 2);
  assert.deepEqual((await ack({ throughOrdinal: 1 })).body, latest);
  for (const invalid of [{ throughOrdinal: -1 }, { throughOrdinal: 1.5 }, { lastAudioOrdinal: 3 }, { outputEpoch: 0 },
    { clientId: " " }, { clientId: "a".repeat(129) }, { updatedAt: "伪造" }, { windowId: "other" }]) {
    const result = await ack(invalid);
    assert.equal(result.status, 400);
    assert.equal(errorCode(result), "PRESENTATION_ACK_INVALID");
  }
  for (const invalid of [{ throughOrdinal: 4 }, { outputEpoch: 2 }, { executionId: randomUUID() }]) {
    const result = await ack(invalid);
    assert.equal(result.status, 400);
    assert.equal(errorCode(result), "PRESENTATION_ACK_OUT_OF_RANGE");
  }
  assert.deepEqual((await snapshot()).presentationAck, latest);
  assert.equal((await snapshot("b")).presentationAck, null);
  assert.equal((await api(base, "GET", "/messages")).body.presentationAck, undefined);
  assert.deepEqual((await snapshot()).streamCursor, live.streamCursor);
  const frame = await firstFrame(await fetch(base + "/events?protocol=2&streamEpoch=1&after=" + (Number(live.cursor) - 1),
    { signal: AbortSignal.timeout(5000) }));
  assert.equal(frame.payload.type, "message_segments");
  assert.equal(frame.payload.outputEpoch, outputEpoch);
  model.release.resolve();
  await app.conversation.waitForIdle(roleId);
});
