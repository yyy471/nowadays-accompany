import type { AgentSystemPrompt } from "../../agent-system-prompt.js";
import type { RoleplayFrame } from "../roleplay-frame.js";
import type { ContextBlock } from "./context-block.js";

/** 每次构造请求独享。提供方只交付候选材料及降级方案，实际用量由协议预算器裁决。 */
export class ContextDraft {
  readonly blocks: ContextBlock[] = [];
  readonly reductions: Array<NonNullable<AgentSystemPrompt["sessionReductions"]>[number]> = [];

  add(
    layer: ContextBlock["layer"], id: string, reason: string, value: string | readonly string[],
    priority = 0, delivery?: Pick<ContextBlock, "recall" | "recallPart" | "discardContinuity">,
  ) {
    const content = typeof value === "string" ? value : value.join("\n");
    if (!content.trim()) return;
    this.blocks.push({
      layer, id, source: id.split(".")[0]!, reason, content, priority, required: layer !== "optional", ...delivery,
    });
  }
}

export type ContextProvider = (frame: RoleplayFrame, draft: ContextDraft) => void;
