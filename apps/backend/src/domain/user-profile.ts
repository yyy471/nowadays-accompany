import { z } from "zod";

// DL-276～279。资料只含称呼和自由文本，来源和知情范围属于角色的使用偏好。
const revision = z.number().int().nonnegative();
const profile = z.object({
  callName: z.string().trim().max(200).regex(/^[^\r\n\0]*$/u),
  persona: z.string().max(32_000),
}).strict();

export const globalProfileSchema = z.object({ revision, profile }).strict();
export const roleProfileSchema = globalProfileSchema.extend({
  source: z.enum(["global", "custom", "off"]),
  knowledge: z.enum(["natural", "known"]),
});
export const saveGlobalProfileSchema = globalProfileSchema.omit({ revision: true }).extend({ expectedRevision: revision });
export const saveRoleProfileSchema = roleProfileSchema.omit({ revision: true }).extend({ expectedRevision: revision });

export type GlobalProfile = z.infer<typeof globalProfileSchema>;
export type RoleProfile = z.infer<typeof roleProfileSchema>;
export type SaveGlobalProfile = z.infer<typeof saveGlobalProfileSchema>;
export type SaveRoleProfile = z.infer<typeof saveRoleProfileSchema>;

/** 在进入模型上下文前剔除不可用正文，关闭时也不把任何备用资料传给调用者。 */
export function resolveUserProfile(role: RoleProfile, global: () => GlobalProfile, legacyName?: unknown) {
  if (role.source === "off") return { userCallName: "你" };
  const selected = role.source === "custom" ? role : global();
  // 仅在两处都从未配置时兼容旧库里的称呼。显式清空、关闭或改用独立资料后不再回退。
  const fallback = !role.revision && !selected.revision && typeof legacyName === "string" && legacyName.trim();
  return {
    userCallName: selected.profile.callName || fallback || "你",
    ...(role.knowledge === "known" && selected.profile.persona.trim() ? { userPersona: selected.profile.persona } : {}),
  };
}
