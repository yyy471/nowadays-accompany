import type { ModelProtocol, ModelUsage } from "../domain/model.js";
import type { ModelProvider } from "../domain/model-providers.js";
import { ModelStreamUsage } from "../model/stream-usage.js";
import { SseDecoder, isRecord, parseStreamJson, type SsePayload } from "../model/sse-reader.js";
import { ModelStreamTerminal } from "../model/stream-terminal.js";
import { UpstreamResponseTooLargeError } from "./model-proxy-upstream.js";

const MAX_EVENT_BYTES = 4 * 1024 * 1024;

/** 旁读流中的终态和累计用量，转发的原始事件和字节保持原序。 */
export class PiModelReceipt {
  private readonly counters: ModelStreamUsage;
  get usage(): ModelUsage | null { return this.counters.result(); }
  completed = false;
  failed = false;
  private readonly terminal: ModelStreamTerminal;
  private done = false;
  private readonly decoder = new SseDecoder(bytes => {
    if (bytes > MAX_EVENT_BYTES) throw new UpstreamResponseTooLargeError(MAX_EVENT_BYTES);
  });
  ended = false;

  constructor(private readonly protocol: ModelProtocol, private validate?: (chunk: Record<string, unknown>) => void, provider?: ModelProvider) {
    this.counters = new ModelStreamUsage(protocol, provider);
    this.terminal = new ModelStreamTerminal(protocol);
  }

  truncated = false;

  private finish(streamed: boolean) {
    const { kind } = this.terminal.result(this.done, streamed);
    this.truncated = kind === "truncated";
    this.completed = kind === "completed" || kind === "tools";
    this.failed = !this.completed;
  }

  private inspect({ data, event }: SsePayload, streamed: boolean) {
    if (streamed && data === "[DONE]" && event !== "error") {
      this.ended = this.done = true;
      return;
    }
    const chunk = parseStreamJson(data, event);
    this.validate?.(chunk);
    this.terminal.observe(chunk, streamed);
    this.counters.observe(chunk);
    // Chat 的 finish_reason 之后可能还有用量帧，必须等 [DONE]。
    this.ended = this.terminal.failed ||
      (this.protocol === "anthropic-messages" && chunk.type === "message_stop") ||
      (this.protocol === "openai-responses" && (chunk.type === "response.completed" || chunk.type === "response.incomplete")) ||
      (this.protocol === "google-gemini" && this.terminal.result().kind !== "truncated" && isRecord(chunk.usageMetadata));
  }

  json(text: string) {
    this.inspect({ data: text, event: undefined }, false);
    this.finish(false);
  }

  // 只有 CLI 必须等到整帧检查通过才可写出。跨片时只拼接一次。
  private pending: Uint8Array[] = [];

  push(bytes: Uint8Array): Uint8Array {
    if (this.ended) return bytes.subarray(0, 0);
    for (const frame of this.decoder.push(bytes)) {
      this.inspect(frame, true);
      if (this.ended) break;
    }
    const boundary = this.decoder.frameEnd;
    if (!this.validate) return this.ended ? bytes.subarray(0, boundary) : bytes;
    if (boundary === 0) {
      if (bytes.length) this.pending.push(bytes);
      return bytes.subarray(0, 0);
    }
    const complete = bytes.subarray(0, boundary);
    const output = this.pending.length ? Buffer.concat([...this.pending, complete]) : complete;
    this.pending = this.ended || boundary === bytes.length ? [] : [bytes.subarray(boundary)];
    return output;
  }

  end(): Uint8Array {
    if (!this.ended) {
      for (const frame of this.decoder.end()) this.inspect(frame, true);
    }
    this.finish(true);
    const tail = Buffer.concat(this.pending);
    this.pending = [];
    return tail;
  }
}
