import { execFile } from "node:child_process";
import { rmdirSync, unlinkSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const binary = "Nowadays.Pc.exe";
const systemRoot = process.env.SystemRoot || "C:\\Windows";

// 不让启动的应用继承后端的令牌、代理或运行时注入配置。
export function nativeEnvironment() {
  const env: NodeJS.ProcessEnv = { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, "System32") };
  for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export async function compileNativePc(source: string, destination: string, entry?: { name: string; source: string }): Promise<string> {
  const framework = path.join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319");
  const output = path.join(destination, binary);
  await promisify(execFile)(path.join(framework, "csc.exe"), [
    "/nologo", "/optimize+", "/target:exe", "/platform:x64", "/codepage:65001", "/out:" + output,
    "/r:System.Drawing.dll", "/r:System.Web.Extensions.dll",
    ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"].map(name => "/r:" + path.join(framework, "WPF", name + ".dll")),
    ...["Program.cs", "PackagedApp.cs", "Windows.cs", "Interaction.cs", "Recycle.cs"].map(name => path.join(source, name)),
    ...(entry ? ["/main:" + entry.name, entry.source] : []),
  ], { windowsHide: true, timeout: 25_000, cwd: source, env: nativeEnvironment() });
  return output;
}

// 发行版始终使用随 dist 一起安装的辅助程序。仅 tsx 开发模式需要本地编译。
let developmentBinary: string | undefined;
export async function nativeExecutable() {
  if (!import.meta.url.endsWith(".ts")) return path.join(import.meta.dirname, binary);
  if (developmentBinary) return developmentBinary;
  const directory = await mkdtemp(path.join(tmpdir(), "nowadays-pc-"));
  process.once("exit", () => {
    try { unlinkSync(path.join(directory, binary)); } catch {}
    try { rmdirSync(directory); } catch {}
  });
  developmentBinary = await compileNativePc(import.meta.dirname, directory);
  return developmentBinary;
}
