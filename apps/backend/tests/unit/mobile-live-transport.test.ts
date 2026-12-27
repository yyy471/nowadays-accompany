import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { MockAgent } from "undici";
import { LiveRejected, type LiveSignal } from "../../src/domain/mobile-live.js";
import { OpenAiLiveTransport } from "../../src/model/mobile-live-transport.js";

const sessions = "https://api.openai.com/v1/live/sessions";
const sessionId = "live_test-123";
const apiKey = "offline-key";
const audio = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=msid:stream mic\r\na=ssrc:15 msid:stream mic\r\n";
const channel = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const video = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
const offer = audio + channel;
const instructions = "离线角色";
const created = { session: { id: sessionId, instructions }, transport: { type: "webrtc", sdp: audio } };

class Socket extends EventTarget {
  readyState = 0;
  sent: string[] = [];
  closes = 0;
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  message(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
  send(text: string) { this.sent.push(text); }
  close() { this.closes++; this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

function offline(t: TestContext, timeoutMs = 5_000) {
  const agent = new MockAgent({ enableCallHistory: true });
  agent.disableNetConnect();
  t.after(() => agent.close());
  const post = () => agent.get("https://api.openai.com").intercept({ method: "POST", path: "/v1/live/sessions" });
  const routes: string[] = [], sockets: string[] = [];
  const socket = new Socket();
  let autoOpen = false;
  const events: LiveSignal[] = [];
  const controller = new AbortController();
  const { signal } = controller;
  const transport = new OpenAiLiveTransport({
    async resolve(target) {
      routes.push(target);
      return { dispatcher: agent, route: { kind: "direct", reason: "off" } };
    },
  }, {
    timeoutMs,
    openSocket(url, init) {
      sockets.push(url);
      assert.equal(init.dispatcher, agent);
      assert.deepEqual(init.headers, { authorization: "Bearer " + apiKey });
      if (autoOpen) queueMicrotask(() => socket.open());
      return socket;
    },
  });
  const create = (sdp = offer) => transport.create({ apiKey, offer: sdp, instructions, signal });
  const attach = (id = sessionId) => transport.attach({ sessionId: id, apiKey, signal }, event => events.push(event));
  const connect = () => { autoOpen = true; return attach(); };
  return { agent, post, create, attach, connect, controller, events, routes, sockets, socket };
}

test("代理选择尚未结束就取消拨号，核验点早于真实出站，零次 HTTP 调用", async t => {
  const agent = new MockAgent({ enableCallHistory: true });
  agent.disableNetConnect();
  t.after(() => agent.close());
  let proceed!: () => void;
  let cancelled = false;
  const wait = new Promise<void>(resolve => { proceed = resolve; });
  const transport = new OpenAiLiveTransport({
    async resolve() {
      await wait;
      return { dispatcher: agent, route: { kind: "direct", reason: "off" } };
    },
  });
  const creating = transport.create({
    apiKey, offer, instructions, signal: new AbortController().signal,
    beforeDispatch: () => { if (cancelled) throw new LiveRejected("MOBILE_CALL_CANCELLED"); },
  });
  cancelled = true;
  proceed();
  await assert.rejects(creating, { code: "MOBILE_CALL_CANCELLED" });
  assert.equal(agent.getCallHistory()!.lastCall(), undefined);
});

test("解析代理失败或超时没有发出请求，不冻结通话额度", async () => {
  for (const hang of [false, true]) {
    let dispatched = false;
    const transport = new OpenAiLiveTransport({
      async resolve() {
        if (hang) await sleep(50);
        throw new Error("private route");
      },
    }, { timeoutMs: 10 });
    await assert.rejects(transport.create({ apiKey, offer, instructions, signal: new AbortController().signal,
      beforeDispatch: () => { dispatched = true; } }),
      { name: "LiveRejected", code: "MOBILE_CALL_UNAVAILABLE" });
    assert.equal(dispatched, false);
  }
});

test("Live 只向官方端点发送受限的建会参数，允许单音轨及可选数据通道", async t => {
  const { create, post, agent, routes } = offline(t);
  post().reply(201, created).times(2);
  for (const sdp of [offer, audio]) {
    assert.deepEqual(await create(sdp), { sessionId, answer: audio });
    const call = agent.getCallHistory()!.lastCall()!;
    assert.equal(call.fullUrl, sessions);
    assert.equal(call.headers?.authorization, "Bearer " + apiKey);
    assert.equal(call.headers?.["content-type"], "application/json");
    assert.deepEqual(JSON.parse(call.body!), {
      session: {
        model: "gpt-live-1.2", instructions, store: false, delegation: { type: "client" },
        client: { data_channel: { allowed_client_events: ["session.close"], allowed_server_events: [] } },
      },
      transport: { type: "webrtc", sdp },
    });
  }
  assert.deepEqual(routes, [sessions, sessions]);
});

test("Live 本地拒绝异常媒体、预留视频、多音轨和重复数据通道，取消后不发起请求", async t => {
  const { create, attach, routes, controller } = offline(t);
  for (const sdp of ["", "v=0\r\n" + channel, offer + video, offer + video.replace("9", "0"), offer + channel,
    offer + "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", audio + "a=ssrc:33 msid:stream mic2\r\n",
    audio + "m=text 9 UDP/TLS/RTP/SAVPF 98\r\n", audio + "m=application 9 RTP/AVP 96\r\n",
    offer + "\rm=video 9 anything 1", offer + "a=".repeat(40_000)]) {
    await assert.rejects(create(sdp), { name: "LiveRejected", code: "MOBILE_CALL_OFFER_INVALID" });
  }
  await assert.rejects(attach("../other?token=private"), /MOBILE_CALL_CONTROL_UNAVAILABLE/);
  controller.abort();
  await assert.rejects(create(), LiveRejected);
  await assert.rejects(attach(), /MOBILE_CALL_CONTROL_UNAVAILABLE/);
  assert.deepEqual(routes, []);
});

test("Live 仅明确拒绝可按未建会结算，其余响应与网络异常不泄露原文、不跟随重定向或重试", async t => {
  const { post, create, agent } = offline(t);
  for (const code of [400, 401, 403, 422, 429]) {
    post().reply(code, { error: { message: "private" } });
    await assert.rejects(create(), { name: "LiveRejected",
      code: [401, 403].includes(code) ? "MOBILE_CALL_ACCESS_DENIED" : "MOBILE_CALL_REJECTED" });
  }
  for (const code of [200, 307, 408, 409, 500, 503]) {
    post().reply(code, created, { headers: { location: "https://other.invalid/" } });
    await assert.rejects(create(), { name: "Error", message: "MOBILE_CALL_CREATE_UNKNOWN" });
  }
  for (const answer of ["{private", "p".repeat(262145), { session: { id: "live_invalid/other" } }]) {
    post().reply(201, answer);
    await assert.rejects(create(), { name: "Error", message: "MOBILE_CALL_CREATE_UNKNOWN" });
  }
  post().replyWithError(new Error("private"));
  await assert.rejects(create(), { name: "Error", message: "MOBILE_CALL_CREATE_UNKNOWN" });
  assert.equal(agent.getCallHistory()!.calls().length, 15);
  agent.assertNoPendingInterceptors();
});

test("Live 已建会但应答损坏只保留供挂断的编号，发出后取消须按结果未知处理", async t => {
  const { post, create, controller, agent } = offline(t);
  post().reply(201, { ...created, transport: { type: "webrtc", sdp: audio + video } });
  assert.deepEqual(await create(), { sessionId, answer: "" });
  post().reply(201, created).delay(100);
  const pending = create();
  await sleep(0);
  controller.abort(new Error("private cancellation"));
  await assert.rejects(pending, { name: "Error", message: "MOBILE_CALL_CREATE_UNKNOWN" });
  assert.equal(agent.getCallHistory()!.calls().length, 2);
});

test("Live 控制连接只挂接原会话，丢弃反射音频和委托，只送一次关闭并等待最终累计用量", async t => {
  const { connect, socket, routes, sockets, events } = offline(t);
  const control = await connect();
  assert.deepEqual(routes, [sessions + "/" + sessionId + "/attach"]);
  assert.deepEqual(sockets, ["wss://api.openai.com/v1/live/sessions/" + sessionId + "/attach"]);
  const session = { id: sessionId, instructions };
  socket.message({ type: "session.started", session });
  socket.message({ type: "session.input_audio.append", audio: "private" });
  socket.message({ type: "session.output_audio.delta", delta: "private" });
  socket.message({ type: "delegation.created", data: "private" });
  socket.message({ type: "response.event", event: { type: "session.closed" } });
  socket.message({ type: "session.usage.updated", usage: { seconds: 12, private: true } });
  const input = { type: "session.input_transcript.delta", event_id: "event_1", delta: " 你", start_ms: 1, end_ms: 2 };
  socket.message({ ...input, private: true });
  assert.deepEqual(socket.sent, []);
  assert.equal(control.requestClose(), true);
  assert.equal(control.requestClose(), true);
  assert.deepEqual(socket.sent.map(item => JSON.parse(item)), [{ type: "session.close" }]);
  assert.equal(socket.closes, 0);
  socket.message({ ...input, type: "session.output_transcript.delta", delta: "好 ", event_id: "event_2", start_ms: 2 });
  socket.message({ type: "session.closed", session, reason: "close_requested", usage: { seconds: 15 } });
  socket.message({ type: "error", error: "late" });
  control.dispose();
  assert.equal(socket.closes, 1);
  assert.equal(control.requestClose(), false);
  assert.deepEqual(events, [
    { type: "started" }, { type: "usage", seconds: 12 },
    { type: "transcript", eventId: "event_1", speaker: "user", delta: " 你", startMs: 1, endMs: 2 },
    { type: "transcript", eventId: "event_2", speaker: "role", delta: "好 ", startMs: 2, endMs: 2 },
    { type: "closed", seconds: 15 },
  ]);
});

test("Live 残缺转写标为不完整，拒绝串会和无效用量，关闭时不伪造零用量", async t => {
  const { connect, socket, events } = offline(t);
  await connect();
  const delta = { type: "session.output_transcript.delta", delta: "私密", start_ms: 30, end_ms: 50 };
  socket.message(delta);
  socket.message({ ...delta, event_id: "evt", end_ms: 29 });
  socket.message({ type: "session.closed", session: { id: "wrong" }, usage: { seconds: 5 } });
  socket.message({ type: "error", error: { message: "private" } });
  socket.message({ type: "session.closed", session: { id: sessionId }, reason: "expired", usage: { seconds: -1 } });
  assert.deepEqual(events, [{ type: "incomplete" }, { type: "incomplete" }, { type: "error" },
    { type: "error" }, { type: "closed" }]);
});

test("Live 握手超时或被取消释放套接字，断线不等于最终关闭", async t => {
  const attempt = offline(t, 15);
  await Promise.all([assert.rejects(attempt.attach(), /MOBILE_CALL_CONTROL_UNAVAILABLE/), sleep(25)]);
  assert.equal(attempt.socket.closes, 1);
  const aborted = offline(t);
  const pending = aborted.attach();
  await sleep(0);
  aborted.controller.abort();
  await assert.rejects(pending, /MOBILE_CALL_CONTROL_UNAVAILABLE/);
  assert.equal(aborted.socket.closes, 1);
  for (const reason of ["error", "close", "abort"]) {
    const { connect, controller, socket, events } = offline(t);
    const control = await connect();
    if (reason === "abort") controller.abort();
    else socket.dispatchEvent(new Event(reason));
    socket.message({ type: "session.closed", session: { id: sessionId }, usage: { seconds: 0 } });
    assert.deepEqual(events, [{ type: "disconnected" }]);
    assert.equal(control.requestClose(), false);
    assert.equal(socket.closes, 1);
  }
});

test("Live 超时不重发 POST，握手期限不影响已接通的控制连接，关闭发送失败只报告断线", async t => {
  const dialing = offline(t, 10);
  const established = offline(t, 10);
  const control = await established.connect();
  dialing.post().reply(201, created).delay(100);
  await Promise.all([assert.rejects(dialing.create(), { name: "Error", message: "MOBILE_CALL_CREATE_UNKNOWN" }), sleep(25)]);
  assert.equal(dialing.agent.getCallHistory()!.calls().length, 1);
  assert.deepEqual(established.events, []);
  assert.equal(established.socket.closes, 0);
  established.socket.send = () => { throw new Error("private"); };
  assert.equal(control.requestClose(), false);
  assert.deepEqual(established.events, [{ type: "disconnected" }]);
  assert.equal(established.socket.closes, 1);
});
