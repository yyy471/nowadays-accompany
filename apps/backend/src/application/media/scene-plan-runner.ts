import { LIVE_MESSAGE_SQL } from "../../storage/memory/experience-reference-store.js";
import type { RoleAccess } from "../role/role-access.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import {
  SceneImageCanceledError,
  SceneImagePlanInvalidError,
  SceneImagePlanUnavailableError,
  SceneImagePlannerUnavailableError,
} from "../../domain/errors.js";
import { isIncompleteCompletion } from "../../domain/model.js";
import type { ModelPort, ModelRequest, ModelUsage } from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import type { SceneImagePlannerInput, SceneImagePlannerPort, SceneImagePlanRecord } from "../../domain/scene-image.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import { prepareSceneImagePlan } from "../../scene/model-planner.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import {
  resolveClaimedModelBinding,
  type ClaimedModelBinding,
  type ModelCallClaim,
  type ModelMaintenanceGate,
} from "../resources/model-maintenance.js";

const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;

/**
 * 规划请求的输出上限：默认 16000；绑定配置声明了有效上限时再取交集，
 * 显式覆盖同样不能超过配置上限。这里不复用主对话的 10000 默认。
 */
function resolveScenePlanMaxOutputTokens(
  override: number | undefined,
  configLimit: number | undefined,
): number {
  const base = override ?? DEFAULT_MAX_OUTPUT_TOKENS;
  return configLimit === undefined || !Number.isFinite(configLimit) || configLimit <= 0
    ? base
    : Math.min(base, configLimit);
}

type SceneImagePlannerModelFactory = (
  binding: ResolvedModelBinding,
) => ModelPort;

interface ModelSceneImagePlannerOptions {
  visualDirector?: () => ResolvedModelBinding | undefined;
  appRoot: string;
  now?: () => Date;
  timeZone?: string;
  modelFactory?: SceneImagePlannerModelFactory;
  /** 没有可用对话模型或适配器无法初始化时使用，保持手动任务仍可完成。 */
  fallback?: SceneImagePlannerPort | null;
  maxOutputTokens?: number;
  credentialResolver?: CredentialResolver;
  /** 模型服务维护窗口：等待结束并按已保存配置重新解析（278 §2.1）。 */
  maintenance?: ModelMaintenanceGate | null;
  /** 在途模型调用登记：与维护检查同一步完成（283 §13 R01）。 */
  claim?: {
    claim(roleId: string, resourceId: string): ModelCallClaim;
  } | null;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
}

/**
 * 模型规划器：用角色的对话模型读取目标轮、附近上下文和保存的服饰，
 * 返回画面描述、图层模式与同轮句段区间。模型调用按执行归属登记，
 * 失败时任务进入可追溯的失败状态，不回退成固定规划。
 */
export class ModelSceneImagePlanner implements SceneImagePlannerPort {
  private readonly now: () => Date;
  private readonly timeZone: string | undefined;
  private readonly modelFactory: SceneImagePlannerModelFactory;
  private readonly fallback: SceneImagePlannerPort | null;

  constructor(
    private readonly access: Pick<RoleAccess, "withStore">,
    private readonly bindings: Pick<ModelBindingResolver, "resolveChat">,
    private readonly options: ModelSceneImagePlannerOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone;
    this.modelFactory =
      options.modelFactory ??
      ((binding) => {
        const credential =
          options.credentialResolver === undefined
            ? resolveCredential(
                options.appRoot,
                binding.config.credentialRef,
              )
            : options.credentialResolver.resolve(
                binding.resourceId,
                binding.config.credentialRef,
              );
        return new HttpModelAdapter(binding.config, credential);
      });
    this.fallback = options.fallback ?? null;
  }

  async plan(
    input: SceneImagePlannerInput,
    signal?: AbortSignal,
  ): Promise<SceneImagePlanRecord> {
    let claimed: ClaimedModelBinding<ResolvedModelBinding> | null;
    // 维护检查与在途登记同一步完成；改绑后的新目标也会重新检查（283 §12 R02、§13 R01）。
    try {
      claimed = await resolveClaimedModelBinding(
        () => (input.useVisualDirector && this.options.visualDirector?.()) || this.bindings.resolveChat(input.roleId),
        this.options.maintenance,
        (resourceId) =>
          !this.options.claim
            ? { admitted: true, release: () => undefined }
            : this.options.claim.claim(input.roleId, resourceId),
        signal,
      );
      if (claimed === null) {
        throw new SceneImageCanceledError();
      }
    } catch (error) {
      if (error instanceof SceneImageCanceledError) {
        throw error;
      }
      return this.fallbackPlan(input, signal);
    }
    try {
      // 等待维护时可能已发生修订，取消旧帧，并按序号与当前原文再次核对已取的上下文。
      input = this.access.withStore(input.roleId, ({ business: {db} }) => {
        const stale = db.prepare(`SELECT 1 FROM messages m WHERE m.message_id=?
          AND (m.window_id<>? OR m.content<>? OR NOT (${LIVE_MESSAGE_SQL}))
          UNION ALL SELECT 1 FROM experience_references r WHERE r.role_id=? AND r.scope_kind='direct'
            AND r.scope_id=? AND r.source_id=? AND r.status='revoked'
            AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.message_id=r.source_id)`)
          .get(input.messageId, input.windowId, input.content, input.roleId, input.windowId, input.messageId);
        if (stale) throw new SceneImageCanceledError();
        const visible = db.prepare(`SELECT 1 FROM messages m JOIN windows w USING(window_id) WHERE w.role_id=?
          AND m.window_id=? AND m.sequence=? AND m.content=? AND m.sender=? AND ${LIVE_MESSAGE_SQL}`);
        return { ...input, context: input.context.filter(m => m.sequence !== undefined &&
          visible.get(input.roleId, input.windowId, m.sequence, m.content, m.sender)) };
      });
      const { binding } = claimed;
      let model: ModelPort;
      try {
        model = this.modelFactory(binding);
      } catch {
        return this.fallbackPlan(input, signal);
      }

      const startedAt = this.now().toISOString();
      let modelCallId: string;
      try {
        modelCallId = this.access.withStore(input.roleId, (storage) => {
          const store = new ConversationStore(
            storage.business.db,
            input.roleId,
            this.timeZone,
          );
          return store.startModelCall({
            executionId: input.executionId,
            resourceId: binding.resourceId,
            modelName: binding.modelName,
            protocol: binding.config.protocol,
            callKind: "scene_plan",
            purpose: store.getExecutionPurpose(input.executionId),
            counted: false,
            now: startedAt,
          });
        });
      } catch {
        // 先登记后调用：登记失败时不发出模型请求，任务保留可追溯的失败状态。
        throw new SceneImagePlanUnavailableError();
      }

      const { prompt, parse } = prepareSceneImagePlan(input);
      const request: ModelRequest = {
        modelName: binding.modelName,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        tools: [],
        maxOutputTokens: resolveScenePlanMaxOutputTokens(
          this.options.maxOutputTokens,
          binding.config.maxOutputTokens,
        ),
        ...(signal === undefined ? {} : { signal }),
      };
      let output = "";
      let completed = false;
      let usage: ModelUsage | null = null;
      let rawResponse: unknown;
      let failureCode: string | null = null;
      try {
        for await (const event of model.stream(request)) {
          if (event.type === "text_delta") {
            output += event.text;
          } else if (event.type === "usage") {
            usage = mergeModelUsage(usage, event);
          } else if (event.type === "completed") {
            completed = !isIncompleteCompletion(event);
            rawResponse = event.rawResponse;
          }
        }
        if (!completed) {
          failureCode = "INCOMPLETE_RESPONSE";
        }
      } catch (error) {
        failureCode = errorCodeOf(error);
      }
      const finishedAt = this.now().toISOString();
      const status: "succeeded" | "failed" = failureCode === null ? "succeeded" : "failed";
      if (modelCallId !== null) {
        try {
          this.access.withStore(input.roleId, (storage) => {
            new ConversationStore(
              storage.business.db,
              input.roleId,
              this.timeZone,
            ).finishModelCall({
              modelCallId,
              status,
              errorCode: failureCode,
              usage,
              ...(rawResponse === undefined ? {} : { rawResponse }),
              now: finishedAt,
            });
          });
        } catch {
          // 记录失败不阻断已取得的规划结果。
        }
        this.options.onModelCallFinished?.({
          sourceCallId: `role:${input.roleId}:${modelCallId}`,
          roleId: input.roleId,
          resourceId: binding.resourceId,
          modelName: binding.modelName,
          protocol: binding.config.protocol,
          category: "scene_plan",
          status,
          occurredAt: finishedAt,
          usage,
        });
      }
      if (signal?.aborted === true) {
        throw new SceneImageCanceledError();
      }
      if (failureCode !== null) {
        throw new SceneImagePlanInvalidError("规划模型调用未完成", {
          code: failureCode,
        });
      }
      return parse(output);
    } finally {
      claimed.release();
    }
  }

  private async fallbackPlan(
    input: SceneImagePlannerInput,
    signal?: AbortSignal,
  ): Promise<SceneImagePlanRecord> {
    if (this.fallback === null || input.trigger === "auto") {
      throw new SceneImagePlannerUnavailableError();
    }
    return this.fallback.plan(input, signal);
  }
}

function errorCodeOf(error: unknown): string {
  if (error instanceof Error && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "MODEL_REQUEST_FAILED";
}
