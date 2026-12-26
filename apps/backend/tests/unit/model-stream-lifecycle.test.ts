import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ModelEvent, ModelProtocol, ModelRequest } from "../../src/domain/model.js";
import { PiModelReceipt } from "../../src/mcp/model-receipt.js";
import { HttpModelAdapter, serializeModelRequest } from "../../src/model/protocols.js";

const frame = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";
const text = frame({ choices: [{ delta: { content: "部分" } }] });
const stop = frame({ choices: [{ finish_reason: "stop" }] });
const chatEnd = stop + "data: [DONE]\n\n";
const request: ModelRequest = {
  modelName: "offline", system: "", messages: [{ role: "user", content: "hi" }], tools: [],
};

async function collect(events: AsyncIterable<ModelEvent>) {
  const result: ModelEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function nextResponsesInput(events: ModelEvent[]) {
  const completed = events.at(-1);
  assert.ok(completed?.type === "completed" && completed.continuation);
  const toolCalls = events.filter(event => event.type === "tool_call");
  return JSON.parse(serializeModelRequest("openai-responses", "https://offline.invalid/v1", {
    ...request,
    messages: [
      ...request.messages,
      { role: "assistant", content: "", toolCalls, continuation: completed.continuation },
      ...toolCalls.map(call => ({ role: "tool" as const, toolCallId: call.callId, content: "ok" })),
    ],
  })).input.slice(1);
}

// 故意维持正文打开，且不转发 fetch 的 signal，验证读取方能自行结束与清理。
function openStream(t: TestContext, protocol: ModelProtocol, chunks: string[]) {
  const cancel = t.mock.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
    },
    cancel,
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const adapter = new HttpModelAdapter({ protocol, baseUrl: "https://offline.invalid/v1" }, "mock", {
    streamIdleTimeoutMs: 500,
  });
  const controller = new AbortController();
  const events = adapter.stream({ ...request, signal: controller.signal });
  return { events, controller, checkClosed() {
    assert.equal(body.locked, false);
    assert.equal(cancel.mock.callCount(), 1);
  } };
}

for (const buffered of [false, true]) {
  test(buffered ? "取消后丢弃已缓冲的终帧" : "取消立即解除挂起的读取", async t => {
    const { events, controller, checkClosed } = openStream(t, "openai-chat", [text + (buffered ? chatEnd : "")]);
    const iterator = events[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.type, "text_delta");
    if (buffered) controller.abort();
    const pending = iterator.next();
    if (!buffered) controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    checkClosed();
  });
}

test("SSE 按空行合并 data，保留 finish_reason 后的用量并在 DONE 释放连接", async t => {
  const { events, checkClosed } = openStream(t, "openai-chat", [
    ': ping\r\ndata: {"choices":\r', '\ndata: [{"delta":{"content":"完整"}}]}\r\n\r\n',
    stop + frame({ usage: { completion_tokens: 3 } }) + "data: [DONE]\n\n" + text,
  ]);
  const result = await collect(events);
  assert.deepEqual(result.slice(0, 2), [{ type: "text_delta", text: "完整" }, { type: "usage", outputTokens: 3 }]);
  assert.equal(result[2]?.type, "completed");
  assert.equal(result.length, 3);
  checkClosed();
});

test("仅由 event 标明的错误阻断后续成功帧，并保留已收到的用量", async t => {
  const { events, checkClosed } = openStream(t, "openai-chat", [
    frame({ usage: { prompt_tokens: 3 } }) + 'event: error\ndata: {"message":"private"}\n\n' + chatEnd,
  ]);
  const received: ModelEvent[] = [];
  await assert.rejects(async () => {
    for await (const event of events) received.push(event);
  }, { code: "MODEL_REQUEST_FAILED", details: { reason: "STREAM_ERROR" } });
  assert.deepEqual(received, [{ type: "usage", inputTokens: 3 }]);
  checkClosed();
});

test("Anthropic 以 message_stop 为界，忽略同一块的额外正文", async t => {
  const { events, checkClosed } = openStream(t, "anthropic-messages", [
    frame({ type: "message_delta", delta: { stop_reason: "end_turn" } }) +
    "event: message_stop\ndata: {}\n\n" +
    frame({ type: "content_block_delta", delta: { type: "text_delta", text: "重复" } }),
  ]);
  assert.deepEqual((await collect(events)).map(event => event.type), ["completed"]);
  checkClosed();
});

test("Gemini 在候选结束后仍接收单独的用量帧", async t => {
  const chunks = [
    frame({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "正文" }] } }], usageMetadata: [] }),
    frame({ usageMetadata: { promptTokenCount: 2 } }),
  ];
  const receipt = new PiModelReceipt("google-gemini");
  for (const chunk of chunks) receipt.push(Buffer.from(chunk));
  receipt.end();
  assert.deepEqual(receipt.usage, { inputTokens: 2 });
  const { events, checkClosed } = openStream(t, "google-gemini", chunks);
  const result = await collect(events);
  assert.deepEqual(result.slice(0, 2), [{ type: "text_delta", text: "正文" }, { type: "usage", inputTokens: 2 }]);
  assert.equal(result[2]?.type, "completed");
  checkClosed();
});

test("Responses 按调用合并增量与两种最终快照，补齐缺少的工具并只派发一次", async t => {
  const tool = (id: string) => ({
    type: "function_call", name: "read", id, call_id: "call_" + id, arguments: JSON.stringify({ id }),
  });
  const { events, checkClosed } = openStream(t, "openai-responses", [
    frame({ type: "response.output_item.added", item: { ...tool("a"), arguments: "" } }) +
    frame({ type: "response.function_call_arguments.delta", item_id: "a", delta: '{"id":' }) +
    frame({ type: "response.output_item.done", output_index: 0, item: tool("a") }) +
    frame({ type: "response.output_item.done", output_index: 1, item: tool("b") }) +
    frame({ type: "response.completed", response: { status: "completed", output: ["a", "b", "c"].map(tool) } }) +
    frame({ type: "response.output_text.delta", delta: "多余" }),
  ]);
  const result = await collect(events);
  assert.deepEqual(result.slice(0, -1), ["a", "b", "c"].map(id => ({
    type: "tool_call", name: "read", callId: "call_" + id, arguments: { id },
  })));
  assert.equal(result.at(-1)?.type, "completed");
  checkClosed();
});

test("Responses 跨帧补齐工具标识，参数增量和最终快照只派发同一个调用", async t => {
  const tool = { type: "function_call", name: "read", arguments: '{"path":"a"}' };
  const { events, checkClosed } = openStream(t, "openai-responses", [
    frame({ type: "response.output_item.added", output_index: 0, item: { ...tool, id: "item_a" } }),
    frame({ type: "response.output_item.added", item: { ...tool, call_id: "call_b", arguments: "" } }),
    frame({ type: "response.function_call_arguments.delta", item_id: "item_b", delta: '{"path":"b"}' }),
    frame({ type: "response.completed", response: { status: "completed", output: [
      { ...tool, call_id: "call_a" },
      { ...tool, id: "item_b", call_id: "call_b", arguments: "" },
    ] } }),
  ]);
  const result = await collect(events);
  assert.deepEqual(result.slice(0, -1), ["a", "b"].map(path => ({
    type: "tool_call", name: "read", callId: "call_" + path, arguments: { path },
  })));
  assert.deepEqual(nextResponsesInput(result).slice(0, 2), ["a", "b"].map(path => ({
    ...tool, id: "item_" + path, call_id: "call_" + path, arguments: JSON.stringify({ path }),
  })));
  assert.equal(result.at(-1)?.type, "completed");
  checkClosed();
});

test("Responses 最终快照只含第二个工具时保留前一次调用", async t => {
  const reasoning = { type: "reasoning", id: "rs", encrypted_content: "opaque" };
  const message = { type: "message", id: "msg", role: "assistant", content: [] };
  const tools = ["a", "b"].map(path => ({
    type: "function_call", name: "read", id: "item_" + path, call_id: "call_" + path, arguments: JSON.stringify({ path }),
  }));
  const { events, checkClosed } = openStream(t, "openai-responses", [
    ...[reasoning, ...tools, message].map((item, output_index) => frame({ type: "response.output_item.done", output_index, item })),
    frame({ type: "response.completed", response: { status: "completed", output: [reasoning, tools[1], message] } }),
  ]);
  const result = await collect(events);
  assert.deepEqual(result.slice(0, -1), ["a", "b"].map(path => ({
    type: "tool_call", name: "read", callId: "call_" + path, arguments: { path },
  })));
  assert.deepEqual(nextResponsesInput(result), [reasoning, ...tools, message,
    ...tools.map(({ call_id }) => ({ type: "function_call_output", call_id, output: "ok" })),
  ]);
  checkClosed();
});

test("Responses 不把两个不同工具项合并为同一个调用号", async t => {
  const { events, checkClosed } = openStream(t, "openai-responses", [
    ...["a", "b"].map(id => frame({ type: "response.output_item.added",
      item: { type: "function_call", id, call_id: "shared", name: "read", arguments: JSON.stringify({ id }) } })),
    frame({ type: "response.completed", response: { status: "completed" } }),
  ]);
  await assert.rejects(events[Symbol.asyncIterator]().next(), { details: { reason: "DUPLICATE_TOOL_CALL_ID" } });
  checkClosed();
});

for (const source of ["completed", "item", "text", "delta"]) {
  test(`Responses 正文从 ${source} 读取一次，忽略重复快照和推理内容`, async t => {
    const message = { type: "message", role: "assistant", content: [
      { type: "output_text", text: "完整" }, { type: "output_text", text: "正文" },
    ] };
    const { events, checkClosed } = openStream(t, "openai-responses", [
      ...(source === "delta" ? [frame({ type: "response.output_text.delta", delta: "完整正文" })] : []),
      ...(source === "text" || source === "delta" ? [frame({ type: "response.output_text.done", text: "完整正文" })] : []),
      ...(source === "item" || source === "delta" ? [frame({ type: "response.output_item.done", item: message })] : []),
      frame({ type: "response.completed", response: { status: "completed", output:
        source === "completed" || source === "delta" ? [{ ...message, type: "reasoning" }, message] : [] } }),
    ]);
    const result = await collect(events);
    assert.deepEqual(result.slice(0, -1), [{ type: "text_delta", text: "完整正文" }]);
    assert.equal(result.at(-1)?.type, "completed");
    checkClosed();
  });
}
