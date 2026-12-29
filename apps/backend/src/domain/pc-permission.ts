import { z } from "zod";

/** 权限随本机角色保存。仅留动作标识和结果，不记录参数、画面或命令内容。 */
export const pcActionId = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/iu);
export const pcPermissionRecord = z.strictObject({
  revision: z.uuid(),
  bound: z.boolean(),
  enabled: z.boolean(),
  commands: z.boolean(),
  workspace: z.string().min(1).max(4096).nullable(),
  history: z.array(z.strictObject({
    name: pcActionId,
    action: pcActionId,
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    status: z.enum(["success", "failed", "cancelled", "denied"]),
  })).max(20),
}).refine(p => (!p.commands || p.enabled) && (p.bound || (!p.enabled && p.workspace === null)));

export type PcPermissionRecord = z.infer<typeof pcPermissionRecord>;

const expectedRevision = z.uuid();
const holdId = z.uuid();
export const pcPermissionChange = z.union([
  z.strictObject({ action: z.enum(["enable", "allow_commands"]), expectedRevision, holdId }),
  z.strictObject({ action: z.literal("set_workspace"), expectedRevision, holdId,
    workspace: z.string().min(1).max(4096).nullable() }),
  z.strictObject({ action: z.enum(["disable", "disable_commands", "unbind"]), expectedRevision }),
]);

export type PcPermissionChange = z.infer<typeof pcPermissionChange>;
