import { z } from "zod";

/** 目录仅公开型号、思考能力判断所需的服务信息与不透明的连接标识。地址和鉴权留在宿主。 */
export const modelIdentity = z.object({
  resourceId: z.string().trim().min(1).max(160),
  modelName: z.string().trim().min(1).max(300),
  endpoint: z.string().regex(/^[a-f0-9]{32}$/).optional(),
}).strict();
export type ModelIdentity = z.infer<typeof modelIdentity>;
export const referenceLimit = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
export type ReferenceLimit = z.infer<typeof referenceLimit>;
export type ModelUse = "text" | "image";
interface ModelLimits {
  declaredLevels?: readonly string[];
  provider?: import("./model-providers.js").ModelProvider;
  maxOutputTokens?: number;
  contextWindowTokens?: number;
}
export interface ModelSource extends ModelLimits {
  name: string;
  resourceId: string;
  endpoint: string;
  protocol: string;
  enabled: boolean;
  uses: ModelUse[];
}
export interface ModelChoice extends ModelIdentity, ModelLimits {
  name: string;
  protocol: string;
  kind: ModelUse;
  endpoint: string;
  referenceLimit: ReferenceLimit;
  origin: "default" | "custom" | "legacy";
  enabled: boolean;
}
export interface DirectorySnapshot {
  services: ModelSource[];
  models: ModelChoice[];
  director: ModelIdentity | null;
}
export const directoryEdit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), model: modelIdentity.required(), kind: z.enum(["text", "image"]), referenceLimit }).strict(),
  z.object({ action: z.literal("remove"), model: modelIdentity.required(), kind: z.enum(["text", "image"]) }).strict(),
  z.object({ action: z.literal("director"), model: modelIdentity.required().nullable() }).strict(),
]);
export type DirectoryEdit = z.infer<typeof directoryEdit>;

export function identity({ resourceId, modelName, endpoint }: ModelIdentity): ModelIdentity {
  return { resourceId, modelName, ...(endpoint && { endpoint }) };
}

export function matchesModel(choice: ModelIdentity, selection: ModelIdentity | undefined | null) {
  return !!selection && selection.resourceId === choice.resourceId && selection.modelName === choice.modelName &&
    (!selection.endpoint || choice.endpoint === selection.endpoint);
}

export function modelOption(models: readonly ModelChoice[], kind: ModelUse, selection?: ModelIdentity | null) {
  return models.find(m => m.enabled && m.kind === kind && matchesModel(m, selection));
}

export function storyImageLimit(model: ModelChoice) {
  // 故事使用独立内置纯文字工作流，不继承某个陪伴角色绑定的图生图工作流。
  return model.protocol === "comfyui" ? 0 : model.referenceLimit;
}
