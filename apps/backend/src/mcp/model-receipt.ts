import type { ModelProtocol, ModelUsage } from "../domain/model.js";
import { hasReportedUsage, mergeModelUsage } from "../domain/token-usage.js";
import { normalizeUsage } from "../model/protocols.js";
import { readGeminiUsage } from "../model/google-gemini.js";
import { ModelStreamTerminal } from "../model/stream-terminal.js";
import { UpstreamResponseTooLargeError } from "./model-proxy-upstream.js";

const MAX_EVENT_BYTES = 4 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** 旁读流中的终态和累计用量，转发的原始事件和字节保持原序。 */
export class PiModelReceipt {
  usage: ModelUsage | null = null;
  completed = false;
  failed = false;
  private readonly terminal: ModelStreamTerminal;
  private done = false;
  private counters: Record<string, number> = {};
  private decoder = new TextDecoder();
  private pending = "";
  private eventBytes = 0;
  private data: string[] = [];

  constructor(private protocol: ModelProtocol, private validate?: (chunk: Record<string, unknown>) => void) {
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
    if (this.done) return;
    this.terminal.observe(chunk, streamed);
    let usage: ModelUsage | null;
    if (this.protocol === "anthropic-messages") {
      const u = record(chunk.usage ?? record(chunk.message).usage);
      this.remember(u);
      const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } = this.counters;
      const hasInput = [input_tokens, cache_read_input_tokens, cache_creation_input_tokens].some(x => x !== undefined);
      usage = normalizeUsage({
        inputTokens: hasInput ? (input_tokens ?? 0) + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0) : undefined,
        cachedTokens: cache_read_input_tokens, cacheCreationTokens: cache_creation_input_tokens, outputTokens: output_tokens,
      });
    } else if (this.protocol === "google-gemini") {
      this.remember(record(chunk.usageMetadata));
      usage = readGeminiUsage(this.counters);
    } else {
      const u = record(record(chunk.response).usage ?? chunk.usage);
      usage = normalizeUsage({
        inputTokens: u.input_tokens ?? u.prompt_tokens, outputTokens: u.output_tokens ?? u.completion_tokens,
        cachedTokens: record(u.input_tokens_details).cached_tokens ?? record(u.prompt_tokens_details).cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens,
      });
    }
    if (usage && hasReportedUsage(usage)) this.usage = mergeModelUsage(this.usage, usage);
  }

  private remember(values: Record<string, unknown>) {
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) this.counters[key] = value;
    }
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
