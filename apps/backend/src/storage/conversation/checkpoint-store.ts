import { isOutputCheckpoint } from "../../domain/execution-output.js";
import type Database from "better-sqlite3";
import { deflateSync, inflateSync } from "node:zlib";
import type { AgentExecutionState, ExecutionNode } from "../../domain/conversation.js";
import { openExecutionDatabase } from "../core/schema.js";

export type { ExecutionNode } from "../../domain/conversation.js";

// 按行独立压缩，不依赖其他检查点或正在变化的业务消息。
// 超出解压上限的合法输入仍按原格式保存，避免写入后不能恢复。
const maxPackedBytes = 16 * 1024 * 1024;
type PackedMessages = { codec: "zlib-v1"; bytes: number; data: string };

function encodeState(state: AgentExecutionState): string {
  const messages = JSON.stringify(state.messages);
  const bytes = Buffer.byteLength(messages);
  if (bytes >= 1024 && bytes <= maxPackedBytes) {
    const data = deflateSync(messages, { level: 1 }).toString("base64");
    if (data.length + 128 < bytes) {
      const packedMessages: PackedMessages = { codec: "zlib-v1", bytes, data };
      return JSON.stringify({ ...state, messages: [], packedMessages });
    }
  }
  return JSON.stringify(state);
}

function decodeState(json: string): AgentExecutionState {
  const state = JSON.parse(json) as AgentExecutionState & { packedMessages?: PackedMessages };
  // 提示损坏可以丢弃。正文、代际和已发布位置必须回到角色库核验。
  if (!isOutputCheckpoint(state.outputCheckpoint)) delete state.outputCheckpoint;
  const packed = state.packedMessages;
  if (packed === undefined) return state;
  try {
    if (packed.codec !== "zlib-v1" || !Number.isSafeInteger(packed.bytes) ||
        packed.bytes < 1 || packed.bytes > maxPackedBytes || typeof packed.data !== "string" ||
        packed.data.length >= packed.bytes || !Array.isArray(state.messages) || state.messages.length) throw Error();
    const compressed = Buffer.from(packed.data, "base64");
    if (compressed.toString("base64") !== packed.data) throw Error();
    const raw = inflateSync(compressed, { maxOutputLength: packed.bytes });
    if (raw.length !== packed.bytes) throw Error();
    const messages = JSON.parse(raw.toString("utf8"));
    if (!Array.isArray(messages)) throw Error();
    state.messages = messages;
    delete state.packedMessages;
    return state;
  } catch {
    // 损坏时不得以空上下文续行。
    throw new Error("CHECKPOINT_MESSAGES_INVALID");
  }
}

export class CheckpointStore {
  readonly db: Database.Database;
  readonly path: string;
  readonly schemaVersion: number;

  constructor(dbPath: string, options: { create?: boolean } = {}) {
    const opened = openExecutionDatabase(dbPath, options);
    this.db = opened.db;
    this.path = opened.path;
    this.schemaVersion = opened.schemaVersion;
  }

  saveCheckpoint(step: number, nextNode: ExecutionNode, state: AgentExecutionState, createdAt: string): void {
    this.db.prepare(`INSERT INTO execution_checkpoints (execution_id, step, next_node, state_json, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(state.executionId, step, nextNode, encodeState(state), createdAt);
  }

  loadLatestCheckpoint(executionId: string) {
    const row = this.db.prepare(`SELECT step, next_node, state_json FROM execution_checkpoints
      WHERE execution_id = ? ORDER BY step DESC LIMIT 1`).get(executionId) as
      { step: number; next_node: ExecutionNode; state_json: string } | undefined;
    if (!row) return null;
    return { step: row.step, nextNode: row.next_node, state: decodeState(row.state_json) };
  }

  hasCompletedCheckpoint(executionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM execution_checkpoints WHERE execution_id = ? LIMIT 1")
      .get(executionId) !== undefined;
  }

  countCheckpoints(executionId: string): number {
    return this.db.prepare("SELECT COUNT(*) FROM execution_checkpoints WHERE execution_id = ?")
      .pluck().get(executionId) as number;
  }

  close(): void {
    this.db.close();
  }
}
