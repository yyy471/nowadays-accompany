import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import type { WebSocket } from "ws";
import { deferred } from "../fixtures/conversation-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { pairedChat } from "../fixtures/paired-chat.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const foreground = "/mobile/v1/events?scopeVersion=1&mode=foreground";
const background = "/mobile/v1/events?scopeVersion=1&mode=background";

async function changed(socket: WebSocket) {
  const [payload, binary] = await once(socket, "message");
  assert.equal(binary, false);
  assert.equal(payload.toString(), "changed");
}

test("WSS 仅接受已领取设备的单次完整路径签名和当前授权，沿用 HTTPS 入口限制", { timeout: 15_000 }, async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false, true).uri);
  const { data } = await phone.pair();
  h.mobile.decide(data.requestId, true);
  const id = (await phone.poll(data.requestId, data.pollToken)).data.deviceId;
  const auth = (path = foreground) => phone.auth(id, "GET", path);
  const reject = (status: number, path: string, headers: Record<string, string> = {}) =>
    assert.rejects(once(h.wss(path, headers), "open"), new RegExp("Unexpected server response: " + status));
  await reject(403, foreground, await auth());
  assert.equal((await phone.signed(id, "GET", "/mobile/v1/session")).data.events, true);
  assert.equal((await phone.signed(id, "GET", foreground)).status, 404);
  await reject(401, foreground);
  await reject(403, foreground, { ...await auth(), origin: "https://example.invalid" });
  await reject(403, foreground, { ...await auth(), host: "example.invalid:" + h.port });
  await reject(403, foreground, { ...await auth(), "x-forwarded-for": "127.0.0.1" });
  await reject(403, foreground, { ...await auth(), via: "proxy" });
  await reject(400, "/mobile/v1/session", await auth("/mobile/v1/session"));
  const stale = foreground.replace("=1", "=2");
  await reject(409, stale, await auth(stale));
  const extra = foreground + "&extra=1";
  await reject(400, extra, await auth(extra));
  await reject(401, background, await auth());
  const signed = await auth();
  const socket = h.wss(foreground, signed);
  await changed(socket);
  assert.equal(socket.extensions, "");
  await reject(401, foreground, signed);
  const pong = once(socket, "pong");
  socket.ping("ping");
  assert.equal((await pong)[0].toString(), "ping");
  const closed = once(socket, "close");
  socket.send("changed");
  await closed;
  assert.equal(h.mobile.contactPresence(h.f.roleId, h.f.windowId)?.online, false);
});

test("私有写入不发提示，遗漏事件的直聊和授权群聊均能唤醒，停止监听释放订阅", { timeout: 15_000 }, async t => {
  const f = createRoomFixture();
  const { roomId } = f.app.services.rooms.create("周末", [f.roleId, f.secondId], null, "isolated", { channel: "phone" });
  const h = await loopbackHost(f);
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([f.roleId], false, true, [
    { roomId, canSend: true, canNominate: false, canContinue: false },
  ]).uri);
  const id = await phone.approve();
  const feed = f.app.services.feedEvents;
  const initial = feed.listenerCount();
  const socket = h.wss(foreground, await phone.auth(id, "GET", foreground));
  const messages: string[] = [];
  socket.on("message", data => messages.push(data.toString()));
  await changed(socket);
  assert.equal(feed.listenerCount(), initial + 1);
  const write = (channel: "scene" | "phone") => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.submitMessage(f.roleId, f.windowId, { channel, content: "一条消息", sourcePlatform: "nowadays", submissionId: randomUUID() }));
  const reviewed = deferred<void>();
  let selects = 0;
  const select = h.access.select;
  h.access.select = roleId => { selects++; reviewed.resolve(); return select(roleId); };
  for (let i = 0; i < 5; i++) {
    write("scene");
    feed.emit("activity", f.roleId);
  }
  await reviewed.promise;
  const pong = once(socket, "pong");
  socket.ping();
  await pong;
  assert.deepEqual(messages, ["changed"]);
  assert.equal(selects, 1);
  const direct = changed(socket);
  write("phone");
  await direct;
  const sync = async () => (await phone.signed(id, "GET", "/mobile/v1/sync?scopeVersion=1")).data;
  const before = await sync();
  const group = changed(socket);
  const response = await phone.signed(id, "POST", "/mobile/v1/chats/" + before.chats[1].chatId + "/messages",
    { scopeVersion: 1, roomVersion: 0, submissionId: randomUUID(), text: "周末见" });
  assert.equal(response.status, 200);
  await group;
  assert.notEqual((await sync()).stamp, before.stamp);
  assert.deepEqual(messages, ["changed", "changed", "changed"]);
  const closed = once(socket, "close");
  await h.interrupt();
  await closed;
  assert.equal(feed.listenerCount(), initial);
});

test("前后台切换只认最新签名连接，修改权限、换钥、解绑立即回收", { timeout: 15_000 }, async t => {
  const { host, phone, id, f } = await pairedChat(t);
  const presence = () => host.mobile.contactPresence(f.roleId, f.windowId);
  assert.deepEqual(presence(), { online: false, foreground: false });
  assert.equal(host.mobile.contactPresence(f.roleId, randomUUID()), undefined);
  const start = async (path: string, client = phone) => {
    const socket = host.wss(path, await client.auth(id, "GET", path));
    await changed(socket);
    return { closed: once(socket, "close") };
  };
  const first = await start(foreground);
  const at = presence()?.lastForegroundAt;
  assert.ok(at);
  assert.deepEqual(presence(), { online: true, foreground: true, lastForegroundAt: at });
  const second = await start(background);
  await first.closed;
  assert.deepEqual(presence(), { online: true, foreground: false, lastForegroundAt: at });
  host.mobile.updateRole({ deviceId: id, roleId: f.roleId, expectedScopeVersion: 1, includeHistory: false, allowImages: true });
  await second.closed;
  assert.deepEqual(presence(), { online: false, foreground: false });
  const path = foreground.replace("=1", "=2");
  const third = await start(path);
  const replacement = testPhone(host, host.mobile.issueRotation(id).uri);
  assert.equal((await phone.signed(id, "POST", "/mobile/v1/devices/self/rotation", replacement.rotation())).status, 200);
  await third.closed;
  assert.deepEqual(presence(), { online: false, foreground: false });
  const last = await start(path, replacement);
  host.mobile.revoke(id);
  await last.closed;
  assert.equal(presence(), undefined);
});

test("空闲连接不轮询完整授权，角色失效后先收回连接再处理变化", { timeout: 10_000 }, async t => {
  const { host, phone, id, f } = await pairedChat(t);
  const signed = await phone.auth(id, "GET", foreground);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = host.wss(foreground, signed);
  await changed(socket);
  const select = host.access.select;
  let selects = 0;
  host.access.select = roleId => { selects++; return select(roleId); };
  t.mock.timers.tick(12_000);
  assert.equal(selects, 0);
  const closed = once(socket, "close");
  let messages = 0;
  socket.on("message", () => { messages++; });
  host.access.exists = () => false;
  f.app.services.feedEvents.emit("activity", f.roleId);
  t.mock.timers.tick(2000);
  await closed;
  t.mock.timers.reset();
  assert.equal(messages, 0);
  assert.equal(host.mobile.contactPresence(f.roleId, f.windowId), undefined);
  assert.equal(host.mobile.status().device?.scopeVersion, 2);
});

test("服务端按 30 秒发送控制帧，只有回应心跳才续期，失联释放在线状态", { timeout: 10_000 }, async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false, true).uri);
  const id = await phone.approve();
  const presence = () => h.mobile.contactPresence(h.f.roleId, h.f.windowId);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const socket = h.wss(foreground, await phone.auth(id, "GET", foreground), false, false);
  await changed(socket);
  const ping = once(socket, "ping");
  const initial = presence()?.lastForegroundAt;
  now += 30_000;
  t.mock.timers.tick(30_000);
  await ping;
  assert.equal(presence()?.lastForegroundAt, initial);
  const pong = once(socket, "pong");
  socket.pong();
  socket.ping();
  await pong;
  assert.equal(presence()?.lastForegroundAt, now);
  const closed = once(socket, "close");
  t.mock.timers.tick(60_000);
  await closed;
  assert.equal(presence()?.online, false);
});
