import type { ModelPort } from "../../domain/model.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type { AgentModelHandle } from "./turn-engine.js";

export type ChatModelPortFactory = (binding: ResolvedModelBinding) => ModelPort;

interface TurnModelDeps {
  readonly bindings: Pick<ModelBindingResolver, "refresh">;
  readonly modelFactory: ChatModelPortFactory;
}

/** 固定本段已领取的模型身份。每次真正请求前复验连接和容量限制。 */
export function resolveTurnModel(ctx: TurnModelDeps,
  roleId: string, initialBinding: ResolvedModelBinding): AgentModelHandle {
  const binding = ctx.bindings.refresh(initialBinding, roleId);
  return {
    model: ctx.modelFactory(binding),
    resourceId: binding.resourceId,
    modelName: binding.modelName,
    protocol: binding.config.protocol,
    ...(binding.config.declaredLevels && { declaredLevels: binding.config.declaredLevels }),
    ...(binding.config.provider === undefined ? {} : { provider: binding.config.provider }),
    ...(binding.config.vision === undefined ? {} : { vision: binding.config.vision }),
    baseUrl: binding.config.baseUrl,
    ...(binding.config.vertexSafety === undefined ? {} : { vertexSafety: binding.config.vertexSafety }),
    ...(binding.config.maxInputChars === undefined ? {} : { maxInputChars: binding.config.maxInputChars }),
    ...(binding.config.maxOutputChars === undefined ? {} : { maxOutputChars: binding.config.maxOutputChars }),
    ...(binding.config.contextWindowTokens === undefined ? {} : { contextWindowTokens: binding.config.contextWindowTokens }),
    ...(binding.config.maxInputTokens === undefined ? {} : { maxInputTokens: binding.config.maxInputTokens }),
    ...(binding.config.maxOutputTokens === undefined ? {} : { maxOutputTokens: binding.config.maxOutputTokens }),
  };
}

/** 登记整段执行使用的固定资源。各轮只刷新同一绑定，任务链授权仍由宿主维护。 */
export function acquireTurnModel(ctx: TurnModelDeps,
  inflight: Map<string, { roleId: string; resourceId: string }>,
  executionId: string, roleId: string, binding: ResolvedModelBinding) {
  const entry = { roleId, resourceId: binding.resourceId };
  inflight.set(executionId, entry);
  return {
    resolveModel: () => resolveTurnModel(ctx, roleId, binding),
    release() {
      if (inflight.get(executionId) === entry) inflight.delete(executionId);
    },
  };
}
