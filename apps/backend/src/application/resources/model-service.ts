import type { OutboundNetwork } from "../../model/outbound-network.js";
import { queueUsage } from "../../storage/core/pending-usage.js";
import { randomInt, createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import {
  AppError,
  InvalidResourceConfigError,
  ModelRequestFailedError,
  ResourceCredentialStaleError,
  ResourceKindMismatchError,
} from "../../domain/errors.js";
import {
  isIncompleteCompletion,
  isVisionUnsupportedError,
} from "../../domain/model.js";
import { modelConfigSchema } from "../../domain/resource.js";
import { referenceSalt } from "./credential-resolver.js";
import { canonicalModel, autoVertexConnection, vertexModelPresets } from "../../domain/model-providers.js";
import { VertexEndpointNotFound } from "../../model/google-gemini.js";
import type {
  ModelEvent,
  ModelListResult,
  ModelServiceConfig,
  ModelServiceProbe,
  ModelServiceTest,
  ModelTestResult,
  ModelUsage,
  ModelVisionSupport,
} from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import type { AppStore, ModelTestCallRecord } from "../../storage/core/app-store.js";
import type { CredentialResolver } from "./credential-resolver.js";

export interface ModelServiceOptions {
  outbound?: OutboundNetwork | undefined;
  now?: () => Date;
  credentialResolver?: CredentialResolver;
  /** 主动连接测试的等待上限；超时按可追溯的失败记录。 */
  testTimeoutMs?: number;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
}

export interface ModelTestSummary {
  replyComplete?: boolean;
  ok: boolean;
  status: "succeeded" | "failed";
  modelName: string;
  protocol: ModelServiceConfig["protocol"];
  errorCode: string | null;
  finishedAt: string;
  elapsedMs: number;
  /** 自动探测到的识图能力；未探测或配置已变更时可能缺失。 */
  vision?: ModelVisionSupport;
  /** 当前配置或密钥与这次测试不一致时为 true，界面应提示重新测试。 */
  stale: boolean;
}

// 连接测试的内部输出预算；避免思考模型把 16 token 全部用在思考上而无正文。
const CONNECTION_TEST_MAX_OUTPUT_TOKENS = 1024;
const DEFAULT_TEST_TIMEOUT_MS = 60_000;

/** 从六种颜色随机抽取四条色带，避免只回答固定词就被记为支持识图。 */
const PROBE_COLORS = ["red", "green", "blue", "yellow", "magenta", "cyan"] as const;

export class ModelService {
  private readonly outbound: OutboundNetwork | undefined;
  private readonly now: () => Date;
  private readonly credentials: CredentialResolver | null;
  private readonly testTimeoutMs: number;
  private readonly onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;

  constructor(
    private readonly appStore: AppStore,
    private readonly appRoot: string,
    options: ModelServiceOptions = {},
  ) {
    this.outbound = options.outbound;
    this.now = options.now ?? (() => new Date());
    this.credentials = options.credentialResolver ?? null;
    this.testTimeoutMs = options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    this.onModelCallFinished = options.onModelCallFinished;
  }

  async listModels(
    config: ModelServiceProbe,
    options: { signal?: AbortSignal } = {},
  ): Promise<ModelListResult> {
    const presets = vertexModelPresets(config.protocol, config.baseUrl);
    if (presets) return { models: [...presets], source: "preset" };
    const { credential } = this.probeSnapshot(config);
    return this.directory(config, credential, options.signal);
  }

  private async directory(config: ModelServiceProbe, credential: string | undefined, signal?: AbortSignal): Promise<ModelListResult> {
    const adapter = new HttpModelAdapter(config, credential, {outbound: this.outbound});
    const models = await adapter.listModels(signal);
    const capabilities = Object.fromEntries(adapter.capabilities);
    const serialized = JSON.stringify(capabilities);
    this.appStore.cacheCatalog(catalogKey(config, credential), serialized);
    return { models, ...(adapter.capabilities.size ? { capabilities } : {}) };
  }

  async test(config: ModelServiceTest): Promise<ModelTestResult> {
    const { salt, createAdapter } = this.testSnapshot(config, () => this.probeSnapshot(config));
    return this.runTest({
      config,
      model: config.model,
      createAdapter,
      resourceId: null,
      salt,
    });
  }

  /** 按已保存资源列模型：使用该资源的配置和统一凭据解析。 */
  async listModelsForResource(
    resourceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ModelListResult> {
    const { config } = this.requireModelResource(resourceId);
    const presets = vertexModelPresets(config.protocol, config.baseUrl);
    if (presets) return { models: [...presets], source: "preset" };
    const { credential } = this.savedSnapshot(resourceId, config);
    return this.directory(config, credential, options.signal);
  }

  /** 按已保存资源测试连接：记录归属该资源，并带上当前配置指纹。 */
  async testForResource(
    resourceId: string,
    model: string,
  ): Promise<ModelTestResult> {
    const { config } = this.requireModelResource(resourceId);
    const { salt, createAdapter } = this.testSnapshot(config, () => this.savedSnapshot(resourceId, config));
    return this.runTest({
      config,
      model,
      createAdapter,
      resourceId,
      salt,
    });
  }

  /** 资源详情里的最近一次测试摘要；没有记录时返回 null。 */
  latestTestSummary(
    resourceId: string,
    config: ModelServiceConfig,
  ): ModelTestSummary | null {
    const record = this.appStore.latestModelTestCall(resourceId, config.modelName && canonicalModel(config.protocol, config.modelName));
    if (record === null) {
      return null;
    }
    return summarizeModelTest(
      record,
      config,
      this.saltForSaved(resourceId, config),
    );
  }

  private async runTest(input: {
    config: ModelServiceProbe;
    model: string;
    createAdapter: (baseUrl: string) => HttpModelAdapter;
    resourceId: string | null;
    salt: string;
  }): Promise<ModelTestResult> {
    const startedAt = this.now();
    const startedMs = startedAt.getTime();
    let status: "succeeded" | "failed" = "failed";
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    let usage: ModelUsage | null = null;
    let visionSupport: ModelVisionSupport = "unknown";
    const palette = PROBE_COLORS.map((_, index) => index);
    const colors = Array.from({ length: 4 }, () => palette.splice(randomInt(palette.length), 1)[0]!);
    let replyComplete = false;
    let firstTextMs: number | undefined, thoughtStart: number | undefined, httpStatus: number | undefined;
    const testTimeout = AbortSignal.timeout(this.testTimeoutMs);
    const automatic = autoVertexConnection(input.config);
    let baseUrl = input.config.baseUrl;
    const probe = async (withVisionImage: boolean) => {
      usage = null;
      const adapter = input.createAdapter(baseUrl);
      let reply = "";
      let sawOutput = false;
      let completed = false;
      let incomplete = false;
      for await (const event of adapter.stream({
        modelName: input.model,
        system: withVisionImage ? "Name the four image colors from left to right. Use only four space-separated words from red, green, blue, yellow, magenta, cyan." : "Reply with the single word pong.",
        messages: [
          {
            role: "user",
            content: "ping",
            ...(withVisionImage
              ? {
                  images: [
                    { mediaType: "image/png", dataBase64: createProbePngBase64(128, 64, colors) },
                  ],
                }
              : {}),
          },
        ],
        tools: [],
        maxOutputTokens: CONNECTION_TEST_MAX_OUTPUT_TOKENS,
        signal: testTimeout,
        onReasoning: () => { thoughtStart ??= this.now().getTime() - startedMs; },
      })) {
        if (
          (event.type === "text_delta" && event.text.length > 0) ||
          event.type === "tool_call"
        ) {
          sawOutput = true;
        }
        if (event.type === "text_delta" && event.text) firstTextMs ??= this.now().getTime() - startedMs;
        if (event.type === "text_delta" && reply.length < 64) reply += event.text.slice(0, 64 - reply.length);
        if (event.type === "usage") {
          usage = mergeModelUsage(usage, event);
        }
        if (event.type === "completed") {
          completed = true;
          incomplete = isIncompleteCompletion(event);
          break;
        }
      }
      if (!completed) {
        throw new ModelRequestFailedError("模型连接测试未收到完整终态", {
          reason: "STREAM_TRUNCATED",
        });
      }
      if (!sawOutput && (!incomplete || automatic)) {
        throw new ModelRequestFailedError("模型连接测试未收到有效输出", {
          reason: "EMPTY_RESPONSE",
        });
      }
      replyComplete = !incomplete && sawOutput;
      return replyComplete && reply.trim().toLowerCase().replace(/[.!。]$/, "").split(/[,，\s]+/).join(" ") === colors.map(i => PROBE_COLORS[i]).join(" ");
    };
    const probeWithVisionFallback = async (): Promise<ModelVisionSupport> => {
      try {
        return await probe(true) ? "supported" : "unknown";
      } catch (error) {
        if (error instanceof VertexEndpointNotFound || !isVisionUnsupportedError(error)) {
          throw error;
        }
        // 上游明确拒收图片输入：立即退回纯文本连通测试，测通后标记为不支持识图。
        await probe(false);
        return "unsupported";
      }
    };
    try {
      try {
        visionSupport = await probeWithVisionFallback();
      } catch (error) {
        if (!automatic || !(error instanceof VertexEndpointNotFound)) throw error;
        if (!error.globalBase) throw new ModelRequestFailedError("Express 返回 404，无法识别项目。请在高级设置中选择 global 并填写 Google Cloud 项目 ID 或编号。");
        baseUrl = error.globalBase;
        visionSupport = await probeWithVisionFallback();
      }
      status = "succeeded";
    } catch (error) {
      if (error instanceof AppError) httpStatus = (error.details as { status?: number } | undefined)?.status;
      if (testTimeout.aborted) {
        errorCode = "MODEL_REQUEST_TIMEOUT";
        errorMessage = `模型连接测试超过 ${this.testTimeoutMs}ms 未完成`;
      } else {
        errorCode =
          error instanceof AppError ? error.code : "MODEL_REQUEST_FAILED";
        errorMessage =
          error instanceof Error ? error.message : "模型请求失败";
      }
    }
    const usageJson = usage === null ? null : JSON.stringify(usage);
    const finishedAt = this.now();
    const fingerprint = fingerprintOf(input.config, input.salt);
    const { testCallId, testEvent } = this.appStore.db.transaction(() => {
      const id = this.appStore.saveModelTestCall({
        resourceId: input.resourceId,
        modelName: canonicalModel(input.config.protocol, input.model),
        protocol: input.config.protocol,
        status,
        errorCode,
        configFingerprint: fingerprint,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        usageJson,
      });
      if (status === "succeeded") {
        this.appStore.saveModelTestCapabilities(id, fingerprint, visionSupport, replyComplete);
      }
      if (automatic && status === "succeeded") this.appStore.saveVertexTestRoute(id, vertexRouteFingerprint(input.config, input.salt), baseUrl);
      const event: TokenUsageCallEvent = {
        sourceCallId: `test:${id}`,
        roleId: null,
        resourceId: input.resourceId,
        provider: input.config.provider ?? null,
        modelName: input.model,
        protocol: input.config.protocol,
        category: "connection_test",
        diagnostics: {
          elapsedMs: finishedAt.getTime() - startedMs,
          ...(firstTextMs === undefined ? {} : { firstTextMs }),
          ...(thoughtStart === undefined ? {} : { reasoningMs: Math.max(0, (firstTextMs ?? finishedAt.getTime() - startedMs) - thoughtStart) }),
          ...(errorCode && { failure: httpStatus ? "HTTP_" + httpStatus : errorCode, rateLimited: httpStatus === 429 }),
        },
        status,
        occurredAt: finishedAt.toISOString(),
        usage,
      };
      queueUsage(this.appStore.db, event);
      return { testCallId: id, testEvent: event };
    })();
    this.onModelCallFinished?.(testEvent);
    if (status === "succeeded") {
      return {
        ok: true,
        replyComplete,
        elapsedMs: finishedAt.getTime() - startedMs,
        fingerprint,
        vision: visionSupport,
        ...(automatic ? { vertexRegion: baseUrl === input.config.baseUrl ? "Express" : "global" } : {}),
        testCallId,
      };
    }
    return {
      ok: false,
      elapsedMs: finishedAt.getTime() - startedMs,
      fingerprint,
      testCallId,
      error: {
        code: errorCode ?? "MODEL_REQUEST_FAILED",
        message: errorMessage ?? "模型请求失败",
      },
    };
  }

  /**
   * 候选配置的适配器。带 `resourceId` 且未另填密钥时以已保存资源为基准
   * 解析密钥；协议与 origin 不一致时拒绝复用（268 §2）。
   */
  private testSnapshot(config: ModelServiceProbe, resolve: () => { credential: string | undefined; salt: string }) {
    try {
      const { salt, credential } = resolve();
      return { salt, createAdapter: (baseUrl: string) => new HttpModelAdapter({ ...config, baseUrl }, credential, {outbound: this.outbound}) };
    } catch (error) {
      return { salt: "unavailable", createAdapter: () => { throw error; } };
    }
  }

  private probeSnapshot(config: ModelServiceProbe) {
    if (config.resourceId !== undefined && config.secret === undefined) {
      const { config: saved } = this.requireModelResource(config.resourceId);
      const from = modelServiceIdentity(saved);
      const to = modelServiceIdentity(config);
      if (from !== to) {
        throw new ResourceCredentialStaleError({ from, to });
      }
      return this.savedSnapshot(config.resourceId, saved);
    }
    const credential = config.secret ?? resolveCredential(this.appRoot, config.credentialRef);
    return { credential, salt: probeSalt(config, credential) };
  }

  private savedSnapshot(resourceId: string, config: ModelServiceConfig) {
    if (!this.credentials) {
      const credential = resolveCredential(this.appRoot, config.credentialRef);
      return { credential, salt: referenceSalt(config.credentialRef, credential) };
    }
    const state = this.credentials.inspect(resourceId, config.credentialRef);
    return {
      credential: this.credentials.valueOfState(resourceId, state),
      salt: this.credentials.fingerprintSalt(resourceId, config.credentialRef, state),
    };
  }

  private saltForSaved(
    resourceId: string,
    config: ModelServiceConfig,
  ): string {
    if (this.credentials === null) {
      try { return this.savedSnapshot(resourceId, config).salt; } catch { return "unavailable"; }
    }
    return this.credentials.fingerprintSalt(
      resourceId,
      config.credentialRef,
    );
  }

  private requireModelResource(resourceId: string): {
    config: ModelServiceConfig;
  } {
    const resource = this.appStore.getResource(resourceId);
    if (resource.kind !== "model") {
      throw new ResourceKindMismatchError(
        "model_probe",
        "model",
        resource.kind,
      );
    }
    const parsed = modelConfigSchema.safeParse(resource.config);
    if (!parsed.success) {
      throw new InvalidResourceConfigError(
        "model",
        parsed.error.issues.map((issue) => ({
          path: issue.path.map(String).join("."),
          message: issue.message,
        })),
      );
    }
    return { config: parsed.data };
  }
}

/** 同一服务商、协议和 origin 内可复用凭据，路径可调。 */
export function modelServiceIdentity(config: Record<string, unknown>): string {
  const baseUrl = String(config.baseUrl ?? "");
  const adapter = [config.provider, config.protocol].filter(Boolean).join(" ");
  try {
    return `${adapter} ${new URL(baseUrl).origin}`;
  } catch {
    return `${adapter} ${baseUrl}`;
  }
}

export function probeSalt(config: ModelServiceProbe, credential?: string): string {
  if (config.secret !== undefined) {
    return `probe-secret:${createHash("sha256").update(config.secret).digest("hex").slice(0, 16)}`;
  }
  return config.credentialRef === undefined
    ? "probe-none"
    : referenceSalt(config.credentialRef, credential);
}

export function fingerprintOf(
  config: ModelServiceConfig,
  salt: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        protocol: config.protocol,
        provider: config.provider,
        baseUrl: config.baseUrl,
        vertexSafety: config.vertexSafety === "default" ? undefined : config.vertexSafety,
        vertexRouting: config.vertexRouting,
        salt,
      }),
    )
    .digest("hex")
    .slice(0, 32);
}

export function catalogKey(config: ModelServiceConfig, credential?: string): string {
  return fingerprintOf({ ...config, vertexSafety: undefined }, referenceSalt("catalog", credential));
}

export function vertexRouteFingerprint(config: ModelServiceConfig, salt: string): string {
  return fingerprintOf({ ...config, vertexSafety: undefined }, salt);
}

/** 把测试记录转换成资源视图里的摘要，并按当前配置判断是否过期。 */
export function summarizeModelTest(
  record: ModelTestCallRecord,
  config: ModelServiceConfig,
  salt: string,
): ModelTestSummary {
  const sameModel = !config.modelName || canonicalModel(config.protocol, record.modelName) === canonicalModel(config.protocol, config.modelName);
  const stale = !sameModel || record.configFingerprint !== fingerprintOf(config, salt);
  return {
    ok: record.status === "succeeded",
    status: record.status,
    ...(!stale && record.replyComplete !== undefined ? { replyComplete: record.replyComplete } : {}),
    modelName: record.modelName,
    protocol: record.protocol,
    errorCode: record.errorCode,
    finishedAt: record.finishedAt,
    elapsedMs: Math.max(
      0,
      Date.parse(record.finishedAt) - Date.parse(record.startedAt),
    ),
    ...(!stale && sameModel && record.status === "succeeded" && record.visionSupport
      ? { vision: record.visionSupport }
      : {}),
    stale,
  };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function createProbePngBase64(width: number, height: number, colors: number[]): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height, 0);
  for (let y = 0; y < height; y += 1) {
    const offset = y * rowBytes;
    raw[offset] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const color = colors[Math.floor(x * colors.length / width)]!;
      const mask = [1, 2, 4, 3, 5, 6][color]!;
      for (let i = 0; i < 3; i++) raw[offset + 1 + x * 3 + i] = mask & (1 << i) ? 255 : 0;
    }
  }
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

export type { ModelEvent };
