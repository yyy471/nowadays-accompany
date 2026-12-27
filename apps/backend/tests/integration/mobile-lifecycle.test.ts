import assert from "node:assert/strict";
import test from "node:test";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";

const session = "/mobile/v1/session";

test("恢复网络仅认已批准的接口，在同一端口找回原绑定，旧挑战失效", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const id = await phone.approve();
  assert.equal(h.mobile.status().device?.lastContactAt, now);
  now += 1000;
  const proof = await phone.auth(id, "GET", session);
  assert.equal(h.mobile.status().device?.lastContactAt, now - 1000);
  const [home] = h.interfaces;
  now += 1_000;
  await Promise.all([h.mobile.resume(), h.mobile.resume()]);
  assert.equal(h.starts(), 1);
  h.interfaces.length = 0;
  await h.mobile.resume();
  assert.equal(h.mobile.status().enabled, true);
  assert.equal(h.mobile.status().running, false);
  assert.equal(h.mobile.status().device?.deviceId, id);
  await assert.rejects(h.http("GET", session));
  h.interfaces.push({ ...home!, name: "陌生网卡" });
  await h.mobile.resume();
  assert.equal(h.mobile.status().running, false);
  h.interfaces[0] = { ...home!, mask: "255.255.0.0" };
  await h.restart();
  assert.equal(h.mobile.status().running, false);
  assert.equal(h.starts(), 1);
  h.interfaces[0] = home!;
  await Promise.all([h.mobile.resume(), h.mobile.resume()]);
  assert.equal(h.starts(), 2);
  assert.equal(h.mobile.status().running, true);
  assert.equal((await h.http("GET", session, undefined, proof)).status, 401);
  assert.equal(h.mobile.status().device?.lastContactAt, undefined);
  const result = await phone.signed(id, "GET", session);
  assert.equal(h.mobile.status().device?.lastContactAt, now);
  assert.equal(result.data.hostId, phone.pin);
  assert.equal(result.data.deviceId, id);
  assert.equal(result.data.scopeVersion, 1);
});

test("异常挂起或时钟回退时移除尚未批准的配对，关闭后不因恢复事件重启", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  for (const jump of [65_000, -60_000]) {
    const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
    const { data } = await phone.pair();
    assert.ok(h.mobile.status().pending);
    now += jump;
    await h.mobile.resume();
    assert.equal(h.mobile.status().pending, undefined);
    assert.equal((await phone.poll(data.requestId, data.pollToken)).status, 410);
    assert.equal(h.mobile.status().running, true);
  }
  assert.equal(h.starts(), 3);
  await h.mobile.configure({ ...h.config, enabled: false });
  await h.mobile.resume();
  assert.equal(h.mobile.status().running, false);
  assert.equal(h.starts(), 3);
  await h.open();
  await Promise.all([h.mobile.resume(), h.mobile.close()]);
  await h.mobile.resume();
  assert.equal(h.starts(), 4);
  await assert.rejects(h.http("GET", session));
});

test("两次网络检查之间失去原网卡，拒绝已绑定请求且不更新最近验证时间", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const id = await phone.approve();
  const auth = await phone.auth(id, "GET", session);
  const home = h.interfaces[0]!;
  h.interfaces[0] = { ...home, name: "其他网络" };
  const last = now;
  now += 1500;
  const result = await h.http("GET", session, undefined, auth);
  assert.equal(result.data.error.code, "MOBILE_OFFLINE");
  assert.equal(h.mobile.status().device?.lastContactAt, last);
  h.interfaces[0] = home;
  await h.mobile.resume();
  assert.equal((await h.http("GET", session, undefined, auth)).status, 401);
  assert.equal((await phone.signed(id, "GET", session)).data.deviceId, id);
});

test("还未触发网络定时器时，时钟跳变清除二维码和批准后未领取的凭据", async t => {
  let now = Date.now();
  const h = await loopbackHost(undefined, () => now);
  t.after(() => h.close());
  await h.open();
  const code = h.mobile.issue([h.f.roleId], false);
  assert.equal(h.mobile.status().ticketId, code.ticketId);
  assert.equal(code.uri.includes(code.ticketId), false);
  now += 65_000;
  assert.equal(h.mobile.status().ticketId, undefined);
  assert.equal((await testPhone(h, code.uri).pair()).status, 403);
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const { data } = await phone.pair();
  h.mobile.decide(data.requestId, true);
  now += 65_000;
  assert.equal((await phone.poll(data.requestId, data.pollToken)).status, 410);
  assert.equal(h.mobile.status().device, undefined);
  assert.equal(h.store.load().device, undefined);
});

test("同一地址出现两个接口时暂停新配对，不能误用临时网络上的申请", async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  await h.open();
  const p = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const { data } = await p.pair();
  h.interfaces.push({ ...h.interfaces[0]!, name: "其他网络" });
  assert.throws(() => h.mobile.decide(data.requestId, true), { code: "MOBILE_OFFLINE" });
  assert.deepEqual(h.mobile.status().addresses, []);
  await h.mobile.resume();
  assert.equal(h.mobile.status().running, false);
  await assert.rejects(h.mobile.configure(h.config), { code: "MOBILE_INVALID_ADDRESS" });
  h.interfaces.pop();
  await h.mobile.resume();
  assert.equal((await p.poll(data.requestId, data.pollToken)).status, 410);
});

test("监听意外中止后，窗口不发请求也能从主机定时检查恢复", async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const id = await phone.approve();
  await h.interrupt();
  await assert.rejects(h.http("GET", session));
  await t.waitFor(() => {
    assert.equal(h.starts(), 2);
    assert.equal(h.mobile.status().running, true);
  }, { interval: 200, timeout: 25_000 });
  assert.equal((await phone.signed(id, "GET", session)).data.deviceId, id);
});

test("原端口暂被占用后自动恢复，恢复期间不悄悄改端口或另选地址", async t => {
  const h = await loopbackHost();
  const other = await loopbackHost();
  t.after(async () => { await h.close(); await other.close(); });
  await h.open();
  assert.equal((await other.mobile.configure(h.config)).running, false);
  await h.mobile.configure({ ...h.config, enabled: false });
  await other.mobile.resume();
  const restored = other.mobile.status();
  assert.equal(restored.running, true);
  assert.equal(restored.address, h.config.address);
  assert.equal(restored.port, h.config.port);
  assert.equal(restored.error, undefined);
});
