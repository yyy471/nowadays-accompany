import type { AgentExecutionState, ConversationToolContext } from "../../domain/conversation.js";
import { AppError } from "../../domain/errors.js";
import { isIncompleteCompletion, type ModelUsage } from "../../domain/model.js";
import { mergeModelUsage } from "../../domain/token-usage.js";
import type { AgentGraphDeps } from "./agent-graph.js";
import { selectAgentContext } from "./agent-context.js";

type Round = Parameters<NonNullable<ConversationToolContext["materialRound"]>>[0];

/** 共用当前执行的模型、预算和取消信号。只传指定材料，不继承角色权限、上下文与续轮凭据。 */
export async function runMaterialRound(
  deps: AgentGraphDeps, state: AgentExecutionState, taskId: string | null,
  checkDispatch: () => void, round: Round,
): Promise<string> {
  deps.checkStopBoundary?.();
  checkDispatch();
  const { model, resourceId, modelName, protocol, baseUrl, vision: _vision, ...limits } = deps.resolveModel();
  const { messages, system, maxOutputTokens } = selectAgentContext({
    ...limits, protocol, baseUrl: baseUrl ?? "", resuming: false, evidenceQuery: "",
    prompt: { required: round.system, optional: [] },
    request: { modelName, resourceId, system: "", tools: [], messages: [
      { role: "user", content: round.input, source: { currentUserRequest: true } },
    ] },
  });
  if (messages.length !== 1 || messages[0]?.content !== round.input || !system.includes(round.system))
    throw new AppError(409, "MATERIAL_CONTEXT_INCOMPLETE", "审稿材料超出模型上下文，请调整模型或分段处理");
  const counted = deps.meter?.consume("model") ?? false;
  const callId = deps.store.startModelCall({
    executionId: state.executionId, resourceId, modelName, protocol, taskId, callKind: "other",
    purpose: deps.purpose ?? "user_chat", counted, now: deps.now().toISOString(),
  });
  const status = (stage: string) => {
    try {
      deps.store.appendStreamEvent({
        executionId: state.executionId, windowId: state.windowId, type: "model_call_status",
        payload: { stage, modelCallId: callId, modelName, protocol, materialStep: round.kind },
        now: deps.now().toISOString(),
      });
    } catch {
      // 状态提示失败不重复请求模型。调用结算及稿件写入仍须成功。
    }
  };
  let usage: ModelUsage | null = null;
  let succeeded = false;
  let text = "";
  let completed = false;
  let code = "MATERIAL_MODEL_FAILED";
  try {
    status("waiting");
    for await (const event of model.stream({
      resourceId, modelName, system, messages, tools: [], signal: deps.signal,
      ...(deps.sampling ? { sampling: deps.sampling } : {}),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    })) {
      if (event.type === "tool_call")
        throw new AppError(409, "MATERIAL_UNEXPECTED_TOOL", "独立审稿与试演不接受工具调用");
      if (event.type === "usage") usage = mergeModelUsage(usage, event);
      if (event.type === "text_delta") text += event.text;
      if (event.type === "completed") completed = !isIncompleteCompletion(event);
    }
    checkDispatch();
    if (!completed || !text.trim()) throw new AppError(409, "MATERIAL_MODEL_INCOMPLETE", "本次审稿或试演没有完整回复，请续查本稿");
    succeeded = true;
    return text.trim();
  } catch (error) {
    if (error instanceof AppError) code = error.code;
    throw error;
  } finally {
    const finishedAt = deps.now().toISOString();
    const outcome = succeeded ? "succeeded" : "failed";
    try {
      deps.store.finishModelCall({ modelCallId: callId, now: finishedAt, status: outcome,
        errorCode: succeeded ? null : code, usage });
      status("finished");
    } finally {
      deps.onModelCallFinished?.({
        sourceCallId: `role:${state.roleId}:${callId}`, roleId: state.roleId, resourceId,
        modelName, protocol, category: deps.purpose === "autonomous" ? "autonomy" : "dialogue",
        status: outcome, occurredAt: finishedAt, usage,
      });
    }
  }
}
