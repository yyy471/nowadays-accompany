import { ModelRequestFailedError } from "../domain/errors.js";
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
  const toolBuffers = new Map<
    string,
    { callId: string; name: string; arguments: string }
  >();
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
      const data = parseStreamJson(payload.data);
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
        if (typeof data.delta === "string") {
          yield { type: "text_delta", text: data.delta };
        }
        continue;
      }
      if (type === "response.output_item.done" && isRecord(data.item)) {
        const index =
          typeof data.output_index === "number"
            ? data.output_index
            : finishedItems.size;
        finishedItems.set(index, data.item);
        continue;
      }
      if (type === "response.output_item.added") {
        const item = data.item as
          | {
              id?: string;
              type?: string;
              call_id?: string;
              name?: string;
              arguments?: string;
            }
          | undefined;
        if (item?.type === "function_call") {
          const key = item.id ?? item.call_id ?? "tool";
          toolBuffers.set(key, {
            callId: item.call_id ?? key,
            name: item.name ?? "",
            arguments: item.arguments ?? "",
          });
        }
        continue;
      }
      if (
        type === "response.function_call_arguments.delta" ||
        type === "response.function_call_arguments.done"
      ) {
        const key = data.item_id as string | undefined;
        if (!key) {
          continue;
        }
        const existing = toolBuffers.get(key) ?? {
          callId: key,
          name: "",
          arguments: "",
        };
        if (typeof data.delta === "string") {
          existing.arguments += data.delta;
        }
        if (typeof data.arguments === "string") {
          existing.arguments = data.arguments;
        }
        toolBuffers.set(key, existing);
        continue;
      }
      if (type === "response.completed" || type === "response.incomplete") {
        if (Array.isArray(body?.output)) {
          const output = body.output.filter(isRecord);
          if (output.length > 0) {
            outputItems = output;
          }
        }
      }
    }
    if (terminal.result().kind === "truncated") {
      throw new ModelRequestFailedError("模型流提前结束，未收到完整终态", {
        reason: "STREAM_TRUNCATED",
      });
    }
    parsedTools = [...toolBuffers.values()].map((call) => ({
      callId: call.callId,
      name: call.name,
      arguments: parseToolArguments(call.name, call.arguments),
    }));
  } catch (error) {
    const usage = counters.result();
    if (usage !== null) {
      yield { type: "usage", ...usage };
    }
    throw error;
  }
  for (const call of parsedTools) {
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
  yield {
    type: "completed",
    stopReason,
    ...(kind === "incomplete" ? { incomplete: true } : {}),
    rawResponse: rawResponse.finish(),
    ...((outputItems ?? [...finishedItems.values()]).length === 0
      ? {}
      : {
          continuation: {
            protocol: context.config.protocol,
            ...(context.config.provider === undefined ? {} : { provider: context.config.provider }),
            modelName: request.modelName,
            baseUrl: context.config.baseUrl,
            items: outputItems ?? [...finishedItems.entries()]
              .sort(([left], [right]) => left - right)
              .map(([, item]) => item),
          },
        }),
  };
}
