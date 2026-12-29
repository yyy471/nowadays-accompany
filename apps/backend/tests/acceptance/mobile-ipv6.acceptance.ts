// 外出直连交付专项。只监听 127.0.0.1 和 ::1，宿主不允许 IPv6 时必须失败，不改用其他入口。
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:https";
import test from "node:test";
import { loopbackHost, loopbackPort, testPhone } from "../fixtures/mobile-host.js";
import { MobileServer } from "../../src/http/mobile-server.js";
import { mobileCertificate, newHostIdentity } from "../../src/infra/mobile-tls.js";

const home = { name: "回环", address: "127.0.0.1", mask: "255.0.0.0" };
const loopback = { name: "回环", address: "::1", mask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff" };
const session = "/mobile/v1/session";

test("原生 IPv6 WSS 复用专用入口，隔离签名挑战并随外网授权关闭", { timeout: 15_000 }, async t => {
  const host = await loopbackHost(undefined, Date.now, undefined, undefined, "socket");
  t.after(() => host.close());
  await host.open();
  const phone = testPhone(host, host.mobile.issue([host.f.roleId], false, true).uri);
  const id = await phone.approve();
  const config = { enabled: true, deviceId: id, address: "::1", previousAddress: "", port: host.port } as const;
  assert.ok((await host.mobile.configureRemote(config)).remote?.running);
  const path = "/mobile/v1/events?scopeVersion=1&mode=background";
  const auth = () => phone.auth(id, "GET", path, undefined, true);
  const connect = (headers: Record<string, string>) => host.wss(path, headers, true);
  await assert.rejects(once(connect(await phone.auth(id, "GET", path)), "open"), /Unexpected server response: 401/);
  await assert.rejects(once(connect({ ...await auth(), host: "127.0.0.1:" + host.port }), "open"), /Unexpected server response: 403/);
  await assert.rejects(once(connect({ ...await auth(), via: "proxy" }), "open"), /Unexpected server response: 403/);
  const socket = connect(await auth());
  assert.equal((await once(socket, "message"))[0].toString(), "changed");
  const presence = () => host.mobile.contactPresence(host.f.roleId, host.f.windowId);
  assert.deepEqual(presence(), { online: true, foreground: false });
  const closed = once(socket, "close");
  await host.mobile.configureRemote({ enabled: false, deviceId: id });
  await closed;
  assert.equal(presence()?.online, false);
  assert.equal((await phone.signed(id, "GET", session)).status, 200);
});

test("原生 IPv6 HTTPS 连接校验数字 Host、两端地址和关闭行为，家庭连接独立可用", { timeout: 15_000 }, async t => {
  const identity = newHostIdentity();
  const tls4 = await mobileCertificate(identity, home.address);
  const tls6 = await mobileCertificate(identity, loopback.address);
  const port = await loopbackPort();
  const lan = new MobileServer(), ipv6 = new MobileServer("ipv6");
  t.after(async () => { await Promise.all([lan.stop(), ipv6.stop()]); });
  const received: string[] = [];
  await lan.start(home, port, tls4, async () => received.push("home"));
  await ipv6.start(loopback, port, tls6, async () => received.push("ipv6"));
  const get = (host: string, ca: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host, port, ca, agent: false, servername: "", path: session, headers, timeout: 5000 }, res => {
        res.resume().once("end", () => resolve(res.statusCode!));
      });
      req.once("timeout", () => req.destroy(new Error("MOBILE_TEST_TIMEOUT"))).once("error", reject).end();
    });
  assert.equal(await get(home.address, tls4.cert), 200);
  assert.equal(await get(loopback.address, tls6.cert), 200);
  assert.equal(await get(loopback.address, tls6.cert, { host: "[0:0:0:0:0:0:0:1]:" + port }), 200);
  assert.equal(await get(loopback.address, tls6.cert, { host: home.address + ":" + port }), 403);
  assert.equal(await get(loopback.address, tls6.cert, { "x-forwarded-for": "::1" }), 403);
  assert.deepEqual(received, ["home", "ipv6", "ipv6"]);
  await ipv6.stop();
  await assert.rejects(get(loopback.address, tls6.cert), { code: "ECONNREFUSED" });
  assert.equal(await get(home.address, tls4.cert), 200);
});

test("手机经家庭入口配对后在原生 ::1 认证，隔离跨入口挑战并收到完整的解绑应答", { timeout: 20_000 }, async t => {
  const host = await loopbackHost(undefined, Date.now, undefined, undefined, "socket");
  t.after(() => host.close());
  assert.ok((await host.open()).running);
  const phone = testPhone(host, host.mobile.issue([host.f.roleId], false).uri);
  const id = await phone.approve();
  const state = await host.mobile.configureRemote({ enabled: true, deviceId: id, address: "::1",
    previousAddress: "", port: host.port });
  assert.ok(state.remote?.running);
  const endpoints = (await phone.signed(id, "GET", session)).data.endpoints;
  assert.equal(endpoints.via, "lan");
  assert.deepEqual(endpoints.ipv6, { address: "::1", port: host.port, running: true });
  const local = await phone.auth(id, "GET", session);
  assert.equal((await host.http("GET", session, undefined, local, true)).status, 401);
  const external = await phone.external(id, "GET", session);
  assert.equal(external.status, 200);
  assert.equal(external.data.endpoints.via, "ipv6");
  assert.equal(external.data.deviceId, id);
  assert.equal(external.data.hostId, phone.pin);
  assert.equal((await phone.external(id, "DELETE", "/mobile/v1/devices/self")).data.ok, true);
  await host.mobile.resume();
  assert.equal(host.mobile.status().device, undefined);
  assert.equal(host.mobile.status().running, true);
  await assert.rejects(host.http("GET", session, undefined, {}, true), { code: "ECONNREFUSED" });
});
