import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolvePiEntry } from "./client.js";
import { installedExecutable, readAdapterCatalog, type Manifest } from "./engineering-registry.mjs";

export interface EngineeringExecutor {
  id: string; displayName: string; driver: "sdk" | "cli"; modelProtocols: string[];
  nativeResume: boolean; installed: boolean; version: string | null; executablePath?: string; reason?: string;
}

function packageVersion(root: string, name: string) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (data.name === name && typeof data.version === "string" && /^\d+\.\d+\.\d+[\w.-]*$/.test(data.version)) return data.version as string;
  } catch { /* 独立安装的可执行程序按需探测版本。 */ }
  return null;
}

// 发现阶段只读产品清单和本机文件，避免设置页刷新或模型查询启动用户程序。
function* discoverCli(item: Manifest) {
  if (!item.command) return;
  const win = process.platform === "win32";
  const local = path.join(os.homedir(), ".local", "bin");
  const locations = new Set([
    ...(process.env.PATH ?? "").split(path.delimiter),
    local,
    ...(win && process.env.APPDATA ? [path.join(process.env.APPDATA, "npm")] : []),
  ]);
  const target = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  let index = 0;
  const seen = new Set<string>();
  for (const base of locations) {
    index++;
    if (!path.isAbsolute(base) || base.startsWith("\\\\")) continue;
    const exe = installedExecutable(path.join(base, item.command + (win ? ".exe" : "")));
    const source = base === local ? "用户安装目录" : "PATH 第 " + index + " 项";
    if (exe && !seen.has(exe)) {
      seen.add(exe);
      yield { exe, source, version: null };
    }
    if (!win || !item.npmPackage) continue;
    const pkg = path.join(base, "node_modules", item.npmPackage);
    if (!fs.existsSync(pkg)) continue;
    for (const bin of item.windowsBins ?? []) {
      const native = installedExecutable(path.join(pkg, bin.replaceAll("{arch}", process.arch).replaceAll("{target}", target)));
      if (native && !seen.has(native)) {
        seen.add(native);
        yield { exe: native, source: "npm · " + item.npmPackage, version: packageVersion(pkg, item.npmPackage) };
      }
    }
  }
}

// 多候选查询仅由用户主动发起。正常自动查找命中首项即停止。
export function programChoices(id: string) {
  const root = path.join(path.dirname(resolvePiEntry()), "adapters");
  const adapter = readAdapterCatalog(root, true).find(item => item.id === id);
  if (!adapter || "reason" in adapter || adapter.manifest.driver !== "cli") return [];
  return [...discoverCli(adapter.manifest)];
}

function resolveCli(item: Manifest, custom?: string) {
  return custom === undefined ? discoverCli(item).next().value : { exe: installedExecutable(custom), version: null };
}

// 只发现随应用安装的适配器，不能从角色、工作区或工具配置加载模块。
export function engineeringCatalog(executablePaths: Readonly<Record<string, string>> = {}, directory?: string): EngineeringExecutor[] {
  const root = directory ?? path.join(path.dirname(resolvePiEntry()), "adapters");
  const catalog = readAdapterCatalog(root, directory === undefined).map((item): EngineeringExecutor => {
    if ("reason" in item) {
      return { id: item.id, displayName: item.id, driver: item.driver, nativeResume: false,
        modelProtocols: [], installed: false, version: null, reason: item.reason };
    }
    const { id, displayName, driver, nativeResume, modelProtocols } = item.manifest;
    const custom = Object.hasOwn(executablePaths, id) ? executablePaths[id] : undefined;
    const local = driver === "cli" ? resolveCli(item.manifest, custom) : undefined;
    const installed = driver === "sdk" || Boolean(local?.exe);
    return { id, displayName: displayName.trim(), driver, nativeResume, modelProtocols, installed,
      version: item.version ?? local?.version ?? null, ...(local?.exe && { executablePath: local.exe }),
      ...(!installed && { reason: custom !== undefined ? "ENGINEERING_EXECUTABLE_INVALID" : "ENGINEERING_CLI_NOT_FOUND" }) };
  });
  return catalog.sort((a, b) => a.driver === b.driver ? a.id.localeCompare(b.id) : a.driver === "sdk" ? -1 : 1);
}

// 仅在用户明确点击探测时执行，绝不接收任意参数，不回显路径、环境变量或命令输出。
export async function probeEngineeringExecutor(item: EngineeringExecutor) {
  if (!item.installed) return { installed: false, version: null, reason: item.reason ?? "ENGINEERING_ADAPTER_MISSING" };
  if (item.driver === "sdk") return { installed: item.installed, version: item.version };
  if (!item.executablePath) return { installed: false, version: null, reason: "ENGINEERING_CLI_NOT_FOUND" };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-probe-"));
  try {
    const env = { SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, APPDATA: cwd,
      LOCALAPPDATA: cwd, CI: "1", CODEX_HOME: cwd, CLAUDE_CONFIG_DIR: cwd, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" };
    const { stdout } = await promisify(execFile)(item.executablePath, ["--version"], {
      cwd, env, timeout: 5000, maxBuffer: 16_384, windowsHide: true, shell: false,
    });
    const version = stdout.match(/\b\d+\.\d+\.\d+[\w.-]{0,48}/)?.[0];
    if (version) return { installed: true, version };
  } catch { /* 只返回可安全展示的诊断码。 */ }
  finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
  return { installed: false, version: null, reason: "ENGINEERING_CLI_VERSION_UNKNOWN" };
}
