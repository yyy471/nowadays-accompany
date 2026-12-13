/** 目录声明只作提示。没有字段时保留未知，不将型号名当成验证记录。 */
export interface ModelCapabilities {
  contextWindowTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  vision?: boolean;
  reasoning?: boolean;
  tools?: boolean;
  embedding?: boolean;
  text?: boolean;
  levels?: string[];
  methods?: string[];
  usdPerMillion?: { input: number; output: number; cached?: number };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function list(value: unknown) {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length < 80).slice(0, 64) : undefined;
}
function flag(value: unknown) {
  const result = object(value).supported ?? value;
  return typeof result === "boolean" ? result : undefined;
}
function limit(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000 ? value : undefined;
}

export function catalogCapabilities(row: Record<string, unknown>, provider?: string): ModelCapabilities {
  const result: ModelCapabilities = {};
  const arc = object(row.architecture), caps = object(row.capabilities), reasoning = object(caps.reasoning ?? row.reasoning);
  const inputs = list(arc.input_modalities ?? row.input_modalities ?? row.inputModalities ?? caps.input_modalities);
  const outputs = list(arc.output_modalities ?? row.output_modalities ?? row.outputModalities);
  const params = list(row.supported_parameters);
  const methods = list(row.supportedGenerationMethods);
  const levels = list(row.supported_levels ?? object(row.effort).supported_levels ?? reasoning.supported_levels ?? object(caps.thinking).supported_levels);
  const context = limit(row.context_length ?? row.context_window ?? row.max_context_length ?? row.contextWindow);
  const input = limit(row.inputTokenLimit ?? row.max_input_tokens);
  const output = limit(row.outputTokenLimit ?? row.max_output_tokens ?? row.max_tokens ?? object(row.top_provider).max_completion_tokens);
  if (context) result.contextWindowTokens = context;
  if (input) result.maxInputTokens = input;
  if (output) result.maxOutputTokens = output;
  if (levels?.length) result.levels = levels;
  if (methods?.length) result.methods = methods;
  const vision = flag(caps.image_input ?? caps.vision ?? row.supports_vision) ?? inputs?.some(v => /^(?:image|vision)$/i.test(v));
  const tools = flag(caps.tools ?? caps.tool_use ?? row.supports_function_calling) ?? params?.includes("tools");
  const thinking = flag(caps.thinking ?? caps.reasoning ?? row.reasoning) ?? (levels?.length ? true : params?.some(v => /^reasoning/.test(v)));
  const embedding = flag(caps.embedding) ?? methods?.includes("embedContent") ?? outputs?.some(v => /^embeddings?$/i.test(v));
  if (vision !== undefined) result.vision = vision;
  if (tools !== undefined) result.tools = tools;
  if (thinking !== undefined) result.reasoning = thinking;
  if (embedding !== undefined) result.embedding = embedding;
  if (outputs) result.text = outputs.some(v => v.toLowerCase() === "text");
  if (methods) result.text = methods.includes("generateContent");
  if (provider === "ollama") {
    const declared = list(row.capabilities);
    if (declared?.length) {
      result.text = declared.includes("completion");
      result.embedding = declared.includes("embedding");
      result.vision = declared.includes("vision");
      result.tools = declared.includes("tools");
      result.reasoning = declared.includes("thinking");
    }
    const info = object(row.model_info);
    const family = info["general.architecture"];
    const capacity = typeof family === "string" ? limit(info[family + ".context_length"]) : undefined;
    if (capacity) result.contextWindowTokens = capacity;
  }
  if (provider === "openrouter") {
    const prices = object(row.pricing);
    const rate = (v: unknown) => typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v) && Number(v) <= 100 ? Number(v) * 1e6 : undefined;
    const input = rate(prices.prompt), output = rate(prices.completion), cached = rate(prices.input_cache_read);
    if (input !== undefined && output !== undefined) result.usdPerMillion = { input, output, ...(cached === undefined ? {} : { cached }) };
  }
  return result;
}
