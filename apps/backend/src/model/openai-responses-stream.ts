import { ModelRequestFailedError, ModelToolArgumentsError } from "../domain/errors.js";
import {
  isVisionUnsupportedText,
  type ModelEvent,
  type ModelRequest,
} from "../domain/model.js";
import { endpoint, serializeModelRequest } from "./protocol-serializers.js";
import { safeUpstreamErrorCode } from "./response-body.js";
import {
  isRecord,
  parseStreamJson,
  parseToolArguments,
  RawResponseCollector,
  readSse,
} from "./sse-reader.js";
import type { StreamTransportContext } from "./stream-transport.js";
import { ModelStreamUsage } from "./stream-usage.js";
import { ModelStreamTerminal } from "./stream-terminal.js";

type ToolBuffer = { id: string; callId: string; name: string; arguments: string };

// 兼容服务可能分帧给出 item_id、call_id 和 output_index。最终快照也可能首次把两个标识关联起来。
function mergeTool(
  buffers: Map<string, ToolBuffer>, item: Record<string, unknown>, index: unknown,
) {
  const id = typeof item.id === "string" ? item.id : "";
  const callId = typeof item.call_id === "string" ? item.call_id : "";
  const name = typeof item.name === "string" ? item.name : "";
  const keys = [id && "item:" + id, callId && "call:" + callId];
  if (typeof index === "number") {
    // 兼容端的最终 output 可能只含部分调用，显式标识冲突时不能按数组位置合并。
    const key = "index:" + index;
    const known = buffers.get(key);
    if (!(id && known?.id && id !== known.id) && !(callId && known?.callId && callId !== known.callId)) {
      keys.push(key);
    }
  }
  if ((!id && !callId && typeof index !== "number") ||
    (item.arguments != null && typeof item.arguments !== "string")) throw new ModelToolArgumentsError(name);
  const matches = new Set<ToolBuffer>();
  for (const key of keys) {
    const known = buffers.get(key);
    if ((id && known?.id && id !== known.id) || (callId && known?.callId && callId !== known.callId)) {
      throw new ModelRequestFailedError("模型返回了冲突的工具调用号", { reason: "DUPLICATE_TOOL_CALL_ID" });
    }
    if (known) matches.add(known);
  }
  const call = matches.values().next().value ?? { id, callId, name, arguments: "" };
  if (matches.size > 1) {
    for (const other of matches) {
      call.id ||= other.id;
      call.callId ||= other.callId;
      call.name ||= other.name;
      call.arguments ||= other.arguments;
    }
    for (const [key, value] of buffers) if (matches.has(value)) buffers.set(key, call);
  }
  for (const key of keys) if (key) buffers.set(key, call);
  call.id ||= id;
  call.callId ||= callId;
  if (name) call.name = name;
  if (typeof item.delta === "string") call.arguments += item.delta;
  if (typeof item.arguments === "string" && item.arguments.trim()) call.arguments = item.arguments;
}

// 续轮会原样回放这些项。用实际派发的标识和参数补齐快照，避免工具结果失去对应调用。
function replayItems(
  output: Record<string, unknown>[] | undefined,
  finished: [number, Record<string, unknown>][],
  buffers: Map<string, ToolBuffer>,
) {
  if (!buffers.size) return output ?? finished.map(([, item]) => item);
  const remaining = new Set(buffers.values());
  const items: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const toolItem = (call: ToolBuffer, item?: Record<string, unknown>) => ({
    ...item, type: "function_call", ...(call.id && { id: call.id }), call_id: call.callId || call.id,
    name: call.name, arguments: call.arguments.trim() || "{}",
  });
  function insert(item: Record<string, unknown>, index: number) {
    if (item.type === "function_call") {
      const call = buffers.get("item:" + (item.id ?? "")) ?? buffers.get("call:" + (item.call_id ?? "")) ?? buffers.get("index:" + index);
      if (!call || !remaining.delete(call)) return;
      item = toolItem(call, item);
    } else {
      if (item.id ? seen.has(item.id) : items[index]?.type === item.type) return;
      seen.add(item.id);
    }
    items.splice(index, 0, item);
  }
  output?.forEach(insert);
  for (const [index, item] of finished) insert(item, index);
  // 没有任何原生快照时由序列化器回放助手正文与工具调用。
  if (items.length) for (const call of remaining) items.push(toolItem(call));
  return items;
}

function messageText(items: Record<string, unknown>[]) {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type !== "message" || (item.role !== undefined && item.role !== "assistant") || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") texts.push(part.text);
    }
  }
  return texts.join("");
}

export async function* streamOpenAiResponses(
  request: ModelRequest,
  context: StreamTransportContext,
): AsyncGenerator<ModelEvent> {
  const response = await context.request(
    endpoint(context.config.baseUrl, "/responses"),
    {
      method: "POST",
      headers: context.baseHeaders("text/event-stream"),
      body: serializeModelRequest("openai-responses", context.config.baseUrl, request, context.config.provider),
      ...(request.signal ? { signal: request.signal } : {}),
    },
    {
      timeoutMs: context.streamHeaderTimeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    },
  );
  request.onAccepted?.();
  const toolBuffers = new Map<string, ToolBuffer>();
  let streamedText = false;
  const textSnapshots: string[] = [];
  const rawResponse = new RawResponseCollector(context.maxRawResponseBytes);
  const counters = new ModelStreamUsage("openai-responses", context.config.provider);
  const terminal = new ModelStreamTerminal("openai-responses");
  let outputItems: Record<string, unknown>[] | undefined;
  const finishedItems = new Map<number, Record<string, unknown>>();
  let parsedTools: Array<{
    callId: string;
    name: string;
    arguments: unknown;
  }> = [];
  try {
    for await (const payload of readSse(response, undefined, {
      idleTimeoutMs: context.streamIdleTimeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    })) {
      request.onStreamEvent?.();
      const data = parseStreamJson(payload.data, payload.event);
      rawResponse.push(data, Buffer.byteLength(payload.data, "utf8"));
      const type = data.type as string | undefined;
      terminal.observe(data);
      counters.observe(data);
      const body = isRecord(data.response) ? data.response : null;
      if (terminal.failed) {
        throw new ModelRequestFailedError("模型请求失败", {
          // 上游也会在 HTTP 200 后用 error 或 response.failed 拒绝请求。
          phase: "stream",
          status: response.status,
          reason: safeUpstreamErrorCode(data.error ?? body?.error ?? data) ?? "RESPONSE_FAILED",
          ...(isVisionUnsupportedText(JSON.stringify(data)) ? { visionUnsupported: true } : {}),
        });
      }
      if (type?.startsWith("response.reasoning") && type.endsWith(".delta")) request.onReasoning?.();
      if (type === "response.output_text.delta") {
        if (typeof data.delta === "string" && data.delta) {
          streamedText = true;
          yield { type: "text_delta", text: data.delta };
        }
        continue;
      }
      if (type === "response.output_text.done" && !streamedText && typeof data.text === "string") {
        textSnapshots.push(data.text);
        continue;
      }
      if (type === "response.output_item.done" && isRecord(data.item)) {
        if (data.item.type === "function_call") mergeTool(toolBuffers, data.item, data.output_index);
        const index =
          typeof data.output_index === "number"
            ? data.output_index
            : finishedItems.size;
        finishedItems.set(index, data.item);
        continue;
      }
      if (type === "response.output_item.added" && isRecord(data.item)) {
        if (data.item.type === "function_call") mergeTool(toolBuffers, data.item, data.output_index);
        continue;
      }
      if (
        type === "response.function_call_arguments.delta" ||
        type === "response.function_call_arguments.done"
      ) {
        mergeTool(toolBuffers, { ...data, id: data.item_id }, data.output_index);
        continue;
      }
      if (type === "response.completed" || type === "response.incomplete") {
        if (Array.isArray(body?.output)) {
          const output = body.output.filter(isRecord);
          if (output.length > 0) {
            outputItems = output;
            for (const [index, item] of output.entries()) {
              if (item.type === "function_call") mergeTool(toolBuffers, item, index);
            }
          }
        }
        break;
      }
    }
    if (terminal.result().kind === "truncated") {
      throw new ModelRequestFailedError("模型流提前结束，未收到完整终态", {
        reason: "STREAM_TRUNCATED",
      });
    }
    parsedTools = [...new Set(toolBuffers.values())].map((call) => {
      const callId = call.callId || call.id;
      if (!callId || !call.name.trim()) throw new ModelToolArgumentsError(call.name || "unknown");
      return { callId, name: call.name, arguments: parseToolArguments(call.name, call.arguments) };
    });
  } catch (error) {
    const usage = counters.result();
    if (usage !== null) {
      yield { type: "usage", ...usage };
    }
    throw error;
  }
  const finished = [...finishedItems.entries()].sort(([left], [right]) => left - right);
  const items = replayItems(outputItems, finished, toolBuffers);
  // 仅在没有正文增量时回填，优先用完整消息，避免重复发送 done 与 completed 两份快照。
  if (!streamedText) {
    const text = messageText(items) || messageText(finished.map(([, item]) => item)) || textSnapshots.join("");
    if (text) {
      request.signal?.throwIfAborted();
      yield { type: "text_delta", text };
    }
  }
  for (const call of parsedTools) {
    request.signal?.throwIfAborted();
    yield {
      type: "tool_call",
      callId: call.callId,
      name: call.name,
      arguments: call.arguments,
    };
  }
  const usage = counters.result();
  if (usage) {
    yield { type: "usage", ...usage };
  }
  const { kind, stopReason } = terminal.result();
  request.signal?.throwIfAborted();
  yield {
    type: "completed",
    stopReason,
    ...(kind === "incomplete" ? { incomplete: true } : {}),
    rawResponse: rawResponse.finish(),
    ...(items.length === 0
      ? {}
      : {
          continuation: {
            protocol: context.config.protocol,
            ...(context.config.provider === undefined ? {} : { provider: context.config.provider }),
            modelName: request.modelName,
            baseUrl: context.config.baseUrl,
            items,
          },
        }),
  };
}
