import { z } from "zod";

// 辅助场记是用户在本机授予的独立选择，不能由角色卡、预设和普通模型绑定打开。
const revision = z.number().int().nonnegative();
const target = {
  resourceId: z.string().trim().min(1).max(200),
  modelName: z.string().trim().min(1).max(200).regex(/^[^\p{C}]+$/u),
};
export const saveSceneAssistantSchema = z.discriminatedUnion("enabled", [
  z.strictObject({ expectedRevision: revision, enabled: z.literal(false) }),
  z.strictObject({ expectedRevision: revision, enabled: z.literal(true), ...target }),
]);
export type SaveSceneAssistant = z.infer<typeof saveSceneAssistantSchema>;
export const sceneAssistantRecord = z.strictObject({
  revision, enabled: z.boolean(), resourceId: target.resourceId.nullable(), modelName: target.modelName.nullable(),
  targetKey: z.string().min(1).nullable(),
});
export type SceneAssistantRecord = z.infer<typeof sceneAssistantRecord>;
export type SceneAssistantView = Omit<SceneAssistantRecord, "targetKey"> & {
  status: "off" | "enabled" | "unavailable";
};
