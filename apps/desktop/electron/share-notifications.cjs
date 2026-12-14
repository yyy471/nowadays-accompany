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

module.exports = { createShareNotifications };
