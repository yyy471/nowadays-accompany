import { z } from "zod";
import { spritePerformanceSchema } from "../domain/appearance.js";
import {
  diaryCreateSchema,
  diaryUpdateSchema,
  eventCorrectionSchema,
  memorySearchRequestSchema,
  summaryCorrectionSchema,
} from "../domain/memory.js";
import {
  modelServiceProbeSchema,
  modelServiceTestSchema,
} from "../domain/model.js";
import {
  MAX_REFERENCES_PER_MESSAGE,
  messageReferenceInputSchema,
} from "../domain/message-reference.js";
import { resourceKindSchema } from "../domain/resource.js";
import { imageServiceConfigSchema } from "../domain/image-service.js";
import { MAX_SCENE_IMAGE_REDRAW_PROMPT_CHARS } from "../domain/scene-image.js";
import {
  SCENE_IMAGE_CANDIDATE_KEYS,
  sceneImageNegativePromptSchema,
  sceneImageSettingsCandidateShape,
  sceneImageSettingsSchema,
} from "../domain/scene-image-settings.js";
import {
  manualDialoguePresetInputSchema,
  modelSamplingParamsSchema,
  narrationPovSchema,
  interiorityModeSchema,
  replyPacingSchema,
  guardrailRulesPatchSchema,
  roleBuiltinGroupsSchema,
  rolePresetItemOverrideSchema,
} from "../domain/dialogue-preset.js";
import { windowSceneStateSchema } from "../domain/scene-ledger.js";

const recordSchema = z.record(z.string(), z.unknown());

const definitionSchema = z
  .object({
    text: z.string().min(1).max(800_000),
    payload: recordSchema.optional(),
  })
  .strict();

export const createRoleSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200),
    definition: definitionSchema,
    state: recordSchema.optional(),
  })
  .strict();

export const updateDefinitionSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200).optional(),
    bio: z.string().optional(),
    definition: definitionSchema.optional(),
    expectedRevision: z.number().int().min(1).optional(),
  })
  .strict()
  .refine(
    (value) => value.bio !== undefined || value.displayName !== undefined || value.definition !== undefined,
    { message: "displayName、bio 或 definition 至少提供一项" },
  );

export const renameOutfitBodySchema = z
  .object({
    spritePerformances: z.record(z.string().uuid(), spritePerformanceSchema).optional(),
    assetNames: z.record(z.string().uuid(), z.string().trim().min(1).max(100)).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().max(500).nullable().optional(),
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.description !== undefined || Object.keys(value.assetNames ?? {}).length > 0 ||
      Object.keys(value.spritePerformances ?? {}).length > 0,
    { message: "请提供服饰、素材名称或差分演出设置" },
  );

export const putStateSchema = z
  .object({
    state: recordSchema,
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const createWindowSchema = z
  .object({
    kind: z.literal("custom").optional(),
    source: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

/** DL-203 / DL-210：窗口模式与场景账本设置，字段可选但至少提供一项，拒绝未知字段。 */
export const updateWindowSettingsSchema = z
  .object({
    dialogueMode: z.enum(["chat", "story"]).optional(),
    storyAutoContinue: z.boolean().optional(),
    /** null 清除显式覆写，恢复跟随对话模式；缺省保持原值。 */
    sceneLedgerEnabled: z.boolean().nullable().optional(),
    dialoguePresetId: z.union([z.literal("system"), z.string().uuid()]).optional(),
    dialoguePresetToggle: z.object({
      presetId: z.string().uuid(),
      itemId: z.string().trim().min(1).max(160),
      enabled: z.boolean(),
    }).strict().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.dialogueMode !== undefined ||
      value.storyAutoContinue !== undefined ||
      value.sceneLedgerEnabled !== undefined ||
      value.dialoguePresetId !== undefined ||
      value.dialoguePresetToggle !== undefined,
    { message: "至少提供一项窗口设置" },
  );

/** DL-210：整体保存窗口场景账本（含用户锁定区），可选乐观锁版本。
 * 生成中的窗口由服务层返回 409 WINDOW_GENERATING。
 */
export const updateWindowSceneStateSchema = z
  .object({
    state: windowSceneStateSchema,
    expectedVersion: z.number().int().min(0).optional(),
  })
  .strict();

export const importDialoguePresetBodySchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    data: z.unknown(),
  })
  .strict();

export const createDialoguePresetBodySchema = manualDialoguePresetInputSchema.strict();

export const updateDialoguePresetBodySchema = manualDialoguePresetInputSchema.strict();

export const createOrImportDialoguePresetBodySchema = z.union([
  importDialoguePresetBodySchema,
  createDialoguePresetBodySchema,
]);

export const updateRoleDialoguePresetSchema = z
  .object({
    presetId: z.union([z.literal("system"), z.string().uuid()]).optional(),
    applyTemplateDefaults: z.boolean().optional(),
    dialogueMode: z.enum(["chat", "story"]).optional(),
    storyAutoContinue: z.boolean().optional(),
    guardrailsEnabled: z.boolean().optional(),
    narrationPov: narrationPovSchema.optional(),
    interiority: interiorityModeSchema.optional(),
    replyPacing: replyPacingSchema.optional(),
    stripThinkingTags: z.boolean().optional(),
    sampling: modelSamplingParamsSchema.nullable().optional(),
    guardrailRules: guardrailRulesPatchSchema.optional(),
    builtinGroups: roleBuiltinGroupsSchema.optional(),
    itemOverrides: z.array(rolePresetItemOverrideSchema).max(400).optional(),
    toggleItem: z
      .object({
        presetId: z.string().uuid(),
        itemId: z.string().trim().min(1).max(160),
        enabled: z.boolean(),
        showInDialogue: z.boolean().optional(),
      })
      .strict()
      .optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const syncRoleDialoguePresetSchema = z
  .object({
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

/** DL-232：正文与有序附件组合发送；纯附件消息允许正文为空。 */
export const submitMessageSchema = z
  .object({
    content: z.string().max(200_000).optional(),
    channel: z.enum(["scene", "phone"]).optional(),
    /** 上传暂存接口返回的附件标识，按数组顺序记入消息。 */
    attachmentIds: z.array(z.uuid()).max(9).optional(),
    /** DL-232：对消息、已发送附件或文档位置的普通引用，与 replyToMessageId 解耦。 */
    references: z.array(messageReferenceInputSchema).max(MAX_REFERENCES_PER_MESSAGE).optional(),
    submissionId: z.string().min(1).max(128),
    source: z.string().trim().min(1).max(100).optional(),
    /** DL-208：答复动态「等你回复」时携带的提问消息编号。 */
    replyToMessageId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.content ?? "").trim().length > 0 || (value.attachmentIds?.length ?? 0) > 0,
    { message: "正文或附件至少提供一项" },
  );

/** DL-203：故事自动推进没有用户消息，只需提交标识幂等去重。 */
export const storyContinueSchema = z
  .object({
    submissionId: z.string().min(1).max(128),
  })
  .strict();

/**
 * DL-203：失败续写原位重试。
 * 服务端按存储里的最新失败意图定位，`intentId` 仅用于旧点击的过期保护。
 */
export const storyContinueRetrySchema = z
  .object({
    intentId: z.uuid().optional(),
  })
  .strict();

/**
 * DL-204：末轮用户消息只改正文，按消息编号定位，不接受提交标识或哈希。
 * 空白正文由存储层返回稳定的 CONTENT_REQUIRED 业务错误。
 */
export const editLatestMessageSchema = z
  .object({ content: z.string().min(1).max(200_000) })
  .strict();

/** DL-204：失败重试按消息编号定位当前目标，旧客户端的执行编号仍可选携带。 */
export const retryReplySchema = z
  .object({ executionId: z.uuid().optional() })
  .strict();

export const createResourceSchema = z
  .object({
    kind: resourceKindSchema,
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().optional(),
    config: recordSchema,
    /** 只写的模型服务密钥，创建时与资源同一事务保存。 */
    secret: z.string().min(1).max(4000).optional(),
    /** 新建前做过草稿连接测试时携带的记录编号，配置一致则绑定到新建资源。 */
    draftTestCallId: z.uuid().optional(),
    draftRouteTestIds: z.array(z.uuid()).max(100).optional(),
  })
  .strict();

export const updateResourceSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    config: recordSchema.optional(),
    /** 省略保留、null 清除、字符串替换。 */
    secret: z
      .union([z.string().min(1).max(4000), z.null()])
      .optional(),
    /** 编辑连接参数后做过草稿连接测试时携带的记录编号，配置一致则绑定到资源。 */
    draftTestCallId: z.uuid().optional(),
    draftRouteTestIds: z.array(z.uuid()).max(100).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.enabled !== undefined ||
      value.config !== undefined ||
      value.secret !== undefined,
    { message: "name、enabled、config 或 secret 至少提供一项" },
  );

const bindingSchema = z
  .object({
    capability: z.enum(["chat_model", "memory_model", "mcp", "skill"]),
    resourceId: z.uuid(),
    modelName: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const putBindingsSchema = z
  .object({
    bindings: z.array(bindingSchema).max(1000),
    // 页面并行编辑的乐观并发版本；省略表示按整表覆盖提交。
    expectedRevision: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const inputStateBodySchema = z
  .object({
    clientId: z.string().trim().min(1).max(128).optional(),
    typing: z.boolean(),
  })
  .strict();

export const sceneImageRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(128),
    layerMode: z.enum(["background", "full_scene"]).optional(),
    prompt: z.string().trim().min(1).max(MAX_SCENE_IMAGE_REDRAW_PROMPT_CHARS).optional(),
    negativePrompt: sceneImageNegativePromptSchema.optional(),
  })
  .strict();

const secretSchema = z.string().min(1).max(4000);

export const createImageServiceSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().optional(),
    config: imageServiceConfigSchema,
    secret: secretSchema.optional(),
  })
  .strict();

export const updateImageServiceSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    config: imageServiceConfigSchema.optional(),
    /** undefined 保留、null 清除、字符串替换。 */
    secret: secretSchema.nullable().optional(),
  })
  .strict();

export const imageServiceDraftSchema = z
  .object({
    serviceId: z.string().trim().min(1).max(100).optional(),
    config: imageServiceConfigSchema,
    secret: secretSchema.optional(),
  })
  .strict();

export const probeImageServiceSchema = imageServiceDraftSchema
  .extend({
    workflow: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

export const sceneImageSettingsBodySchema = sceneImageSettingsSchema.extend({
  baseOutfitPrompts: sceneImageSettingsCandidateShape.outfitPrompts.optional(),
});

export const sceneImageProbeBodySchema = z
  .object({
    serviceId: z.string().trim().min(1).max(100).optional(),
    serviceDraft: imageServiceDraftSchema.optional(),
    workflow: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict()
  .refine(
    (value) => !(value.serviceId !== undefined && value.serviceDraft !== undefined),
    { message: "serviceId 与 serviceDraft 不能同时提供" },
  );

const sceneImageCandidatePartialSchema = z
  .object(sceneImageSettingsCandidateShape)
  .partial()
  .strict();

export const sceneImagePreviewBodySchema = z
  .object({
    prompt: z.string().trim().max(2000).optional(),
    outfitId: z.string().trim().max(200).nullable().optional(),
    serviceDraft: imageServiceDraftSchema.optional(),
    settings: sceneImageCandidatePartialSchema.optional(),
    ...sceneImageCandidatePartialSchema.shape,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.settings !== undefined &&
      SCENE_IMAGE_CANDIDATE_KEYS.some((key) => value[key] !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["settings"],
        message: "settings 不能与平铺候选字段同时使用",
      });
    }
    const candidateServiceId = value.settings?.serviceId ?? value.serviceId;
    if (
      candidateServiceId !== undefined &&
      value.serviceDraft?.serviceId !== undefined &&
      candidateServiceId !== value.serviceDraft.serviceId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["serviceDraft"],
        message: "serviceId 与 serviceDraft.serviceId 不一致",
      });
    }
  });

export const sceneImageAnchorPromptBodySchema = z
  .object({
    target: z.enum(["base", "outfit"]),
    modelType: z.enum(["text2img", "img2img"]).optional(),
    outfitId: z.string().trim().min(1).max(200).optional(),
    previousPrompt: z.string().trim().max(2000).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.target === "outfit" && value.outfitId === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outfitId"],
        message: "target 为 outfit 时必须提供 outfitId",
      });
    }
  });

export const taskFinishBodySchema = z
  .object({
    status: z.enum(["completed", "failed"]),
    endReason: z.string().trim().min(1).max(2000),
  })
  .strict();

export const taskCancelBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

export const putWindowStageBodySchema = z
  .object({
    stageId: z.string().trim().min(1).max(64),
    stageLocked: z.boolean().optional(),
    expectedVersion: z.number().int().min(0).optional(),
  })
  .strict();

export const putWindowOpeningGreetingBodySchema = z
  .object({
    greetingId: z.string().trim().min(1).max(120).optional(),
    content: z.string().min(1).max(100_000).optional(),
    stageId: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.greetingId !== undefined ||
      (value.content !== undefined && value.content.trim().length > 0),
    { message: "greetingId 或 content 至少提供一项" },
  );

export const autonomyBudgetBodySchema = z
  .object({
    dailyLimit: z.number().int().min(1).max(1_000_000).optional(),
    unlimited: z.boolean(),
  })
  .strict();

export const autonomyWakeBodySchema = z
  .object({
    wakeAt: z.string().trim().min(1).max(64),
    intent: z.string().trim().min(1).max(2000),
  })
  .strict();

export const memorySearchBodySchema = memorySearchRequestSchema;
export const eventCorrectionBodySchema = eventCorrectionSchema;
export const summaryCorrectionBodySchema = summaryCorrectionSchema;
export const diaryCreateBodySchema = diaryCreateSchema;
export const diaryUpdateBodySchema = diaryUpdateSchema;
export const modelServiceConfigBodySchema = modelServiceProbeSchema;
export const modelServiceTestBodySchema = modelServiceTestSchema;

export const resourceModelTestSchema = z
  .object({
    model: z.string().trim().min(1).max(300),
  })
  .strict();

export type CreateRoleBody = z.infer<typeof createRoleSchema>;
export type UpdateDefinitionBody = z.infer<typeof updateDefinitionSchema>;
export type RenameOutfitBody = z.infer<typeof renameOutfitBodySchema>;
export type PutStateBody = z.infer<typeof putStateSchema>;
export type CreateWindowBody = z.infer<typeof createWindowSchema>;
export type UpdateWindowSettingsBody = z.infer<typeof updateWindowSettingsSchema>;
export type UpdateWindowSceneStateBody = z.infer<typeof updateWindowSceneStateSchema>;
export type CreateOrImportDialoguePresetBody = z.infer<typeof createOrImportDialoguePresetBodySchema>;
export type UpdateDialoguePresetBody = z.infer<typeof updateDialoguePresetBodySchema>;
export type UpdateRoleDialoguePresetBody = z.infer<typeof updateRoleDialoguePresetSchema>;
export type SyncRoleDialoguePresetBody = z.infer<typeof syncRoleDialoguePresetSchema>;
export type SubmitMessageBody = z.infer<typeof submitMessageSchema>;
export type EditLatestMessageBody = z.infer<typeof editLatestMessageSchema>;
export type StoryContinueBody = z.infer<typeof storyContinueSchema>;
export type StoryContinueRetryBody = z.infer<typeof storyContinueRetrySchema>;
export type CreateResourceBody = z.infer<typeof createResourceSchema>;
export type UpdateResourceBody = z.infer<typeof updateResourceSchema>;
export type PutBindingsBody = z.infer<typeof putBindingsSchema>;
export type MemorySearchBody = z.infer<typeof memorySearchBodySchema>;
export type EventCorrectionBody = z.infer<typeof eventCorrectionBodySchema>;
export type SummaryCorrectionBody = z.infer<typeof summaryCorrectionBodySchema>;
export type DiaryCreateBody = z.infer<typeof diaryCreateBodySchema>;
export type DiaryUpdateBody = z.infer<typeof diaryUpdateBodySchema>;
export type ModelServiceConfigBody = z.infer<typeof modelServiceConfigBodySchema>;
export type ModelServiceTestBody = z.infer<typeof modelServiceTestBodySchema>;
export type ResourceModelTestBody = z.infer<typeof resourceModelTestSchema>;
export type InputStateBody = z.infer<typeof inputStateBodySchema>;
export type SceneImageRequestBody = z.infer<typeof sceneImageRequestSchema>;
export type TaskFinishBody = z.infer<typeof taskFinishBodySchema>;
export type TaskCancelBody = z.infer<typeof taskCancelBodySchema>;
export type AutonomyBudgetBody = z.infer<typeof autonomyBudgetBodySchema>;
export type AutonomyWakeBody = z.infer<typeof autonomyWakeBodySchema>;
export type PutWindowStageBody = z.infer<typeof putWindowStageBodySchema>;
export type PutWindowOpeningGreetingBody = z.infer<typeof putWindowOpeningGreetingBodySchema>;
