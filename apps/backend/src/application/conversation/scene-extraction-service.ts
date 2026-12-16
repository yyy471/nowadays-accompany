import type { ModelRequest, ModelUsage } from "../../domain/model.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import { serializeModelRequest } from "../../model/protocol-serializers.js";
import { ModelCallStore } from "../../storage/conversation/model-call-store.js";
import { collectModelText, withModelClaim } from "../resources/auxiliary-model.js";
import type { ModelBindingResolver, SceneExtractionBinding } from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { RoleAccess } from "../role/role-access.js";
import { estimateWireRequestTokens, getTokenEstimationMeta } from "./context-budget.js";
import {
  buildSceneExtractionPrompt,
  parseSceneExtraction,
  type SceneExtractionInput,
  type SceneExtractionResult,
} from "./roleplay/scene-extraction/index.js";
import type { ChatModelPortFactory } from "./turn-model.js";

export const DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS = 7_000;

/** 只由宿主传入，角色卡、预设、对话和环境变量都不能开启此试验。 */
export interface SceneExtractionOptions {
  readonly mode: "shadow" | "assisted";
  readonly roleIds: readonly string[];
  readonly resourceId: string;
  readonly modelName: string;
  readonly timeoutMs?: number;
}

interface SceneExtractionDeps {
  roleAccess: Pick<RoleAccess, "withStore">;
  bindings: Pick<ModelBindingResolver, "resolveSceneExtraction">;
  modelFactory: ChatModelPortFactory;
  checkCredential(binding: SceneExtractionBinding): void;
  canStart(roleId: string): boolean;
  isUnderMaintenance: ((resourceId: string) => boolean) | null;
  claimModelCall(roleId: string, resourceId: string): ModelCallClaim;
  now(): Date;
  onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;
  onIdle?(roleId: string, executionId: string): void;
}

export interface RoleSceneExtraction {
  readonly mode: SceneExtractionOptions["mode"];
  readonly bindingKey: string;
  extract(executionId: string, input: SceneExtractionInput, signal: AbortSignal): Promise<SceneExtractionResult>;
}

const rejected = (code: string): SceneExtractionResult => ({ patch: null, rejected: [code] });

/** 超预算时保留未知，不裁剪原话，以免截掉否定、假设或证据位置。 */
function requestFor(
  { config, modelName, resourceId }: SceneExtractionBinding,
  input: SceneExtractionInput,
  signal: AbortSignal,
): ModelRequest | null {
  const prompt = buildSceneExtractionPrompt(input);
  if (!prompt) return null;
  const maxOutputTokens = Math.min(1024, config.maxOutputTokens ?? Infinity,
    Math.floor((config.maxOutputChars ?? Infinity) / 4));
  if (maxOutputTokens < 64) return null;
  const request: ModelRequest = {
    modelName, resourceId, system: prompt.system, tools: [], signal, maxOutputTokens,
    messages: [{ role: "user", content: prompt.user }],
    sampling: { reasoningEffort: "off" },
  };
  const wire = serializeModelRequest(config.protocol, config.baseUrl, request, config.provider, config.vertexSafety);
  const { maxErrorRatio } = getTokenEstimationMeta(config.protocol, modelName, config.provider);
  const tokens = estimateWireRequestTokens(wire, config.protocol, modelName, config.provider);
  if (wire.length > Math.min(64_000, (config.maxInputChars ?? Infinity) - maxOutputTokens * 4) ||
      tokens * (1 + maxErrorRatio) > Math.min(16_000, config.maxInputTokens ?? Infinity,
        (config.contextWindowTokens ?? Infinity) - maxOutputTokens)) return null;
  return request;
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

/** 一个应用实例内同角色只发一份，最多两个角色并发。不排队、不重试、不提交场景。 */
export class SceneExtractionService {
  private readonly options: SceneExtractionOptions;
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, {
    stop: AbortController;
    work: Promise<SceneExtractionResult>;
  }>();

  constructor(options: SceneExtractionOptions, private readonly deps: SceneExtractionDeps) {
    this.options = { ...options, roleIds: Array.isArray(options.roleIds) ? [...options.roleIds] : [] };
  }

  isBusy(roleId: string): boolean {
    return this.pending.has(roleId);
  }

  cancelRole(roleId: string): void {
    this.pending.get(roleId)?.stop.abort();
  }

  forRole(roleId: string): RoleSceneExtraction | null {
    try {
      const binding = this.resolve(roleId);
      if (!binding) return null;
      const { bindingKey } = binding;
      return {
        mode: this.options.mode, bindingKey,
        extract: (executionId, input, signal) => this.extract(roleId, executionId, bindingKey, input, signal),
      };
    } catch {
      // 不存在、已停用或凭据不可取时，正文沿用原内联协议。
      return null;
    }
  }

  private resolve(roleId: string): SceneExtractionBinding | null {
    const { mode, roleIds, resourceId, modelName } = this.options;
    if (this.shutdown.signal.aborted || (mode !== "shadow" && mode !== "assisted") ||
        !roleIds.includes(roleId) || !resourceId.trim() || !modelName.trim() ||
        this.pending.has(roleId) || this.pending.size >= 2 || !this.deps.canStart(roleId) ||
        this.deps.isUnderMaintenance?.(resourceId)) return null;
    const binding = this.deps.bindings.resolveSceneExtraction(resourceId, modelName.trim());
    this.deps.checkCredential(binding);
    return binding;
  }

  private async extract(roleId: string, executionId: string, bindingKey: string,
    input: SceneExtractionInput, parent: AbortSignal): Promise<SceneExtractionResult> {
    if (parent.aborted) return rejected("SCENE_EXTRACTION_CANCELLED");
    const stop = new AbortController();
    const timeout = new AbortController();
    const signal = AbortSignal.any([parent, stop.signal, timeout.signal, this.shutdown.signal]);
    const ms = this.options.timeoutMs ?? DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS;
    const timer = setTimeout(() => timeout.abort(),
      Number.isFinite(ms) ? Math.min(30_000, Math.max(1, ms)) : DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS);
    const abortCode = () => timeout.signal.aborted ? "SCENE_EXTRACTION_TIMEOUT" : "SCENE_EXTRACTION_CANCELLED";
    try {
      const binding = this.resolve(roleId);
      if (!binding || binding.bindingKey !== bindingKey) return rejected("SCENE_EXTRACTION_UNAVAILABLE");
      const request = requestFor(binding, input, signal);
      if (!request) return rejected("SCENE_EXTRACTION_INPUT_UNAVAILABLE");
      const work = withModelClaim(
        this.deps.claimModelCall(roleId, binding.resourceId),
        () => new Error("SCENE_EXTRACTION_UNAVAILABLE"),
        () => this.run(roleId, executionId, binding, input, request, abortCode),
      ).finally(() => {
        this.pending.delete(roleId);
        this.deps.onIdle?.(roleId, executionId);
      });
      this.pending.set(roleId, { stop, work });
      // 即使适配器忽略取消，前台也按时交付。维护和删除仍等真实流收尾、计量再释放。
      return await untilAbort(work, signal);
    } catch {
      return rejected(signal.aborted ? abortCode() : "SCENE_EXTRACTION_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(roleId: string, executionId: string, binding: SceneExtractionBinding,
    input: SceneExtractionInput, request: ModelRequest, abortCode: () => string): Promise<SceneExtractionResult> {
    const { resourceId, modelName, config } = binding;
    const model = this.deps.modelFactory(binding);
    const started = this.deps.now();
    const modelCallId = this.deps.roleAccess.withStore(roleId, ({ business }) => {
      const execution = business.getExecution(roleId, executionId);
      if (execution.triggerType !== "user_message" || execution.status !== "running" ||
          !execution.windowId || request.signal?.aborted) return null;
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
      result = parseSceneExtraction(input, text);
      if (!result.patch && result.rejected.length) errorCode = "SCENE_EXTRACTION_INVALID";
    } catch (error) {
      errorCode = request.signal?.aborted ? abortCode() :
        error === incomplete ? incomplete.message :
        error === unexpectedTool ? unexpectedTool.message : "SCENE_EXTRACTION_FAILED";
      result = rejected(errorCode);
    }
    const status = errorCode === null ? "succeeded" : "failed";
    const finished = this.deps.now();
    const occurredAt = finished.toISOString();
    try {
      this.deps.roleAccess.withStore(roleId, ({ business }) =>
        new ModelCallStore(business.db, roleId).finishModelCall({
          modelCallId, status, errorCode, usage, now: occurredAt,
          // 仅存用途和结果计数。原话、提示词、推理内容和候选都不再复制到用途记录。
          rawResponse: { purpose: "scene_extraction", mode: this.options.mode,
            hasPatch: result.patch !== null, rejectedCount: result.rejected.length },
        }));
    } finally {
      this.deps.onModelCallFinished?.({
        sourceCallId: `role:${roleId}:${modelCallId}`, roleId, resourceId, modelName,
        protocol: config.protocol, provider: config.provider ?? null,
        category: "dialogue", status, occurredAt, usage,
        diagnostics: { elapsedMs: Math.max(0, finished.getTime() - started.getTime()),
          ...(errorCode ? { failure: errorCode } : {}) },
      });
    }
    return result;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([...this.pending.values()].map(entry => entry.work));
  }
}
