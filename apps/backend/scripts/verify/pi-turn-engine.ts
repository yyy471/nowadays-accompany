/**
 * 仅供离线对照。依赖来自同仓 pi-mcp 的锁定安装，后端构建和默认装配不加载这里。
 * Pi 选择下一轮并逐次派工具。宿主仍执行一次模型节点和一次工具节点，持有检查点与计量。
 */
import assert from "node:assert/strict";
import { runAgentLoop, runAgentLoopContinue } from "../../../pi-mcp/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js";
import type { AgentEvent, AgentLoopConfig, AgentTool, StreamFn } from "../../../pi-mcp/node_modules/@earendil-works/pi-agent-core/dist/types.js";
import { createAssistantMessageEventStream } from "../../../pi-mcp/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js";
import type { AssistantMessage, JsonObject, Message } from "../../../pi-mcp/node_modules/@earendil-works/pi-ai/dist/types.js";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import type { TurnEngineFactory, TurnInput } from "../../src/application/conversation/turn-engine.js";
import type { AgentExecutionState, AgentRunResult } from "../../src/domain/conversation.js";
import type { ModelMessage, ModelUsage } from "../../src/domain/model.js";
import type { ExecutionNode } from "../../src/storage/conversation/checkpoint-store.js";

const model: AgentLoopConfig["model"] = {
  id: "offline-chat", name: "offline", provider: "offline", api: "openai-completions",
  baseUrl: "http://offline.invalid", reasoning: false, input: ["text"], contextWindow: 64_000, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function message(item: ModelMessage, name = model.id, tokens?: ModelUsage | null): Message {
  const timestamp = Date.now();
  if (item.role === "user") {
    if (item.images?.length) throw new Error("PI_PROBE_TEXT_ONLY");
    return { role: "user", content: item.content, timestamp };
  }
  if (item.role === "tool") return {
    role: "toolResult", toolCallId: item.toolCallId, toolName: item.toolName ?? "",
    content: [{ type: "text", text: item.content }], isError: JSON.parse(item.content).status !== "success", timestamp,
  };
  const content: AssistantMessage["content"] = [];
  if (item.content) content.push({ type: "text", text: item.content });
  for (const call of item.toolCalls ?? []) {
    content.push({ type: "toolCall", id: call.callId, name: call.name, arguments: call.arguments as JsonObject });
  }
  const input = tokens?.inputTokens ?? 0;
  const output = tokens?.outputTokens ?? 0;
  return {
    role: "assistant", content, provider: model.provider, api: model.api, model: name, timestamp,
    stopReason: item.toolCalls?.length ? "toolUse" : "stop",
    usage: { input, output, totalTokens: input + output, cacheRead: tokens?.cachedTokens ?? 0,
      cacheWrite: tokens?.cacheCreationTokens ?? 0, cost: { ...model.cost, total: 0 } },
  };
}

function initial(input: TurnInput): AgentExecutionState {
  const { executionId, roleId, windowId, messages } = input;
  return {
    executionId, roleId, windowId, messages, round: 0, taskId: input.taskId ?? null,
    text: "", pendingCalls: [], lastRoundEchoOnly: false, rounds: [], statePatch: {},
    taskAction: null, modelCallId: null, wireMapping: {}, stopKind: null, successfulToolCalls: 0, progressNotes: 0,
    ...(input.replyStage && { replyStage: input.replyStage }),
  };
}

function result(state: AgentExecutionState): AgentRunResult {
  const { text, lastRoundEchoOnly, statePatch, rounds, taskAction, taskId, stopKind, successfulToolCalls, progressNotes } = state;
  return { text, lastRoundEchoOnly, statePatch, rounds, taskAction, taskId,
    segment: { stopKind, successfulToolCalls, progressNotes } };
}

/** 试验支持单个实际调用，另覆盖暂停后带未派发调用。多项真实调用需要保持原批次下标，不能重用第零步凭据。 */
export function createPiTurnEngine(trace: string[]): TurnEngineFactory {
  return (deps, checkpoints) => ({
    async run(input) {
      const saved = input.resume ? checkpoints.loadLatestCheckpoint(input.executionId) : null;
      if (input.resume && !saved) throw new Error("EXECUTION_CHECKPOINT_MISSING");
      let state = saved?.state ?? initial(input);
      let step = saved?.step ?? 0;
      if (saved?.nextNode === "done") {
        trace.push("host:done");
        return result(state);
      }
      if (saved && saved.nextNode !== "tools" && saved.nextNode !== "model") {
        throw new Error("PI_PROBE_UNSUPPORTED_RESUME_" + saved.nextNode);
      }
      const checkpoint = (next: ExecutionNode) =>
        checkpoints.saveCheckpoint(++step, next, state, deps.now().toISOString());
      let usage: ModelUsage | null = null;
      let name = model.id;
      const nodes = new AgentGraphRunner({ ...deps, onModelCallFinished(call) {
        usage = call.usage;
        name = call.modelName ?? model.id;
        deps.onModelCallFinished?.(call);
      } }, checkpoints);

      // 控制权已交给 Pi。这里每次只跑宿主的一个模型节点，业务增量由原 emitDelta 实时发布。
      const stream: StreamFn = async (_model, context) => {
        // SDK 续跑时会追加仅含工具声明的 system 消息，回执仍须与宿主最后一条记录一致。
        const last = context.messages.filter(item => item.role !== "system").at(-1);
        const expected = state.messages.at(-1);
        if (expected?.role === "tool") {
          assert.equal(last?.role, "toolResult");
          assert.equal(last.toolCallId, expected.toolCallId);
          assert.deepEqual(last.content, [{ type: "text", text: expected.content }]);
        }
        state = { ...state, ...await nodes.modelNode(state) };
        const assistant = message(state.messages.at(-1)!, name, usage);
        assert.equal(assistant.role, "assistant");
        checkpoint(state.pendingCalls.length ? "tools" : "done");
        if (state.pendingCalls.length > 1 && state.pendingCalls[0]?.name !== "task_pause") {
          throw new Error("PI_PROBE_UNSUPPORTED_BATCH");
        }
        const response = createAssistantMessageEventStream();
        response.push({ type: "done", reason: state.pendingCalls.length ? "toolUse" : "stop", message: assistant });
        return response;
      };
      let interrupted: unknown;
      const tools: AgentTool[] = deps.tools.map(tool => ({
        name: tool.name, label: tool.name, parameters: tool.inputSchema, description: tool.description,
        async execute(id, args) {
          try {
            const [call, ...rest] = state.pendingCalls;
            assert.equal(call?.wireCallId, id);
            assert.equal(call.name, tool.name);
            assert.deepEqual(args, call.arguments);
            const next = await nodes.toolsNode({ ...state, pendingCalls: [call] });
            state = { ...state, ...next, pendingCalls: rest };
            if (rest.length && !state.stopKind) throw new Error("PI_PROBE_UNSUPPORTED_BATCH");
            const receipt = state.messages.at(-1)!;
            assert.equal(receipt.role, "tool");
            const outcome = state.rounds.at(-1)!.toolCalls[0]!.result;
            return { content: [{ type: "text", text: receipt.content }], details: { status: outcome.status },
              isError: outcome.status !== "success", terminate: Boolean(state.stopKind) };
          } catch (error) {
            // SDK 把执行异常转换为错误消息。转后台、被替代等宿主控制信号须在轮次边界原样抛回。
            interrupted = error;
            throw error;
          }
        },
      }));
      const config: AgentLoopConfig = {
        model, convertToLlm: messages => messages, toolExecution: "sequential",
        beforeToolCall: async ({ toolCall }) => {
          if (!state.stopKind && !interrupted) return undefined;
          trace.push("blocked:" + toolCall.name);
          return { block: true, reason: state.stopKind ?? "INTERRUPTED" };
        },
        finishTurn: async ({ toolResults }) => {
          if (interrupted) throw interrupted;
          if (!toolResults.length) return;
          if (state.pendingCalls.length) {
            if (!state.stopKind) throw new Error("PI_PROBE_UNDISPATCHED_TOOL");
            // 宿主按已暂停状态生成配对的“未派发”记录。没有再次调用任何工具。
            const skipped = await nodes.toolsNode(state);
            const rounds = state.rounds.slice();
            const previous = rounds.pop()!;
            rounds.push({ ...previous, toolCalls: [...previous.toolCalls, ...skipped.rounds!.at(-1)!.toolCalls] });
            state = { ...state, ...skipped, rounds };
          }
          checkpoint(state.stopKind ? "closing" : "model");
          // 取消前已派发的操作仍须保留真实回执，保存检查点后才能阻断下一次模型调用。
          deps.checkRunning();
          if (state.stopKind) return { action: "end" };
        },
      };
      const emit = (event: AgentEvent) => { trace.push("pi:" + event.type); };
      const messages = state.messages.map(item => message(item));
      if (saved) {
        // 直接使用真实记录。末条 assistant 时 SDK 会拒绝，已有真实工具回执时则可接回。
        await runAgentLoopContinue({ messages, tools }, config, emit, deps.signal, stream);
      } else {
        await runAgentLoop(messages, { messages: [], tools }, config, emit, deps.signal, stream);
      }
      if (state.stopKind) {
        trace.push("host:closing");
        state = { ...state, ...await nodes.closingNode(state) };
        checkpoint("done");
      }
      return result(state);
    },
  });
}

/** 单独测量 SDK 的原始终止标志，只向本地列表登记动作。 */
export async function unguardedPause() {
  const actions: string[] = [];
  const tools: AgentTool[] = ["task_pause", "write"].map(name => ({
    name, label: name, description: name, parameters: { type: "object", properties: {} },
    async execute() {
      actions.push(name);
      return { content: [{ type: "text", text: "ok" }], details: {}, terminate: name === "task_pause" };
    },
  }));
  let requests = 0;
  await runAgentLoop([message({ role: "user", content: "暂停" })], { messages: [], tools },
    { model, convertToLlm: messages => messages, toolExecution: "sequential" }, () => {}, undefined, () => {
      const calls = ++requests === 1 ? tools.map(({ name }) => ({ callId: name, name, arguments: {} })) : [];
      assert.ok(requests <= 2);
      const reply = message({ role: "assistant", content: calls.length ? "" : "结束", toolCalls: calls });
      assert.equal(reply.role, "assistant");
      const response = createAssistantMessageEventStream();
      response.push({ type: "done", reason: calls.length ? "toolUse" : "stop", message: reply });
      return response;
    });
  return { actions, requests };
}
