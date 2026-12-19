"use strict";
// 主进程和可见性均用真实 Electron。仅替换系统通知，避免给开发机留下通知。
const { app, BrowserWindow, ipcMain } = require("electron");
// 只在本例的 Windows 进程隔离桌面遮挡判定。真实 hide/minimize 事件与网页可见性都要分别验证。
if (process.platform === "win32") {
  const disabled = app.commandLine.getSwitchValue("disable-features");
  app.commandLine.appendSwitch("disable-features", [disabled, "CalculateNativeWinOcclusion"].filter(Boolean).join(","));
}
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
  const action = ++count;
  // 网页可见性会受 DevTools 和焦点模拟影响，通知是否发出取决于原生窗口。
  const observe = name => win.once(name, () => setImmediate(() => {
    if (!win.isDestroyed()) console.log("SHARE_WINDOW", action, name, win.isVisible(), win.isMinimized());
  }));
  if (action === 1) {
    observe("hide");
    observe("show");
    win.hide();
  } else {
    observe("minimize");
    observe("restore");
    win.minimize();
  }
});
require("../../electron/main.cjs");
