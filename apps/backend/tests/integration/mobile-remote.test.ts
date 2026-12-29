import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { createServer } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { createFixture, type ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { answer } from "../fixtures/paired-chat.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { OfflineLive, offlineVoiceSettings } from "../fixtures/mobile-live.js";

const session = "/mobile/v1/session";
const self = "/mobile/v1/devices/self";
const sync = "/mobile/v1/sync?scopeVersion=1";

async function dual(t: TestContext, withVoice = false, mode: "certificate" | "application" = "application",
  now = Date.now, onPacket?: Parameters<typeof loopbackHost>[3]) {
  const f = createFixture([answer("收到。"), answer("看到了。")]);
  const voice = new OfflineLive();
  const h = await loopbackHost(f, now, withVoice ? voice : undefined, onPacket, mode);
  t.after(() => h.close());
  if (withVoice) h.mobile.calls!.settings.configure(offlineVoiceSettings);
  assert.ok((await h.open()).running);
  const phone = testPhone(h, h.mobile.issue([f.roleId], false, true, [], { allowImages: true, allowCalls: withVoice }).uri);
  const id = await phone.approve();
  const lan = () => phone.signed(id, "GET", session);
  const external = () => phone.external(id, "GET", session);
  const config = { enabled: true, deviceId: id, address: "::1", previousAddress: "", port: h.port } as const;
  const enable = () => h.mobile.configureRemote(config);
  const disable = () => h.mobile.configureRemote({ enabled: false, deviceId: id });
  return { h, id, phone, config, lan, external, enable, disable, voice };
}

test("在 IPv4 回环上验证 IPv6 证书身份、真实 HTTPS 签名请求与解除绑定应答", async t => {
  const { h, enable, external, phone, id } = await dual(t, false, "certificate");
  assert.ok((await enable()).remote?.running);
  // 传输地址与身份不同。先证明用 IPv4 身份验同一张证书一定失败。
  await assert.rejects(new Promise<void>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", ...h.certificateTest(), path: session, agent: false, servername: "", timeout: 5000 },
      res => { res.resume(); resolve(); });
    req.once("timeout", () => req.destroy(new Error("MOBILE_TEST_TIMEOUT"))).once("error", reject).end();
  }), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  assert.equal(h.mobile.status().remote?.lastContactAt, undefined);
  assert.equal((await external()).data.endpoints.via, "ipv6");
  assert.equal((await phone.external(id, "DELETE", self)).data.ok, true);
  assert.equal(h.mobile.status().device, undefined);
  assert.equal(h.mobile.status().running, true);
});

test("IPv4 回环验证外网 WSS 证书与独立签名挑战，关闭外网立即释放连接", { timeout: 15_000 }, async t => {
  const { h, phone, id, enable, disable, lan } = await dual(t, false, "certificate");
  assert.ok((await enable()).remote?.running);
  const path = "/mobile/v1/events?scopeVersion=1&mode=background";
  const local = await phone.auth(id, "GET", path);
  await assert.rejects(once(h.wss(path, local, true), "open"), /Unexpected server response: 401/);
  const socket = h.wss(path, await phone.auth(id, "GET", path, undefined, true), true);
  assert.equal((await once(socket, "message"))[0].toString(), "changed");
  const presence = () => h.mobile.contactPresence(h.f.roleId, h.f.windowId);
  assert.deepEqual(presence(), { online: true, foreground: false });
  const closed = once(socket, "close");
  await disable();
  await closed;
  assert.equal(presence()?.online, false);
  assert.equal((await lan()).status, 200);
});

test("外网默认关闭，已领取绑定和桌面确认都通过后才可监听原网卡的地址", async t => {
  const { h, id, config, lan, enable, disable } = await dual(t);
  const before = h.mobile.status();
  assert.equal(before.remote?.enabled, false);
  assert.deepEqual((await lan()).data.endpoints, { via: "lan", lan: { address: "127.0.0.1", port: h.port }, ipv6: null });
  await assert.rejects(h.mobile.configureRemote({ ...config, deviceId: randomUUID() }), { code: "MOBILE_DEVICE_CHANGED" });
  await assert.rejects(h.mobile.configureRemote({ ...config, port: h.port - 1 }), { code: "MOBILE_ENDPOINT_CHANGED" });
  for (const address of ["::", "0.0.0.0", "::ffff:10.0.0.1", "fe80::1%3", "2001:db8::1", "127.0.0.1", "example.com"]) {
    await assert.rejects(h.mobile.configureRemote({ ...config, address }), { code: "MOBILE_INVALID_ADDRESS" });
  }
  h.external.push({ ...h.external[0]!, name: "另一张网卡" });
  await assert.rejects(enable(), { code: "MOBILE_INVALID_ADDRESS" });
  h.external.pop();
  const enabled = await enable();
  assert.equal(enabled.remote?.running, true);
  assert.equal(enabled.remote?.lastContactAt, undefined);
  assert.deepEqual((await lan()).data.endpoints.ipv6, { address: "::1", port: h.port, running: true });
  assert.equal(h.mobile.status().remote?.lastContactAt, undefined);
  await assert.rejects(enable(), { code: "MOBILE_ENDPOINT_CHANGED" });
  assert.equal((await disable()).remote?.enabled, false);
  assert.equal((await lan()).data.endpoints.ipv6, null);
  assert.equal(h.mobile.status().device?.deviceId, id);
  assert.equal(h.store.load().device?.remote, undefined);
});

test("外网入口不能配对和换钥，挑战与局域网隔离，手机可从外网解除自己的绑定", async t => {
  const { h, id, phone, enable, external, lan } = await dual(t);
  await enable();
  const qr = h.mobile.issueRotation(id);
  const rotation = testPhone(h, qr.uri).rotation();
  for (const path of ["/mobile/v1/pairing/requests", self + "/rotation", self + "/rotation/resolve"]) {
    const result = await phone.external(id, "POST", path, rotation);
    assert.equal(result.data.error.code, "MOBILE_LOCAL_ONLY");
  }
  assert.equal(h.mobile.status().rotationTicketId, qr.ticketId);
  assert.equal((await h.http("GET", session, undefined, await phone.auth(id, "GET", session), true)).status, 401);
  assert.equal((await h.http("GET", session, undefined, await phone.auth(id, "GET", session, undefined, true))).status, 401);
  assert.equal(h.mobile.status().remote?.lastContactAt, undefined);
  const remote = (await external()).data;
  assert.equal(remote.endpoints.via, "ipv6");
  assert.equal(remote.hostId, phone.pin);
  assert.equal(remote.deviceId, id);
  assert.deepEqual(remote.chats, (await lan()).data.chats);
  assert.ok(h.mobile.status().remote?.lastContactAt);
  assert.equal((await phone.external(id, "DELETE", self)).data.ok, true);
  assert.equal(h.mobile.status().device, undefined);
  assert.equal(h.mobile.status().remote, undefined);
  await h.mobile.resume();
  await assert.rejects(h.http("GET", session, undefined, {}, true));
  assert.equal(h.mobile.status().running, true);
  assert.equal((await phone.challenge(id)).data.error.code, "MOBILE_DEVICE_REVOKED");
});

test("外网授权随绑定撤销，不因迟到的旧设置重建。轮换后外网只接受新的签名", async t => {
  const { h, phone, id, enable, external, config } = await dual(t);
  await enable();
  const before = await phone.auth(id, "GET", session, undefined, true);
  const next = testPhone(h, h.mobile.issueRotation(id).uri);
  const updated = await phone.signed(id, "POST", self + "/rotation", next.rotation());
  assert.equal(updated.status, 200);
  assert.equal((await h.http("GET", session, undefined, before, true)).status, 401);
  assert.equal((await external()).status, 401);
  assert.equal((await next.external(id, "GET", session)).status, 200);
  h.mobile.revoke(id);
  assert.equal(h.mobile.status().remote, undefined);
  await h.mobile.resume();
  const another = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const { data } = await another.pair();
  h.mobile.decide(data.requestId, true);
  const newId = (await another.poll(data.requestId, data.pollToken)).data.deviceId as string;
  await assert.rejects(h.mobile.configureRemote({ ...config, deviceId: newId }), { code: "MOBILE_DEVICE_CHANGED" });
  assert.equal((await another.signed(newId, "GET", session)).data.endpoints.ipv6, null);
  await assert.rejects(enable(), { code: "MOBILE_DEVICE_CHANGED" });
  assert.equal(h.mobile.status().remote?.enabled, false);
});

test("局域网暂时不可用时仍能单独关闭外网，重启后保持关闭", async t => {
  const { h, enable, disable, external } = await dual(t);
  await enable();
  h.interfaces.length = 0;
  await h.mobile.resume();
  assert.equal((await external()).status, 200);
  assert.equal((await disable()).remote?.running, false);
  await assert.rejects(external());
  await h.restart();
  assert.equal(h.mobile.status().remote?.enabled, false);
});

test("同一时间打开和撤销不会把入口留给下一台手机", async t => {
  const { h, enable, id } = await dual(t);
  const opening = enable();
  await Promise.resolve();
  h.mobile.revoke(id);
  await opening;
  await h.mobile.resume();
  assert.equal(h.mobile.status().remote, undefined);
  assert.equal(h.store.load().device, undefined);
  await assert.rejects(h.http("GET", session, undefined, {}, true));
});

test("双入口分别等待原地址恢复，地址失效立即停用，重启保留明确授权，总开关关闭后不再自动外放", async t => {
  const { h, enable, phone, id, lan, external } = await dual(t);
  await enable();
  const challenge = await phone.auth(id, "GET", session, undefined, true);
  await h.reopenDatabase();
  assert.equal(h.mobile.status().remote?.running, true);
  assert.equal((await h.http("GET", session, undefined, challenge, true)).status, 401);
  const home = h.interfaces.pop()!;
  await h.mobile.resume();
  assert.equal(h.mobile.status().running, false);
  assert.ok(h.mobile.status().remote?.running);
  assert.equal((await external()).status, 200);
  h.interfaces.push(home);
  await h.mobile.resume();
  assert.equal((await lan()).status, 200);
  const prev = h.external[0]!;
  h.external[0] = { ...prev, name: "意外改名" };
  assert.equal(h.mobile.status().remote?.running, false);
  await h.mobile.resume();
  assert.equal(h.mobile.status().remote?.enabled, true);
  await assert.rejects(external());
  assert.deepEqual((await lan()).data.endpoints.ipv6, { address: "::1", port: h.port, running: false });
  h.external[0] = { ...prev, mask: "ffff::" };
  await h.mobile.resume();
  assert.equal(h.mobile.status().remote?.running, false);
  h.external[0] = prev;
  await Promise.all([h.mobile.resume(), h.mobile.resume()]);
  assert.equal((await external()).status, 200);
  await h.interrupt6();
  await h.mobile.resume();
  assert.equal((await external()).status, 200);
  await h.mobile.configure({ ...h.config, enabled: false });
  await h.open();
  assert.equal(h.mobile.status().remote?.enabled, false);
  assert.equal((await lan()).data.deviceId, id);
  await assert.rejects(external());
});

test("外网端口占用时局域网仍然可用，释放端口后按原授权恢复", async t => {
  const { h, enable, lan, external } = await dual(t);
  const occupied = createServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen({ host: "::1", port: h.port, ipv6Only: true }, resolve);
  });
  try {
    const result = await enable();
    assert.equal(result.remote?.running, false);
    assert.equal(result.remote?.enabled, true);
    assert.ok(result.remote?.error);
    assert.equal((await lan()).status, 200);
  } finally { await new Promise<void>(resolve => occupied.close(() => resolve())); }
  await h.mobile.resume();
  assert.equal((await external()).status, 200);
});

test("唤醒后先读取状态也会重建双入口，并同时清除两个入口的临时凭据", async t => {
  let now = Date.now();
  const { h, enable, phone, id, external, lan } = await dual(t, false, "application", () => now);
  await enable();
  const auth = await phone.auth(id, "GET", session);
  const auth6 = await phone.auth(id, "GET", session, undefined, true);
  const before = [h.starts(), h.starts6()];
  // 回拨时挑战本身尚未过期，必须由跳变检查主动清除。
  now -= 65_000;
  h.mobile.status();
  assert.equal((await h.http("GET", session, undefined, auth)).status, 401);
  assert.equal((await h.http("GET", session, undefined, auth6, true)).status, 401);
  await h.mobile.resume();
  await h.mobile.resume();
  assert.deepEqual([h.starts(), h.starts6()], before.map(n => n + 1));
  assert.equal((await h.http("GET", session, undefined, auth)).status, 401);
  assert.equal((await h.http("GET", session, undefined, auth6, true)).status, 401);
  assert.equal((await external()).status, 200);
  assert.equal((await lan()).status, 200);
});

test("开启外网不打断家庭入口正在处理的图片，关闭外网会拒绝该入口的旧请求", async t => {
  let change: () => Promise<unknown>;
  const { h, enable, disable, phone, id, lan } = await dual(t, false, "application", Date.now, async (packet, dispatch) => {
    if (packet.method !== "POST" || !packet.path.endsWith("/images")) return dispatch();
    const [value] = await Promise.all([dispatch(), change()]);
    return value;
  });
  const path = "/mobile/v1/chats/" + (await lan()).data.chats[0].chatId + "/images";
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "blue" } }).jpeg().toBuffer();
  const image = () => ({ submissionId: randomUUID(), text: "", dataBase64: jpeg.toString("base64"), scopeVersion: 1 });
  change = enable;
  assert.equal((await phone.signed(id, "POST", path, image())).status, 200);
  assert.equal(h.mobile.status().remote?.running, true);
  change = disable;
  const denied = await phone.external(id, "POST", path, image());
  assert.equal(denied.data.error.code, "MOBILE_OFFLINE");
  assert.equal(h.mobile.status().running, true);
});

test("内外网共享同一个可见摘要，电脑关闭时终止未绑定套接字的外网等待", async t => {
  const { h, id, phone, enable } = await dual(t, false, "application", Date.now, async (packet, dispatch) => {
    if (!packet.path.startsWith("/mobile/v1/changes?")) return dispatch();
    const [response] = await Promise.all([dispatch(), h.mobile.close()]);
    return response;
  });
  await enable();
  const home = (await phone.signed(id, "GET", sync)).data;
  assert.deepEqual((await phone.external(id, "GET", sync)).data, home);
  const began = performance.now();
  const result = await phone.external(id, "GET", "/mobile/v1/changes?scopeVersion=1&since=" + home.stamp);
  assert.equal(result.data.error.code, "MOBILE_OFFLINE");
  assert.ok(performance.now() - began < 1800);
});

test("切换入口后按原编号核对短信和图片，回复与图片均只确认一份", async t => {
  const { h, id, phone, enable, external } = await dual(t);
  await enable();
  const state = (await external()).data;
  const path = "/mobile/v1/chats/" + state.chats[0].chatId;
  const text = { text: "从外面发给你", scopeVersion: 1, submissionId: randomUUID() };
  const receipt = await phone.external(id, "POST", path + "/messages", text);
  assert.equal(receipt.status, 200);
  assert.deepEqual(await phone.signed(id, "POST", path + "/messages", text), receipt);
  async function waitFor(count: number) {
    for (let n = 0; n < 65; n++) {
      const page = await phone.signed(id, "GET", path + "/messages?scopeVersion=1");
      if (page.data.messages?.length >= count) return page.data.messages as { messageId: string; revision: number }[];
      await delay(65);
    }
    throw new Error("MOBILE_TEST_TIMEOUT");
  }
  await waitFor(2);
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "green" } }).jpeg().toBuffer();
  const image = { submissionId: randomUUID(), text: "", dataBase64: jpeg.toString("base64"), scopeVersion: 1 };
  const sent = await phone.signed(id, "POST", path + "/images", image);
  assert.equal(sent.status, 200);
  assert.deepEqual(await phone.external(id, "POST", path + "/images", image), sent);
  const page = await waitFor(4);
  assert.equal(page.length, 4);
  assert.equal((await phone.external(id, "GET", path + "/images/" + page[2]!.messageId +
    "?scopeVersion=1&revision=" + page[2]!.revision + "&size=thumb")).status, 200);
  assert.equal((await phone.external(id, "GET", sync)).data.chats.length, 1);
  assert.equal((h.f.model as ScriptedChatModel).requests.length, 2);
});

test("模拟语音在外网建立，家庭入口暂时不可用时继续原心跳，回家后可关闭原会话", async t => {
  const { h, id, phone, enable, external, voice } = await dual(t, true);
  await enable();
  const chatId = (await external()).data.chats[0].chatId;
  const callId = randomUUID(), root = "/mobile/v1/calls";
  const body = { scopeVersion: 1, chatId, callId, offer: "offline-offer", captions: true, remember: false, consentLimitSeconds: 60 };
  const start = await phone.external(id, "POST", root, body);
  assert.equal(start.status, 200);
  const home = h.interfaces.pop()!;
  await h.mobile.resume();
  assert.equal((await phone.external(id, "POST", root + "/" + callId + "/heartbeat",
    { scopeVersion: 1, media: "connected" })).data.status, "connected");
  h.interfaces.push(home);
  await h.mobile.resume();
  const result = await phone.signed(id, "POST", root + "/" + callId + "/end", { chatId, scopeVersion: 1 });
  assert.equal(result.status, 200);
  assert.equal(voice.created, 1);
  assert.equal(voice.closes, 1);
});
