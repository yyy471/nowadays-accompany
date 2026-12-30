import type { AgentSceneOutputContext } from "../../domain/conversation.js";
import type { ModelRequest, ModelUsage } from "../../domain/model.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import { serializeModelRequest } from "../../model/protocol-serializers.js";
import { ModelCallStore } from "../../storage/conversation/model-call-store.js";
import { SceneExtractionStore, type SceneExtractionJob } from "../../storage/conversation/scene-extraction-store.js";
import { collectModelText, withModelClaim } from "../resources/auxiliary-model.js";
import type { ModelBindingResolver, SceneExtractionBinding } from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { RoleAccess } from "../role/role-access.js";
import { estimateWireRequestTokens, getTokenEstimationMeta } from "./context-budget.js";
import { DeferredSceneExtraction, matchesPublishedReply, ownsExtraction, SCENE_EXTRACTION_CONCURRENCY } from "./deferred-scene-extraction.js";
import {
  buildSceneExtractionPrompt, extractionSourcePlan, planSourceWindows, SOURCE_WINDOW, type ExtractionSourcePlan,
  parseSceneExtraction,
  type ExtractionMetrics,
  type SceneExtractionInput,
  type SceneExtractionResult,
} from "./roleplay/scene-extraction/index.js";
import type { ChatModelPortFactory } from "./turn-model.js";

export const DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS = 7_000;

/** 显式宿主实验独立于桌面保存的授权，角色卡、预设和对话都不能开启此试验。 */
export interface SceneExtractionOptions {
  readonly mode: AgentSceneOutputContext["mode"];
  readonly roleIds: readonly string[];
  readonly resourceId: string;
  readonly modelName: string;
  readonly timeoutMs?: number;
}

interface SceneExtractionDeps {
  savedBinding?(roleId: string): SceneExtractionBinding | null;
  roleAccess: Pick<RoleAccess, "withStore">;
  bindings: Pick<ModelBindingResolver, "resolveSceneExtraction">;
  modelFactory: ChatModelPortFactory;
  checkCredential(binding: SceneExtractionBinding): void;
  canStart(roleId: string): boolean;
  isUnderMaintenance: ((resourceId: string) => boolean) | null;
  claimModelCall(roleId: string, resourceId: string): ModelCallClaim;
  now(): Date;
  onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;
  onIdle?(roleId: string, executionId: string | null): void;
  onSettled?(roleId: string, windowId: string): void;
  onSceneUpdated?(roleId: string, windowId: string, version: number, updatedKeys: string[]): void;
}

export interface RoleSceneExtraction {
  current?(): boolean;
  readonly mode: SceneExtractionOptions["mode"];
  readonly bindingKey: string;
  extract(executionId: string, input: SceneExtractionInput, signal: AbortSignal): Promise<SceneExtractionResult>;
}

const rejected = (code: string, diagnosticReason?: string): SceneExtractionResult => ({
  patch: null,
  rejected: [code],
  ...(diagnosticReason && diagnosticReason !== code ? { diagnosticReason } : {}),
});

/** 只在本地调整原文窗口。每次都按真实协议复算，所有候选都超预算才拒绝，不试发。 */
function requestFor(
  { config, modelName, resourceId }: SceneExtractionBinding,
  input: SceneExtractionInput,
  signal: AbortSignal,
): { request: ModelRequest; plan: ExtractionSourcePlan; reason?: undefined } | { request: null; reason: string } {
  const initial = extractionSourcePlan(input);
  if (!initial) {
    const reason = input.userLines.length > 32
      ? "SCENE_EXTRACTION_INPUT_TOO_LONG"
      : "SCENE_EXTRACTION_INPUT_UNAVAILABLE";
    return { request: null, reason };
  }
  const maxOutputTokens = Math.min(1024, config.maxOutputTokens ?? Infinity,
    Math.floor((config.maxOutputChars ?? Infinity) / 4));
  if (maxOutputTokens < 64) return { request: null, reason: "SCENE_EXTRACTION_BUDGET_EXCEEDED" };
  const { maxErrorRatio } = getTokenEstimationMeta(config.protocol, modelName, config.provider);
  const limits = initial.clipped ? [SOURCE_WINDOW, 6144, 4096, 2048, 1024] : [SOURCE_WINDOW];
  for (const limit of limits) {
    const plan = limit === SOURCE_WINDOW ? initial : planSourceWindows(initial.sources, limit);
    if (!plan.windows.some(w => w.source === "R1")) continue;
    const prompt = buildSceneExtractionPrompt(input, plan)!;
    const request: ModelRequest = {
      modelName, resourceId, system: prompt.system, tools: [], signal, maxOutputTokens,
      messages: [{ role: "user", content: prompt.user }],
      sampling: { reasoningEffort: "off" },
    };
    const wire = serializeModelRequest(config.protocol, config.baseUrl, request, config.provider, config.vertexSafety);
    const tokens = estimateWireRequestTokens(wire, config.protocol, modelName, config.provider);
    if (wire.length <= Math.min(64_000, (config.maxInputChars ?? Infinity) - maxOutputTokens * 4) &&
        tokens * (1 + maxErrorRatio) <= Math.min(16_000, config.maxInputTokens ?? Infinity,
          (config.contextWindowTokens ?? Infinity) - maxOutputTokens)) return { request, plan };
  }
  return { request: null, reason: "SCENE_EXTRACTION_BUDGET_EXCEEDED" };
}

async function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener("abort", cancel!); }
}

/** 所有模式共用模型占用、超时和计量。仅后台模式在正文提交后从持久队列取材。 */
export class SceneExtractionService {
  private readonly options: SceneExtractionOptions | null;
  get hostExperiment() { return this.options !== null; }
  private get mode() { return this.options?.mode ?? "assisted"; }
  private get background() { return this.mode === "deferred" || this.mode === "assisted_once"; }
  private readonly shutdown = new AbortController();
  private readonly worker: DeferredSceneExtraction;
  private readonly pending = new Map<string, {
    windowId?: string;
    stop: AbortController;
    work: Promise<SceneExtractionResult>;
  }>();

  constructor(options: SceneExtractionOptions | null, private readonly deps: SceneExtractionDeps) {
    this.options = options && { ...options, roleIds: Array.isArray(options.roleIds) ? [...options.roleIds] : [] };
    this.worker = new DeferredSceneExtraction({
      ...deps,
      signal: this.shutdown.signal,
      enabled: roleId => this.background && !!this.options?.roleIds.includes(roleId),
      bindingKey: roleId => this.forRole(roleId)?.bindingKey,
      extract: (job, input) => this.extract(job.roleId, job.executionId, job.bindingKey,
        input, this.shutdown.signal, job),
      transport: roleId => this.pending.get(roleId)?.work,
    });
  }

  /** 新轮冻结前同步撤销旧单次任务的写权。真实传输结束前不释放并发槽。 */
  beforeTurn(roleId: string, windowId: string) {
    if (this.mode !== "assisted_once") return;
    const expired = this.deps.roleAccess.withStore(roleId, ({ business }) =>
      new SceneExtractionStore(business.db, roleId).expireOnce(this.deps.now().toISOString(), windowId));
    if (!expired.length) return;
    const pending = this.pending.get(roleId);
    if (pending?.windowId === windowId) pending.stop.abort();
    this.deps.onSettled?.(roleId, windowId);
  }

  schedule(roleId: string): void {
    this.worker.schedule(roleId);
  }

  recoverRole(roleId: string): void {
    this.worker.recoverRole(roleId);
  }

  isBusy(roleId: string): boolean {
    return this.pending.has(roleId) || this.worker.isBusy(roleId);
  }

  cancelRole(roleId: string): void {
    this.pending.get(roleId)?.stop.abort();
    if (this.background) this.worker.cancelRole(roleId);
  }

  forRole(roleId: string): RoleSceneExtraction | null {
    try {
      const binding = this.resolve(roleId);
      if (!binding) return null;
      const { bindingKey } = binding;
      return {
        mode: this.mode, bindingKey,
        ...(!this.hostExperiment && { current: () => {
          try { return this.deps.savedBinding?.(roleId)?.bindingKey === bindingKey; }
          catch { return false; }
        } }),
        extract: (executionId, input, signal) => this.extract(roleId, executionId, bindingKey, input, signal),
      };
    } catch {
      // 不存在、已停用或凭据不可取时，正文沿用原内联协议。
      return null;
    }
  }

  private resolve(roleId: string, dispatch = false): SceneExtractionBinding | null {
    const mode = this.mode;
    if (this.shutdown.signal.aborted || (mode !== "shadow" && mode !== "assisted" && !this.background) ||
        ((dispatch || !this.background) &&
          (this.pending.has(roleId) || this.pending.size >= SCENE_EXTRACTION_CONCURRENCY)) ||
        !this.deps.canStart(roleId)) return null;
    let binding: SceneExtractionBinding | null;
    if (this.options) {
      const { roleIds, resourceId, modelName } = this.options;
      if (!roleIds.includes(roleId) || !resourceId.trim() || !modelName.trim() ||
          this.deps.isUnderMaintenance?.(resourceId)) return null;
      binding = this.deps.bindings.resolveSceneExtraction(resourceId, modelName.trim(), this.background);
    } else {
      binding = this.deps.savedBinding?.(roleId) ?? null;
      if (!binding || this.deps.isUnderMaintenance?.(binding.resourceId)) return null;
    }
    this.deps.checkCredential(binding);
    return binding;
  }

  private async extract(roleId: string, executionId: string, bindingKey: string,
    input: SceneExtractionInput, parent: AbortSignal, job?: SceneExtractionJob): Promise<SceneExtractionResult> {
    if (parent.aborted) return rejected("SCENE_EXTRACTION_CANCELLED");
    // 后台模式允许下一轮在前一轮提取期间继续规划，但公开路由不能用任意正文发起调用。
    if (this.background !== !!job || (job && job.strategy !== this.mode)) return rejected("SCENE_EXTRACTION_UNAVAILABLE");
    const stop = new AbortController();
    const timeout = new AbortController();
    const signal = AbortSignal.any([parent, stop.signal, timeout.signal, this.shutdown.signal]);
    const ms = this.options?.timeoutMs ?? DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS;
    const timer = setTimeout(() => timeout.abort(),
      Number.isFinite(ms) ? Math.min(30_000, Math.max(1, ms)) : DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS);
    const abortCode = () => timeout.signal.aborted ? "SCENE_EXTRACTION_TIMEOUT" : "SCENE_EXTRACTION_CANCELLED";
    try {
      const binding = this.resolve(roleId, true);
      if (!binding || binding.bindingKey !== bindingKey) return rejected("SCENE_EXTRACTION_UNAVAILABLE");
      const prepared = requestFor(binding, input, signal);
      if (!prepared.request) return rejected("SCENE_EXTRACTION_INPUT_UNAVAILABLE", prepared.reason);
      const request = prepared.request;
      const work = withModelClaim(
        this.deps.claimModelCall(roleId, binding.resourceId),
        () => new Error("SCENE_EXTRACTION_UNAVAILABLE"),
        () => this.run(roleId, executionId, binding, input, request, prepared.plan, abortCode, job),
      ).finally(() => {
        this.pending.delete(roleId);
        if (!job) this.deps.onIdle?.(roleId, executionId);
      });
      this.pending.set(roleId, { stop, work, ...(job && { windowId: job.windowId }) });
      // 即使适配器忽略取消，前台也按时交付。维护和删除仍等真实流收尾、计量再释放。
      return await untilAbort(work, signal);
    } catch {
      return rejected(signal.aborted ? abortCode() : "SCENE_EXTRACTION_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(roleId: string, executionId: string, binding: SceneExtractionBinding,
    input: SceneExtractionInput, request: ModelRequest, plan: ExtractionSourcePlan, abortCode: () => string,
    job?: SceneExtractionJob): Promise<SceneExtractionResult> {
    const { resourceId, modelName, config } = binding;
    const model = this.deps.modelFactory(binding);
    const started = this.deps.now();
    const startMs = performance.now();
    const metrics: ExtractionMetrics = { candidateCount: 0, appliedFields: [], rejectedByField: {} };
    const modelCallId = this.deps.roleAccess.withStore(roleId, ({ business }) => {
      const execution = business.getExecution(roleId, executionId);
      if (execution.triggerType !== "user_message" || execution.status !== (job ? "completed" : "running") ||
          !execution.windowId || request.signal?.aborted) return null;
      if (job) {
        const queue = new SceneExtractionStore(business.db, roleId);
        if (job.windowId !== execution.windowId || job.executionId !== executionId ||
            job.roleId !== roleId || job.bindingKey !== binding.bindingKey ||
            !ownsExtraction(queue.get(job.messageId), job) || !matchesPublishedReply(queue, job, input.reply)) return null;
      }
      return new ModelCallStore(business.db, roleId).startModelCall({
        executionId, resourceId, modelName, protocol: config.protocol,
        purpose: "user_chat", callKind: "other", counted: false, now: started.toISOString(),
      });
    });
    if (!modelCallId) return rejected("SCENE_EXTRACTION_UNAVAILABLE");

    let usage: ModelUsage | null = null;
    let errorCode: string | null = null;
    let result: SceneExtractionResult;
    const incomplete = new Error("SCENE_EXTRACTION_INCOMPLETE");
    const unexpectedTool = new Error("SCENE_EXTRACTION_TOOL_REJECTED");
    try {
      const text = await untilAbort(collectModelText(model, request, {
        incomplete: () => incomplete,
        unexpectedTool: () => unexpectedTool,
        onUsage: value => { usage = value; },
      }), this.shutdown.signal);
      request.signal?.throwIfAborted();
      result = parseSceneExtraction(input, text, metrics, plan);
      if (result.rejected.length && !metrics.rejectedByField.response) {
        const rejectedFields = (Object.keys(metrics.rejectedByField) as typeof metrics.appliedFields)
          .filter(field => !metrics.appliedFields.includes(field));
        result = { ...result, rejectedFields };
      }
      if (!result.patch && result.rejected.length) errorCode = "SCENE_EXTRACTION_INVALID";
    } catch (error) {
      errorCode = request.signal?.aborted ? abortCode() :
        error === incomplete ? incomplete.message :
        error === unexpectedTool ? unexpectedTool.message : "SCENE_EXTRACTION_FAILED";
      result = rejected(errorCode);
      metrics.rejectedByField = { response: 1 };
      metrics.appliedFields = [];
    }
    const status = errorCode === null ? "succeeded" : "failed";
    const finished = this.deps.now();
    const occurredAt = finished.toISOString();
    const elapsedMs = Math.round(performance.now() - startMs);
    const rejectedByCode: Record<string, number> = {};
    for (const code of result.rejected) rejectedByCode[code] = (rejectedByCode[code] ?? 0) + 1;
    try {
      this.deps.roleAccess.withStore(roleId, ({ business }) =>
        new ModelCallStore(business.db, roleId).finishModelCall({
          modelCallId, status, errorCode, usage, now: occurredAt,
          // 仅存用途和结果计数。原话、提示词、推理内容和候选都不再复制到用途记录。
          rawResponse: { purpose: "scene_extraction", mode: this.mode, hasPatch: result.patch !== null,
            candidateCount: metrics.candidateCount, acceptedCount: metrics.appliedFields.length,
            rejectedCount: result.rejected.length, rejectedByCode, rejectedByField: metrics.rejectedByField,
            appliedFields: [...new Set(metrics.appliedFields)], elapsedMs },
        }));
    } finally {
      this.deps.onModelCallFinished?.({
        sourceCallId: `role:${roleId}:${modelCallId}`, roleId, resourceId, modelName,
        protocol: config.protocol, provider: config.provider ?? null,
        category: "dialogue", status, occurredAt, usage,
        diagnostics: { elapsedMs,
          ...(errorCode ? { failure: errorCode } : {}) },
      });
    }
    return result;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    const streams = [...this.pending.values()].map(entry => entry.work);
    await Promise.allSettled([this.worker.close(), ...streams]);
  }
}
