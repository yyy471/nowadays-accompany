export const GOOGLE_VERTEX_EXPRESS_URL = "https://aiplatform.googleapis.com/v1/publishers/google";
export const GOOGLE_AI_STUDIO_URL = "https://generativelanguage.googleapis.com/v1beta";

/** 桌面表单与 HTTP 适配器共用的服务入口。资源仍单独保存实际协议和用户填写的地址。 */
export const MODEL_PROVIDERS = {
  bailian: { label: "阿里云百炼", protocol: "openai-chat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  ark: { label: "火山方舟", protocol: "openai-chat", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
  siliconflow: { label: "硅基流动", protocol: "openai-chat", baseUrl: "https://api.siliconflow.cn/v1" },
  hunyuan: { label: "腾讯混元", protocol: "openai-chat", baseUrl: "https://api.hunyuan.cloud.tencent.com/v1" },
  ollama: { label: "Ollama", protocol: "openai-chat", baseUrl: "http://127.0.0.1:11434/v1" },
  "google-ai-studio": { label: "Google Gemini / AI Studio", protocol: "google-gemini", baseUrl: GOOGLE_AI_STUDIO_URL },
  "opencode-go": { label: "OpenCode Go", protocol: "openai-chat", baseUrl: "https://opencode.ai/inference/go" },
  deepseek: { label: "DeepSeek", protocol: "openai-chat", baseUrl: "https://api.deepseek.com" },
  openrouter: { label: "OpenRouter", protocol: "openai-chat", baseUrl: "https://openrouter.ai/api/v1" },
  xai: { label: "xAI", protocol: "openai-responses", baseUrl: "https://api.x.ai/v1" },
  zai: { label: "Z.AI", protocol: "openai-chat", baseUrl: "https://api.z.ai/api/paas/v4" },
  mimo: { label: "小米 MiMo", protocol: "openai-chat", baseUrl: "https://api.xiaomimimo.com/v1" },
} as const;

export type ModelProvider = keyof typeof MODEL_PROVIDERS;

export function isModelProvider(value: unknown): value is ModelProvider {
  return typeof value === "string" && Object.hasOwn(MODEL_PROVIDERS, value);
}

export const VERTEX_SAFETY_LEVELS = ["high", "default", "off"] as const;
export type VertexSafetyLevel = typeof VERTEX_SAFETY_LEVELS[number];

export function isVertexPublisherBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return /\/publishers\/google\/*$/i.test(url.pathname) ||
      url.hostname === "aiplatform.googleapis.com" || url.hostname.endsWith("-aiplatform.googleapis.com");
  } catch {
    return false;
  }
}

// 供用户选择的模型 ID，实际可用性由当前端点和账号决定。
export const VERTEX_EXPRESS_MODELS = [
  "gemini-4-neon", "gemini-helium", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon",
  "gemini-3.8-flash", "gemini-3.5-flash", "gemini-3.1-pro-preview", "gemini-3-flash-preview",
  "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
] as const;

export function autoVertexConnection(config: { protocol: string; baseUrl: string; provider?: string | undefined; vertexRouting?: string | undefined }): boolean {
  return config.protocol === "google-gemini" && !config.provider && config.vertexRouting !== "manual"
    && /^https:\/\/aiplatform\.googleapis\.com\/v1(?:beta1)?\/publishers\/google\/*$/.test(config.baseUrl);
}

export function vertexModelPresets(protocol: unknown, baseUrl: unknown): readonly string[] | undefined {
  if (protocol !== "google-gemini" || typeof baseUrl !== "string") return;
  try {
    const url = new URL(baseUrl.trim());
    if (url.origin !== "https://aiplatform.googleapis.com" || url.search || url.hash || url.username || url.password) return;
    if (/^\/v1(?:beta1)?\/publishers\/google\/*$/.test(url.pathname)) return VERTEX_EXPRESS_MODELS;
    if (/^\/v1(?:beta1)?\/projects\/[^/]+\/locations\/global\/publishers\/google\/*$/.test(url.pathname)) return VERTEX_EXPRESS_MODELS;
  } catch {
    return undefined;
  }
}

export function canonicalModel(protocol: string, id: string): string {
  return protocol === "google-gemini" ? id.replace(/^(?:publishers\/google\/)?models\//, "") : id;
}

export function openAiOfficial(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).origin === "https://api.openai.com";
  } catch {
    return false;
  }
}

export function chatOutputField(baseUrl: string, _model?: string): string {
  // OpenAI 官方 Chat Completions 统一使用 max_completion_tokens；兼容网关仍沿用 max_tokens。
  return openAiOfficial(baseUrl) ? "max_completion_tokens" : "max_tokens";
}

export function chatUsageOptions(provider?: string): Record<string, unknown> {
  return provider === "zai" ? {} : { stream_options: { include_usage: true } };
}

export function providerHeaders(provider: unknown, key?: string, protocol?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (provider === "opencode-go") headers["user-agent"] = "Nowadays";
  if (protocol === "anthropic-messages") headers["anthropic-version"] = "2023-06-01";
  if (key) {
    if (protocol === "anthropic-messages") headers["x-api-key"] = key;
    else if (provider === "mimo") headers["api-key"] = key;
    else headers.authorization = "Bearer " + key;
  }
  return headers;
}

export function providerPath(provider: unknown, path: "chat" | "models" | "embeddings", base: string, authenticated = false): string {
  if (path === "models") return provider === "opencode-go" ? "/v1/models" :
    provider === "xai" ? "/language-models" : provider === "openrouter" && authenticated ? "/models/user" : "/models";
  const prefix = provider === "opencode-go" && (path === "chat" || base.replace(/\/+$/, "") === MODEL_PROVIDERS["opencode-go"].baseUrl)
    ? "/openai/v1" : "";
  return prefix + (path === "chat" ? "/chat/completions" : "/embeddings");
}
