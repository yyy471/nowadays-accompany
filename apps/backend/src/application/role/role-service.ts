import { DailyOutfitStore } from "../../storage/conversation/daily-outfit-store.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { randomUUID } from "node:crypto";
import { UserProfileStore } from "../../storage/role/user-profile-store.js";
import type { SaveGlobalProfile, SaveRoleProfile } from "../../domain/user-profile.js";
import { rolePaths } from "../../infra/backend-paths.js";
import {
  AppError,
  RoleInitializationError,
  WindowNotFoundError,
  WindowSourceReservedError,
} from "../../domain/errors.js";
import type { AppStore, RoleInitPayload } from "../../storage/core/app-store.js";
import { RoleStorage } from "../../storage/core/role-storage.js";
import { RoleActivityStore } from "../../storage/role/role-activity-store.js";
import type { RoleRecord, WindowRecord, WindowSettingsInput } from "../../storage/role/role-store.js";
import type { RoleAccess } from "./role-access.js";
import { writingPortrait } from "./role-card-compiler.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import {
  buildStageCardSummaryText,
  parseNowadaysStageCardSet,
  readStageCardSetFromPayload,
} from "../../domain/stage-card.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import type { Worldbook } from "../../domain/worldbook.js";
import { readWorldbookImage, readWorldbookRuntime, readWorldbooks, replaceWorldbooks, readWorldbookUsage } from "../../storage/role/worldbook-store.js";
import {
  SYSTEM_DIALOGUE_PRESET_ID,
  defaultStageCardDialoguePresetConfig,
  systemDialoguePresetSummary,
  type ImportedDialoguePreset,
  type ManualDialoguePresetInput,
} from "../../domain/dialogue-preset.js";
import {
  createDialoguePreset,
  deleteDialoguePreset,
  duplicateDialoguePreset,
  listDialoguePresets,
  loadDialoguePreset,
  saveImportedDialoguePreset,
  updateDialoguePreset,
} from "../../storage/conversation/dialogue-preset-store.js";
import {
  RoleDialoguePresetStore,
  type RoleDialoguePresetView,
  type SaveRoleDialoguePresetInput,
} from "../../storage/role/role-dialogue-preset-store.js";

export interface RoleView {
  roleId: string;
  isBuiltin: boolean;
  builtinKey: string | null;
  displayName: string;
  bio: string;
  definition: {
    text: string;
    payload: Record<string, unknown>;
  };
  definitionRevision: number;
  defaultWindowId: string;
  stateVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface RoleListItemView {
  roleId: string;
  isBuiltin: boolean;
  builtinKey: string | null;
  displayName: string;
  bio: string;
  status: "initializing" | "ready" | "failed";
  initError: string | null;
  defaultWindowId: string | null;
  definitionRevision: number | null;
  stateVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRoleInput {
  displayName: string;
  definition: {
    text: string;
    payload?: Record<string, unknown> | undefined;
  };
  state?: Record<string, unknown> | undefined;
}

export interface CreateRoleInternalOptions {
  builtinKey?: string;
  bioText?: string;
  roleId?: string;
  beforeReady?: (storage: RoleStorage, role: RoleView) => void;
}

/** 自主活动窗口由调度器直接经存储层惰性创建，不属于用户可操作的对话窗口。 */
export const INTERNAL_WINDOW_SOURCE = "nowadays-autonomy";

export interface ListWindowsOptions {
  /** 仅内部诊断或迁移需要显式打开；HTTP 列表默认不暴露自主活动窗口。 */
  includeInternal?: boolean;
}

export class RoleService {
  constructor(
    private readonly appStore: AppStore,
    private readonly dataRoot: string,
    private readonly access: RoleAccess,
    private readonly now: () => Date = () => new Date(),
    private readonly timeZone?: string,
  ) {}

  /** 新建角色默认已停止：先完成配置，再由用户显式开始活动（268 §4）。 */
  private markCreatedStopped(roleId: string): void {
    new RoleActivityStore(this.appStore.db).markCreatedStopped(
      roleId,
      new Date().toISOString(),
    );
  }

  getWorldbooks(roleId: string) {
    return this.access.withStore(roleId, storage => readWorldbooks(storage.business.db, roleId));
  }

  getWorldbookRuntime(roleId: string) {
    return this.access.withStore(roleId, storage => readWorldbookRuntime(storage.business.db, roleId));
  }

  getWorldbookImage(roleId: string, imageId: string) {
    const image = this.access.withStore(roleId, storage => readWorldbookImage(storage.business.db, roleId, imageId));
    if (!image) throw new AppError(404, "WORLDBOOK_IMAGE_NOT_FOUND", "世界书配图不存在");
    return image;
  }

  putWorldbooks(roleId: string, expectedRevision: number, books: Worldbook[], options?: { preservePlaces?: boolean }) {
    return this.access.withStore(roleId, storage => replaceWorldbooks(storage.business.db, roleId, expectedRevision, books, options));
  }

  getWorldbookUsage(roleId: string, executionId: string, modelCallId?: string) {
    return this.access.withStore(roleId, storage => readWorldbookUsage(storage.business.db, roleId, executionId, modelCallId));
  }

  createRole(
    input: CreateRoleInput,
    internal?: CreateRoleInternalOptions,
  ): RoleView {
    const rawPayload = input.definition.payload ?? {};
    let definitionText = input.definition.text;
    let cleanedPayload = { ...rawPayload };
    if (cleanedPayload.stageCardSet !== undefined) {
      if (isAdminSeat(internal?.builtinKey ?? null)) {
        throw new AppError(
          400,
          "ADMIN_SEAT_STAGE_CARD_FORBIDDEN",
          "管理员席位不支持配置多阶段角色卡",
        );
      }
      const parsed = parseNowadaysStageCardSet(cleanedPayload.stageCardSet);
      cleanedPayload = { ...cleanedPayload, stageCardSet: parsed };
      delete (cleanedPayload as Record<string, unknown>).character_book;
      if (typeof cleanedPayload.data === "object" && cleanedPayload.data !== null) {
        const nextData = { ...(cleanedPayload.data as Record<string, unknown>) };
        delete nextData.character_book;
        cleanedPayload.data = nextData;
      }
      if (!definitionText.trim()) {
        definitionText = buildStageCardSummaryText(parsed);
      }
    }
    const roleId = internal?.roleId ?? randomUUID();
    const initPayload: RoleInitPayload = {
      displayName: input.displayName,
      definition: {
        text: definitionText,
        payload: cleanedPayload,
      },
      state: input.state ?? {},
      ...(internal?.builtinKey === undefined
        ? {}
        : { builtinKey: internal.builtinKey }),
      ...(internal?.bioText === undefined
        ? {}
        : { bioText: internal.bioText }),
    };
    this.appStore.createRoleIndex({
      roleId,
      relativeDir: `roles/${roleId}`,
      ...(internal?.builtinKey === undefined
        ? {}
        : { builtinKey: internal.builtinKey }),
      initPayload,
    });

    let storage: RoleStorage | undefined;
    try {
      this.markCreatedStopped(roleId);
      storage = new RoleStorage(rolePaths(this.dataRoot, roleId));
      const created = this.createRoleWithInitialPreset(storage, {
        roleId,
        ...(initPayload.builtinKey === undefined
          ? {}
          : { builtinKey: initPayload.builtinKey }),
        displayName: initPayload.displayName,
        ...(initPayload.bioText === undefined
          ? {}
          : { bioText: initPayload.bioText }),
        definitionText: initPayload.definition.text,
        definitionPayload: initPayload.definition.payload,
        initialState: initPayload.state,
      });
      const view = toRoleView(created.role, created.window);
      internal?.beforeReady?.(storage, view);
      storage.close();
      storage = undefined;
      this.appStore.markRoleReady(roleId);
      return view;
    } catch (error) {
      storage?.close();
      this.markFailed(roleId, error);
      if (internal?.beforeReady) throw error;
      throw new RoleInitializationError(roleId, "failed");
    }
  }

  initializeRole(roleId: string, beforeReady?: (storage: RoleStorage) => void): RoleView {
    const index = this.access.getIndex(roleId);
    if (index.initStatus === "ready") {
      return this.getRole(roleId);
    }
    if (!index.initPayload) {
      throw new RoleInitializationError(roleId, index.initStatus);
    }

    let storage: RoleStorage | undefined;
    try {
      this.markCreatedStopped(roleId);
      storage = new RoleStorage(rolePaths(this.dataRoot, roleId));
      let role: RoleRecord;
      let window: WindowRecord;
      if (storage.business.hasRole(roleId)) {
        role = storage.business.getRole(roleId);
        try {
          window = storage.business.getDefaultWindow(roleId);
        } catch (error) {
          if (!(error instanceof WindowNotFoundError)) {
            throw error;
          }
          window = storage.business.createWindow({
            roleId,
            kind: "main",
            source: "nowadays",
          });
        }
      } else {
        const initPayload = index.initPayload;
        const created = this.createRoleWithInitialPreset(storage, {
          roleId,
          ...(index.builtinKey !== null
            ? { builtinKey: index.builtinKey }
            : initPayload.builtinKey === undefined
              ? {}
              : { builtinKey: initPayload.builtinKey }),
          displayName: initPayload.displayName,
          ...(initPayload.bioText === undefined
            ? {}
            : { bioText: initPayload.bioText }),
          definitionText: initPayload.definition.text,
          definitionPayload: initPayload.definition.payload,
          initialState: initPayload.state,
        });
        role = created.role;
        window = created.window;
      }
      beforeReady?.(storage);
      storage.close();
      storage = undefined;
      this.appStore.markRoleReady(roleId);
      return toRoleView(role, window);
    } catch (error) {
      storage?.close();
      this.markFailed(roleId, error);
      throw new RoleInitializationError(roleId, "failed");
    }
  }

  private createRoleWithInitialPreset(
    storage: RoleStorage,
    input: Parameters<RoleStorage["business"]["createRoleRecord"]>[0],
  ): { role: RoleRecord; window: WindowRecord } {
    const db = storage.business.db;
    return db.transaction(() => {
      const created = storage.business.createRoleRecord(input);
      const { role } = created;
      const structured = !!readStageCardSetFromPayload(role.definition.payload);
      if (!role.builtinKey && structured) {
        const defaults = defaultStageCardDialoguePresetConfig(role.createdAt);
        new RoleDialoguePresetStore(db, role.roleId).saveConfig({
          builtinGroups: defaults.builtinGroups, guardrailsEnabled: defaults.guardrailsEnabled,
          guardrailRules: defaults.guardrailRules,
        }, null, defaults.updatedAt);
      }
      return created;
    })();
  }

  listRoles(): RoleListItemView[] {
    return this.appStore.listRoleIndexes().map((index) => {
      if (index.initStatus !== "ready") {
        return {
          roleId: index.roleId,
          isBuiltin: index.isBuiltin,
          builtinKey: index.builtinKey,
          displayName: index.initPayload?.displayName ?? index.roleId,
          bio: index.initPayload?.bioText ?? "",
          status: index.initStatus,
          initError: index.initError,
          defaultWindowId: null,
          definitionRevision: null,
          stateVersion: null,
          createdAt: index.createdAt,
          updatedAt: index.updatedAt,
        };
      }
      try {
        return this.access.withStore(index.roleId, (storage) => {
          const role = storage.business.getRole(index.roleId);
          const window = storage.business.getDefaultWindow(index.roleId);
          return {
            roleId: role.roleId,
            isBuiltin: role.isBuiltin || index.isBuiltin,
            builtinKey: role.builtinKey ?? index.builtinKey,
            displayName: role.displayName,
            bio: role.bioText,
            status: "ready" as const,
            initError: null,
            defaultWindowId: window.windowId,
            definitionRevision: role.definitionRevision,
            stateVersion: role.stateVersion,
            createdAt: role.createdAt,
            updatedAt: role.updatedAt,
          };
        });
      } catch (error) {
        return {
          roleId: index.roleId,
          isBuiltin: index.isBuiltin,
          builtinKey: index.builtinKey,
          displayName: index.initPayload?.displayName ?? index.roleId,
          bio: index.initPayload?.bioText ?? "",
          status: "failed" as const,
          initError: error instanceof Error ? error.message : String(error),
          defaultWindowId: null,
          definitionRevision: null,
          stateVersion: null,
          createdAt: index.createdAt,
          updatedAt: index.updatedAt,
        };
      }
    });
  }

  globalUserProfile(update?: SaveGlobalProfile) {
    const profiles = new UserProfileStore(this.appStore);
    return update ? profiles.saveGlobal(update) : profiles.global();
  }

  roleUserProfile(roleId: string, update?: SaveRoleProfile) {
    this.access.requireReady(roleId);
    if (this.appStore.isRoleDeletionPending(roleId)) {
      throw new AppError(409, "ROLE_DELETING", "角色正在删除。");
    }
    const profiles = new UserProfileStore(this.appStore);
    const settings = update ? profiles.saveRole(roleId, update) : profiles.role(roleId);
    return { ...settings, globalCallName: profiles.global().profile.callName };
  }

  getRole(roleId: string): RoleView {
    return this.access.withStore(roleId, (storage) => {
      const role = storage.business.getRole(roleId);
      const window = storage.business.getDefaultWindow(roleId);
      return toRoleView(role, window);
    });
  }

  writingContext(roleId: string, phone: boolean) {
    return this.access.withStore(roleId, ({ business }) => {
      const role = business.getRole(roleId);
      if (isAdminSeat(role.builtinKey)) throw new AppError(400, "ADMIN_WRITING_FORBIDDEN", "管理员席位不支持角色试写。");
      const window = business.getDefaultWindow(roleId);
      const { state } = new SceneLedgerStore(business.db, roleId).getWindowState(window.windowId, window.dialogueMode);
      return writingPortrait({ displayName: role.displayName, definition: role.definition, progression: state.progression }, phone);
    });
  }

  updateDefinition(
    roleId: string,
    input: {
      displayName?: string | undefined;
      bio?: string | undefined;
      definition?:
        | {
            text: string;
            payload?: Record<string, unknown> | undefined;
          }
        | undefined;
      expectedRevision?: number | undefined;
    },
  ): { definitionRevision: number; updatedAt: string } {
    return this.access.withStore(roleId, (storage) => {
      const currentRole = storage.business.getRole(roleId);
      let nextDefinitionText = input.definition?.text;
      let nextPayload = input.definition?.payload;
      let parsedStageCardSet: ReturnType<typeof parseNowadaysStageCardSet> | null = null;
      if (nextPayload?.stageCardSet !== undefined) {
        if (isAdminSeat(currentRole.builtinKey)) {
          throw new AppError(
            400,
            "ADMIN_SEAT_STAGE_CARD_FORBIDDEN",
            "管理员席位不支持配置多阶段角色卡",
            { roleId },
          );
        }
        parsedStageCardSet = parseNowadaysStageCardSet(nextPayload.stageCardSet);
        const sanitizedPayload: Record<string, unknown> = {
          ...nextPayload,
          stageCardSet: parsedStageCardSet,
        };
        delete sanitizedPayload.character_book;
        if (typeof sanitizedPayload.data === "object" && sanitizedPayload.data !== null) {
          const nextData = { ...(sanitizedPayload.data as Record<string, unknown>) };
          delete nextData.character_book;
          sanitizedPayload.data = nextData;
        }
        nextPayload = sanitizedPayload;
        if (nextDefinitionText !== undefined && !nextDefinitionText.trim()) {
          nextDefinitionText = buildStageCardSummaryText(parsedStageCardSet);
        }
      }
      const updated = storage.business.updateDefinition({
        roleId,
        ...(input.bio === undefined ? {} : { bioText: input.bio }),
        ...(input.displayName === undefined
          ? {}
          : { displayName: input.displayName }),
        ...(nextDefinitionText === undefined
          ? {}
          : { definitionText: nextDefinitionText }),
        ...(nextPayload === undefined
          ? {}
          : { definitionPayload: nextPayload }),
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
      });
      if (parsedStageCardSet !== null) {
        // §6.2 P0-10：角色重导入/编辑后若窗口停留在已移除的 stageId 上，自动重置回新 defaultStageId。
        const validIds = new Set(parsedStageCardSet.stages.map((stage) => stage.stageId));
        const ledger = new SceneLedgerStore(storage.business.db, roleId);
        for (const window of storage.business.listWindows(roleId)) {
          const current = ledger.getWindowState(window.windowId, window.dialogueMode);
          if (
            current.state.progression &&
            !validIds.has(current.state.progression.currentStageId)
          ) {
            ledger.setWindowStage({
              windowId: window.windowId,
              dialogueMode: window.dialogueMode,
              currentStageId: parsedStageCardSet.defaultStageId,
              stageLocked: false,
              lastTransitionMessageId: null,
              now: updated.updatedAt,
            });
          }
        }
      }
      return {
        definitionRevision: updated.definitionRevision,
        updatedAt: updated.updatedAt,
      };
    });
  }

  getState(roleId: string): {
    state: Record<string, unknown>;
    stateVersion: number;
    updatedAt: string;
  } {
    return this.access.withStore(roleId, (storage) =>
      storage.business.getState(roleId),
    );
  }

  setState(
    roleId: string,
    input: {
      state: Record<string, unknown>;
      expectedVersion?: number | undefined;
    },
  ): { stateVersion: number; updatedAt: string } {
    return this.access.withStore(roleId, ({business}) => business.db.transaction(() => {
      const previous = business.getState(roleId).state;
      const saved = business.setState({roleId,state:input.state,
        ...(input.expectedVersion === undefined ? {} : { expectedVersion:input.expectedVersion })});
      const { outfitId, outfitReviewedOn } = input.state;
      // 只识别这次编辑真正改变的有效穿搭。导入带历史确认日期的状态仍沿用原日期。
      if (typeof outfitId === "string" && outfitId !== previous.outfitId &&
          (outfitReviewedOn === undefined || outfitReviewedOn === previous.outfitReviewedOn) &&
          business.db.prepare("SELECT 1 FROM outfits WHERE role_id=? AND outfit_id=? AND deleted_at IS NULL").get(roleId,outfitId)) {
        const now = this.now().toISOString();
        new DailyOutfitStore(business.db,roleId,localDateFromIso(now,this.timeZone)).protectManual(saved.stateVersion,now);
      }
      return saved;
    }).immediate());
  }

  createWindow(
    roleId: string,
    input: { kind: "main" | "custom"; source: string },
  ): WindowRecord {
    // 自主活动窗口只允许调度器经存储层内部路径创建，避免外部写入内部来源。
    if (input.source.trim() === INTERNAL_WINDOW_SOURCE) {
      throw new AppError(
        400,
        "WINDOW_SOURCE_RESERVED",
        "对话窗口来源为系统保留值",
        { source: input.source },
      );
    }
    return this.access.withStore(roleId, (storage) =>
      storage.business.createWindow({ roleId, ...input }),
    );
  }

  listWindows(
    roleId: string,
    options?: ListWindowsOptions,
  ): WindowRecord[] {
    return this.access.withStore(roleId, (storage) => {
      const windows = storage.business.listWindows(roleId);
      // 只隐藏系统内部来源；历史自定义来源（qq、旧客户端值等）原样保留。
      return options?.includeInternal
        ? windows
        : windows.filter((window) => window.source !== INTERNAL_WINDOW_SOURCE);
    });
  }

  listDialoguePresets() {
    return listDialoguePresets(this.appStore.db);
  }

  getDialoguePreset(presetId: string): ImportedDialoguePreset | { system: true; summary: ReturnType<typeof systemDialoguePresetSummary> } {
    if (presetId === SYSTEM_DIALOGUE_PRESET_ID) {
      return { system: true, summary: systemDialoguePresetSummary() };
    }
    const preset = loadDialoguePreset(this.appStore.db, presetId);
    if (preset === null) {
      throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "对话预设模板不存在。");
    }
    return preset;
  }

  importDialoguePreset(fileName: string, data: unknown) {
    return saveImportedDialoguePreset(this.appStore.db, fileName, data);
  }

  createDialoguePreset(input: ManualDialoguePresetInput): ImportedDialoguePreset {
    return createDialoguePreset(this.appStore.db, input);
  }

  updateDialoguePreset(
    presetId: string,
    input: ManualDialoguePresetInput,
  ): ImportedDialoguePreset {
    return updateDialoguePreset(this.appStore.db, presetId, input);
  }

  duplicateDialoguePreset(presetId: string): ImportedDialoguePreset {
    return duplicateDialoguePreset(this.appStore.db, presetId);
  }

  deleteDialoguePreset(presetId: string): { deleted: true; id: string } {
    deleteDialoguePreset(this.appStore.db, presetId);
    return { deleted: true, id: presetId };
  }

  getRoleDialoguePreset(roleId: string): RoleDialoguePresetView {
    return this.access.withStore(roleId, (storage) =>
      new RoleDialoguePresetStore(storage.business.db, roleId).getView(
        this.appStore.db,
      ),
    );
  }

  saveRoleDialoguePreset(
    roleId: string,
    input: SaveRoleDialoguePresetInput,
  ): RoleDialoguePresetView {
    return this.access.withStore(roleId, (storage) => {
      const store = new RoleDialoguePresetStore(storage.business.db, roleId);
      store.saveConfig(input, this.appStore.db);
      return store.getView(this.appStore.db);
    });
  }

  syncRoleDialoguePreset(
    roleId: string,
    expectedVersion?: number,
  ): RoleDialoguePresetView {
    return this.access.withStore(roleId, (storage) => {
      const store = new RoleDialoguePresetStore(storage.business.db, roleId);
      store.syncFromTemplate(this.appStore.db, expectedVersion);
      return store.getView(this.appStore.db);
    });
  }

  /** 窗口预设与演出设置兼容接口；统一落到角色级预设与模式状态。 */
  updateWindowSettings(
    roleId: string,
    windowId: string,
    input: WindowSettingsInput,
  ): WindowRecord {
    return this.access.withStore(roleId, (storage) => {
      // 内部自主窗口不是用户可直接操作的对话窗口，拒绝外部写入演出设置。
      const window = storage.business.getWindow(roleId, windowId);
      if (window.source.trim() === INTERNAL_WINDOW_SOURCE) {
        throw new WindowSourceReservedError(window.source);
      }
      const { dialoguePresetId, ...settings } = input;
      const currentPresetId = new RoleDialoguePresetStore(
        storage.business.db,
        roleId,
      ).getConfig().presetId;
      const preset =
        dialoguePresetId === undefined || dialoguePresetId === currentPresetId
          ? undefined
          : dialoguePresetId === SYSTEM_DIALOGUE_PRESET_ID
            ? null
            : loadDialoguePreset(this.appStore.db, dialoguePresetId);
      if (preset === null && dialoguePresetId !== SYSTEM_DIALOGUE_PRESET_ID) {
        throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "所选对话预设已找不到。");
      }
      return storage.business.updateWindowSettings({ roleId, windowId, ...settings, preset });
    });
  }

  private markFailed(roleId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    try {
      this.appStore.markRoleFailed(roleId, message);
    } catch {
      // 保留原始初始化错误；索引更新失败由后续查询暴露。
    }
  }
}

function toRoleView(role: RoleRecord, window: WindowRecord): RoleView {
  return {
    roleId: role.roleId,
    isBuiltin: role.isBuiltin,
    builtinKey: role.builtinKey,
    displayName: role.displayName,
    bio: role.bioText,
    definition: role.definition,
    definitionRevision: role.definitionRevision,
    defaultWindowId: window.windowId,
    stateVersion: role.stateVersion,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  };
}
