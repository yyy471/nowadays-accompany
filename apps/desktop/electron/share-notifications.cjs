"use strict";

// 只接收定位信息和角色显示名。系统通知与点击回包均不需要消息内容。
function createShareNotifications({ Notification, window, reveal, open, icon }) {
  const seen = new Set();
  const active = new Set();
  let enabled = false;
  const validId = value => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
  function receive(input) {
    if (input?.source !== "autonomy_share" || !validId(input.messageId) || !validId(input.roleId) ||
        !validId(input.windowId) || !["phone", "scene"].includes(input.channel) || seen.has(input.messageId)) return;
    seen.add(input.messageId);
    if (!enabled || window.isDestroyed() || (window.isVisible() && !window.isMinimized())) return;
    const { roleId, windowId, messageId, channel } = input;
    const name = typeof input.displayName === "string" ? input.displayName.trim().slice(0, 60) : "";
    try {
      if (!Notification.isSupported()) return;
      const notification = new Notification({
        title: name || "光影书房",
        body: channel === "phone" ? "收到新短信" : "收到新的主动分享",
        icon,
      });
      active.add(notification);
      const release = () => active.delete(notification);
      notification.once("failed", release);
      notification.once("close", release);
      notification.once("click", () => {
        release();
        if (window.isDestroyed()) return;
        reveal();
        open({ roleId, windowId, messageId, channel });
      });
      try { notification.show(); } catch { release(); }
    } catch {
      // 操作系统可能不支持或拒绝通知。应用内的未读和纸笺独立处理。
    }
  }
  return {
    receive,
    setEnabled(value) {
      enabled = value === true;
      if (!enabled) {
        for (const item of active) item.close();
        active.clear();
      }
    },
  };
}

// 只向本次托管后端发送在席状态。锁屏优先，未锁屏时任一可见窗口有焦点即为在席。
function watchDesktopPresence({ app, BrowserWindow, powerMonitor, stdin }) {
  const events = ["focus", "blur", "hide", "show", "minimize", "restore"];
  const disposers = new Set();
  // 重启后端时屏幕可能已锁定。仅检查锁屏，普通空闲不视为离开。
  let locked = false;
  try { locked = powerMonitor.getSystemIdleState(1) === "locked"; }
  catch { /* 平台无法查询初始状态时沿用窗口焦点，等待锁屏事件。 */ }
  let pending, last;
  function publish() {
    pending = undefined;
    if (!stdin.writable) return;
    const focused = BrowserWindow.getFocusedWindow();
    const state = !locked && focused && !focused.isDestroyed() && focused.isVisible() && !focused.isMinimized()
      ? "H" : "A";
    if (state === last) return;
    last = state;
    stdin.write(state);
  }
  // 合并同轮失焦、聚焦事件，避免在应用内部切换窗口时短暂误报离开。
  function schedule() { pending ??= setImmediate(publish); }
  function lock() { locked = true; schedule(); }
  function unlock() { locked = false; schedule(); }
  function watch(win) {
    function remove() {
      for (const name of events) win.off(name, schedule);
      win.off("closed", remove);
      disposers.delete(remove);
      schedule();
    }
    for (const name of events) win.on(name, schedule);
    win.once("closed", remove);
    disposers.add(remove);
  }
  function created(_event, win) { watch(win); schedule(); }
  for (const win of BrowserWindow.getAllWindows()) watch(win);
  app.on("browser-window-created", created);
  powerMonitor.on("lock-screen", lock);
  powerMonitor.on("unlock-screen", unlock);
  publish();

  return () => {
    app.off("browser-window-created", created);
    powerMonitor.off("lock-screen", lock);
    powerMonitor.off("unlock-screen", unlock);
    for (const remove of disposers) remove();
    clearImmediate(pending);
  };
}

module.exports = { createShareNotifications, watchDesktopPresence };
