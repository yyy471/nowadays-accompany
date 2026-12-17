import { z } from "zod";
import { candidateSchema, type FactCandidate } from "./memory-fact.js";
import { threadProposalSchema, type ThreadProposal } from "./character-thread.js";
import { preferenceProposalSchema, type PreferenceProposal } from "./learned-preference.js";

export interface MemoryRethinkResult {
  factCandidates: readonly FactCandidate[];
  threadCandidates: readonly ThreadProposal[];
  preferenceCandidates: readonly PreferenceProposal[];
  unresolvedConflicts: readonly string[];
}

// 不接受操作码、版本替换、锁定、删改或角色卡字段。
export const rethinkSchema = z.object({
  factCandidates:z.array(candidateSchema.omit({locked:true}).extend({
    sourceEvidenceIds:z.array(z.uuid()).min(1).max(12),
  })).max(4),
  threadCandidates:z.array(threadProposalSchema).max(4),
  preferenceCandidates:z.array(preferenceProposalSchema).max(4),
  unresolvedConflicts:z.array(z.string().trim().min(1).max(240)).max(8),
}).strict();

export function rethinkToolSchema() {
  const { $schema: _, ...schema } = z.toJSONSchema(rethinkSchema,{target:"draft-7"});
  return schema;
}
