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
