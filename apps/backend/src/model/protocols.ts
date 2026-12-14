import { providerHeaders, providerPath } from "../domain/model-providers.js";
import { catalogCapabilities, type ModelCapabilities } from "../domain/model-capabilities.js";
import { boundedBody, catalogBody, retryDelay } from "./response-body.js";
import {
  ModelListIncompatibleError,
  ModelRedirectBlockedError,
  ModelRequestFailedError,
  ModelRequestTimeoutError,
} from "../domain/errors.js";
import {
  isVisionUnsupportedText,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
  type ModelServiceConfig,
} from "../domain/model.js";
import { streamAnthropic } from "./anthropic-stream.js";
import {
  listGoogleModels,
  mapGoogleErrorReason,
  streamGoogleGemini,
  vertexGlobalProbeBase,
  VertexEndpointNotFound,
  type GoogleGeminiTransport,
  type GoogleOAuthTokenCache,
} from "./google-gemini.js";
import { streamOpenAiChat } from "./openai-chat-stream.js";
import { streamOpenAiResponses } from "./openai-responses-stream.js";
import {
  continuationItems,
  endpoint,
  serializeModelRequest,
} from "./protocol-serializers.js";
import {
  fallbackOutboundNetwork,
  type OutboundNetwork,
  type OutboundRoute,
} from "./outbound-network.js";
import { outboundFetch } from "./outbound-fetch.js";
import {
  DEFAULT_MAX_RAW_RESPONSE_BYTES,
  isRecord,
  normalizeUsage,
  parseStreamJson,
  RawResponseCollector,
  readSse,
  safeNetworkCauseCode,
} from "./sse-reader.js";
import type { StreamTransportContext } from "./stream-transport.js";

export { serializeModelRequest, continuationItems };
export { DEFAULT_MAX_RAW_RESPONSE_BYTES, RawResponseCollector, normalizeUsage };

const DEFAULT_LIST_TIMEOUT_MS = 20_000;

/** 流式请求从建立连接到收到响应头的等待上限。 */
export const DEFAULT_STREAM_HEADER_TIMEOUT_MS = 90_000;
/** 流式请求相邻 SSE 数据块之间的空闲上限（不含已到达字节的读取时间）。 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

export interface HttpModelAdapterOptions {
  /** 列表等短请求的等待上限；流式请求沿用调用方提供的信号。 */
  listTimeoutMs?: number;
  /** 流式请求等待响应头的上限。 */
  streamHeaderTimeoutMs?: number;
  /** 流式请求相邻数据块的空闲上限。 */
  streamIdleTimeoutMs?: number;
  /** 流式请求保留的原始响应字节上限。 */
  maxRawResponseBytes?: number;
  /** 仅测试使用：允许服务账号 token_uri 指向本地 mock OAuth 服务。 */
  allowCustomGoogleTokenUri?: boolean;
  /** 出站网络策略；独立使用时默认直连，连接上限仍为 30 秒。 */
  outbound?: OutboundNetwork | undefined;
}

export class HttpModelAdapter implements ModelPort {
  private readonly listTimeoutMs: number;
  private readonly streamHeaderTimeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly maxRawResponseBytes: number;
  private readonly allowCustomGoogleTokenUri: boolean;
  private readonly outbound: OutboundNetwork;
  private readonly googleTokenCache: { current: GoogleOAuthTokenCache | undefined } = {
    current: undefined,
  };

  constructor(
    private readonly config: ModelServiceConfig,
    private readonly credential: string | undefined,
    options: HttpModelAdapterOptions = {},
  ) {
    this.listTimeoutMs = options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
    this.streamHeaderTimeoutMs =
      options.streamHeaderTimeoutMs ?? DEFAULT_STREAM_HEADER_TIMEOUT_MS;
    this.streamIdleTimeoutMs =
      options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this.maxRawResponseBytes =
      options.maxRawResponseBytes ?? DEFAULT_MAX_RAW_RESPONSE_BYTES;
    this.allowCustomGoogleTokenUri = options.allowCustomGoogleTokenUri ?? false;
    this.outbound = options.outbound ?? fallbackOutboundNetwork();
  }

  readonly capabilities = new Map<string, ModelCapabilities>();

  async listModels(signal?: AbortSignal): Promise<string[]> {
    this.capabilities.clear();
    const remember = (id: string, item: Record<string, unknown>) => {
      const meta = catalogCapabilities(item, this.config.provider);
      if (Object.keys(meta).length) this.capabilities.set(id, meta);
    };
    if (this.config.protocol === "google-gemini") {
      return listGoogleModels({
        remember,
        baseUrl: this.config.baseUrl,
        credential: this.credential,
        cacheRef: this.googleTokenCache,
        transport: this.googleTransport(),
        timeoutMs: this.listTimeoutMs,
        headerTimeoutMs: this.streamHeaderTimeoutMs,
        maxRawResponseBytes: this.maxRawResponseBytes,
        allowCustomTokenUri: this.allowCustomGoogleTokenUri,
        ...(signal === undefined ? {} : { signal }),
      });
    }
    const { provider } = this.config;
    const headers = this.baseHeaders("application/json");
    const url = new URL(endpoint(this.config.baseUrl, providerPath(provider, "models", this.config.baseUrl, !!this.credential)));
    const models = new Set<string>(), cursors = new Set<string>();
    let count = 0;
    const timeout = AbortSignal.timeout(this.listTimeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    for (;;) {
      const response = await this.request(url.href, { method: "GET", headers }, { timeoutMs: this.listTimeoutMs, signal: deadline });
      const parsed = await catalogBody(response, deadline, this.listTimeoutMs);
      if (!isRecord(parsed) || Array.isArray(parsed)) throw new ModelListIncompatibleError("NOT_OBJECT");
      const data = provider === "xai" ? parsed.models : parsed.data;
      if (!Array.isArray(data)) throw new ModelListIncompatibleError(provider === "xai" ? "MODELS_NOT_ARRAY" : "DATA_NOT_ARRAY");
      count += data.length;
      if (count > 50000) throw new ModelListIncompatibleError("TOO_MANY_MODELS");
      for (const item of data) {
        if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) throw new ModelListIncompatibleError("ITEMS_WITHOUT_ID");
        if (provider === "mimo" && /-(asr|tts)(?:-|$)/i.test(item.id)) continue;
        models.add(item.id);
        remember(item.id, item);
        if (provider === "xai" && Array.isArray(item.aliases)) {
          for (const alias of item.aliases) if (typeof alias === "string" && alias.trim()) {
            models.add(alias);
            remember(alias, item);
          }
        }
      }
      if (this.config.protocol !== "anthropic-messages" || parsed.has_more !== true) break;
      const cursor = parsed.last_id;
      if (typeof cursor !== "string" || !cursor || cursors.has(cursor) || cursors.size >= 99) throw new ModelListIncompatibleError("INVALID_PAGE_TOKEN");
      cursors.add(cursor);
      url.searchParams.set("after_id", cursor);
    }
    const ids = [...models];
    // Ollama 的兼容目录常常只有名称。本机标准路径才补查元数据，代理前缀和远端不旁路。
    if (provider === "ollama" && url.pathname === "/v1/models" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      const detail = new URL("/api/show", url);
      const budget = AbortSignal.any([deadline, AbortSignal.timeout(3000)]);
      const pending = ids.filter(id => !this.capabilities.has(id)).slice(0, 16);
      const worker = async () => {
        while (pending.length && !budget.aborted) {
          const model = pending.shift()!;
          try {
            const response = await this.request(detail.href, { method: "POST", headers, body: JSON.stringify({ model }) },
              { signal: budget, timeoutMs: this.listTimeoutMs });
            const row = await catalogBody(response, budget, this.listTimeoutMs);
            if (isRecord(row)) remember(model, row);
          } catch {
            // 旧版本可仅使用兼容目录。单个模型详情缺失不影响其他模型。
            signal?.throwIfAborted();
          }
        }
      };
      await Promise.all([worker(), worker()]);
      signal?.throwIfAborted();
    }
    return ids;
  }

  stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    if (this.config.protocol === "openai-chat") {
      return streamOpenAiChat(request, this.streamContext(request.onOutboundRoute));
    }
    if (this.config.protocol === "openai-responses") {
      return streamOpenAiResponses(request, this.streamContext(request.onOutboundRoute));
    }
    if (this.config.protocol === "google-gemini") {
      return streamGoogleGemini({
        baseUrl: this.config.baseUrl,
        ...(this.config.provider === undefined ? {} : { provider: this.config.provider }),
        credential: this.credential,
        cacheRef: this.googleTokenCache,
        request,
        transport: this.googleTransport(request.onOutboundRoute),
        serializedBody: serializeModelRequest("google-gemini", this.config.baseUrl, request, this.config.provider, this.config.vertexSafety),
        headerTimeoutMs: this.streamHeaderTimeoutMs,
        maxRawResponseBytes: this.maxRawResponseBytes,
        allowCustomTokenUri: this.allowCustomGoogleTokenUri,
      });
    }
    return streamAnthropic(request, this.streamContext(request.onOutboundRoute));
  }

  private streamContext(onOutboundRoute?: ModelRequest["onOutboundRoute"]): StreamTransportContext {
    return {
      config: this.config,
      streamHeaderTimeoutMs: this.streamHeaderTimeoutMs,
      streamIdleTimeoutMs: this.streamIdleTimeoutMs,
      maxRawResponseBytes: this.maxRawResponseBytes,
      baseHeaders: (accept) => this.baseHeaders(accept),
      request: (url, init, options) => this.request(url, init, options, onOutboundRoute),
    };
  }

  private googleTransport(onOutboundRoute?: ModelRequest["onOutboundRoute"]): GoogleGeminiTransport {
    return {
      request: (url, init, options) => this.request(url, init, options, onOutboundRoute),
      readSse: (response, options) =>
        readSse(response, undefined, {
          idleTimeoutMs: this.streamIdleTimeoutMs,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        }),
      parseStreamJson,
      continuationItems: (message, protocol, model, base) => continuationItems(message, protocol, model, base, this.config.provider),
    };
  }

  private baseHeaders(accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept,
    };
    return Object.assign(headers, providerHeaders(this.config.provider, this.credential, this.config.protocol));
  }

  private async request(
    url: string,
    init: RequestInit,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
    onOutboundRoute?: ModelRequest["onOutboundRoute"],
  ): Promise<Response> {
    // 这里是“响应头/首字节”超时：一旦 fetch 解析出响应头就立即清除计时器，
    // 否则长时间持续输出的流会被总时长上限误杀。
    const timeoutMs = options.timeoutMs;
    const headerController =
      timeoutMs === undefined ? undefined : new AbortController();
    let headerTimedOut = false;
    const headerTimer =
      timeoutMs === undefined || headerController === undefined
        ? undefined
        : setTimeout(() => {
            headerTimedOut = true;
            headerController.abort(
              new ModelRequestTimeoutError(timeoutMs, "headers"),
            );
          }, timeoutMs);
    headerTimer?.unref?.();
    const signals = [init.signal, options.signal, headerController?.signal].filter(
      (candidate): candidate is AbortSignal => candidate !== null && candidate !== undefined,
    );
    const signal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);
    let response: Response;
    let routeDetail: Record<string, string> = {};
    try {
      // 先算路由再发请求：失败时 catch 才能记下当时走的是直连还是代理。
      // 出站统一走唯一入口：连接阶段 30 秒上限由分派器保证
      //（undici 缺省 10 秒会把握手慢但可用的链路直接判死）。
      const route = await this.outbound.routeFor(url);
      routeDetail = outboundRouteDetail(route);
      onOutboundRoute?.({ route: route.kind, routeSource: route.kind === "proxy" ? route.source : route.reason });
      response = await outboundFetch(
        url,
        {
          ...init,
          // 带凭据的请求不跟随重定向，避免密钥被带到未预期的地址。
          redirect: "manual",
          ...(signal === undefined ? {} : { signal }),
        },
        this.outbound,
      );
    } catch (error) {
      if (headerTimedOut || (options.signal?.aborted && options.signal.reason?.name === "TimeoutError")) {
        throw new ModelRequestTimeoutError(timeoutMs ?? 0, "headers");
      }
      if (
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        throw new ModelRequestFailedError("模型请求已取消", {
          reason: "ABORTED",
          phase: "headers",
          ...routeDetail,
        });
      }
      const causeCode = safeNetworkCauseCode(error);
      throw new ModelRequestFailedError("模型服务不可达", {
        reason: error instanceof Error ? error.name : "NETWORK_ERROR",
        phase: "headers",
        ...(causeCode === undefined ? {} : { causeCode }),
        ...routeDetail,
      });
    } finally {
      if (headerTimer !== undefined) {
        clearTimeout(headerTimer);
      }
    }
    if (response.status >= 300 && response.status < 400) {
      throw new ModelRedirectBlockedError(response.status);
    }
    if (!response.ok) {
      const errorTimeout = Math.min(timeoutMs ?? 10_000, 10_000);
      const limit = AbortSignal.timeout(errorTimeout);
      const body = await boundedBody(response, 64 * 1024, signal ? AbortSignal.any([signal, limit]) : limit, errorTimeout)
        .then(bytes => bytes.toString("utf8"), error => {
          if (error instanceof ModelRequestTimeoutError) throw error;
          return "";
        });
      const retryAfterMs = retryDelay(response.headers.get("retry-after"));
      if (response.status === 404 && this.config.protocol === "google-gemini" && init.method === "POST" &&
          /^https:\/\/aiplatform\.googleapis\.com\/v1(?:beta1)?\/publishers\/google\/models\//.test(url)) {
        throw new VertexEndpointNotFound(vertexGlobalProbeBase(url, body));
      }
      const visionUnsupported =
        (response.status === 400 || response.status === 415 || response.status === 422) &&
        isVisionUnsupportedText(body);
      throw new ModelRequestFailedError(
        `模型服务返回 HTTP ${response.status}`,
        {
          status: response.status,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          reason: safeUpstreamReason(response.status, body),
          phase: "headers",
          ...(visionUnsupported ? { visionUnsupported: true } : {}),
        },
      );
    }
    return response;
  }
}

/**
 * 出站路由的安全诊断投影：只保留“直连/代理”与档位来源，
 * 绝不把代理地址、凭据或目标 URL 写进持久事件。
 */
function outboundRouteDetail(route: OutboundRoute): Record<string, string> {
  return route.kind === "proxy"
    ? { route: "proxy", routeSource: route.source }
    : { route: "direct", routeSource: route.reason };
}

const SAFE_UPSTREAM_REASONS = new Set([
  "api_error",
  "authentication_error",
  "content_policy_violation",
  "context_length_exceeded",
  "insufficient_quota",
  "invalid_api_key",
  "invalid_request_error",
  "not_found_error",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "server_error",
  "timeout",
]);

function safeUpstreamReason(status: number, body: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return `http_${status}`;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return `http_${status}`;
  }
  const error = (value as { error?: unknown }).error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) {
    return `http_${status}`;
  }
  const googleReason = mapGoogleErrorReason(error);
  if (googleReason !== null) {
    return googleReason;
  }
  for (const candidate of [
    (error as { code?: unknown }).code,
    (error as { type?: unknown }).type,
  ]) {
    if (
      typeof candidate === "string" &&
      SAFE_UPSTREAM_REASONS.has(candidate)
    ) {
      return candidate;
    }
  }
  return `http_${status}`;
}
