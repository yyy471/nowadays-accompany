"use strict";

// 桌面 preload 与主进程边界：渲染层不得持有宿主令牌，preload 不得同步阻塞 IPC。
// 运行：在 apps/desktop 下执行 `npm test`。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const electronDir = path.resolve(__dirname, "../../electron");
const read = name => fs.readFileSync(path.join(electronDir, name), "utf8");
const { isBlockedProxyPath } = require(path.join(electronDir, "backend-proxy.cjs"));

test("设置 preload 零 sendSync、不暴露 hostHeaders 与 desk:config", () => {
  const preload = read("settings-preload.cjs");
  assert.doesNotMatch(preload, /sendSync/);
  assert.doesNotMatch(preload, /desk:config/);
  assert.doesNotMatch(preload, /hostHeaders/);
  assert.match(preload, /isPackaged:\s*process\.argv\.includes\("--nowadays-packaged=1"\)/);
});

test("主进程不再提供 desk:config 同步通道", () => {
  assert.doesNotMatch(read("main.cjs"), /desk:config/);
});

test("角色模块导出仅提供受信主帧目录选择，旧角色包仍可按文件导入", () => {
  const preload = read("settings-preload.cjs");
  const main = read("main.cjs");
  assert.match(preload, /chooseRoleExportDirectory: \(\) => ipcRenderer\.invoke\("settings:choose-transfer-export-directory"\)/);
  assert.doesNotMatch(preload, /chooseRoleExportFile/);
  assert.doesNotMatch(preload, /chooseRoleImportDirectory|chooseRoleImportFile|chooseSkillDirectory/);
  assert.match(main, /ipcMain\.handle\("settings:import-source", async \(event, kind, dropped\) => \{\s*if \(!trusted\(event\) \|\| !importPicker\.supports\(kind\)\)/);
  assert.match(main, /ipcMain\.handle\("settings:choose-transfer-export-directory", async \(event\) => \{\s*if \(!trusted\(event\)\)[\s\S]*?dialog\.showOpenDialog\(window, \{[^}]+properties: \["openDirectory", "createDirectory"\]/);
});

test("拖放仅转发操作系统提供的同名路径，不能手填或伪造", async () => {
  const paths = new Map();
  let bridge;
  require("node:vm").runInNewContext(read("settings-preload.cjs"), {
    process: { isMainFrame: true, platform: "win32", argv: [] },
    location: { href: "desk://bundle/index.html" },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on() {}, invoke: (...args) => args },
      webUtils: { getPathForFile: file => paths.get(file) ?? "" },
    }),
  });
  const pick = (name, selected = name) => {
    const file = { name };
    paths.set(file, "C:\\材料\\" + selected);
    return bridge.importSource("role", [file]);
  };
  assert.deepEqual(bridge.importSource("skill"), ["settings:import-source", "skill"]);
  assert.deepEqual(bridge.pcAssistant("example", "enable", "v1", "forged"),
    ["desk:pc-assistant", "example", "enable", "v1"]);
  assert.equal(pick("角色卡.PNG")[2][0], "C:\\材料\\角色卡.PNG");
  assert.equal(pick("角色包")[2][0], "C:\\材料\\角色包");
  assert.ok((await pick("manifest.json", "别的.json")).error);
  assert.ok((await bridge.importSource("role", [{ name: "manifest.json", path: "C:\\manifest.json" }])).error);
  assert.equal(await bridge.importSource("role", "C:\\manifest.json"), null);
});

test("主进程代理补签宿主令牌并透传中止信号，不再注册 onBeforeSendHeaders", () => {
  const main = read("main.cjs");
  assert.doesNotMatch(main, /onBeforeSendHeaders/);
  assert.match(main, /request\.signal/);
  assert.match(main, /maxSockets:\s*64/);
});

test("桌面代理拦截电脑控制、扩展 UI 与 workspace/path，放行普通角色接口", () => {
  for (const path of ["/v1/pc", "/v1/pc/roles/a", "/v1/pc/decision", "/v1/%70c/hold", "/v1/pc%2Fstop", "/v1/pc\\status"]) {
    assert.equal(isBlockedProxyPath(path), true, path);
  }
  assert.equal(isBlockedProxyPath("/v1/roles/pc/bindings"), false);
  assert.equal(isBlockedProxyPath("/v1/roles/abc/workspace/path"), true);
  assert.equal(isBlockedProxyPath("/v1/roles/abc/workspace/path/"), true);
  assert.equal(isBlockedProxyPath("/v1/extensions/demo/ui/index.html"), true);
  assert.equal(isBlockedProxyPath("/v1/roles/abc/workspace/notes"), false);
});
