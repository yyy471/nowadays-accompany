import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { MAX_SCENE_IMAGE_REDRAW_PROMPT_CHARS, SceneImageNotSelected } from "../../domain/scene-image.js";
import { SceneImageSettingsStore } from "../../storage/media/scene-image-settings-store.js";
import { SceneExtractionStore } from "../../storage/conversation/scene-extraction-store.js";
import {
  AppError,
  MessageNotFoundError,
  SceneImageAnchorInvalidError,
  SceneImageAssetFileMissingError,
  SceneImageAssetNotFoundError,
  SceneImageCanceledError,
  SceneImageGenerationFailedError,
  SceneImageGenerationTimeoutError,
  SceneImagePlanInvalidError,
  SceneImageSegmentsMissingError,
  SceneImageTaskNotFoundError,
} from "../../domain/errors.js";
import type { MessageSegmentRecord } from "../../domain/conversation.js";
import type {
  SceneImageConfigSnapshot,
  SceneImageContextMessage,
  SceneImageGeneratorPort,
  SceneImageLayerMode,
  SceneImageOutfitInput,
  SceneImagePlanRecord,
  SceneImagePlannerPort,
  SceneImageReferenceImage,
  SceneImageSnapshotContext,
  SceneImageTaskRecord,
} from "../../domain/scene-image.js";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { sceneImageNegativePromptSchema } from "../../domain/scene-image-settings.js";
import {
  filterSceneStateForSceneImage,
  attireClothingOverride,
  isSceneLedgerEmpty,
  type DialogueMode,
} from "../../domain/scene-ledger.js";
import { rolePaths } from "../../infra/backend-paths.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { readSceneReference, readSceneReferenceByRecord, sceneReference, type SceneReference } from "../../storage/media/scene-reference.js";
import {
  SceneImageStore,
  type SceneImageCharacterReference,
} from "../../storage/media/scene-image-store.js";
import type { RoleAccess } from "../role/role-access.js";
import { inspectImage } from "./image-inspect.js";
import { FakeSceneImageGenerator } from "../../scene/fake-generator.js";
import { FixedSceneImagePlanner } from "../../scene/fixed-planner.js";
import {
  availableSceneImageLayers,
  resolveSceneImageGenerationPrompt, chosenBrush,
} from "../../scene/comfyui-generator.js";

const MAX_SCENE_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const MAX_PROMPT_CHARS = 2000;
const MAX_ERROR_SUMMARY_CHARS = 500;
const MAX_CONTEXT_MESSAGES = 4;
const DEFAULT_GENERATION_TIMEOUT_MS = 180_000;
const INTERRUPTED_CODE = "SCENE_IMAGE_INTERRUPTED";
/**
 * DL-204：目标消息被撤回或重新生成时，关联过场图任务的终态错误码。
 * 任务保留为 `skipped` 墓碑，素材记录与文件删除，晚到结果不得再落库。
 */
export const SCENE_IMAGE_MESSAGE_MUTATED_CODE = "SCENE_IMAGE_MESSAGE_MUTATED";
const MESSAGE_MUTATED_SUMMARY = "消息已修改、撤回或重新生成，过场图任务已取消并清理";

import type { MediaMaintenance } from './media-maintenance.js';

export interface SceneImageServiceOptions {
  captureImageService?: (roleId: string) => SceneImageConfigSnapshot | null;
  mediaMaintenance?: MediaMaintenance;
  now?: () => Date;
  planner?: SceneImagePlannerPort;
  generator?: SceneImageGeneratorPort;
  /** 单次生成的等待上限，超时按可追溯的失败结算。 */
  generationTimeoutMs?: number;
  /** 图片完整解码；单独注入便于验证关闭覆盖解码等待。 */
  imageInspector?: typeof inspectImage;
  /** 角色删除收尾期间拒绝新任务（283 §14 R03）。 */
  isRoleDeleting?: (roleId: string) => boolean;
}

export interface RequestSceneImageInput {
  idempotencyKey: string;
  layerMode?: SceneImageLayerMode;
  /** 手工修改后的完整正向提示词；传入后跳过模型规划并原样送入生图。 */
  prompt?: string;
  negativePrompt?: string;
}

export interface SceneImageRequestResult {
  task: SceneImageTaskRecord;
  duplicate: boolean;
}

/**
 * 图层标识与前端选项标题的标题契约（DL-189）。
 * 接口只返回 `background` / `full_scene` 标识，界面按此表显示选项标题，
 * 后端不向接口暴露路径、模型目录、服务地址或凭据。
 */
export const SCENE_IMAGE_LAYER_TITLES = {
  background: "只换背景",
  full_scene: "人物与背景",
} as const satisfies Record<SceneImageLayerMode, string>;

/** 按目标回复给出的可用图层；配置未就绪时 layers 为空并带中文原因。 */
export interface SceneImageOptionsResult {
  layers: SceneImageLayerMode[];
  reason?: string;
}

export interface SceneImageAssetFile {
  data: Buffer;
  mediaType: string;
}

/** 按消息撤销过场图的清理结果，供轮次删改调用方记录与观测。 */
export interface SceneImageMessageCancellationResult {
  /** 被置为终态墓碑的任务编号（含在途与已成功的旧任务）。 */
  canceledTaskIds: string[];
  /** 已删除记录的受管素材编号。 */
  removedAssetIds: string[];
  /** 记录已删除但文件未能清理、需后续维护的相对路径。 */
  undeletedFiles: string[];
}

interface ActiveSceneImageTask {
  roleId: string;
  windowId: string;
  messageId: string;
  controller: AbortController;
  promise: Promise<void>;
}

export class SceneImageService {
  private readonly automaticWindows = new Set<string>();
  private readonly captureImageService: SceneImageServiceOptions["captureImageService"];
  private readonly mediaMaintenance: MediaMaintenance | undefined;
  private readonly now: () => Date;
  private readonly planner: SceneImagePlannerPort;
  private readonly generator: SceneImageGeneratorPort;
  private readonly generationTimeoutOverride: number | null;
  private readonly inspect: typeof inspectImage;
  private readonly isRoleDeleting: (roleId: string) => boolean;
  private readonly inFlight = new Map<string, Set<Promise<void>>>();
  private readonly activeTasks = new Map<string, ActiveSceneImageTask>();
  private readonly controllers = new Set<AbortController>();
  private readonly controllerRoles = new Map<AbortController, string>();
  private closed = false;

  constructor(
    private readonly appStore: AppStore,
    private readonly roleAccess: RoleAccess,
    private readonly dataRoot: string,
    options: SceneImageServiceOptions = {},
  ) {
    this.mediaMaintenance = options.mediaMaintenance;
    this.captureImageService = options.captureImageService;
    this.now = options.now ?? (() => new Date());
    this.planner = options.planner ?? new FixedSceneImagePlanner();
    this.generator = options.generator ?? new FakeSceneImageGenerator();
    this.generationTimeoutOverride = options.generationTimeoutMs ?? null;
    this.inspect = options.imageInspector ?? inspectImage;
    this.isRoleDeleting = options.isRoleDeleting ?? (() => false);
  }

  captureAutomaticConfig(roleId: string, db: Database.Database): SceneImageConfigSnapshot | null {
    const settings = new SceneImageSettingsStore(db, roleId).get();
    if (!settings?.autoGenerateEnabled || this.closed || this.isRoleDeleting(roleId)) return null;
    // 无可用服务也保存该轮的明确决定；不允许自动任务使用手动占位图。
    try {
      const captured = this.captureImageService?.(roleId);
      if (captured?.settings?.serviceId === settings.serviceId && captured.service) {
        return attachPinnedReferences(captured, db, roleId);
      }
    } catch { /* 服务目录或配置当前不可用。 */ }
    return attachPinnedReferences({ version: 1, settings, service: null }, db, roleId);
  }

  resumeAutomatic(roleId: string): void {
    if (this.closed || this.isRoleDeleting(roleId)) return;
    const windows = this.roleAccess.withStore(roleId, ({ business }) => new Set(
      new SceneImageStore(business.db, roleId).listUnfinished()
        .filter(task => task.trigger === "auto" && task.status === "queued").map(task => task.windowId),
    ));
    for (const windowId of windows) this.dispatchAutomatic(roleId, windowId);
  }

  dispatchAutomatic(roleId: string, windowId: string): void {
    if (this.closed || this.isRoleDeleting(roleId) || this.automaticWindows.has(windowId)) return;
    const queued = this.roleAccess.withStore(roleId, storage => {
      // 自动任务已有持久队列。正常派发、前一张图结束和重启恢复都需要等待场景补写。
      if (new SceneExtractionStore(storage.business.db, roleId).hasOpen(windowId)) return null;
      const store = new SceneImageStore(storage.business.db, roleId);
      const task = store.nextAutomatic(windowId);
      return task ? { task, config: store.getTaskConfig(task.taskId) } : null;
    });
    if (!queued) return;
    const { task, config } = queued;
    this.automaticWindows.add(windowId);
    let release: (() => void) | undefined;
    if (config?.service && config.settings) {
      try {
        release = this.mediaMaintenance?.claim("image", config.settings.serviceId, roleId);
      } catch (error) {
        try {
          this.settle(roleId, task.taskId, errorCodeOf(error, "SCENE_IMAGE_SERVICE_UNAVAILABLE"), messageOf(error));
        } finally {
          this.automaticWindows.delete(windowId);
        }
        this.dispatchAutomatic(roleId, windowId);
        return;
      }
    }
    void this.start(roleId, windowId, task.taskId, task.messageId, release).finally(() => {
      this.automaticWindows.delete(windowId);
      this.dispatchAutomatic(roleId, windowId);
    });
  }

  /**
   * 从一条已保存的角色回复发起手动任务。
   * 同一幂等键复用原任务，不重复规划或出图。
   */
  requestManual(
    roleId: string,
    windowId: string,
    messageId: string,
    input: RequestSceneImageInput,
  ): SceneImageRequestResult {
    // 删除正在收尾：不再接收新任务，已接收的任务按原规则结算或取消。
    if (this.isRoleDeleting(roleId)) {
      throw new AppError(
        409,
        "ROLE_DELETING",
        "角色正在删除，不能再生成过场图",
        { roleId },
      );
    }
    const customPrompt =
      input.prompt === undefined ? undefined : input.prompt.trim();
    if (customPrompt !== undefined && customPrompt.length === 0) {
      throw new SceneImagePlanInvalidError("画面提示词为空");
    }
    if (
      customPrompt !== undefined &&
      customPrompt.length > MAX_SCENE_IMAGE_REDRAW_PROMPT_CHARS
    ) {
      throw new SceneImagePlanInvalidError("画面提示词过长");
    }
    const negativePrompt = sceneImageNegativePromptSchema.optional().safeParse(input.negativePrompt);
    if (!negativePrompt.success) throw new SceneImagePlanInvalidError("负向提示词过长或无效");
    // 重放已有幂等请求不启动新的调用，即使服务维护中也应返回原任务。
    // 此处只读；真正创建时仍由 createTask 的事务与唯一索引兜底。
    const existing = this.roleAccess.withStore(roleId, (storage) => {
      storage.business.getWindow(roleId, windowId);
      return new SceneImageStore(storage.business.db, roleId).findManualTask(windowId, messageId, input.idempotencyKey);
    });
    if (existing !== null) return { task: existing, duplicate: true };
    // 接收任务时就固定当前生图配置，规划期间修改模型或锚点不影响本次任务。
    const savedConfig = this.generator.lock?.(roleId) ?? null;
    const config = savedConfig?.settings && negativePrompt.data !== undefined
      ? { ...savedConfig, settings: { ...savedConfig.settings, negativePrompt: negativePrompt.data } }
      : savedConfig;
    const release = this.mediaMaintenance?.claim('image', config?.settings?.serviceId, roleId);
    let result: SceneImageRequestResult;
    try { result = this.roleAccess.withStore(roleId, (storage) => {
      storage.business.getWindow(roleId, windowId);
      const db = storage.business.db;
      const store = new SceneImageStore(db, roleId);
      const anchor = store.getAnchor(windowId, messageId);
      if (anchor === null) {
        throw new MessageNotFoundError(windowId, messageId);
      }
      if (anchor.sender !== "assistant") {
        throw new SceneImageAnchorInvalidError("只能从角色回复发起过场图");
      }
      if (anchor.status === "generating") {
        throw new SceneImageAnchorInvalidError(
          "回复仍在生成，完成或中断后再发起过场图",
        );
      }
      if (anchor.executionId === null) {
        throw new SceneImageAnchorInvalidError("目标回复缺少执行归属");
      }
      const segments = new ConversationStore(db, roleId).listMessageSegments(
        messageId,
      );
      if (segments.length === 0) {
        throw new SceneImageSegmentsMissingError(messageId);
      }
      const first = segments[0]!;
      const last = segments.at(-1)!;
      // 图生图在接收事务里固定当时的服饰参考图；之后热替换只影响后续任务。
      const baseConfig =
        config?.settings?.modelType === "img2img"
          ? { ...config, pinnedReferences: pinnedReferencesFrom(db, roleId) }
          : config;
      const pinnedConfig =
        customPrompt === undefined
          ? baseConfig
          : {
              version: 1 as const,
              settings: baseConfig?.settings ?? null,
              service: baseConfig?.service ?? null,
              ...(baseConfig?.pinnedReferences
                ? { pinnedReferences: baseConfig.pinnedReferences }
                : {}),
              customPrompt,
            };
      return store.createTask({
        roleId,
        windowId,
        messageId,
        executionId: anchor.executionId,
        trigger: "manual",
        layerMode: input.layerMode ?? "background",
        startSegmentId: first.segmentId,
        endSegmentId: last.segmentId,
        idempotencyKey: input.idempotencyKey,
        config: pinnedConfig,
        now: this.nowIso(),
      });
    }); } catch (error) { release?.(); throw error; }
    if (!result.duplicate) {
      this.start(roleId, windowId, result.task.taskId, result.task.messageId, release);
    } else { release?.(); }
    return result;
  }

  getTask(roleId: string, windowId: string, taskId: string): SceneImageTaskRecord {
    return this.roleAccess.withStore(roleId, (storage) => {
      const task = new SceneImageStore(
        storage.business.db,
        roleId,
      ).getTask(windowId, taskId);
      if (task === null) {
        throw new SceneImageTaskNotFoundError(windowId, taskId);
      }
      return task;
    });
  }

  /**
   * `GET .../scene-image-options` 的读取契约（DL-189）。
   *
   * 返回 `{ layers, reason? }`：`layers` 只含后端已确认可生成的图层标识，
   * 标题按 `SCENE_IMAGE_LAYER_TITLES` —— background =「只换背景」、
   * full_scene =「人物与背景」；`reason` 是可展示的中文说明，只在存在
   * 不可用图层时提供。判定依据为目标回复保存的服饰、该服饰的参考图、
   * 角色生图模式与实际工作流，不读取也不返回绝对路径或服务凭据。
   *
   * 目标回复的归属错误沿用既有守卫；生图服务未配置、停用或已删除时
   * 返回空 `layers`，不抛配置错误。
   */
  getOptions(
    roleId: string,
    windowId: string,
    messageId: string,
  ): SceneImageOptionsResult {
    const config = this.captureOptionsConfig(roleId);
    return this.roleAccess.withStore(roleId, (storage) => {
      storage.business.getWindow(roleId, windowId);
      const store = new SceneImageStore(storage.business.db, roleId);
      const anchor = store.getAnchor(windowId, messageId);
      if (anchor === null) {
        throw new MessageNotFoundError(windowId, messageId);
      }
      if (anchor.sender !== "assistant") {
        throw new SceneImageAnchorInvalidError("只能从角色回复发起过场图");
      }
      if (anchor.status === "generating") {
        throw new SceneImageAnchorInvalidError(
          "回复仍在生成，完成或中断后再发起过场图",
        );
      }
      if (anchor.executionId === null) {
        throw new SceneImageAnchorInvalidError("目标回复缺少执行归属");
      }
      const settings = config?.settings;
      if (settings === null || settings === undefined) {
        return { layers: [], reason: "生图服务尚未配置或不可用" };
      }
      const outfit = store.outfitForMessage(windowId, messageId);
      const hasReference =
        outfit !== null &&
        sceneReference(storage, roleId, outfit.outfitId) !== null;
      const support = availableSceneImageLayers(settings, hasReference, config?.service?.referenceLimit);
      if (support.unavailable.length === 0) {
        return { layers: support.layers };
      }
      const reason = support.unavailable
        .map(
          (item) =>
            `${SCENE_IMAGE_LAYER_TITLES[item.layer]}不可用：${item.reason}`,
        )
        .join("；");
      return { layers: support.layers, reason };
    });
  }

  /** 读取展示用配置；服务缺失、停用或角色存储暂不可用时按配置未就绪处理。 */
  private captureOptionsConfig(roleId: string): SceneImageConfigSnapshot | null {
    try {
      return this.captureImageService?.(roleId) ?? null;
    } catch {
      return null;
    }
  }

  /** 受管图片读取：只按角色归属取图，路径与真实服务配置留在后端。 */
  readAsset(roleId: string, assetId: string): SceneImageAssetFile {
    return this.roleAccess.withStore(roleId, (storage) => {
      const asset = new SceneImageStore(
        storage.business.db,
        roleId,
      ).getAsset(assetId);
      if (asset === null) {
        throw new SceneImageAssetNotFoundError(assetId);
      }
      const filePath = resolveAssetPath(
        storage.paths.sceneImageDir,
        asset.relativePath,
      );
      let data: Buffer;
      try {
        data = fs.readFileSync(filePath);
      } catch {
        throw new SceneImageAssetFileMissingError(assetId);
      }
      if (!matchesMediaType(data, asset.mediaType) || data.length !== asset.byteSize) {
        throw new AppError(
          500,
          "SCENE_IMAGE_ASSET_CORRUPT",
          "过场图素材格式或长度与记录不一致",
          { assetId },
        );
      }
      return { data, mediaType: asset.mediaType };
    });
  }

  /** 启动时把上次未完成的任务结算为可追溯的失败，避免永久停留在执行中。 */
  recoverOnStartup(): number {
    const queues = new Map<string,string>();
    let settled = 0;
    for (const index of this.appStore.listRoleIndexes()) {
      if (index.initStatus !== "ready") {
        continue;
      }
      try {
        settled += this.roleAccess.withStore(index.roleId, (storage) => {
          const store = new SceneImageStore(storage.business.db, index.roleId);
          let count = 0;
          for (const task of store.listUnfinished()) {
            if (task.trigger === "auto" && task.status === "queued") {
              queues.set(task.windowId, index.roleId);
              continue;
            }
            const failed = store.failTask(
              task.taskId,
              task.trigger === "auto" && task.status === "generating" ? "SCENE_IMAGE_GENERATION_OUTCOME_UNKNOWN" : INTERRUPTED_CODE,
              task.status === "generating" ? "生成阶段中断，外部是否已出图尚未确认" : "服务重启，未完成的过场图任务已终止",
              this.nowIso(),
            );
            if (failed !== null) {
              count += 1;
            }
          }
          return count;
        });
      } catch {
        // 单个角色库不可读时跳过，不阻塞其他角色启动。
      }
    }
    for (const [windowId, roleId] of queues) this.dispatchAutomatic(roleId, windowId);
    return settled;
  }

  async waitForIdle(roleId: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tasks = this.inFlight.get(roleId);
      if (tasks === undefined || tasks.size === 0) {
        return;
      }
      await delay(10);
    }
    throw new Error("SCENE_IMAGE_IDLE_TIMEOUT");
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers) {
      controller.abort();
    }
    const tasks = [...this.inFlight.values()].flatMap((set) => [...set]);
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /** 中止该角色正在进行的过场图任务并等待收尾；删除角色前调用。 */
  async cancelRole(roleId: string): Promise<void> {
    for (const [controller, id] of this.controllerRoles) {
      if (id === roleId) {
        controller.abort();
      }
    }
    const tasks = this.inFlight.get(roleId);
    if (tasks !== undefined) {
      await Promise.allSettled([...tasks]);
    }
  }

  /**
   * DL-204：按消息编号撤销过场图，供轮次删改/重生成前统一清理。
   *
   * 语义：
   * - 只作用于该角色该窗口该条消息，其他消息与角色的任务、文件保持不变；
   * - 先标记任务终态 `skipped`（墓碑）并删除受管素材记录，再删除磁盘文件，
   *   因此晚到的生成结果会因任务不再是 `generating` 而被拒绝，不会重新落库；
   * - 已成功的旧素材仅在消息被撤回/重生成时清理；正常的「重新生成过场图」
   *   不经过本方法，仍按原逻辑保留旧资产；
   * - 中止在途任务并等待其收尾，确保临时文件被丢弃；重复调用是幂等的。
   */
  async cancelForMessage(
    roleId: string,
    windowId: string,
    messageId: string,
  ): Promise<SceneImageMessageCancellationResult> {
    const active = [...this.activeTasks.values()].filter(
      (task) =>
        task.roleId === roleId &&
        task.windowId === windowId &&
        task.messageId === messageId,
    );
    // 先触发中止，让竞速等待立刻返回；随后同步落库墓碑，防止微任务里的结算抢先。
    for (const task of active) {
      task.controller.abort();
    }
    const plan = this.roleAccess.withStore(roleId, (storage) =>
      new SceneImageStore(storage.business.db, roleId).cancelForMessage(
        windowId,
        messageId,
        this.nowIso(),
        SCENE_IMAGE_MESSAGE_MUTATED_CODE,
        MESSAGE_MUTATED_SUMMARY,
      ),
    );
    const undeletedFiles = this.removeManagedAssets(roleId, plan.assets);
    if (active.length > 0) {
      await Promise.allSettled(active.map((task) => task.promise));
    }
    return {
      canceledTaskIds: plan.canceledTaskIds,
      removedAssetIds: plan.assets.map((asset) => asset.assetId),
      undeletedFiles,
    };
  }

  /** 删除已从记录中移除的受管素材文件；失败项留给后续维护并随结果返回。 */
  private removeManagedAssets(
    roleId: string,
    assets: ReadonlyArray<{ assetId: string; relativePath: string }>,
  ): string[] {
    if (assets.length === 0) {
      return [];
    }
    const sceneImageDir = rolePaths(this.dataRoot, roleId).sceneImageDir;
    const undeleted: string[] = [];
    for (const asset of assets) {
      let filePath: string;
      try {
        filePath = resolveAssetPath(sceneImageDir, asset.relativePath);
      } catch {
        undeleted.push(asset.relativePath);
        continue;
      }
      try {
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        console.warn(
          `[scene-image] 撤销过场图素材未能删除：${filePath}（${messageOf(error)}）`,
        );
        undeleted.push(asset.relativePath);
      }
    }
    return undeleted;
  }

  private start(
    roleId: string,
    windowId: string,
    taskId: string,
    messageId: string,
    release?: () => void,
  ): Promise<void> {
    if (this.closed) {
      this.settle(roleId, taskId, INTERRUPTED_CODE, "服务已关闭，任务未开始");
      release?.();
      return Promise.resolve();
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    this.controllerRoles.set(controller, roleId);
    // 外层任务可因超时先结算；服务调用的领取须保留到生成器自身真正结束。
    const generation = { pending: null as Promise<unknown> | null };
    let promise: Promise<void>;
    promise = this.run(roleId, windowId, taskId, controller.signal, generation)
      // 兜底：任何未预期异常都要留下终态，不能让任务停在 generating。
      .catch((error) => {
        this.settle(
          roleId,
          taskId,
          errorCodeOf(error, "SCENE_IMAGE_INTERNAL_ERROR"),
          messageOf(error),
          controller.signal,
        );
      })
      .finally(() => {
        if (release && generation.pending) void generation.pending.then(release, release);
        else release?.();
        this.activeTasks.delete(taskId);
        this.controllers.delete(controller);
        this.controllerRoles.delete(controller);
        const tasks = this.inFlight.get(roleId);
        if (tasks !== undefined) {
          tasks.delete(promise);
          if (tasks.size === 0) {
            this.inFlight.delete(roleId);
          }
        }
      });
    const tasks = this.inFlight.get(roleId) ?? new Set<Promise<void>>();
    tasks.add(promise);
    this.inFlight.set(roleId, tasks);
    this.activeTasks.set(taskId, {
      roleId,
      windowId,
      messageId,
      controller,
      promise,
    });
    return promise;
  }

  private async run(
    roleId: string,
    windowId: string,
    taskId: string,
    signal: AbortSignal,
    generation: { pending: Promise<unknown> | null },
  ): Promise<void> {
    const prepared = this.roleAccess.withStore(roleId, (storage) => {
      const db = storage.business.db;
      const store = new SceneImageStore(db, roleId);
      const task = store.getTask(windowId, taskId);
      if (task?.status !== "queued") {
        return null;
      }
      const config = store.getTaskConfig(taskId);
      if (task.trigger === "auto") {
        if (!config?.service || !config.settings) {
          store.failTask(taskId, "SCENE_IMAGE_AUTO_NO_SERVICE", "未绑定可用的生图服务", this.nowIso(), "skipped");
          return null;
        }
        const last = store.previousAutomaticGeneration(windowId);
        const cool = (config.settings.autoCooldownMinutes ?? 30) * 60_000;
        if (last && cool > 0 && Date.parse(task.createdAt) < Date.parse(last) + cool) {
          store.failTask(taskId, "SCENE_IMAGE_AUTO_COOLDOWN", "本窗口仍在自动生成冷却时间内", this.nowIso(), "skipped");
          return null;
        }
      }
      const anchor = store.getAnchor(windowId, task.messageId);
      if (anchor === null) {
        return null;
      }
      const outfit = store.outfitForMessage(windowId, task.messageId);
      const segments = new ConversationStore(db, roleId).listMessageSegments(task.messageId);
      const earlierOutfits = new Map<string, NonNullable<typeof outfit>>();
      for (const segment of segments) {
        if (!segment.outfitId || segment.outfitId === outfit?.outfitId || earlierOutfits.has(segment.outfitId)) continue;
        const earlier = store.outfitForMessage(windowId, task.messageId, segment.segmentId);
        if (earlier) earlierOutfits.set(earlier.outfitId, earlier);
      }
      // DL-210 阶段 3：规划前固定场景快照。最新轮用窗口当前账本（含用户手改），
      // 历史轮只读该消息保存的快照，绝不把后来的地点／服装倒灌进旧画面。
      const sceneSnapshot = loadSceneSnapshot(
        db,
        roleId,
        windowId,
        task.messageId,
        storage.business.getWindow(roleId, windowId).dialogueMode,
        task.executionId,
      );
      if (skipSuperseded(store, task, sceneSnapshot, this.nowIso())) return null;
      const img2img = config?.settings?.modelType === "img2img" && config?.service?.referenceLimit !== 0;
      const settings = config?.settings;
      const attire = sceneSnapshot?.state.roleAttire;
      const attireOverride = attireClothingOverride(attire);
      const roleName = storage.business.getRole(roleId).displayName;
      const textAnchors = settings?.modelType === "text2img" ? {
        roleName,
        appearance: settings.basePrompt,
        clothing: attireOverride ?? (outfit ? settings.outfitPrompts[outfit.outfitId] ?? outfit.description ?? outfit.name : ""),
        previousScene: store.previousCharacterScene(windowId, anchor.sequence),
      } : undefined;
      let pinnedReference: SceneImageReferenceImage | undefined;
      let referenceError: unknown;
      if (outfit && img2img && (task.trigger !== "manual" || task.layerMode === "full_scene")) {
        // 在第一次异步规划前固定当时的服饰图；之后更换参考图不会改变这一轮。
        // 优先用任务接收时固定的引用记录：热替换把当前行换掉后仍能读到旧文件。
        const pinned = config?.pinnedReferences?.[outfit.outfitId];
        try {
          pinnedReference = pinned
            ? readSceneReferenceByRecord(storage, { outfitId: outfit.outfitId, ...pinned })
            : readSceneReference(storage, roleId, outfit.outfitId);
        }
        catch (error) { referenceError = error; }
      }
      return {
        task,
        content: anchor.content,
        segments,
        earlierOutfits,
        outfit,
        textAnchors,
        pinnedReference, referenceError,
        reference:
          outfit === null || settings || img2img || textAnchors
            ? null
            : store.characterReferenceForOutfit(outfit.outfitId),
        context: store.listContextMessages(
          windowId,
          anchor.sequence,
          textAnchors ? 16 : MAX_CONTEXT_MESSAGES,
        ),
        config,
        appearanceDir: storage.paths.appearanceDir,
        sceneSnapshot,
        attireOverride,
        roleName,
      };
    });
    if (prepared === null) {
      return;
    }
    const { task, segments } = prepared;
    if (segments.length === 0) {
      this.settle(
        roleId,
        taskId,
        "SCENE_IMAGE_SEGMENTS_MISSING",
        "目标回复没有可用的句段",
      );
      return;
    }
    const outfitInput: SceneImageOutfitInput =
      prepared.outfit === null
        ? {
            outfitId: null,
            name: null,
            description: prepared.attireOverride,
            hasCharacterReference: false,
          }
        : {
            outfitId: prepared.outfit.outfitId,
            name: prepared.attireOverride ? null : prepared.outfit.name,
            description: prepared.attireOverride ?? prepared.outfit.description,
            hasCharacterReference: !!prepared.pinnedReference || prepared.reference !== null,
          };
    const context: SceneImageContextMessage[] = prepared.context;
    const customPrompt = prepared.config?.customPrompt;
    let plan: SceneImagePlanRecord;
    if (customPrompt !== undefined) {
      plan = {
        description: customPrompt,
        finalPrompt: customPrompt,
        rawPrompt: true,
        layerMode: task.layerMode,
        startSegmentId: segments[0]!.segmentId,
        endSegmentId: segments.at(-1)!.segmentId,
      };
    } else {
      const planning = this.roleAccess.withStore(roleId, (storage) =>
        new SceneImageStore(storage.business.db, roleId).markPlanning(
          taskId,
          this.nowIso(),
        ),
      );
      if (planning === null) {
        return;
      }
      try {
        const planned = normalizePlan(
          await raceWithSignal(
            this.planner.plan(
              {
                roleId,
                windowId,
                messageId: task.messageId,
                trigger: task.trigger,
                executionId: task.executionId,
                content: prepared.content,
                useVisualDirector: prepared.config?.settings?.useVisualDirector ?? false,
                artDirection: prepared.config?.settings ? chosenBrush(prepared.config.settings) : undefined,
                segments,
                outfit: outfitInput,
                segmentOutfits: [...prepared.earlierOutfits.values()].map(item => ({
                  outfitId: item.outfitId, name: item.name,
                  clothing: prepared.config?.settings?.outfitPrompts[item.outfitId] ?? item.description ?? item.name,
                })),
                ...(prepared.textAnchors ? { textAnchors: prepared.textAnchors } : {}),
                 ...(prepared.config?.settings ? { canvas: {
                   width: prepared.config.settings.width,
                   height: prepared.config.settings.height,
                 } } : {}),
                context,
                requestedLayerMode:
                  task.trigger === "manual" ? task.layerMode : null,
                ...(prepared.sceneSnapshot
                  ? { sceneSnapshot: prepared.sceneSnapshot }
                  : {}),
              },
              signal,
            ),
            signal,
          ),
          task,
          segments,
        );
        const end = segments.find(segment => segment.segmentId === planned.endSegmentId);
        if (task.trigger === "auto" && planned.layerMode === "background" && end?.background?.assetId &&
            !prepared.sceneSnapshot?.changeFlags?.lightingChanged) {
          throw new SceneImageNotSelected("当前地点已有可用的世界书背景。");
        }
        const last = segments.at(-1);
        const actualClothing = planned.layerMode === "full_scene" &&
          (end?.segmentId === last?.segmentId || (prepared.sceneSnapshot?.changeFlags?.outfitChanged === false &&
            end?.outfitId === last?.outfitId)) ? prepared.attireOverride : null;
        const cast = actualClothing && planned.cast
          ? planned.cast.map(person => person.name === prepared.roleName
            ? { ...person, clothing: actualClothing } : person)
          : planned.cast;
        const physicalChange = prepared.sceneSnapshot?.state.roleAttire?.hairAndBodyDelta;
        const roleInCast = cast?.some(person => person.name === prepared.roleName) ?? false;
        const description = actualClothing
          ? prepared.config?.settings?.modelType === "img2img"
            ? roleInCast
              ? `${planned.description}${physicalChange ? `。发型与体表：${physicalChange}` : ""}`
              : `${planned.description}。以当前着装覆盖参考图衣着：${actualClothing}${physicalChange ? `。发型与体表：${physicalChange}` : ""}`
            : roleInCast ? planned.description
              : `${planned.description}。主角色当前着装：${actualClothing}`
          : planned.description;
        const finalPrompt = resolveSceneImageGenerationPrompt({
          settings: prepared.config?.settings,
          layerMode: planned.layerMode,
          prompt: description,
          cast,
          shot: planned.shot,
          shotTone: planned.shotTone,
          canvas: prepared.config?.settings
            ? { width: prepared.config.settings.width, height: prepared.config.settings.height }
            : undefined,
        });
        plan = { ...planned, description, ...(cast === undefined ? {} : { cast }), finalPrompt };
      } catch (error) {
        if (task.trigger === "auto" && error instanceof SceneImageNotSelected) {
          this.roleAccess.withStore(roleId, storage => new SceneImageStore(storage.business.db, roleId).failTask(
            taskId, "SCENE_IMAGE_AUTO_NOT_SELECTED", error.message, this.nowIso(), "skipped"));
          return;
        }
        this.settle(
          roleId,
          taskId,
          errorCodeOf(error, "SCENE_IMAGE_PLAN_FAILED"),
          messageOf(error),
          signal,
        );
        return;
      }
    }

    const generating = this.roleAccess.withStore(roleId, (storage) => {
      const store = new SceneImageStore(storage.business.db, roleId);
      // 规划本身也可能耗时。发图前再核对一次，生成中的任务不能在后续回复到来时重复派发。
      if (skipSuperseded(store, task, prepared.sceneSnapshot, this.nowIso())) return null;
      return store.markGenerating(taskId, plan, this.nowIso());
    });
    if (generating === null) {
      return;
    }

    // 纯背景图不带角色参考；整幅图在服饰素材可读时才附带，缺失时降级为无参考。
    let references: SceneImageReferenceImage[] =
      plan.layerMode === "full_scene"
        ? (prepared.pinnedReference ? [prepared.pinnedReference] : this.loadReferenceImages(prepared.reference, prepared.appearanceDir))
        : [];
    // 外层等待上限采用任务接收时固定的服务超时，与客户端内部上限保持一致；
    // 未配置真实服务或旧任务没有快照时用默认值。
    const generationTimeoutMs =
      this.generationTimeoutOverride ??
      prepared.config?.service?.timeoutMs ??
      DEFAULT_GENERATION_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(generationTimeoutMs);
    const generationSignal = AbortSignal.any([signal, timeout]);
    const assertActive = (): void => {
      if (signal.aborted) {
        throw new SceneImageCanceledError();
      }
      if (timeout.aborted) {
        throw new SceneImageGenerationTimeoutError(generationTimeoutMs);
      }
    };
    const paths = rolePaths(this.dataRoot, roleId);
    let writtenPath: string | null = null;
    try {
      // 服务侧竞速：生成器不理会 AbortSignal 时，超时或关闭也能立即结算，
      // 生成器之后返回的结果不再写盘或改变任务状态。
      const frameOutfitId = segments.find(segment => segment.segmentId === plan.endSegmentId)?.outfitId;
      const earlier = frameOutfitId ? prepared.earlierOutfits.get(frameOutfitId) : undefined;
      const frameOutfit = earlier ?? outfitInput;
      if (plan.layerMode === "full_scene") {
        if (!earlier && prepared.referenceError && !prepared.config?.settings?.workflows?.person &&
            !prepared.config?.service?.referenceLimit) throw prepared.referenceError;
        if (earlier) {
          references = this.roleAccess.withStore(roleId, storage => {
            const pinned = prepared.config?.pinnedReferences?.[earlier.outfitId];
            if (prepared.config?.service?.referenceLimit === 0) return [];
            if (prepared.config?.settings?.modelType === "img2img") {
              const record = pinned ? { outfitId: earlier.outfitId, ...pinned } : sceneReference(storage, roleId, earlier.outfitId);
              return record ? [readSceneReferenceByRecord(storage, record)] : [];
            }
            if (prepared.config?.settings?.modelType === "text2img") return [];
            return this.loadReferenceImages(
              new SceneImageStore(storage.business.db, roleId).characterReferenceForOutfit(earlier.outfitId), prepared.appearanceDir,
            );
          });
        }
      }
      const generatingCall = this.generator.generate({
          roleId,
          prompt: plan.rawPrompt ? (plan.finalPrompt ?? plan.description) : plan.description,
          ...(plan.rawPrompt ? { rawPrompt: true } : {}),
          ...(plan.cast === undefined ? {} : { cast: plan.cast }),
          ...(plan.shot === undefined ? {} : { shot: plan.shot }),
          ...(plan.shotTone === undefined ? {} : { shotTone: plan.shotTone }),
          ...(prepared.config?.settings
            ? { canvas: { width: prepared.config.settings.width, height: prepared.config.settings.height } }
            : {}),
          layerMode: plan.layerMode,
          outfit: {
            outfitId: frameOutfit.outfitId,
            name: frameOutfit.name,
            description: frameOutfit.description,
          },
          ...(references.length === 0 ? {} : { references }),
          ...(prepared.config === null ? {} : { config: prepared.config }),
          signal: generationSignal,
        });
      generation.pending = generatingCall;
      const generated = await raceWithSignal(generatingCall, generationSignal);
      assertActive();
      if (generated.data.length === 0) {
        throw new SceneImageGenerationFailedError("生成结果为空");
      }
      if (generated.data.length > MAX_SCENE_IMAGE_BYTES) {
        throw new SceneImageGenerationFailedError("生成结果超过 32 MiB 上限");
      }
      // 解码同样参与竞速：关闭或超时不必等完整解码结束。
      const inspected = await raceWithSignal(
        this.inspect(generated.data, "scene-image.png"),
        generationSignal,
      );
      assertActive();
      const assetId = randomUUID();
      const relativePath = `scene-images/${assetId}${inspected.extension}`;
      const absolutePath = path.join(paths.roleDir, relativePath);
      fs.mkdirSync(paths.sceneImageDir, { recursive: true });
      // 排他打开成功即取得新文件的所有权，先登记清理目标再写入；
      // 中途失败会删除已创建的文件，目标已存在时 open 抛 EEXIST，不进入清理。
      const fd = fs.openSync(absolutePath, "wx");
      writtenPath = absolutePath;
      try {
        fs.writeFileSync(fd, generated.data);
      } finally {
        fs.closeSync(fd);
      }
      // 写盘后、提交前再复查一次取消，避免关闭期间落库成功。
      assertActive();
      this.roleAccess.withStore(roleId, (storage) =>
        new SceneImageStore(storage.business.db, roleId).completeTask(
          taskId,
          {
            assetId,
            mediaType: inspected.mediaType,
            relativePath,
            width: inspected.width,
            height: inspected.height,
            byteSize: generated.data.length,
            createdAt: this.nowIso(),
          },
          this.nowIso(),
        ),
      );
    } catch (error) {
      // 清理失败不能阻断结算：保留原失败原因，另行记录未清理文件。
      const cleanupNote = this.discardUncommitted(writtenPath);
      const settled =
        timeout.aborted && !signal.aborted
          ? new SceneImageGenerationTimeoutError(generationTimeoutMs)
          : error;
      this.settle(
        roleId,
        taskId,
        errorCodeOf(settled, "SCENE_IMAGE_GENERATION_FAILED"),
        messageOf(settled),
        signal,
        cleanupNote,
      );
    }
  }

  /**
   * 删除未提交的素材文件。删除被拒绝时返回简短说明，
   * 由调用方写入错误摘要并通过日志留下完整路径。
   */
  private discardUncommitted(filePath: string | null): string | null {
    if (filePath === null) {
      return null;
    }
    try {
      fs.rmSync(filePath, { force: true });
      return null;
    } catch (error) {
      console.warn(
        `[scene-image] 未提交文件未能清理：${filePath}（${messageOf(error)}）`,
      );
      return "未提交文件未能清理";
    }
  }

  /**
   * 读取服饰参考图。素材缺失、格式不符或超出上限时返回空数组，
   * 让生成在无参考图的情况下继续，而不是把整张图判为失败。
   */
  private loadReferenceImages(
    reference: SceneImageCharacterReference | null,
    appearanceDir: string,
  ): SceneImageReferenceImage[] {
    if (reference === null) {
      return [];
    }
    const root = path.resolve(appearanceDir);
    const target = path.resolve(path.dirname(root), reference.relativePath);
    if (!target.startsWith(`${root}${path.sep}`)) {
      return [];
    }
    let data: Buffer;
    try {
      data = fs.readFileSync(target);
    } catch {
      return [];
    }
    if (data.length === 0 || data.length > MAX_REFERENCE_BYTES) {
      return [];
    }
    if (!matchesMediaType(data, reference.mediaType)) {
      return [];
    }
    return [{ role: "character", mediaType: reference.mediaType, data }];
  }

  private settle(
    roleId: string,
    taskId: string,
    code: string,
    summary: string,
    signal?: AbortSignal,
    note?: string | null,
  ): void {
    const interrupted = signal?.aborted === true;
    const errorCode = interrupted ? INTERRUPTED_CODE : code;
    const suffix = note === null || note === undefined ? "" : `（${note}）`;
    const base = interrupted ? "服务关闭时任务未完成" : summary;
    const errorSummary = `${base.slice(
      0,
      Math.max(0, MAX_ERROR_SUMMARY_CHARS - suffix.length),
    )}${suffix}`;
    try {
      this.roleAccess.withStore(roleId, (storage) =>
        new SceneImageStore(storage.business.db, roleId).failTask(
          taskId,
          errorCode,
          errorSummary,
          this.nowIso(),
        ),
      );
    } catch {
      // 角色存储不可用时保留原记录，由下次启动结算。
    }
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}

/** 图生图任务接收时固定当时的服饰参考图；文生图或旧配置不附加。 */
function attachPinnedReferences(
  config: SceneImageConfigSnapshot,
  db: Database.Database,
  roleId: string,
): SceneImageConfigSnapshot {
  if (config.settings?.modelType !== "img2img") return config;
  return { ...config, pinnedReferences: pinnedReferencesFrom(db, roleId) };
}

/**
 * 读取目标助手消息对应的场景快照（DL-210 阶段 3）。
 *
 * - 目标是最新一条已完成／已中断助手消息：以窗口当前账本为准，用户在场景
 *   面板的手动修改与主角外观备注会立即进入规划；变化标记取该消息保存的快照。
 * - 目标是历史消息：只读该消息保存的 `message_scene_snapshots`，后续轮次的
 *   地点／服装变化不会倒灌进旧轮次；无快照的旧数据返回 null，保持原有行为。
 */
function loadSceneSnapshot(
  db: Database.Database,
  roleId: string,
  windowId: string,
  messageId: string,
  dialogueMode: DialogueMode,
  executionId: string | null = null,
): SceneImageSnapshotContext | null {
  const execRow = (
    executionId
      ? db
          .prepare("SELECT dialogue_preset_version FROM executions WHERE execution_id = ?")
          .get(executionId)
      : db
          .prepare(
            `SELECT e.dialogue_preset_version AS dialogue_preset_version
               FROM messages m
               JOIN executions e ON e.execution_id = m.execution_id
              WHERE m.message_id = ?`,
          )
          .get(messageId)
  ) as { dialogue_preset_version: number | null } | undefined;
  const resolvedPreset = resolveEffectiveRolePreset(
    new RoleDialoguePresetStore(db, roleId).getVersionConfig(
      execRow?.dialogue_preset_version ?? null,
    ),
  );

  const ledgerStore = new SceneLedgerStore(db, roleId);
  const messageSnapshot = ledgerStore.getMessageSnapshot(messageId);
  const latestAssistant = db
    .prepare(
      `SELECT message_id FROM messages
        WHERE window_id = ? AND sender = 'assistant' AND deleted_at IS NULL
          AND status IN ('completed', 'interrupted')
        ORDER BY sequence DESC, rowid DESC LIMIT 1`,
    )
    .get(windowId) as { message_id: string } | undefined;
  if (latestAssistant?.message_id !== messageId) {
    if (messageSnapshot === null) return null;
    const filtered = filterSceneStateForSceneImage(
      ledgerStore.projectSnapshot(messageSnapshot),
      resolvedPreset.enabledBuiltinGroups,
    );
    const hasManualProtagonist =
      filtered.userLocked.protagonistAppearance.trim().length > 0;
    if (isSceneLedgerEmpty(filtered) && !hasManualProtagonist) {
      return null;
    }
    return {
      state: filtered,
      changeFlags: messageSnapshot.changeFlags,
    };
  }
  const windowState = ledgerStore.getWindowState(windowId, dialogueMode);
  const filteredLatest = filterSceneStateForSceneImage(
    ledgerStore.projectCurrent(windowId, windowState, [], true).state,
    resolvedPreset.enabledBuiltinGroups,
  );
  const hasManualProtagonist =
    filteredLatest.userLocked.protagonistAppearance.trim().length > 0;
  if (
    windowState.version === 0 &&
    isSceneLedgerEmpty(filteredLatest) &&
    messageSnapshot === null &&
    !hasManualProtagonist
  ) {
    return null;
  }
  if (isSceneLedgerEmpty(filteredLatest) && !hasManualProtagonist) {
    return null;
  }
  return {
    state: filteredLatest,
    changeFlags: messageSnapshot?.changeFlags ?? null,
  };
}

function pinnedReferencesFrom(
  db: Database.Database,
  roleId: string,
): Record<string, { assetId: string; relativePath: string; mediaType: string }> {
  const rows = db.prepare(
    "SELECT outfit_id AS outfitId, asset_id AS assetId, relative_path AS relativePath, media_type AS mediaType FROM role_scene_references WHERE role_id = ?",
  ).all(roleId) as SceneReference[];
  const pinned: Record<string, { assetId: string; relativePath: string; mediaType: string }> = {};
  for (const row of rows) {
    pinned[row.outfitId] = {
      assetId: row.assetId,
      relativePath: row.relativePath,
      mediaType: row.mediaType,
    };
  }
  return pinned;
}

function skipSuperseded(store: SceneImageStore, task: SceneImageTaskRecord,
  snapshot: SceneImageSnapshotContext | null, now: string): boolean {
  if (task.trigger !== "auto" || snapshot?.changeFlags?.majorBeat ||
      !store.hasNewerAutomatic(task.windowId, task.messageId)) return false;
  store.failTask(task.taskId, "SCENE_IMAGE_AUTO_SUPERSEDED", "已推进到后续回复，跳过未发出的普通画面。", now, "skipped");
  return true;
}

function normalizePlan(
  plan: SceneImagePlanRecord,
  task: SceneImageTaskRecord,
  segments: readonly MessageSegmentRecord[],
): SceneImagePlanRecord {
  const byId = new Map(segments.map((segment) => [segment.segmentId, segment]));
  const start = byId.get(plan.startSegmentId);
  const end = byId.get(plan.endSegmentId);
  if (start === undefined || end === undefined) {
    throw new SceneImagePlanInvalidError("规划区间不属于目标回复", {
      startSegmentId: plan.startSegmentId,
      endSegmentId: plan.endSegmentId,
    });
  }
  if (start.ordinal > end.ordinal) {
    throw new SceneImagePlanInvalidError("规划区间起止顺序无效");
  }
  const description = plan.description.trim();
  if (description.length === 0) {
    throw new SceneImagePlanInvalidError("画面描述为空");
  }
  if (description.length > MAX_PROMPT_CHARS) {
    throw new SceneImagePlanInvalidError("画面描述过长");
  }
  const layerMode: SceneImageLayerMode =
    task.trigger === "manual" ? task.layerMode : plan.layerMode;
  // 规划的最后一句是生成时的衣着和环境依据。向前只能延伸到同一处、同一套造型。
  let first = start;
  if (task.trigger === "auto") {
    for (let i = segments.indexOf(end); i >= 0; i--) {
      const segment = segments[i]!;
      if (segment.ordinal < start.ordinal || segment.background?.location !== end.background?.location ||
          segment.background?.subLocation !== end.background?.subLocation ||
          segment.background?.assetId !== end.background?.assetId ||
          (layerMode === "full_scene" && segment.outfitId !== end.outfitId)) break;
      first = segment;
    }
  }
  return {
    description,
    ...(layerMode === "full_scene" && plan.cast !== undefined ? { cast: plan.cast } : {}),
    // 结构化镜头与尺度必须一并保留：拼装层靠它们决定模板与服装版型来源。
    ...(plan.shot === undefined ? {} : { shot: plan.shot }),
    ...(plan.shotTone === undefined ? {} : { shotTone: plan.shotTone }),
    layerMode,
    startSegmentId: first.segmentId,
    endSegmentId: end.segmentId,
  };
}

function resolveAssetPath(sceneImageDir: string, relativePath: string): string {
  const root = path.resolve(sceneImageDir);
  const roleDir = path.dirname(root);
  const target = path.resolve(roleDir, relativePath);
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new SceneImageAssetNotFoundError(path.basename(relativePath));
  }
  return target;
}

function matchesMediaType(data: Buffer, mediaType: string): boolean {
  if (mediaType === "image/png") {
    return (
      data.length >= 8 &&
      data.subarray(0, 8).equals(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      )
    );
  }
  if (mediaType === "image/jpeg") {
    return data.length >= 2 && data[0] === 0xff && data[1] === 0xd8;
  }
  if (mediaType === "image/webp") {
    return (
      data.length >= 12 &&
      data.toString("ascii", 0, 4) === "RIFF" &&
      data.toString("ascii", 8, 12) === "WEBP"
    );
  }
  return false;
}

function errorCodeOf(error: unknown, fallback: string): string {
  return error instanceof AppError ? error.code : fallback;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 让等待与信号解耦：信号中止时立即返回，不等底层实现配合。
 * 底层 promise 之后的结果会被忽略，但仍消费其拒绝，避免未处理异常。
 */
function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  const reason = (signal as { reason?: unknown }).reason;
  return reason instanceof Error ? reason : new SceneImageCanceledError();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
