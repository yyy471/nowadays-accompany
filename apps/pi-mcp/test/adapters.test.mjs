import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { events as codex } from "../src/adapters/codex/index.mjs";
import { events as claude } from "../src/adapters/claude/index.mjs";
import { jsonLines, runCommand } from "../src/runner/cli.mjs";
import { resolveAdapter } from "../src/registry.mjs";
import { scrubber } from "../src/worker.mjs";

const id = randomUUID();
const cx = [
  { type: "thread.started", thread_id: id },
  { type: "item.completed", item: { type: "error", message: "Model metadata for model not found." } },
  { type: "turn.started" },
  { type: "item.completed", item: { type: "agent_message", text: "审查通过" } },
  { type: "turn.completed" },
];
const cc = [
  { type: "system", subtype: "init", session_id: id, mcp_servers: [{ name: "nowadays", status: "connected" }] },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "call", name: "mcp__nowadays__read" }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call" }] } },
  { type: "result", subtype: "success", is_error: false, result: "审查通过" },
];

for (const [name, parser, frames] of [["codex", codex, cx], ["claude", claude, cc]]) {
  test(name + " 严格解析指定会话、分块中文、错序及冲突终态", () => {
    const stream = parser(id);
    const consume = jsonLines(stream.receive);
    for (const byte of Buffer.from(frames.map(x => JSON.stringify(x)).join("\r\n"))) consume(Buffer.of(byte));
    consume();
    assert.equal(stream.finish().sessionId, id);
    assert.equal(stream.finish().result, "审查通过");
    assert.throws(() => stream.receive(frames.at(-1)), /EVENT_ORDER/);
    assert.throws(() => parser().receive(frames.at(-1)), /EVENT_ORDER/);
    assert.throws(() => parser(randomUUID()).receive(frames[0]), /SESSION_INVALID/);
    const partial = parser();
    frames.slice(0, -1).forEach(partial.receive);
    assert.throws(() => partial.finish(), /TERMINAL_MISSING/);
    assert.throws(() => partial.receive({ type: "error" }), /FAILED/);
  });

  test(name + " 模拟 CLI 进程必须同时成功退出且收到完整终态", async () => {
    const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "engineering-cli-"));
    try {
      const run = (events, exitCode = 0) => runCommand({
        command: process.execPath, cwd: temp.path, env: { SystemRoot: process.env.SystemRoot }, prompt: "task", parser: parser(id),
        args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>{" +
          "process.stderr.write('permission denied Bearer top-secret token=private-key');process.stdout.write(" + JSON.stringify(events.map(e => JSON.stringify(e)).join("\n")) +
          ");process.exitCode=" + exitCode + ";})"],
      });
      assert.equal((await run(frames)).result, "审查通过");
      await assert.rejects(run(frames.slice(0, -1)), /TERMINAL_MISSING/);
      await assert.rejects(run(frames, 7), error => {
        assert.equal(error.message, "ENGINEERING_CLI_EXIT_FAILED");
        assert.equal(error.exitCode, 7);
        assert.deepEqual(error.diagnostics, ["ENGINEERING_CLI_PERMISSION_DENIED"]);
        assert.doesNotMatch(JSON.stringify(error), /top-secret|private-key/);
        return true;
      });
    } finally { await temp.remove(); }
  });
}

test("拒绝未授权工具、未关闭调用、损坏的 JSON、超限行和无效 UTF-8", () => {
  const c = codex();
  cx.slice(0, 3).forEach(c.receive);
  assert.throws(() => c.receive({ type: "item.started", item: { type: "command_execution" } }), /TOOL_DENIED/);
  const a = claude();
  cc.slice(0, 2).forEach(a.receive);
  assert.throws(() => a.receive(cc.at(-1)), /TOOL_INCOMPLETE/);
  assert.throws(() => a.receive({ type: "result", subtype: "error_max_turns" }), /FAILED/);
  assert.throws(() => jsonLines(() => {})(Buffer.from("bad\n")), /JSON_INVALID/);
  assert.throws(() => jsonLines(() => {})(Buffer.of(0xff)), /JSON_INVALID/);
  assert.throws(() => jsonLines(() => {})(Buffer.alloc(2_097_153)), /OUTPUT_LIMIT/);
});

test("适配器清单限制协议、续接用途及执行文件，日志脱敏", () => {
  const job = { executorId: "codex", apiFlavor: "openai-responses", modelName: "fixture",
    sessionDir: os.tmpdir(), sessionCwd: process.cwd(), sessionId: id, executablePath: process.execPath, purpose: "revise" };
  assert.equal(resolveAdapter(job).id, "codex");
  assert.throws(() => resolveAdapter({ ...job, apiFlavor: "anthropic-messages" }), /PROTOCOL_UNSUPPORTED/);
  assert.throws(() => resolveAdapter({ ...job, purpose: "review" }), /SESSION_INVALID/);
  assert.throws(() => resolveAdapter({ ...job, executablePath: "codex" }), /CONFIG_INVALID/);
  assert.throws(() => resolveAdapter({ ...job, executorId: "../pi" }), /PROTOCOL_UNSUPPORTED/);
  const scrub = scrubber({ ...job, lease: "synthetic-one", toolLease: "synthetic-two" });
  assert.doesNotMatch(scrub(id + " synthetic-one synthetic-two api_key=NOTPUBLIC"), /synthetic|NOTPUBLIC|[a-f0-9]{8}/);
});
