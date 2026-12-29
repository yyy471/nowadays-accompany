import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createFixture, deferred, type Fixture } from "../fixtures/conversation-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const changes = (stamp: string, version = 1) => "/mobile/v1/changes?scopeVersion=" + version + "&since=" + stamp;

async function pair(t: TestContext, f: Fixture = createFixture([]), roomId?: string) {
  // 在监听器已进入业务处理后再写入，避免用固定延迟猜测请求何时到达。
  type Pending = { signal: AbortSignal | undefined; handled: Promise<unknown> };
  let entered = deferred<Pending>();
  const host = await loopbackHost(f, Date.now, undefined, (packet, dispatch) => {
    const handled = dispatch();
    if (packet.path.startsWith("/mobile/v1/changes?")) entered.resolve({ signal: packet.signal, handled });
    return handled;
  });
  t.after(() => host.close());
  assert.ok((await host.open()).running);
  const rooms = roomId ? [{ roomId, canSend: true, canNominate: false, canContinue: false }] : [];
  const phone = testPhone(host, host.mobile.issue([f.roleId], false, true, rooms).uri);
  const id = await phone.approve();
  const get = (path: string) => phone.signed(id, "GET", path);
  const sync = async (version = 1) => {
    const result = await get("/mobile/v1/sync?scopeVersion=" + version);
    assert.equal(result.status, 200);
    assert.match(result.data.stamp, /^[A-Za-z0-9_-]{43}$/);
    return result.data;
  };
  const start = async ({ stamp, scopeVersion }: { stamp: string; scopeVersion: number }) => {
    entered = deferred<Pending>();
    const response = get(changes(stamp, scopeVersion));
    const pending = await Promise.race([entered.promise, response.then(() => { throw new Error("TEST_WAIT_NOT_STARTED"); })]);
    return { ...pending, response };
  };
  const write = (channel: "phone" | "scene", content: string) => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.submitMessage(f.roleId, f.windowId, { channel, content, sourcePlatform: "nowadays", submissionId: randomUUID() }));
  return { f, host, id, phone, get, sync, start, write };
}

test("实时同步校验完整路径签名，旧摘要立即补全，等待中收到可见短信后提前返回", async t => {
  const { host, id, phone, get, sync, start, write } = await pair(t);
  const before = await sync();
  assert.deepEqual(await sync(), before);
  const path = changes(before.stamp);
  assert.equal((await host.http("GET", path)).status, 401);
  const auth = await phone.auth(id, "GET", path);
  assert.equal((await host.http("GET", changes("x".repeat(43)), undefined, auth)).status, 401);
  assert.equal((await get(path + "z")).status, 404);
  assert.equal((await get(path.slice(0, -1))).status, 404);
  assert.equal((await get(path + "&other=1")).status, 404);
  assert.equal((await get(changes(before.stamp, 2))).data.error.code, "MOBILE_SCOPE_CHANGED");
  const wait = await start(before);
  const sentAt = performance.now();
  write("phone", "刚到的短信");
  const changed = await wait.response;
  assert.equal(changed.status, 200);
  assert.ok(performance.now() - sentAt < 2200);
  assert.equal(changed.data.chats[0].last.text, "刚到的短信");
  assert.notEqual(changed.data.stamp, before.stamp);
  assert.deepEqual(changed.data, await sync());
  assert.deepEqual((await get(path)).data, changed.data);
});

test("连续写入现场消息时等到期限，仅返回原摘要标记，限制角色重读次数", async t => {
  const { host, sync, start, write } = await pair(t);
  const before = await sync();
  let selects = 0;
  const select = host.access.select;
  host.access.select = roleId => { selects++; return select(roleId); };
  const wait = await start(before);
  const began = performance.now();
  const timer = setInterval(() => write("scene", "只在现场说"), 100);
  const result = await wait.response.finally(() => clearInterval(timer));
  const duration = performance.now() - began;
  assert.equal(result.status, 200);
  assert.ok(duration > 3600 && duration < 5000, String(duration));
  assert.deepEqual(result.data, { scopeVersion: 1, stamp: before.stamp, unchanged: true });
  assert.ok(Buffer.byteLength(JSON.stringify(result.data)) < Buffer.byteLength(JSON.stringify(before)));
  assert.ok(selects <= 5, String(selects));
  assert.deepEqual(await sync(), before);
});

test("群聊等待在授权群变化时刷新，未变化的单聊保持原样", async t => {
  const f = createRoomFixture();
  const { roomId } = f.app.services.rooms.create("获准的群", [f.roleId, f.secondId], null, "isolated", { channel: "phone" });
  const { phone, id, sync, start } = await pair(t, f, roomId);
  const before = await sync();
  const wait = await start(before);
  const sent = await phone.signed(id, "POST", "/mobile/v1/chats/" + before.chats[1].chatId + "/messages",
    { scopeVersion: 1, roomVersion: 0, submissionId: randomUUID(), text: "一起散步吗" });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const { data } = await wait.response;
  assert.notEqual(data.stamp, before.stamp);
  assert.deepEqual(data.chats[0], before.chats[0]);
  assert.notEqual(data.chats[1].cursor, before.chats[1].cursor);
  assert.doesNotMatch(JSON.stringify(data), new RegExp([roomId, f.roleId, f.secondId].join("|")));
});

test("同时只保留两个等待，变更授权和撤销绑定均立即清理，重新配对后旧机无法接收", async t => {
  const { f, host, id, sync, start, get, write } = await pair(t);
  const before = await sync();
  const first = await start(before);
  const second = await start(before);
  assert.equal((await get(changes(before.stamp))).status, 429);
  const revokedAt = performance.now();
  host.mobile.updateRole({ deviceId: id, roleId: f.roleId, expectedScopeVersion: 1, includeHistory: false, allowImages: true });
  for (const pending of [first, second]) {
    assert.equal((await pending.response).data.error.code, "MOBILE_SCOPE_CHANGED");
  }
  assert.ok(performance.now() - revokedAt < 1800);
  const updated = await sync(2);
  const last = await start(updated);
  host.mobile.revoke(id);
  write("phone", "撤销以后的内容");
  const replacement = testPhone(host, host.mobile.issue([f.roleId], true, true).uri);
  const newId = await replacement.approve();
  assert.notEqual(newId, id);
  assert.equal((await last.response).data.error.code, "MOBILE_DEVICE_REVOKED");
  assert.equal((await replacement.signed(newId, "GET", changes(before.stamp))).data.chats[0].last.text, "撤销以后的内容");
});

test("换钥使旧钥签名的等待失效，新钥仍能读取原摘要", async t => {
  const { host, id, phone, sync, start } = await pair(t);
  const before = await sync();
  const wait = await start(before);
  const next = testPhone(host, host.mobile.issueRotation(id).uri);
  const rotated = await phone.signed(id, "POST", "/mobile/v1/devices/self/rotation", next.rotation());
  assert.equal(rotated.status, 200);
  assert.equal((await wait.response).data.error.code, "MOBILE_OFFLINE");
  assert.deepEqual((await next.signed(id, "GET", "/mobile/v1/sync?scopeVersion=1")).data, before);
});

test("中止连接会取消等待并回收计时器", async t => {
  const { host, sync, start } = await pair(t);
  const wait = await start(await sync());
  const response = assert.rejects(wait.response);
  const handler = assert.rejects(wait.handled, { name: "AbortError" });
  await host.interrupt();
  await Promise.all([response, handler]);
  assert.equal(wait.signal?.aborted, true);
});
