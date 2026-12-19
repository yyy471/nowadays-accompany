import { ModelListIncompatibleError, ModelRequestFailedError, ModelRequestTimeoutError } from "../domain/errors.js";
import { isRecord } from "./sse-reader.js";

const SAFE_UPSTREAM_REASONS = new Set([
  "api_error",
  "authentication_error",
  "content_policy_violation",
  "context_length_exceeded",
  "insufficient_quota",
  "invalid_api_key",
  "invalid_json_schema",
  "invalid_request_error",
  "not_found_error",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "server_error",
  "timeout",
]);

/** HTTP 错误体和流内错误共用白名单，优先采用具体错误码，不转发原文或参数。 */
export function safeUpstreamErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return;
  for (const value of [error.code, error.type]) {
    if (typeof value === "string" && SAFE_UPSTREAM_REASONS.has(value)) return value;
  }
}

/** 目录和错误体也受截止时间约束。主动取消 reader，兼容不传递 fetch 信号的代理。 */
export async function boundedBody(response: Response, maxBytes: number, signal: AbortSignal, timeoutMs: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const check = () => {
    if (!signal.aborted) return;
    if (signal.reason?.name === "TimeoutError") throw new ModelRequestTimeoutError(timeoutMs, "stream");
    throw new ModelRequestFailedError("请求已取消", { reason: "ABORTED" });
  };
  signal.addEventListener("abort", cancel, { once: true });
  const parts: Buffer[] = [];
  let length = 0;
  try {
    check();
    for (;;) {
      const { value, done } = await reader.read();
      check();
      if (done) return Buffer.concat(parts, length);
      length += value.byteLength;
      if (length > maxBytes) throw new ModelRequestFailedError("响应正文超出大小限制", { reason: "BODY_TOO_LARGE" });
      parts.push(Buffer.from(value));
    }
  } catch (error) {
    cancel();
    check();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function catalogBody(response: Response, signal: AbortSignal, timeout: number): Promise<unknown> {
  const raw = await boundedBody(response, 8 * 1024 * 1024, signal, timeout);
  try { return JSON.parse(raw.toString("utf8")); }
  catch { throw new ModelListIncompatibleError("INVALID_JSON"); }
}

export function retryDelay(header: string | null): number | undefined {
  if (!header) return;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0, Math.ceil(ms));
}
