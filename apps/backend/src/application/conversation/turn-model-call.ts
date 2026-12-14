import type { ModelUsage } from "../../domain/model.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";
import type { AgentModelHandle, TurnInput, TurnModelLifecycle, TurnModelRegistration, TurnModelSettlement, TurnRunControl } from "./turn-engine.js";

type CallHost = Pick<TurnModelLifecycle, "onModelCallFinished" | "purpose"> & Pick<TurnRunControl, "now"> & {
  modelCalls: Pick<TurnModelRegistration, "start"> & Pick<TurnModelSettlement, "finish">;
};

/** 一次真正派发对应一条登记。视觉降级重试另建调用，但不重复消耗本轮额度。 */
export function startTurnModelCall(
  host: CallHost,
  state: Pick<TurnInput, "roleId" | "executionId"> & { taskId: string | null },
  current: Pick<AgentModelHandle, "resourceId" | "modelName" | "protocol">,
  counted: boolean,
) {
  const callId = host.modelCalls.start({
    executionId: state.executionId,
    resourceId: current.resourceId,
    modelName: current.modelName,
    protocol: current.protocol,
    taskId: state.taskId,
    callKind: "primary_decision",
    purpose: host.purpose ?? "user_chat",
    counted,
    now: host.now().toISOString(),
  });
  function finish(result: {
    completed: { rawResponse?: unknown; continuation?: unknown } | null;
    streamFailure: { error: unknown } | null;
    usage: ModelUsage | null;
    diagnostics: () => NonNullable<TokenUsageCallEvent["diagnostics"]>;
  }) {
    const { completed, streamFailure, usage } = result;
    const finishedAt = host.now().toISOString();
    const callStatus: "succeeded" | "failed" =
      streamFailure === null && completed !== null ? "succeeded" : "failed";
    try {
      if (streamFailure === null && completed !== null) {
        host.modelCalls.finish({
          modelCallId: callId,
          status: "succeeded",
          errorCode: null,
          usage,
          rawResponse: completed.rawResponse,
          continuation: completed.continuation,
          now: finishedAt,
        });
      } else {
        const failureError = streamFailure?.error;
        host.modelCalls.finish({
          modelCallId: callId,
          status: "failed",
          errorCode:
            failureError instanceof Error && "code" in failureError
              ? String((failureError as { code?: unknown }).code)
              : "MODEL_REQUEST_FAILED",
          ...(usage === null ? {} : { usage }),
          now: finishedAt,
        });
      }
    } finally {
      host.onModelCallFinished?.({
        sourceCallId: `role:${state.roleId}:${callId}`,
        roleId: state.roleId,
        resourceId: current.resourceId,
        modelName: current.modelName,
        protocol: current.protocol,
        category: host.purpose === "autonomous" ? "autonomy" : "dialogue",
        status: callStatus,
        occurredAt: finishedAt,
        diagnostics: result.diagnostics(),
        usage,
      });
    }
  }
  return { callId, finish };
}
