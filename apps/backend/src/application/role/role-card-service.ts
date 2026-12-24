import { withVerifiedRoute } from "../resources/model-binding-resolver.js";
import { randomUUID } from "node:crypto";
import { isAdminSeat } from "../../domain/admin-seat.js";
import {
  AppError,
  InvalidResourceConfigError,
  ResourceKindMismatchError,
  ResourceMaintenanceError,
  RevisionConflictError,
} from "../../domain/errors.js";
import type { ModelUsage } from "../../domain/model.js";
import { collectModelText, withModelClaim } from "../resources/auxiliary-model.js";
import { modelConfigSchema } from "../../domain/resource.js";
import {
  buildStageCardSummaryText,
  parseNowadaysStageCardSet,
  readStageCardSetFromPayload,
  type NowadaysStageCardSet,
} from "../../domain/stage-card.js";
import { type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { worldbooksSchema, type Worldbook } from "../../domain/worldbook.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { ChatModelPortFactory } from "../conversation/turn-model.js";
import type { RoleTransferHttpService } from "../transfer/role-transfer-service.js";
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
import { reactionStudy } from "./role-reactions.js";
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
  roleTransfer: Pick<RoleTransferHttpService, "importCard">;
  credentials?: CredentialResolver | null | undefined;
  modelPortFactory?: ChatModelPortFactory | undefined;
  isUnderMaintenance: (resourceId: string) => boolean;
  claimModelCall: (roleId: string, resourceId: string) => ModelCallClaim;
  now: () => Date;
  onModelCallFinished?: ((event: TokenUsageCallEvent) => void) | undefined;
  onFeedChange?: ((topic: FeedTopic, roleId: string) => void) | undefined;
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
    const config = withVerifiedRoute(this.deps.appStore, this.deps.credentials ?? undefined, cfgParsed.data, input.resourceId, input.modelName);

    const controller = new AbortController();
    const runAssist = async (): Promise<{ stageCardSet: NowadaysStageCardSet; summaryText: string }> => {
      const study = input.target === "reactions" ? reactionStudy(input.rawText, input.modelName) : null;
      const request = study?.request ?? buildAssistNormalizeModelRequest({
        modelName: input.modelName,
        rawText: input.rawText,
        fileName: input.fileName,
      });
      request.signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

      const credential = this.deps.credentials
        ? this.deps.credentials.boundValue(input.resourceId, config)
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

      let usage: ModelUsage | undefined;
      const callId = "card-assist:" + randomUUID();
      let succeeded = false;
      try {
        const text = await collectModelText(port, request, {
          incomplete: () => new AppError(502, "ROLE_CARD_ASSIST_INCOMPLETE", "AI 整理未收到完整回复"),
          cancelled: () => new AppError(499, "ROLE_CARD_ASSIST_ABORTED", "AI 结构化整理已取消"),
          onUsage: value => { usage = value; },
        });
        const stageCardSet = study ? study.apply(text) : parseAssistNormalizeOutput(text, input.rawText);
        const summaryText = buildStageCardSummaryText(stageCardSet);
        succeeded = true;
        return { stageCardSet, summaryText };
      } finally {
        this.recordAssistUsage(succeeded ? "succeeded" : "failed", callId, input.roleId ?? null, binding, usage);
      }
    };

    const taskPromise = withModelClaim(
      this.deps.claimModelCall(input.roleId ?? "__role_card_import__", input.resourceId),
      () => new ResourceMaintenanceError(input.resourceId, "role_card_assist"),
      runAssist,
    );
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

  importNewRole(input: RoleCardCommitInput): Promise<RoleCardCommitResult> {
    return this.commitCard(input);
  }

  reimportExistingRole(roleId: string, input: RoleCardCommitInput): Promise<RoleCardCommitResult> {
    return this.commitCard(input, roleId);
  }

  private async commitCard(input: RoleCardCommitInput, roleId?: string): Promise<RoleCardCommitResult> {
    if (roleId !== undefined && isAdminSeat(this.deps.roles.getRole(roleId).builtinKey)) {
      throw new AppError(400, "ADMIN_SEAT_STAGE_CARD_FORBIDDEN", "管理员席位不支持导入或替换角色卡", { roleId });
    }
    const { stageCardSet, worldbooks, portraitFile, warnings } = await this.prepareBundle(input);
    const result = await this.deps.roleTransfer.importCard(
      roleId === undefined ? { kind: "new" } : { kind: "existing", roleId },
      { stageCardSet, worldbooks, portraitFile },
      { kind: "direct", displayName: input.displayName?.trim() || undefined, bio: input.bio,
        expectedRevision: input.expectedRevision, portraitName: portraitFile?.fileName },
    );
    return {
      role: this.deps.roles.getRole(result.roleId), warnings,
      importedWorldbookCount: worldbooks.length, portraitOutfitId: result.portraitOutfitId,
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
