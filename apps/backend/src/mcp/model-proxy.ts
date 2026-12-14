import type { OutboundNetwork } from "../model/outbound-network.js";
import { chatOutputField, chatUsageOptions, openAiOfficial, providerHeaders, providerPath } from "../domain/model-providers.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { CredentialResolver } from "../application/resources/credential-resolver.js";
import type { TokenUsageService } from "../application/resources/token-usage-service.js";
import type { ResourceService } from "../application/resources/resource-service.js";
import { AppError } from "../domain/errors.js";
import type { ModelServiceConfig } from "../domain/model.js";
import { isVertexPublisherBaseUrl } from "../domain/model-providers.js";
import { modelConfigSchema } from "../domain/resource.js";
import { readJsonBody } from "../infra/http-input.js";
import { buildGeminiStreamUrl, buildGoogleHeaders, normalizeGeminiModelId, vertexSafetySettings, type GoogleOAuthTokenCache } from "../model/google-gemini.js";
import { DEFAULT_STREAM_HEADER_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS } from "../model/protocols.js";
import type { AppStore } from "../storage/core/app-store.js";
import { engineeringRoute } from "./engineering-route.js";
import { restrictCliTools, CliFrames } from "./engineering-wire.js";
import { PiModelReceipt } from "./model-receipt.js";
import {
  DEFAULT_MAX_NON_STREAM_RESPONSE_BYTES,
  fetchWithHeaderTimeout,
  readBoundedResponseBody,
  readChunkWithIdleTimeout,
  releaseReader,
} from "./model-proxy-upstream.js";
import type { LeasedTools, ToolLeaseReader, ToolOperations } from "./engineering-tool-lease.js";

export function piApiFlavor(config: ModelServiceConfig) {
  switch (config.protocol) {
    case "openai-chat": return "openai-completions";
    case "openai-responses": return "openai-responses";
    case "anthropic-messages": return "anthropic-messages";
    case "google-gemini": return config.provider !== "google-ai-studio" && isVertexPublisherBaseUrl(config.baseUrl) ? "google-vertex" : "google-generative-ai";
  }
}

type Binding = { executorId?: string; resourceId: string; modelName: string; config: ModelServiceConfig };
type Flavor = ReturnType<typeof piApiFlavor>;
type JobIdentity = { jobId: string; taskId: string; executorId: string; purpose?: "build" | "review" | "revise" };
type Lease = {
  driver?: "sdk" | "cli"; protocol: ModelServiceConfig["protocol"];
  job?: JobIdentity; modelToken?: string; toolToken?: string; timer?: NodeJS.Timeout; successful?: boolean; pending?: number;
  roleId: string; resourceId: string; modelName: string; flavor: Flavor; autonomous: boolean; expiresAt: number;
  tools?: ToolOperations; onFailure?: (code: string) => void; failed?: boolean; controller: AbortController;
};
const denied = () => new AppError(403, "PI_LEASE_REVOKED", "工程租约或请求目标无效");

/** 工程上游网络边界；默认值与主对话 `HttpModelAdapter` 的流式超时保持一致。 */
export interface PiModelProxyOptions {
  outbound?: OutboundNetwork | undefined;
  /** 上游（含凭据获取）等待响应头的上限。 */
  streamHeaderTimeoutMs?: number;
  /** SSE 分片或非 SSE 正文相邻数据块之间的空闲上限。 */
  streamIdleTimeoutMs?: number;
  /** 非 SSE 成功响应的正文字节上限。 */
  maxResponseBytes?: number;
}

/** 不持有应用容器。每次派发按当前资源和实际模型重验上游。 */
interface EngineeringModelHost {
  parentOpen(roleId: string, taskId: string): boolean;
  verifiedRoute(config: ModelServiceConfig, resourceId: string, model: string): ModelServiceConfig;
  getResource: AppStore["getResource"];
  boundValue: CredentialResolver["boundValue"];
  claimModelCall: ResourceService["claimModelCall"];
  recordCall: TokenUsageService["recordCall"];
}

export class PiModelProxy implements ToolLeaseReader {
  private readonly outbound: OutboundNetwork | undefined;
  private readonly leases = new Map<string, Lease>();
  private readonly googleTokens: { current: GoogleOAuthTokenCache | undefined } = { current: undefined };
  private readonly streamHeaderTimeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(
    private readonly host: EngineeringModelHost,
    private onSourceFailure: (resourceId: string, modelName: string, status?: number, retryAfter?: string | null) => void,
    options: PiModelProxyOptions = {},
  ) {
    this.outbound = options.outbound;
    this.streamHeaderTimeoutMs = options.streamHeaderTimeoutMs ?? DEFAULT_STREAM_HEADER_TIMEOUT_MS;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_NON_STREAM_RESPONSE_BYTES;
  }

  issue(roleId: string, binding: Binding, autonomous: boolean, expiresAt: number, tools?: LeasedTools, onFailure?: (code: string) => void) {
    const token = randomUUID();
    this.leases.set(token, { roleId, resourceId: binding.resourceId, modelName: binding.modelName,
      flavor: piApiFlavor(binding.config), protocol: binding.config.protocol,
      autonomous, expiresAt, controller: new AbortController(), ...(onFailure && { onFailure }),
      ...(tools && { tools: Object.freeze({ taskOpen: tools.taskOpen.bind(tools), handle: tools.handle.bind(tools) }) }) });
    return token;
  }
  issueJob(roleId: string, binding: Binding & { driver: "sdk" | "cli" }, autonomous: boolean, expiresAt: number, tools: LeasedTools | undefined,
    onFailure: ((code: string) => void) | undefined, job: JobIdentity) {
    if ((binding.executorId && binding.executorId !== job.executorId) || !job.jobId || !job.taskId ||
        !job.executorId || !Number.isFinite(expiresAt)) throw denied();
    if (tools && !tools.belongsTo(roleId, job.jobId, job.taskId, autonomous)) throw denied();
    if (!this.host.parentOpen(roleId, job.taskId)) throw denied();
    const lease = this.issue(roleId, binding, autonomous, expiresAt, job.purpose === "review" ? undefined : tools, onFailure);
    const toolLease = randomUUID();
    const state = this.leases.get(lease)!;
    state.modelToken = lease;
    state.driver = binding.driver;
    state.toolToken = toolLease;
    state.job = { ...job };
    state.pending = 0;
    state.timer = setTimeout(() => this.revoke(lease), Math.max(0, expiresAt - Date.now())).unref();
    this.leases.set(toolLease, state);
    return { lease, toolLease, hasSuccessfulCall: () => !!state.successful && !state.failed && state.pending === 0 };
  }
  revoke(token: string) {
    const state = this.leases.get(token);
    if (!state) return;
    clearTimeout(state.timer);
    this.leases.delete(state.modelToken ?? token);
    if (state.toolToken) this.leases.delete(state.toolToken);
    state.controller.abort();
  }
  resolveTool(request: IncomingMessage): ReturnType<ToolLeaseReader["resolveTool"]> {
    const { lease } = this.resolve(request, "authorization", "tool");
    return { tools: lease.tools, signal: lease.controller.signal };
  }
  private checkParent(lease: Lease) {
    if (!lease.job) return;
    try {
      if (this.host.parentOpen(lease.roleId, lease.job.taskId)) return;
    } catch { /* 角色库或原任务不可读时也禁止继续派发。 */ }
    this.revoke(lease.modelToken!);
    throw denied();
  }
  private resolve(request: IncomingMessage, header: "authorization" | "x-api-key" | "x-goog-api-key" = "authorization", scope: "model" | "tool" = "model") {
    for (const alternative of ["authorization", "x-api-key", "x-goog-api-key"]) {
      if (alternative !== header && request.headers[alternative] !== undefined) throw denied();
    }
    if ((request.headersDistinct?.[header]?.length ?? 1) !== 1) throw denied();
    const raw = request.headers[header];
    const token = typeof raw === "string" && (header === "authorization" ? /^Bearer ([\w-]+)$/.exec(raw)?.[1] : raw);
    const lease = token && this.leases.get(token);
    if (token && lease && Date.now() >= lease.expiresAt) { this.revoke(token); throw denied(); }
    if (!token || !lease || !["127.0.0.1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "")) throw denied();
    if (lease.job && token !== (scope === "model" ? lease.modelToken : lease.toolToken)) throw denied();
    this.checkParent(lease);
    return { token, lease };
  }
  release(request: IncomingMessage) { this.revoke(this.resolve(request).token); }

  async forward(request: IncomingMessage, response: ServerResponse, flavor: Flavor, modelAction?: string) {
    const google = flavor === "google-vertex" || flavor === "google-generative-ai";
    const header = google ? "x-goog-api-key" : flavor === "anthropic-messages" ? "x-api-key" : "authorization";
    const { lease } = this.resolve(request, header);
    const query = request.url!.includes("?") ? request.url!.slice(request.url!.indexOf("?")) : "";
    const expectedQuery = google ? "?alt=sse" : flavor === "anthropic-messages" ? "?beta=true" : "";
    const endpoint = flavor === "openai-responses" ? "responses" :
      flavor === "anthropic-messages" ? "v1/messages" : "chat/completions";
    if (flavor !== lease.flavor || query !== expectedQuery ||
        (lease.job && !google && request.url !== "/v1/internal/model-proxy/" + endpoint + expectedQuery) ||
        (google && modelAction !== normalizeGeminiModelId(lease.modelName) + ":streamGenerateContent"))
      throw lease.job ? new AppError(403, "ENGINEERING_ENDPOINT_UNSUPPORTED", "工程端点不受支持") : denied();
    const body = z.record(z.string(), z.unknown()).parse(await readJsonBody(request, 16 * 1024 * 1024));
    this.resolve(request, header);
    if ((!google || body.model !== undefined) && body.model !== lease.modelName)
      throw lease.job ? new AppError(403, "ENGINEERING_MODEL_MISMATCH", "工程型号与授权不一致") : denied();
    if (lease.job && ["models", "provider", "providers", "fallbacks", "route", "base_url", "api_key"]
      .some(key => Object.hasOwn(body, key))) throw new AppError(403, "ENGINEERING_ROUTING_FORBIDDEN", "工程不可指定其他路由");
    if (lease.failed) throw new AppError(409, "PI_UPSTREAM_FAILED", "本次工程的模型调用已失败");

    const { roleId, resourceId, modelName } = lease;
    const claim = this.host.claimModelCall(roleId, resourceId);
    if (!claim.admitted) {
      if (lease.job) lease.failed = true;
      lease.onFailure?.("MODEL_MAINTENANCE");
      throw new AppError(409, "MODEL_MAINTENANCE", "模型维护中");
    }
    try {
      // 领取以后才读取资源和密钥，排除旧地址与新密钥组合，已签任务可继续使用停用的成员。
      const resource = this.host.getResource(resourceId);
      const current = modelConfigSchema.safeParse(resource.config);
      const route = current.success ? (lease.job ? engineeringRoute(current.data, [lease.protocol]) : current.data) : null;
      if (resource.kind !== "model" || !route || piApiFlavor(route) !== flavor) {
        if (lease.job) lease.failed = true;
        lease.onFailure?.("PI_MODEL_CONFIG_CHANGED");
        throw new AppError(409, "PI_MODEL_CONFIG_CHANGED", "工程模型协议已变更");
      }
      const config = this.host.verifiedRoute(route, resourceId, modelName);

      if (lease.job) lease.pending!++;
      try { await this.dispatch(request, response, body, lease, config); }
      finally { if (lease.job) lease.pending!--; }
    } finally { claim.release(); }
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse, body: Record<string, unknown>, lease: Lease, config: ModelServiceConfig) {
    const { roleId, resourceId, modelName } = lease;
    const event = { ...(lease.job && { engineering: lease.job }),
      sourceCallId: (lease.job ? "engineering:" : "pi:") + randomUUID(), roleId, resourceId, modelName, protocol: config.protocol,
      category: lease.autonomous ? "autonomy" as const : "dialogue" as const, occurredAt: new Date().toISOString() };
    const validate = lease.driver === "cli" ? restrictCliTools(lease.protocol, body, lease.job?.purpose === "review") : undefined;
    const startedAt = performance.now();
    const receipt = new PiModelReceipt(config.protocol, validate, config.provider);
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    response.once("close", abort);
    // 仅租约与下游断开参与“取消”判定；首包/空闲超时与体积超限仍按上游失败记账。
    const cancelSignal = AbortSignal.any([lease.controller.signal, disconnect.signal]);
    let status: number | undefined;
    let retryAfter: string | null = null;
    let succeeded = false;
    if (response.destroyed) abort();
    let started = false;
    try {
      const credential = this.host.boundValue(resourceId, config);
      let url: string;
      let headers: Record<string, string> = { "content-type": "application/json" };
      const base = config.baseUrl.replace(/\/+$/, "");
      if (config.protocol === "google-gemini") {
        url = buildGeminiStreamUrl(base, modelName);
        if (lease.flavor === "google-vertex") body.safetySettings = vertexSafetySettings(config.vertexSafety ?? "default");
        headers = await buildGoogleHeaders(credential, "text/event-stream", this.googleTokens, {
          request: (url, init, requestOptions) => fetchWithHeaderTimeout(url, init, {
            outbound: this.outbound,
            timeoutMs: requestOptions?.timeoutMs ?? this.streamHeaderTimeoutMs,
            signal: requestOptions?.signal ?? cancelSignal,
          }),
        }, { signal: cancelSignal, timeoutMs: this.streamHeaderTimeoutMs });
      } else if (config.protocol === "anthropic-messages") {
        url = base + "/messages?beta=true";
        headers["anthropic-version"] = "2023-06-01";
        const beta = request.headers["anthropic-beta"];
        if (typeof beta === "string") headers["anthropic-beta"] = beta;
        if (credential) headers["x-api-key"] = credential;
      } else {
        const chat = config.protocol === "openai-chat";
        url = base + (chat ? providerPath(config.provider, "chat", base) : "/responses");
        Object.assign(headers, providerHeaders(config.provider, credential));
        if (chat && body.stream) {
          delete body.stream_options;
          Object.assign(body, chatUsageOptions(config.provider));
        }
        if (chat && body.max_tokens !== undefined && chatOutputField(base, String(body.model)) === "max_completion_tokens") {
          body.max_completion_tokens ??= body.max_tokens;
          delete body.max_tokens;
        }
        if (!chat && (openAiOfficial(base) || config.provider === "xai")) body.store = false;
      }

      // 读取请求体、解析凭据期间父任务可能已结束，紧邻真正派发再次校验。
      if (cancelSignal.aborted) throw denied();
      this.checkParent(lease);
      this.host.recordCall({ ...event, status: "unknown", usage: null });
      started = true;
      const upstream = await fetchWithHeaderTimeout(url,
        { method: "POST", headers, body: JSON.stringify(body) },
        { outbound: this.outbound, timeoutMs: this.streamHeaderTimeoutMs, signal: cancelSignal });
      if (!upstream.ok || !upstream.body) {
        status = upstream.ok ? 502 : upstream.status;
        retryAfter = upstream.headers.get("retry-after");
        await upstream.body?.cancel();
        throw new Error("PI_UPSTREAM_HTTP");
      }
      const type = upstream.headers.get("content-type") ?? "application/json";
      response.setHeader("Content-Type", type);
      if (type.includes("text/event-stream")) {
        const reader = upstream.body.getReader();
        const frames = validate && new CliFrames();
        try {
          for (;;) {
            const { done, value } = await readChunkWithIdleTimeout(reader, this.streamIdleTimeoutMs);
            const chunks = frames ? frames.push(value ?? new Uint8Array(), done) : done ? [] : [value!];
            for (const bytes of chunks) {
              receipt.push(bytes);
              if (done) receipt.end();
              if (!response.write(bytes)) await once(response, "drain", { signal: cancelSignal });
            }
            if (done) break;
          }
        } finally {
          // 循环若因处理异常中断，先取消上游读取（正常结束已 done，cancel 为空操作），再释放锁。
          void reader.cancel().catch(() => undefined);
          releaseReader(reader);
        }
        receipt.end();
      } else {
        const data = await readBoundedResponseBody(upstream,
          { maxBytes: this.maxResponseBytes, idleTimeoutMs: this.streamIdleTimeoutMs });
        receipt.json(data.toString("utf8"));
        if (!response.write(data)) await once(response, "drain", { signal: cancelSignal });
      }
      if (!receipt.completed || receipt.failed) throw new Error("PI_UPSTREAM_INCOMPLETE");
      succeeded = true;
      lease.successful = true;
      response.end();
    } catch (error) {
      if (lease.job) lease.failed = true;
      if (cancelSignal.aborted || Date.now() >= lease.expiresAt || response.destroyed) throw denied();
      if (error instanceof AppError && error.code === "ENGINEERING_TOOL_FORBIDDEN") {
        lease.onFailure?.(error.code);
        throw error;
      }
      const localCredentialError = error instanceof AppError && error.code === "MODEL_CREDENTIAL_UNAVAILABLE";
      const code = localCredentialError ? error.code :
        status === 429 ? "PI_UPSTREAM_RATE_LIMITED" : "PI_UPSTREAM_FAILED";
      lease.failed = true;
      lease.onFailure?.(code);
      if (!localCredentialError) this.onSourceFailure(resourceId, modelName, status, retryAfter);
      throw new AppError(status && status >= 400 ? status : 502, code, "工程模型请求失败");
    } finally {
      response.off("close", abort);
      if (started) this.host.recordCall({ ...event,
        diagnostics: { elapsedMs: Math.round(performance.now() - startedAt), rateLimited: status === 429,
          ...(!succeeded && { failure: status && status >= 400 ? "HTTP_" + status : "PI_UPSTREAM_FAILED" }) },
        status: succeeded ? "succeeded" :
        lease.job && !status && (receipt.truncated || !receipt.failed) ? "unknown" : "failed", usage: receipt.usage });
    }
  }
}
