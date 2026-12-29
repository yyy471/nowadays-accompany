import type { AgentSystemPrompt } from "../../agent-system-prompt.js";
import type { RoleplayFrame } from "../roleplay-frame.js";
import type { ContextBlock } from "./context-block.js";

/** 每次构造请求独享。提供方只交付候选材料及降级方案，实际用量由协议预算器裁决。 */
export class ContextDraft {
  readonly blocks: ContextBlock[] = [];
  readonly reductions: Array<NonNullable<AgentSystemPrompt["sessionReductions"]>[number]> = [];

  add(
    layer: ContextBlock["layer"], id: string, reason: string, value: string | readonly string[],
    priority = 0, delivery?: Pick<ContextBlock, "recall" | "recallPart" | "discardContinuity" |
      "ruleAudience" | "ruleStrength" | "sourceKey" | "evidenceIds" | "protectedExamples" | "reductionPolicy" | "reusedSources" | "renderEvidence">,
  ) {
    const content = typeof value === "string" ? value : value.join("\n");
    if (!content.trim()) return;
    const block = {
      layer, id, source: id.split(".")[0]!, reason, content, priority, required: layer !== "optional", ...delivery,
    };
    // 来源只给本地预算器使用，序列化草稿或诊断时也不展开原始证据编号。
    if (delivery?.evidenceIds) Object.defineProperty(block, "evidenceIds", { enumerable: false });
    this.blocks.push(block);
  }
}

export type ContextProvider = (frame: RoleplayFrame, draft: ContextDraft) => void;
