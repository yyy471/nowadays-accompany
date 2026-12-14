"use strict";
// 主进程和可见性均用真实 Electron。仅替换系统通知，避免给开发机留下通知。
const { BrowserWindow, ipcMain } = require("electron");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const shares = require("../../electron/share-notifications.cjs");
const create = shares.createShareNotifications;
class TestNotification extends EventEmitter {
  static isSupported() { return true; }
  constructor(options) { super(); this.options = options; }
  show() {
    assert.doesNotMatch(JSON.stringify(this.options), /私人内容/);
    setImmediate(() => this.emit("click"));
  }
  close() { this.emit("close"); }
}
shares.createShareNotifications = options => create({ ...options, Notification: TestNotification });
let count = 0;
ipcMain.on("desk:share-enabled", (event, enabled) => {
  if (!enabled) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (++count === 1) win.hide();
  else win.minimize();
});
require("../../electron/main.cjs");
