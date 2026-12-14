"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createShareNotifications } = require("../../electron/share-notifications.cjs");

test("默认关闭，前台、非来信和重复消息不弹窗，最小化和托盘点击恢复到原渠道", () => {
  const events = [], notifications = [];
  let minimized = false, visible = true;
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; }
    show() { notifications.push(this); }
    close() { this.emit("close"); events.push("closed"); }
  }
  const controller = createShareNotifications({
    Notification, window: { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized },
    reveal: () => events.push("restore"), open: target => events.push(target),
  });
  const target = { roleId: "role", windowId: "main", messageId: "one", channel: "phone" };
  const message = { ...target, source: "autonomy_share", displayName: "阿澄", summary: "短信隐私", phoneMessage: "不可见" };
  visible = false;
  controller.receive({ ...message, messageId: "off" });
  controller.setEnabled(true);
  controller.receive({ ...message, messageId: "off" });
  visible = true;
  controller.receive({ ...message, messageId: "foreground" });
  minimized = true;
  controller.receive({ ...message, messageId: "foreground" });
  for (const source of ["tool_started", "reflection", "assistant", "outfit", "task_circuit_breaker"]) {
    controller.receive({ ...message, source });
  }
  assert.equal(notifications.length, 0);
  controller.receive(message);
  controller.receive(message);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].options.body, "收到新短信");
  assert.doesNotMatch(JSON.stringify(notifications[0].options), /短信隐私|不可见/);
  notifications[0].emit("click");
  assert.deepEqual(events, ["restore", target]);
  minimized = false;
  visible = false;
  controller.receive({ ...message, channel: "scene", messageId: "two" });
  notifications[1].emit("click");
  assert.deepEqual(events.slice(2), ["restore", { ...target, channel: "scene", messageId: "two" }]);
  controller.receive({ ...message, messageId: "three" });
  controller.setEnabled(false);
  controller.receive({ ...message, messageId: "four" });
  assert.equal(events.at(-1), "closed");
  assert.equal(notifications.length, 3);
});
