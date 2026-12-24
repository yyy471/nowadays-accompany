import { z } from "zod";
import { writingSelection } from "./writing-style.js";
import {
  voiceCapabilitiesSchema,
  voiceEnginesSchema,
  voiceLanguageCodeSchema,
} from "./voice-capabilities.js";
import {
  modelSamplingParamsSchema,
  narrationPovSchema,
  interiorityModeSchema,
  replyPacingSchema,
  guardrailRulesPatchSchema,
  roleBuiltinGroupsSchema,
  rolePresetItemOverrideSchema,
} from "./dialogue-preset.js";

const voiceProtocolSchema = z.enum(["indextts", "nowadays-tts-v1"]);
const ttsEngineSchema = z.string().trim().min(1).max(64).nullable().optional();
const voiceSpeedSchema = z.number().min(0.1).max(10);
const voiceSourceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("reference"),
      referenceAssetId: z.string().min(1).max(200).nullable().optional(),
      referenceMode: z.string().min(1).max(100).nullable().optional(),
      referenceText: z.string().min(1).max(2000).nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("preset"),
      voiceId: z.string().min(1).max(200),
    })
    .strict(),
]);

export const voiceCandidateShape = {
  serviceId: z.string().trim().min(1).max(200).nullable().optional(),
  baseUrl: z.string().min(1).max(2000).optional(),
  protocol: voiceProtocolSchema.optional(),
  ttsEngine: ttsEngineSchema,
  engines: voiceEnginesSchema.nullable().optional(),
  defaultEngine: ttsEngineSchema,
  voiceSource: voiceSourceSchema.optional(),
  referenceAssetId: z.string().min(1).max(200).nullable().optional(),
  capabilities: voiceCapabilitiesSchema.nullable().optional(),
  language: voiceLanguageCodeSchema.optional(),
  speed: voiceSpeedSchema.optional(),
  emoAlpha: z.number().min(0).max(1).optional(),
} as const;

export const saveVoiceSchema = z
  .object({
    ...voiceCandidateShape,
  })
  .strict()
  .superRefine((value, context) => {
    const hasServiceId =
      typeof value.serviceId === "string" && value.serviceId.trim().length > 0;
    const hasBaseUrl =
      typeof value.baseUrl === "string" && value.baseUrl.length > 0;
    if (!hasServiceId && !hasBaseUrl) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["serviceId"],
        message: "必须选择全局语音服务或提供语音服务地址",
      });
    }
  });

export const updateRoleDialoguePresetSchema = z
  .object({
    writing: writingSelection.nullable().optional(),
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
