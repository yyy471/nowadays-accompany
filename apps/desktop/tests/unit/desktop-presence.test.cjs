"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const { watchDesktopPresence } = require("../../electron/share-notifications.cjs");

function desktop(getSystemIdleState = () => "idle") {
  const app = new EventEmitter();
  const powerMonitor = new EventEmitter();
  powerMonitor.getSystemIdleState = getSystemIdleState;
  const windows = [];
  function addWindow() {
    const win = Object.assign(new EventEmitter(), {
      visible: true, minimized: false,
      isVisible() { return this.visible; },
      isMinimized() { return this.minimized; },
      isDestroyed() { return !windows.includes(this); },
    });
    windows.push(win);
    app.emit("browser-window-created", {}, win);
    return win;
  }
  const current = { focused: addWindow() };
  const BrowserWindow = { getAllWindows: () => windows, getFocusedWindow: () => current.focused };
  const states = [];
  const stdin = { writable: true, write: byte => states.push(byte) };
  const stop = watchDesktopPresence({ app, BrowserWindow, powerMonitor, stdin });
  return { app, powerMonitor, windows, addWindow, current, states, stdin, stop };
}

test("锁屏优先于窗口焦点，解锁仅在可见且有焦点时报告在席", async t => {
  const { powerMonitor, current, states, stop } = desktop(() => "locked");
  t.after(stop);
  const win = current.focused;
  assert.deepEqual(states, ["A"]);
  win.emit("focus");
  await settle();
  assert.deepEqual(states, ["A"]);
  powerMonitor.emit("unlock-screen");
  await settle();
  powerMonitor.emit("lock-screen");
  await settle();
  assert.deepEqual(states, ["A", "H", "A"]);
  current.focused = null;
  win.emit("blur");
  powerMonitor.emit("unlock-screen");
  await settle();
  assert.deepEqual(states, ["A", "H", "A"]);
});

test("系统不支持初始锁屏查询时仍可依靠焦点和锁屏事件", async t => {
  const { powerMonitor, states, stop } = desktop(() => { throw new Error("UNSUPPORTED"); });
  t.after(stop);
  powerMonitor.emit("lock-screen");
  await settle();
  assert.deepEqual(states, ["H", "A"]);
});

test("切换窗口不误报，全部失焦、隐藏、最小化和关闭均更新状态", async t => {
  const { current, addWindow, windows, states, stop } = desktop();
  t.after(stop);
  const first = current.focused;
  const next = addWindow();
  first.emit("blur");
  current.focused = next;
  next.emit("focus");
  await settle();
  assert.deepEqual(states, ["H"]);
  current.focused = null;
  next.emit("blur");
  await settle();
  current.focused = next;
  next.emit("focus");
  await settle();
  next.visible = false;
  next.emit("hide");
  await settle();
  next.visible = true;
  next.emit("show");
  await settle();
  next.minimized = true;
  next.emit("minimize");
  await settle();
  next.minimized = false;
  next.emit("restore");
  await settle();
  windows.pop();
  next.emit("closed");
  await settle();
  assert.deepEqual(next.eventNames(), []);
  assert.deepEqual(states, ["H", "A", "H", "A", "H", "A", "H", "A"]);
});

test("管道关闭后不再发送，宿主停止时取消待发事件并解除监听", async () => {
  const { app, powerMonitor, current, states, stdin, stop } = desktop();
  const win = current.focused;
  stdin.writable = false;
  powerMonitor.emit("lock-screen");
  await settle();
  assert.deepEqual(states, ["H"]);
  stdin.writable = true;
  win.emit("blur");
  stop();
  stop();
  await settle();
  assert.deepEqual(states, ["H"]);
  for (const source of [app, powerMonitor, win]) assert.deepEqual(source.eventNames(), []);
});
