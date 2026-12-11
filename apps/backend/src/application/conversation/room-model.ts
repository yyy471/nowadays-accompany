import { AppError } from "../../domain/errors.js";
import { isIncompleteCompletion, type ModelUsage } from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { RoleAccess } from "../role/role-access.js";
import type { ModelBindingResolver } from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { ChatModelPortFactory } from "./conversation-service.js";
export function createRoomModel(deps: {
  access: RoleAccess;
  bindings: ModelBindingResolver;
  model: ChatModelPortFactory;
  claim(roleId: string, resourceId: string): ModelCallClaim;
  record(event: TokenUsageCallEvent): void;
}) {
  return async (roleId: string, system: string, content: string, limit: number, signal: AbortSignal, director?: {
    resourceId: string;
    modelName: string;
  }) => {
    const binding = director ? deps.bindings.resolveDirector(director.resourceId, director.modelName) : deps.bindings.resolveChat(roleId);
    const lease = deps.claim(roleId, binding.resourceId);
    if (!lease.admitted)
      throw new AppError(409, "ROOM_MODEL_BUSY", "模型正在维护");
    const withStore = <T>(fn: (store: ConversationStore) => T) => deps.access.withStore(roleId, s => fn(new ConversationStore(s.business.db, roleId)));
    try {
      const model = deps.model(binding);
      const modelCallId = withStore(store => store.startModelCall({ executionId: null, resourceId: binding.resourceId,
        modelName: binding.modelName, protocol: binding.config.protocol, purpose: "user_chat", counted: false, now: new Date().toISOString() }));
      let output = "", complete = false, usage: ModelUsage | null = null;
      try {
        for await (const event of model.stream({ modelName: binding.modelName, resourceId: binding.resourceId, system,
          messages: [{ role: "user", content }], tools: [], maxOutputTokens: limit, signal: AbortSignal.any([signal, AbortSignal.timeout(limit === 256 ? 8000 : 90000)]) })) {
          if (event.type === "text_delta")
            output += event.text;
          if (event.type === "usage")
            usage = mergeModelUsage(usage, event);
          if (event.type === "completed")
            complete = !isIncompleteCompletion(event);
        }
        if (!complete || signal.aborted || !output.trim())
          throw new AppError(502, "ROOM_MODEL_INCOMPLETE", "发言未生成完整");
        return output.trim();
      }
      finally {
        const status = complete && !signal.aborted && output.trim() ? "succeeded" : "failed";
        const occurredAt = new Date().toISOString();
        withStore(store => store.finishModelCall({ modelCallId, status, errorCode: status === "failed" ? "ROOM_MODEL_INCOMPLETE" : null, usage, now: occurredAt }));
        deps.record({ sourceCallId: `role:${roleId}:${modelCallId}`, roleId, resourceId: binding.resourceId,
          protocol: binding.config.protocol, modelName: binding.modelName, category: "dialogue", status, occurredAt, usage });
      }
    }
    finally {
      lease.release();
    }
  };
}
