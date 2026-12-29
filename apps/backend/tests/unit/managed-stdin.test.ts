import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { watchManagedStdin } from "../../src/bootstrap/managed-stdin.js";

test("托管管道在初次上报前保持未知，合并读取取最后一个状态，EOF 只关闭一次", async () => {
  const input = new PassThrough();
  let closed = 0;
  const owner = watchManagedStdin(input, () => closed++);
  input.write("?");
  assert.equal(owner.desktopAway(), undefined);
  input.write("A");
  assert.equal(owner.desktopAway(), true);
  input.write("AH?");
  assert.equal(owner.desktopAway(), false);
  input.write("HA");
  assert.equal(owner.desktopAway(), true);
  assert.equal(closed, 0);
  const done = once(input, "close");
  input.end();
  await done;
  assert.equal(closed, 1);
  assert.equal(input.listenerCount("data"), 0);
  owner.stop();
});

test("托管管道异常断开沿用 EOF 清理，后续 close 不重复退出", async () => {
  const input = new PassThrough();
  let closed = 0;
  watchManagedStdin(input, () => closed++);
  const done = new Promise<void>(resolve => input.once("close", resolve));
  input.destroy(new Error("ECONNRESET"));
  await done;
  assert.equal(closed, 1);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(input.listenerCount("error"), 0);
});

test("主动停止监听后不再处理状态或 EOF，启动前已断开的管道立即触发退出", async () => {
  const input = new PassThrough();
  let closed = 0;
  const owner = watchManagedStdin(input, () => closed++);
  owner.stop();
  const done = once(input, "close");
  input.write("H");
  input.destroy();
  await done;
  assert.equal(owner.desktopAway(), undefined);
  assert.equal(closed, 0);
  const disconnected = watchManagedStdin(input, () => closed++);
  assert.equal(disconnected.desktopAway(), undefined);
  assert.equal(closed, 1);
});
