import { z } from "zod";
import { InvalidResourceConfigError } from "./errors.js";
import { isModelProvider, MODEL_PROVIDERS, VERTEX_SAFETY_LEVELS, type ModelProvider } from "./model-providers.js";

export const resourceKindSchema = z.enum(["model", "mcp", "skill"]);
export type ResourceKind = z.infer<typeof resourceKindSchema>;

/** 旧库手工添加的同命令资源也属于内置 Pi。 */
export const managedPiCommand = "nowadays-pi";
export function isManagedPiResource(resource: { kind: ResourceKind; config: Record<string, unknown> }): boolean {
  return resource.kind === "mcp" && resource.config.command === managedPiCommand;
}

export const managedBrowserCommand = "nowadays-browser";
export function browserPathKey(resourceId: string) { return managedBrowserCommand + ":" + resourceId; }
export function isManagedBrowserResource(resource: { kind: ResourceKind; config: Record<string, unknown> }): boolean {
  return resource.kind === "mcp" && resource.config.command === managedBrowserCommand;
}

export const modelProtocolSchema = z.enum([
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "google-gemini",
]);
export type ModelProtocol = z.infer<typeof modelProtocolSchema>;

export const credentialRefSchema = z
  .string()
  .regex(
    /^(env:[A-Za-z_][A-Za-z0-9_]*|file:.+)$/,
    "credentialRef 必须为 env:<NAME> 或 file:<PATH>",
  );

/**
 * 模型服务地址只允许 http/https，且不能把账号、查询串或片段混进基础路径。
 * 统一去掉末尾斜杠，避免同一服务因写法不同被当成两套配置。
 */
export const modelBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .transform((value) => value.replace(/\/+$/, ""))
  .refine(isModelBaseUrl, {
    message: "baseUrl 必须是 http/https 地址，且不能包含账号、查询串或片段",
  });

export function isModelBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.search !== "" || url.hash !== "") {
    return false;
  }
  return url.hostname.length > 0;
}

export const modelVisionSupportSchema = z.enum(["supported", "unsupported", "unknown"]);
export type ModelVisionSupport = z.infer<typeof modelVisionSupportSchema>;

export const modelBaseConfigSchema = z
  .object({
    protocol: modelProtocolSchema,
    provider: z.custom<ModelProvider>(isModelProvider, "未知模型服务商").optional(),
    baseUrl: modelBaseUrlSchema,
    vertexSafety: z.enum(VERTEX_SAFETY_LEVELS).optional(),
    vertexRouting: z.literal("manual").optional(),
    /** 对话模型视觉识图能力声明；未标明时按 unknown 处理并在遇拒图报错时降级。 */
    vision: modelVisionSupportSchema.optional(),
    /** 默认模型名称（选填，供设置界面回显与角色默认预填）。 */
    modelName: z.string().trim().min(1).max(200).optional(),
    credentialRef: credentialRefSchema.optional(),
    /** 可核实的模型容量声明（旧字符口径），供记忆整理分批与旧配置兼容。 */
    maxInputChars: z.number().int().positive().max(10_000_000).optional(),
    maxOutputChars: z.number().int().positive().max(10_000_000).optional(),
    /** 可核实的模型容量声明（token 口径，DL-202 主对话预算优先使用）。 */
    contextWindowTokens: z.number().int().positive().max(10_000_000).optional(),
    maxInputTokens: z.number().int().positive().max(10_000_000).optional(),
    maxOutputTokens: z.number().int().positive().max(10_000_000).optional(),
    pricing: z.object({
      model: z.string().trim().min(1).max(300),
      currency: z.enum(["CNY", "USD"]),
      input: z.number().min(0).max(1e7),
      output: z.number().min(0).max(1e7),
      cached: z.number().min(0).max(1e7).optional(),
    }).strict().optional(),
  })
  .strict()
  .refine((config) => !config.provider || MODEL_PROVIDERS[config.provider].protocol === config.protocol, {
    path: ["protocol"], message: "协议与所选模型服务商不匹配",
  });

export const modelConfigSchema = modelBaseConfigSchema;

export function isRemoteMcpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.hash !== "") {
    return false;
  }
  return url.hostname.length > 0;
}

/** 远程 MCP 地址仅允许 http/https（含本机与局域网），禁止内嵌账号密码与片段（DL-274）。 */
export const remoteMcpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(isRemoteMcpUrl, {
    message: "url 必须是 http/https 地址，且不能包含账号密码或片段",
  });

const httpHeaderName = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const httpHeaderValueForbidden = /[\r\n\0]/;
/** 禁止用户通过自定义请求头覆盖传输层或 MCP 协议保留头（M-1）。 */
const reservedMcpHeaders = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
]);

export const mcpHeadersSchema = z
  .record(z.string(), z.string().max(4000))
  .superRefine((headers, ctx) => {
    const entries = Object.entries(headers);
    if (entries.length > 64) {
      ctx.addIssue({ code: "custom", message: "请求头数量不能超过 64 项" });
      return;
    }
    const seen = new Set<string>();
    for (const [rawKey, value] of entries) {
      const key = rawKey.trim();
      if (!key || key.length > 200 || !httpHeaderName.test(key)) {
        ctx.addIssue({ code: "custom", path: [rawKey], message: `请求头名称 ${rawKey} 无效` });
      }
      if (httpHeaderValueForbidden.test(value)) {
        ctx.addIssue({ code: "custom", path: [rawKey], message: `请求头 ${rawKey} 包含非法控制字符` });
      }
      const lower = key.toLowerCase();
      if (reservedMcpHeaders.has(lower)) {
        ctx.addIssue({ code: "custom", path: [rawKey], message: `请求头 ${rawKey} 由协议保留，不能手动指定` });
      }
      if (seen.has(lower)) {
        ctx.addIssue({ code: "custom", path: [rawKey], message: `请求头 ${rawKey} 存在忽略大小写的重复键` });
      }
      seen.add(lower);
    }
  })
  .transform((headers) => Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.trim(), value])));

export const stdioMcpConfigSchema = z
  .object({
    transport: z.literal("stdio").optional(),
    command: z.string().min(1).max(2000),
    description: z.string().max(2000).optional(),
    args: z.array(z.string().max(2000)).max(200),
    env: z.record(z.string(), z.string()),
  })
  .strict()
  .refine(({ command, args, env }) => command.trim().toLowerCase() !== managedBrowserCommand ||
    (command === managedBrowserCommand && !args.length && !Object.keys(env).length),
    { message: "角色浏览器由应用管理，不能配置启动参数或环境变量" });

export const remoteMcpConfigSchema = z
  .object({
    transport: z.literal("streamable-http"),
    url: remoteMcpUrlSchema,
    description: z.string().max(2000).optional(),
    headers: mcpHeadersSchema.optional().default({}),
  })
  .strict();

export const mcpConfigSchema = z.union([stdioMcpConfigSchema, remoteMcpConfigSchema]);
export type StdioMcpConfig = z.infer<typeof stdioMcpConfigSchema>;
export type RemoteMcpConfig = z.infer<typeof remoteMcpConfigSchema>;
export type McpConfig = z.infer<typeof mcpConfigSchema>;

export function isRemoteMcpConfig(config: unknown): config is RemoteMcpConfig {
  return !!config && typeof config === "object" && !Array.isArray(config) &&
    (config as { transport?: unknown }).transport === "streamable-http" &&
    typeof (config as { url?: unknown }).url === "string";
}

export function isStdioMcpConfig(config: unknown): config is StdioMcpConfig {
  return !!config && typeof config === "object" && !Array.isArray(config) &&
    typeof (config as { command?: unknown }).command === "string";
}

export const skillConfigSchema = z
  .object({
    sourcePath: z.string().min(1).max(2000),
    description: z.string().max(2000).optional(),
  })
  .strict();

const configSchemas = {
  model: modelConfigSchema,
  mcp: mcpConfigSchema,
  skill: skillConfigSchema,
} satisfies Record<ResourceKind, z.ZodType>;

export type ResourceConfig = Record<string, unknown>;

export function parseResourceConfig(
  kind: ResourceKind,
  config: unknown,
): ResourceConfig {
  const result = configSchemas[kind].safeParse(config);
  if (!result.success) {
    throw new InvalidResourceConfigError(
      kind,
      result.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    );
  }
  return result.data as ResourceConfig;
}
