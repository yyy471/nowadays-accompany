import { z } from "zod";
import { illustrationPresets } from "./illustration-style.js";

export const roleArtStyle = z.object({
  preset: z.enum([...illustrationPresets, "portrait"] as const),
  detail: z.string().trim().max(600).optional(),
}).strict();

export const SCENE_IMAGE_MODEL_TYPES = ["text2img", "img2img"] as const;
export type SceneImageModelType = (typeof SCENE_IMAGE_MODEL_TYPES)[number];

const promptSchema = z.string().trim().max(2000);
export const sceneImageNegativePromptSchema = promptSchema;
export const DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT = [
  "low quality", "blurry", "low resolution", "bad anatomy", "extra fingers",
  "missing fingers", "fused fingers", "extra arms", "extra legs", "duplicated character",
  "deformed hands", "asymmetrical eyes", "distorted face", "unnatural body proportions",
  "stiff pose", "poorly drawn clothes", "simple flat background", "messy composition",
  "excessive bloom", "harsh shadows", "oversaturated colors", "plastic skin", "3d render",
  "photorealism", "chibi proportions", "text", "watermark", "signature", "cropped head", "cropped feet",
].join(", ");

export const workflowFields = ["prompt", "negativePrompt", "image", "width", "height", "seed", "steps", "cfg", "modelPath", "sampler", "scheduler"] as const;
export const workflowKinds = ["person", "background", "reference"] as const;
export type WorkflowKind = typeof workflowKinds[number];
export interface WorkflowCheck {
  kind: WorkflowKind;
  source: "bound" | "legacy" | "builtin" | null;
  name: string | null;
  digest: string | null;
  outputNodeId: string | null;
  status: "ready" | "invalid" | "unchecked" | "unbound";
  missingNodes: string[];
  issues: string[];
  unchecked: string[];
}
const workflowSlotSchema = z.object({
  name: z.string().trim().min(1).max(512),
  source: z.enum(["server", "file"]),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  graph: z.record(z.string(), z.unknown()),
  output: z.string().min(1).max(100),
  mapping: z.partialRecord(z.enum(workflowFields), z.string().min(3).max(256)),
  negativeMode: z.enum(["keep", "append", "replace"]),
}).strict();
export type WorkflowSlot = z.infer<typeof workflowSlotSchema>;

/** 草稿预览与正式保存共用的字段定义（无默认值，便于部分覆盖合并）。 */
export const sceneImageSettingsCandidateShape = {
  serviceId: z.string().trim().min(1).max(100),
  modelType: z.enum(SCENE_IMAGE_MODEL_TYPES),
  autoGenerateEnabled: z.boolean(),
  autoCooldownMinutes: z.number().int().min(0).max(10080),
  /** MOSS-Image 的本地模型目录，写入工作流加载节点的 model_path。 */
  modelPath: z.string().trim().min(1).max(2000),
  /** 角色基础锚点提示词：脸型、发型、发色、瞳色等跨场景特征。 */
  basePrompt: promptSchema,
  artStyle: roleArtStyle.nullable().optional(),
  useVisualDirector: z.boolean().optional(),
  negativePrompt: sceneImageNegativePromptSchema,
  /** 按服饰记录的锚点提示词，键为 outfitId。 */
  outfitPrompts: z.record(
    z.string().max(200),
    z.string().trim().max(1000),
  ),
  width: z.number().int().min(256).max(2048).multipleOf(16),
  height: z.number().int().min(256).max(2048).multipleOf(16),
  steps: z.number().int().min(1).max(150),
  cfg: z.number().min(0).max(30),
  sampler: z.string().trim().min(1).max(100),
  scheduler: z.string().trim().min(1).max(100),
  /** null 表示每次随机，便于同一句台词得到不同画面。 */
  seed: z.number().int().min(0).max(2_147_483_647).nullable(),
  /** 自定义工作流（ComfyUI API 格式）；null 用内置 MOSS-Image 模板。 */
  workflows: z.partialRecord(z.enum(workflowKinds), workflowSlotSchema).nullable().optional(),
  workflow: z.record(z.string(), z.unknown()).nullable(),
  /** 输出节点 id；null 时自动找 SaveImage。 */
  outputNodeId: z.string().trim().max(100).nullable(),
} as const;

export const SCENE_IMAGE_CANDIDATE_KEYS = [
  "serviceId",
  "modelType",
  "autoGenerateEnabled",
  "autoCooldownMinutes",
  "modelPath",
  "basePrompt",
  "artStyle",
  "useVisualDirector",
  "negativePrompt",
  "outfitPrompts",
  "width",
  "height",
  "steps",
  "cfg",
  "sampler",
  "scheduler",
  "seed",
  "workflow",
  "workflows",
  "outputNodeId",
] as const;

export const sceneImageSettingsSchema = z
  .object({
    ...sceneImageSettingsCandidateShape,
    autoGenerateEnabled:
      sceneImageSettingsCandidateShape.autoGenerateEnabled.default(false),
    autoCooldownMinutes:
      sceneImageSettingsCandidateShape.autoCooldownMinutes.default(30),
    modelPath: sceneImageSettingsCandidateShape.modelPath.default("moss_image_sft_int8_convrot.safetensors"),
    basePrompt: promptSchema.default(""),
    negativePrompt: sceneImageNegativePromptSchema.default(DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT),
    outfitPrompts: sceneImageSettingsCandidateShape.outfitPrompts.default({}),
    width: sceneImageSettingsCandidateShape.width.default(1024),
    height: sceneImageSettingsCandidateShape.height.default(1024),
    steps: sceneImageSettingsCandidateShape.steps.default(25),
    cfg: sceneImageSettingsCandidateShape.cfg.default(2.5),
    sampler: sceneImageSettingsCandidateShape.sampler.default("er_sde"),
    scheduler: sceneImageSettingsCandidateShape.scheduler.default("simple"),
    seed: sceneImageSettingsCandidateShape.seed.default(null),
    workflow: sceneImageSettingsCandidateShape.workflow.default(null),
    outputNodeId: sceneImageSettingsCandidateShape.outputNodeId.default(null),
  })
  .strict();

type ParsedSceneImageSettings = z.infer<typeof sceneImageSettingsSchema>;
type AutoSettingsKeys = "autoGenerateEnabled" | "autoCooldownMinutes";
export type SceneImageSettingsInput = Omit<ParsedSceneImageSettings, AutoSettingsKeys> &
  Partial<Pick<ParsedSceneImageSettings, AutoSettingsKeys>>;

export interface SceneImageSettingsRecord extends SceneImageSettingsInput {
  roleId: string;
  updatedAt: string;
}

/** 角色生图配置的读视图：附带所绑定服务的展示信息，便于页面判断可用性。 */
export interface SceneImageSettingsView {
  workflowChecks?: WorkflowCheck[];
  settings: SceneImageSettingsRecord | null;
  defaultNegativePrompt: string;
  service: {
    serviceId: string;
    name: string;
    enabled: boolean;
    baseUrl: string;
  } | null;
  configured: boolean;
}

export interface SceneImagePreviewResult {
  mediaType: string;
  width: number;
  height: number;
  byteSize: number;
  /** 测试样图只在配置流程里看，不写入过场图历史。 */
  dataBase64: string;
  prompt: string;
}

export type AnchorPromptTarget = "base" | "outfit" | "style" | "base-style" | "appearance";

export interface SceneImageAnchorPromptResult {
  target: AnchorPromptTarget;
  style?: string;
  outfitId: string | null;
  prompt: string;
  source: {
    kind: "uploaded" | "outfit_asset";
    fileName: string;
    outfitId: string | null;
    outfitName: string | null;
  };
}
