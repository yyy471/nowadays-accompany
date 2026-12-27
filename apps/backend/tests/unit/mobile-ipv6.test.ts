import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { request, Server } from "node:https";
import { connect, createServer } from "node:net";
import { Readable } from "node:stream";
import test from "node:test";
import { checkServerIdentity } from "node:tls";
import { MobileServer } from "../../src/http/mobile-server.js";
import { mobileCertificate, mobileIPv6Addresses, newHostIdentity, publicIPv6 } from "../../src/infra/mobile-tls.js";

const full = "2400:00AA:0000:0000:0000:0000:0000:0001";
const compressed = "2400:aa::1";
const mask = "ffff:ffff:ffff:ffff::";
const home = { name: "回环", address: "127.0.0.1", mask: "255.0.0.0" };
const loopback = { name: "回环", address: "::1", mask };

test("公网地址只接受纯数字 IPv6 全球单播，按地址值识别特殊前缀和边界", () => {
  assert.equal(publicIPv6(full), compressed);
  for (const address of ["2001:200::1", "2001:db9::1", "2620:4f:8001::1", "3fff:1000::1"]) {
    assert.equal(publicIPv6(address), address);
  }
  for (const address of [
    "localhost", "[2400:aa::1]", "2400::1%7", "2400::1/64", "2400::1 ", "2400:::1", "2::1", "300::1",
    "192.168.0.1", "::ffff:127.0.0.1", "2400::192.0.2.1", "::", "::1", "fc00::1", "fe80::1", "ff02::1",
    "64:ff9b::1", "2001::1", "2001:01ff:ffff::1", "2001:DB8::1", "2002::1", "2620:004F:8000:ffff::1",
    "3ffe::1", "3FFF:0fff:ffff::1", "4000::1",
  ]) assert.equal(publicIPv6(address), undefined, address);
});

test("只列出有明确掩码、无区域标识的外部 IPv6 接口，不暴露硬件信息", () => {
  const entry = { family: "IPv6" as const, scopeid: 0, internal: false, address: full,
    netmask: mask, cidr: full + "/64", mac: "00:00:00:00:00:00" };
  assert.deepEqual(mobileIPv6Addresses({
    "家庭": [entry, { ...entry, address: "fe80::2" }, { ...entry, family: "IPv4", address: home.address }],
    "其他": [{ ...entry, internal: true }, { ...entry, scopeid: 3 }, { ...entry, cidr: null }, { ...entry, netmask: "::" }],
  }), [{ name: "家庭", address: compressed, mask }]);
});

test("证书 SAN 绑定完整 IPv6，错误证书、通配地址和跨协议监听均在绑定前失败", async t => {
  const tls = await mobileCertificate(newHostIdentity(), compressed);
  const cert = new X509Certificate(tls.cert);
  assert.equal(cert.checkIP(full), full);
  assert.equal(cert.checkIP("2400:aa::2"), undefined);
  assert.equal(checkServerIdentity(compressed, cert.toLegacyObject()), undefined);
  assert.equal(checkServerIdentity(full, cert.toLegacyObject()), undefined);
  // 即使校验回归也不允许测试真正绑定通配或外部地址。
  const listen = t.mock.method(Server.prototype, "listen", () => { throw new Error("UNEXPECTED_LISTEN"); });
  const ipv6 = new MobileServer("ipv6");
  const handler = async () => ({});
  for (const address of ["::", "0.0.0.0", home.address, "localhost", "2001:db8::1", "fc00::1", "::1%2"]) {
    await assert.rejects(ipv6.start({ ...loopback, address }, 3000, tls, handler), /MOBILE_INVALID_ADDRESS/);
  }
  await assert.rejects(ipv6.start(loopback, 3000, tls, handler), /MOBILE_INVALID_CERTIFICATE/);
  await assert.rejects(new MobileServer().start(loopback, 3000, tls, handler), /MOBILE_INVALID_ADDRESS/);
  assert.equal(listen.mock.callCount(), 0);
});

test("公网请求同时校验实际两端、唯一 Host 和代理头，只有完整匹配才交给业务", async t => {
  // 拦截绑定，用合成 socket 检验公网来源，任何平台都不会真正开放公网端口。
  let target!: Server;
  const port = 3000;
  t.mock.method(Server.prototype, "listen", function(this: Server, options: unknown, ready: () => void) {
    assert.deepEqual(options, { host: compressed, port, exclusive: true, ipv6Only: true });
    target = this;
    ready();
    return this;
  });
  const ipv6 = new MobileServer("ipv6");
  t.after(() => ipv6.stop());
  const tls = await mobileCertificate(newHostIdentity(), compressed);
  let received = 0;
  await ipv6.start({ ...loopback, address: full }, port, tls, async () => ++received);
  const host = "[" + compressed + "]:" + port;
  const get = (authority: string | string[] = host, socket = {}, headers = {}) => {
    const hosts = Array.isArray(authority) ? authority : [authority];
    const req = Object.assign(Readable.from([]), {
      method: "GET", url: "/mobile/v1/session", headers: { host: hosts[0], ...headers }, headersDistinct: { host: hosts },
      socket: { localAddress: full, localPort: port, remoteFamily: "IPv6", remoteAddress: "2600:aa::2", ...socket },
    });
    return new Promise<number>(resolve => target.emit("request", req, { setHeader() {}, writeHead: resolve, end() {} }));
  };
  assert.equal(await get(), 200);
  assert.equal(await get("[" + full + "]:3000"), 200);
  for (const peer of ["::1", "fc00::2", "2001:db8::1", "::ffff:127.0.0.1", "2400::1%1", "127.0.0.1"]) {
    assert.equal(await get(host, { remoteAddress: peer }), 403);
  }
  for (const socket of [{ localAddress: "2400::2" }, { localPort: 3001 }, { remoteFamily: "IPv4" }]) {
    assert.equal(await get(host, socket), 403);
  }
  for (const value of [[host, host], "[2400:aa::1]", "[2400:aa::1]:1", "[2400:aa::1]:03000", "2400:aa::1:3000",
    "[2400:aa::2]:3000", "[2400:aa::1%3]:3000", "[2400:aa::0.0.0.1]:3000", "localhost:3000", "127.0.0.1:3000"]) {
    assert.equal(await get(value), 403);
  }
  for (const key of ["origin", "forwarded", "x-forwarded-for", "x-forwarded-host", "via", "x-real-ip"]) {
    assert.equal(await get(host, {}, { [key]: "" }), 403, key);
  }
  assert.equal(received, 2);
  // 同一来源换用展开写法也共用请求次数，其他来源的额度不受影响。
  for (let i = 0; i < 120; i++) assert.equal(await get(host, { remoteAddress: "2600:aa::3" }), 200);
  assert.equal(await get(host, { remoteAddress: "2600:00AA:0:0:0:0:0:3" }), 429);
  assert.equal(await get(), 200);
});

async function loopbackPort() {
  const probe = createServer().listen({ host: "::1", port: 0, ipv6Only: true });
  await once(probe, "listening");
  const address = probe.address();
  await new Promise<void>(resolve => probe.close(() => resolve()));
  assert.ok(address && typeof address !== "string");
  return address.port;
}

test("启动中撤权会结束尚未完成的监听，原地址随后可重新绑定", { timeout: 5000 }, async t => {
  const port = await loopbackPort();
  const tls = await mobileCertificate(newHostIdentity(), loopback.address);
  const ipv6 = new MobileServer("ipv6");
  t.after(() => ipv6.stop());
  const start = () => ipv6.start(loopback, port, tls, async () => ({}));
  const opening = start();
  await Promise.all([ipv6.stop(), assert.rejects(opening, /MOBILE_LISTENER_STOPPED/)]);
  assert.equal(ipv6.listening, false);
  await start();
  assert.equal(ipv6.listening, true);
});

test("同端口双回环独立验证 TLS、数字 Host 和关闭中的握手", { timeout: 15_000 }, async t => {
  const key = newHostIdentity();
  const tls4 = await mobileCertificate(key, home.address);
  const tls6 = await mobileCertificate(key, loopback.address);
  assert.equal(checkServerIdentity(loopback.address, new X509Certificate(tls6.cert).toLegacyObject()), undefined);
  const port = await loopbackPort();
  const lan = new MobileServer(), ipv6 = new MobileServer("ipv6");
  t.after(async () => { await Promise.all([lan.stop(), ipv6.stop()]); });
  const received: string[] = [];
  await lan.start(home, port, tls4, async () => received.push("home"));
  await ipv6.start(loopback, port, tls6, async () => received.push("ipv6"));
  assert.equal(lan.listening, true);
  assert.equal(ipv6.listening, true);
  const get = (host: string, ca: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host, port, ca, agent: false, servername: "", path: "/mobile/v1/session", headers }, res => {
        res.resume().once("end", () => resolve(res.statusCode!));
      });
      req.once("error", reject).end();
    });
  assert.equal(await get(home.address, tls4.cert), 200);
  assert.equal(await get(home.address, tls4.cert, { host: "[::1]:" + port }), 403);
  await t.test("系统允许访问 ::1 时完成原生 IPv6 HTTPS 请求", async t => {
    try {
      assert.equal(await get(loopback.address, tls6.cert), 200);
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      if (cause.code === "EACCES" && cause.syscall === "connect") return t.skip("操作系统禁止连接 ::1");
      throw error;
    }
    assert.equal(await get(loopback.address, tls6.cert, { host: "[0:0:0:0:0:0:0:1]:" + port }), 200);
    assert.equal(await get(loopback.address, tls6.cert, { host: home.address + ":" + port }), 403);
    assert.deepEqual(received, ["home", "ipv6", "ipv6"]);

    await ipv6.stop();
    await assert.rejects(get(loopback.address, tls6.cert));
  });
  const pending = connect(port, home.address);
  await once(pending, "connect");
  const closed = new Promise<void>(resolve => pending.once("close", () => resolve()));
  pending.on("error", () => {});
  await ipv6.stop();
  assert.equal(await get(home.address, tls4.cert), 200);
  assert.equal(ipv6.listening, false);
  assert.equal(lan.listening, true);
  assert.equal(pending.destroyed, false);
  await lan.stop();
  await closed;
});
