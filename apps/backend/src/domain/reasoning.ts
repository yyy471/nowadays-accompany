import type { ModelProvider } from "./model-providers.js";

/** 只有这些值可以新选。default 仅用于读取旧作品、角色及导入的模板。 */
export const reasoningLevels = ["off", "on", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = typeof reasoningLevels[number];
export type SavedEffort = ReasoningLevel | "default";
export function explicitEffort(value?: SavedEffort): ReasoningLevel | undefined {
  return value === "default" ? undefined : value;
}

export interface ReasoningModel {
  protocol: string;
  modelName: string;
  provider?: ModelProvider | undefined;
  maxOutputTokens?: number | undefined;
  /** 精确型号的最新目录声明。空数组表示厂商明确不支持。 */
  declaredLevels?: readonly string[] | undefined;
}

type Mode = "level" | "budget" | "manual" | "adaptive" | "chat" | "responses" |
  "toggle" | "adaptive-toggle" | "boolean" | "boolean-effort" | "ollama-toggle" | "thinking-effort" | "effort-only";
export interface ReasoningProfile {
  mode: Mode;
  levels: readonly ReasoningLevel[];
  budgets?: Partial<Record<ReasoningLevel, number>>;
}
const standard = ["low", "medium", "high"] as const;
const extended = [...standard, "xhigh"] as const;
const full = [...extended, "max"] as const;
const minimal = ["minimal", ...standard] as const;
const toggle = ["off", "on"] as const;
const deep = ["low", "high", "max"] as const;
const profile = (mode: Mode, levels: readonly ReasoningLevel[]): ReasoningProfile => ({ mode, levels });

/** 预算型接口保留至少 1024 个输出 token，合并碰到上限后的重复预算。 */
function budget(mode: "budget" | "manual", cap: number | undefined, off: boolean): ReasoningProfile {
  const available = (cap ?? (mode === "manual" ? 4096 : Infinity)) - 1024;
  const budgets: NonNullable<ReasoningProfile["budgets"]> = {};
  const levels: ReasoningLevel[] = off ? ["off"] : [];
  let previous = 0;
  for (const key of standard) {
    const amount = Math.min(available, { low: 1024, medium: 4096, high: 8192 }[key]);
    if (amount < (mode === "manual" ? 1024 : 512) || amount <= previous) break;
    levels.push(key);
    budgets[key] = previous = amount;
  }
  return { mode, levels, budgets };
}

function google(id: string, cap?: number) {
  if (/^gemini-2\.5-(?:flash(?:-lite)?|pro)$/.test(id)) return budget("budget", cap, !id.endsWith("-pro"));
  if (/^gemini-4-(?:neon|hydrogen)$/.test(id)) return profile("level", extended);
  if (id === "gemini-helium") return profile("level", ["minimal", ...extended]);
  if (/^gemini-(?:4-(?:carbon|argon)|3\.[78]-flash|3\.1-pro)$/.test(id)) return profile("level", standard);
  if (/^gemini-(?:3(?:\.[56])?-flash|3\.[15]-flash-lite)$/.test(id)) return profile("level", minimal);
  if (id === "gemini-3-pro") return profile("level", ["low", "high"]);
}

function anthropic(id: string, cap?: number) {
  const model = id.replace(/\.(\d)/, "-$1").replace(/-20\d{6}$/, "");
  if (/^claude-(?:opus|sonnet)-4-6$/.test(model)) return profile("adaptive", ["off", ...standard, "max"]);
  if (/^claude-(?:opus-4-[78]|(?:opus|sonnet)-5|haiku-5-5)$/.test(model)) return profile("adaptive", ["off", ...full]);
  if (/^claude-(?:(?:opus|sonnet)-5-[56]|fable-5(?:-[12])?)$/.test(model)) return profile("adaptive", full);
  if (/^claude-(?:3-7-sonnet|(?:sonnet|opus)-4|opus-4-1|(?:haiku|sonnet|opus)-4-5)$/.test(model)) {
    return budget("manual", cap, true);
  }
}

function openAi(id: string, mode: "chat" | "responses") {
  if (/^(?:o[13]|o[34]-mini|gpt-oss-(?:20|120)b)$/.test(id)) return profile(mode, standard);
  if (/^gpt-5(?:-mini|-nano)?$/.test(id)) return profile(mode, minimal);
  if (id === "gpt-5.1") return profile(mode, ["off", ...standard]);
  if (/^gpt-5\.(?:2|4(?:-mini|-nano)?|5)$/.test(id)) return profile(mode, ["off", ...extended]);
  if (id === "gpt-6-sol") return profile(mode, ["off", ...full]);
  if (/^gpt-6\.(?:[12]-sol|3-astra)$/.test(id)) return profile(mode, full);
  if (mode === "chat") return;
  if (id === "gpt-5-pro") return profile(mode, ["high"]);
  if (/^gpt-5\.[245]-pro$/.test(id)) return profile(mode, ["medium", "high", "xhigh"]);
  if (/^gpt-5(?:\.1)?-codex(?:-mini)?$/.test(id)) return profile(mode, standard);
  if (/^gpt-5\.(?:1-codex-max|[23]-codex)$/.test(id)) return profile(mode, extended);
}

function grok(id: string) {
  if (/^grok-3-mini(?:-fast)?$/.test(id)) return profile("responses", ["low", "high"]);
  if (id === "grok-4.3") return profile("responses", ["off", "low", "medium"]);
  if (id === "grok-4.5") return profile("responses", standard);
  if (/^grok-4\.[67]$/.test(id)) return profile("responses", extended);
}

function glm(id: string) {
  if (/^glm-5\.(?:3(?:-flash)?|4)$/.test(id)) return profile("effort-only", deep);
  if (id === "glm-5.2") return profile("thinking-effort", ["off", "high", "max"]);
  if (/^glm-(?:4\.[67]|5(?:\.1)?)(?:-flash|-air|-turbo)?$/.test(id)) return profile("toggle", toggle);
}

/** 百炼兼容接口的实际档位与直连同名型号可能不同。 */
function bailian(id: string, name: string) {
  if (/^qwen4-(?:max|35b-a3b)$/.test(id)) return profile("chat", ["off", "low", "high", "xhigh"]);
  if (/^qwen3\.(?:8-(?:max(?:-0902)?|flash|omni-flash|27b)|6-flash)$/.test(id)) return profile("chat", ["off", "low", "medium", "xhigh"]);
  if (id === "qwen3.8-2.4t-a95b") return profile("effort-only", ["low", "medium", "xhigh"]);
  if (name === "qwen3.7-max-2026-05-17") return;
  if (/^qwen3(?:\.7-(?:max|plus|flash)|\.6-(?:plus|35b-a3b)|\.5-(?:plus|flash|397b-a17b|122b-a10b|27b|35b-a3b)|-(?:0\.6|1\.7|4|8|14|32)b)$/.test(id) ||
      id === "qwen-plus" && (id === name || name >= "qwen-plus-2025-04-28") ||
      id === "qwen-flash" && (id === name || name >= "qwen-flash-2025-07-28") ||
      /^(?:kimi\/)?kimi-k2\.[56]$/.test(id)) return profile("boolean", toggle);
  if (/^(?:siliconflow\/deepseek-v3\.(?:2|1-terminus)|vanchin\/deepseek-v3\.(?:2-think|1-terminus)|deepseek-v3\.(?:1|2(?:-exp)?))$/.test(id)) return profile("boolean", toggle);
  if (id === "minimax/minimax-m3") return profile("adaptive-toggle", toggle);
  if (/^(?:zhipu\/)?glm-5\.(?:4|3(?:-prime|-flashx?)?)$/.test(id)) return profile("effort-only", deep);
  if (/^(?:glm-5(?:\.1|\.2(?:-fast-preview)?)?|deepseek-v4-pro)$/.test(id)) return profile("boolean-effort", ["off", "high", "max"]);
  if (/^(?:deepseek-v4(?:\.1-flash(?:-1017|-1214)?|-pro-0813|-flash-0731)|kimi-k3)$/.test(id)) return profile("boolean-effort", ["off", ...deep]);
  if (id === "kimi-k3.1-pro") return profile("boolean-effort", ["off", ...standard, "max"]);
  if (/^minimax\/minimax-(?:m4|m3\.1-flash)$/.test(id)) return profile("effort-only", full);
  if (/^kimi\/kimi-k3(?:\.1-pro(?:-highspeed)?)?$/.test(id)) return profile("effort-only", ["max"]);
}

/** 方舟不同快照的别名映射不同，这里只列实际分得开的档位。 */
function ark(id: string) {
  if (["doubao-seed-evolving", "doubao-seed-2-2-turbo-261215", "coze-2-2-turbo-261215"].includes(id)) {
    return profile("thinking-effort", ["off", ...deep]);
  }
  if ([
    "doubao-seed-2-1-pro-260915", "doubao-seed-2-1-lite-260915", "doubao-seed-2-1-pro-260628", "doubao-seed-2-1-turbo-260628",
    "doubao-seed-2-0-lite-260428", "doubao-seed-2-0-mini-260428", "doubao-seed-2-0-pro-260215", "doubao-seed-character-260628",
  ].includes(id)) return profile("thinking-effort", ["off", ...standard]);
  if (["glm-5-4-261123", "glm-5-3-flash-260828", "kimi-k3-1-pro-261024"].includes(id)) return profile("effort-only", deep);
  if (id === "glm-5-2-260617") return profile("thinking-effort", ["off", "high", "max"]);
  if ([
    "deepseek-v4-1-flash-261017", "deepseek-v4-1-flash-260910", "deepseek-v4-1-flash-economy-261017",
    "deepseek-v4-1-flash-261214", "deepseek-v4-1-flash-economy-261214", "deepseek-v4-pro-ga-260813", "deepseek-v4-flash-ga-260731",
  ].includes(id)) return profile("thinking-effort", ["off", ...deep]);
}

/** 按接入协议和供应商识别型号，不根据未知版本、代理别名或图像后缀猜测能力。 */
function builtInProfile({ protocol, provider, modelName, maxOutputTokens }: ReasoningModel): ReasoningProfile | undefined {
  const name = modelName.trim().toLowerCase();
  const id = name.replace(/(?:-\d{4}-\d{2}-\d{2}|-latest)$/, "");
  if (protocol === "google-gemini") {
    return google(id.replace(/^(?:publishers\/google\/)?models\//, "").replace(/-preview(?:-\d{2}-\d{2})?$/, ""), maxOutputTokens);
  }
  if (protocol === "anthropic-messages") return anthropic(id, maxOutputTokens);
  if (protocol === "openai-responses") return provider === "xai" ? grok(id) : !provider ? openAi(id, "responses") : undefined;
  if (protocol !== "openai-chat") return;
  switch (provider) {
    case undefined: return openAi(id, "chat");
    case "deepseek":
      if (/^deepseek-(?:v4-(?:flash(?:-vision-exp)?|pro)|flash)$/.test(id)) return profile("thinking-effort", ["off", ...deep]);
      break;
    case "mimo":
      if (/^mimo-(?:v2\.5(?:-pro)?|v2\.6-(?:flash|pro(?:-ultraspeed)?))$/.test(id)) return profile("toggle", toggle);
      break;
    case "zai": return glm(id);
    case "bailian": return bailian(id, name);
    case "siliconflow":
      if (/^(?:pro\/)?(?:deepseek-ai\/deepseek-v3\.2|qwen\/qwen3-(?:0\.6|1\.7|4|8|14|32)b)$/.test(id)) return profile("boolean", toggle);
      break;
    case "ark": return ark(id);
    case "hunyuan":
      if (id === "hunyuan-a13b") return profile("boolean", toggle);
      break;
    case "ollama":
      if (/^(?:library\/)?gpt-oss(?::(?:20b|120b|latest))?$/.test(id)) return profile("chat", standard);
      break;
    case "openrouter": {
      const [vendor, model] = id.split("/");
      if (!model || id !== vendor + "/" + model) return;
      const source = vendor === "openai" ? openAi(model, "responses")
        : vendor === "google" ? google(model.replace(/-preview$/, ""), maxOutputTokens)
        : vendor === "anthropic" ? anthropic(model, maxOutputTokens)
        : vendor === "x-ai" ? grok(model)
        : vendor === "z-ai" ? glm(model)
        : vendor === "deepseek" ? reasoningProfile({ protocol, provider: "deepseek", modelName: model }) : undefined;
      if (source && !source.budgets && !source.levels.includes("on")) return profile("responses", source.levels);
    }
  }
}

/** 目录的档位只在能确定参数语义的协议上生效。忽略未知值，不把厂商别名当作独立档。 */
export function reasoningProfile(model: ReasoningModel): ReasoningProfile | undefined {
  const fallback = builtInProfile(model);
  const { declaredLevels: declared, protocol, provider } = model;
  if (!declared) return fallback;
  if (!declared.length) return;
  const values = declared.map(item => item.trim().toLowerCase()).map(item => item === "none" ? "off" : item);
  const levels = reasoningLevels.filter(key => values.includes(key));
  if (!levels.length) return;
  if (provider === "ollama" && protocol === "openai-chat") {
    if (levels.includes("on")) return profile("ollama-toggle", levels.filter(key => toggle.some(value => value === key)));
    return profile("chat", levels);
  }
  // 预算和布尔开关不能直接套用具名档位。原生可枚举协议以本次精确目录为准，兼容接口还需排除厂商别名。
  if (fallback?.budgets) return fallback;
  if (fallback?.levels.includes("on")) {
    const available = fallback.levels.filter(key => levels.includes(key));
    return available.length ? profile(fallback.mode, available) : undefined;
  }
  if (fallback && !["level", "adaptive", "chat", "responses"].includes(fallback.mode)) {
    const separateToggle = fallback.mode === "thinking-effort" || fallback.mode === "boolean-effort";
    const allowed = fallback.levels.filter(key => levels.includes(key) || key === "off" && separateToggle);
    return allowed.length ? profile(fallback.mode, allowed) : undefined;
  }
  if (levels.includes("on")) return;
  if (fallback?.mode === "chat") return profile("chat", levels);
  if (protocol === "google-gemini") {
    const valid = levels.filter(level => level !== "off" && level !== "max");
    return valid.length ? profile("level", valid) : undefined;
  }
  if (protocol === "anthropic-messages") return profile("adaptive", levels);
  if (protocol === "openai-responses" || provider === "openrouter") return profile("responses", levels);
  if (protocol === "openai-chat" && !provider) return profile("chat", levels);
}
