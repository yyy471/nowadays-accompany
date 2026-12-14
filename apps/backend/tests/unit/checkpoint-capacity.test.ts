import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentExecutionState, ExecutionNode } from "../../src/domain/conversation.js";
import { CheckpointStore } from "../../src/storage/conversation/checkpoint-store.js";

test("百轮检查点逐行无损压缩，旧行和每种节点重开后可恢复，损坏时拒绝续行", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-checkpoint-size-"));
  const file = path.join(root, "execution.sqlite");
  let store = new CheckpointStore(file);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  const roleId = randomUUID(), windowId = randomUUID();
  const rows: Array<{ nextNode: ExecutionNode; state: AgentExecutionState }> = [];
  const history: AgentExecutionState["messages"] = [];
  const nodes = ["done", "tools", "closing", "model"] as const;
  let original = 0;
  for (let i = 0; i < 100; i++) {
    history.push({ role:"user", content:i + "X".repeat(256) + randomUUID() },
      { role:"assistant", content:"回复 " + i + " ☀️" });
    const state: AgentExecutionState = {
      executionId:randomUUID(), roleId, windowId, round:1, taskId:null, taskAction:null, modelCallId:null,
      messages:[...history], text:"本轮", lastRoundEchoOnly:false, rounds:[], successfulToolCalls:0, progressNotes:0,
      pendingCalls:[], statePatch:{ current:i }, wireMapping:{}, stopKind:null,
    };
    const nextNode = nodes[i % nodes.length]!;
    original += Buffer.byteLength(JSON.stringify(state));
    rows.push({ nextNode, state });
    if (i === 50) {
      store.db.prepare("INSERT INTO execution_checkpoints VALUES (?,1,?,?,?)").run(state.executionId, nextNode, JSON.stringify(state), now);
    } else store.saveCheckpoint(1, nextNode, state, now);
  }
  const bytes = store.db.prepare("SELECT sum(length(CAST(state_json AS BLOB))) FROM execution_checkpoints").pluck().get() as number;
  assert.ok(bytes < original / 3);
  store.close();
  const start = performance.now();
  store = new CheckpointStore(file, { create:false });
  t.diagnostic(`JSON ${original} → ${bytes} bytes, SQLite ${fs.statSync(file).size} bytes, reopen ${(performance.now()-start).toFixed(2)}ms`);
  for (const row of rows) assert.deepEqual(store.loadLatestCheckpoint(row.state.executionId), { step:1, ...row });
  const last = rows.at(-1)!.state.executionId;
  for (const bytes of [1000, 2 ** 31]) {
    store.db.prepare("UPDATE execution_checkpoints SET state_json=json_set(state_json,'$.packedMessages.bytes',?) WHERE execution_id=?").run(bytes,last);
    assert.throws(() => store.loadLatestCheckpoint(last), /CHECKPOINT_MESSAGES_INVALID/);
  }
});
