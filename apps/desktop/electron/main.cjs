"use strict";

const { app, BrowserWindow, Menu, Tray, Notification, dialog, globalShortcut, ipcMain, nativeTheme, net, powerMonitor, protocol, safeStorage, screen, shell } = require("electron");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { resolveBackendLayout, resolveNodeExecutable } = require("./backend-paths.cjs");
const { createBackendLog, summarizeBackendFailure } = require("./backend-log.cjs");
const { resolveManagedMasterKey } = require("./master-key.cjs");
const { extensionHandler, allowSlotNavigation } = require("./extension-protocol.cjs");
const { isBlockedProxyPath, proxyBackendRequest } = require("./backend-proxy.cjs");
const importPicker = require("./import-picker.cjs");
const { createWindowIntent } = require("./window-intent.cjs");
const { createPcControl } = require("./pc-control.cjs");
const { createPcIndicator } = require("./pc-indicator.cjs");

const { createShareNotifications, watchDesktopPresence } = require("./share-notifications.cjs");

if (process.platform === "win32") app.setAppUserModelId("app.nowadays.desk");
const home = "desk://bundle/index.html";
const icon = join(__dirname, "..", "assets", "window.png");
const assets = /^\/(?:index\.html|assets\/[a-z0-9-_]+\.(?:js|css|webp|svg|woff2?|png|ico|ogg))$/i;
const rendererRoot = join(__dirname, "..", "renderer", "dist");

protocol.registerSchemesAsPrivileged([
  { scheme: "nd-ext", privileges: { standard: true, secure: true } },
  {
    scheme: "desk",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

let window;
let tray;
let quitting = false;
let allowQuit = false;
let windowIntents;
let quitPromise = null;
let pcShutdown;
let backendChild = null;
let canOpenBackendLogs = false;
const configuredBackend = process.env.NOWADAYS_BACKEND_URL?.replace(/\/$/, "");
let backendBaseUrl = "";
const hostToken = configuredBackend ? process.env.NOWADAYS_HOST_TOKEN : require("node:crypto").randomBytes(32).toString("hex");
const hostHeaders = hostToken ? { "X-Nowadays-Host-Token": hostToken } : {};
let backendReadyPromise = null;

const backendLogDirectory = () => join(app.getPath("userData"), "logs");

// 开发仓库与打包产物的后端、预置素材与 Node 运行时位置统一由布局解析给出（310 §3.2）。
function backendLayout() {
  return resolveBackendLayout({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    dirname: __dirname,
    env: process.env
  });
}

function resolveNode24Executable(layout) {
  return resolveNodeExecutable({ layout, env: process.env, exists: fs.existsSync });
}

async function startManagedBackend() {
  if (quitting) throw new Error("桌面正在退出。");
  if (backendChild) throw new Error("上一轮本地服务仍未退出。");
  const layout = backendLayout();
  const backendRoot = layout.backendRoot;
  // 打包态写到用户数据目录，避免落在 Program Files 类只读安装位导致后端写失败；
  // 仓库态仍用后端的本地目录，脚本可用 NOWADAYS_APP_ROOT 覆盖。
  const appRoot = process.env.NOWADAYS_APP_ROOT
    || (app.isPackaged ? join(app.getPath("userData"), "data") : resolve(backendRoot, ".nowadays-desktop"));
  const nodeBin = resolveNode24Executable(layout);
  const mainScript = layout.entry;

  // 托管主密钥：优先 DPAPI 密文复用/迁移/生成；失败时安全中止并交由上层提示。
  let masterKey;
  try {
    masterKey = resolveManagedMasterKey({ appRoot, safeStorage });
  } catch (error) {
    console.error("backend_master_key_error", error instanceof Error ? error.message : String(error));
    throw new Error("无法准备本机服务的主密钥。");
  }

  const { promise: started, resolve: resolveStart, reject: rejectStart } = Promise.withResolvers();
  let managed;
  const log = createBackendLog({
    logDirectory: backendLogDirectory(),
    hostToken,
    extraSecrets: masterKey.masterKeyBase64 ? [masterKey.masterKeyBase64] : [],
    onStdoutLine(line) {
      if (!managed || managed.closed || managed.stopPromise || quitting) return;
      try {
        const evt = JSON.parse(line);
        if (evt.event === "listening" && evt.port) {
          clearTimeout(managed.startTimer);
          resolveStart({ base: `http://${evt.host || "127.0.0.1"}:${evt.port}`, managed });
        }
      } catch {
        // 非就绪协议日志仅落盘。
      }
    }
  });
  canOpenBackendLogs = log.canOpenLogs;
  log.lifecycle("backend_master_key mode=" + masterKey.mode);
  let child;
  try {
    child = spawn(
      nodeBin,
      [
        ...layout.nodeArgs,
        mainScript,
        "--app-root",
        appRoot,
        "--preset-assets-dir",
        layout.presetAssetsDir,
        "--port",
        "0",
        "--watch-stdin"
      ],
      {
        cwd: backendRoot,
        env: {
          ...process.env,
          NOWADAYS_HOST_TOKEN: hostToken,
          ...(masterKey.masterKeyBase64 ? { NOWADAYS_MASTER_KEY: masterKey.masterKeyBase64 } : {}),
          NOWADAYS_PI_MCP_ROOT: layout.piMcpRoot,
          // 启用 Node 24 原生 V8 编译缓存，加速打包态后端冷/温启动（410 R2-12）。
          NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(app.getPath("userData"), "node-compile-cache"),
          NO_COLOR: "1"
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      }
    );
  } catch (error) {
    log.lifecycle(error.message);
    log.close();
    throw new Error(summarizeBackendFailure({ error, stderrTail: log.stderrTail }));
  }
  managed = backendChild = {
    child, log, stopPromise: null, forceKill: null, closed: false,
    bootAbort: new AbortController(),
    cancelStart: () => rejectStart(new Error("本地服务已结束启动。"))
  };
  log.lifecycle(`backend_spawn pid=${child.pid ?? "unknown"}`);
  child.stdin.on("error", error => log.lifecycle(`backend_stdin_error ${error.message}`));
  child.stdout.on("data", chunk => log.stdout(chunk));
  child.stderr.on("data", chunk => log.stderr(chunk));
  child.once("error", error => {
    managed.spawnError = error;
    log.lifecycle(`backend_spawn_error ${error.message}`);
  });
  managed.startTimer = setTimeout(() => rejectStart(new Error("等待本地服务启动超时。")), 18000);
  managed.drained = new Promise(resolveClose => {
    child.once("close", (code, signal) => {
      managed.closed = true;
      managed.stopPresence?.();
      clearTimeout(managed.startTimer);
      resolveClose({ code, signal });
    });
  }).then(async ({ code, signal }) => {
    if (managed.forceKill) await managed.forceKill;
    log.lifecycle(`backend_close pid=${child.pid ?? "unknown"} code=${code} signal=${signal}`);
    log.close();
    if (backendChild === managed) {
      backendChild = null;
      backendBaseUrl = "";
      if (managed.ready) {
        backendReadyPromise = null;
        if (!quitting && !managed.stopPromise) managed.onUnexpectedExit();
      }
    }
    const failure = new Error(summarizeBackendFailure({ code, signal, error: managed.spawnError, stderrTail: log.stderrTail }));
    if (code !== 0 || signal) managed.abnormalExit = failure;
    rejectStart(failure);
    return failure;
  });
  managed.stopPresence = watchDesktopPresence({ app, BrowserWindow, powerMonitor, stdin: child.stdin });
  return started;
}

async function waitForDrain(managed, timeout) {
  let timer;
  try {
    return await Promise.race([
      managed.drained.then(() => true),
      new Promise(resolveWait => { timer = setTimeout(() => resolveWait(false), timeout); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function forceWindowsBackendTree(managed) {
  const { child, log } = managed;
  log.lifecycle(`backend_shutdown_timeout pid=${child.pid} taskkill /T /F after 5000ms`);
  return new Promise(resolveKill => {
    execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
      { timeout: 2000, windowsHide: true, encoding: "buffer" }, (error, _stdout, stderr) => {
        const locale = Intl.DateTimeFormat().resolvedOptions().locale;
        const detail = new TextDecoder(locale.startsWith("zh-CN") ? "gbk" : "utf-8")
          .decode(stderr).trim().replace(/[\r\n]+/g, " ");
        log.lifecycle(error ?
          `backend_taskkill_failed pid=${child.pid} code=${error.code ?? "unknown"} signal=${error.signal ?? "none"} ${detail}` :
          `backend_taskkill_complete pid=${child.pid}`);
        resolveKill();
      });
  });
}

function stopManagedBackend() {
  const managed = backendChild;
  if (!managed) return Promise.resolve();
  const { child, log } = managed;
  managed.stopPromise ??= (async () => {
    managed.stopPresence?.();
    managed.bootAbort.abort();
    if (quitting) managed.cancelStart();
    if (!managed.closed && !child.stdin.destroyed && !child.stdin.writableEnded) {
      log.lifecycle(`backend_shutdown_request pid=${child.pid ?? "unknown"} source=stdin`);
      child.stdin.end();
    }
    if (await waitForDrain(managed, 5000)) return;
    if (backendChild === managed && !managed.closed && child.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") {
        managed.forceKill = forceWindowsBackendTree(managed);
        await managed.forceKill;
      } else {
        log.lifecycle(`backend_shutdown_timeout pid=${child.pid} SIGTERM after 5000ms`);
        child.kill("SIGTERM");
      }
    }
    if (await waitForDrain(managed, 2000)) return;
    log.lifecycle(`backend_shutdown_drain_timeout pid=${child.pid ?? "unknown"}`);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    log.close();
  })();
  return managed.stopPromise;
}

function revealDesk() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function trusted(event) {
  return window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === home;
}

const backendHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const backendHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

function startDesk() {
  protocol.handle("desk", async (request) => {
    const { hostname, pathname, search } = new URL(request.url);
    if (hostname !== "bundle") {
      return new Response(null, { status: 404 });
    }

    // 1. 暴露当前连接的本地后端地址与状态
    if (pathname === "/api-config.json") {
      return new Response(
        JSON.stringify({
          backendBaseUrl,
          connected: Boolean(backendBaseUrl),
          // 自动化脚本用它跳过冷启动选角页，直接进入工作区。
          skipRolePicker: process.env.NOWADAYS_SKIP_ROLE_PICKER === "1"
        }),
        {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" }
        }
      );
    }

    // 2. 同源代理 /v1/* 请求（含 HTTP 与 SSE）至真实本地后端；使用独立 Node 连接池避免 Chromium 单源 6 连接阻塞。
    if (pathname.startsWith("/v1/")) {
      // 扩展文件、电脑控制和角色目录路径均不通过通用代理提供。
      if (isBlockedProxyPath(pathname)) return new Response(null, { status: 404 });
      const offline = () => Response.json(
        { error: { code: "BACKEND_OFFLINE", message: "本地服务暂时连不上" } }, { status: 503 }
      );
      if (!backendBaseUrl) return offline();
      const targetUrl = `${backendBaseUrl}${pathname}${search}`;
      const headers = new Headers(request.headers);
      // 主进程代理向固定后端补签：所有方法统一签发，渲染层不再持有宿主令牌。
      if (hostToken && !pathname.startsWith("/v1/internal/")) headers.set("X-Nowadays-Host-Token", hostToken);
      try {
        return await proxyBackendRequest(targetUrl, request, headers, {
          httpAgent: backendHttpAgent,
          httpsAgent: backendHttpsAgent
        });
      } catch (err) {
        // 用户主动中止是正常信号，继续向上抛出，不能伪装成后端离线。
        if (request.signal?.aborted || err?.name === "AbortError") throw err;
        return offline();
      }
    }

    // 3. 静态资源服务
    if (request.method !== "GET" || !assets.test(pathname)) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(join(rendererRoot, pathname.slice(1))).href);
  });

  let coverShown = false;
  Menu.setApplicationMenu(null);
  window = new BrowserWindow({
    width: 1440,
    height: 840,
    minWidth: 720,
    minHeight: 540,
    useContentSize: true,
    title: "Nowadays · 光影书房",
    icon,
    show: false,
    backgroundColor: "#1b1e2b",
    titleBarStyle: "default",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: join(__dirname, "settings-preload.cjs"),
      additionalArguments: [app.isPackaged ? "--nowadays-packaged=1" : "--nowadays-packaged=0"] }
  });
  // 协议只注册一次。离线时返回 503，恢复后每次请求读取新端口。
  window.webContents.session.protocol.handle("nd-ext", request =>
    extensionHandler(backendBaseUrl, (url, init) => net.fetch(url, { ...init, headers: hostHeaders }))(request));
  const pc = createPcControl({
    window, dialog, shell, trusted, reveal: revealDesk, headers: hostHeaders,
    getBase: () => hostToken ? backendBaseUrl : "",
    indicator: createPcIndicator({ BrowserWindow, screen, ipcMain, globalShortcut }, () => pc.stop())
  });
  ipcMain.handle("desk:pc-assistant", pc.configure);
  if (hostToken) void pc.start();
  let restartTimer;
  let retryDelay = 1000;
  function scheduleRecovery() {
    if (quitting || restartTimer || window.isDestroyed()) return;
    restartTimer = setTimeout(async () => {
      restartTimer = undefined;
      if (quitting || window.isDestroyed()) return;
      const result = await ensureBackend();
      if (!result.ok) scheduleRecovery();
    }, retryDelay);
    retryDelay = Math.min(30_000, retryDelay * 2);
  }
  async function prepareBackend() {
    const { base, managed } = configuredBackend ? { base: configuredBackend } : await startManagedBackend();
    const timeout = AbortSignal.timeout(18000);
    const signal = managed ? AbortSignal.any([timeout, managed.bootAbort.signal]) : timeout;
    const check = async () => {
      const response = await fetch(base + "/v1/health", { headers: hostHeaders, redirect: "error", signal });
      if (!response.ok || (await response.json()).status !== "ok") throw new Error("本地服务健康检查未通过。");
    };
    try {
      if (managed) await Promise.race([check(), managed.drained.then(failure => { throw failure; })]);
      else await check();
    } catch (error) {
      if (managed && (managed.closed || managed.child.exitCode !== null || managed.child.signalCode !== null)) {
        throw await managed.drained;
      }
      if (managed && error.message === "fetch failed") {
        await stopManagedBackend();
        if (!managed.forceKill && managed.abnormalExit) throw managed.abnormalExit;
      }
      throw error;
    }
    if (quitting || (!configuredBackend && (!managed || backendChild !== managed || managed.closed || managed.stopPromise))) {
      throw new Error("本地服务已结束启动。");
    }
    // HTTP 与 SSE 全部经 desk://bundle/v1/* 由主进程补签宿主令牌，渲染层不再直连后端。
    if (managed) {
      const readyAt = Date.now();
      managed.ready = true;
      managed.onUnexpectedExit = () => {
        if (Date.now() - readyAt > 60_000) retryDelay = 1000;
        scheduleRecovery();
      };
    }
    backendBaseUrl = base;
    return { ok: true, skipRolePicker: process.env.NOWADAYS_SKIP_ROLE_PICKER === "1", isPackaged: app.isPackaged };
  }
  function ensureBackend() {
    backendReadyPromise ??= prepareBackend().catch(async error => {
      await stopManagedBackend();
      backendReadyPromise = null;
      const reason = error.message === "fetch failed" ? "无法连接本地服务。" :
        error.name === "TimeoutError" ? "等待本地服务响应超时。" : error.message;
      return { ok: false, reason, canOpenLogs: !configuredBackend && canOpenBackendLogs };
    });
    return backendReadyPromise;
  }
  ipcMain.handle("desk:boot", event => {
    if (!trusted(event)) throw new Error("DESK_BOOT_DENIED");
    return ensureBackend();
  });
  ipcMain.handle("desk:desktop-info", event => {
    if (!trusted(event)) throw new Error("DESK_INFO_DENIED");
    return {
      // 脚本入口启动时 app.getVersion() 可能是 Electron 本身的版本。
      version: require("../package.json").version,
      canOpenLogs: !configuredBackend && canOpenBackendLogs
    };
  });
  ipcMain.handle("desk:open-backend-logs", async (event, ...args) => {
    if (!trusted(event) || args.length) throw new Error("DESK_BACKEND_LOGS_DENIED");
    if (configuredBackend || !canOpenBackendLogs) return { ok: false, message: "本地服务日志目录不可用。" };
    try {
      const result = await shell.openPath(backendLogDirectory());
      if (!result) return { ok: true };
    } catch {
      // 不将系统路径或本机错误带回界面。
    }
    return { ok: false, message: "无法打开本地服务日志目录。" };
  });
  ipcMain.on("desk:window-theme", (event, preset, color) => {
    if (!trusted(event) || !["daylight", "nightwave"].includes(preset) || typeof color !== "string" || !/^#[a-f0-9]{6}$/i.test(color)) return;
    nativeTheme.themeSource = preset === "nightwave" ? "dark" : "light";
    if (process.platform === "win32") window.setAccentColor(color);
    window.setBackgroundColor(color);
    clearTimeout(coverTimer);
    if (!coverShown) { coverShown = true; revealDesk(); }
  });
  ipcMain.handle("settings:choose-engineering-program", async (event) => {
    if (!trusted(event)) throw new Error("ENGINEERING_PICKER_DENIED");
    const win = process.platform === "win32";
    const result = await dialog.showOpenDialog(window, {
      title: "选择本机工程程序",
      properties: ["openFile"],
      ...(win && { filters: [{ name: "可执行程序", extensions: ["exe"] }] }),
    });
    const file = result.filePaths[0];
    if (result.canceled || !file) return null;
    if (win && !/^[a-z]:[\\/].+\.exe$/i.test(file)) throw new Error("ENGINEERING_EXECUTABLE_INVALID");
    return file;
  });
  ipcMain.handle("settings:choose-transfer-export-directory", async (event) => {
    if (!trusted(event)) {
      throw new Error("SETTINGS_TRANSFER_EXPORT_DENIED");
    }
    const result = await dialog.showOpenDialog(window, {
      title: "选择导出位置",
      properties: ["openDirectory", "createDirectory"]
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  let picking = false;
  ipcMain.handle("settings:import-source", async (event, kind, dropped) => {
    if (!trusted(event) || !importPicker.supports(kind)) throw new Error("SETTINGS_TRANSFER_IMPORT_DENIED");
    if (picking) return null;
    picking = true;
    try {
      const paths = dropped ?? await importPicker.select(window, kind, { app, dialog });
      return await importPicker.resolveSelection(kind, paths);
    } catch (error) {
      return { error: error.message === "IMPORT_CHANGED" ? "读取时文件发生变化，请重新选择。"
        : "无法读取导入材料，请检查文件是否存在且可访问。" };
    } finally {
      picking = false;
    }
  });
  ipcMain.handle("desk:open-role-workspace", async (event, roleId) => {
    if (!trusted(event)) {
      throw new Error("DESK_OPEN_WORKSPACE_DENIED");
    }
    const failed = { ok: false, message: "无法打开角色工作空间目录。" };
    if (typeof roleId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(roleId)) return failed;
    if (!backendBaseUrl) return failed;
    try {
      // 目录由后端给出，主进程自行校验；绝对路径不回传渲染层。
      const response = await fetch(
        `${backendBaseUrl}/v1/roles/${encodeURIComponent(roleId)}/workspace/path`,
        { headers: hostHeaders, redirect: "error" }
      );
      if (!response.ok) return failed;
      const payload = await response.json();
      const dir = payload?.path;
      if (typeof dir !== "string" || !dir) return failed;
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return failed;
      const outcome = await shell.openPath(dir);
      return outcome ? failed : { ok: true };
    } catch {
      return failed;
    }
  });
  window.webContents.on("will-frame-navigate", event => {
    if (!event.isMainFrame && !allowSlotNavigation(event, window.webContents.mainFrame)) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-prevent-unload", (event) => {
    if (windowIntents.pending) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning", message: "配置有改动未保存。要放弃修改并离开吗？",
      buttons: ["继续编辑", "放弃修改"], defaultId: 0, cancelId: 0, noLink: true
    });
    if (choice === 1) event.preventDefault();
  });
  const intents = windowIntents = createWindowIntent({
    send(channel, data) {
      if (!window.isDestroyed() && !window.webContents.isCrashed()) window.webContents.send("desk:intent-" + channel, data);
    },
    reveal: revealDesk,
    async fallback(action) {
      const { response } = await dialog.showMessageBox(window, {
        type: "warning", message: "书房窗口暂时没有响应。",
        detail: action === "quit" ? "退出将放弃尚未保存的修改。" : "可以保留当前窗口并隐藏到托盘。",
        buttons: ["取消", action === "quit" ? "放弃修改并退出" : "保留草稿并隐藏"], defaultId: 0, cancelId: 0, noLink: true
      });
      return response === 1;
    },
    commit(action) {
      if (action === "hide") { window.hide(); return; }
      quitting = true;
      // 已确认的退出直接销毁唯一主窗，挂死的渲染器也不会再次进入 beforeunload。
      window.destroy(); // window-all-closed 统一调用 app.quit()。
    }
  });
  const shares = createShareNotifications({
    Notification, window, icon, reveal: revealDesk,
    open: target => window.webContents.send("desk:open-share", target),
  });
  ipcMain.on("desk:share-enabled", (event, enabled) => {
    if (trusted(event)) shares.setEnabled(enabled);
  });
  ipcMain.on("desk:share", (event, notice) => {
    if (trusted(event)) shares.receive(notice);
  });
  ipcMain.on("desk:intent-waiting", (event, id) => { if (trusted(event)) intents.waiting(id); });
  ipcMain.on("desk:intent-reply", (event, id, accepted) => { if (trusted(event)) intents.reply(id, accepted); });
  window.on("close", event => {
    if (quitting) return;
    event.preventDefault();
    intents.request("hide");
  });
  tray = new Tray(icon);
  tray.setToolTip("Nowadays · 光影书房");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开光影书房", click: revealDesk },
      { label: "停止电脑操作", enabled: !!hostToken, click: () => pc.stop() },
      { label: "退出 Nowadays", click: () => intents.request("quit") }
    ])
  );
  tray.on("double-click", revealDesk);
  let coverTimer;
  let showingFailure = false;
  function openDesk() {
    clearTimeout(coverTimer);
    coverShown = false;
    coverTimer = setTimeout(() => {
      if (!coverShown) void showFailure("启动页面没有及时响应。");
    }, 30_000);
    void window.loadURL(home).catch(() => showFailure("无法加载启动页面。"));
  }
  async function showFailure(detail) {
    if (showingFailure || quitting || window.isDestroyed()) return;
    showingFailure = true;
    clearTimeout(coverTimer);
    revealDesk();
    try {
      const { response } = await dialog.showMessageBox(window, {
        type: "error", message: "光影书房窗口无法正常显示", detail,
        buttons: ["重新加载", "退出"], defaultId: 0, cancelId: 1, noLink: true
      });
      if (quitting || window.isDestroyed()) return;
      if (response === 0) openDesk();
      else {
        quitting = true;
        window.destroy();
      }
    } finally {
      showingFailure = false;
    }
  }
  window.webContents.on("render-process-gone", (_event, details) => {
    void showFailure("页面进程已退出（" + details.reason + "）。");
  });
  window.once("closed", () => {
    pcShutdown = pc.dispose();
    shares.setEnabled(false);
    clearTimeout(coverTimer);
    clearTimeout(restartTimer);
  });
  openDesk();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", revealDesk);
  app.on("before-quit", event => {
    if (allowQuit) return;
    if (!quitting && window && !window.isDestroyed()) {
      event.preventDefault();
      windowIntents.request("quit");
      return;
    }
    quitting = true;
    event.preventDefault();
    quitPromise ??= (async () => {
      try {
        await pcShutdown;
        if (!configuredBackend) await stopManagedBackend();
      } finally {
        allowQuit = true;
        app.quit();
      }
    })();
  });
  app.on("window-all-closed", () => {
    app.quit();
  });
  void app.whenReady().then(startDesk).catch(() => {
    if (quitting) return;
    dialog.showErrorBox("无法启动光影书房", "主窗口初始化失败，请重新启动 Nowadays。");
    quitting = true;
    if (window && !window.isDestroyed()) window.destroy();
    else app.quit();
  });
}
