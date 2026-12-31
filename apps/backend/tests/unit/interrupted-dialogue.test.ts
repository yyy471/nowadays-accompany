import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { turnCheckpoints } from "../../src/application/conversation/turn-host.js";
import type { AgentExecutionState } from "../../src/domain/conversation.js";
import type { ModelContinuation } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";

const baseUrl = "https://offline.invalid/v1";
const modelName = "archive";
const tool = { name: "history_lookup", description: "核对原话", inputSchema: { type: "object" } };

function resume(protocol: ModelContinuation["protocol"], items: ModelContinuation["items"], draft: string, published: string,
    repeated = "") {
  const state: AgentExecutionState = {
    executionId: "act", roleId: "performer", windowId: "play", round: 1, text: draft, lastRoundEchoOnly: false,
    pendingCalls: [], statePatch: {}, rounds: [], taskAction: null, taskId: null, modelCallId: null,
    wireMapping: {}, stopKind: null, successfulToolCalls: 1, progressNotes: 0,
    messages: [
      { role: "user", content: "前几日怎么说的？" },
      { role: "assistant", content: draft, continuation: { protocol, baseUrl, modelName, items },
        toolCalls: [{ name: tool.name, callId: "read", arguments: {} }] },
      { role: "tool", toolCallId: "read", toolName: tool.name, content: "校对完成" },
    ],
  };
  if (repeated) {
    state.round = state.successfulToolCalls = 2;
    state.messages[1]!.source = { toolEchoChars: repeated.length };
    state.messages.splice(1, 0,
      { role: "assistant", content: repeated, toolCalls: [{ name: tool.name, callId: "earlier", arguments: {} }] },
      { role: "tool", toolCallId: "earlier", toolName: tool.name, content: "另有一条" });
  }
  const checkpoints = turnCheckpoints({
    loadLatestCheckpoint: () => ({ step: 2, nextNode: "model", state }),
    saveCheckpoint: () => assert.fail("读取时不能重写检查点"),
  }, undefined, { interruptedContext: () => published });
  const recovered = checkpoints.loadLatestCheckpoint("act")!.state;
  assert.equal(recovered.text, published);
  assert.equal(recovered.messages.filter(m => m.role === "assistant").map(m => m.content).join(""), published);
  assert.equal(state.messages.at(-2)!.content, draft);
  const request = selectAgentContext({
    protocol, baseUrl, resuming: true, evidenceQuery: state.messages[0]!.content, prompt: { required: "演出", optional: [] },
    request: { system: "", modelName, messages: recovered.messages, tools: [tool] },
  });
  const wire = serializeModelRequest(protocol, baseUrl, request);
  assert.match(wire, /校对完成/u);
  assert.ok(!wire.includes(draft));
  return wire;
}

test("短信工具轮未送达的承诺不能通过原生续轮重现，仍可核对回执", () => {
  const draft = "我替你填好报名表。";
  const wire = resume("anthropic-messages", [
    { type: "thinking", thinking: "核对", signature: "kept-signature" },
    { type: "text", text: draft }, { type: "tool_use", id: "read", name: tool.name, input: {} },
  ], draft, "");
  assert.match(wire, /kept-signature/u);
  assert.match(wire, /"tool_use_id":"read"/u);
});

test("现场中断只保留已发布前缀，跨原生内容块仍和工具配对", () => {
  const wire = resume("openai-responses", [
    { type: "message", role: "assistant", content: [
      { type: "output_text", text: "给你" }, { type: "output_text", text: "留了座。桌上有票。" },
    ] },
    { type: "function_call", name: tool.name, call_id: "read", arguments: "{}" },
  ], "给你留了座。桌上有票。", "给你留了座。");
  assert.match(wire, /给你.*留了座/u);
  assert.doesNotMatch(wire, /桌上有票/u);
  assert.match(wire, /function_call_output/u);
});

test("恢复时仍能带上带签名的调用，未发布的地名不会进入原生消息", () => {
  const draft = "咱们去榆木巷。";
  const wire = resume("google-gemini", [
    { text: draft }, { functionCall: { name: tool.name, args: {} }, thoughtSignature: "signed-call" },
  ], draft, "");
  assert.match(wire, /signed-call/u);
  assert.match(wire, /functionResponse/u);
});

test("第二轮工具复述已发布前文，恢复仍保住其后的承诺并去掉草稿", () => {
  const first = "等我翻一下寄存簿。";
  const added = "我替你保管到周四。";
  const pending = "周五我送上门。";
  const wire = resume("anthropic-messages", [
    { type: "text", text: first.slice(0, 5) }, { type: "text", text: first.slice(5) + added + pending },
    { type: "tool_use", id: "read", name: tool.name, input: {} },
  ], first + added + pending, first + added, first);
  assert.equal(wire.split(first).length - 1, 1);
  assert.equal(wire.split(added).length - 1, 1);
  assert.ok(!wire.includes(pending));
  assert.ok(!wire.includes("toolEchoChars"));
});
