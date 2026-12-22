import type { OutboundNetwork } from "../model/outbound-network.js";
import { generateCloudImage } from "../model/cloud-media.js";
import { primaryWorkflow, selectWorkflow } from "./workflow-selection.js";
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
import { brushText } from "../domain/illustration-style.js";
import { sceneImageSettingsSchema, type SceneImageSettingsInput, type SceneImageSettingsRecord } from "../domain/scene-image-settings.js";
import { ComfyUiClient } from "./comfyui-client.js";

export interface SceneVisuals {
  capacity(settings: SceneImageSettingsRecord, service: ImageServiceRecord): number;
  select(runtime: SceneImageRuntime, context: { text: string; people?: string[] | undefined; background: boolean; limit: number }):
    { references: Array<{ media: string; data: Buffer }>; guidance: string };
}

export interface SceneImageRuntime {
  referenceLimit?: number;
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

/** 两档共用一种画法。焦点和明暗由当时的镜头决定。 */
export const SCENE_SUBJECT_PRIORITY = "让指定焦点最清晰，景深、光线和细节为该焦点服务。";
export const SCENE_CONTACT_ALLOWANCE = "画面允许呈现明确的身体接触与裸露，不回避肌肤与潮湿细节。";
/** ⑧ 节：固定收口句，避免每张图结尾措辞漂移。 */
export const SCENE_CLOSING_DAILY = "最终效果是一幅光影与现场一致、层次细腻的高品质日系二次元插画。";
export const SCENE_CLOSING_INTIMATE = "最终效果是一幅光影与现场一致、亲密而富有肌理的高品质日系二次元插画，肌肤质感与湿润细节清晰可辨。";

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

type PromptSettings = Pick<SceneImageSettingsRecord, "basePrompt" | "modelType" | "artStyle">;

/** 空值沿用旧角色的拼装。空字符串表示玩家明确把画法交给模型。 */
export function chosenBrush(settings: PromptSettings): string | undefined {
  const style = settings.artStyle;
  if (!style) return;
  if (style.preset === "portrait") return style.detail?.trim() || undefined;
  return brushText({ preset: style.preset, detail: style.detail });
}

export interface ShotPromptInput {
  settings: PromptSettings;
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
  const style = chosenBrush(input.settings);
  const cast = input.cast ?? [];
  const mainName = cast[0]?.name ?? "";
  const mainAction = shot.characterActions.find((entry) => entry.name === mainName);
  const appearance = input.cast === undefined ? input.settings.basePrompt.trim()
    : cast.map(person => [person.name, person.appearance].filter(Boolean).join("，")).join("；");
  const persona = [
    stripTail(appearance),
    mainAction?.expression === undefined ? "" : `此刻神情是${mainAction.expression}`,
    style === undefined ? CHARACTER_PAINTING_STYLE : "",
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

  const background = `${stripTail(shot.scene)}。空间透视可信，保留构图所需的环境细节。`;
  const lighting = `${stripTail(shot.lighting)}。${lightingDetailSuffix(tone)}`;
  const composition = [
    aspectWord(input.width, input.height),
    stripTail(shot.composition),
    focusSentence(shot.focus),
  ].filter(Boolean).join("；") + "。";

  const sections = [
    [style ?? SCENE_PAINTING_STYLE, SCENE_SUBJECT_PRIORITY, tone === "daily" ? "" : SCENE_CONTACT_ALLOWANCE].filter(Boolean).join(""),
    `【人物设定】${trimSection(persona, SECTION_LIMITS.persona)}`,
    outfit ? `【服装设计】${trimSection(outfit, SECTION_LIMITS.outfit)}` : "",
    `【人物动作】${trimSection([...actionLines, actionConstraint].join("\n"), SECTION_LIMITS.action)}`,
    `【背景场景】${trimSection(background, SECTION_LIMITS.scene)}`,
    `【光影与画面】${trimSection(lighting, SECTION_LIMITS.lighting)}`,
    `【构图要求】${trimSection(composition, SECTION_LIMITS.composition)}`,
    style !== undefined ? "保持人物与背景画法一致，光影服从现场。" : tone === "daily" ? SCENE_CLOSING_DAILY : SCENE_CLOSING_INTIMATE,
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
  settings: PromptSettings,
  layerMode: SceneImageLayerMode,
  outfitPrompt: string,
  sceneText: string,
  cast?: SceneCast,
): string {
  const style = chosenBrush(settings);
  if (settings.modelType === "img2img") {
    const scene = layerMode === "background" ? sceneText.trim()
      : [settings.basePrompt.trim(), sceneText.trim(), ...((cast ?? []).filter(person => person.clothing.trim())
        .map(person => `${person.name}的当下服饰：${person.clothing.trim()}`))].filter(Boolean).join("，");
    return [style, scene].filter(Boolean).join("\n");
  }
  if (layerMode === "background" || cast?.length === 0) {
    return [style ?? SCENE_PAINTING_STYLE, sceneText.trim()].filter(Boolean).join("\n");
  }
  const appearance = cast === undefined ? settings.basePrompt.trim()
    : cast.map(person => [person.name, person.appearance].filter(Boolean).join("，")).join("；");
  const clothing = cast === undefined ? outfitPrompt.trim()
    : cast.filter(person => person.clothing).map(person => `${person.name}，${person.clothing}`).join("；");
  if (style !== undefined) return [style, appearance, clothing, sceneText.trim()].filter(Boolean).join("\n");
  const portrait = appearance ? appearance.replace(/[。；，]+$/u, "") + "。" + CHARACTER_PAINTING_STYLE : CHARACTER_PAINTING_STYLE;
  return [SCENE_PAINTING_STYLE, portrait, clothing, sceneText.trim()].filter(Boolean).join("\n");
}

/** 计算最终送往生图服务的正向提示词；rawPrompt 为 true 或无真实配置时原样返回。 */
export function resolveSceneImageGenerationPrompt(input: {
  settings: Pick<
    SceneImageSettingsRecord,
    "basePrompt" | "modelType" | "artStyle" | "width" | "height"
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

/** 生成和图层菜单共同核对实际分支、输入映射和服饰参考图。 */
function requireLayerWorkflow(settings: SceneImageSettingsInput, layer: SceneImageLayerMode, available: boolean,
  referenceLimit?: number, prompt?: string, seed?: number) {
  const hasReference = available && referenceLimit !== 0;
  const kind = layer === "background" ? "background" : !hasReference && settings.workflows?.person
    ? "person" : primaryWorkflow(settings);
  const selected = selectWorkflow(settings, kind, prompt, seed);
  if (!selected) {
    if (!settings.workflows && kind === "background")
      throw new AppError(422, "SCENE_BACKGROUND_WORKFLOW_REQUIRED", "该模型未配置独立的纯背景输出，请在工作流中增加不读取角色参考图的 SaveImage 分支");
    if (!settings.workflows && kind === "reference")
      throw new AppError(422, "SCENE_REFERENCE_WORKFLOW_REQUIRED", "图生图需要导入带 LoadImage 的 ComfyUI API 工作流");
    const reasons = { background: "尚未绑定背景工作流", reference: "需要参考图工作流和服饰参考图", person: "尚未绑定人物工作流" };
    throw new AppError(422, "SCENE_WORKFLOW_REQUIRED", reasons[kind]);
  }
  if (selected.image && referenceLimit === 0) {
    throw new AppError(422, "SCENE_REFERENCE_DISABLED", "此型号仅允许文生图。请在「设置 → 模型 → 型号与画面导演」为该型号开启参考图，或绑定人物文生图工作流。");
  }
  if (selected.image && !hasReference)
    throw new AppError(422, "SCENE_REFERENCE_MISSING", "目标回复的服饰没有可用的图生图参考图");
  return selected;
}

export function availableSceneImageLayers(
  settings: Pick<SceneImageSettingsRecord, "modelType" | "workflow" | "outputNodeId" | "modelPath" | "workflows"> &
    Partial<SceneImageSettingsInput>,
  hasReference: boolean,
  referenceLimit?: number,
): SceneImageLayerAvailability {
  const layers: SceneImageLayerMode[] = [];
  const unavailable: SceneImageLayerAvailability["unavailable"] = [];
  // 旧调用方仅传选图字段，缺省的采样参数与保存配置使用相同默认值。
  const input = { ...sceneImageSettingsSchema.parse({ serviceId: "preview", modelType: settings.modelType }), ...settings };
  for (const layer of ["background", "full_scene"] as const) {
    try {
      requireLayerWorkflow(input, layer, hasReference, referenceLimit);
      layers.push(layer);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // 绑定错误里可能含本地文件名或映射地址，图层菜单仅展示用途和修正方向。
      const reason = settings.workflows && error.code === "IMAGE_WORKFLOW_INVALID"
        ? "该用途的工作流输出或输入映射无效，请检查绑定" : error.message;
      unavailable.push({ layer, reason });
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
  constructor(private readonly outbound?: OutboundNetwork, private readonly visuals?: SceneVisuals) {}

  async generate(
    runtime: SceneImageRuntime,
    prompt: string,
    signal?: AbortSignal,
    reference?: SceneImageReferenceImage,
    layer: SceneImageLayerMode = "full_scene",
    onProgress?: (stage: string) => void,
    scene?: { text: string; people?: string[] | undefined },
  ): Promise<GeneratedSceneImage> {
    const { settings, service } = runtime;
    const current = this.visuals?.capacity(settings, service);
    const limit = Math.min(runtime.referenceLimit ?? 3, current ?? (service.config.protocol === "comfyui" ? 1 : 0));
    if (service.config.protocol === "openai-images") {
      if (settings.modelType !== "text2img" || reference || settings.workflows || settings.workflow) {
        throw new AppError(422, "CLOUD_TEXT_ONLY", "云端型号不接收 ComfyUI 工作流或未授权的服饰图片");
      }
      const chosen = limit && scene ? this.visuals?.select(runtime, {
        ...scene, background: layer === "background", limit,
      }) : undefined;
      onProgress?.("云端生成中");
      const deadline = AbortSignal.timeout(service.config.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS);
      const image = await generateCloudImage(service.config.baseUrl, runtime.token, {
        model: settings.modelPath, prompt: prompt + (chosen?.guidance ?? ""), width: settings.width, height: settings.height,
        ...(chosen?.references.length && { references: chosen.references }),
      }, signal ? AbortSignal.any([deadline, signal]) : deadline, this.outbound).catch(error => {
        if (deadline.aborted) throw new ImageGenerationTimeoutError(service.config.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS);
        throw error;
      });
      return chosen?.guidance ? { ...image, referenceGuidance: chosen.guidance } : image;
    }
    const client = new ComfyUiClient({
      outbound: this.outbound,
      baseUrl: service.config.baseUrl, token: runtime.token,
      generationTimeoutMs: service.config.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS,
    });
    // 工作流图片槽只有一个。已指定的服饰优先，缺失时可使用本镜头已授权的世界书对象。
    const chosen = !reference && limit && scene && layer === "full_scene" && settings.modelType === "img2img"
      ? this.visuals?.select(runtime, { ...scene, background: false, limit: 1 }) : undefined;
    const asset = chosen?.references[0];
    const source = reference ?? (asset && { mediaType: asset.media, data: asset.data });
    const patched = requireLayerWorkflow(settings, layer, !!source, limit, prompt + (chosen?.guidance ?? ""), settings.seed ?? randomInt(0, 2_147_483_647));
    if (patched.image && source && limit > 0) {
      patched.image.inputs[patched.image.key] = await client.uploadReference(source.data, source.mediaType, signal);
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
      ...(chosen?.guidance && { referenceGuidance: chosen.guidance }),
      width: settings.width,
      height: settings.height,
    };
  }
}

export interface ConfiguredSceneImageGeneratorOptions {
  visuals?: SceneVisuals;
  outbound?: OutboundNetwork;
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
    this.comfy = options.generator ?? new ComfyUiImageGenerator(options.outbound, options.visuals);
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
    const limit = service && this.options.visuals?.capacity(settings, service);
    return {
      version: 1,
      settings,
      service:
        service === null
          ? null
          : {
              protocol: service.config.protocol,
              ...(limit != null && { referenceLimit: limit }),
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
    return this.comfy.generate(runtime, prompt, input.signal, input.references?.[0], input.layerMode, undefined, {
      text: [input.prompt, input.shot?.scene, input.shot?.composition, input.shot?.focus?.subject].filter(Boolean).join("\n"),
      people: input.cast?.map(p => p.name),
    });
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
      ...(snapshot.service.referenceLimit !== undefined && { referenceLimit: snapshot.service.referenceLimit }),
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
