import { createHash } from "node:crypto";
import { AppError } from "../domain/errors.js";
import { isRemoteMcpConfig } from "../domain/resource.js";
import type { McpServerConfig, McpToolClient, McpToolInfo } from "./client.js";

// 工程代理与普通 MCP 工具共用启动凭据识别规则，防止工具在结果里回显。
const sensitiveName = /(?:key|token|secret|password|passwd|pwd|auth|bearer|cookie|credential|private)/i;
const publicOption = /^--(?:max-tokens|token-limit|tokens|auth-mode|sort-key)$/i;
const authPrefix = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i;
function credentialValue(value: string | undefined): value is string {
  return !!value && value.trim().length >= 6 && !/^(?:true|false|none|null|off|on|enabled|disabled|default)$/i.test(value.trim());
}

export function isSensitiveMcpParamName(name: string): boolean {
  return sensitiveName.test(name);
}

export function mcpPrivateValues(config: McpServerConfig): string[] {
  if (isRemoteMcpConfig(config)) {
    const values = new Set<string>();
    const add = (raw: string | undefined) => {
      const value = raw?.trim();
      if (!credentialValue(value)) return;
      values.add(raw!);
      if (value !== raw) values.add(value);
    };
    for (const [key, raw] of Object.entries(config.headers)) {
      if (!sensitiveName.test(key)) continue;
      add(raw);
      const stripped = authPrefix.exec(raw.trim())?.[1]?.trim();
      add(stripped);
      if (key.toLowerCase() === "cookie") {
        for (const pair of raw.split(";")) {
          const eq = pair.indexOf("=");
          if (eq >= 0) add(pair.slice(eq + 1));
        }
      }
    }
    try {
      const parsed = new URL(config.url);
      for (const [key, value] of parsed.searchParams.entries()) {
        if (sensitiveName.test(key)) add(value);
      }
    } catch { /* 无效 URL 在 schema 层已拦截 */ }
    return [...values];
  }
  const values = Object.entries(config.env)
    .filter(([key, value]) => sensitiveName.test(key) && credentialValue(value)).map(([, value]) => value);
  for (const [index, arg] of config.args.entries()) {
    const [name = "", ...rest] = arg.split("=");
    if (publicOption.test(name)) continue;
    const sensitive = sensitiveName.test(name);
    const flag = name === "-k" || (name.startsWith("--") && sensitive);
    const value = rest.length && (flag || sensitive) ? rest.join("=")
      : flag ? config.args[index + 1] : /^-k(.+)$/.exec(arg)?.[1];
    if (credentialValue(value) && !/^\d+$/.test(value.trim())) values.push(value);
  }
  return values;
}

export function resourceToolId(resourceId: string, original: string): string {
  return createHash("sha256").update(JSON.stringify([resourceId, original])).digest("hex").slice(0, 24);
}

/** 与 Pi 的既有协议名一致。短后缀只帮助模型辨认，哈希包含未截断的原名和资源 ID。 */
export function mcpToolName(resourceId: string, original: string): string {
  return "mcp_" + resourceToolId(resourceId, original) + "_" + original.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
}

/** 旧协议依赖显示名和列表次序，仅允许在原任务保留的完整目录中唯一匹配。 */
export function legacyMcpName(displayName: string, index: number, original: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40) || "tool";
  return "mcp_" + clean(displayName) + "_" + index + "_" + clean(original);
}

/** 连接与权限复查由各入口负责。原始能力名和业务参数不随主机调用号变动。 */
export function invokeMcpTool(client: McpToolClient, original: string, args: Record<string, unknown>, start: () => string | undefined) {
  const toolCallId = start();
  return client.callTool(original, args, toolCallId ? { meta: { nowadays: { toolCallId } } } : {});
}

export function uniqueToolMap<T extends { name: string }>(tools: readonly T[]): Map<string, T> {
  const result = new Map<string, T>();
  for (const tool of tools) {
    if (result.has(tool.name)) throw new AppError(409, "TOOL_NAME_CONFLICT", "工具协议名称重复，已阻止派发，请核查工具目录");
    result.set(tool.name, tool);
  }
  return result;
}

export function maskMcpPrivateText(text: string, privateValues: readonly string[]): string {
  if (!text || !privateValues.length) return text;
  let masked = text;
  // 按长度倒序替换，确保带前缀的完整凭据先于子串被遮蔽。
  const ordered = [...new Set(privateValues.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    if (masked.includes(secret)) masked = masked.split(secret).join("[redacted]");
  }
  return masked;
}

export function maskMcpPrivateValue<T>(value: T, privateValues: readonly string[]): T {
  if (!privateValues.length || value === null || value === undefined) return value;
  if (typeof value === "string") return maskMcpPrivateText(value, privateValues) as T;
  if (Array.isArray(value)) return value.map((item) => maskMcpPrivateValue(item, privateValues)) as T;
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[maskMcpPrivateText(key, privateValues)] = maskMcpPrivateValue(item, privateValues);
    }
    return result as T;
  }
  return value;
}

export async function discoverMcpTools(client: McpToolClient, resourceId: string, displayName: string, options?: { signal?: AbortSignal }) {
  const tools = (await client.listTools(options)).map((info: McpToolInfo) => ({
    original: info.name,
    name: mcpToolName(resourceId, info.name),
    description: "[" + displayName + "] " + (info.description || info.name),
    inputSchema: info.inputSchema,
    ...(info.readOnlyHint === undefined ? {} : { readOnlyHint: info.readOnlyHint }),
  }));
  return [...uniqueToolMap(tools).values()];
}
