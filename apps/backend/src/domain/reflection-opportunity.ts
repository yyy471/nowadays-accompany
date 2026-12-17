export type ReflectionOpportunityKind = "post_memory" | "idle" | "evening";

export interface ReflectionOpportunity {
  opportunityId: string;
  roleId: string;
  kind: ReflectionOpportunityKind;
  localDate: string;
  eligibleAt: string;
  expiresAt?: string;
  sourceRevision: number;
  idempotencyKey: string;
}
