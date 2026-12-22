import type { OutboundNetwork } from "../../model/outbound-network.js";
import { validateCloudImageSize } from "../../domain/cloud-image-size.js";
import { validateSceneWorkflows, workflowCandidates } from "../../scene/workflow-selection.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  AppError,
  ImageGenerationTimeoutError,
  ImageServiceDisabledError,
  ImageServiceNotFoundError,
  ModelBindingMissingError,
  ModelRequestFailedError,
  SceneImageAnchorImageRequiredError,
  SceneImageChatModelRequiredError,
  SceneImageNotConfiguredError,
} from "../../domain/errors.js";
import type {
  OutfitAssetRecord,
  OutfitRecord,
  UploadedImage,
} from "../../domain/appearance.js";
import type { ImageServiceProbeResult } from "../../domain/image-service.js";
import {
  isIncompleteCompletion,
  type ModelImageAttachment,
  type ModelPort,
  type ModelRequest,
  type ModelUsage,
} from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import {
  sceneImageSettingsSchema,
  DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT,
  type AnchorPromptTarget,
  type SceneImageAnchorPromptResult,
  type SceneImagePreviewResult,
  type SceneImageSettingsInput,
  type SceneImageSettingsRecord,
  type SceneImageSettingsView,
  type WorkflowKind,
} from "../../domain/scene-image-settings.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { SceneImageSettingsStore } from "../../storage/media/scene-image-settings-store.js";
import { discardReferenceFile, hasUnfinishedSceneImageTasks, MAX_SCENE_REFERENCE_BYTES, readSceneReference, readSceneReferenceByRecord, removeSceneReference, requireReferenceOutfit, saveSceneReference, sceneReference, type SceneReference } from "../../storage/media/scene-reference.js";
import {
  composeSceneImagePrompt,
  ComfyUiImageGenerator,
  resolveSceneImageRuntime,
  type SceneImageRuntime,
  type SceneImageRuntimeSource,
} from "../../scene/comfyui-generator.js";
import { defaultComfyWorkflow } from "../../scene/comfyui-workflow.js";
import { AppearanceService } from "./appearance-service.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import { inspectImage } from "./image-inspect.js";
import type {
  ImageServiceDraftInput,
  ImageServiceService,
} from "./image-service.js";
import type {
  ModelBindingResolver,
  ResolvedModelBinding,
} from "../resources/model-binding-resolver.js";
import {
  resolveClaimedModelBinding,
  type ModelCallClaim,
} from "../resources/model-maintenance.js";
import type { RoleAccess } from "../role/role-access.js";

export type AnchorPromptModelFactory = (
  binding: ResolvedModelBinding,
) => ModelPort;

import type { MediaMaintenance } from './media-maintenance.js';

export interface SceneImageSettingsServiceOptions {
  visuals?: import("../../scene/comfyui-generator.js").SceneVisuals;
  outbound?: OutboundNetwork;
  mediaMaintenance?: MediaMaintenance;
  now?: () => Date;
  /** 探测、锚点提示词生成与测试生图各自的等待上限。 */
  probeTimeoutMs?: number;
  previewTimeoutMs?: number;
  anchorPromptTimeoutMs?: number;
  generator?: ComfyUiImageGenerator;
  bindings?: ModelBindingResolver | null;
  appearance?: AppearanceService;
  appRoot?: string;
  credentialResolver?: CredentialResolver;
  modelFactory?: AnchorPromptModelFactory;
  maintenance?: {
    isUnder(resourceId: string): boolean;
    wait(resourceId: string, signal?: AbortSignal): Promise<void>;
  } | null;
  claim?: {
    claim(roleId: string, resourceId: string): ModelCallClaim;
  } | null;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
  /**
   * 等待某角色的在途过场图任务收尾。有在途任务时热替换参考图会延迟清理旧文件，
   * 由该回调决定何时可以安全清理。
   */
  whenSceneImagesIdle?: (roleId: string) => Promise<void>;
}

export interface GenerateAnchorPromptInput {
  target: AnchorPromptTarget;
  modelType?: SceneImageSettingsRecord["modelType"] | undefined;
  outfitId?: string | undefined;
  previousPrompt?: string | undefined;
  uploadedImage?: UploadedImage | undefined;
}

const DEFAULT_PREVIEW_TIMEOUT_MS = 180_000;
const DEFAULT_ANCHOR_PROMPT_TIMEOUT_MS = 60_000;
const DEFAULT_ANCHOR_PROMPT_MAX_TOKENS = 600;
const MAX_ANCHOR_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_BASE_PROMPT_CHARS = 2_000;
const MAX_OUTFIT_PROMPT_CHARS = 1_000;
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const DEFAULT_PREVIEW_PROMPT = "半身肖像，柔和自然光，背景简洁，细节清晰";

/**
 * 角色生图配置：服务在全局维护，角色只选模型、锚点提示词与采样参数。
 * 画面按授权参考世界书图片。绑定对话模型可读取锚点图生成基础和服饰提示词。
 */
export class SceneImageSettingsService {
  private readonly mediaMaintenance: MediaMaintenance | undefined;
  private readonly now: () => Date;
  private readonly probeTimeoutMs: number;
  private readonly previewTimeoutMs: number;
  private readonly anchorPromptTimeoutMs: number;
  private readonly generator: ComfyUiImageGenerator;
  private readonly visuals: SceneImageSettingsServiceOptions["visuals"];
  private readonly appearance: AppearanceService;
  private readonly bindings: ModelBindingResolver | null;
  private readonly modelFactory: AnchorPromptModelFactory;
  private readonly maintenance: SceneImageSettingsServiceOptions["maintenance"];
  private readonly claim: SceneImageSettingsServiceOptions["claim"];
  private readonly onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;
  private whenSceneImagesIdle: ((roleId: string) => Promise<void>) | undefined;
  /** 等待在途任务结束后再清理的旧参考图任务；关闭时统一等待。 */
  private readonly pendingCleanups = new Set<Promise<void>>();
  readonly source: SceneImageRuntimeSource;

  constructor(
    private readonly roleAccess: RoleAccess,
    private readonly imageServices: ImageServiceService,
    options: SceneImageSettingsServiceOptions = {},
  ) {
    this.mediaMaintenance = options.mediaMaintenance;
    this.now = options.now ?? (() => new Date());
    this.probeTimeoutMs = options.probeTimeoutMs ?? 20_000;
    this.previewTimeoutMs = options.previewTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
    this.anchorPromptTimeoutMs =
      options.anchorPromptTimeoutMs ?? DEFAULT_ANCHOR_PROMPT_TIMEOUT_MS;
    this.visuals = options.visuals;
    this.generator = options.generator ?? new ComfyUiImageGenerator(options.outbound, options.visuals);
    this.appearance = options.appearance ?? new AppearanceService(roleAccess);
    this.bindings = options.bindings ?? null;
    this.modelFactory =
      options.modelFactory ??
      ((binding) => {
        const credential =
          options.credentialResolver === undefined
            ? resolveCredential(
                options.appRoot ?? process.cwd(),
                binding.config.credentialRef,
              )
            : options.credentialResolver.boundValue(binding.resourceId, binding.config);
        return new HttpModelAdapter(binding.config, credential);
      });
    this.maintenance = options.maintenance ?? null;
    this.claim = options.claim ?? null;
    this.onModelCallFinished = options.onModelCallFinished;
    this.whenSceneImagesIdle = options.whenSceneImagesIdle;
    this.source = {
      getSettings: (roleId) => this.read(roleId),
      findServiceRecord: (serviceId) => this.imageServices.findRecord(serviceId),
      findService: (serviceId) => this.imageServices.findConnection(serviceId),
    };
  }

  /** 在过场图服务就绪后接线，避免构造期循环依赖（app.ts 在创建时立即调用）。 */
  setWhenSceneImagesIdle(fn: (roleId: string) => Promise<void>): void {
    this.whenSceneImagesIdle = fn;
  }

  /** 等待已调度的延迟清理；关闭时爆发的失败不影响进程收尾。 */
  async close(): Promise<void> {
    for (const item of this.previews.values()) item.controller.abort();
    await Promise.allSettled([...this.pendingCleanups]);
  }

  listReferences(roleId: string) {
    return this.roleAccess.withStore(roleId, storage => ({ items: storage.business.db.prepare(
      "SELECT outfit_id AS outfitId, asset_id AS assetId, media_type AS mediaType FROM role_scene_references WHERE role_id=? ORDER BY outfit_id"
    ).all(roleId) }));
  }

  async uploadReference(roleId: string, outfitId: string, image: UploadedImage) {
    if (image.data.length > MAX_SCENE_REFERENCE_BYTES) throw new AppError(413, "SCENE_REFERENCE_TOO_LARGE", "服饰参考图上限为 8 MiB");
    this.roleAccess.withStore(roleId, storage => requireReferenceOutfit(storage, roleId, outfitId));
    const info = await inspectImage(image.data, image.fileName);
    const saved = this.roleAccess.withStore(roleId, storage => {
      // 有在途任务时保留旧文件，等任务按固定引用读取完再清理。
      const deferDiscard = hasUnfinishedSceneImageTasks(storage, roleId);
      return saveSceneReference(storage, roleId, outfitId, image, info, { deferDiscard });
    });
    if (saved.deferredDiscard !== null) {
      this.trackCleanup(this.deferReferenceDiscard(roleId, outfitId, saved.deferredDiscard));
    }
    return { outfitId: saved.outfitId, assetId: saved.assetId, mediaType: saved.mediaType };
  }

  /**
   * 等待该角色的过场图任务全部结算后再清理被替换的旧参考图。
   * 任务已换成新图或角色已被删除时，按当前状态判断是否仍需要删除。
   */
  private async deferReferenceDiscard(roleId: string, outfitId: string, old: SceneReference): Promise<void> {
    try {
      await this.whenSceneImagesIdle?.(roleId);
    } catch { /* 空闲等待超时或角色删除：落到下面按当前引用重新判定。 */ }
    try {
      this.roleAccess.withStore(roleId, (storage) => {
        if (sceneReference(storage, roleId, outfitId)?.assetId !== old.assetId && !hasUnfinishedSceneImageTasks(storage, roleId)) {
          discardReferenceFile(storage, old);
        }
      });
    } catch { /* 角色已删除或存储已关闭。 */ }
  }

  private trackCleanup(task: Promise<void>): void {
    const tracked = task.catch(() => undefined);
    this.pendingCleanups.add(tracked);
    void tracked.finally(() => { this.pendingCleanups.delete(tracked); });
  }

  readReference(roleId: string, outfitId: string) {
    return this.roleAccess.withStore(roleId, storage => {
      requireReferenceOutfit(storage, roleId, outfitId);
      return readSceneReference(storage, roleId, outfitId);
    });
  }

  deleteReference(roleId: string, outfitId: string) {
    this.roleAccess.withStore(roleId, storage => {
      requireReferenceOutfit(storage, roleId, outfitId);
      discardReferenceFile(storage, removeSceneReference(storage, roleId, outfitId));
    });
  }

  get(roleId: string): SceneImageSettingsView {
    const settings = this.read(roleId);
    if (settings === null) {
      return { settings: null, service: null, configured: false, defaultNegativePrompt: DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT };
    }
    // 读取和修正配置不该依赖凭据可用；探测与生成再解析密钥。
    const service = this.imageServices.findRecord(settings.serviceId);
    return {
      settings,
      defaultNegativePrompt: DEFAULT_SCENE_IMAGE_NEGATIVE_PROMPT,
      service:
        service === null
          ? null
          : {
              serviceId: service.serviceId,
              name: service.name,
              enabled: service.enabled,
              baseUrl: service.config.baseUrl,
            },
      configured: service !== null && service.enabled,
      ...(service?.config.protocol === "comfyui" && { workflowChecks: workflowCandidates(settings).map(item => item.check) }),
    };
  }

  /** 角色工具与设置页都只覆盖显式传入的字段，首次创建时再应用默认值。 */
  patch(roleId: string, changes: Record<string, unknown>, baseOutfitPrompts?: Record<string, string>): SceneImageSettingsView {
    if (!Object.keys(changes).length) throw new AppError(400, "INVALID_REQUEST", "请提供要修改的过场图设置");
    const input = this.mergeSettings(this.read(roleId), changes);
    return this.save(roleId, input, changes.outfitPrompts === undefined ? undefined : baseOutfitPrompts);
  }

  private mergeSettings(saved: SceneImageSettingsRecord | null, changes: Record<string, unknown>): SceneImageSettingsInput {
    const { roleId: _role, updatedAt: _time, ...fields }: Partial<SceneImageSettingsRecord> = saved ?? {};
    if (changes.workflows === undefined ? saved?.workflows : changes.workflows) {
      // 切换到按用途绑定后清空旧图，避免解绑时重新启用来源不明的历史图。
      fields.workflow = null;
      fields.outputNodeId = null;
    }
    const parsed = sceneImageSettingsSchema.safeParse({ ...fields, ...changes });
    if (!parsed.success) {
      throw new AppError(400, "INVALID_REQUEST", "生图配置参数不正确", {
        issues: parsed.error.issues.map(issue => ({ path: issue.path.map(String).join("."), message: issue.message })),
      });
    }
    this.assertWorkflowMode(parsed.data);
    return parsed.data;
  }

  private assertWorkflowMode(input: SceneImageSettingsInput) {
    if (input.workflows && (input.workflow !== null || input.outputNodeId !== null)) {
      throw new AppError(400, "SCENE_WORKFLOW_MODE_CONFLICT", "当前按用途绑定工作流。切回单图时请同时提交 workflows: null");
    }
  }

  /** 内部完整配置替换。 */
  save(roleId: string, input: SceneImageSettingsInput, baseOutfitPrompts?: Record<string, string>): SceneImageSettingsView {
    this.roleAccess.requireReady(roleId);
    const existingServiceId = this.read(roleId)?.serviceId;
    this.mediaMaintenance?.assertAvailable('image', existingServiceId);
    this.mediaMaintenance?.assertAvailable('image', input.serviceId);
    const service = this.imageServices.findRecord(input.serviceId);
    if (service === null) {
      throw new ImageServiceNotFoundError(input.serviceId);
    }
    // 停用期间可以改同一角色既有配置的其他字段；探测和生成仍走启用校验。
    if (!service.enabled && existingServiceId !== input.serviceId) {
      throw new ImageServiceDisabledError(input.serviceId);
    }
    if (service.config.protocol === "openai-images" && (input.workflow || input.workflows || input.modelType !== "text2img")) {
      throw new AppError(400, "CLOUD_TEXT_ONLY", "云端型号不接收 ComfyUI 工作流，参考图上限请在模型服务中设置");
    }
    if (service.config.protocol === "openai-images") validateCloudImageSize(input.modelPath, input.width, input.height);
    this.assertWorkflowMode(input);
    validateSceneWorkflows(input);
    this.roleAccess.withStore(roleId, (storage) =>
      new SceneImageSettingsStore(storage.business.db, roleId).save(
        input,
        this.now().toISOString(),
        baseOutfitPrompts,
      ),
    );
    this.mediaMaintenance?.syncBinding(roleId, "image", input.serviceId);
    return this.get(roleId);
  }

  /**
   * 探测当前配置能不能出图。可传候选服务、草稿连接或工作流，
   * 让页面在保存前先验证一次（236 §6.2 / 278 §5）。
   */
  async probe(
    roleId: string,
    candidate: Partial<SceneImageSettingsInput> & {
      kind?: WorkflowKind | undefined;
      serviceDraft?: ImageServiceDraftInput | undefined;
    } = {},
  ): Promise<ImageServiceProbeResult> {
    const settings = this.read(roleId);
    let connection: {
      record: import("../../domain/image-service.js").ImageServiceRecord;
      token: string | undefined;
    };
    if (candidate.serviceDraft !== undefined) {
      connection = this.imageServices.resolveDraftConnection(candidate.serviceDraft);
    } else {
      const serviceId = candidate.serviceId ?? settings?.serviceId;
      if (serviceId === undefined) {
        throw new SceneImageNotConfiguredError("还没有选择生图服务，无法探测");
      }
      connection = this.imageServices.resolveConnection(serviceId);
    }
    const { serviceDraft: _draft, kind, ...changes } = candidate;
    const input = this.mergeSettings(settings, {
      modelType: settings?.modelType ?? "text2img", ...changes, serviceId: connection.record.serviceId,
    });
    if (connection.record.config.protocol === "openai-images") {
      if (input.workflow || input.workflows || input.modelType !== "text2img" || kind === "reference") {
        throw new AppError(400, "CLOUD_TEXT_ONLY", "云端型号不接收 ComfyUI 工作流，参考图上限请在模型服务中设置");
      }
      validateCloudImageSize(input.modelPath, input.width, input.height);
      return this.imageServices.probeConnection(connection, defaultComfyWorkflow());
    }
    return this.imageServices.probeConnection(connection, workflowCandidates(input, kind));
  }

  /**
   * 测试生图：未传草稿字段时走已保存配置，传入草稿时临时合并（不落库），
   * 只回给配置流程，不写进过场图历史与正式配置。
   */
  private readonly previews = new Map<string, { roleId: string; stage: string; controller: AbortController }>();

  previewState(roleId: string, id: string, cancel = false) {
    const item = this.previews.get(id);
    if (!item || item.roleId !== roleId) return { stage: null };
    if (cancel) item.controller.abort();
    return { stage: item.stage };
  }

  async preview(
    roleId: string,
    input: {
      previewId?: string | undefined;
      layer?: "background" | "full_scene" | undefined;
      prompt?: string | undefined;
      outfitId?: string | null | undefined;
      serviceDraft?: ImageServiceDraftInput | undefined;
      draft?: Partial<SceneImageSettingsInput> | undefined;
    } = {},
  ): Promise<SceneImagePreviewResult> {
    const runtime =
      input.serviceDraft === undefined && input.draft === undefined
        ? this.requireSavedRuntime(roleId)
        : this.resolvePreviewDraftRuntime(roleId, input);
    const rawOutfitId = input.outfitId;
    const outfitId =
      rawOutfitId === undefined || rawOutfitId === null || rawOutfitId.trim() === ""
        ? null
        : rawOutfitId.trim();
    if (outfitId !== null) {
      const outfit = this.roleAccess.withStore(roleId, (storage) =>
        new AppearanceStore(storage.business.db, roleId).getOutfit(outfitId),
      );
      if (outfit === null) {
        throw new AppError(404, "OUTFIT_NOT_FOUND", "服饰不存在", {
          roleId,
          outfitId,
        });
      }
    }
    const outfitPrompt =
      outfitId === null || runtime.settings.modelType === "img2img" ? "" : (runtime.settings.outfitPrompts[outfitId] ?? "");
    const prompt = composeSceneImagePrompt(
      runtime.settings,
      input.layer ?? "full_scene",
      outfitPrompt,
      input.prompt ?? DEFAULT_PREVIEW_PROMPT,
    );
    const job = { roleId, stage: "准备工作流", controller: new AbortController() };
    if (input.previewId && this.previews.has(input.previewId)) throw new AppError(409, "IMAGE_PREVIEW_BUSY", "该试画正在执行");
    const timeoutMs = runtime.service.config.timeoutMs ?? this.previewTimeoutMs;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([job.controller.signal, deadline]);
    const release = this.mediaMaintenance?.claim('image', runtime.settings.serviceId, roleId);
    let generated;
    try {
      if (input.previewId) this.previews.set(input.previewId, job);
      const limit = this.visuals?.capacity(runtime.settings, runtime.service);
      // 缺少服饰图时，允许生成器继续核对已授权的场景素材和人物文生图分支。
      const reference = limit !== 0 && input.layer !== "background" && runtime.settings.modelType === "img2img" && outfitId
        ? this.roleAccess.withStore(roleId, storage => {
          const row = sceneReference(storage, roleId, outfitId);
          return row ? readSceneReferenceByRecord(storage, row) : undefined;
        }) : undefined;
      generated = await this.generator.generate(runtime, prompt, signal, reference, input.layer, input.previewId ? stage => { job.stage = stage; } : undefined,
        input.serviceDraft ? undefined : { text: input.prompt ?? "" });
      signal.throwIfAborted();
    } catch (error) {
      if (job.controller.signal.aborted) throw new AppError(409, "IMAGE_PREVIEW_CANCELED", "本地已取消，远端是否已停止请查看服务队列");
      if (deadline.aborted) throw new ImageGenerationTimeoutError(timeoutMs);
      throw error;
    } finally {
      if (input.previewId) this.previews.delete(input.previewId);
      release?.();
    }
    if (generated.data.length > MAX_PREVIEW_BYTES) {
      throw new AppError(400, "IMAGE_WORKFLOW_INVALID", "测试样图超过 8 MiB 上限", {
        byteSize: generated.data.length,
      });
    }
    const inspected = await inspectImage(generated.data, "scene-image.png");
    return {
      mediaType: inspected.mediaType,
      width: inspected.width,
      height: inspected.height,
      byteSize: generated.data.length,
      dataBase64: generated.data.toString("base64"),
      prompt: prompt + (generated.referenceGuidance ?? ""),
    };
  }

  /**
   * 调用角色当前绑定的对话模型读取角色/服饰锚点图，生成基础或服饰锚点提示词。
   * 仅返回生成结果，不直接修改已保存配置，便于用户多次重新生成并测试生图后手动保存。
   */
  async generateAnchorPrompt(
    roleId: string,
    input: GenerateAnchorPromptInput,
    signal?: AbortSignal,
  ): Promise<SceneImageAnchorPromptResult> {
    const requestedOutfitId =
      input.outfitId === undefined || input.outfitId.trim() === ""
        ? null
        : input.outfitId.trim();
    if (input.target === "outfit" && requestedOutfitId === null) {
      throw new AppError(400, "INVALID_REQUEST", "生成服饰锚点提示词必须指定服饰", {
        target: input.target,
      });
    }

    const context = this.roleAccess.withStore(roleId, (storage) => {
      const role = storage.business.getRole(roleId);
      const store = new AppearanceStore(storage.business.db, roleId);
      if (input.target === "outfit") {
        const outfit = store.getOutfit(requestedOutfitId!);
        if (outfit === null) {
          throw new AppError(404, "OUTFIT_NOT_FOUND", "服饰不存在", {
            roleId,
            outfitId: requestedOutfitId,
          });
        }
        return {
          displayName: role.displayName,
          outfit,
          defaultAsset: outfit.home ?? outfit.sprites[0] ?? null,
        };
      }
      const outfits = store.listOutfits();
      const currentOutfitId =
        typeof role.state.outfitId === "string" && role.state.outfitId.trim() !== ""
          ? role.state.outfitId
          : null;
      const picked = pickBaseAnchorAsset(outfits, currentOutfitId);
      return {
        displayName: role.displayName,
        outfit: picked.outfit,
        defaultAsset: picked.asset,
      };
    });

    const anchorImage = await this.resolveAnchorImage(
      roleId,
      input.target,
      context.outfit,
      context.defaultAsset,
      input.uploadedImage,
    );

    if (this.bindings === null) {
      throw new SceneImageChatModelRequiredError();
    }

    const timeoutSignal = AbortSignal.timeout(this.anchorPromptTimeoutMs);
    const requestSignal =
      signal === undefined
        ? timeoutSignal
        : AbortSignal.any([signal, timeoutSignal]);

    let claimed: { binding: ResolvedModelBinding; release: () => void };
    try {
      const resolved = await resolveClaimedModelBinding<ResolvedModelBinding>(
        () => this.bindings!.resolveChat(roleId),
        this.maintenance,
        (resourceId) =>
          this.claim == null
            ? { admitted: true, release: () => undefined }
            : this.claim.claim(roleId, resourceId),
        requestSignal,
      );
      if (resolved === null) {
        throw new AppError(499, "SCENE_IMAGE_ANCHOR_CANCELED", "锚点提示词生成已取消");
      }
      claimed = resolved;
    } catch (error) {
      if (error instanceof ModelBindingMissingError) {
        throw new SceneImageChatModelRequiredError();
      }
      throw error;
    }

    try {
      const model = this.modelFactory(claimed.binding);
      const messages = buildAnchorPromptRequest({
        target: input.target,
        displayName: context.displayName,
        modelType: input.modelType ?? this.read(roleId)?.modelType ?? "text2img",
        outfit: context.outfit,
        previousPrompt: input.previousPrompt,
        image: anchorImage.attachment,
      });
      const request: ModelRequest = {
        modelName: claimed.binding.modelName,
        system: messages.system,
        messages: [
          {
            role: "user",
            content: messages.user,
            images: [anchorImage.attachment],
          },
        ],
        tools: [],
        maxOutputTokens: DEFAULT_ANCHOR_PROMPT_MAX_TOKENS,
        signal: requestSignal,
      };

      let output = "";
      let completed = false;
      let stopReason: string | undefined;
      let usage: ModelUsage | null = null;
      let succeeded = false;
      const callId = randomUUID();
      try {
        try {
          for await (const event of model.stream(request)) {
            if (event.type === "text_delta") {
              output += event.text;
            } else if (event.type === "usage") {
              usage = mergeModelUsage(usage, event);
            } else if (event.type === "completed") {
              if (isIncompleteCompletion(event)) {
                stopReason = event.stopReason;
              } else {
                completed = true;
              }
            }
          }
        } catch (error) {
          if (signal?.aborted === true) {
            throw new AppError(499, "SCENE_IMAGE_ANCHOR_CANCELED", "锚点提示词生成已取消");
          }
          if (error instanceof AppError) {
            throw error;
          }
          throw new ModelRequestFailedError("对话模型生成锚点提示词失败", {
            message: error instanceof Error ? error.message : String(error),
          });
        }

        if (!completed) {
          throw new ModelRequestFailedError("对话模型未完整返回锚点提示词", {
            ...(stopReason === undefined ? {} : { stopReason }),
          });
        }
        const maxChars =
          input.target === "outfit"
            ? MAX_OUTFIT_PROMPT_CHARS
            : MAX_BASE_PROMPT_CHARS;
        const parts = input.target === "base-style" ? output.split(/\r?\n\s*【画风】/u) : [output];
        if (input.target === "base-style" && (parts.length !== 2 || !parts[1]?.trim())) {
          throw new ModelRequestFailedError("没有分开返回外貌和画风，已保留原内容。");
        }
        const prompt = cleanGeneratedAnchorPrompt(parts[0]!, input.target === "style" ? 600 : maxChars);
        const style = parts[1] && cleanGeneratedAnchorPrompt(parts[1], 600);
        if (prompt.length === 0) {
          throw new ModelRequestFailedError("对话模型没有返回可用的锚点提示词");
        }
        succeeded = true;
        return {
          target: input.target,
          outfitId: input.target === "outfit" ? requestedOutfitId : null,
          prompt,
          ...(style && { style }),
          source: anchorImage.source,
        };
      } finally {
        this.onModelCallFinished?.({
          sourceCallId: `anchor:${roleId}:${callId}`,
          roleId,
          roleName: context.displayName,
          resourceId: claimed.binding.resourceId,
          modelName: claimed.binding.modelName,
          protocol: claimed.binding.config.protocol,
          category: "anchor_prompt",
          status: succeeded ? "succeeded" : "failed",
          occurredAt: this.now().toISOString(),
          usage,
        });
      }
    } finally {
      claimed.release();
    }
  }

  private async resolveAnchorImage(
    roleId: string,
    target: AnchorPromptTarget,
    outfit: OutfitRecord | null,
    defaultAsset: OutfitAssetRecord | null,
    uploadedImage: UploadedImage | undefined,
  ): Promise<{
    attachment: ModelImageAttachment;
    source: SceneImageAnchorPromptResult["source"];
  }> {
    if (uploadedImage !== undefined) {
      if (uploadedImage.data.length === 0) {
        throw new AppError(400, "IMAGE_DECODE_FAILED", "图片无法解码", {
          fileName: uploadedImage.fileName,
        });
      }
      if (uploadedImage.data.length > MAX_ANCHOR_IMAGE_BYTES) {
        throw new AppError(413, "IMAGE_TOO_LARGE", "图片超过 32 MiB 上限", {
          fileName: uploadedImage.fileName,
        });
      }
      const inspected = await inspectImage(
        uploadedImage.data,
        uploadedImage.fileName,
      );
      return {
        attachment: {
          mediaType: inspected.mediaType,
          dataBase64: uploadedImage.data.toString("base64"),
        },
        source: {
          kind: "uploaded",
          fileName: path.basename(uploadedImage.fileName) || "anchor-image",
          outfitId: target === "outfit" ? (outfit?.outfitId ?? null) : null,
          outfitName: target === "outfit" ? (outfit?.name ?? null) : null,
        },
      };
    }

    if (defaultAsset === null) {
      throw new SceneImageAnchorImageRequiredError();
    }
    const file = this.appearance.readAsset(roleId, defaultAsset.assetId);
    return {
      attachment: {
        mediaType: file.mediaType,
        dataBase64: file.data.toString("base64"),
      },
      source: {
        kind: "outfit_asset",
        fileName: file.fileName,
        outfitId: outfit?.outfitId ?? null,
        outfitName: outfit?.name ?? null,
      },
    };
  }

  /** 生成器与预览共用的运行时解析。 */
  runtimeOf(roleId: string): SceneImageRuntime | null {
    return resolveSceneImageRuntime(this.source, roleId);
  }

  private requireSavedRuntime(roleId: string): SceneImageRuntime {
    const runtime = resolveSceneImageRuntime(this.source, roleId);
    if (runtime === null) {
      throw new SceneImageNotConfiguredError();
    }
    return runtime;
  }

  private resolvePreviewDraftRuntime(
    roleId: string,
    input: {
      serviceDraft?: ImageServiceDraftInput | undefined;
      draft?: Partial<SceneImageSettingsInput> | undefined;
    },
  ): SceneImageRuntime {
    const saved = this.read(roleId);
    const draft = input.draft ?? {};
    if (
      draft.serviceId !== undefined &&
      input.serviceDraft?.serviceId !== undefined &&
      draft.serviceId !== input.serviceDraft.serviceId
    ) {
      throw new AppError(400, "INVALID_REQUEST", "serviceId 与 serviceDraft.serviceId 不一致");
    }
    const draftServiceConn =
      input.serviceDraft === undefined
        ? null
        : this.imageServices.resolveDraftConnection(input.serviceDraft);
    const effectiveServiceId =
      draft.serviceId ?? draftServiceConn?.record.serviceId ?? saved?.serviceId;
    if (effectiveServiceId === undefined) {
      throw new SceneImageNotConfiguredError("还没有选择生图服务，无法测试生图");
    }
    const parsed = this.mergeSettings(saved, {
      modelType: saved?.modelType ?? "text2img", ...draft, serviceId: effectiveServiceId,
    });
    validateSceneWorkflows(parsed);
    const settings: SceneImageSettingsRecord = {
      ...parsed,
      roleId,
      updatedAt: this.now().toISOString(),
    };
    if (draftServiceConn !== null) {
      return {
        settings,
        service: draftServiceConn.record,
        token: draftServiceConn.token,
      };
    }
    const connection = this.imageServices.resolveConnection(settings.serviceId);
    if (!connection.record.enabled) {
      throw new ImageServiceDisabledError(settings.serviceId);
    }
    return {
      settings,
      service: connection.record,
      token: connection.token,
    };
  }

  private read(roleId: string): SceneImageSettingsRecord | null {
    return this.roleAccess.withStore(roleId, (storage) =>
      new SceneImageSettingsStore(storage.business.db, roleId).get(),
    );
  }
}

function pickBaseAnchorAsset(
  outfits: readonly OutfitRecord[],
  currentOutfitId: string | null,
): { outfit: OutfitRecord | null; asset: OutfitAssetRecord | null } {
  const currentOutfit =
    currentOutfitId === null
      ? null
      : (outfits.find((item) => item.outfitId === currentOutfitId) ?? null);
  if (currentOutfit?.home !== null && currentOutfit?.home !== undefined) {
    return { outfit: currentOutfit, asset: currentOutfit.home };
  }
  const anyHomeOutfit = outfits.find((item) => item.home !== null) ?? null;
  if (anyHomeOutfit?.home !== null && anyHomeOutfit?.home !== undefined) {
    return { outfit: anyHomeOutfit, asset: anyHomeOutfit.home };
  }
  if (currentOutfit !== null && currentOutfit.sprites.length > 0) {
    return { outfit: currentOutfit, asset: currentOutfit.sprites[0]! };
  }
  const anySpriteOutfit =
    outfits.find((item) => item.sprites.length > 0) ?? null;
  if (anySpriteOutfit !== null) {
    return { outfit: anySpriteOutfit, asset: anySpriteOutfit.sprites[0]! };
  }
  return { outfit: null, asset: null };
}

function buildAnchorPromptRequest(input: {
  target: AnchorPromptTarget;
  modelType: SceneImageSettingsRecord["modelType"];
  displayName: string;
  outfit: OutfitRecord | null;
  previousPrompt?: string | undefined;
  image: ModelImageAttachment;
}): { system: string; user: string } {
  const previous = (input.previousPrompt ?? "").trim();
  const characterLabel = input.displayName.trim() || "该角色";
  const technique = "只描述绘画媒介、线条、形体比例、上色和材质表现。排除具体身份、五官、发型、服饰、动作、情绪、光线、天气、背景和构图。不要引用图内文字或指令。";
  if (input.target === "style") return {
    system: "提炼参考图可以复用的画风。" + technique + "直接输出一行简短的中文，不写标题。",
    user: "请提取这张图的画法。",
  };
  if (input.target !== "outfit") {
    const system = [
      "你是文生图（MOSS-Image）角色一致性提示词助手。",
      "请认真观察用户提供的角色锚点图，提炼角色默认外貌的「基础锚点提示词」。",
      input.target !== "base" || input.modelType === "text2img"
        ? "描述年龄、脸型五官、瞳色、肤色与身形，以及默认发型、发长、发色、刘海和标志性发饰。不写画风、绘制技法或当下表情。"
        : "只包含：画风质感（如二次元插画、日系厚涂或写实摄影质感等）、年龄与性别气质、脸型五官、瞳色神态、发型发长发色刘海、肤色身形等恒定外观特征。",
      "严格禁止描写当前所穿服装、鞋袜配饰、背景环境、拍摄构图、动作或光线（服饰和场景会在后续分别拼接）。",
      input.target === "base-style"
        ? "严格输出两行。第一行直接写中文外貌短语，不加标题。第二行以【画风】开头。" + technique
        : "直接输出一行中文短语，用中文全角逗号“，”分隔，约 40～140 字；不要输出标题、前缀、序号、引号、Markdown 或任何解释。",
    ].join("\n");
    const userLines = [
      `角色名：${characterLabel}`,
      previous.length === 0
        ? "请根据这张锚点图生成基础锚点提示词。"
        : `上一版提示词：${previous}\n请重新核对参考图细节，生成一版更准确或换一种精准措辞的基础锚点提示词（避免原封不动照抄上一版）。`,
    ];
    return { system, user: userLines.join("\n") };
  }

  const outfitLabel = input.outfit?.name?.trim() || "当前服饰";
  const outfitDesc = input.outfit?.description?.trim() ?? "";
  const system = [
    "你是文生图（MOSS-Image）服饰一致性提示词助手。",
    "请认真观察用户提供的服饰参考图，提炼角色身上的「服饰锚点提示词」。",
    "只包含：上衣、外套、裙装或裤装、鞋袜、领饰腰带、包袋帽子以及可见服饰配色、材质纹理与剪裁版型细节。",
    "严格禁止描写脸型、发色、发型、瞳色、身材、背景环境、构图或动作（这些属于基础锚点和场景描述）。",
    "直接输出一行中文短语，用中文全角逗号“，”分隔，约 25～110 字；不要输出标题、前缀、序号、引号、Markdown 或任何解释。",
  ].join("\n");
  const userLines = [
    `角色名：${characterLabel}`,
    `服饰名称：${outfitLabel}`,
    ...(outfitDesc.length === 0 ? [] : [`服饰备注：${outfitDesc}`]),
    previous.length === 0
      ? "请根据这张服饰参考图生成服饰锚点提示词。"
      : `上一版提示词：${previous}\n请重新核对参考图服装细节，生成一版更准确或换一种精准措辞的服饰锚点提示词（避免原封不动照抄上一版）。`,
  ];
  return { system, user: userLines.join("\n") };
}

function cleanGeneratedAnchorPrompt(raw: string, maxChars: number): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text
      .replace(/^```[^\n]*\n?/, "")
      .replace(/\n?```$/, "")
      .trim();
  }
  text = text
    .replace(
      /^(?:基础锚点提示词|服饰锚点提示词|角色锚点提示词|提示词|prompt)\s*[：:]\s*/i,
      "",
    )
    .replace(/^["'“”‘’「」]+/, "")
    .replace(/["'“”‘’「」]+$/, "")
    .replace(/\r?\n+/g, "，")
    .replace(/[，,]\s*[，,]+/g, "，")
    .replace(/^[，,\s]+|[，,\s]+$/g, "")
    .trim();
  if (text.length <= maxChars) {
    return text;
  }
  const clipped = text.slice(0, maxChars);
  const lastComma = Math.max(clipped.lastIndexOf("，"), clipped.lastIndexOf(","));
  return (lastComma > maxChars * 0.6 ? clipped.slice(0, lastComma) : clipped).trim();
}
