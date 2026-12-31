import type { MemoryDelivery } from "../../../../domain/model.js";
import type { PromptBlock } from "../../../../domain/prompt-budget.js";

export const CONTEXT_LAYERS = [
  "stablePrefix", "sessionStable", "cycleStable", "turnRequired", "optional", "requiredFooter",
] as const;

/** id、source、reason 是提供方定义的诊断元数据。角色原文和召回凭证只放在 content 和 recall。 */
export interface ContextBlock extends Partial<Pick<PromptBlock, "sourceKey" | "evidenceIds" | "reductionPolicy">> {
  /** 宿主规则的受众和约束强度，作者原文与用户自定义约束不参与合并。 */
  readonly ruleAudience?: string;
  readonly ruleStrength?: "boundary" | "guidance";
  readonly id: string;
  readonly source: string;
  readonly reason: string;
  readonly layer: typeof CONTEXT_LAYERS[number];
  readonly priority: number;
  readonly required: boolean;
  readonly content: string;
  readonly recall?: MemoryDelivery;
  readonly recallPart?: "heading" | "footer";
  /** 只有该块被实际投递，才启用对应的输出处理。 */
  readonly discardContinuity?: boolean;
  readonly protectedExamples?: number;
  readonly reusedSources?: readonly string[];
  /** 优先选入这些原件所在的完整互动。引用块本身不证明原件已送达。 */
  readonly historyReferences?: readonly string[];
  /** 保留判据、限定和先后关系，仅省去历史已完整送达的引文。 */
  readonly renderEvidence?: (covered: (source: string) => boolean) => string;
}

/** 编排与实际预算共用规则标识，避免可选块在预算层被不同受众的同名规则误删。 */
export function ruleScope(block: ContextBlock) {
  if (!block.sourceKey?.startsWith("rule:") || block.protectedExamples || block.recall || block.evidenceIds?.length ||
      /^(?:card|preset|stage|user)\./u.test(block.id)) return null;
  if (!block.ruleAudience && !block.ruleStrength) return block.sourceKey;
  return JSON.stringify([block.sourceKey, block.ruleAudience, block.ruleStrength, block.required]);
}

/** 按正文的 UTF-16 长度记录，不计拼接分隔符和协议包装。请求预算仍以实际协议序列化为准。 */
export interface ContextTraceEntry extends Pick<ContextBlock, "id" | "source" | "reason" | "layer" | "priority" | "required"> {
  readonly chars: number;
  readonly selectedChars: number;
  readonly status: "included" | "compacted" | "omitted";
  readonly cause?: "budget" | "replaced" | "recall_empty" | "duplicate";
}
