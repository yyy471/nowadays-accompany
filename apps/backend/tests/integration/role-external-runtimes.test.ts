import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { rolePaths } from "../../src/infra/backend-paths.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { api, errorOf, start } from "../fixtures/fixture-http.js";
import { createFixture, createFixtureWithModel, deferred, GatedChatModel } from "../fixtures/conversation-fixture.js";

test("有在途工作时等到停机确认才关闭角色外置资源，恢复可重新登记，退出等待资源释放", { timeout: 15_000 }, async t => {
  const model = new GatedChatModel();
  const f = createFixtureWithModel(model);
  const { app, roleId } = f;
  const { activity } = app.services;
  const manager = app.externalRuntimes;
  const exit = deferred<void>();
  t.after(async () => { model.release.resolve(); exit.resolve(); await f.close(); });
  const events: string[] = [];
  const stopped = deferred<void>();
  manager.register(roleId, "session", { close(reason) { events.push(reason); stopped.resolve(); } });
  app.conversation.submitMessage(roleId, f.windowId, { content: "等我一下", sourcePlatform: "desktop", submissionId: randomUUID() });
  await model.started.promise;
  assert.equal(activity.requestStop(roleId).activity.state, "stopping");
  await Promise.resolve();
  assert.equal(events.length, 0);
  assert.throws(() => manager.register(roleId, "another", { close() {} }), /UNAVAILABLE/);
  model.release.resolve();
  await stopped.promise;
  assert.equal(activity.view(roleId).state, "stopped");
  assert.deepEqual([...events], ["stop"]);
  await manager.stopRole(roleId);
  activity.resume(roleId);
  manager.register(roleId, "session", { close(reason) { events.push(reason); return exit.promise; } });
  const other = app.services.roles.createRole({ displayName: "同伴", definition: { text: "一起聊天" } });
  activity.resume(other.roleId);
  manager.register(other.roleId, "session", { close(reason) { events.push(reason); } });
  let complete = false;
  const closing = app.close().then(() => { complete = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["stop", "shutdown", "shutdown"]);
  assert.equal(complete, false);
  assert.ok(app.appStore.db.open);
  exit.resolve();
  await closing;
  assert.equal(app.appStore.db.open, false);
});

test("关闭入口立即拒绝新工作，慢请求读完再验，已派发租约仍走释放鉴权", { timeout: 15_000 }, async t => {
  const f = createFixture([]);
  const { app, roleId, windowId } = f;
  const release = deferred<void>();
  t.after(async () => { release.resolve(); await f.close(); });
  const base = await start(f);
  app.externalRuntimes.register(roleId, "session", { close() { return release.promise; } });
  const route = `/v1/roles/${roleId}/windows/${windowId}/messages`;
  const message = { content: "正在退出", sourcePlatform: "nowadays", submissionId: randomUUID() };
  const entered = once(app.server, "request");
  const slow = http.request(base + route, { method:"POST", headers:{"content-type":"application/json"} });
  const response = once(slow, "response");
  slow.flushHeaders();
  await entered;
  const closing = app.close();
  slow.end(JSON.stringify(message));
  const [result] = await response;
  result.resume();
  assert.equal(result.statusCode, 503);
  for (const request of [await api(base, "GET", "/v1/health"), await api(base, "POST", route, message)]) {
    assert.equal(request.status, 503);
    assert.equal(errorOf(request).code, "BACKEND_SHUTTING_DOWN");
  }
  assert.notEqual((await api(base, "POST", "/v1/internal/model-proxy/release")).status, 503);
  assert.equal(app.services.messages.list(roleId,windowId,null,20).items.some(item => item.content === message.content), false);
  release.resolve();
  await closing;
});

for (const keep of [true, false]) {
  test("删除收尾与停机共用在途关闭，超时不删库，重试按 keepHistory=" + Number(keep) + " 处理目录", async t => {
    const f = createFixture([], { roleDeletionWaitMs: 150 });
    const { roleId, app } = f;
    const release = deferred<void>();
    t.after(async () => { release.resolve(); await f.close(); });
    const base = await start(f);
    app.services.roles.createRole({ displayName: "同伴", definition: { text: "保留" } });
    const paths = rolePaths(app.config.dataRoot, roleId);
    for (const dir of [paths.browserDir, paths.toolImagesDir]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "fixture"), "local");
    }
    let closes = 0;
    app.externalRuntimes.register(roleId, "session", { close() { closes++; return release.promise; } });
    assert.equal(app.services.activity.requestStop(roleId).confirmed, true);
    const remove = () => api(base, "DELETE", "/v1/roles/" + roleId + "?keepHistory=" + Number(keep));
    const busy = await remove();
    assert.equal(busy.status, 409);
    assert.equal(errorOf(busy).code, "ROLE_BUSY");
    assert.ok(app.appStore.getRoleIndex(roleId));
    assert.equal(app.appStore.isRoleDeletionPending(roleId), false);
    assert.equal(app.services.roleDeletion.isDeleting(roleId), false);
    assert.ok(fs.existsSync(paths.businessDatabasePath));
    release.resolve();
    const result = await remove();
    assert.equal(result.status, 200);
    assert.equal(closes, 1);
    assert.equal(app.appStore.getRoleIndex(roleId), null);
    assert.equal(fs.existsSync(paths.roleDir), keep);
    for (const dir of [paths.browserDir, paths.toolImagesDir]) {
      assert.equal(fs.existsSync(path.join(dir, "fixture")), keep);
    }
  });
}

test("直接删除在 dispose 中等待外置运行时，收尾期间不能再登记", async t => {
  const f = createFixture([]);
  const { roleId, app } = f;
  const release = deferred<void>();
  const entered = deferred<string>();
  t.after(async () => { release.resolve(); await f.close(); });
  app.services.roles.createRole({ displayName: "同伴", definition: { text: "保留" } });
  app.externalRuntimes.register(roleId, "test", { close(reason) { entered.resolve(reason); return release.promise; } });
  const removing = app.services.roleDeletion.remove(roleId, false);
  assert.equal(await entered.promise, "delete");
  assert.ok(app.appStore.getRoleIndex(roleId));
  assert.throws(() => app.externalRuntimes.register(roleId, "late", { close() {} }), /UNAVAILABLE/);
  release.resolve();
  assert.equal((await removing).filesRemoved, true);
});

test("冷启动回收过期临时图片，保留未过期图片和外置数据", async () => {
  const f = createFixture([]);
  const paths = rolePaths(f.app.config.dataRoot, f.roleId);
  try {
    await f.app.close();
    fs.mkdirSync(paths.browserDir);
    fs.mkdirSync(paths.toolImagesDir);
    const stale = path.join(paths.toolImagesDir, randomUUID() + ".img");
    const fresh = path.join(paths.toolImagesDir, randomUUID() + ".img");
    const session = path.join(paths.browserDir, randomUUID() + ".img");
    for (const file of [stale, fresh, session]) fs.writeFileSync(file, "fixture");
    for (const file of [stale, session]) fs.utimesSync(file, 1, 1);
    const restarted = createBackendApp(f.app.config, { disablePresetAssistant: true, disableMemoryRuntime: true });
    try {
      assert.equal(fs.existsSync(stale), false);
      assert.ok(fs.existsSync(fresh) && fs.existsSync(session));
    } finally { await restarted.close(); }
  } finally { await f.close(); }
});
