import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { sameMobileNetwork } from "../../src/infra/mobile-tls.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";

const session = "/mobile/v1/session";
const self = "/mobile/v1/devices/self";

test("手机管理只存在于有宿主认证的桌面服务，默认关闭且不能监听任意地址", async t => {
  for (const protectedHost of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "nowadays-mobile-admin-"));
    const token = randomUUID();
    const app = createBackendApp({
      ...parseBackendConfig(["--app-root", root, "--port", "0"]), ...(protectedHost && { hostToken: token }),
    }, { disableMemoryRuntime: true, disablePresetAssistant: true });
    t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true, maxRetries: 15 }); });
    const url = "http://127.0.0.1:" + await listen(app.server, 0, "127.0.0.1") + "/v1/mobile";
    assert.equal((await fetch(url)).status, protectedHost ? 401 : 404);
    if (!protectedHost) continue;
    const headers = { "x-nowadays-host-token": token, "content-type": "application/json" };
    const status = await fetch(url, { headers });
    assert.equal(status.status, 200);
    assert.equal((await status.json() as { enabled: boolean }).enabled, false);
    const post = (name: string, body: unknown) => fetch(url + "/" + name, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal((await post("config", { enabled: true, address: "0.0.0.0", port: 12345 })).status, 400);
    assert.equal((await post("pair", { roleIds: ["x"], includeHistory: false, extra: "private" })).status, 400);
    assert.equal((await post("pair", { roleIds: ["x"], includeHistory: false })).status, 409);
    assert.equal((await post("rotate", { deviceId: randomUUID() })).status, 409);
    assert.equal((await post("rotate", { deviceId: randomUUID(), ticket: "x" })).status, 400);
    assert.equal((await post("rotate-cancel", { deviceId: randomUUID() })).status, 400);
    assert.equal((await post("remote", { enabled: true, deviceId: randomUUID(), address: "::1" })).status, 400);
    assert.equal((await post("remote", { enabled: false, deviceId: randomUUID(), address: "::1" })).status, 400);
    assert.equal((await post("remote", { enabled: false, deviceId: randomUUID() })).status, 409);
    assert.equal((await fetch(url + "/remote", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false, deviceId: randomUUID() }) })).status, 401);
    assert.equal((await fetch(url + "/rotate", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: randomUUID() }) })).status, 401);
    assert.equal((await fetch(url + "/live-notes")).status, 401);
    assert.equal((await fetch(url + "/live", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }) })).status, 401);
    const key = "only-offline-" + randomUUID();
    const voice = { version: 1, enabled: true, dailySeconds: 600, limitSeconds: 60 };
    assert.equal((await post("live", voice)).status, 409);
    assert.equal((await post("live", { ...voice, apiKey: key, clearKey: true })).status, 400);
    const saved = await post("live", { ...voice, apiKey: key });
    assert.equal(saved.status, 200);
    const result = await saved.json() as { live: { credential: string; version: number; enabled: boolean } };
    assert.equal(result.live.credential, "stored");
    assert.equal(result.live.enabled, true);
    assert.equal(result.live.version, 2);
    assert.ok(!JSON.stringify(result).includes(key));
    assert.ok(!JSON.stringify(app.appStore.db.prepare("SELECT * FROM resource_secrets").all()).includes(key));
    assert.equal((await post("live", { ...voice, apiKey: "stale" })).status, 409);
    const cleared = await post("live", { ...voice, version: 2, enabled: false, clearKey: true });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json() as { live: { credential: string } }).live.credential, "missing");
    const emptyNotes = { page: 1, pages: 1, notes: [] };
    assert.deepEqual(await (await fetch(url + "/live-notes", { headers })).json(), emptyNotes);
    assert.deepEqual(await (await fetch(url + "/live-notes?page=2", { headers })).json(), emptyNotes);
    for (const page of ["0", "1.5", "-1", "1e2"]) {
      assert.equal((await fetch(url + "/live-notes?page=" + page, { headers })).status, 400);
    }
  }
});

test("扫码需手机签名与桌面明确审批。换码、单次消费、过期、拒绝与撤销立即生效", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  assert.equal((await h.open()).running, true);
  const { mobile, f } = h;
  const issue = () => testPhone(h, mobile.issue([f.roleId], false).uri);
  const stale = issue(), a = issue();
  assert.equal((await stale.pair()).data.error.code, "MOBILE_TICKET_INVALID");
  assert.equal((await a.pair({ ...a.begin, signature: stale.begin.signature })).status, 401);
  const { data: p } = await a.pair();
  assert.match(p.code, /^\d{6}$/);
  assert.equal(p.code, mobile.status().pending?.code);
  assert.equal((await a.pair()).status, 403);
  assert.throws(issue, { code: "MOBILE_CONFIRM_PENDING" });
  assert.equal((await a.poll(p.requestId, stale.begin.ticket)).status, 410);
  assert.equal((await a.poll(p.requestId, p.pollToken)).data.status, "pending");
  assert.throws(() => mobile.decide(randomUUID(), true), { code: "MOBILE_PAIRING_EXPIRED" });
  mobile.decide(p.requestId, false);
  assert.equal((await a.poll(p.requestId, p.pollToken)).data.status, "denied");
  assert.equal(mobile.status().device, undefined);
  const b = issue();
  const request = (await b.pair()).data;
  now += 91_000;
  assert.throws(() => mobile.decide(request.requestId, true), { code: "MOBILE_PAIRING_EXPIRED" });
  const c = issue();
  now += 121_000;
  assert.equal((await c.pair()).status, 403);
  const d = issue();
  mobile.cancel();
  assert.equal((await d.pair()).status, 403);
  const e = issue(), id = await e.approve();
  assert.equal(mobile.status().device?.deviceId, id);
  assert.throws(issue, { code: "MOBILE_ALREADY_PAIRED" });
  const authorization = await e.auth(id, "GET", session);
  mobile.revoke(id);
  assert.equal((await e.challenge(id)).data.error.code, "MOBILE_DEVICE_REVOKED");
  assert.equal((await h.http("GET", session, undefined, authorization)).status, 403);
});

test("HTTPS 独立入口严格限制来源、内容、方法、完整路径、重放和挑战时效", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  const p = testPhone(h, h.mobile.issue([h.f.roleId], true).uri);
  const id = await p.approve();
  assert.equal((await h.http("GET", "/v1/mobile")).status, 400);
  assert.equal((await h.http("GET", session, undefined, { origin: "http://127.0.0.1" })).status, 403);
  assert.equal((await h.http("GET", session, undefined, { host: "127.0.0.1:1" })).status, 403);
  assert.equal((await h.http("POST", session, { value: "a".repeat(17000) })).status, 413);
  assert.equal((await h.http("GET", session)).status, 401);
  const wrong = await p.auth(id, "GET", session);
  assert.equal((await h.http("GET", session + "?extra=1", undefined, wrong)).status, 401);
  assert.equal((await h.http("GET", session, undefined, wrong)).status, 401);
  const different = await p.auth(id, "GET", self);
  assert.equal((await h.http("DELETE", self, undefined, different)).status, 401);
  const old = await p.auth(id, "GET", session);
  now += 46_000;
  assert.equal((await h.http("GET", session, undefined, old)).status, 401);
  const headers = await p.auth(id, "GET", session);
  const good = await h.http("GET", session, undefined, headers);
  assert.equal(good.status, 200);
  assert.equal(good.data.chats.length, 1);
  assert.equal(good.data.hostId, p.pin);
  assert.equal(good.data.deviceId, id);
  assert.doesNotMatch(JSON.stringify(good.data), /roleId|windowId|publicKey|ticket|authorization|privateKey/i);
  assert.equal((await h.http("GET", session, undefined, headers)).status, 401);
  assert.equal((await p.signed(id, "GET", "/mobile/v1/config")).status, 404);
  const local = { address: "192.168.5.2", mask: "255.255.255.0", name: "本地" };
  assert.equal(sameMobileNetwork(local, "192.168.5.100"), true);
  assert.equal(sameMobileNetwork(local, "192.168.6.100"), false);
  assert.equal(sameMobileNetwork(local, "::ffff:192.168.5.100"), false);
});

test("重建监听后仍可认回配对。主机私钥密存，临时挑战丢弃，手机可自行解绑", async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const id = await phone.approve();
  const challenge = await phone.auth(id, "GET", session);
  const saved = h.f.app.appStore.getMeta("mobile-link:v1");
  assert.ok(saved);
  for (const sensitive of [phone.pin, phone.begin.ticket, phone.begin.publicKey, id, "PRIVATE KEY"]) assert.ok(!saved.includes(sensitive));
  await h.restart();
  assert.equal((await h.http("GET", session, undefined, challenge)).status, 401);
  const reply = await phone.signed(id, "GET", session);
  assert.equal(reply.data.hostId, phone.pin);
  assert.equal((await phone.signed(id, "DELETE", self)).status, 200);
  await h.restart();
  assert.equal(h.mobile.status().device, undefined);
  assert.equal((await phone.challenge(id)).status, 403);
  await h.mobile.configure({ ...h.config, enabled: false });
  await h.restart();
  assert.equal(h.mobile.status().running, false);
  await assert.rejects(h.http("GET", session));
});

test("审批时重新核对角色代际，断开服务清空未批准请求，端口占用安全失败", async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  await h.open();
  const another = await loopbackHost();
  t.after(() => another.close());
  const collision = await another.mobile.configure(h.config);
  assert.equal(collision.running, false);
  assert.ok(collision.error);
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const result = await phone.pair();
  const select = h.access.select;
  h.access.select = id => ({ ...select(id), generation: "replacement" });
  assert.throws(() => h.mobile.decide(result.data.requestId, true), { code: "MOBILE_ROLE_UNAVAILABLE" });
  assert.equal(h.mobile.status().device, undefined);
  await h.restart();
  assert.equal((await phone.poll(result.data.requestId, result.data.pollToken)).status, 410);
});

test("最后一秒批准可跨截止时间签收，未签收不占用永久绑定", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const { data } = await phone.pair();
  assert.equal(data.hostName, h.mobile.status().hostName);
  // 连续在线到最后一秒，区别于主机挂起后一次跨过多轮网络检查。
  while (now + 15_000 < data.expiresAt) { now += 15_000; await h.mobile.resume(); }
  now = data.expiresAt - 1;
  const approved = h.mobile.decide(data.requestId, true);
  assert.equal(approved.device?.awaitingFirstSession, true);
  now += 1500;
  const result = await phone.poll(data.requestId, data.pollToken);
  assert.equal(result.data.status, "approved");
  assert.equal(h.store.load().device, undefined);
  now += 120_000;
  assert.equal((await phone.challenge(result.data.deviceId)).status, 403);
  assert.equal(h.mobile.status().device, undefined);
  const next = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  assert.equal(await next.approve(), h.store.load().device?.binding.deviceId);
});
