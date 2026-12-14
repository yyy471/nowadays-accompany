import { randomUUID } from "node:crypto";
import type { DirectorBinding } from "../../domain/room-turn.js";
import { AppError } from "../../domain/errors.js";
import type { ModelUsage } from "../../domain/model.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import { geminiSamplingFields } from "../../model/sampling-compat.js";
import { collectModelText, withModelClaim } from "../resources/auxiliary-model.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { RoleAccess } from "../role/role-access.js";
import type { ModelBindingResolver } from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { ChatModelPortFactory } from "./turn-model.js";
export function createRoomModel(deps: {
  access: RoleAccess;
  bindings: ModelBindingResolver;
  model: ChatModelPortFactory;
  claim(roleId: string | null, resourceId: string): ModelCallClaim;
  record(event: TokenUsageCallEvent): void;
}) {
  return async (owner: string | DirectorBinding, system: string, content: string, purpose: "director" | "review", signal: AbortSignal) => {
    const roleId = typeof owner === "string" ? owner : null;
    const binding = typeof owner === "string"
      ? deps.bindings.resolveChat(owner)
      : deps.bindings.resolveDirector(owner.resourceId, owner.modelName);
    const withStore = <T>(id: string, fn: (store: ConversationStore) => T) =>
      deps.access.withStore(id, s => fn(new ConversationStore(s.business.db, id)));
    return withModelClaim(deps.claim(roleId, binding.resourceId), () => new AppError(409, "ROOM_MODEL_BUSY", "模型正在维护"), async () => {
      const model = deps.model(binding);
      const modelCallId = roleId === null ? randomUUID() : withStore(roleId, store => store.startModelCall({ executionId: null, resourceId: binding.resourceId,
        modelName: binding.modelName, protocol: binding.config.protocol, purpose: "user_chat", counted: false, now: new Date().toISOString() }));
      let complete = false, usage: ModelUsage | null = null;
      const incomplete = () => new AppError(502, "ROOM_MODEL_INCOMPLETE", "发言未生成完整");
      try {
        // Gemini 的推理与可见正文共用上限。给短 JSON 留足空间，演员正文仍遵从角色自己的预设。
        const { config } = binding;
        const sampling = { reasoningEffort: "low" } as const;
        const geminiThinking = config.protocol === "google-gemini" &&
          "thinkingConfig" in geminiSamplingFields(binding.modelName, sampling);
        const maxOutputTokens = Math.min(
          (purpose === "director" ? 256 : 512) + (geminiThinking ? 1536 : 0),
          config.maxOutputTokens ?? Infinity,
          config.maxOutputChars === undefined ? Infinity : Math.floor(config.maxOutputChars / 4),
        );
        const output = await collectModelText(model, { modelName: binding.modelName, resourceId: binding.resourceId, system,
          messages: [{ role: "user", content }], tools: [], maxOutputTokens,
          ...(geminiThinking ? { sampling } : {}),
          signal: AbortSignal.any([signal, AbortSignal.timeout(purpose === "director" ? 20_000 : 90_000)]) },
          { incomplete, cancelled: incomplete, onUsage: value => { usage = value; } });
        complete = true;
        return output;
      }
      finally {
        const status = complete ? "succeeded" : "failed";
        const occurredAt = new Date().toISOString();
        try {
          if (roleId !== null) withStore(roleId, store => store.finishModelCall({ modelCallId, status, errorCode: status === "failed" ? "ROOM_MODEL_INCOMPLETE" : null, usage, now: occurredAt }));
        } finally {
          deps.record({ sourceCallId: roleId === null ? `director:${modelCallId}` : `role:${roleId}:${modelCallId}`, roleId, resourceId: binding.resourceId,
            protocol: binding.config.protocol, modelName: binding.modelName, category: "dialogue", status, occurredAt, usage });
        }
      }
    });
  };
}
