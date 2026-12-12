import { AppError } from "../domain/errors.js";

const row = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const list = (value: unknown) => Array.isArray(value) ? value.map(row) : [];
const blocked = () => new AppError(403, "ENGINEERING_TOOL_FORBIDDEN", "执行器请求了未授权工具");

// CLI 内置工具不得通过模型请求重新开放。只接受本次请求实际公布的宿主工具。
export function restrictCliTools(protocol: string, body: Record<string, unknown>, review = false) {
  if (protocol !== "openai-responses" && protocol !== "anthropic-messages") throw blocked();
  const namespaced = protocol === "openai-responses";
  const names = new Set<string>();
  const allowed = (name: unknown): name is string => typeof name === "string" &&
    (!review || name === (namespaced ? "read" : "mcp__nowadays__read"));
  if (body.tools !== undefined) {
    body.tools = list(body.tools).filter(tool => {
      if (namespaced) {
        if (tool.type !== "namespace" || tool.name !== "mcp__nowadays") return false;
        tool.tools = list(tool.tools).filter(sub => {
          if (!allowed(sub.name) || (sub.type !== undefined && sub.type !== "function")) return false;
          names.add(sub.name);
          return true;
        });
        return true;
      }
      if (!allowed(tool.name) || !tool.name.startsWith("mcp__nowadays__") ||
          (tool.type !== undefined && tool.type !== "custom")) return false;
      names.add(tool.name);
      return true;
    });
  }
  delete body.mcp_servers;
  delete body.functions;
  if (typeof body.tool_choice === "object") {
    const choice = row(body.tool_choice);
    if (choice.type !== "auto" && choice.type !== "none") throw blocked();
  }
  return (chunk: Record<string, unknown>) => {
    const response = row(chunk.response);
    const items = namespaced ? [row(chunk.item), ...list(response.output), ...list(chunk.output)] :
      [row(chunk.content_block), ...list(chunk.content), ...list(row(chunk.message).content)];
    for (const item of items) {
      if (!item.type || ["message", "reasoning", "text", "thinking", "redacted_thinking", "compaction"].includes(String(item.type))) continue;
      if (item.type !== (namespaced ? "function_call" : "tool_use") || typeof item.name !== "string" ||
          !names.has(item.name) || (namespaced && item.namespace !== "mcp__nowadays")) throw blocked();
    }
  };
}

// 逐帧校验后再转发，禁止被拆在两个网络分片里的越权调用先到达 CLI。
export class CliFrames {
  private pending = Buffer.alloc(0);
  push(chunk: Uint8Array, flush = false) {
    const start = Math.max(0, this.pending.length - 3);
    this.pending = Buffer.concat([this.pending, chunk]);
    const frames: Buffer[] = [];
    let offset = 0;
    for (let i = start; i < this.pending.length; i++) {
      if (this.pending[i] !== 10) continue;
      if (this.pending[i-1] !== 10 && !(this.pending[i-1] === 13 && this.pending[i-2] === 10)) continue;
      frames.push(this.pending.subarray(offset, i+1));
      offset = i+1;
    }
    this.pending = this.pending.subarray(offset);
    if (this.pending.length > 16 * 1024 * 1024) throw blocked();
    if (flush && this.pending.length) frames.push(this.pending);
    return frames;
  }
}
