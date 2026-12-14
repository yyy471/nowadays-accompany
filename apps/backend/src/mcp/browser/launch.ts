import { fork, spawn, type ForkOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppError } from "../../domain/errors.js";
import { rolePaths } from "../../infra/backend-paths.js";
import { attachWindowsJob } from "../../infra/process-tree.js";

const windows = process.platform === "win32";
const invalid = () => new AppError(400, "BROWSER_PATH_INVALID", "请选择本机浏览器可执行文件的绝对路径，不能使用目录、链接或快捷方式");

export function executable(file: string) {
  try {
    if (!path.isAbsolute(file) || /[\x00-\x1f]/.test(file) || /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(file) ||
        (windows && (!/^[a-z]:[\\/][^:]+\.exe$/i.test(file) || /[. ][\\/]/.test(file)))) throw invalid();
    const absolute = path.resolve(file);
    for (let dir = path.dirname(absolute); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (!fs.lstatSync(dir).isDirectory()) throw invalid();
    }
    const stat = fs.lstatSync(absolute, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size < 4n) throw invalid();
    const real = fs.realpathSync.native(absolute);
    if (path.relative(absolute, real)) throw invalid();
    fs.accessSync(real, fs.constants.X_OK);
    const fd = fs.openSync(real, "r");
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1n) throw invalid();
      const header = Buffer.alloc(4);
      fs.readSync(fd, header);
      if (windows ? header.readUInt16BE() !== 0x4d5a
        : process.platform === "darwin" ? ![0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(header.readUInt32BE())
        : header.readUInt32BE() !== 0x7f454c46) throw invalid();
    } finally { fs.closeSync(fd); }
    return real;
  } catch { throw invalid(); }
}

export function detectBrowser() {
  const candidates = windows
    ? ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"].flatMap(suffix =>
      [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
        .flatMap(base => base ? [path.join(base, suffix)] : []))
    : process.platform === "darwin"
      ? ["Google Chrome", "Microsoft Edge"].flatMap(name => ["/Applications", path.join(process.env.HOME ?? "", "Applications")]
        .map(root => path.join(root, name + ".app", "Contents/MacOS", name)))
      : ["/opt/google/chrome/chrome", "/opt/microsoft/msedge/msedge", "/usr/lib/chromium/chromium",
        "/usr/lib64/chromium/chromium", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge"];
  for (const file of candidates) {
    try { return executable(file); } catch { /* 继续检查下一个安装位置 */ }
  }
  return null;
}

export function profileDirectory(root: string, roleId: string) {
  const { browserDir, roleDir } = rolePaths(root, roleId);
  const unsafe = () => new AppError(409, "BROWSER_PROFILE_UNSAFE", "角色浏览器目录不可用，请检查目录和链接");
  for (const dir of [root, path.dirname(roleDir), roleDir, browserDir]) {
    if (dir === browserDir && !fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw unsafe();
  }
  const real = fs.realpathSync.native(browserDir);
  if (path.relative(fs.realpathSync.native(root), real) !== path.join("roles", roleId, "browser")) throw unsafe();
  for (const child of ["Default", "Local State", "DevToolsActivePort"]) {
    if (fs.lstatSync(path.join(real, child), { throwIfNoEntry: false })?.isSymbolicLink()) throw unsafe();
  }
  return real;
}

export function browserArgs(profile: string, proxy: string, visible: boolean) {
  return ["--user-data-dir=" + profile, "--profile-directory=Default", "--no-first-run", "--no-default-browser-check",
    "--disable-background-mode", "--proxy-server=" + proxy, "--proxy-bypass-list=<-loopback>", "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-extensions",
    ...(visible ? ["--new-window"] : ["--headless=new", "--remote-debugging-port=0", "--window-size=1280,800",
      "--disable-background-networking", "--disable-sync", "--disable-features=MediaRouter"]),
    "about:blank"];
}

export interface BrowserProcess {
  ready: Promise<string>;
  exited: Promise<void>;
  stop(): void;
}

export type Launch = (command: string, args: string[], cwd: string, visible: boolean) => BrowserProcess;

export const launchBrowser: Launch = (command, args, cwd, visible) => {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "WINDIR", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "HOME", "USERPROFILE",
    "PATH", "TMPDIR", "LANG", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // 先将启动器纳入独占 Job，再启动浏览器。非 Windows 使用独立进程组。
  const launcher: ForkOptions & { windowsHide: boolean } = {
    execArgv: [], env: { SystemRoot: process.env.SystemRoot }, stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  };
  const child = windows ? fork(fileURLToPath(new URL("../../infra/process-launcher.mjs", import.meta.url)), [], launcher)
    : spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "ignore", "pipe"], shell: false });
  let release: (() => void) | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (windows) {
      if (release) release();
      else child.kill();
    } else if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  const exited = new Promise<void>(resolve => child.once("close", () => { stop(); resolve(); }));
  const ready = new Promise<string>((resolve, reject) => {
    const fail = () => { stop(); reject(new AppError(502, "BROWSER_START_FAILED", "浏览器未能启动，请检查程序位置或关闭占用此角色目录的窗口")); };
    const timer = setTimeout(fail, 15_000);
    const started = () => { if (visible) { clearTimeout(timer); resolve(""); } };
    child.once("error", fail);
    void exited.then(() => { clearTimeout(timer); fail(); });
    let log = "";
    child.stderr?.on("data", (data: Buffer) => {
      log = (log + data.toString()).slice(-4096);
      const url = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+)\s/i.exec(log)?.[1];
      if (!visible && url) { clearTimeout(timer); resolve(url); }
    });
    if (!windows) {
      child.once("spawn", started);
      child.once("exit", stop);
    } else child.on("message", ({ type }: { type: string }) => {
      if (stopped) return;
      if (type === "spawned") started();
      else if (type === "ready" && child.pid) {
        try {
          release = attachWindowsJob(child.pid);
          child.send({ command, args, cwd, env, browserWindow: visible }, error => { if (error) fail(); });
        } catch { fail(); }
      } else stop();
    });
  });
  return { ready, exited, stop };
};
