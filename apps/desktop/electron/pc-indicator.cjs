"use strict";

const { join } = require("node:path");

const shortcut = "Control+Alt+F12";

// 独立的小窗在书房隐藏时也可停止操作，出现时不切换被操作窗口的焦点。
function createPcIndicator({ BrowserWindow, screen, ipcMain, globalShortcut }, stop) {
  let badge;
  let registered = false;
  let state;
  let loaded = false;

  function publish() {
    if (!badge || !state || !loaded) return;
    badge.webContents.send("pc:activity", { ...state, shortcut: registered });
    if (!badge.isVisible()) badge.showInactive();
  }

  function open() {
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(390, area.width);
    const panel = badge = new BrowserWindow({
      width, height: 56, x: area.x + Math.floor((area.width - width) / 2), y: area.y + 12,
      show: false, title: "Nowadays · 电脑助手", frame: false, alwaysOnTop: true,
      focusable: false, resizable: false, skipTaskbar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        preload: join(__dirname, "pc-indicator-preload.cjs") }
    });
    panel.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    panel.webContents.on("will-navigate", event => event.preventDefault());
    panel.once("closed", () => {
      if (badge === panel) { badge = undefined; loaded = false; }
    });
    void panel.loadFile(join(__dirname, "pc-indicator.html")).then(() => {
      if (badge === panel) { loaded = true; publish(); }
    }).catch(() => { if (!panel.isDestroyed()) panel.destroy(); });
  }

  function show(next) {
    if (!next) {
      state = null;
      badge?.destroy();
      if (registered) globalShortcut.unregister(shortcut);
      registered = false;
      return;
    }
    if (!state) {
      try {
        registered = globalShortcut.register(shortcut, stop);
      } catch {
        registered = false;
      }
    }
    if (badge && state?.name === next.name && state.action === next.action) return;
    state = next;
    if (!badge) open();
    else publish();
  }

  function onStop(event) {
    if (badge && event.sender === badge.webContents && event.senderFrame === badge.webContents.mainFrame) void stop();
  }
  ipcMain.on("pc:stop", onStop);
  return {
    show,
    dispose() {
      ipcMain.removeListener("pc:stop", onStop);
      show(null);
    }
  };
}

module.exports = { createPcIndicator };
