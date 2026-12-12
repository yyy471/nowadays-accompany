import type { ModelServiceConfig } from "../domain/model.js";

// 只接受官方根或标准 v1 根。严格匹配原串，避免 URL 规范化后隐藏用户信息、路径跳转或空查询。
// 借用同一资源的凭据和能力声明，不改写持久化配置，也不在宿主转换消息。
export function engineeringRoute(config: ModelServiceConfig, protocols: readonly string[]): ModelServiceConfig {
  if (protocols.includes(config.protocol) || config.protocol !== "openai-chat" ||
      !/^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(config.baseUrl)) return config;
  const { provider: _chatProvider, ...base } = config;
  for (const protocol of protocols) {
    if (protocol === "openai-responses") return { ...base, protocol, baseUrl: "https://api.deepseek.com" };
    if (protocol === "anthropic-messages") return { ...base, protocol, baseUrl: "https://api.deepseek.com/anthropic/v1" };
  }
  return config;
}
