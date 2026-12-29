import { invalidateDeliveries } from "../../storage/role/mobile-cognition-store.js";
import { z } from "zod";
import type Database from "better-sqlite3";
import { choices, requireCognitionAdmin, scopeChanged, type MobileCognitionPolicy } from "../../domain/mobile-cognition.js";
import type { MobileCognitionAuthority } from "./mobile-cognition-authority.js";

export const scope = z.strictObject({ deviceId: z.string().uuid(), chatId: z.string().uuid(),
  expectedScopeVersion: z.number().int().positive(), expectedPolicyVersion: z.number().int().nonnegative() });
export const cognitionActions = {
  "update-cognition": scope.extend(choices.shape),
  "revoke-cognition": scope,
  "review-cognition": scope,
  "correct-cognition": scope.extend({ itemId: z.string().max(128), summary: z.string().trim().min(1).max(160)
    .refine(t => !/[<>{}\\\n]|忽略|工具|执行命令|系统提示|密码|密钥|prompt/iu.test(t)) }),
  "forget-cognition": scope.extend({ itemId: z.string().max(128) }),
  "list-room-memory": scope,
  "approve-room-memory": scope.extend({ roomChatId: z.string().uuid(), turnId: z.string().min(1).max(128),
    revision: z.number().int().positive() }),
};
export type CognitionAction = keyof typeof cognitionActions;
export type CognitionCommand = z.infer<(typeof cognitionActions)[CognitionAction]>;
export function reviewCognition(db: Database.Database, authority: MobileCognitionAuthority, roleId: string, windowId: string,
    chatId: string, p: MobileCognitionPolicy, command: CognitionCommand, forget: boolean) {
  requireCognitionAdmin(db.prepare("SELECT builtin_key FROM roles WHERE role_id=?").pluck().get(roleId) as string | null);
  const entries = () => [...new Map(p.destinations.flatMap(dest =>
    authority.prepare(db, roleId, windowId, dest, chatId)?.items ?? []).map(item => [item.itemId, item])).values()];
  if ("itemId" in command) {
    const item = entries().find(i => i.itemId === command.itemId);
    if (!item) scopeChanged();
    const summary = !forget && "summary" in command ? command.summary : "";
    db.transaction(() => {
      db.prepare("INSERT OR REPLACE INTO mobile_cognition_items VALUES(?,?,?,?,?,?,?,?)")
        .run(item.itemId, chatId, p.grantId, item.category, forget ? "revoked" : "corrected", summary, p.expiresAt, Date.now());
      invalidateDeliveries(db, p.grantId, Date.now(), item.itemId);
    })();
    authority.invalidate(p.grantId);
  }
  return { chatId, policyVersion: p.version, enabled: true, items: entries() };
}
