import { ConversationPromptBuilder } from "../../src/application/conversation/conversation-prompt-builder.js";
import { DEFAULT_MAX_TOOL_ROUNDS } from "../../src/application/conversation/turn-engine.js";

/** 仅组装提示词的场景显式注入时间和轮次，不启动角色库或记忆检索。 */
export function createPromptBuilder(input: {
  now: () => Date;
  timeZone?: string | undefined;
  maxToolRounds?: number;
}) {
  return new ConversationPromptBuilder({
    now: input.now,
    timeZone: input.timeZone,
    maxToolRounds: input.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS,
    autoRecallLimit: 0,
    memory: { searchHybrid() { throw new Error("UNEXPECTED_MEMORY_SEARCH"); } },
  });
}
