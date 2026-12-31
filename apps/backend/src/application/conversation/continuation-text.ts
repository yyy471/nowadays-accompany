import type { ModelContinuation } from "../../domain/model.js";

/** 续轮协议只改可见正文。工具编号、参数、推理及签名与回执必须保持配对。 */
export function mapContinuationText(
  continuation: ModelContinuation, clean: (texts: readonly string[]) => string[],
): ModelContinuation | undefined {
  switch (continuation.protocol) {
    case "anthropic-messages":
      return finishContinuation(continuation, cleanAnthropicContinuationItems(continuation.items, clean));
    case "openai-responses":
      return finishContinuation(continuation, cleanOpenAiResponsesContinuationItems(continuation.items, clean));
    case "google-gemini":
      return finishContinuation(continuation, cleanGeminiContinuationItems(continuation.items, clean));
    default:
      // openai-chat 的可见正文不在续轮材料里，推理字段属于思考内容，保持原样。
      return continuation;
  }
}

function finishContinuation(
  continuation: ModelContinuation,
  items: Record<string, unknown>[],
): ModelContinuation | undefined {
  return items.length === 0 ? undefined : { ...continuation, items };
}

/** Anthropic 只有 `type=text` 的块是可见正文；thinking／redacted_thinking／tool_use 原样保留。 */
function cleanAnthropicContinuationItems(
  items: readonly Record<string, unknown>[],
  clean: (texts: readonly string[]) => string[],
): Record<string, unknown>[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type === "text" && typeof item.text === "string") texts.push(item.text);
  }
  const cleaned = clean(texts);
  let cursor = 0;
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (item.type === "text" && typeof item.text === "string") {
      const text = cleaned[cursor] ?? "";
      cursor += 1;
      if (text.length > 0) out.push({ ...item, text });
      continue;
    }
    out.push(item);
  }
  return out;
}

/** Responses 只清理 assistant message 里的 output_text；reasoning 摘要与 function_call 原样保留。 */
function cleanOpenAiResponsesContinuationItems(
  items: readonly Record<string, unknown>[],
  clean: (texts: readonly string[]) => string[],
): Record<string, unknown>[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      const record = part && typeof part === "object" ? part as Record<string, unknown> : undefined;
      if (record?.type === "output_text" && typeof record.text === "string") {
        texts.push(record.text);
      }
    }
  }
  const cleaned = clean(texts);
  let cursor = 0;
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) {
      out.push(item);
      continue;
    }
    const content: unknown[] = [];
    for (const part of item.content) {
      const record = part && typeof part === "object" ? part as Record<string, unknown> : undefined;
      if (record?.type === "output_text" && typeof record.text === "string") {
        const text = cleaned[cursor] ?? "";
        cursor += 1;
        if (text.length > 0) content.push({ ...record, text });
        continue;
      }
      content.push(part);
    }
    if (content.length > 0) out.push({ ...item, content });
  }
  return out;
}

/** Gemini 仅清理普通 text part；thought part、thoughtSignature 与 functionCall 原样保留。 */
function cleanGeminiContinuationItems(
  items: readonly Record<string, unknown>[],
  clean: (texts: readonly string[]) => string[],
): Record<string, unknown>[] {
  const isVisibleText = (item: Record<string, unknown>): boolean =>
    typeof item.text === "string" && item.thought !== true;
  const texts: string[] = [];
  for (const item of items) {
    if (isVisibleText(item)) texts.push(item.text as string);
  }
  const cleaned = clean(texts);
  let cursor = 0;
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!isVisibleText(item)) {
      out.push(item);
      continue;
    }
    const text = cleaned[cursor] ?? "";
    cursor += 1;
    if (text.length === 0) {
      if (hasOnlyTextPartKeys(item)) continue;
      const { text: _text, ...rest } = item;
      out.push(rest);
      continue;
    }
    out.push({ ...item, text });
  }
  return out;
}

function hasOnlyTextPartKeys(part: Record<string, unknown>): boolean {
  return Object.keys(part).every((key) => key === "text" || key === "thought");
}
