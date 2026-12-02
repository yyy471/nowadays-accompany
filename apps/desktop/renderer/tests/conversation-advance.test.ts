// 对话推进的点击/键盘判定。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as targetModule from "../src/conversation/advance.ts";

const load = async () => targetModule;

test("点击正文与动作推进，交互控件和选区不推进", async () => {
  const { shouldAdvanceFromClick } = await load();
  const plain = { closest: () => null };
  const button = {
    closest: (selector) => (selector.includes("button") ? {} : null),
  };
  assert.equal(shouldAdvanceFromClick(plain, false), true);
  assert.equal(shouldAdvanceFromClick(button, false), false);
  assert.equal(shouldAdvanceFromClick(plain, true), false);
  assert.equal(shouldAdvanceFromClick(null, false), true);
});

test("消息区焦点下 Enter/空格推进，内部控件不处理", async () => {
  const { shouldAdvanceFromKey, shouldAdvanceFromGlobalKey, shouldAdvanceFromClick } = await load();
  const host = {};
  assert.equal(shouldAdvanceFromKey("Enter", host, host), true);
  assert.equal(shouldAdvanceFromKey(" ", host, host), true);
  assert.equal(shouldAdvanceFromKey("Tab", host, host), false);
  assert.equal(shouldAdvanceFromKey("Enter", {}, host), false);

  const stageArea = { closest: () => null };
  const inputArea = { closest: (s) => (s.includes("textarea") ? {} : null) };
  const toolbarArea = { closest: (s) => (s.includes(".dialogue-pane-toolbar") ? {} : null) };
  const menuItem = { closest: (s) => (s.includes('[role="menuitem"]') ? {} : null) };
  assert.equal(shouldAdvanceFromGlobalKey({ key: " ", target: stageArea }), true);
  assert.equal(shouldAdvanceFromGlobalKey({ key: "Enter", target: stageArea }), true);
  assert.equal(shouldAdvanceFromGlobalKey({ key: " ", target: stageArea, blocked: true }), false);
  assert.equal(shouldAdvanceFromGlobalKey({ key: " ", target: stageArea, repeat: true }), false);
  assert.equal(shouldAdvanceFromGlobalKey({ key: " ", target: stageArea, ctrlKey: true }), false);
  assert.equal(shouldAdvanceFromGlobalKey({ key: " ", target: inputArea }), false);
  assert.equal(shouldAdvanceFromGlobalKey({ key: " ", target: toolbarArea }), false);
  assert.equal(shouldAdvanceFromClick(menuItem, false), false);
});
