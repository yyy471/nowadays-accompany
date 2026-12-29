import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { Agent, request } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import { WebSocket } from "ws";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { mobileAccess } from "../../src/application/mobile/mobile-access.js";
import { MobileChats } from "../../src/application/mobile/mobile-chats.js";
import { MobileRooms } from "../../src/application/mobile/mobile-rooms.js";
import { MobileDevices } from "../../src/application/mobile/mobile-devices.js";
import { MobileServer } from "../../src/http/mobile-server.js";
import { hashMobile } from "../../src/infra/mobile-tls.js";
import { SecretCipher } from "../../src/security/secret-cipher.js";
import { MobileStore } from "../../src/storage/core/mobile-store.js";
import { createFixture, type Fixture } from "./conversation-fixture.js";
import type { LiveTransport } from "../../src/domain/mobile-live.js";
import type { MobileListener, MobilePacket } from "../../src/domain/mobile-link.js";
import { AppError } from "../../src/domain/errors.js";
import { MobileLiveStore } from "../../src/storage/core/mobile-live-store.js";
import { SecretStore } from "../../src/storage/core/secret-store.js";
import { CredentialResolver } from "../../src/application/resources/credential-resolver.js";
import { MobileCalls } from "../../src/application/mobile/mobile-calls.js";
import { MobileLiveSettings } from "../../src/application/mobile/mobile-live-settings.js";

export async function loopbackPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("LOOPBACK_NOT_BOUND");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

export async function loopbackHost(f: Fixture = createFixture([]), now = Date.now, transport?: LiveTransport,
  onPacket?: (packet: MobilePacket, dispatch: () => Promise<unknown>) => Promise<unknown>,
  dual: false | "application" | "socket" | "certificate" = false) {
  const server = new MobileServer();
  // 证书用例只在 IPv4 回环上验证完整 TLS 和业务响应，原生 IPv6 由独立验收实连。
  const certificateOnly = dual === "certificate";
  const ipv6 = new MobileServer(certificateOnly ? "home" : "ipv6");
  let certificatePort = 0;
  const cipher = new SecretCipher(f.root, { masterKey: randomBytes(32) });
  let store = new MobileStore(f.app.appStore, cipher);
  let access = mobileAccess(f.app.appStore, f.app.roleAccess, store, () => false);
  const port = await loopbackPort();
  const interfaces = [{ address: "127.0.0.1", name: "回环", mask: "255.0.0.0" }];
  const external = [{ address: "::1", name: "回环", mask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff" }];
  let starts = 0;
  let starts6 = 0;
  let ca = "";
  let ca6 = "";
  let direct: ((packet: MobilePacket) => Promise<unknown>) | undefined;
  const remote: MobileListener = {
    get listening() { return ipv6.listening; },
    start: async (local, port, tls, handler) => {
      if (local.address !== "::1") throw new Error("EXPECTED_IPV6_LOOPBACK");
      starts6++;
      ca6 = tls.cert;
      if (certificateOnly) certificatePort = await loopbackPort();
      await ipv6.start(certificateOnly ? interfaces[0]! : local, certificateOnly ? certificatePort : port,
        tls, onPacket ? packet => onPacket(packet, () => handler(packet)) : handler);
      direct = onPacket ? packet => onPacket(packet, () => handler(packet)) : handler;
    },
    stop: () => { direct = undefined; return ipv6.stop(); },
  };
  const voice = () => {
    if (!transport) return;
    const credentials = new CredentialResolver(f.root, new SecretStore(f.app.appStore.db, cipher));
    const settings = new MobileLiveSettings(new MobileLiveStore(f.app.appStore, cipher), credentials, now);
    const calls = new MobileCalls(settings, {
      roles: f.app.roleAccess, transport, ready: id => f.app.services.activity.gate.canStart(id),
      afterCall: id => f.app.conversation.reviewAfterCall(id),
    });
    f.app.conversation.setMobileCallContext(owner => calls.context(owner));
    f.app.services.autonomy.setMobileCallCheck(id => calls.talking(id));
    return calls;
  };
  const host = () => new MobileDevices(access, {
    get listening() { return server.listening; },
    start: async (local, port, tls, handler) => {
      starts++;
      ca = tls.cert;
      await server.start(local, port, tls, onPacket ? packet => onPacket(packet, () => handler(packet)) : handler);
    },
    stop: () => server.stop(),
  }, () => interfaces, now,
  new MobileChats(f.app.roleAccess, roleId => f.app.services.activity.gate.canStart(roleId) && f.app.conversation.assertMobileModel(roleId),
    (roleId, windowId) => f.app.conversation.notifyMobileMessage(roleId, windowId), new MobileRooms(f.app.services.rooms),
    f.app.services.feedEvents), voice(),
  dual ? remote : undefined, () => external);
  let mobile = host();
  f.app.conversation.setMobileAuthorization((roleId, windowId, id) => mobile.mayReply(roleId, windowId, id));
  const config = { enabled: true, port, address: "127.0.0.1" };
  return {
    f, config, port, get store() { return store; }, get access() { return access; }, get mobile() { return mobile; },
    interfaces, starts: () => starts, interrupt: () => server.stop(),
    external, starts6: () => starts6, interrupt6: () => ipv6.stop(),
    certificateTest: () => ({ port: certificatePort, ca: ca6 }),
    open: () => mobile.configure(config),
    async restart() { await mobile.close(); mobile = host(); await mobile.resume(); },
    async reopenDatabase() {
      await mobile.close();
      const config = f.app.config;
      await f.app.close();
      f.app = createBackendApp(config, {
        modelPortFactory: () => f.model, disableMemoryRuntime: true, disablePresetAssistant: true,
      });
      store = new MobileStore(f.app.appStore, cipher);
      access = mobileAccess(f.app.appStore, f.app.roleAccess, store, () => false);
      mobile = host();
      f.app.conversation.setMobileAuthorization((roleId, windowId, id) => mobile.mayReply(roleId, windowId, id));
      await mobile.resume();
    },
    async close() { await mobile.close(); await f.app.close(); await f.close(); },
    wss(path: string, headers: Record<string, string> = {}, via6 = false, autoPong = true) {
      const testCertificate = via6 && certificateOnly;
      const host = via6 && !certificateOnly ? "[::1]" : "127.0.0.1";
      return new WebSocket("wss://" + host + ":" + (testCertificate ? certificatePort : port) + path, {
        headers, ca: via6 ? ca6 : ca, handshakeTimeout: 5000, autoPong,
        ...(testCertificate && { agent: new Agent({ servername: "",
          checkServerIdentity: (_, cert) => checkServerIdentity("::1", cert) }) }),
      });
    },
    http(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, via6 = false) {
      const raw = body === undefined ? "" : JSON.stringify(body);
      // 应用层用例仍实际绑定两个回环地址。请求在已启动的监听器边界注入，不要求系统允许 ::1 出站。
      // 完整 TLS 验证走 certificate 模式。accept:ipv6 使用 socket 模式强制原生实连。
      if (via6 && dual === "application") {
        if (!direct || !ipv6.listening) return Promise.reject(new Error("TEST_MOBILE_OFFLINE"));
        const packet: MobilePacket = { method, path, body, raw: Buffer.from(raw), bearer: "", auth: {
          deviceId: headers["x-mobile-device"] ?? "", nonce: headers["x-mobile-nonce"] ?? "",
          signature: headers["x-mobile-signature"] ?? "",
        } };
        return direct(packet).then(data => ({ status: 200, data: JSON.parse(JSON.stringify(data)) })).catch(error => {
          if (!(error instanceof AppError)) throw error;
          return { status: error.status, data: { error: { code: error.code } } };
        });
      }
      return new Promise<{ status: number; data: any }>((resolve, reject) => {
        const req = request({
          method, host: via6 && !certificateOnly ? "::1" : "127.0.0.1", port: via6 && certificateOnly ? certificatePort : port,
          path, ca: via6 ? ca6 : ca, agent: false, timeout: 5000,
          ...(via6 && certificateOnly && { servername: "", checkServerIdentity: (_, cert) => checkServerIdentity("::1", cert) }),
          headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)), ...headers },
        }, res => {
          let output = "";
          res.setEncoding("utf8").on("data", chunk => { output += chunk; });
          res.once("end", () => {
            try { resolve({ status: res.statusCode!, data: JSON.parse(output) }); } catch (error) { reject(error); }
          });
        });
        req.once("error", reject).once("timeout", () => req.destroy(new Error("MOBILE_TEST_TIMEOUT")));
        req.end(raw);
      });
    },
  };
}

export type MobileTestHost = Awaited<ReturnType<typeof loopbackHost>>;

export function testPhone(h: MobileTestHost, invitation: string) {
  const qr = new URL(invitation).searchParams;
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKey = key.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const signature = (...items: string[]) => sign("sha256", Buffer.from(items.join("\n")), key.privateKey).toString("base64url");
  const pin = qr.get("pin")!, ticket = qr.get("ticket")!;
  const begin = { publicKey, ticket, signature: signature("nowadays-pair-v1", pin, ticket, publicKey) };
  const path = "/mobile/v1/pairing/requests";
  const poll = (id: string, token: string) => h.http("GET", path + "/" + id, undefined, { authorization: "Bearer " + token });
  const challenge = (deviceId: string, via6 = false) => h.http("POST", "/mobile/v1/auth/challenges", { deviceId }, {}, via6);
  async function auth(id: string, method: string, route: string, data?: unknown, via6 = false) {
    const response = await challenge(id, via6);
    if (response.status !== 200) throw new Error(response.data.error.code);
    const nonce = response.data.nonce;
    return {
      "x-mobile-device": id, "x-mobile-nonce": nonce,
      "x-mobile-signature": signature("nowadays-mobile-v1", pin, id, nonce, method, route, hashMobile(JSON.stringify(data) ?? "")),
    };
  }
  return {
    begin, poll, pin, challenge, auth,
    rotation() {
      const ticketId = qr.get("ticketId")!, deviceId = qr.get("deviceId")!;
      return { publicKey, ticketId, ticket, signature: signature("nowadays-rotate-v1", pin, deviceId, ticketId, ticket, publicKey) };
    },
    pair: (proof = begin) => h.http("POST", path, proof),
    async approve() {
      const { data } = await this.pair();
      h.mobile.decide(data.requestId, true);
      const device = await poll(data.requestId, data.pollToken);
      const id = device.data.deviceId as string;
      const result = await this.signed(id, "GET", "/mobile/v1/session");
      if (result.status !== 200) throw new Error("MOBILE_TEST_CLAIM_FAILED");
      return id;
    },
    async signed(id: string, method: string, route: string, data?: unknown) {
      return h.http(method, route, data, await auth(id, method, route, data));
    },
    async external(id: string, method: string, route: string, data?: unknown) {
      return h.http(method, route, data, await auth(id, method, route, data, true), true);
    },
  };
}
