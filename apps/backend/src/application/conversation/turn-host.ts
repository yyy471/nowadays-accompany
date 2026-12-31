import type { OutputCheckpoint } from "../../domain/execution-output.js";
import type { AgentExecutionState, ConversationToolOutcome } from "../../domain/conversation.js";
import type { RolePaths } from "../../infra/backend-paths.js";
import { prepareToolOutcome } from "./tool-image-receipt.js";
import { TaskEndedError } from "../../domain/errors.js";
import type { ExecutionOutputReader } from "../../storage/conversation/execution-output-reader.js";
import type { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { bindTaskStep } from "../../storage/conversation/task-plans.js";
import type { RoleStore } from "../../storage/role/role-store.js";
import { readToolOutcome, settleToolCall } from "./tool-dispatcher.js";
import type { TurnCheckpoints, TurnEngineDeps } from "./turn-engine.js";
import { mapContinuationText } from "./continuation-text.js";

/** 只交给执行器读写节点的能力，连接的持有和关闭由宿主负责。 */
export function turnCheckpoints(
  source: TurnCheckpoints,
  output?: () => OutputCheckpoint | undefined,
  facts?: Pick<ExecutionOutputReader, "interruptedContext">,
): TurnCheckpoints {
  return {
    loadLatestCheckpoint(id) {
      const saved = source.loadLatestCheckpoint(id);
      if (!saved || !facts || saved.nextNode === "done") return saved;
      const published = facts.interruptedContext(id);
      if (published === null || saved.state.text === published) return saved;
      return { ...saved, state: reconcileToolRoundText(saved.state, published) };
    },
    saveCheckpoint: (step, next, state, at) => {
      const hint = output?.();
      source.saveCheckpoint(step, next, hint ? { ...state, outputCheckpoint: hint } : state, at);
    },
  };
}

/** 恢复时只校正本执行的工具轮原话，保留历史、调用编号和回执。未发布的文字也不能用来消重。 */
function reconcileToolRoundText(state: AgentExecutionState, published: string): AgentExecutionState {
  const messages = [...state.messages];
  const indexes: number[] = [];
  for (let i = messages.length - 1; i >= 0 && indexes.length < state.round; i--) {
    const message = messages[i]!;
    if (message.role === "user" || message.source?.historical) break;
    if (message.role === "assistant") indexes.push(i);
  }
  let remaining = published;
  for (const index of indexes.reverse()) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    // 发布流扣过前一轮复述，原生回放却仍含此前缀。只能按本轮新增部分消耗已发布正文。
    const echo = message.source?.toolEchoChars ?? 0;
    const added = message.content.slice(echo);
    // 只保留能完整核对的轮次或其已发布前缀。不能把后续代际的文字移到此前的工具调用上。
    const content = remaining.startsWith(added) ? added : added.startsWith(remaining) ? remaining : "";
    if (content !== message.content) {
      // 原生协议优先回放内容块。仅改 content 会把尚未发布的草稿再次交给角色。
      const { continuation, source, ...rest } = message;
      const { toolEchoChars: _echo, ...metadata } = source ?? {};
      let aligned = true;
      const clipped = continuation && mapContinuationText(continuation, texts => {
        aligned = texts.join("").startsWith(message.content.slice(0, echo + content.length));
        let offset = 0;
        return texts.map(text => {
          const kept = text.slice(Math.max(0, echo - offset), Math.max(0, echo + content.length - offset));
          offset += text.length;
          return kept;
        });
      });
      messages[index] = { ...rest, content, ...(Object.keys(metadata).length && { source: metadata }),
        ...(aligned && clipped && { continuation: clipped }) };
    }
    remaining = remaining.slice(content.length);
  }
  return { ...state, messages, text: published };
}

/** 当前执行借用同一角色库连接。转后台后的派发与结算走宿主重新借用连接的回调。 */
export function turnHost(store: ConversationStore, business: RoleStore, paths?: RolePaths):
  Pick<TurnEngineDeps, "modelCalls" | "taskSteps" | "toolCalls"> {
  return {
    modelCalls: {
      matchesResource: (id, resource) => store.modelCalls.matchesResource(id, resource),
      start: input => store.startModelCall(input),
      status: input => { store.appendStreamEvent({ ...input, type: "model_call_status" }); },
      finish: input => store.finishModelCall(input),
      attachWireCallIds: (id, mapping) => store.attachWireCallIds(id, mapping),
    },
    taskSteps: {
      checkActive(roleId, taskId) {
        if (taskId === null) return;
        let status: string;
        try { status = business.getTask(roleId, taskId).status; }
        catch { status = "missing"; }
        if (status !== "active") throw new TaskEndedError(taskId, status);
      },
      bind: input => bindTaskStep(business.db, input),
      hasUnsettledAction: (roleId, taskId) => business.hasUnsettledDialogueAction(roleId, taskId),
      // 连续失败查询只影响熔断判定，查询异常不能阻断已经完成的调用。
      failureStreak(roleId, taskId) {
        try { return business.taskToolFailureStreak(roleId, taskId); }
        catch { return null; }
      },
    },
    toolCalls: {
      ...(paths && { prepareOutcome: (outcome: ConversationToolOutcome) => prepareToolOutcome(paths, outcome) }),
      recover(roleId, step) {
        const call = business.listToolCalls(roleId, step.executionId)
          .find(entry => entry.stepKey === step.stepKey && entry.toolName === step.toolName);
        return call ? { toolCallId: call.toolCallId, outcome: readToolOutcome(business, roleId, call.toolCallId) } : null;
      },
      begin(input) {
        const { toolCall, duplicate } = business.beginToolCall(input);
        const { toolCallId } = toolCall;
        const saved = duplicate ? readToolOutcome(business, input.roleId, toolCallId) : null;
        const pendingHere = toolCall.status === "pending" && toolCall.executionId === input.executionId &&
          toolCall.stepKey === input.stepKey;
        if (duplicate && !saved && !pendingHere) {
          return { toolCallId, duplicate, outcome: { status: "unknown", diagnosticCode: "TOOL_OUTCOME_PENDING",
            adaptedResult: { message: "原调用尚无已确认的结果，请查原回执。" } } };
        }
        return { toolCallId, duplicate, outcome: saved };
      },
      started({ windowId, executionId, toolCallId, toolName, now }) {
        store.appendStreamEvent({ windowId, executionId, type: "tool_started", payload: { executionId, toolCallId, toolName }, now });
      },
      dispatched: (roleId, toolCallId) => { business.markToolCallRunning(roleId, toolCallId); },
      background(roleId, { windowId, executionId, toolCallId, toolName, now }) {
        business.switchToolCallMode({ roleId, toolCallId, mode: "background" });
        store.appendStreamEvent({ windowId, executionId, type: "tool_backgrounded", payload: { executionId, toolCallId, toolName }, now });
      },
      settle: (input, now) => settleToolCall(business, store, input, now),
      beginInternal(input, count) {
        const previous = store.getInternalToolReceipt(input.executionId, input.stepKey);
        if (previous?.outcome) return { counted: previous.counted, outcome: previous.outcome };
        if (previous) {
          // 内部工具可能已产生副作用，缺少完成回执时不可重新派发。
          const outcome: ConversationToolOutcome = store.scheduleReceipt(input.executionId,input.stepKey) ?? {
            status: "unknown", diagnosticCode: "PROCESS_INTERRUPTED",
            adaptedResult: { error: { code: "PROCESS_INTERRUPTED", message: "内部操作已进入执行，结果尚未确认，请先核查实际记录。" } },
          };
          store.saveInternalToolReceipt({ ...input, counted: previous.counted, outcome });
          return { counted: previous.counted, outcome };
        }
        const counted = input.purpose === "autonomous" && count();
        store.saveInternalToolReceipt({ ...input, counted });
        return { counted, outcome: null };
      },
      settleInternal(input) {
        business.db.transaction(() => {
          if (!store.getInternalToolReceipt(input.executionId, input.stepKey)?.outcome) store.saveInternalToolReceipt(input);
        })();
      },
    },
  };
}
