"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const { createPcControl } = require("../../electron/pc-control.cjs");
const { createPcIndicator } = require("../../electron/pc-indicator.cjs");

// 纯内存模拟宿主与服务，不打开本机窗口、不注册真实热键、不调用电脑工具。
function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = { roleId: "test", displayName: "测试角色", enabled: false, bound: false, commands: false,
    revision: "first", workspace: __dirname, customWorkspace: true,
    history: [{ name: "pc_interact", action: "type", status: "success", startedAt: "2026-01-01T00:00:00Z", text: "私密" }] };
  const state = {
    view, status: { active: null, pending: null }, calls: [], dialogs: [], activity: [],
    trusted: true, answer: async () => ({ response: 0 }), releaseFailures: 0,
    tick: async () => { t.mock.timers.tick(750); await settle(); },
    requests: route => state.calls.filter(call => call.route === route),
    writes: () => state.calls.filter(call => call.method === "PUT").map(call => call.body)
  };
  const pc = createPcControl({
    window: {}, getBase: () => "http://localhost", headers: { "X-Nowadays-Host-Token": "host" },
    trusted: event => event === "main" && state.trusted, reveal() {},
    indicator: { show: data => state.activity.push(data), dispose: () => { state.disposed = true; } },
    dialog: {
      showMessageBox(_win, options) { state.dialogs.push(options); return state.answer(); },
      showOpenDialog() { return { canceled: false, filePaths: [__dirname] }; }
    },
    shell: { async openPath(dir) { state.opened = dir; return ""; } },
    async request(url, options) {
      const route = url.slice("http://localhost/v1/pc/".length);
      assert.equal(options.headers["X-Nowadays-Host-Token"], "host");
      assert.equal(options.redirect, "error");
      state.calls.push({ route, method: options.method, body: options.body && JSON.parse(options.body) });
      if (route === "hold" && state.blocked) return { ok: false, json: () => ({ error: { message: "已有操作" } }) };
      if (route === "release" && state.releaseFailures-- > 0) throw new Error("暂时离线");
      if (route === "stop") state.status = { pending: null, active: null };
      return { ok: true, json: () => route === "roles/test" ? view : route === "hold" ? { holdId: "exclusive" } : state.status };
    }
  });
  state.pc = pc;
  state.run = (action, revision = "first") => pc.configure("main", "test", action, revision);
  t.after(() => pc.dispose());
  return state;
}

test("只允许受信主帧提交指定角色的设置，不向渲染层提供授权通道、路径和工具参数", async t => {
  const f = fixture(t);
  await assert.rejects(f.pc.configure("other", "test", "enable"), /DESK_PC_DENIED/);
  await assert.rejects(f.pc.configure("main", "../status", "get"), /DESK_PC_DENIED/);
  for (const action of ["decision", "hold", "set_workspace", "run"]) await assert.rejects(f.run(action), /DESK_PC_DENIED/);
  assert.equal(f.calls.length, 0);
  const { view } = await f.run("get");
  assert.equal(view.folder, "unit");
  assert.ok(!("workspace" in view));
  assert.deepEqual(view.history, [{ label: "输入文字", status: "success", startedAt: "2026-01-01T00:00:00Z" }]);
  assert.equal((await f.run("enable", "old")).ok, false);
  f.blocked = true;
  assert.equal((await f.run("enable")).message, "已有操作");
  assert.equal(f.dialogs.length, 0);
  assert.deepEqual(f.writes(), []);
});

test("开启电脑和命令行分别以取消为默认按钮，原生确认后提交锁与版本，退出弹窗释放锁", async t => {
  const f = fixture(t);
  f.releaseFailures = 1;
  assert.equal((await f.run("enable")).ok, true);
  assert.deepEqual(f.writes(), []);
  assert.equal(f.requests("release").length, 2);
  assert.match(f.dialogs[0].message, /测试角色.*开启电脑控制/);
  assert.match(f.dialogs[0].detail, /截图.*模型/);
  assert.equal(f.dialogs[0].cancelId, 0);
  assert.equal(f.dialogs[0].defaultId, 0);
  f.answer = async () => ({ response: 1 });
  await f.run("enable");
  await f.run("allow_commands");
  assert.match(f.dialogs[2].detail, /PowerShell.*CMD/);
  assert.deepEqual(f.writes(), ["enable", "allow_commands"].map(action =>
    ({ action, holdId: "exclusive", expectedRevision: "first" })));
  assert.equal(f.requests("release").length, 4);
  f.answer = async () => { f.trusted = false; return { response: 1 }; };
  await f.run("enable");
  assert.equal(f.writes().length, 2);
  assert.equal(f.requests("release").length, 5);
});

test("授权保存后即使连续解锁失败，页面仍收到已保存的开启状态", async t => {
  const f = fixture(t);
  f.releaseFailures = 2;
  f.answer = async () => { f.view.enabled = true; return { response: 1 }; };
  const result = await f.run("enable");
  assert.equal(result.ok, true);
  assert.equal(result.view.enabled, true);
  assert.equal(f.writes().length, 1);
  assert.equal(f.requests("release").length, 2);
});

test("换目录只能取系统选择值，恢复默认、撤权与解绑不增加授权提醒", async t => {
  const f = fixture(t);
  f.view.bound = true;
  await f.run("open_workspace");
  assert.equal(f.opened, __dirname);
  await f.pc.configure("main", "test", "choose_workspace", "first", "fake-input");
  await f.run("reset_workspace");
  for (const action of ["disable_commands", "disable", "unbind"]) await f.run(action);
  assert.deepEqual(f.writes(), [
    { expectedRevision: "first", action: "set_workspace", workspace: __dirname, holdId: "exclusive" },
    { expectedRevision: "first", action: "set_workspace", workspace: null, holdId: "exclusive" },
    ...["disable_commands", "disable", "unbind"].map(action => ({ action, expectedRevision: "first" }))
  ]);
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.requests("hold").length, 2);
});

test("设置弹窗中停止后即使旧弹窗返回开启也不会提交", async t => {
  const f = fixture(t);
  const answer = Promise.withResolvers();
  f.answer = () => answer.promise;
  const enabling = f.run("enable");
  await settle();
  await f.pc.stop();
  assert.ok(f.dialogs[0].signal.aborted);
  answer.resolve({ response: 1 });
  await enabling;
  assert.deepEqual(f.writes(), []);
  assert.equal(f.requests("release").length, 1);
});

const pending = { displayName: "角色", roleId: "test", requestId: "one", command: "PowerShell\n目录\n示例原文" };

test("首次命令只询问一次，保留换行，批准只提交请求 ID，不把命令传到悬浮窗", async t => {
  const f = fixture(t);
  f.status.pending = pending;
  f.answer = async () => ({ response: 1 });
  await f.pc.start();
  await f.tick();
  await f.tick();
  assert.equal(f.dialogs.length, 1);
  assert.match(f.dialogs[0].detail, /PowerShell\n目录\n示例原文/);
  assert.deepEqual(f.activity[0], { name: "角色", action: "等待命令行确认" });
  assert.deepEqual(f.requests("decision").map(call => call.body), [{ requestId: "one", approved: true }]);
  assert.equal(f.requests("hold").length, 0);
  f.status = { active: { ...pending, name: "pc_files", action: "read" }, pending: null };
  await f.tick();
  assert.deepEqual(f.activity.at(-1), { name: "角色", action: "读取文件" });
});

test("命令确认失败按拒绝处理，过期或已停止的命令不接受迟到的授权，退出清理轮询", async t => {
  const f = fixture(t);
  f.status.pending = pending;
  f.answer = async () => { throw new Error("无法弹窗"); };
  await f.pc.start();
  await settle();
  assert.deepEqual(f.requests("decision")[0].body, { requestId: "one", approved: false });
  for (const id of ["expired", "stopped"]) {
    const answer = Promise.withResolvers();
    f.answer = () => answer.promise;
    f.status.pending = { ...pending, requestId: id };
    await f.tick();
    if (id === "expired") { f.status.pending = null; await f.tick(); }
    else await f.pc.stop();
    assert.ok(f.dialogs.at(-1).signal.aborted);
    answer.resolve({ response: 1 });
    await settle();
  }
  assert.equal(f.requests("decision").length, 1);
  await f.pc.dispose();
  assert.ok(f.disposed);
  const count = f.calls.length;
  await f.tick();
  assert.equal(f.calls.length, count);
  assert.equal(f.requests("stop").length, 2);
});

test("状态条不抢焦点，只接收自身主帧的停止，快捷键按活动周期注册和清理", async () => {
  const ipcMain = new EventEmitter();
  const globalShortcut = {
    register(key, fn) { this.key = key; this.stop = fn; return true; },
    unregister(key) { assert.equal(key, this.key); this.key = null; }
  };
  let panel;
  let stopped = 0;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler() {}, send: (_channel, state) => { this.state = state; }
      });
      panel = this;
    }
    async loadFile() {}
    destroy() { this.emit("closed"); }
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
  }
  const screen = { getPrimaryDisplay: () => ({ workArea: { width: 700, x: 0, y: 0 } }) };
  const indicator = createPcIndicator({ BrowserWindow, ipcMain, screen, globalShortcut }, () => stopped++);
  assert.equal(globalShortcut.key, undefined);
  indicator.show({ name: "示例", action: "操作" });
  await settle();
  assert.equal(panel.options.focusable, false);
  assert.ok(panel.visible);
  assert.ok(panel.state.shortcut);
  assert.equal(globalShortcut.key, "Control+Alt+F12");
  ipcMain.emit("pc:stop", { sender: panel.webContents, senderFrame: {} });
  assert.equal(stopped, 0);
  ipcMain.emit("pc:stop", { sender: panel.webContents, senderFrame: panel.webContents.mainFrame });
  globalShortcut.stop();
  assert.equal(stopped, 2);
  indicator.show(null);
  assert.equal(globalShortcut.key, null);
  globalShortcut.register = () => false;
  indicator.show({ name: "示例", action: "操作" });
  await settle();
  assert.equal(panel.state.shortcut, false);
  indicator.dispose();
  assert.equal(ipcMain.listenerCount("pc:stop"), 0);
});
