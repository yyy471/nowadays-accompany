import type { ConversationToolOutcome } from "./conversation.js";
import { AppError } from "./errors.js";

export const TOOL_RESULT_LIMIT = 8000;

export function failedOutcome(
  code: string,
  message: string,
): ConversationToolOutcome {
  return {
    status: "failed",
    diagnosticCode: code,
    adaptedResult: { error: { code, message } },
    error: { code, message },
  };
}

export function safeMessage(error: unknown, fallback = "工具执行失败"): string {
  if (error instanceof AppError) {
    return error.message;
  }
  return error instanceof Error && error.message.length <= 200
    ? error.message
    : fallback;
}

export function truncateValue(value: unknown, limit: number): unknown {
  const text = JSON.stringify(value);
  if (text === undefined || Array.from(text).length <= limit) {
    return value;
  }
  return { truncated: true, content: truncateText(text, limit) };
}

export function truncateText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}\n[内容已截断]`;
}
