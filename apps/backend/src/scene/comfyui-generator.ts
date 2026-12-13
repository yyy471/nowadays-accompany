import { generateCloudImage } from "../model/cloud-media.js";
import { bindWorkflow } from "./workflow-library.js";
import { randomInt } from "node:crypto";
import {
  AppError,
  ImageGenerationTimeoutError,
  ImageServiceDisabledError,
  SceneImageNotConfiguredError,
  SceneImageServiceChangedError,
} from "../domain/errors.js";
import {
  imageServiceSiteIdentity,
  type ImageServiceRecord,
} from "../domain/image-service.js";
import type {
  GeneratedSceneImage,
  SceneCast,
  SceneFocus,
  SceneImageConfigSnapshot,
  SceneImageGenerationInput,
  SceneImageGeneratorPort,
  SceneImageLayerMode,
  SceneImageReferenceImage,
  SceneShot,
  ShotTone,
} from "../domain/scene-image.js";
import type { SceneImageSettingsRecord } from "../domain/scene-image-settings.js";
import { ComfyUiClient } from "./comfyui-client.js";
import {
  applyWorkflowParams,
  backgroundBranch,
  defaultComfyWorkflow,
  parseComfyWorkflow,
  referenceWorkflow,
  type ComfyWorkflow,
} from "./comfyui-workflow.js";

export interface SceneImageRuntime {
  settings: SceneImageSettingsRecord;
  service: ImageServiceRecord;
  token: string | undefined;
}

export interface SceneImageRuntimeSource {
  getSettings(roleId: string): SceneImageSettingsRecord | null;
  /** 只读服务记录，不解析凭据；用于任务接收时固定配置与展示。 */
  findServiceRecord(serviceId: string): ImageServiceRecord | null;
  findService(serviceId: string): {
    record: ImageServiceRecord;
    token: string | undefined;
  } | null;
}

const DEFAULT_GENERATION_TIMEOUT_MS = 180_000;

export const SCENE_PAINTING_STYLE = "精致唯美的日系动画电影插画，具有高完成度数字插画的细腻质感。线稿纤细柔和，边缘清晰，采用轻盈柔润的数字绘色，细致的色彩渐变与层叠的明暗自然交融，材质的细节丰富而干净。环境精致通透并保有自然的空间深度，前景与背景色调协调，绘制质感一致。";
export const CHARACTER_PAINTING_STYLE = "人物的眼睫和眼角勾勒细致，眼睛有多层透明色泽与细小高光，发丝精细分层，皮肤明暗过渡柔和。";

/** ① 节：人物是绝对视觉中心，背景降权；两档共用同一画风，只差接触尺度一句。 */
export const SCENE_SUBJECT_PRIORITY = "人物是整幅画面的绝对视觉中心，绘制精度明显高于背景；画面整体温柔、清新而富有生活气息。";
export const SCENE_CONTACT_ALLOWANCE = "画面允许呈现明确的身体接触与裸露，不回避肌肤与潮湿细节。";
/** ⑧ 节：固定收口句，避免每张图结尾措辞漂移。 */
export const SCENE_CLOSING_DAILY = "最终效果是一幅精致、明亮、温柔、充满人物魅力的高品质日系二次元插画。";
export const SCENE_CLOSING_INTIMATE = "最终效果是一幅精致、明亮、亲密而富有肌理的高品质日系二次元插画，肌肤质感与湿润细节清晰可辨。";

/** 每节字数上限；超出即截断，保证总长可控、关键词不被稀释。 */
const SECTION_LIMITS = {
  persona: 420,
  outfit: 420,
  action: 420,
  scene: 420,
  lighting: 260,
  composition: 260,
} as const;

function trimSection(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`;
}

/** 相机模板：焦点区默认放在画面中下部，避免模型把主体顶到边缘。 */
function focusSentence(focus: SceneFocus | undefined): string {
  if (focus === undefined) {
    return "";
  }
  const region = focus.region === undefined ? "" : `（${focus.region}）`;
  const parts = [
    focus.position === undefined ? "" : `位于${focus.position}`,
    focus.ratio === undefined ? "" : `约占${focus.ratio}`,
    focus.occlusion === undefined ? "" : focus.occlusion,
  ].filter(Boolean);
  return `焦点=${focus.subject}${region}${parts.length === 0 ? "" : "，" + parts.join("，")}。`;
}

function aspectWord(width: number, height: number): string {
  if (height > width * 1.15) {
    return `${width}×${height} 竖版构图`;
  }
  if (width > height * 1.15) {
    return `${width}×${height} 横版构图`;
  }
  return `${width}×${height} 方图构图`;
}

export interface ShotPromptInput {
  settings: Pick<SceneImageSettingsRecord, "basePrompt" | "modelType">;
  layerMode: SceneImageLayerMode;
  shot: SceneShot;
  cast?: SceneCast | undefined;
  tone: ShotTone;
  width: number;
  height: number;
}

/**
 * 八节模板拼装：画风 → 人物设定 → 服装设计 → 人物动作 → 背景场景 → 光影 → 构图 → 收口。
 *
 * 与旧四段拼装的差别：
 * - 每节带【】标题，模型能按段读取，不会把服装事实重复三次；
 * - 逐人使用定格时可见的外观与服装，无人物规划时仅复用基础外貌；
 * - 焦点（主体/占比/遮挡）从散文变成必有槽位，亲密档额外要求肢体只入画边缘；
 * - 每节与整串都有字数上限，避免关键词被稀释。
 */
export function composeShotImagePrompt(input: ShotPromptInput): string {
  const { shot, tone } = input;
  const cast = input.cast ?? [];
  const mainName = cast[0]?.name ?? "";
  const mainAction = shot.characterActions.find((entry) => entry.name === mainName);
  const appearance = input.cast === undefined ? input.settings.basePrompt.trim()
    : cast.map(person => [person.name, person.appearance].filter(Boolean).join("，")).join("；");
  const persona = [
    stripTail(appearance),
    mainAction?.expression === undefined ? "" : `此刻神情是${mainAction.expression}`,
    CHARACTER_PAINTING_STYLE,
  ].filter(Boolean).join("。");

  const outfit = cast.filter(person => person.clothing.trim()).map(person => `${person.name}：${person.clothing.trim()}`).join("；");

  const actionLines = shot.characterActions.map((entry) => {
    const tail = [entry.expression, entry.gaze, entry.holding].filter(Boolean);
    return `${entry.name}：${entry.position}，${entry.action}${tail.length === 0 ? "" : "；" + tail.join("，")}`;
  });
  const actionConstraint =
    tone === "daily"
      ? "画面中已经入画的手、肩、膝保持本来的自然位置，不要为了构图额外生成画面里不存在的手；这些肢体不得遮挡主体的五官、手部与重点动作。"
      : "入画的肢体一律位于画面边缘，不得穿过焦点区域；任何手、膝、肩都不得遮挡或压住焦点部位；不要生成画面中不存在的额外肢体。";

  const background = `${stripTail(shot.scene)}。背景结构可信，但对比度、饱和度与清晰度低于人物。`;
  const lighting = `${stripTail(shot.lighting)}${lightingDetailSuffix(tone)}`;
  const composition = [
    aspectWord(input.width, input.height),
    stripTail(shot.composition),
    focusSentence(shot.focus),
  ].filter(Boolean).join("；") + "。";

  const sections = [
    [SCENE_PAINTING_STYLE, SCENE_SUBJECT_PRIORITY, tone === "daily" ? "" : SCENE_CONTACT_ALLOWANCE].filter(Boolean).join(""),
    `【人物设定】${trimSection(persona, SECTION_LIMITS.persona)}`,
    outfit ? `【服装设计】${trimSection(outfit, SECTION_LIMITS.outfit)}` : "",
    `【人物动作】${trimSection([...actionLines, actionConstraint].join("\n"), SECTION_LIMITS.action)}`,
    `【背景场景】${trimSection(background, SECTION_LIMITS.scene)}`,
    `【光影与画面】${trimSection(lighting, SECTION_LIMITS.lighting)}`,
    `【构图要求】${trimSection(composition, SECTION_LIMITS.composition)}`,
    tone === "daily" ? SCENE_CLOSING_DAILY : SCENE_CLOSING_INTIMATE,
  ];
  return sections.filter((section) => section.trim() !== "").join("\n\n");
}

/** 去掉句尾标点，避免拼装时出现「。。」「，。」这类重复。 */
function stripTail(text: string): string {
  return text.trim().replace(/[。．.!！，,；;、]+$/u, "");
}

function lightingDetailSuffix(tone: ShotTone): string {
  return tone === "daily"
    ? "发梢与眼睛保留细微高光，材质反射柔和，不过度锐化。"
    : "发梢、眼睛与肌肤保留细微高光，湿润与汗意处有柔和反射，不过度锐化。";
}


/** 四段使用同一画法。已解析的出镜人物完整替换默认锚点。 */
export function composeSceneImagePrompt(
  settings: Pick<SceneImageSettingsRecord, "basePrompt" | "modelType">,
  layerMode: SceneImageLayerMode,
  outfitPrompt: string,
  sceneText: string,
  cast?: SceneCast,
): string {
  if (settings.modelType === "img2img") {
    return layerMode === "background" ? sceneText.trim()
      : [settings.basePrompt.trim(), sceneText.trim(), ...((cast ?? []).filter(person => person.clothing.trim())
        .map(person => `${person.name}的当下服饰：${person.clothing.trim()}`))].filter(Boolean).join("，");
  }
  if (layerMode === "background" || cast?.length === 0) {
    return [SCENE_PAINTING_STYLE, sceneText.trim()].filter(Boolean).join("\n");
  }
  const appearance = cast === undefined ? settings.basePrompt.trim()
    : cast.map(person => [person.name, person.appearance].filter(Boolean).join("，")).join("；");
  const clothing = cast === undefined ? outfitPrompt.trim()
    : cast.filter(person => person.clothing).map(person => `${person.name}，${person.clothing}`).join("；");
  const portrait = appearance ? appearance.replace(/[。；，]+$/u, "") + "。" + CHARACTER_PAINTING_STYLE : CHARACTER_PAINTING_STYLE;
  return [SCENE_PAINTING_STYLE, portrait, clothing, sceneText.trim()].filter(Boolean).join("\n");
}

/** 计算最终送往生图服务的正向提示词；rawPrompt 为 true 或无真实配置时原样返回。 */
export function resolveSceneImageGenerationPrompt(input: {
  settings: Pick<
    SceneImageSettingsRecord,
    "basePrompt" | "modelType" | "width" | "height"
  > | null | undefined;
  layerMode: SceneImageLayerMode;
  prompt: string;
  cast?: SceneCast | undefined;
  rawPrompt?: boolean | undefined;
  /** 结构化镜头；提供时走八节模板，缺省时保持旧四段拼装。 */
  shot?: SceneShot | undefined;
  shotTone?: ShotTone | undefined;
  canvas?: { width: number; height: number } | undefined;
}): string {
  const trimmed = input.prompt.trim();
  if (input.rawPrompt || !input.settings) {
    return trimmed;
  }
  // 有结构化镜头时用八节模板：已规划的人物服饰完整替换默认锚点。
  if (
    input.settings.modelType === "text2img" &&
    input.layerMode === "full_scene" &&
    input.shot !== undefined && input.cast?.length !== 0
  ) {
    const width = input.canvas?.width ?? input.settings.width;
    const height = input.canvas?.height ?? input.settings.height;
    return composeShotImagePrompt({
      settings: input.settings,
      layerMode: input.layerMode,
      shot: input.shot,
      cast: input.cast,
      tone: input.shotTone ?? "daily",
      width,
      height,
    });
  }
  return composeSceneImagePrompt(
    input.settings,
    input.layerMode,
    "",
    trimmed,
    input.cast,
  );
}

export interface SceneImageLayerAvailability {
  layers: SceneImageLayerMode[];
  unavailable: Array<{ layer: SceneImageLayerMode; reason: string }>;
}

/**
 * 只按已保存配置与实际工作流判定可用图层，规则与
 * `ComfyUiImageGenerator.generate` 保持一致：
 * - 文生图两层都可用；
 * - 图生图的纯背景依赖独立背景分支，未配置时回退 MOSS-Image 内置模板；
 * - 图生图的整幅图依赖带 LoadImage 的图生图工作流与目标服饰参考图。
 * `reason` 为可直接展示的中文说明，不包含路径、地址或凭据。
 */
export function availableSceneImageLayers(
  settings: Pick<
    SceneImageSettingsRecord,
    "modelType" | "workflow" | "outputNodeId" | "modelPath" | "workflows"
  >,
  hasReference: boolean,
): SceneImageLayerAvailability {
  const layers: SceneImageLayerMode[] = [];
  const unavailable: Array<{ layer: SceneImageLayerMode; reason: string }> = [];

  if (settings.workflows) {
    const useReference = settings.modelType === "img2img";
    if (settings.workflows.background) layers.push("background");
    else unavailable.push({ layer: "background", reason: "尚未绑定背景工作流" });
    if (useReference ? settings.workflows.reference && hasReference : settings.workflows.person) layers.push("full_scene");
    else unavailable.push({ layer: "full_scene", reason: useReference ? "需要参考图工作流和服饰参考图" : "尚未绑定人物工作流" });
    return { layers, unavailable };
  }
  let configured: ComfyWorkflow | undefined;
  let workflowError: string | undefined;
  if (settings.workflow !== null) {
    try {
      configured = parseComfyWorkflow(settings.workflow);
    } catch (error) {
      workflowError =
        error instanceof Error ? error.message : "生图工作流结构不正确";
    }
  }
  // 工作流本身不可解析时，真实生成会在此之前失败，两层都不可用。
  if (workflowError !== undefined) {
    return {
      layers,
      unavailable: [
        { layer: "background", reason: workflowError },
        { layer: "full_scene", reason: workflowError },
      ],
    };
  }
  if (settings.modelType === "text2img") {
    return { layers: ["background", "full_scene"], unavailable };
  }

  let backgroundSupported = false;
  let backgroundError: string | undefined;
  if (configured !== undefined) {
    try {
      backgroundSupported =
        backgroundBranch(configured, settings.outputNodeId) !== undefined;
    } catch (error) {
      backgroundError =
        error instanceof Error ? error.message : "纯背景输出配置无效";
    }
  }
  if (backgroundError !== undefined) {
    unavailable.push({ layer: "background", reason: backgroundError });
  } else if (backgroundSupported || /moss/i.test(settings.modelPath)) {
    layers.push("background");
  } else {
    unavailable.push({
      layer: "background",
      reason:
        "该模型未配置独立的纯背景输出，请在工作流中增加不读取角色参考图的 SaveImage 分支",
    });
  }

  if (settings.workflow === null) {
    unavailable.push({
      layer: "full_scene",
      reason: "图生图需要导入带 LoadImage 的 ComfyUI API 工作流",
    });
  } else if (configured === undefined) {
    unavailable.push({ layer: "full_scene", reason: "生图工作流不可用" });
  } else {
    try {
      referenceWorkflow(configured, settings.outputNodeId);
      if (hasReference) {
        layers.push("full_scene");
      } else {
        unavailable.push({
          layer: "full_scene",
          reason: "目标回复的服饰没有可用的图生图参考图",
        });
      }
    } catch (error) {
      unavailable.push({
        layer: "full_scene",
        reason:
          error instanceof Error ? error.message : "图生图工作流缺少服饰参考输入",
      });
    }
  }

  return { layers, unavailable };
}

/**
 * 取角色当前生效的生图配置。完全没有配置时返回 null，交给调用方决定
 * 是否回退；配了但服务被删除或停用时直接报错，不能静默换成占位图。
 */
export function resolveSceneImageRuntime(
  source: SceneImageRuntimeSource,
  roleId: string,
): SceneImageRuntime | null {
  const settings = source.getSettings(roleId);
  if (settings === null) {
    return null;
  }
  const connection = source.findService(settings.serviceId);
  if (connection === null) {
    throw new SceneImageNotConfiguredError("生图服务已被删除，请重新选择");
  }
  if (!connection.record.enabled) {
    throw new ImageServiceDisabledError(settings.serviceId);
  }
  return {
    settings,
    service: connection.record,
    token: connection.token,
  };
}

/** 按角色配置调用 ComfyUI 出图；预览与正式过场图共用这一条路径。 */
export class ComfyUiImageGenerator {
  async generate(
    runtime: SceneImageRuntime,
    prompt: string,
    signal?: AbortSignal,
    reference?: SceneImageReferenceImage,
    layer: SceneImageLayerMode = "full_scene",
    onProgress?: (stage: string) => void,
  ): Promise<GeneratedSceneImage> {
    const { settings, service } = runtime;
    if (service.config.protocol === "openai-images") {
      if (settings.modelType !== "text2img" || reference || settings.workflows || settings.workflow) {
        throw new AppError(422, "CLOUD_TEXT_ONLY", "云端生图只支持文生图，不上传工作流和参考图");
      }
      onProgress?.("云端生成中");
      const deadline = AbortSignal.timeout(service.config.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS);
      return generateCloudImage(service.config.baseUrl, runtime.token, {
        model: settings.modelPath, prompt, width: settings.width, height: settings.height,
      }, signal ? AbortSignal.any([deadline, signal]) : deadline).catch(error => {
        if (deadline.aborted) throw new ImageGenerationTimeoutError(service.config.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS);
        throw error;
      });
    }
    const img2img = settings.modelType === "img2img";
    const client = new ComfyUiClient({
      baseUrl: service.config.baseUrl, token: runtime.token,
      generationTimeoutMs: service.config.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS,
    });
    if (settings.workflows) {
      const kind = layer === "background" ? "background" : img2img ? "reference" : "person";
      const slot = settings.workflows[kind];
      if (!slot) throw new AppError(422, "SCENE_WORKFLOW_REQUIRED", "请先绑定该用途的工作流");
      const bound = bindWorkflow(slot, kind, settings, prompt, settings.seed ?? randomInt(0, 2_147_483_647));
      if (bound.image) {
        if (!reference) throw new AppError(422, "SCENE_REFERENCE_MISSING", "当前服饰没有参考图");
        bound.image.inputs[bound.image.key] = await client.uploadReference(reference.data, reference.mediaType, signal);
      }
      const image = await client.run(bound.workflow, { signal, outputNodeId: bound.outputNodeId, ...(onProgress && { onProgress }) });
      return { data: image.data, mediaType: image.mediaType, width: settings.width, height: settings.height };
    }
    if (img2img && layer === "full_scene" && !settings.workflow) {
      throw new AppError(422, "SCENE_REFERENCE_WORKFLOW_REQUIRED", "图生图需要导入带 LoadImage 的 ComfyUI API 工作流");
    }
    if (img2img && layer === "full_scene" && !reference) {
      throw new AppError(422, "SCENE_REFERENCE_MISSING", "目标回复的服饰没有可用的图生图参考图");
    }
    const background = img2img && layer === "background";
    const configured = settings.workflow && parseComfyWorkflow(settings.workflow);
    const bg = background && configured ? backgroundBranch(configured, settings.outputNodeId) : undefined;
    if (background && !bg && !/moss/i.test(settings.modelPath)) {
      throw new AppError(422, "SCENE_BACKGROUND_WORKFLOW_REQUIRED", "该模型未配置独立的纯背景输出，请在工作流中增加不读取角色参考图的 SaveImage 分支");
    }
    const referenceBranch = img2img && !background && configured ? referenceWorkflow(configured, settings.outputNodeId) : undefined;
    const workflow: ComfyWorkflow = (background ? bg?.workflow : referenceBranch?.workflow ?? configured) ?? defaultComfyWorkflow();
    const patched = applyWorkflowParams(
      workflow,
      {
        prompt,
        negativePrompt: settings.negativePrompt,
        width: settings.width,
        height: settings.height,
        steps: settings.steps,
        cfg: settings.cfg,
        sampler: settings.sampler,
        scheduler: settings.scheduler,
        seed: settings.seed ?? randomInt(0, 2_147_483_647),
        modelPath: settings.modelPath,
      },
      background ? bg?.output ?? null : referenceBranch?.output ?? settings.outputNodeId,
    );

    if (referenceBranch && reference) {
      const [imageId, imageNode] = Object.entries(patched.workflow).find(
        ([, node]) => node.class_type === "LoadImage" && typeof node.inputs.image === "string",
      )!;
      imageNode.inputs.image = await client.uploadReference(reference.data, reference.mediaType, signal);
      for (const node of Object.values(patched.workflow)) {
        if (node.class_type === "ImageScale" && Array.isArray(node.inputs.image) && node.inputs.image[0] === imageId) {
          node.inputs.width = settings.width;
          node.inputs.height = settings.height;
        }
      }
    }
    const image = await client.run(patched.workflow, {
      signal,
      outputNodeId: patched.outputNodeId,
      ...(onProgress && { onProgress }),
    });
    // 真实尺寸由上层解码校验时确认，这里先按请求值回报。
    return {
      data: image.data,
      mediaType: image.mediaType,
      width: settings.width,
      height: settings.height,
    };
  }
}

export interface ConfiguredSceneImageGeneratorOptions {
  source: SceneImageRuntimeSource;
  /**
   * 仅供测试显式注入：未配置生图服务时用占位生成器离线验证任务链路。
   * 正式产品行为是未配置即失败，因此默认不提供回退。
   */
  fallback?: SceneImageGeneratorPort;
  generator?: ComfyUiImageGenerator;
}

/**
 * 过场图生成入口：配了 ComfyUI 就走真实服务，未配置则明确失败
 * （409 SCENE_IMAGE_NOT_CONFIGURED），不会生成占位图。
 * fallback 只在测试显式注入时用于离线验证。
 */
export class ConfiguredSceneImageGenerator
  implements SceneImageGeneratorPort
{
  private readonly comfy: ComfyUiImageGenerator;

  constructor(private readonly options: ConfiguredSceneImageGeneratorOptions) {
    this.comfy = options.generator ?? new ComfyUiImageGenerator();
  }

  /** 任务接收时固定配置；未配置且无测试回退时直接拒绝，不创建任务。 */
  lock(roleId: string): SceneImageConfigSnapshot | null {
    const settings = this.options.source.getSettings(roleId);
    if (settings === null) {
      if (this.options.fallback === undefined) {
        throw new SceneImageNotConfiguredError("角色还没有配置生图服务");
      }
      return { version: 1, settings: null, service: null };
    }
    const service = this.options.source.findServiceRecord(settings.serviceId);
    return {
      version: 1,
      settings,
      service:
        service === null
          ? null
          : {
              protocol: service.config.protocol,
              baseUrl: service.config.baseUrl,
              timeoutMs: service.config.timeoutMs ?? null,
            },
    };
  }

  async generate(input: SceneImageGenerationInput): Promise<GeneratedSceneImage> {
    const runtime = this.runtimeFor(input);
    if (runtime === null) {
      if (this.options.fallback === undefined) {
        throw new SceneImageNotConfiguredError("角色还没有配置生图服务");
      }
      return this.options.fallback.generate(input);
    }
    const prompt = resolveSceneImageGenerationPrompt({
      settings: runtime.settings,
      layerMode: input.layerMode,
      prompt: input.prompt,
      cast: input.cast,
      rawPrompt: input.rawPrompt,
      shot: input.shot,
      shotTone: input.shotTone,
      canvas: input.canvas,
    });
    return this.comfy.generate(runtime, prompt, input.signal, input.references?.[0], input.layerMode);
  }

  /**
   * 任务接收时抓取的配置优先；服务地址与超时取自快照，模型和锚点也来自快照。
   * 服务被删除或停用仍在生成阶段明确失败，不回退占位生成器。
   */
  private runtimeFor(
    input: SceneImageGenerationInput,
  ): SceneImageRuntime | null {
    const snapshot = input.config;
    if (snapshot === undefined || snapshot === null) {
      return resolveSceneImageRuntime(this.options.source, input.roleId);
    }
    if (snapshot.settings === null) {
      return null;
    }
    if (snapshot.service === null) {
      throw new SceneImageNotConfiguredError("生图服务已被删除，请重新选择");
    }
    const record = this.options.source.findServiceRecord(
      snapshot.settings.serviceId,
    );
    if (record === null) {
      throw new SceneImageNotConfiguredError("生图服务已被删除，请重新选择");
    }
    // 旧地址配新站点凭据会把令牌发给另一个站点；跨站点变更直接失败。
    const pinnedIdentity = imageServiceSiteIdentity(snapshot.service);
    const currentIdentity = imageServiceSiteIdentity(record.config);
    if (pinnedIdentity !== currentIdentity) {
      throw new SceneImageServiceChangedError(pinnedIdentity, currentIdentity);
    }
    if (!record.enabled) {
      throw new ImageServiceDisabledError(snapshot.settings.serviceId);
    }
    const connection = this.options.source.findService(
      snapshot.settings.serviceId,
    );
    if (connection === null) {
      throw new SceneImageNotConfiguredError("生图服务已被删除，请重新选择");
    }
    return {
      settings: snapshot.settings,
      service: {
        ...record,
        config: {
          protocol: snapshot.service.protocol,
          baseUrl: snapshot.service.baseUrl,
          ...(snapshot.service.timeoutMs === null
            ? {}
            : { timeoutMs: snapshot.service.timeoutMs }),
        },
      },
      token: connection.token,
    };
  }
}
