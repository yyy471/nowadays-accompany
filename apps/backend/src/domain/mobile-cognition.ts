import { z } from "zod";
import { isAdminSeat } from "./admin-seat.js";
import { AppError } from "./errors.js";

export function requireCognitionAdmin(builtinKey: string | null | undefined) {
  if (!isAdminSeat(builtinKey ?? null))
    throw new AppError(403, "MOBILE_COGNITION_ADMIN_ONLY", "只有主角色可以共享跨端认知");
}
export const sources = z.enum(["desktopExperiences", "mobileSms", "selectedCalls", "mobileRoom"]);
export const destinations = z.enum(["futureSms", "futureLive", "desktopRp", "concernTracking"]);
export const categories = z.enum(["experience", "commitment", "preference", "relationship", "emotion", "concern", "imageTopic"]);
export const choices = z.strictObject({
  enabled: z.boolean().default(false),
  sources: z.array(sources).max(4).default(["desktopExperiences","mobileSms"]),
  destinations: z.array(destinations).max(4).default(["futureSms","desktopRp"]),
  categories: z.array(categories).max(7).default(["experience","preference","commitment"]),
  disclosure: z.enum(["summary", "excerpt"]).default("summary"),
  expiresAt: z.number().int().positive().nullable().default(null),
  retention: z.enum(["untilRevoked","session","expiring"]).default("untilRevoked"),
});
export const policy = choices.extend({
  grantId: z.string().uuid(), version: z.number().int().positive(),
  validFrom: z.number().int().nonnegative(), fromSequence: z.number().int().positive(),
  fromOrdinal: z.number().int().positive(), sourceEpoch: z.string().uuid(),
  permittedWitnesses: z.array(z.string()).length(1), audienceVersion: z.string().uuid(),
  revokedAt: z.number().int().nullable(),
});
export type MobileCognitionPolicy = z.infer<typeof policy>;
export type Destination = z.infer<typeof destinations>;
export type Source = z.infer<typeof sources>;
export const readOnlyCapabilities = Object.freeze({
  tools: false, taskWrite: false, stateWrite: false, memoryWrite: false, delegation: false,
} as const);

export function activePolicy(value: unknown, roleId: string, now: number) {
  const p = policy.safeParse(value).data;
  return p?.enabled && p.revokedAt === null && p.validFrom <= now &&
    (p.retention !== "expiring" || p.expiresAt !== null) &&
    (p.expiresAt === null || p.expiresAt > now) && p.permittedWitnesses[0] === roleId ? p : undefined;
}
export function scopeChanged(): never {
  throw new AppError(409, "MOBILE_COGNITION_CHANGED", "共享范围或原文已变化，请刷新");
}
