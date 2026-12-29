import type { ReflectionOpportunityKind } from "./reflection-opportunity.js";

export type ArbitrationPolicy = ReflectionOpportunityKind | "peer";
export const protectionMinutes: Record<ArbitrationPolicy, number> = {
  idle: 10, post_memory: 10, evening: 5, peer: 15,
};

export function protectedUntil(at: string, policy: ArbitrationPolicy) {
  return new Date(Date.parse(at) + protectionMinutes[policy] * 60_000).toISOString();
}
