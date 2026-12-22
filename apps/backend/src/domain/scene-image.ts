import { z } from "zod";
import type { MessageSegmentRecord } from "./conversation.js";
import type { ImageServiceProtocol } from "./image-service.js";
import type { SceneImageSettingsRecord } from "./scene-image-settings.js";
import type { SceneChangeFlags, WindowSceneState } from "./scene-ledger.js";

/** 过场图触发来源：用户从指定回复发起，或整轮完成后由系统判断。 */
export type SceneImageTrigger = "manual" | "auto";

/** 纯背景图只覆盖背景层；整幅图临时覆盖背景与立绘两层。 */
export type SceneImageLayerMode = "background" | "full_scene";

export type SceneImageStatus =
  | "queued"
  | "planning"
  | "generating"
  | "succeeded"
  | "skipped"
  | "failed";

export const SCENE_IMAGE_LAYER_MODES: readonly SceneImageLayerMode[] = [
  "background",
  "full_scene",
];

export const SCENE_IMAGE_TERMINAL_STATUSES: readonly SceneImageStatus[] = [
  "succeeded",
  "skipped",
  "failed",
];

// 可重新提交最大出镜人数下已经拼装的完整提示词。
export const MAX_SCENE_IMAGE_REDRAW_PROMPT_CHARS = 64_000;

/** 本镜头实际入画的人物。服饰跟随同一人保存，防止多人画面串衣。 */
export const sceneCastSchema = z.array(z.object({
  name: z.string().trim().min(1).max(100),
  appearance: z.string().trim().max(2000),
  clothing: z.string().trim().max(1000),
})).max(16);
export type SceneCast = z.infer<typeof sceneCastSchema>;

/**
 * 镜头尺度档位：决定拼装模板与规划规则。
 *
 * - `daily`：日常／叙事镜头，保持第一人称演出视角，背景参与叙事；
 * - `intimate`：亲密镜头，允许局部身体入画，并要求焦点不被遮挡；
 * - `explicit`：露骨镜头，在亲密规则上再要求明确可见部位与解剖词。
 */
export type ShotTone = "daily" | "intimate" | "explicit";

/** 焦点槽位：把「谁是主体、占多少画面、是否被遮挡」从散文变成可校验字段。 */
export interface SceneFocus {
  subject: string;
  region?: string | undefined;
  position?: string | undefined;
  ratio?: string | undefined;
  occlusion?: string | undefined;
}

export interface SceneCharacterAction {
  name: string;
  position: string;
  action: string;
  expression?: string | undefined;
  gaze?: string | undefined;
  holding?: string | undefined;
}

/** 规划模型的结构化镜头四字段；焦点为新增槽位。 */
export interface SceneShot {
  scene: string;
  characterActions: SceneCharacterAction[];
  composition: string;
  lighting: string;
  focus?: SceneFocus | undefined;
}

export interface SceneImagePlanRecord {
  description: string;
  /** 实际送往生图服务的完整正向提示词，供重绘弹窗预填并支持手工微调。 */
  finalPrompt?: string;
  /** 结构化镜头与尺度；只有模型规划器产出，固定规划器与旧数据没有。 */
  shot?: SceneShot;
  shotTone?: ShotTone;
  /** 从任务快照恢复的负向词，旧记录可回退到当前角色配置。 */
  negativePrompt?: string;
  negativePromptSource?: "snapshot" | "role";
  /** 为 true 时跳过模板拼接，直接使用 finalPrompt/description 原样生图。 */
  rawPrompt?: boolean;
  cast?: SceneCast;
  layerMode: SceneImageLayerMode;
  startSegmentId: string;
  endSegmentId: string;
}

export interface SceneImageResultRecord {
  assetId: string;
  mediaType: string;
  width: number;
  height: number;
  byteSize: number;
  createdAt: string;
}

/** 受管图片记录：相对路径只在后端使用，不通过接口暴露。 */
export interface SceneImageAssetRecord extends SceneImageResultRecord {
  taskId: string;
  roleId: string;
  windowId: string;
  messageId: string;
  relativePath: string;
}

export interface SceneImageTaskRecord {
  taskId: string;
  roleId: string;
  windowId: string;
  messageId: string;
  executionId: string;
  trigger: SceneImageTrigger;
  layerMode: SceneImageLayerMode;
  startSegmentId: string;
  endSegmentId: string;
  status: SceneImageStatus;
  attempt: number;
  plan: SceneImagePlanRecord | null;
  errorCode: string | null;
  errorSummary: string | null;
  result: SceneImageResultRecord | null;
  createdAt: string;
  updatedAt: string;
}

/** 目标轮之前的一轮对话，用于规划器理解场景来龙去脉。 */
export interface SceneImageContextMessage {
  sender: "user" | "assistant";
  content: string;
  sequence?: number;
}

/** 目标回复实际使用的服饰；参考图是否存在由后端判定，不暴露路径。 */
export interface SceneImageOutfitInput {
  outfitId: string | null;
  name: string | null;
  description: string | null;
  hasCharacterReference: boolean;
}

/**
 * 过场图规划使用的窗口场景快照（DL-210 阶段 3）。
 *
 * 最新一轮使用窗口当前账本（用户面板手改立即可见），历史轮次使用该条助手
 * 消息保存的场景快照，避免后来更换的地点／服装倒灌进旧轮次。
 */
export interface SceneImageSnapshotContext {
  state: WindowSceneState;
  changeFlags: SceneChangeFlags | null;
}

export interface SceneImagePlannerInput {
  useVisualDirector?: boolean;
  artDirection?: string | undefined;
  trigger?: SceneImageTrigger;
  roleId: string;
  windowId: string;
  messageId: string;
  executionId: string;
  content: string;
  segments: readonly MessageSegmentRecord[];
  outfit: SceneImageOutfitInput;
  segmentOutfits?: Array<{ outfitId: string; name: string; clothing: string }>;
  context: readonly SceneImageContextMessage[];
  textAnchors?: {
    roleName: string;
    appearance: string;
    clothing: string;
    previousScene: { cast: SceneCast; sequence: number; outfitId: string | null } | null;
  };
  requestedLayerMode: SceneImageLayerMode | null;
  canvas?: { width: number; height: number };
  /** 窗口场景账本快照；未启用场景账本或旧数据缺失时为空。 */
  sceneSnapshot?: SceneImageSnapshotContext | null;
}

/** 画面规划端口。模型规划与固定规划都实现该端口，缺绑定时可回退。 */
export class SceneImageNotSelected extends Error {}

export interface SceneImagePlannerPort {
  plan(
    input: SceneImagePlannerInput,
    signal?: AbortSignal,
  ): Promise<SceneImagePlanRecord>;
}

/** 生图参考图：首版只用目标回复保存的角色服饰素材。 */
export interface SceneImageReferenceImage {
  role: "character";
  mediaType: string;
  data: Buffer;
}

/** 生成器在任务接收时固定的运行配置；settings 为 null 表示当时未配置真实服务。 */
export interface SceneImageConfigSnapshot {
  version: 1;
  settings: SceneImageSettingsRecord | null;
  service: {
    protocol: ImageServiceProtocol;
    referenceLimit?: number;
    baseUrl: string;
    timeoutMs: number | null;
  } | null;
  /**
   * 图生图任务接收时固定的服饰参考图。队列或规划期间参考图被热替换时，
   * 本次任务仍按这份快照读取旧文件，清理等任务结算后再进行。
   */
  pinnedReferences?: Record<string, {
    assetId: string;
    relativePath: string;
    mediaType: string;
  }>;
  /** 用户在重绘弹窗中手工编辑的完整正向提示词；存在时跳过模型规划。 */
  customPrompt?: string;
}

export interface SceneImageGenerationInput {
  roleId: string;
  prompt: string;
  rawPrompt?: boolean;
  cast?: SceneCast;
  layerMode: SceneImageLayerMode;
  /** 结构化镜头与尺度；缺失时退回旧的四段拼装，保持旧行为。 */
  shot?: SceneShot;
  shotTone?: ShotTone;
  /** 实际画布尺寸，用于构图节的固定句；缺省取设置里的宽高。 */
  canvas?: { width: number; height: number };
  /** 目标回复实际使用的服饰；生成器据此取该服饰的锚点提示词。 */
  outfit: SceneImageOutfitRef;
  /** 任务接收时固定的配置；缺省时按当前配置解析。 */
  config?: SceneImageConfigSnapshot | null;
  /** 只在整幅图模式下提供；纯背景图不传角色参考。 */
  references?: readonly SceneImageReferenceImage[];
  signal?: AbortSignal;
}

export interface SceneImageOutfitRef {
  outfitId: string | null;
  name: string | null;
  description: string | null;
}

export interface GeneratedSceneImage {
  referenceGuidance?: string;
  data: Buffer;
  mediaType: string;
  width: number;
  height: number;
}

/** 生图适配端口。首轮使用本地假生成器，真实服务在适配时固定。 */
export interface SceneImageGeneratorPort {
  /** 任务接收时固定当前生效配置；没有可固定的配置时返回 null。 */
  lock?(roleId: string): SceneImageConfigSnapshot | null;
  generate(input: SceneImageGenerationInput): Promise<GeneratedSceneImage>;
}
