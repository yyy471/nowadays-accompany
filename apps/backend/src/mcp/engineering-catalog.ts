import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { resolvePiEntry } from "./client.js";

const manifestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), displayName: z.string().trim().min(1).max(64),
  driver: z.enum(["sdk", "cli"]), nativeResume: z.boolean(),
  modelProtocols: z.array(z.enum(["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"])).min(1),
  command: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(), npmPackage: z.string().optional(),
  windowsBins: z.array(z.string()).optional(), entry: z.literal("index.mjs"),
});
type Manifest = z.infer<typeof manifestSchema>;
export interface EngineeringExecutor {
  id: string; displayName: string; driver: "sdk" | "cli"; modelProtocols: string[];
  nativeResume: boolean; installed: boolean; version: string | null; executablePath?: string; reason?: string;
}

function installedFile(file: string) {
  try {
    if (!path.isAbsolute(file)) return;
    const real = fs.realpathSync.native(file);
    if (!fs.statSync(real).isFile() || (process.platform === "win32" && path.extname(real).toLowerCase() !== ".exe")) return;
    fs.accessSync(real, fs.constants.X_OK);
    return real;
  } catch { return; }
}

function packageVersion(root: string, name: string) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (data.name === name && typeof data.version === "string" && /^\d+\.\d+\.\d+[\w.-]*$/.test(data.version)) return data.version as string;
  } catch { /* 独立安装的可执行程序按需探测版本。 */ }
  return null;
}

// 发现阶段只读产品清单和本机文件，避免设置页刷新或模型查询启动用户程序。
function resolveCli(item: Manifest, custom?: string) {
  if (custom) return { exe: installedFile(custom), version: null };
  if (!item.command) return;
  const win = process.platform === "win32";
  const locations = new Set([
    ...(process.env.PATH ?? "").split(path.delimiter),
    path.join(os.homedir(), ".local", "bin"),
    ...(win && process.env.APPDATA ? [path.join(process.env.APPDATA, "npm")] : []),
  ]);
  const target = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  for (const base of locations) {
    if (!path.isAbsolute(base) || base.startsWith("\\\\")) continue;
    const exe = installedFile(path.join(base, item.command + (win ? ".exe" : "")));
    if (exe) return { exe, version: null };
    if (!win || !item.npmPackage) continue;
    const pkg = path.join(base, "node_modules", item.npmPackage);
    if (!fs.existsSync(pkg)) continue;
    for (const bin of item.windowsBins ?? []) {
      const native = installedFile(path.join(pkg, bin.replaceAll("{arch}", process.arch).replaceAll("{target}", target)));
      if (native) return { exe: native, version: packageVersion(pkg, item.npmPackage) };
    }
  }
}

// 只发现随应用安装的适配器，不能从角色、工作区或工具配置加载模块。
export function engineeringCatalog(executablePaths: Readonly<Record<string, string>> = {}, directory = path.join(path.dirname(resolvePiEntry()), "adapters")): EngineeringExecutor[] {
  const catalog: EngineeringExecutor[] = [];
  if (!fs.existsSync(directory)) return catalog;
  for (const folder of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const file = path.join(directory, folder.name, "manifest.json");
    if (!fs.existsSync(file)) continue;
    const spec = manifestSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (spec.id !== folder.name || !fs.statSync(path.join(directory, folder.name, spec.entry)).isFile()) {
      throw Error("ENGINEERING_ADAPTER_INVALID");
    }
    const { id, displayName, driver, nativeResume, modelProtocols } = spec;
    const local = driver === "cli" ? resolveCli(spec, Object.hasOwn(executablePaths, id) ? executablePaths[id] : undefined) : undefined;
    const installed = driver === "sdk" || Boolean(local?.exe);
    const version = driver === "sdk" && spec.npmPackage
      ? packageVersion(path.resolve(directory, "../../node_modules", spec.npmPackage), spec.npmPackage) : local?.version ?? null;
    catalog.push({ id, displayName, driver, nativeResume, modelProtocols, installed, version,
      ...(local?.exe && { executablePath: local.exe }), ...(!installed && { reason: "ENGINEERING_CLI_NOT_FOUND" }) });
  }
  return catalog.sort((a, b) => a.driver === b.driver ? a.id.localeCompare(b.id) : a.driver === "sdk" ? -1 : 1);
}

// 仅在用户明确点击探测时执行，绝不接收任意参数，不回显路径、环境变量或命令输出。
export async function probeEngineeringExecutor(item: EngineeringExecutor) {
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
