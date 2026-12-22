import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// 只装配 Pi 的循环、参数校验和工具调度。模型传输、私有续轮块和真实账单都留在宿主。
export async function createStoryTurn({ input, name, specs, check, step, invoke, signal }) {
  const model = { id: name, name, api: "nowadays", provider: "nowadays" };
  let failure;
  let answer;
  let receipts = [];
  const tools = specs.map(({ name, description, inputSchema }) => ({
    name, label: name, description, parameters: inputSchema,
    async execute(id, args) {
      try {
        check();
        const text = await invoke(name, args);
        check();
        return { content: [{ type: "text", text }], details: {} };
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  }));
  const config = {
    model, toolExecution: "sequential", convertToLlm: messages => messages,
    beforeToolCall() {
      // Pi 会把抛出的异常变成工具结果。已中断时要禁止同批剩余调用。
      if (!failure) {
        try { check(); } catch (error) { failure = error; }
      }
      return failure ? { block: true, reason: "INTERRUPTED" } : undefined;
    },
    finishTurn({ toolResults }) {
      if (failure) throw failure;
      check();
      receipts = toolResults.map(item => ({
        role: "tool", toolCallId: item.toolCallId, toolName: item.toolName,
        content: item.isError ? "工具或参数不符合当前创作阶段的约定。" : item.content.map(part => part.text).join("\n"),
      }));
    },
  };
  await runAgentLoop([{ role: "user", content: input, timestamp: Date.now() }], { messages: [], tools },
    config, () => {}, signal, async () => {
      check();
      const { content, toolCalls = [] } = await step(receipts);
      check();
      const parts = content ? [{ type: "text", text: content }] : [];
      for (const call of toolCalls) {
        parts.push({ type: "toolCall", id: call.callId, name: call.name, arguments: call.arguments });
      }
      if (!toolCalls.length) answer = content;
      const reason = toolCalls.length ? "toolUse" : "stop";
      const response = createAssistantMessageEventStream();
      response.push({ type: "done", reason, message: { role: "assistant", content: parts, provider: model.provider,
        api: model.api, model: name, timestamp: Date.now(), stopReason: reason } });
      return response;
    });
  check();
  return answer;
}
