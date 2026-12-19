import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import { browserTools } from "../../mcp/browser/tools.js";
import { isRemoteMcpConfig, managedBrowserCommand, type mcpConfigSchema } from "../../domain/resource.js";
import { McpToolClient } from "../../mcp/client.js";
import { isSensitiveMcpParamName } from "../../mcp/tool-catalog.js";
import { AppError } from "../../domain/errors.js";
import type { OutboundNetwork } from "../../model/outbound-network.js";

// Windows 的 stdio 进程启动失败时，SDK 有时只返回“连接已关闭”。
function commandExists(command: string, env: Record<string, string>, cwd: string) {
  const win = process.platform === "win32";
  const searchPath = env.PATH ?? (win ? env.Path : undefined) ?? process.env.PATH ?? "";
  const directories = path.isAbsolute(command) || /[/\\]/.test(command) ? [cwd] : searchPath.split(path.delimiter);
  const suffixes = win ? ["", ...(env.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
  return directories.some(dir => suffixes.some(suffix => existsSync(path.resolve(cwd, dir, command + suffix))));
}

function hasRedactedRemotePlaceholder(url: string, headers: Record<string, string>): boolean {
  if (Object.values(headers).some((value) => value === "***")) return true;
  try {
    const parsed = new URL(url);
    for (const [key, value] of parsed.searchParams.entries()) {
      if (isSensitiveMcpParamName(key) && value === "***") return true;
    }
  } catch { /* ignore */ }
  return false;
}

function remoteProbeMessage(error: unknown, url: string): string {
  const status = typeof (error as { code?: unknown })?.code === "number" ? (error as { code: number }).code : undefined;
  const raw = error instanceof Error ? error.message : "";
  if (raw === "MCP_CONNECT_TIMEOUT" || raw === "MCP_LIST_TIMEOUT") {
    return "连接远程 MCP 超时，请检查服务地址和网络代理设置。";
  }
  if (status === 401 || status === 403 || /\b(401|403)\b|unauthorized/i.test(raw)) {
    return "远程 MCP 鉴权失败，请检查请求头中的密钥配置。";
  }
  if ((status !== undefined && status >= 300 && status < 400) || /redirect/i.test(raw)) {
    return "远程 MCP 地址发生跨站重定向，请直接填写最终的 MCP 服务地址。";
  }
  if (
    status === 405 ||
    status === 406 ||
    (status === 404 && /\/sse(?:\/|$)/i.test(url)) ||
    /method not allowed|event-stream|not acceptable|unexpected content type/i.test(raw)
  ) {
    return "目标地址不支持标准 Streamable HTTP（可能是已废弃的旧 SSE 端点、普通网页或路径不正确），请检查服务地址。";
  }
  return "无法连接远程 MCP 或未返回工具列表，请检查服务地址、网络代理和请求头。";
}

export async function probeMcp(
  draft: z.infer<typeof mcpConfigSchema>,
  outbound?: OutboundNetwork,
  signal?: AbortSignal,
) {
  if (isRemoteMcpConfig(draft)) {
    if (hasRedactedRemotePlaceholder(draft.url, draft.headers)) {
      throw new AppError(400, "MCP_DRAFT_REDACTED", "草稿包含脱敏占位符 ***，请填写完整凭据后再测试。");
    }
    let client: McpToolClient | undefined;
    try {
      client = await McpToolClient.connect(draft, {
        timeoutMs: 30_000,
        ...(outbound && { outbound }),
        ...(signal && { signal }),
      });
      const tools = await client.listTools(signal ? { signal } : undefined);
      return { tools: tools.map(({ name, description }) => ({ name, description })) };
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new AppError(422, "MCP_PROBE_FAILED", remoteProbeMessage(error, draft.url));
    } finally {
      await client?.close().catch(() => {});
    }
  }
  if (draft.command === managedBrowserCommand) return { tools: browserTools.map(({ name, description }) => ({ name, description })) };
  const workspace = await mkdtemp(path.join(os.tmpdir(), "nowadays-mcp-probe-"));
  let client: McpToolClient | undefined;
  try {
    client = await McpToolClient.connect(
      { ...draft, env: { ...draft.env, NOWADAYS_WORKSPACE: workspace } },
      { cwd: workspace, timeoutMs: 60_000, ...(signal && { signal }) },
    );
    const tools = await client.listTools(signal ? { signal } : undefined);
    return { tools: tools.map(({ name, description }) => ({ name, description })) };
  } catch (error) {
    if (signal?.aborted) throw error;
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
