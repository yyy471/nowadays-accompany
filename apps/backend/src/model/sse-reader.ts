import {
  ModelRequestFailedError,
  ModelRequestTimeoutError,
  ModelToolArgumentsError,
} from "../domain/errors.js";
import type { ModelUsage } from "../domain/model.js";

/** 单个流式调用最多保留的原始响应字节数，避免长流无限占用内存。 */
export const DEFAULT_MAX_RAW_RESPONSE_BYTES = 256 * 1024;

/**
 * 出站诊断允许上报的底层网络错误码白名单。
 * 只读 `code` 字段，不读取或转发异常消息。
 */
const SAFE_NETWORK_CAUSE_CODES = new Set([
  // DNS
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  // 建连、读写与套接字
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  // TLS
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  // undici
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_REQ_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_HTTP2_ERROR",
]);

/**
 * 沿 `cause`／`errors` 链提取白名单内的底层网络错误码。
 * 只返回枚举内字符串，避免原始异常文本或未预期字段泄漏。
 */
export function safeNetworkCauseCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && SAFE_NETWORK_CAUSE_CODES.has(code)) {
      return code;
    }
    const cause = (current as { cause?: unknown }).cause;
    if (cause !== undefined) {
      current = cause;
      continue;
    }
    const errors = (current as { errors?: unknown }).errors;
    current = Array.isArray(errors) ? errors[0] : undefined;
  }
  return undefined;
}

export interface SsePayload {
  event: string | undefined;
  data: string;
}

export interface SseState {
  done: boolean;
}

/** 对话和工程代理共用增量分帧。保留原始字节计数，单个事件跨块时也能在解码前限流。 */
export class SseDecoder {
  private readonly decoder = new TextDecoder();
  private pending = "";
  private skipLF = false;
  private event: string | undefined;
  private data: string[] = [];
  private eventBytes = 0;

  constructor(private readonly checkSize?: (bytes: number) => void) {}

  // 当前输入中已完整消费的边界，供需要原字节转发的代理复用。
  frameEnd = 0;

  *push(bytes: Uint8Array): Generator<SsePayload> {
    this.frameEnd = 0;
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i];
      const afterCR = this.skipLF;
      this.skipLF = byte === 13;
      if (byte !== 10 && byte !== 13) continue;
      if (afterCR && byte === 10) { start = i + 1; continue; }
      this.eventBytes += i - start;
      this.checkSize?.(this.eventBytes);
      const line = this.pending + this.decoder.decode(bytes.subarray(start, i));
      this.pending = "";
      start = i + 1;
      if (line) {
        this.eventBytes++;
        this.checkSize?.(this.eventBytes);
        if (line.startsWith("event:")) this.event = line.slice(6).trim();
        else if (line === "data" || line.startsWith("data:")) this.data.push(line.slice(line[5] === " " ? 6 : 5));
        continue;
      }
      this.frameEnd = start + (byte === 13 && bytes[start] === 10 ? 1 : 0);
      this.eventBytes = 0;
      const data = this.data.join("\n").trim();
      const event = this.event;
      this.event = undefined;
      this.data = [];
      if (data || event === "error") yield { event, data };
    }
    if (start < bytes.length) {
      this.eventBytes += bytes.length - start;
      this.checkSize?.(this.eventBytes);
      this.pending += this.decoder.decode(bytes.subarray(start), { stream: true });
    }
  }

  // 兼容 EOF 前没有空行的服务。上一块末尾的 CR 已经是完整换行。
  end() { return this.push(Uint8Array.of(10, 10)); }
}

export async function* readSse(
  response: Response,
  state?: SseState,
  options: { idleTimeoutMs?: number; signal?: AbortSignal } = {},
): AsyncGenerator<SsePayload> {
  const body = response.body;
  if (!body) {
    throw new ModelRequestFailedError("模型响应缺少流正文", {
      phase: "stream",
      status: response.status,
    });
  }
  const { idleTimeoutMs, signal } = options;
  const reader = body.getReader();
  // 代理可能没有把 fetch 的取消信号传给正文。主动结束挂起的 read，同时检查已缓冲的帧。
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new SseDecoder();
  try {
    while (true) {
      signal?.throwIfAborted();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      let value: Uint8Array | undefined;
      try {
        const read = reader.read();
        if (idleTimeoutMs === undefined) {
          ({ done, value } = await read);
        } else {
          ({ done, value } = await Promise.race([
            read,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                reject(new ModelRequestTimeoutError(idleTimeoutMs, "stream"));
              }, idleTimeoutMs);
              timer.unref?.();
            }),
          ]));
        }
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      signal?.throwIfAborted();
      for (const frame of done ? decoder.end() : decoder.push(value!)) {
        if (frame.data === "[DONE]" && frame.event !== "error") {
          if (state) state.done = true;
          return;
        }
        yield frame;
        signal?.throwIfAborted();
      }
      if (done) break;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ModelRequestTimeoutError) {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    const causeCode = safeNetworkCauseCode(error);
    throw new ModelRequestFailedError("模型流中断", {
      reason: error instanceof Error ? error.name : "STREAM_ERROR",
      phase: "stream",
      status: response.status,
      ...(causeCode === undefined ? {} : { causeCode }),
    });
  } finally {
    signal?.removeEventListener("abort", cancel);
    // 终帧、解析失败和下游停止消费都可能早于 HTTP EOF，不能仅释放锁。
    cancel();
    reader.releaseLock();
  }
}
export function parseStreamJson(data: string, event?: string): Record<string, unknown> {
  try {
    const value = JSON.parse(data) as unknown;
    if (!isRecord(value)) {
      throw new Error("not an object");
    }
    // 部分兼容服务只在 SSE 的 event 字段声明事件类型。显式错误不能被正文覆盖。
    if (event === "error" || (event && value.type === undefined)) value.type = event;
    return value;
  } catch {
    throw new ModelRequestFailedError("模型流响应不是有效 JSON");
  }
}

/**
 * 有界原始响应收集器：超过上限后停止收集，并在结尾附加截断标记。
 * 长流只保留前若干字节的协议帧，避免 rawResponse 无上限增长。
 */
export class RawResponseCollector {
  private readonly items: unknown[] = [];
  private bytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes = DEFAULT_MAX_RAW_RESPONSE_BYTES) {}

  push(item: unknown, rawByteLength?: number): void {
    if (this.truncated) {
      return;
    }
    const size =
      rawByteLength ?? Buffer.byteLength(JSON.stringify(item) ?? "", "utf8");
    if (this.bytes + size > this.maxBytes) {
      this.truncated = true;
      return;
    }
    this.bytes += size;
    this.items.push(item);
  }

  finish(): unknown[] | undefined {
    if (this.items.length === 0 && !this.truncated) {
      return undefined;
    }
    if (this.truncated) {
      return [...this.items, { _truncated: true, maxBytes: this.maxBytes }];
    }
    return this.items;
  }
}

export function normalizeUsage(input: {
  inputTokens?: unknown;
  cachedTokens?: unknown;
  outputTokens?: unknown;
  cacheCreationTokens?: unknown;
}): ModelUsage | null {
  const inputTokens = finiteNonNeg(input.inputTokens);
  const rawCached = finiteNonNeg(input.cachedTokens);
  const outputTokens = finiteNonNeg(input.outputTokens);
  const cacheCreationTokens = finiteNonNeg(input.cacheCreationTokens);
  if (
    inputTokens === undefined &&
    rawCached === undefined &&
    outputTokens === undefined &&
    cacheCreationTokens === undefined
  ) {
    return null;
  }
  const cachedTokens =
    rawCached !== undefined && inputTokens !== undefined
      ? Math.min(rawCached, inputTokens)
      : rawCached;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedTokens === undefined ? {} : { cachedTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
  };
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function parseToolArguments(name: string, raw: string): unknown {
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ModelToolArgumentsError(name);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
