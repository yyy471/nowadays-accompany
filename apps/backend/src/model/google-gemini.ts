import { geminiSamplingFields } from "./sampling-compat.js";
import { APPLICATION_TRIGGER_INPUT } from "../domain/model.js";
import { createHash, createSign, randomUUID } from "node:crypto";
import { isVertexPublisherBaseUrl, vertexModelPresets, type VertexSafetyLevel, type ModelProvider } from "../domain/model-providers.js";
import {
  ModelListIncompatibleError,
  ModelRequestFailedError,
  ModelToolArgumentsError,
} from "../domain/errors.js";
import {
  isVisionUnsupportedText,
  type ModelContinuation,
  type ModelEvent,
  ModelMessage,
  ModelProtocol,
  ModelRequest,
  ModelUsage,
} from "../domain/model.js";

const DEFAULT_GOOGLE_OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token";
const DEFAULT_CLOUD_PLATFORM_SCOPE =
  "https://www.googleapis.com/auth/cloud-platform";
const TOKEN_REFRESH_SKEW_MS = 60_000;
const DEFAULT_MAX_RAW_RESPONSE_BYTES = 256 * 1024;
/** 服务账号 token_uri 默认只允许官方 Google OAuth 端点，防止凭据被发往任意地址。 */
const TRUSTED_GOOGLE_OAUTH_HOSTS = new Set([
  "oauth2.googleapis.com",
  "accounts.google.com",
]);

export interface GoogleOAuthTokenCache {
  keyHash: string;
  accessToken: string;
  expiresAtMs: number;
}

export interface GoogleGeminiTransport {
  request(
    url: string,
    init: RequestInit,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Response>;
  readSse(
    response: Response,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<{ event: string | undefined; data: string }>;
  parseStreamJson(data: string): Record<string, unknown>;
  continuationItems(
    message: Extract<ModelMessage, { role: "assistant" }>,
    protocol: ModelProtocol,
    modelName: string,
    baseUrl: string,
  ): Record<string, unknown>[] | null;
}

interface GoogleServiceAccount {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

const GOOGLE_STATUS_REASONS: Record<string, string> = {
  UNAUTHENTICATED: "authentication_error",
  PERMISSION_DENIED: "permission_error",
  RESOURCE_EXHAUSTED: "rate_limit_exceeded",
  INVALID_ARGUMENT: "invalid_request_error",
  FAILED_PRECONDITION: "invalid_request_error",
  NOT_FOUND: "not_found_error",
  DEADLINE_EXCEEDED: "timeout",
  UNAVAILABLE: "server_error",
  INTERNAL: "server_error",
  ABORTED: "api_error",
};

/** 将 Google RPC / HTTP 错误对象映射为不泄密的安全错误原因码。 */
export function mapGoogleErrorReason(error: unknown): string | null {
  if (!isPlainRecord(error)) {
    return null;
  }
  const status = error.status;
  if (typeof status === "string") {
    const mapped = GOOGLE_STATUS_REASONS[status];
    if (mapped !== undefined) {
      return mapped;
    }
  }
  return null;
}

/**
 * 规范化 Gemini 模型标识。
 * AI Studio 返回 `models/...`，Vertex 返回 `publishers/google/models/...`，
 * 请求统一拼接为 `{baseUrl}/models/{model}`。
 */
export function normalizeGeminiModelId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("publishers/google/models/")) {
    return trimmed.slice("publishers/google/models/".length);
  }
  if (trimmed.startsWith("models/")) {
    return trimmed.slice("models/".length);
  }
  return trimmed;
}

/** 构造 Google Gemini / Vertex AI 流式生成接口地址。 */
export function buildGeminiStreamUrl(baseUrl: string, modelName: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const modelId = normalizeGeminiModelId(modelName);
  return `${cleanBase}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
}

/** 仅提取官方 Express 对同一模型返回的项目编号，不采用上游提供的 URL。 */
export function vertexGlobalProbeBase(url: string, body: string): string | undefined {
  const request = /^https:\/\/aiplatform\.googleapis\.com\/(v1(?:beta1)?)\/publishers\/google\/models\/([\w.-]+):streamGenerateContent\?alt=sse$/.exec(url);
  if (!request) return;
  try {
    const payload: unknown = JSON.parse(body);
    const rpc = Array.isArray(payload) ? payload[0] : payload;
    if (!isPlainRecord(rpc) || !isPlainRecord(rpc.error) || rpc.error.status !== "NOT_FOUND" || typeof rpc.error.message !== "string") return;
    const resource = /\bprojects\/(\d+)\/locations\/([a-z0-9-]+)\/publishers\/google\/models\/([\w.-]+)/.exec(rpc.error.message);
    if (resource && resource[2] !== "global" && resource[3] === request[2]) {
      return `https://aiplatform.googleapis.com/${request[1]}/projects/${resource[1]}/locations/global/publishers/google`;
    }
  } catch { /* 上游未返回结构化错误。 */ }
}

export class VertexEndpointNotFound extends ModelRequestFailedError {
  constructor(readonly globalBase: string | undefined) {
    super("模型服务返回 HTTP 404", { status: 404, reason: "not_found_error" });
  }
}


/** 解析 Google AI Studio (`models`) 或 Vertex AI (`publisherModels`) 模型列表响应。 */
export function parseGoogleModelsList(parsed: unknown): string[] {
  if (!isPlainRecord(parsed)) {
    throw new ModelListIncompatibleError("NOT_OBJECT");
  }
  if ("models" in parsed) {
    if (!Array.isArray(parsed.models)) {
      throw new ModelListIncompatibleError("MODELS_NOT_ARRAY");
    }
    return extractGoogleModelNames(parsed.models, true);
  }
  if ("publisherModels" in parsed) {
    if (!Array.isArray(parsed.publisherModels)) {
      throw new ModelListIncompatibleError("MODELS_NOT_ARRAY");
    }
    return extractGoogleModelNames(parsed.publisherModels, false);
  }
  throw new ModelListIncompatibleError("MODELS_NOT_ARRAY");
}

function extractGoogleModelNames(
  items: readonly unknown[],
  filterGenerateContent: boolean,
): string[] {
  const names: string[] = [];
  for (const item of items) {
    if (!isPlainRecord(item) || typeof item.name !== "string" || item.name.length === 0) {
      // 与 OpenAI 列表策略一致：任一条目结构缺失直接报不兼容，不静默截断列表。
      throw new ModelListIncompatibleError("ITEMS_WITHOUT_NAME");
    }
    if (filterGenerateContent && Array.isArray(item.supportedGenerationMethods)) {
      if (!item.supportedGenerationMethods.includes("generateContent")) {
        continue;
      }
    }
    const normalized = normalizeGeminiModelId(item.name);
    if (normalized.length > 0) {
      names.push(normalized);
    }
  }
  return names;
}

/**
 * 构造 Google 请求头：
 * - 普通 API Key（Vertex Express `AQ...` / AI Studio `AIza...`）走 `x-goog-api-key`
 * - GCP 服务账号 JSON 自动签发并缓存短效 OAuth2 Bearer Token（实例内缓存，无全局可变状态）
 */
export async function buildGoogleHeaders(
  credential: string | undefined,
  accept: string,
  cacheRef: { current: GoogleOAuthTokenCache | undefined },
  transport: Pick<GoogleGeminiTransport, "request">,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    allowCustomTokenUri?: boolean;
  } = {},
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept,
  };
  if (credential === undefined) {
    return headers;
  }
  const serviceAccount = parseServiceAccountCredential(credential, options);
  if (serviceAccount === null) {
    headers["x-goog-api-key"] = credential;
    return headers;
  }
  const token = await resolveServiceAccountToken(
    credential,
    serviceAccount,
    cacheRef,
    transport,
    options,
  );
  headers.authorization = `Bearer ${token}`;
  return headers;
}

/** 拉取 Google Gemini / Vertex AI 可用模型列表。 */
export async function listGoogleModels(input: {
  baseUrl: string;
  credential: string | undefined;
  cacheRef: { current: GoogleOAuthTokenCache | undefined };
  transport: Pick<GoogleGeminiTransport, "request">;
  timeoutMs: number;
  headerTimeoutMs?: number;
  maxRawResponseBytes?: number;
  allowCustomTokenUri?: boolean;
  signal?: AbortSignal;
}): Promise<string[]> {
  const presets = vertexModelPresets("google-gemini", input.baseUrl);
  if (presets) return [...presets];
  const headers = await buildGoogleHeaders(
    input.credential,
    "application/json",
    input.cacheRef,
    input.transport,
    {
      timeoutMs: input.timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.allowCustomTokenUri === undefined
        ? {}
        : { allowCustomTokenUri: input.allowCustomTokenUri }),
    },
  );
  const cleanBase = input.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${cleanBase}/models`);
  const models = new Set<string>();
  const tokens = new Set<string>();
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  for (;;) {
    let response: Response;
    try {
      response = await input.transport.request(url.href, { method: "GET", headers }, {
        signal,
        timeoutMs: input.timeoutMs,
      });
    } catch (error) {
      if (error instanceof ModelRequestFailedError && isVertexPublisherBaseUrl(cleanBase)) {
        const status = isPlainRecord(error.details) ? error.details.status : undefined;
        if (status === 404 || (status === 401 && !headers.authorization)) {
          throw new ModelRequestFailedError(
            `此 Vertex AI 地址未开放模型目录（HTTP ${String(status)}），使用官方 Vertex AI Express 地址可选择预置，也可直接手填模型名称`,
            error.details,
          );
        }
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new ModelListIncompatibleError("INVALID_JSON");
    }
    for (const name of parseGoogleModelsList(parsed)) models.add(name);
    const next = isPlainRecord(parsed) ? parsed.nextPageToken : undefined;
    if (next === undefined || next === "") return [...models];
    if (typeof next !== "string" || tokens.has(next)) throw new ModelListIncompatibleError("INVALID_PAGE_TOKEN");
    tokens.add(next);
    url.searchParams.set("pageToken", next);
  }
}

/** 执行 Google Gemini / Vertex AI 原生 SSE 流式生成，并输出标准 `ModelEvent`。 */
export async function* streamGoogleGemini(input: {
  baseUrl: string;
  provider?: ModelProvider;
  credential: string | undefined;
  cacheRef: { current: GoogleOAuthTokenCache | undefined };
  request: ModelRequest;
  transport: GoogleGeminiTransport;
  serializedBody: string;
  headerTimeoutMs?: number;
  maxRawResponseBytes?: number;
  allowCustomTokenUri?: boolean;
}): AsyncGenerator<ModelEvent> {
  const { request, transport } = input;
  const headers = await buildGoogleHeaders(
    input.credential,
    "text/event-stream",
    input.cacheRef,
    transport,
    {
      ...(input.headerTimeoutMs === undefined
        ? {}
        : { timeoutMs: input.headerTimeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(input.allowCustomTokenUri === undefined
        ? {}
        : { allowCustomTokenUri: input.allowCustomTokenUri }),
    },
  );
  const response = await transport.request(
    buildGeminiStreamUrl(input.baseUrl, request.modelName),
    {
      method: "POST",
      headers,
      body: input.serializedBody,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    },
    {
      ...(input.headerTimeoutMs === undefined
        ? {}
        : { timeoutMs: input.headerTimeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    },
  );
  request.onAccepted?.();

  const accumulatedParts: Record<string, unknown>[] = [];
  const toolCalls: Array<{ callId: string; name: string; arguments: unknown }> = [];
  const rawResponse: unknown[] = [];
  const maxRawResponseBytes =
    input.maxRawResponseBytes ?? DEFAULT_MAX_RAW_RESPONSE_BYTES;
  let rawResponseBytes = 0;
  let rawResponseTruncated = false;
  const pushRawResponse = (item: unknown, rawByteLength: number): void => {
    if (rawResponseTruncated) {
      return;
    }
    if (rawResponseBytes + rawByteLength > maxRawResponseBytes) {
      rawResponseTruncated = true;
      return;
    }
    rawResponseBytes += rawByteLength;
    rawResponse.push(item);
  };
  let rawFinishReason: string | null = null;
  let promptBlockReason: string | null = null;
  let inputTokens: number | undefined;
  let cachedTokens: number | undefined;
  let outputTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let visibleOutputTokens: number | undefined;
  const buildGeminiUsage = (): ModelUsage | null => {
    if (
      inputTokens === undefined &&
      cachedTokens === undefined &&
      outputTokens === undefined
    ) {
      return null;
    }
    const clampedCached =
      cachedTokens !== undefined && inputTokens !== undefined
        ? Math.min(cachedTokens, inputTokens)
        : cachedTokens;
    return {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(clampedCached === undefined ? {} : { cachedTokens: clampedCached }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      ...(visibleOutputTokens === undefined ? {} : { visibleOutputTokens }),
    };
  };

  try {
    for await (const frame of transport.readSse(
      response,
      request.signal === undefined ? undefined : { signal: request.signal },
    )) {
      request.onStreamEvent?.();
      const payload = transport.parseStreamJson(frame.data);
      pushRawResponse(payload, Buffer.byteLength(frame.data, "utf8"));
      if (isPlainRecord(payload.error)) {
        throw new ModelRequestFailedError("模型请求失败", {
          reason: mapGoogleErrorReason(payload.error) ?? "MESSAGE_ERROR",
          ...(isVisionUnsupportedText(frame.data) ? { visionUnsupported: true } : {}),
        });
      }
      const usage = readGeminiUsage(payload.usageMetadata);
      if (usage.inputTokens !== undefined) {
        inputTokens = usage.inputTokens;
      }
      if (usage.cachedTokens !== undefined) {
        cachedTokens = usage.cachedTokens;
      }
      reasoningTokens = usage.reasoningTokens ?? reasoningTokens;
      visibleOutputTokens = usage.visibleOutputTokens ?? visibleOutputTokens;
      if (usage.outputTokens !== undefined) {
        outputTokens = usage.outputTokens;
      }
      if (
        isPlainRecord(payload.promptFeedback) &&
        typeof payload.promptFeedback.blockReason === "string" &&
        payload.promptFeedback.blockReason.length > 0
      ) {
        promptBlockReason = payload.promptFeedback.blockReason;
      }
      const candidates = Array.isArray(payload.candidates)
        ? payload.candidates
        : [];
      const candidate = candidates[0];
      if (!isPlainRecord(candidate)) {
        continue;
      }
      const content = isPlainRecord(candidate.content) ? candidate.content : null;
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      for (const part of parts) {
        if (!isPlainRecord(part)) {
          continue;
        }
        if (isPlainRecord(part.functionCall)) {
          const fc = part.functionCall;
          const name = typeof fc.name === "string" ? fc.name.trim() : "";
          if (name.length === 0) {
            throw new ModelToolArgumentsError("unknown");
          }
          const args = parseGeminiFunctionArgs(name, fc.args);
          const wireId =
            typeof fc.id === "string" && fc.id.length > 0 ? fc.id : undefined;
          const callId = wireId ?? randomUUID();
          toolCalls.push({ callId, name, arguments: args });
          accumulatedParts.push(structuredClone(part));
          continue;
        }
        if (typeof part.text === "string") {
          // 思考链 part (`thought: true`) 不对外吐字，但保留在 continuation 里供后续原样回传。
          if (part.thought !== true && part.text.length > 0) {
            yield { type: "text_delta", text: part.text };
          }
          mergeGeminiTextPart(accumulatedParts, part);
          continue;
        }
        if (typeof part.thoughtSignature === "string") {
          accumulatedParts.push(structuredClone(part));
        }
      }
      if (
        typeof candidate.finishReason === "string" &&
        candidate.finishReason.length > 0
      ) {
        rawFinishReason = candidate.finishReason;
      }
    }

    if (rawFinishReason === null) {
      if (promptBlockReason !== null) {
        throw new ModelRequestFailedError("模型拒绝处理该输入", {
          reason: "content_policy_violation",
        });
      }
      throw new ModelRequestFailedError("模型流提前结束，未收到完整终态", {
        reason: "STREAM_TRUNCATED",
      });
    }
  } catch (error) {
    const partialUsage = buildGeminiUsage();
    if (partialUsage !== null) {
      yield { type: "usage", ...partialUsage };
    }
    throw error;
  }

  for (const call of toolCalls) {
    yield {
      type: "tool_call",
      callId: call.callId,
      name: call.name,
      arguments: call.arguments,
    };
  }
  const finalUsage = buildGeminiUsage();
  if (finalUsage !== null) {
    yield {
      type: "usage",
      ...finalUsage,
    };
  }

  const normalized = normalizeGeminiFinishReason(rawFinishReason);
  const continuation: ModelContinuation | undefined =
    accumulatedParts.length === 0
      ? undefined
      : {
          protocol: "google-gemini",
          ...(input.provider === undefined ? {} : { provider: input.provider }),
          modelName: request.modelName,
          baseUrl: input.baseUrl,
          items: accumulatedParts,
        };

  yield {
    type: "completed",
    stopReason: normalized.stopReason,
    ...(normalized.incomplete ? { incomplete: true } : {}),
    rawResponse:
      rawResponse.length === 0 && !rawResponseTruncated
        ? undefined
        : rawResponseTruncated
          ? [...rawResponse, { _truncated: true, maxBytes: maxRawResponseBytes }]
          : rawResponse,
    ...(continuation === undefined ? {} : { continuation }),
  };
}

/** Vertex 使用服务配置的安全阈值，工程调用和对话调用保持同一口径。 */
export function vertexSafetySettings(level: VertexSafetyLevel) {
  const thresholds = { high: "BLOCK_LOW_AND_ABOVE", default: "HARM_BLOCK_THRESHOLD_UNSPECIFIED", off: "OFF" };
  return ["HARM_CATEGORY_HATE_SPEECH", "HARM_CATEGORY_HARASSMENT",
    "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT"].map(category => ({ category, threshold: thresholds[level] }));
}

/** 构造 Google Gemini `generateContent` 请求体。 */
export function buildGeminiGenerateBody(
  request: ModelRequest,
  modelName: string,
  baseUrl: string,
  continuationItems: GoogleGeminiTransport["continuationItems"],
  vertexSafety?: VertexSafetyLevel,
): Record<string, unknown> {
  const generationConfig = {
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
    ...geminiSamplingFields(modelName, request.sampling),
  };
  return {
    ...(vertexSafety === undefined ? {} : { safetySettings: vertexSafetySettings(vertexSafety) }),
    ...(request.system.length > 0
      ? { systemInstruction: { parts: [{ text: request.system }] } }
      : {}),
    contents: toGoogleGeminiContents(
      request.messages,
      modelName,
      baseUrl,
      continuationItems,
      request.turnContext ?? "",
    ),
    ...(request.tools.length === 0
      ? {}
      : {
          tools: [
            {
              functionDeclarations: request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parametersJsonSchema: tool.inputSchema,
              })),
            },
          ],
        }),
    ...(Object.keys(generationConfig).length === 0 ? {} : { generationConfig }),
  };
}

function findGeminiTurnContextInsertIndex(
  messages: readonly ModelMessage[],
): number {
  const candidates = [
    messages.findIndex(
      (message) =>
        message.role === "user" &&
        (message.source?.currentUserRequest === true || message.source?.currentAppRequest === true),
    ),
    messages.findIndex(
      (message) => message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0,
    ),
    messages.findIndex((message) => message.source?.ephemeralEvidence === true),
  ].filter((index) => index >= 0);
  return candidates.length === 0 ? messages.length : Math.min(...candidates);
}

function toGoogleGeminiContents(
  messages: readonly ModelMessage[],
  modelName: string,
  baseUrl: string,
  continuationItems: GoogleGeminiTransport["continuationItems"],
  turnContext = "",
): Array<{ role: "user" | "model"; parts: unknown[] }> {
  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  // 记录每个内部 callId 对应的工具名和上游是否真正下发了 functionCall.id，
  // 避免向严格校验 schema 的 Vertex v1 回传伪造 id 触发 400 错误。
  const callMeta = new Map<string, { name: string; wireId?: string }>();
  const trimmedTurn = turnContext.trim();
  const turnInsertAt = trimmedTurn.length > 0 ? findGeminiTurnContextInsertIndex(messages) : -1;

  const hasFunctionResponsePart = (parts: readonly unknown[]): boolean =>
    parts.some((part) => isPlainRecord(part) && "functionResponse" in part);

  const pushParts = (role: "user" | "model", parts: readonly unknown[]) => {
    if (parts.length === 0) {
      return;
    }
    const last = contents[contents.length - 1];
    // Vertex / Gemini 要求 functionResponse 单独成轮；不可把后续 inlineData / user text 并入同一 Content.parts。
    if (
      last?.role === role &&
      !(role === "user" && hasFunctionResponsePart(last.parts) && !hasFunctionResponsePart(parts)) &&
      !(role === "user" && !hasFunctionResponsePart(last.parts) && hasFunctionResponsePart(parts))
    ) {
      last.parts.push(...parts);
      return;
    }
    contents.push({ role, parts: [...parts] });
  };

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex]!;
    if (trimmedTurn.length > 0 && msgIndex === turnInsertAt) {
      pushParts("user", [{ text: `[系统本轮上下文（非用户发言）]\n${trimmedTurn}` }]);
    }
    if (message.role === "user") {
      const parts: Record<string, unknown>[] = [];
      for (const image of message.images ?? []) {
        parts.push({
          inlineData: {
            mimeType: image.mediaType,
            data: image.dataBase64,
          },
        });
      }
      parts.push({ text: message.content });
      pushParts("user", parts);
      continue;
    }
    if (message.role === "assistant") {
      const replay = continuationItems(
        message,
        "google-gemini",
        modelName,
        baseUrl,
      );
      const calls = message.toolCalls ?? [];
      const wireFunctionCalls =
        replay === null
          ? []
          : replay
              .map((part) => (isPlainRecord(part.functionCall) ? part.functionCall : null))
              .filter((fc): fc is Record<string, unknown> => fc !== null);

      calls.forEach((call, index) => {
        const wireFc = wireFunctionCalls[index];
        const wireId =
          wireFc !== undefined &&
          typeof wireFc.id === "string" &&
          wireFc.id.length > 0
            ? wireFc.id
            : undefined;
        callMeta.set(call.callId, {
          name: call.name,
          ...(wireId === undefined ? {} : { wireId }),
        });
      });

      if (replay !== null && replay.length > 0) {
        pushParts("model", replay);
        continue;
      }
      const fallbackParts: unknown[] = [];
      if (message.content.length > 0 || calls.length === 0) {
        fallbackParts.push({ text: message.content });
      }
      for (const call of calls) {
        fallbackParts.push({
          functionCall: {
            name: call.name,
            args: toolArgsObject(call.arguments),
          },
        });
      }
      pushParts("model", fallbackParts);
      continue;
    }

    const meta = callMeta.get(message.toolCallId);
    const toolName = meta?.name ?? message.toolName;
    if (typeof toolName !== "string" || toolName.length === 0) {
      throw new ModelRequestFailedError("工具结果缺少工具名称，无法发送给 Gemini", {
        reason: "MISSING_TOOL_NAME",
      });
    }
    pushParts("user", [
      {
        functionResponse: {
          name: toolName,
          ...(meta?.wireId === undefined ? {} : { id: meta.wireId }),
          response: wrapGeminiToolResponse(message.content),
        },
      },
    ]);
  }
  if (trimmedTurn.length > 0 && turnInsertAt >= messages.length) {
    pushParts("user", [{ text: `[系统本轮上下文（非用户发言）]\n${trimmedTurn}` }]);
  }
  // 自主活动没有用户发言。延续首轮的应用触发标记，避免把历史助手文字当成本轮预填回复。
  if (contents[0]?.role === "model") {
    contents.unshift({ role: "user", parts: [{ text: APPLICATION_TRIGGER_INPUT }] });
  }
  if (contents.length === 0 || contents.at(-1)?.role === "model") {
    pushParts("user", [{ text: APPLICATION_TRIGGER_INPUT }]);
  }
  return contents;
}

function mergeGeminiTextPart(
  parts: Record<string, unknown>[],
  incoming: Record<string, unknown>,
): void {
  const isThought = incoming.thought === true;
  const previous = parts[parts.length - 1];
  const incomingSignature =
    typeof incoming.thoughtSignature === "string"
      ? incoming.thoughtSignature
      : undefined;
  const canMerge =
    previous !== undefined &&
    typeof previous.text === "string" &&
    Boolean(previous.thought) === isThought &&
    previous.thoughtSignature === undefined &&
    hasOnlyTextPartKeys(previous) &&
    hasOnlyTextPartKeys(incoming);

  if (canMerge) {
    previous.text = `${previous.text}${String(incoming.text)}`;
    if (incomingSignature !== undefined) {
      previous.thoughtSignature = incomingSignature;
    }
    return;
  }
  parts.push(structuredClone(incoming));
}

function hasOnlyTextPartKeys(part: Record<string, unknown>): boolean {
  for (const key of Object.keys(part)) {
    if (key !== "text" && key !== "thought" && key !== "thoughtSignature") {
      return false;
    }
  }
  return true;
}

function parseGeminiFunctionArgs(
  name: string,
  rawArgs: unknown,
): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) {
    return {};
  }
  if (!isPlainRecord(rawArgs)) {
    throw new ModelToolArgumentsError(name);
  }
  return rawArgs;
}

function toolArgsObject(args: unknown): Record<string, unknown> {
  if (isPlainRecord(args)) {
    return args;
  }
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (isPlainRecord(parsed)) {
        return parsed;
      }
    } catch {
      // ignore invalid JSON fallback
    }
  }
  return {};
}

function wrapGeminiToolResponse(content: string): Record<string, unknown> {
  if (content.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (isPlainRecord(parsed)) {
        return parsed;
      }
    } catch {
      // fall back to string wrapper
    }
  }
  return { output: content };
}

export function readGeminiUsage(raw: unknown): ModelUsage {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const inputTokens =
    typeof raw.promptTokenCount === "number" &&
    Number.isFinite(raw.promptTokenCount) &&
    raw.promptTokenCount >= 0
      ? raw.promptTokenCount
      : undefined;
  const rawCached =
    typeof raw.cachedContentTokenCount === "number" &&
    Number.isFinite(raw.cachedContentTokenCount) &&
    raw.cachedContentTokenCount >= 0
      ? raw.cachedContentTokenCount
      : undefined;
  const cachedTokens =
    rawCached !== undefined && inputTokens !== undefined
      ? Math.min(rawCached, inputTokens)
      : rawCached;
  const candidatesTokens =
    typeof raw.candidatesTokenCount === "number" &&
    Number.isFinite(raw.candidatesTokenCount) &&
    raw.candidatesTokenCount >= 0
      ? raw.candidatesTokenCount
      : undefined;
  const thoughtsTokens =
    typeof raw.thoughtsTokenCount === "number" &&
    Number.isFinite(raw.thoughtsTokenCount) &&
    raw.thoughtsTokenCount >= 0
      ? raw.thoughtsTokenCount
      : undefined;
  const outputTokens =
    candidatesTokens !== undefined || thoughtsTokens !== undefined
      ? (candidatesTokens ?? 0) + (thoughtsTokens ?? 0)
      : undefined;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedTokens === undefined ? {} : { cachedTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(thoughtsTokens === undefined ? {} : { reasoningTokens: thoughtsTokens }),
    ...(candidatesTokens === undefined ? {} : { visibleOutputTokens: candidatesTokens }),
  };
}

function normalizeGeminiFinishReason(rawFinishReason: string): {
  stopReason: string;
  incomplete: boolean;
} {
  if (rawFinishReason === "STOP") {
    return { stopReason: "stop", incomplete: false };
  }
  if (rawFinishReason === "MAX_TOKENS") {
    return { stopReason: "max_tokens", incomplete: true };
  }
  return {
    stopReason: rawFinishReason.toLowerCase(),
    incomplete: true,
  };
}

function parseServiceAccountCredential(
  credential: string,
  options?: { allowCustomTokenUri?: boolean },
): GoogleServiceAccount | null {
  const trimmed = credential.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.type !== "service_account") {
    return null;
  }
  const clientEmail =
    typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
  const privateKey =
    typeof parsed.private_key === "string" ? parsed.private_key : "";
  const tokenUriRaw =
    typeof parsed.token_uri === "string" && parsed.token_uri.trim().length > 0
      ? parsed.token_uri.trim()
      : DEFAULT_GOOGLE_OAUTH_TOKEN_URI;
  if (clientEmail.length === 0 || privateKey.length === 0) {
    throw new ModelRequestFailedError("Google 服务账号凭据缺少必需字段", {
      reason: "invalid_api_key",
    });
  }
  let parsedTokenUrl: URL;
  try {
    parsedTokenUrl = new URL(tokenUriRaw);
  } catch {
    throw new ModelRequestFailedError("Google 服务账号 token_uri 无效", {
      reason: "invalid_api_key",
    });
  }
  // 凭据（用户名/密码）永远不能出现在 token_uri 中。
  if (parsedTokenUrl.username.length > 0 || parsedTokenUrl.password.length > 0) {
    throw new ModelRequestFailedError("Google 服务账号 token_uri 无效", {
      reason: "invalid_api_key",
    });
  }
  const tokenHost = parsedTokenUrl.hostname.toLowerCase();
  const isLoopbackHost =
    tokenHost === "127.0.0.1" ||
    tokenHost === "localhost" ||
    tokenHost === "::1" ||
    tokenHost === "[::1]";
  const isTrustedHost = TRUSTED_GOOGLE_OAUTH_HOSTS.has(tokenHost);
  if (options?.allowCustomTokenUri === true) {
    // 仅测试场景：允许 http/https 指向 loopback mock OAuth 服务或官方地址。
    if (
      (parsedTokenUrl.protocol !== "https:" && parsedTokenUrl.protocol !== "http:") ||
      (!isLoopbackHost && !isTrustedHost)
    ) {
      throw new ModelRequestFailedError(
        "Google 服务账号 token_uri 仅允许官方 HTTPS Google OAuth 地址",
        { reason: "invalid_api_key" },
      );
    }
  } else if (
    parsedTokenUrl.protocol !== "https:" ||
    parsedTokenUrl.port !== "" ||
    !isTrustedHost
  ) {
    // 默认严格限制：必须是官方 HTTPS 主机且不允许自定义端口，防止 SSRF。
    throw new ModelRequestFailedError(
      "Google 服务账号 token_uri 仅允许官方 HTTPS Google OAuth 地址",
      { reason: "invalid_api_key" },
    );
  }
  return { clientEmail, privateKey, tokenUri: parsedTokenUrl.toString() };
}

async function resolveServiceAccountToken(
  rawCredential: string,
  account: GoogleServiceAccount,
  cacheRef: { current: GoogleOAuthTokenCache | undefined },
  transport: Pick<GoogleGeminiTransport, "request">,
  options: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const keyHash = createHash("sha256").update(rawCredential).digest("hex");
  const nowMs = Date.now();
  if (
    cacheRef.current !== undefined &&
    cacheRef.current.keyHash === keyHash &&
    nowMs < cacheRef.current.expiresAtMs
  ) {
    return cacheRef.current.accessToken;
  }

  const assertion = signServiceAccountJwt(account, Math.floor(nowMs / 1000));
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const response = await transport.request(
    account.tokenUri,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    },
    options,
  );
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ModelRequestFailedError("Google OAuth2 令牌响应不是有效 JSON", {
      reason: "authentication_error",
    });
  }
  if (
    !isPlainRecord(payload) ||
    typeof payload.access_token !== "string" ||
    payload.access_token.length === 0
  ) {
    throw new ModelRequestFailedError("Google OAuth2 令牌响应缺少 access_token", {
      reason: "authentication_error",
    });
  }
  const expiresInSec =
    typeof payload.expires_in === "number" && payload.expires_in > 0
      ? payload.expires_in
      : 3600;
  cacheRef.current = {
    keyHash,
    accessToken: payload.access_token,
    expiresAtMs:
      Date.now() + Math.max(0, expiresInSec * 1000 - TOKEN_REFRESH_SKEW_MS),
  };
  return payload.access_token;
}

function signServiceAccountJwt(
  account: GoogleServiceAccount,
  issuedAtSec: number,
): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: account.clientEmail,
      scope: DEFAULT_CLOUD_PLATFORM_SCOPE,
      aud: account.tokenUri,
      iat: issuedAtSec,
      exp: issuedAtSec + 3600,
    }),
  );
  const signingInput = `${header}.${claim}`;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(account.privateKey);
    return `${signingInput}.${signature.toString("base64url")}`;
  } catch {
    throw new ModelRequestFailedError("Google 服务账号私钥签名失败", {
      reason: "invalid_api_key",
    });
  }
}

function base64Url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
