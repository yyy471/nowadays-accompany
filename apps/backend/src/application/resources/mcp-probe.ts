import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import { browserTools } from "../../mcp/browser/tools.js";
import { managedBrowserCommand, type mcpConfigSchema } from "../../domain/resource.js";
import { McpToolClient } from "../../mcp/client.js";
import { AppError } from "../../domain/errors.js";

// Windows 的 stdio 进程启动失败时，SDK 有时只返回“连接已关闭”。
function commandExists(command: string, env: Record<string, string>, cwd: string) {
  const win = process.platform === "win32";
  const searchPath = env.PATH ?? (win ? env.Path : undefined) ?? process.env.PATH ?? "";
  const directories = path.isAbsolute(command) || /[/\\]/.test(command) ? [cwd] : searchPath.split(path.delimiter);
  const suffixes = win ? ["", ...(env.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
  return directories.some(dir => suffixes.some(suffix => existsSync(path.resolve(cwd, dir, command + suffix))));
}

export async function probeMcp(draft: z.infer<typeof mcpConfigSchema>) {
  if (draft.command === managedBrowserCommand) return { tools: browserTools.map(({ name, description }) => ({ name, description })) };
  const workspace = await mkdtemp(path.join(os.tmpdir(), "nowadays-mcp-probe-"));
  let client: McpToolClient | undefined;
  try {
    client = await McpToolClient.connect({ ...draft, env: { ...draft.env, NOWADAYS_WORKSPACE: workspace } }, { cwd: workspace, timeoutMs: 60_000 });
    const tools = await client.listTools();
    return { tools: tools.map(({ name, description }) => ({ name, description })) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const missing = code === "ENOENT" || !commandExists(draft.command, draft.env, workspace);
    const program = path.basename(draft.command).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
    const runtime = ["npx", "node", "npm"].includes(program) ? "Node.js（含 npm）" : program === "uvx" ? "uv" : "对应运行环境";
    throw new AppError(422, "MCP_PROBE_FAILED", missing
      ? `找不到启动程序 ${draft.command}，请安装${runtime}或填写程序完整路径。`
      : "工具服务未能启动或未返回工具列表，请检查运行环境、参数和密钥。");
  } finally {
    await client?.close().catch(() => {});
    await rm(workspace, { recursive: true, force: true });
  }
}
