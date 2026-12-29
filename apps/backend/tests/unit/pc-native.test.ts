import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { compileNativePc, nativeEnvironment } from "../../src/infra/pc-native/compiler.js";
import { createNativePc, nativePcTools, type NativePcTool } from "../../src/infra/pc-native/index.js";
import { exchangeNative, invokeNative, type NativeRequest } from "../../src/infra/pc-native/transport.js";

const windowId = "123:456:789:100";

test("电脑工具只接受当前动作所需的参数，拒绝命令、任意快捷键和无视觉能力的截图", async () => {
  const pc = createNativePc(async () => assert.fail("invalid input dispatched"));
  const cases: [NativePcTool, Record<string, unknown>][] = [
    ["pc_system", { action: "kill" }],
    ["pc_apps", { action: "open", appId: "cmd" }],
    ["pc_apps", { action: "open", appId: "notepad", args: ["test"] }],
    ["pc_apps", { action: "close" }],
    ["pc_windows", { action: "focus", windowId: "123" }],
    ["pc_windows", { action: "list", windowId }],
    ["pc_interact", { windowId, action: "click", x: -1, y: 0 }],
    ["pc_interact", { windowId, action: "scroll", x: 0, y: 0, delta: 0 }],
    ["pc_interact", { windowId, action: "move", x: 10 }],
    ["pc_interact", { windowId, action: "type", text: "内容\n" }],
    ["pc_interact", { windowId, action: "type", text: "内容", key: "Enter" }],
    ...["Win+R", "Ctrl+V", "Alt+F4", "F12"].map(key =>
      ["pc_interact", { windowId, action: "press", key }] as [NativePcTool, Record<string, unknown>]),
  ];
  for (const [name, args] of cases) await assert.rejects(pc.runNativePc(name, args, {}), { code: "PC_INVALID_ARGUMENTS" });
  await assert.rejects(pc.runNativePc("pc_screenshot", { windowId }, {}), { code: "PC_VISION_REQUIRED" });
  for (const target of ["C:\\", "..\\foo", "\\\\shared\\x", "C:\\a\\..\\b", "C:\\a.txt:stream"]) {
    await assert.rejects(pc.recyclePcFile(target, {}), { code: "PC_INVALID_PATH" });
  }
});

test("托管窗口完整传递外框和内容标识，拒绝缺段或无效的子窗口", async () => {
  const hosted = windowId + ":987:654:321";
  const requests: NativeRequest[] = [];
  const pc = createNativePc(async request => {
    requests.push(request);
    return { data: { windowId: hosted } };
  });
  await pc.runNativePc("pc_windows", { action: "inspect", windowId: hosted }, {});
  await pc.runNativePc("pc_interact", { action: "press", key: "Escape", windowId: hosted }, {});
  for (const suffix of [":987", ":987:654", ":0:654:321", ":987:0:321", ":987:654:0", ":987:654:321:1"]) {
    await assert.rejects(pc.runNativePc("pc_windows", { action: "focus", windowId: windowId + suffix }, {}),
      { code: "PC_INVALID_ARGUMENTS" });
  }
  assert.deepEqual(requests.map(request => request.args.windowId), [hosted, hosted]);
});

test("电脑工具只把窗口截图作为图片返回，普通回执不夹带图像", async () => {
  assert.deepEqual(nativePcTools.filter(tool => tool.readOnlyHint).map(tool => tool.name), ["pc_system", "pc_screenshot"]);
  const pc = createNativePc(async () => ({ data: { width: 200 }, jpeg: "YWJj" }));
  const result = await pc.runNativePc("pc_screenshot", { windowId }, { visionSupported: true });
  assert.deepEqual(result.content, [
    { type: "text", text: '{"width":200}' },
    { type: "image", mimeType: "image/jpeg", data: "YWJj" },
  ]);
  const plain = await pc.runNativePc("pc_windows", { action: "inspect", windowId }, {});
  assert.deepEqual(plain.content, [result.content[0]]);
});

test("共用桌面排他锁，失败释放，不排队执行过时请求", async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_, fail) => { reject = fail; });
  const requests: NativeRequest[] = [];
  const pc = createNativePc(async request => {
    requests.push(request);
    if (request.name === "pc_interact") await pending;
    return { data: true };
  });
  const first = pc.runNativePc("pc_interact", { windowId, action: "click", x: 1, y: 2 }, {});
  await assert.rejects(pc.recyclePcFile("C:\\data\\test.txt", {}), { code: "PC_BUSY" });
  reject(new Error("revoked"));
  await assert.rejects(first, /revoked/);
  await assert.rejects(pc.runNativePc("pc_system", { action: "summary" }, { signal: AbortSignal.abort() }), { name: "AbortError" });
  await pc.recyclePcFile("C:\\data\\test.txt", {});
  assert.deepEqual(requests.map(request => request.name), ["pc_interact", "recycle"]);
});

test("重新枚举窗口及打开应用沿用原输入时间，模拟输入后按回执更新时间", async () => {
  const expected: (number | undefined)[] = [];
  const pc = createNativePc(async request => {
    expected.push(request.expectedInput);
    return { data: {}, input: request.name === "pc_interact" ? 101 : request.expectedInput ?? 100 };
  });
  const context = { inputClock: {} };
  await pc.runNativePc("pc_windows", { action: "list" }, context);
  await pc.runNativePc("pc_interact", { action: "press", windowId, key: "Space" }, context);
  await pc.runNativePc("pc_windows", { action: "list" }, context);
  await pc.runNativePc("pc_apps", { action: "open", appId: "paint" }, context);
  assert.deepEqual(expected, [undefined, 100, 101, 101]);
});

test("Windows 辅助进程不继承完整宿主环境", () => {
  const allowed = new Set(["SystemRoot", "WINDIR", "PATH", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
    "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]);
  assert.ok(Object.keys(nativeEnvironment()).every(key => allowed.has(key)));
});

test("Windows 正式辅助进程在启动前拒绝未登记应用", { skip: process.platform !== "win32" }, async () => {
  let dispatched = 0;
  await assert.rejects(invokeNative({ name: "pc_apps", args: { action: "open", appId: "notregistered" } },
    { onDispatch: () => { dispatched++; } }), { code: "PC_APP_UNAVAILABLE" });
  assert.equal(dispatched, 1);
});

test("Windows 离线进程验证应用包、外框复用、回收守卫和动作前的二次权限检查", { skip: process.platform !== "win32" }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "nowadays-pc-test-"));
  t.after(async () => {
    await rm(path.join(dir, "Nowadays.Pc.exe"), { force: true });
    await rmdir(dir);
  });
  const exe = await compileNativePc(path.resolve(import.meta.dirname, "../../src/infra/pc-native"), dir, {
    name: "OfflinePc", source: path.resolve(import.meta.dirname, "../fixtures/pc-native-offline.cs"),
  });
  const request: NativeRequest = { name: "pc_interact", args: { action: "type", text: "中文🎉" } };
  let dispatched = 0;
  const result = await exchangeNative(exe, request, { onDispatch: () => { dispatched++; } });
  assert.deepEqual(result.data, { text: "中文🎉", input: true, browserInput: false, blocked: true, refused: true,
    packageWindows: true, available: ["notepad", "paint"],
    allowed: true, missingReceipt: true, recycled: true });
  assert.equal(dispatched, 1);
  let revoked = false;
  await assert.rejects(exchangeNative(exe, request, {
    onDispatch() { revoked = true; },
    checkDispatch() { if (revoked) throw new Error("permission revoked"); },
  }), /permission revoked/);
});
