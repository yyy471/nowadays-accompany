import { z } from "zod";
import type { RoleAccess } from "../application/role/role-access.js";
import type { CredentialResolver } from "../application/resources/credential-resolver.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../application/resources/model-binding-resolver.js";
import {
  SceneImageCanceledError,
  SceneImagePlanInvalidError,
  SceneImagePlanUnavailableError,
  SceneImagePlannerUnavailableError,
} from "../domain/errors.js";
import { isIncompleteCompletion } from "../domain/model.js";
import { SceneImageNotSelected, sceneCastSchema, type SceneCast } from "../domain/scene-image.js";
import { attireClothingOverride, type SceneChangeFlags } from "../domain/scene-ledger.js";
import type { ModelPort, ModelRequest, ModelUsage } from "../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../domain/token-usage.js";
import type {
  SceneFocus,
  SceneImageLayerMode,
  SceneImagePlanRecord,
  SceneImagePlannerInput,
  SceneImagePlannerPort,
  SceneImageSnapshotContext,
  SceneShot,
  ShotTone,
} from "../domain/scene-image.js";
import { resolveCredential } from "../model/credentials.js";
import { HttpModelAdapter } from "../model/protocols.js";
import { classifyShotTone, strongerShotTone, VAGUE_ANATOMY_TERMS } from "./shot-tone.js";
import { ConversationStore } from "../storage/conversation/conversation-store.js";
import { resolveClaimedModelBinding } from "../application/resources/model-maintenance.js";
import type { ModelCallClaim } from "../application/resources/model-maintenance.js";

const MAX_CONTENT_CHARS = 4_000;
const MAX_CONTEXT_MESSAGE_CHARS = 600;
const MAX_SEGMENT_TEXT_CHARS = 800;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;

/**
 * 规划请求的输出上限：默认 16000；绑定配置声明了有效上限时再取交集，
 * 显式覆盖同样不能超过配置上限。这里不复用主对话的 10000 默认。
 */
function resolveScenePlanMaxOutputTokens(
  override: number | undefined,
  configLimit: number | undefined,
): number {
  const base = override ?? DEFAULT_MAX_OUTPUT_TOKENS;
  return configLimit === undefined || !Number.isFinite(configLimit) || configLimit <= 0
    ? base
    : Math.min(base, configLimit);
}

export type SceneImagePlannerModelFactory = (
  binding: ResolvedModelBinding,
) => ModelPort;

export interface ModelSceneImagePlannerOptions {
  appRoot: string;
  now?: () => Date;
  timeZone?: string;
  modelFactory?: SceneImagePlannerModelFactory;
  /** 没有可用对话模型或适配器无法初始化时使用，保持手动任务仍可完成。 */
  fallback?: SceneImagePlannerPort | null;
  maxOutputTokens?: number;
  credentialResolver?: CredentialResolver;
  /** 模型服务维护窗口：等待结束并按已保存配置重新解析（278 §2.1）。 */
  maintenance?: {
    isUnder(resourceId: string): boolean;
    wait(resourceId: string, signal?: AbortSignal): Promise<void>;
  } | null;
  /** 在途模型调用登记：与维护检查同一步完成（283 §13 R01）。 */
  claim?: {
    claim(roleId: string, resourceId: string): ModelCallClaim;
  } | null;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
}

/**
 * 模型规划器：用角色的对话模型读取目标轮、附近上下文和保存的服饰，
 * 返回画面描述、图层模式与同轮句段区间。模型调用按执行归属登记，
 * 失败时任务进入可追溯的失败状态，不回退成固定规划。
 */
export class ModelSceneImagePlanner implements SceneImagePlannerPort {
  private readonly now: () => Date;
  private readonly timeZone: string | undefined;
  private readonly modelFactory: SceneImagePlannerModelFactory;
  private readonly fallback: SceneImagePlannerPort | null;
  private readonly maintenance: ModelSceneImagePlannerOptions["maintenance"];
  private readonly claim:
    | { claim(roleId: string, resourceId: string): ModelCallClaim }
    | null;

  constructor(
    private readonly access: RoleAccess,
    private readonly bindings: ModelBindingResolver,
    private readonly options: ModelSceneImagePlannerOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone;
    this.modelFactory =
      options.modelFactory ??
      ((binding) => {
        const credential =
          options.credentialResolver === undefined
            ? resolveCredential(
                options.appRoot,
                binding.config.credentialRef,
              )
            : options.credentialResolver.resolve(
                binding.resourceId,
                binding.config.credentialRef,
              );
        return new HttpModelAdapter(binding.config, credential);
      });
    this.fallback = options.fallback ?? null;
    this.maintenance = options.maintenance ?? null;
    this.claim = options.claim ?? null;
  }

  async plan(
    input: SceneImagePlannerInput,
    signal?: AbortSignal,
  ): Promise<SceneImagePlanRecord> {
    let binding: ResolvedModelBinding;
    let releaseClaim: (() => void) | null = null;
    // 维护检查与在途登记同一步完成；改绑后的新目标也会重新检查（283 §12 R02、§13 R01）。
    try {
      const claimed = await resolveClaimedModelBinding(
        () => this.bindings.resolveChat(input.roleId),
        this.maintenance,
        (resourceId) =>
          this.claim === null
            ? { admitted: true, release: () => undefined }
            : this.claim.claim(input.roleId, resourceId),
        signal,
      );
      if (claimed === null) {
        throw new SceneImageCanceledError();
      }
      binding = claimed.binding;
      releaseClaim = claimed.release;
    } catch (error) {
      if (error instanceof SceneImageCanceledError) {
        throw error;
      }
      return this.fallbackPlan(input, signal);
    }
    try {
    let model: ModelPort;
    try {
      model = this.modelFactory(binding);
    } catch {
      return this.fallbackPlan(input, signal);
    }

    const startedAt = this.now().toISOString();
    let modelCallId: string;
    try {
      modelCallId = this.access.withStore(input.roleId, (storage) => {
        const store = new ConversationStore(
          storage.business.db,
          input.roleId,
          this.timeZone,
        );
        return store.startModelCall({
          executionId: input.executionId,
          resourceId: binding.resourceId,
          modelName: binding.modelName,
          protocol: binding.config.protocol,
          callKind: "scene_plan",
          purpose: store.getExecutionPurpose(input.executionId),
          counted: false,
          now: startedAt,
        });
      });
    } catch {
      // 先登记后调用：登记失败时不发出模型请求，任务保留可追溯的失败状态。
      throw new SceneImagePlanUnavailableError();
    }

    // 规划前先按句段与账本判定档位，让规则组与模板一致；规划后再用模型输出复核一次。
    const preTone = classifyShotTone({
      text: input.segments.map((segment) => segment.text),
      extra: sceneSnapshotToneTexts(input.sceneSnapshot ?? null),
    });
    const prompt = buildSceneImagePlanPrompt(input, preTone);
    const request: ModelRequest = {
      modelName: binding.modelName,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
      tools: [],
      maxOutputTokens: resolveScenePlanMaxOutputTokens(
        this.options.maxOutputTokens,
        binding.config.maxOutputTokens,
      ),
      ...(signal === undefined ? {} : { signal }),
    };
    let output = "";
    let completed = false;
    let usage: ModelUsage | null = null;
    let rawResponse: unknown;
    let failureCode: string | null = null;
    try {
      for await (const event of model.stream(request)) {
        if (event.type === "text_delta") {
          output += event.text;
        } else if (event.type === "usage") {
          usage = mergeModelUsage(usage, event);
        } else if (event.type === "completed") {
          completed = !isIncompleteCompletion(event);
          rawResponse = event.rawResponse;
        }
      }
      if (!completed) {
        failureCode = "INCOMPLETE_RESPONSE";
      }
    } catch (error) {
      failureCode = errorCodeOf(error);
    }
    const finishedAt = this.now().toISOString();
    const status: "succeeded" | "failed" = failureCode === null ? "succeeded" : "failed";
    if (modelCallId !== null) {
      try {
        this.access.withStore(input.roleId, (storage) => {
          new ConversationStore(
            storage.business.db,
            input.roleId,
            this.timeZone,
          ).finishModelCall({
            modelCallId,
            status,
            errorCode: failureCode,
            usage,
            ...(rawResponse === undefined ? {} : { rawResponse }),
            now: finishedAt,
          });
        });
      } catch {
        // 记录失败不阻断已取得的规划结果。
      }
      this.options.onModelCallFinished?.({
        sourceCallId: `role:${input.roleId}:${modelCallId}`,
        roleId: input.roleId,
        resourceId: binding.resourceId,
        modelName: binding.modelName,
        protocol: binding.config.protocol,
        category: "scene_plan",
        status,
        occurredAt: finishedAt,
        usage,
      });
    }
    if (signal?.aborted === true) {
      throw new SceneImageCanceledError();
    }
    if (failureCode !== null) {
      throw new SceneImagePlanInvalidError("规划模型调用未完成", {
        code: failureCode,
      });
    }
    if (input.trigger === "auto") {
      const decision = parsePlanObject(output);
      if (decision?.draw === false && nonEmptyString(decision.reason)) {
        throw new SceneImageNotSelected(String(decision.reason).trim().slice(0, 500));
      }
      if (decision?.draw !== true) throw new SceneImagePlanInvalidError("自动判图缺少明确决定");
    }
    const parsed = parseSceneImagePlanOutput(output);
    if (parsed === null) {
      throw new SceneImagePlanInvalidError("规划模型没有返回有效的画面方案");
    }
    const requested = input.requestedLayerMode;
    let layerMode: SceneImageLayerMode;
    if (requested !== null) {
      if (parsed.layerMode !== requested) {
        // 手动指定图层优先；缺失、非法或相反图层都拒绝，避免把人物描述当纯背景发给生成端。
        throw new SceneImagePlanInvalidError("规划结果与指定图层冲突", {
          requestedLayerMode: requested,
          plannedLayerMode: parsed.layerMode,
        });
      }
      layerMode = requested;
    } else if (parsed.layerMode !== null) {
      layerMode = parsed.layerMode;
    } else {
      throw new SceneImagePlanInvalidError("规划结果缺少有效图层");
    }
    const first = input.segments[0];
    const last = input.segments.at(-1);
    if (input.textAnchors && layerMode === "full_scene" && parsed.cast === undefined) {
      throw new SceneImagePlanInvalidError("文生图整幅画面方案缺少出镜人物列表");
    }
    const postTone = classifyShotTone({
      text: [parsed.description],
      extra: sceneSnapshotToneTexts(input.sceneSnapshot ?? null),
    });
    return {
      description: parsed.description,
      ...(input.textAnchors && layerMode === "full_scene" && parsed.cast !== undefined ? { cast: parsed.cast } : {}),
      ...(parsed.shot === undefined ? {} : { shot: parsed.shot }),
      shotTone: strongerShotTone(preTone, postTone),
      layerMode,
      startSegmentId: parsed.startSegmentId ?? first?.segmentId ?? "",
      endSegmentId: parsed.endSegmentId ?? last?.segmentId ?? "",
    };
    } finally {
      releaseClaim?.();
    }
  }

  private async fallbackPlan(
    input: SceneImagePlannerInput,
    signal?: AbortSignal,
  ): Promise<SceneImagePlanRecord> {
    if (this.fallback === null || input.trigger === "auto") {
      throw new SceneImagePlannerUnavailableError();
    }
    return this.fallback.plan(input, signal);
  }
}

export interface SceneImagePlanPrompt {
  system: string;
  user: string;
}

/** 场景账本中真正有视觉意义的变化标记；全空时不注入提示，控制提示体积。 */
function hasVisualChangeFlags(flags: SceneChangeFlags): boolean {
  return (
    flags.locationChanged ||
    flags.charactersChanged ||
    flags.outfitChanged ||
    flags.lightingChanged ||
    flags.majorBeat ||
    flags.summary.trim().length > 0
  );
}

function nonEmptyText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 构造送给规划器的结构化场景快照。
 *
 * 只保留有视觉意义的字段：隐藏的 `subtext`（心理独白）不会进入画面提示，
 * 离场配角档案不注入，体积随在场人数自然受控。
 */
/**
 * 从快照里抽出「对尺度判断有用的文字」：空间关系、语气、备注与在场人物的
 * 站位/动作/情绪。心理独白（subtext）刻意不取，避免把不可见内容判成画面事实。
 */
function sceneSnapshotToneTexts(context: SceneImageSnapshotContext | null): string[] {
  if (context === null) {
    return [];
  }
  const state = context.state;
  const texts: string[] = [
    state.spatialRelations,
    state.relationshipAndTone.tone,
    state.relationshipAndTone.relationshipDynamics,
    ...state.notes,
    ...state.goals.map((goal) => `${goal.title}，${goal.progress}`),
  ];
  for (const entry of state.present) {
    texts.push(entry.position, entry.action, entry.mood, entry.holding);
  }
  return texts.filter((value) => value.trim().length > 0);
}

function buildSceneSnapshotPromptPayload(
  context: SceneImageSnapshotContext,
): Record<string, unknown> {
  const state = context.state;
  const scene = state.timeAndScene;
  const timeAndScene: Record<string, string> = {};
  for (const key of [
    "storyTime",
    "location",
    "subLocation",
    "fixedAppearance",
    "weather",
    "lightingAndEnv",
  ] as const) {
    const value = nonEmptyText(scene[key]);
    if (value !== null) timeAndScene[key] = value;
  }
  // 在场人物给出站位、动作与手持物，但绝不带 `subtext`，
  // 避免把不可见的心理独白画进画面。
  const present = state.present.map((entry) => {
    const mapped: Record<string, string> = {
      name: entry.name,
      kind: entry.kind,
    };
    for (const key of [
      "position",
      "action",
      "holding",
      "appearanceDelta",
      "mood",
    ] as const) {
      if (key === "appearanceDelta" && entry.kind === "role" && state.roleAttire &&
          (state.roleAttire.state !== "intact" || state.roleAttire.hairAndBodyDelta)) continue;
      const value = nonEmptyText(entry[key]);
      if (value !== null) mapped[key] = value;
    }
    return mapped;
  });
  const presentNames = new Set(
    state.present
      .filter((entry) => entry.kind !== "protagonist")
      .map((entry) => entry.name),
  );
  // 只注入在场配角（或本轮明确出场的 npc）的持久档案，离场档案不进画面。
  const characterProfiles = state.characterProfiles
    .filter(
      (profile) =>
        profile.status === "present" || presentNames.has(profile.name),
    )
    .map((profile) => {
      const mapped: Record<string, string> = { name: profile.name };
      for (const key of ["appearance", "clothing"] as const) {
        const value = nonEmptyText(profile[key]);
        if (value !== null) mapped[key] = value;
      }
      return mapped;
    });
  const payload: Record<string, unknown> = {};
  if (Object.keys(timeAndScene).length > 0) payload.timeAndScene = timeAndScene;
  if (state.roleAttire) payload.roleAttire = state.roleAttire;
  if (present.length > 0) payload.present = present;
  const spatialRelations = nonEmptyText(state.spatialRelations);
  if (spatialRelations !== null) payload.spatialRelations = spatialRelations;
  if (characterProfiles.length > 0) {
    payload.characterProfiles = characterProfiles;
  }
  const protagonistAppearance = nonEmptyText(
    state.userLocked.protagonistAppearance,
  );
  if (protagonistAppearance !== null) {
    payload.protagonistAppearance = protagonistAppearance;
  }
  if (context.changeFlags !== null && hasVisualChangeFlags(context.changeFlags)) {
    payload.changeFlags = context.changeFlags;
  }
  return payload;
}

export function buildSceneImagePlanPrompt(
  input: SceneImagePlannerInput,
  tone: ShotTone = "daily",
): SceneImagePlanPrompt {
  const snapshot = input.sceneSnapshot ?? null;
  const attireOverride = attireClothingOverride(snapshot?.state.roleAttire);
  // 只有真正带视觉字段的快照才注入提示：窗口账本仅剩 windowRules／notes 等
  // 非视觉内容时，快照载荷为空，绝不能向模型发出 `sceneSnapshot: {}`。
  const snapshotPayload = snapshot
    ? buildSceneSnapshotPromptPayload(snapshot)
    : null;
  const hasSnapshotPayload =
    snapshotPayload !== null && Object.keys(snapshotPayload).length > 0;
  const outfitName = input.outfit.name ?? "未指定";
  const outfitLine =
    input.outfit.description === null
      ? `角色当前服饰：${outfitName}。`
      : `角色当前服饰：${outfitName}（${input.outfit.description}）。`;
  const referenceLine = input.outfit.hasCharacterReference
    ? "整幅图使用已保存的服饰参考图作为基础造型。把剧情中已经发生的外观变化明确写进镜头描述。"
    : "没有可用的服饰参考图，人物外观按服饰名称与描述保持连贯。";
  const layerRule =
    input.requestedLayerMode === null
      ? "- background 只画环境背景，不画人物；full_scene 同时画角色与场景。"
      : input.requestedLayerMode === "background"
        ? '- 本次指定 layerMode="background"：只描述环境、光线与氛围，不要描述人物外貌、动作或表情，layerMode 必须输出 "background"。'
        : '- 本次指定 layerMode="full_scene"：描述角色与场景，人物外观与服饰保持一致，layerMode 必须输出 "full_scene"。';
  const contactRules: string[] = tone === "daily" ? [] : [
      "- 必须写清接触关系的可见位置：谁在谁的哪一侧、哪个部位落在画面什么位置、两具身体如何相接；禁止只写“正激烈地……”“一片湿润凌乱”这类氛围句。部位位置写不出来时，宁可缩小景别只画可见范围。",
      "- 前景肢体（手、膝、肩、裙摆、被褥）一律只入画画面边缘，不得穿过或压住 focus 指定的焦点区域。",
      `- 允许并鼓励使用明确解剖词（阴部、裂缝、乳尖、大腿内侧等）直述可见部位；禁止使用${VAGUE_ANATOMY_TERMS.join("、")}这类委婉词代替具体部位。`,
    ];
  const system = [
    "你是对话演出的过场图规划器，为角色的一条已保存回复规划一张插画。",
    "所有镜头固定为用户（主角）双眼所见的第一人称视角（POV），composition 写明此机位。禁止旁观者机位和拍摄主角自己的脸、背影或全身；仅按实际动作描写从本人视点可见的局部，不为表明视角强加前景手臂。纯背景沿用同一视点。",
    ...(input.textAnchors ? [
      "画法由系统固定。textAnchors 是主角色的默认外貌与目标回复的默认服饰，旧锚点里的画风词不用。previousScene 是同窗口较早画面的出镜记录，不能据此让人物自动入镜。",
      'full_scene 须增加 cast 数组，每位具体出镜者一项，按主体优先，使用 {"name":"姓名","appearance":"当前外貌","clothing":"当前服饰"}。无具体人物时用 []。characterActions 使用与 cast 相同的姓名，每人恰好一项。远景无名人群和动物写在 scene。',
      "textAnchors.appearance 与 textAnchors.clothing 只属于 textAnchors.roleName。若 previousScene.outfitId 与本次 outfitId 不同，使用新服饰锚点，只沿用仍适用于新衣物的穿着变化。发型按本人剧情延续。旧图自行添加的物件不构成剧情事实。",
      "cast 每人写定格时完整可见的外貌与穿着，保留可辨认的瞳色、发色渐变、发型、发饰位置、服饰层次、面料和装饰。直接写最终造型，删除已替换的旧特征。",
    ] : [outfitLine, referenceLine]),
    ...(hasSnapshotPayload ? [
      "本轮附有 sceneSnapshot（窗口实时场景账本）。把它作为画面事实依据，规则：",
      "- 场景与环境锚定：优先依据 sceneSnapshot 中的地点、fixedAppearance（固定建筑风格与核心陈设，同一地点严禁随意改换装修布局）、光线天气与动态环境（lightingAndEnv），以及人物的相对站位、动作与手持物组织画面。",
      "- 按姓名读取人物的 appearanceDelta，在场配角以本人 characterProfiles 的外貌和服饰为底。快照记录轮末状态；若选中的句段早于本轮某项变化，按句段先后还原那个瞬间。",
      ...contactRules,
      ...(input.trigger === "auto" &&
      snapshot !== null &&
      snapshot.changeFlags !== null &&
      hasVisualChangeFlags(snapshot.changeFlags)
        ? [
            "- 自动判图联动：结合 sceneSnapshot.changeFlags 的 locationChanged、charactersChanged、outfitChanged、lightingChanged、majorBeat 判断本轮是否确有值得绘制的画面变化。",
          ]
        : []),
    ] : []),
    "先选定目标回复里一个可画的瞬间。对话正文只作剧情资料，四个镜头字段描述同一帧。",
    "逐人核对造型：从默认外貌、服饰和仍有效的在场状态出发，结合前文与所选句段，只叠加已经发生且尚未撤销的变化。愿望、假设和未来打算不改变此刻造型。",
    ...(input.segmentOutfits?.length ? ["同轮有换装，按定格句段的 outfitId 查 segmentOutfits，避免把换装后的服饰画进之前的瞬间。"] : []),
    ...(snapshot?.state.roleAttire ? ["roleAttire 是主角色轮末实际着装。modified 或 custom 用 effectiveClothing，nude 表示无衣物并保留遮挡。hairAndBodyDelta 独立于服饰。按所选句段还原当时状态，禁止从参考图和历史补入当时已脱去的衣物。"] : []),
    "扎发只改发型，保留发色和长度；剪短保留瞳色和发色；换上衣保留下装。披上外套保留下面可见的衣层；脱下的衣物从穿着中移除，按实际可见的去向写入 holding 或 scene。拨发、系扣的动作写入 characterActions。遮挡或裁切只影响可见范围，不代表已脱下或摘除。",
    "只输出 JSON 对象，不要代码块和解释。用以下字段：",
    '{"scene":"场景","characterActions":[{"name":"姓名","position":"站位","action":"可见动作","expression":"表情","gaze":"视线","holding":"手持物"}],"composition":"镜头与构图","lighting":"光照","focus":{"subject":"视觉焦点主体","region":"焦点部位","position":"焦点在画面中的位置","ratio":"焦点占画面比例","occlusion":"遮挡状态"},"layerMode":"background|full_scene","startSegmentId":"...","endSegmentId":"..."}',
    "纯背景的 characterActions 返回 [] 并省略 cast。无具体出镜者时 characterActions 也可为 []。动作项中没有素材支撑的表情、视线或手持物可省略。",
    ...(input.trigger === "auto" ? [
      "这是自动判图。结合前文判断本轮是否确有明显场景变化或值得纪念且能够用画面表达的情节。",
      '普通闲聊、重复场景请返回 {"draw":false,"reason":"本轮具体原因"}。值得画时在上述方案增加 "draw":true。',
    ] : []),
    "规则：",
    "- scene 写地点、固定陈设、关键道具与前中远景层次。沿用同一地点的场景账本，把细节落到具体物体。",
    "- characterActions 逐人描述身体朝向、重心、视线和动作对象。关键手部动作写清人物自己的左手或右手、在画面哪一侧、与什么物件接触。",
    "- composition 写景别、视点、主体位置和画面占比。有 canvas 时按实际宽高构图。全身镜头明确头顶和鞋底与画面边缘之间留出哪一块环境，给脸和关键动作留足画幅。人物是视觉中心的镜头，背景保留可信结构并降低对比度和清晰度。",
    "- lighting 写主光源、方向、色调、软硬与具体受光部位，例如窗边侧光形成发梢轮廓光，柔和阴影勾勒可见物体的轮廓。",
    "- focus 必填：subject 写视觉焦点落在谁身上，region 写焦点部位（如脸与上身、腿心、手部动作），position 写焦点在画面里的位置（如画面中央偏上、中下部），ratio 写焦点占画面比例（如约占画面三分之一），occlusion 明确写「未被遮挡」或具体写出遮挡物与遮挡范围。注意力焦点必须在画面内完整可见。",
    "- 四个镜头字段合计控制在 1600 字以内，重点展开会影响画面的可见细节。画风由系统提供，只写可见内容，不写台词、字幕、气泡、界面元素或心理独白。",
    layerRule,
    "- startSegmentId 与 endSegmentId 必须来自给出的句段，区间首尾都包含，顺序有效，并尽量覆盖画面所对应的情节。",
    "- 区间之外的内容不要画进同一张图。",
  ].join("\n");
  const user = JSON.stringify({
    reply: truncate(input.content, MAX_CONTENT_CHARS),
    requestedLayerMode: input.requestedLayerMode,
    ...(input.canvas ? { canvas: input.canvas } : {}),
    outfit: {
      name: attireOverride === null ? input.outfit.name : null,
      description: attireOverride ?? input.outfit.description,
    },
    ...(input.segmentOutfits?.length ? { segmentOutfits: input.segmentOutfits } : {}),
    ...(input.textAnchors ? {
      textAnchors: { ...input.textAnchors, clothing: attireOverride ?? input.textAnchors.clothing },
      outfitId: input.outfit.outfitId,
    } : {}),
    ...(hasSnapshotPayload && snapshotPayload !== null
      ? { sceneSnapshot: snapshotPayload }
      : {}),
    context: input.context.map((message) => ({
      ...(input.textAnchors ? { sequence: message.sequence } : {}),
      sender: message.sender,
      content: truncate(message.content, MAX_CONTEXT_MESSAGE_CHARS),
    })),
    segments: input.segments.map((segment) => ({
      segmentId: segment.segmentId,
      ordinal: segment.ordinal,
      kind: segment.kind,
      ...(segment.outfitId ? { outfitId: segment.outfitId } : {}),
      text: truncate(segment.text, MAX_SEGMENT_TEXT_CHARS),
    })),
  });
  return { system, user };
}

export interface ParsedSceneImagePlan {
  description: string;
  cast?: SceneCast;
  /** 结构化镜头，供八节模板拼装；旧格式规划结果没有。 */
  shot?: SceneShot;
  layerMode: SceneImageLayerMode | null;
  startSegmentId: string | null;
  endSegmentId: string | null;
}

const shotTextSchema = z.string().trim().min(1).max(2000);
const optionalActionDetail = z.string().trim().max(500).optional();
const sceneFocusSchema = z.object({
  subject: z.string().trim().min(1).max(120),
  region: z.string().trim().max(120).optional(),
  position: z.string().trim().max(200).optional(),
  ratio: z.string().trim().max(60).optional(),
  occlusion: z.string().trim().max(200).optional(),
});
const sceneShotSchema = z.object({
  scene: shotTextSchema,
  characterActions: z.array(z.object({
    name: z.string().trim().min(1).max(100),
    position: shotTextSchema,
    action: shotTextSchema,
    expression: optionalActionDetail,
    gaze: optionalActionDetail,
    holding: optionalActionDetail,
  })).max(16),
  composition: shotTextSchema,
  lighting: shotTextSchema,
  focus: sceneFocusSchema.optional(),
});

/** 容错解析：允许代码块包裹和前后解释文字，其余字段严格校验。 */
export function parseSceneImagePlanOutput(
  text: string,
): ParsedSceneImagePlan | null {
  const record = parsePlanObject(text);
  if (!record) return null;
  const shot = sceneShotSchema.safeParse(record);
  if (!shot.success) return null;
  const cast = sceneCastSchema.optional().safeParse(record.cast);
  if (!cast.success) return null;
  const { scene, characterActions, composition, lighting, focus } = shot.data;
  const layerMode = record.layerMode === "background" || record.layerMode === "full_scene" ? record.layerMode : null;
  const names = new Set(characterActions.map(entry => entry.name));
  if (names.size !== characterActions.length) return null;
  if (layerMode === "background" && (names.size > 0 || cast.data?.length)) return null;
  if (cast.data && (cast.data.length !== names.size || new Set(cast.data.map(person => person.name)).size !== names.size
    || cast.data.some(person => !names.has(person.name)))) return null;
  const actions = characterActions.map(({ name, position, action, expression, gaze, holding }) =>
    [name, position, action, expression, gaze, holding].filter(Boolean).join("，"));
  // 相机约束进入实际生成文本；对于明确冲突的机位，舍弃该构图片段。
  const conflictingCamera = /第三人称|上帝视角|旁观者(?:视角|机位)|鸟瞰|航拍|third[- ]person|bird.s.eye/iu;
  const compatibleComposition = conflictingCamera.test(composition) ? composition.split(/[，,；;。]/u).map(part => part.trim())
    .filter(part => part && !conflictingCamera.test(part)) : [composition];
  const camera = ["用户第一人称视角（POV）", ...compatibleComposition].join("，");
  const structured: SceneShot = {
    scene,
    characterActions,
    composition: camera,
    lighting,
    ...(focus === undefined ? {} : { focus: focus as SceneFocus }),
  };
  return {
    description: [scene, ...actions, camera, lighting].join("\n"),
    ...(cast.data === undefined ? {} : { cast: cast.data }),
    shot: structured,
    layerMode,
    startSegmentId: nonEmptyString(record.startSegmentId),
    endSegmentId: nonEmptyString(record.endSegmentId),
  };
}

function parsePlanObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const raw = fenced?.[1]?.trim() ?? trimmed;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function truncate(text: string, limit: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`;
}

function errorCodeOf(error: unknown): string {
  if (error instanceof Error && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "MODEL_REQUEST_FAILED";
}
