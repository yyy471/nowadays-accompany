import { z } from "zod";

const key = z.string().trim().min(1).max(200);
export const candidateSchema = z.object({
  subjectId: key, predicate: key, objectId: key.optional(), value: z.string().trim().min(1).max(2000), scopeKey: key,
  cardinality: z.enum(["single", "multiple"]), timeDomain: z.enum(["real_utc", "story"]),
  modality: z.enum(["fact", "plan", "transient", "speculation", "reported", "denial"]),
  validFrom: key, validTo: key.optional(), confidence: z.number().min(0).max(1),
  sourceEvidenceIds: z.array(key).min(1).max(100), locked: z.boolean().optional(),
}).strict();

export const memoryDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add"), candidate: candidateSchema }).strict(),
  z.object({ kind: z.literal("update"), previousId: key, candidate: candidateSchema }).strict(),
  z.object({ kind: z.literal("delete"), previousId: key, reason: key }).strict(),
  z.object({ kind: z.literal("noop"), matchedId: key.optional() }).strict(),
]);

export type FactCandidate = Omit<z.infer<typeof candidateSchema>, "sourceEvidenceIds"> & { sourceEvidenceIds: readonly string[] };
export type MemoryDecision =
  | { kind: "add"; candidate: FactCandidate }
  | { kind: "update"; previousId: string; candidate: FactCandidate }
  | { kind: "delete"; previousId: string; reason: string }
  | { kind: "noop"; matchedId?: string | undefined };
export type FactAuthority = "user" | "background";
export interface MemoryFactVersion extends FactCandidate {
  roleId: string;
  factVersionId: string;
  recordedFrom: string;
  recordedTo?: string;
  locked: boolean;
  authority: FactAuthority;
  status: "candidate" | "active" | "superseded" | "disputed" | "revoked";
}
export interface FactQuery {
  timeDomain: FactCandidate["timeDomain"];
  at: string;
  recordedAt?: string;
  subjectId?: string;
  predicate?: string;
  scopeKey?: string;
}

/** 区间统一为左闭右开。剧情坐标只在同一故事内排序，不交给 Date 解释。 */
export function factTime(domain: FactCandidate["timeDomain"], value: string): string {
  if (domain === "story") {
    if (!value.trim()) throw Error("MEMORY_STORY_TIME_REQUIRED");
    return value;
  }
  if (!z.iso.datetime().safeParse(value).success) throw Error("MEMORY_UTC_TIME_INVALID");
  return new Date(value).toISOString();
}
