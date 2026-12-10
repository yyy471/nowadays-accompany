import path from "node:path";
import { randomUUID } from "node:crypto";
import { isAdminSeat } from "../../domain/admin-seat.js";
import {
  AppError,
  InvalidResourceConfigError,
  ResourceKindMismatchError,
  ResourceMaintenanceError,
  RevisionConflictError,
} from "../../domain/errors.js";
import type { ModelEvent, ModelUsage } from "../../domain/model.js";
import { modelConfigSchema } from "../../domain/resource.js";
import {
  buildStageCardSummaryText,
  parseNowadaysStageCardSet,
  readStageCardSetFromPayload,
  type NowadaysStageCardSet,
} from "../../domain/stage-card.js";
import { type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { worldbooksSchema, type Worldbook } from "../../domain/worldbook.js";
import { validateWorldbookImages } from "../media/worldbook-images.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { ConversationService, ChatModelPortFactory } from "../conversation/conversation-service.js";
import type { AppearanceService } from "../media/appearance-service.js";
import { inspectImage } from "../media/image-inspect.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import type { ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { FeedTopic } from "../conversation/feed-events.js";
import {
  assistNormalizeBodySchema,
  buildAssistNormalizeModelRequest,
  parseAssistNormalizeOutput,
  parseRoleCardFiles,
  type RoleCardParsePreview,
  type RoleCardUploadFile,
} from "./role-card-importer.js";
import type { RoleService, RoleView } from "./role-service.js";
import { resolveActiveRoleCardProjection } from "./role-card-compiler.js";
import { appendRoleStages } from "./role-stage-append.js";

export interface RoleCardCommitInput {
  files?: readonly RoleCardUploadFile[] | undefined;
  portrait?: RoleCardUploadFile | undefined;
  stageCardSet?: unknown | undefined;
  worldbooks?: unknown | undefined;
  displayName?: string | undefined;
  bio?: string | undefined;
  importWorldbook?: boolean | undefined;
  usePngPortrait?: boolean | undefined;
  expectedRevision?: number | undefined;
}

export interface RoleCardCommitResult {
  role: RoleView;
  warnings: string[];
  importedWorldbookCount: number;
  portraitOutfitId: string | null;
}

export interface RoleCardServiceDeps {
  appStore: AppStore;
  appRoot: string;
  roles: RoleService;
  appearance: AppearanceService;
  conversation: ConversationService;
  credentials?: CredentialResolver | null | undefined;
  modelPortFactory?: ChatModelPortFactory | undefined;
  isUnderMaintenance: (resourceId: string) => boolean;
  claimModelCall: (roleId: string, resourceId: string) => ModelCallClaim;
  now: () => Date;
  onModelCallFinished?: ((event: TokenUsageCallEvent) => void) | undefined;
  onFeedChange?: ((topic: FeedTopic, roleId: string) => void) | undefined;
}

function stripLegacyCardFields(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload };
  delete next.character_book;
  if (typeof next.data === "object" && next.data !== null && !Array.isArray(next.data)) {
    const nextData = { ...(next.data as Record<string, unknown>) };
    delete nextData.character_book;
    next.data = nextData;
  }
  return next;
}

function mergeWorldbooks(existing: readonly Worldbook[], incoming: readonly Worldbook[]): Worldbook[] {
  const byName = new Map<string, number>();
  const result = existing.map((book) => ({ ...book }));
  result.forEach((book, idx) => {
    byName.set(book.name, idx);
  });
  for (const book of incoming) {
    const matchIdx = byName.get(book.name);
    if (matchIdx !== undefined) {
      result[matchIdx] = book;
    } else {
      byName.set(book.name, result.length);
      result.push(book);
    }
  }
  return result;
}

export class RoleCardService {
  private closed = false;
  private readonly activeAssists = new Map<AbortController, Promise<void>>();

  constructor(private readonly deps: RoleCardServiceDeps) {}

  /** 中止并排空所有在途 AI 辅助结构化整理请求，供应用停机阶段调用。 */
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.activeAssists.keys()) {
      controller.abort();
    }
    if (this.activeAssists.size > 0) {
      await Promise.allSettled([...this.activeAssists.values()]);
    }
  }

  async parseFiles(files: readonly RoleCardUploadFile[], options?: { forStageAppend?: boolean }): Promise<RoleCardParsePreview> {
    return parseRoleCardFiles(files, options);
  }

  async assistNormalize(
    rawInput: unknown,
    signal?: AbortSignal,
  ): Promise<{ stageCardSet: NowadaysStageCardSet; summaryText: string }> {
    const parsedBody = assistNormalizeBodySchema.safeParse(rawInput);
    if (!parsedBody.success) {
      throw new AppError(
        400,
        "INVALID_REQUEST_BODY",
        parsedBody.error.issues[0]?.message ?? "AI 整理请求参数无效",
      );
    }
    if (this.closed) {
      throw new AppError(499, "ROLE_CARD_ASSIST_ABORTED", "服务正在关闭，AI 整理已取消");
    }
    const input = parsedBody.data;
    const resource = this.deps.appStore.getResource(input.resourceId);
    if (resource.kind !== "model") {
      throw new ResourceKindMismatchError("role_card_assist", "model", resource.kind);
    }
    if (!resource.enabled) {
      throw new AppError(409, "RESOURCE_DISABLED", "所选模型服务已停用", {
        resourceId: input.resourceId,
      });
    }
    if (this.deps.isUnderMaintenance(input.resourceId)) {
      throw new ResourceMaintenanceError(input.resourceId, "role_card_assist");
    }
    const cfgParsed = modelConfigSchema.safeParse(resource.config);
    if (!cfgParsed.success) {
      throw new InvalidResourceConfigError(input.resourceId, cfgParsed.error.message);
    }
    const config = cfgParsed.data;

    const claim = this.deps.claimModelCall(
      input.roleId ?? "__role_card_import__",
      input.resourceId,
    );
    if (!claim.admitted) {
      throw new ResourceMaintenanceError(input.resourceId, "role_card_assist");
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal?.aborted) {
      controller.abort();
    } else {
      signal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    const runAssist = async (): Promise<{ stageCardSet: NowadaysStageCardSet; summaryText: string }> => {
      const request = buildAssistNormalizeModelRequest({
        modelName: input.modelName,
        rawText: input.rawText,
        fileName: input.fileName,
      });
      request.signal = controller.signal;

      const credential = this.deps.credentials
        ? this.deps.credentials.resolve(input.resourceId, config.credentialRef)
        : resolveCredential(this.deps.appRoot, config.credentialRef);

      const binding: ResolvedModelBinding = {
        capability: "chat_model",
        resourceId: input.resourceId,
        modelName: input.modelName,
        config,
      };
      const port = this.deps.modelPortFactory
        ? this.deps.modelPortFactory(binding)
        : new HttpModelAdapter(config, credential);

      let text = "";
      let usage: ModelUsage | undefined;
      const callId = `card-assist:${Date.now()}:${randomUUID().slice(0, 8)}`;

      try {
        for await (const event of port.stream(request) as AsyncIterable<ModelEvent>) {
          if (controller.signal.aborted) {
            throw new AppError(499, "ROLE_CARD_ASSIST_ABORTED", "AI 结构化整理已取消");
          }
          if (event.type === "text_delta") {
            text += event.text;
          } else if (event.type === "usage") {
            usage = {
              ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
              ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
              ...(event.cachedTokens === undefined ? {} : { cachedTokens: event.cachedTokens }),
            };
          }
        }
        if (controller.signal.aborted) {
          throw new AppError(499, "ROLE_CARD_ASSIST_ABORTED", "AI 结构化整理已取消");
        }
        const stageCardSet = parseAssistNormalizeOutput(text, input.rawText);
        this.recordAssistUsage("succeeded", callId, input.roleId ?? null, binding, usage);
        return {
          stageCardSet,
          summaryText: buildStageCardSummaryText(stageCardSet),
        };
      } catch (error) {
        this.recordAssistUsage("failed", callId, input.roleId ?? null, binding, usage);
        throw error;
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
        claim.release();
      }
    };

    const taskPromise = runAssist();
    const settled = taskPromise.then(
      () => undefined,
      () => undefined,
    );
    this.activeAssists.set(controller, settled);
    void settled.finally(() => {
      this.activeAssists.delete(controller);
    });
    return taskPromise;
  }

  async importNewRole(input: RoleCardCommitInput): Promise<RoleCardCommitResult> {
    const prepared = await this.prepareBundle(input);
    const displayName =
      (input.displayName?.trim() || prepared.stageCardSet.name).slice(0, 200);
    const bioText =
      input.bio !== undefined ? input.bio : prepared.stageCardSet.bio;
    const summaryText = buildStageCardSummaryText(prepared.stageCardSet);

    const definition = { text: summaryText, payload: { stageCardSet: prepared.stageCardSet } };
    const projection = resolveActiveRoleCardProjection({ displayName, definition });
    const rawGreeting = projection.greetings[0];
    if (rawGreeting && !rawGreeting.content.trim()) {
      throw new AppError(400, "OPENING_CONTENT_REQUIRED", "开场白渲染后内容不能为空");
    }

    const created = this.deps.roles.createRole(
      {
        displayName,
        definition,
      },
      bioText === undefined ? undefined : { bioText },
    );

    let portraitOutfitId: string | null = null;
    if (prepared.portraitFile) {
      const outfit = await this.deps.appearance.importOutfit(created.roleId, {
        name: "默认外观",
        home: prepared.portraitFile,
      });
      portraitOutfitId = outfit.outfitId;
      const stateSnapshot = this.deps.roles.getState(created.roleId);
      this.deps.roles.setState(created.roleId, {
        state: { ...stateSnapshot.state, outfitId: outfit.outfitId },
        expectedVersion: stateSnapshot.stateVersion,
      });
    }

    if (prepared.worldbooks.length > 0) {
      this.deps.roles.putWorldbooks(created.roleId, 0, prepared.worldbooks);
    }

    if (rawGreeting) {
      this.deps.conversation.putWindowOpeningGreeting(
        created.roleId,
        created.defaultWindowId,
        { greetingId: rawGreeting.id },
      );
    }

    this.deps.onFeedChange?.("role_state", created.roleId);
    return {
      role: this.deps.roles.getRole(created.roleId),
      warnings: prepared.warnings,
      importedWorldbookCount: prepared.worldbooks.length,
      portraitOutfitId,
    };
  }

  async reimportExistingRole(
    roleId: string,
    input: RoleCardCommitInput,
  ): Promise<RoleCardCommitResult> {
    const existing = this.deps.roles.getRole(roleId);
    if (isAdminSeat(existing.builtinKey)) {
      throw new AppError(
        400,
        "ADMIN_SEAT_STAGE_CARD_FORBIDDEN",
        "管理员席位不支持导入或替换角色卡",
        { roleId },
      );
    }

    const prepared = await this.prepareBundle(input);
    const displayName = input.displayName?.trim() || undefined;
    const summaryText = buildStageCardSummaryText(prepared.stageCardSet);
    const basePayload = stripLegacyCardFields(existing.definition.payload);

    this.deps.conversation.cancelRoleStageVerifications(roleId);
    this.deps.roles.updateDefinition(roleId, {
      ...(displayName === undefined ? {} : { displayName }),
      ...(input.bio === undefined ? {} : { bio: input.bio }),
      definition: {
        text: summaryText,
        payload: { ...basePayload, stageCardSet: prepared.stageCardSet },
      },
      ...(input.expectedRevision === undefined
        ? {}
        : { expectedRevision: input.expectedRevision }),
    });

    if (prepared.worldbooks.length > 0) {
      const currentWb = this.deps.roles.getWorldbooks(roleId);
      const merged = mergeWorldbooks(currentWb.books, prepared.worldbooks);
      this.deps.roles.putWorldbooks(roleId, currentWb.revision, merged);
    }

    let portraitOutfitId: string | null = null;
    if (prepared.portraitFile) {
      const outfits = this.deps.appearance.list(roleId).items;
      const currentState = this.deps.roles.getState(roleId);
      const activeId =
        typeof currentState.state.outfitId === "string" ? currentState.state.outfitId : null;
      const targetOutfit =
        (activeId ? outfits.find((o) => o.outfitId === activeId) : undefined) ??
        outfits[0];
      if (targetOutfit) {
        await this.deps.appearance.replaceHome(roleId, targetOutfit.outfitId, prepared.portraitFile);
      } else {
        const createdOutfit = await this.deps.appearance.importOutfit(roleId, {
          name: "默认外观",
          home: prepared.portraitFile,
        });
        portraitOutfitId = createdOutfit.outfitId;
        this.deps.roles.setState(roleId, {
          state: { ...currentState.state, outfitId: createdOutfit.outfitId },
          expectedVersion: currentState.stateVersion,
        });
      }
      if (targetOutfit) {
        portraitOutfitId = targetOutfit.outfitId;
      }
    }

    this.deps.onFeedChange?.("role_state", roleId);
    return {
      role: this.deps.roles.getRole(roleId),
      warnings: prepared.warnings,
      importedWorldbookCount: prepared.worldbooks.length,
      portraitOutfitId,
    };
  }

  appendExistingRoleStages(roleId: string, input: {
    expectedRevision: number;
    stageCardSet: unknown;
    selectedStageIds: string[];
  }): RoleCardCommitResult & { addedStageIds: string[]; skippedStageIds: string[]; stagesWithoutIncoming: string[] } {
    const existing = this.deps.roles.getRole(roleId);
    if (isAdminSeat(existing.builtinKey)) {
      throw new AppError(400, "ADMIN_SEAT_STAGE_CARD_FORBIDDEN", "管理员席位不支持添加阶段", { roleId });
    }
    if (existing.definitionRevision !== input.expectedRevision) {
      throw new RevisionConflictError(input.expectedRevision, existing.definitionRevision);
    }
    const existingCard = readStageCardSetFromPayload(existing.definition.payload);
    if (!existingCard) {
      throw new AppError(409, "ROLE_STAGE_CARD_REQUIRED", "请先将现有设定转为多阶段角色卡并保存");
    }
    const { stageCardSet, ...result } = appendRoleStages(
      existingCard,
      parseNowadaysStageCardSet(input.stageCardSet, { allowExternalTransitions: true }),
      input.selectedStageIds,
    );
    if (result.addedStageIds.length) {
      this.deps.roles.updateDefinition(roleId, {
        definition: {
          text: buildStageCardSummaryText(stageCardSet),
          payload: { ...existing.definition.payload, stageCardSet },
        },
        expectedRevision: input.expectedRevision,
      });
      this.deps.onFeedChange?.("role_state", roleId);
    }
    return {
      role: this.deps.roles.getRole(roleId),
      warnings: [],
      importedWorldbookCount: 0,
      portraitOutfitId: null,
      ...result,
    };
  }

  private async prepareBundle(input: RoleCardCommitInput): Promise<{
    stageCardSet: NowadaysStageCardSet;
    worldbooks: Worldbook[];
    portraitFile: { fileName: string; data: Buffer } | null;
    warnings: string[];
  }> {
    const needWorldbookFromFiles =
      input.importWorldbook !== false && input.worldbooks === undefined;
    let preview: RoleCardParsePreview | null = null;
    if (
      input.files &&
      input.files.length > 0 &&
      (input.stageCardSet === undefined || needWorldbookFromFiles)
    ) {
      preview = await parseRoleCardFiles(input.files);
    }

    let stageCardSet: NowadaysStageCardSet;
    if (input.stageCardSet !== undefined) {
      stageCardSet = parseNowadaysStageCardSet(input.stageCardSet);
    } else if (preview) {
      stageCardSet = preview.stageCardSet;
    } else {
      throw new AppError(400, "ROLE_CARD_EMPTY", "请提供角色卡文件或阶段卡数据");
    }

    let worldbooks: Worldbook[] = [];
    if (input.importWorldbook !== false) {
      if (input.worldbooks !== undefined) {
        const parsedWb = worldbooksSchema.safeParse(input.worldbooks);
        if (!parsedWb.success) {
          throw new AppError(400, "STAGE_CARD_WORLDBOOK_INVALID", "导入的世界书数据格式无效");
        }
        worldbooks = parsedWb.data;
      } else if (preview) {
        worldbooks = preview.worldbooks;
      }
      await validateWorldbookImages(worldbooks);
    }

    let portraitFile: { fileName: string; data: Buffer } | null = null;
    if (input.usePngPortrait !== false) {
      const candidate =
        input.portrait ??
        (input.files && input.files.length === 1 ? input.files[0] : undefined);
      if (candidate) {
        const isPng =
          candidate.fileName.toLowerCase().endsWith(".png") ||
          candidate.mediaType === "image/png" ||
          candidate.data.subarray(0, 8).equals(
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          );
        if (isPng) {
          await inspectImage(candidate.data, candidate.fileName);
          const baseName = path.basename(candidate.fileName);
          const stem = baseName.replace(/\.[^.]+$/, "").trim();
          if (stem.length === 0) {
            throw new AppError(400, "IMAGE_NAME_INVALID", "图片文件名不能为空", {
              fileName: candidate.fileName,
            });
          }
          portraitFile = { fileName: candidate.fileName, data: candidate.data };
        }
      }
    }

    return {
      stageCardSet,
      worldbooks,
      portraitFile,
      warnings: preview?.warnings ?? [],
    };
  }

  private recordAssistUsage(
    status: "succeeded" | "failed",
    sourceCallId: string,
    roleId: string | null,
    binding: ResolvedModelBinding,
    usage?: ModelUsage,
  ): void {
    this.deps.onModelCallFinished?.({
      sourceCallId,
      occurredAt: this.deps.now().toISOString(),
      category: "dialogue",
      roleId,
      resourceId: binding.resourceId,
      ...(binding.config.provider === undefined ? {} : { provider: binding.config.provider }),
      modelName: binding.modelName,
      protocol: binding.config.protocol,
      status,
      usage: usage ?? null,
    });
  }
}
