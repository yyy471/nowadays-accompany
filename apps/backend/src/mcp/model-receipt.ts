import type { ModelProtocol, ModelUsage } from "../domain/model.js";
import type { ModelProvider } from "../domain/model-providers.js";
import { ModelStreamUsage } from "../model/stream-usage.js";
import { ModelStreamTerminal } from "../model/stream-terminal.js";
import { UpstreamResponseTooLargeError } from "./model-proxy-upstream.js";

const MAX_EVENT_BYTES = 4 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** 旁读流中的终态和累计用量，转发的原始事件和字节保持原序。 */
export class PiModelReceipt {
  private readonly counters: ModelStreamUsage;
  get usage(): ModelUsage | null { return this.counters.result(); }
  completed = false;
  failed = false;
  private readonly terminal: ModelStreamTerminal;
  private done = false;
  private decoder = new TextDecoder();
  private pending = "";
  private eventBytes = 0;
  private data: string[] = [];

  constructor(protocol: ModelProtocol, private validate?: (chunk: Record<string, unknown>) => void, provider?: ModelProvider) {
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

  private inspect(data: string, streamed: boolean) {
    if (streamed && data === "[DONE]") {
      this.done = true;
      return;
    }
    const chunk = record(JSON.parse(data));
    this.validate?.(chunk);
    // 主对话在错误帧读完后即停止，后续帧不能改写已记录的用量。
    if (this.done || this.terminal.failed) return;
    this.terminal.observe(chunk, streamed);
    this.counters.observe(chunk);
  }

  json(text: string) { this.inspect(text, false); this.finish(false); }

  push(bytes: Uint8Array) {
    this.pending += this.decoder.decode(bytes, { stream: true });
    const lines = this.pending.split("\n");
    this.pending = lines.pop()!;
    for (const line of lines) this.line(line);
    // 未收到换行时也限制缓冲区，跨行同一事件的总字节数在 line 中核算。
    if (this.eventBytes + Buffer.byteLength(this.pending) > MAX_EVENT_BYTES)
      throw new UpstreamResponseTooLargeError(MAX_EVENT_BYTES);
  }

  end() {
    this.line(this.pending + this.decoder.decode());
    this.line("");
    this.finish(true);
  }

  private line(raw: string) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    this.eventBytes = line ? this.eventBytes + Buffer.byteLength(raw) + 1 : 0;
    if (this.eventBytes > MAX_EVENT_BYTES) throw new UpstreamResponseTooLargeError(MAX_EVENT_BYTES);
    if (!line && this.data.length) this.inspect(this.data.splice(0).join("\n"), true);
    else if (line.startsWith("data:")) this.data.push(line.slice(5).trimStart());
  }
}
