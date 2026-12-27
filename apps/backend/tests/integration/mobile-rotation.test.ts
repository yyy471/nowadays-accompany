import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";

const session = "/mobile/v1/session";
const rotate = "/mobile/v1/devices/self/rotation";
const resolve = rotate + "/resolve";

async function paired(t: TestContext, now = Date.now) {
  const h = await loopbackHost(undefined, now);
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], true, true, [], { allowImages: true }).uri);
  const id = await phone.approve();
  const issue = () => testPhone(h, h.mobile.issueRotation(id).uri);
  const post = (body: unknown) => phone.signed(id, "POST", rotate, body);
  return { h, phone, id, issue, post };
}

test("换钥只替换签名凭据，重启后仍保留原有授权、设备和聊天编号", async t => {
  const { h, phone, id, issue, post } = await paired(t);
  const before = (await phone.signed(id, "GET", session)).data;
  const prev = h.mobile.status().device!;
  const challenge = await phone.auth(id, "GET", session);
  const next = issue(), proof = next.rotation();
  assert.equal(h.mobile.status().rotationTicketId, proof.ticketId);
  assert.ok(!JSON.stringify(h.mobile.status()).includes(proof.ticket));
  assert.ok(!JSON.stringify(h.store.load()).includes(proof.ticket));
  assert.equal((await h.http("POST", rotate, proof)).status, 401);
  assert.equal((await next.signed(id, "GET", session)).status, 401);
  assert.equal((await post({ ...proof, signature: next.begin.signature })).data.error.code, "MOBILE_ROTATION_INVALID");
  assert.equal((await post({ ...proof, target: randomUUID() })).status, 409);
  assert.equal((await phone.signed(id, "GET", session)).status, 200);
  const result = await post(proof);
  assert.equal(result.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.ticketId, proof.ticketId);
  const current = h.mobile.status();
  assert.equal(current.rotationTicketId, undefined);
  assert.equal(current.device?.rotatedAt, result.data.rotatedAt);
  assert.equal(current.device?.pairedAt, prev.pairedAt);
  assert.deepEqual(current.device?.roleGrants, prev.roleGrants);
  assert.ok(!JSON.stringify(current).includes(proof.publicKey));
  assert.equal((await h.http("GET", session, undefined, challenge)).status, 401);
  assert.equal((await phone.signed(id, "GET", session)).status, 401);
  assert.equal((await next.signed(id, "POST", rotate, proof)).status, 409);
  assert.deepEqual((await next.signed(id, "GET", session)).data, before);
  await h.reopenDatabase();
  assert.equal(h.mobile.status().device?.rotatedAt, result.data.rotatedAt);
  assert.deepEqual((await next.signed(id, "GET", session)).data, before);
  assert.equal((await phone.signed(id, "GET", session)).status, 401);
});

test("丢回执后旧钥只取消原票据，迟到的请求不能换掉已确认保留的旧钥", async t => {
  const { h, phone, id, issue, post } = await paired(t);
  const next = issue(), proof = next.rotation();
  const late = await phone.auth(id, "POST", rotate, proof);
  const check = () => phone.signed(id, "POST", resolve, { ticketId: proof.ticketId });
  assert.deepEqual((await check()).data, { ticketId: proof.ticketId, ok: true });
  assert.equal((await h.http("POST", rotate, proof, late)).data.error.code, "MOBILE_ROTATION_INVALID");
  assert.equal((await phone.signed(id, "GET", session)).status, 200);
  const other = issue(), otherProof = other.rotation();
  assert.equal((await check()).status, 200);
  assert.equal(h.mobile.status().rotationTicketId, otherProof.ticketId);
  assert.equal((await post(otherProof)).status, 200);
  assert.equal((await check()).status, 401);
  assert.equal((await other.signed(id, "GET", session)).status, 200);
});

test("过期、作废、换码和重启都保留原绑定，写入失败时新钥不能使用", async t => {
  let now = Date.now();
  const { h, phone, id, issue, post } = await paired(t, () => now);
  assert.throws(() => h.mobile.issueRotation(randomUUID()), { code: "MOBILE_DEVICE_CHANGED" });
  const expired = issue().rotation();
  for (let step = 0; step < 4; step++) { now += 30_000; await h.mobile.resume(); }
  assert.equal((await post(expired)).status, 409);
  const replaced = issue().rotation(), cancelled = issue().rotation();
  assert.equal((await post(replaced)).status, 409);
  h.mobile.cancelRotation(id, replaced.ticketId);
  assert.equal(h.mobile.status().rotationTicketId, cancelled.ticketId);
  assert.equal(h.mobile.cancelRotation(id, cancelled.ticketId).rotationTicketId, undefined);
  assert.equal((await post(cancelled)).status, 409);
  const stopped = issue().rotation();
  await h.restart();
  assert.equal((await post(stopped)).status, 409);
  const next = issue();
  const original = h.access.save;
  h.access.save = () => { throw new Error("TEST_STORAGE_FAILED"); };
  try { assert.equal((await post(next.rotation())).status, 500); }
  finally { h.access.save = original; }
  assert.equal(h.mobile.status().device?.rotatedAt, undefined);
  assert.equal((await phone.signed(id, "GET", session)).status, 200);
  assert.equal((await next.signed(id, "GET", session)).status, 401);
  assert.equal(h.mobile.revoke(id).rotationTicketId, undefined);
});

test("未领取的配对不能签发或提交换钥码", async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  await h.open();
  const phone = testPhone(h, h.mobile.issue([h.f.roleId], false).uri);
  const { data } = await phone.pair();
  h.mobile.decide(data.requestId, true);
  const id = (await phone.poll(data.requestId, data.pollToken)).data.deviceId as string;
  assert.throws(() => h.mobile.issueRotation(id), { code: "MOBILE_DEVICE_CHANGED" });
  assert.equal((await phone.signed(id, "POST", rotate, {})).data.error.code, "MOBILE_DEVICE_CHANGED");
  assert.equal((await phone.signed(id, "POST", resolve, { ticketId: randomUUID() })).status, 409);
  assert.ok(h.mobile.status().device?.awaitingFirstSession);
});
