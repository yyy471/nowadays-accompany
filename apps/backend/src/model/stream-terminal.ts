import type { ModelProtocol } from "../domain/model.js";
import { isRecord } from "./sse-reader.js";

type TerminalKind = "completed" | "tools" | "incomplete" | "failed" | "truncated";
type Terminal = { kind: TerminalKind; stopReason: string };
const row = (value: unknown) => isRecord(value) ? value : {};
const first = (value: unknown) => row(Array.isArray(value) ? value[0] : undefined);

/** 只读取终态字段，供主解析与 Pi 旁读共用。错误或截断不能被后到的结束标记覆盖。 */
export class ModelStreamTerminal {
  private terminal: Terminal | null = null;
  private messageStop = false;
  private tools = false;

  constructor(private readonly protocol: ModelProtocol) {}

  private set(kind: TerminalKind, stopReason: string) {
    if (this.failed || (this.terminal?.kind === "incomplete" && kind !== "failed")) return;
    this.terminal = { kind, stopReason };
  }

  get failed() { return this.terminal?.kind === "failed"; }

  observe(chunk: Record<string, unknown>, streamed = true) {
    if (chunk.error || chunk.type === "error") return this.set("failed", "error");
    switch (this.protocol) {
      case "openai-chat": {
        const finish = first(chunk.choices).finish_reason;
        if (typeof finish !== "string" || !finish) return;
        if (finish === "stop") return this.set("completed", finish);
        if (finish === "tool_calls" || finish === "function_call") return this.set("tools", finish);
        return this.set(finish === "error" || finish === "failed" ? "failed" : "incomplete", finish);
      }
      case "openai-responses": {
        const body = streamed ? row(chunk.response) : chunk;
        const status = body.status;
        if (chunk.type === "response.failed" || chunk.type === "response.cancelled" ||
          status === "failed" || status === "cancelled" || body.error) return this.set("failed", "failed");
        if (row(chunk.item).type === "function_call" ||
          (Array.isArray(body.output) && body.output.some(item => row(item).type === "function_call"))) this.tools = true;
        if (chunk.type === "response.incomplete" || status === "incomplete")
          return this.set("incomplete", typeof body.stop_reason === "string" ? body.stop_reason : "incomplete");
        if ((streamed ? chunk.type === "response.completed" : status === "completed") &&
          (status === undefined || status === "completed"))
          this.set(this.tools ? "tools" : "completed", typeof body.stop_reason === "string" ? body.stop_reason : "completed");
        return;
      }
      case "anthropic-messages": {
        if (chunk.type === "message_stop") this.messageStop = true;
        const stop = streamed ? (chunk.type === "message_delta" ? row(chunk.delta).stop_reason : null) : chunk.stop_reason;
        if (typeof stop !== "string" || !stop) return;
        if (stop === "tool_use") return this.set("tools", stop);
        if (stop === "end_turn" || stop === "stop_sequence") return this.set("completed", stop);
        return this.set(stop === "error" ? "failed" : "incomplete", stop);
      }
      case "google-gemini": {
        const candidate = first(chunk.candidates);
        const parts = row(candidate.content).parts;
        if (Array.isArray(parts) && parts.some(part => isRecord(row(part).functionCall))) this.tools = true;
        if (row(chunk.promptFeedback).blockReason) return this.set("failed", "content_policy_violation");
        const finish = candidate.finishReason;
        if (typeof finish !== "string" || !finish) return;
        if (finish === "STOP") return this.set(this.tools ? "tools" : "completed", "stop");
        this.set("incomplete", finish.toLowerCase());
      }
    }
  }

  result(chatDone = false, streamed = true): Terminal {
    if (this.failed) return this.terminal!;
    if (!this.terminal || (streamed && (
      (this.protocol === "openai-chat" && !chatDone) ||
      (this.protocol === "anthropic-messages" && !this.messageStop)
    ))) return { kind: "truncated", stopReason: "STREAM_TRUNCATED" };
    return this.terminal;
  }
}
