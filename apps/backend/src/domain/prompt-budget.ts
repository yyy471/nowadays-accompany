/** 同一轮内使用的来源标识与预算契约。正文只在构造投影期间保留。 */
export interface PromptBlock {
  id: string;
  sourceKey: string;
  layer: "core" | "session" | "cycle" | "history" | "tail";
  priority: number;
  required: boolean;
  content: string;
  evidenceIds?: readonly string[];
  /** 一轮可能还有序号等别名，判重只看各成员是否都在。 */
  memberIds?: readonly string[];
  reductionPolicy: "never" | "whole" | "summary" | "bounded";
}

export interface PromptBudgetReport {
  limit: number;
  used: number;
  retainedBlocks: string[];
  omittedBlocks: string[];
  duplicateSources: string[];
  protectedExamples: number;
  completeRecentInteractions?: number;
  partialRecentInteractions?: number;
  stancePreserved?: boolean;
  reductionTier?: "L0" | "L1" | "L2" | "L3";
  reducedBlockIds?: string[];
  voiceCoreRetained?: boolean;
  protectedBlockViolation?: boolean;
  wireBudgetAfterReduction?: number;
}

/** 只比较已知来源，不能因为两人说过相同的话就吞掉其中一次发言。每次重算预算都重新建立。 */
export class PromptSources {
  readonly duplicates = new Set<string>();
  private readonly delivered = new Set<string>();
  // 同条消息的联合回查可能只有正文，显式回查还带引用和附件。只在本次选取内比较已送达的版本。
  private readonly originals = new Map<string, string>();

  has(key: string): boolean { return this.delivered.has(key); }

  original(key: string): string | undefined { return this.originals.get(key); }

  retainOriginal(key: string, text: string): void {
    this.delivered.add(key);
    this.originals.set(key, text);
  }

  retain(block: Pick<PromptBlock, "sourceKey" | "evidenceIds">): void {
    this.delivered.add(block.sourceKey);
    for (const key of block.evidenceIds ?? []) this.delivered.add(key);
  }

  /** 摘要包含多个独立来源时，不能只因一项重叠而舍弃其余证据。 */
  duplicate(block: Pick<PromptBlock, "sourceKey" | "evidenceIds" | "memberIds">): boolean {
    if (this.has(block.sourceKey)) {
      this.duplicates.add(block.sourceKey);
      return true;
    }
    const required = block.memberIds ?? block.evidenceIds;
    if (!required?.length || !required.every(key => this.has(key))) return false;
    for (const key of required) this.duplicates.add(key);
    return true;
  }
}

export const messageSource = (id: string) => "message:" + id;
export const sequenceSource = (windowId: string, sequence: number) => "sequence:" + windowId + ":" + sequence;
export const roomSource = (id: string) => "room:" + id;
export const memorySource = (type: string, id: string) => "memory:" + type + ":" + id;
