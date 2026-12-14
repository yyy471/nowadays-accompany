import { createHash } from "node:crypto";
import { AppError } from "../domain/errors.js";
import type { McpServerConfig, McpToolClient, McpToolInfo } from "./client.js";

// 工程代理与普通 MCP 工具共用启动凭据识别规则，防止工具在结果里回显。
const sensitiveName = /(?:key|token|secret|password|passwd|pwd|auth|bearer|cookie|credential|private)/i;
const publicOption = /^--(?:max-tokens|token-limit|tokens|auth-mode|sort-key)$/i;
function credentialValue(value: string | undefined): value is string {
  return !!value && value.trim().length >= 6 && !/^(?:true|false|none|null|off|on|enabled|disabled|default)$/i.test(value.trim());
}

export function mcpPrivateValues(config: McpServerConfig): string[] {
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

export async function discoverMcpTools(client: McpToolClient, resourceId: string, displayName: string) {
  const tools = (await client.listTools()).map((info: McpToolInfo) => ({
    original: info.name,
    name: mcpToolName(resourceId, info.name),
    description: "[" + displayName + "] " + (info.description || info.name),
    inputSchema: info.inputSchema,
    ...(info.readOnlyHint === undefined ? {} : { readOnlyHint: info.readOnlyHint }),
  }));
  return [...uniqueToolMap(tools).values()];
}
