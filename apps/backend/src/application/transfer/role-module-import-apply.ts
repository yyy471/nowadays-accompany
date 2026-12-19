import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rolePaths } from "../../infra/backend-paths.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { AppError } from "../../domain/errors.js";
import { buildStageCardSummaryText } from "../../domain/stage-card.js";
import { insertImportedDialoguePreset } from "../../storage/conversation/dialogue-preset-store.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { SceneImageSettingsStore } from "../../storage/media/scene-image-settings-store.js";
import { listSceneReferences } from "../../storage/media/scene-reference.js";
import { VoiceStore } from "../../storage/media/voice-store.js";
import { localDateTimeLabelFromIso } from "../../storage/memory/evidence.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { readWorldbooks, replaceWorldbooks } from "../../storage/role/worldbook-store.js";
import { resolveActiveRoleCardProjection } from "../role/role-card-compiler.js";
import { RoleService } from "../role/role-service.js";
import { prepareImport, type ImportCommit, type ImportPlan } from "./import-handlers.js";
import { writeExperience } from "./role-module-import-experience.js";
import { writeOutfit, writePicture, writeVoice } from "./role-module-import-media.js";
import { draftDefinition, planBooks } from "./role-module-import-plan.js";
import { ImportJournal } from "./role-module-import-journal.js";
import type { BookIndexItem, RoleModuleImportMaterial, RoleModuleImportOptions, RoleModuleImportTarget } from "./import-material.js";
import { canonicalJson, sha256 } from "./role-transfer-data.js";
import type { MaterialImportDeps } from "./material-import-host.js";

function revisionConflict(): never {
  throw new AppError(409, "ROLE_MODULE_IMPORT_PREFLIGHT_STALE", "目标角色资料已更新，请重新预检后确认导入");
}

function readTarget(storage: RoleStorage, roleId: string) {
  const db = storage.business.db;
  const role = storage.business.getRole(roleId);
  const worldbooks = readWorldbooks(db, roleId);
  const preset = new RoleDialoguePresetStore(db, roleId).getConfig();
  const appearance = new AppearanceStore(db, roleId).listOutfits();
  const prompts = new SceneImageSettingsStore(db, roleId).listOutfitPrompts();
  const voice = new VoiceStore(db, roleId);
  const revision = sha256(canonicalJson([
    role.roleId, role.definitionRevision, role.stateVersion, worldbooks.revision, preset.version, appearance,
    prompts, listSceneReferences(storage, roleId), voice.getSettings(), voice.listReferences(),
  ]));
  return { role, worldbooks, revision, appearance };
}

function writeStandaloneGreeting(storage: RoleStorage, roleId: string, windowId: string, now: string, userCallName: string): void {
  const role = storage.business.getRole(roleId);
  const greeting = resolveActiveRoleCardProjection({
    displayName: role.displayName, definition: role.definition, userCallName, ...localDateTimeLabelFromIso(now),
  }).greetings[0];
  if (!greeting) return;
  if (!greeting.content.trim()) {
    throw new AppError(400, "OPENING_CONTENT_REQUIRED", "开场白渲染后内容不能为空");
  }
  const db = storage.business.db;
  const window = storage.business.getWindow(roleId, windowId);
  new ConversationStore(db, roleId).replaceOpeningGreeting({
    windowId, content: greeting.content, dialogueMode: window.dialogueMode,
    stageId: greeting.stageId, now,
  });
}

export class RoleModuleImportApply {
  private readonly roles: RoleService;

  constructor(private readonly deps: MaterialImportDeps) {
    this.roles = new RoleService(deps.appStore, deps.config.dataRoot, deps.roleAccess);
  }

  private withTarget<T>(roleId: string, action: (storage: RoleStorage) => T): T {
    if (this.deps.appStore.isRoleDeletionPending(roleId)) {
      throw new AppError(409, "ROLE_MODULE_IMPORT_TARGET_DELETING", "目标角色正在删除");
    }
    return this.deps.roleAccess.withStore(roleId, action);
  }

  async preview(
    materials: readonly RoleModuleImportMaterial[], target: RoleModuleImportTarget, options: RoleModuleImportOptions,
    draftBookIndex?: readonly BookIndexItem[],
  ) {
    const plan = await prepareImport(materials, target, options);
    if (target.kind === "new") {
      const createDefinition = draftDefinition(plan.card, options.createDefinition);
      const { bookConflicts, bookActions } = planBooks([], plan.books, options.bookConflicts);
      return {
        revision: "new", targetDisplayName: createDefinition.displayName, createDefinition, items: plan.items,
        requiresDefinition: !createDefinition.displayName || !createDefinition.profile.trim(),
        bookConflicts, bookActions, draftBookEdits: undefined, draftBookDisabledRules: undefined,
      };
    }
    return this.withTarget(target.roleId, storage => {
      const current = draftBookIndex === undefined ? readTarget(storage, target.roleId) : undefined;
      const role = current?.role ?? storage.business.getRole(target.roleId);
      if (plan.card && isAdminSeat(role.builtinKey)) {
        throw new AppError(400, "ADMIN_SEAT_STAGE_CARD_FORBIDDEN", "管理员席位不支持配置多阶段角色卡");
      }
      const { bookConflicts, bookActions, draftBookEdits, draftBookDisabledRules } = planBooks(
        draftBookIndex ?? current!.worldbooks.books, plan.books, options.bookConflicts,
        draftBookIndex ? "draft" : "interactive",
      );
      return {
        revision: current?.revision ?? "draft", targetDisplayName: role.displayName, requiresDefinition: false,
        bookConflicts, bookActions, draftBookEdits, draftBookDisabledRules, items: plan.items,
      };
    });
  }

  /** 解析和解码在写事务前完成。写入期间没有 await，角色定义、素材绑定和凭据使用同一连接。 */
  apply(
    plan: ImportPlan, target: RoleModuleImportTarget, options: RoleModuleImportOptions, commit: ImportCommit,
  ) {
    const created = target.kind === "new";
    const roleId = target.kind === "existing" ? target.roleId : randomUUID();
    const appDb = this.deps.appStore.db;
    const journal = new ImportJournal(this.deps, roleId, created, plan, commit);
    const now = new Date().toISOString();
    let portraitOutfitId: string | null = null;

    const write = (storage: RoleStorage, windowId: string, current?: ReturnType<typeof readTarget>) => {
      const db = storage.business.db;
      const books = current?.worldbooks ?? readWorldbooks(db, roleId);
      const mode = commit.kind !== "direct" ? "interactive" : created ? "direct-create" : "direct-replace";
      const merged = planBooks(books.books, plan.books, options.bookConflicts, mode);
      if (merged.bookConflicts.length) {
        throw new AppError(409, "ROLE_MODULE_IMPORT_BOOK_CHOICE_REQUIRED", "请为每本重名世界书选择处理方式", {
          books: merged.bookConflicts,
        });
      }
      const active = current?.role.state.outfitId;
      const replace = current && plan.portrait && commit.kind === "direct"
        ? current.appearance.find(item => item.outfitId === active) ?? current.appearance[0] : undefined;
      // 旧库可能只有定义中的 character_book。先固化读到的书库，再由角色服务清理旧字段。
      const onlyEmbedded = current && plan.card && books.books.length > 0
        && !db.prepare("SELECT 1 FROM role_worldbooks WHERE role_id=?").get(roleId);
      if (onlyEmbedded || merged.bookActions.some(({ action }) => action !== "skip")) {
        replaceWorldbooks(db, roleId, books.revision, merged.books);
      }
      if (current && plan.card) {
        const card = plan.card;
        const profile = commit.kind === "direct" ? { displayName: commit.displayName, bio: commit.bio }
          : commit.preserveProfile ? {} : { displayName: card.name, bio: card.bio };
        this.roles.updateDefinition(roleId, {
          ...profile, expectedRevision: commit.kind === "direct" ? commit.expectedRevision : current.role.definitionRevision,
          definition: {
            text: buildStageCardSummaryText(card), payload: { ...current.role.definition.payload, stageCardSet: card },
          },
        });
      }
      if (plan.presets.length) {
        appDb.transaction(() => {
          for (const { preset } of plan.presets) insertImportedDialoguePreset(appDb, preset);
          journal.presetsInserted();
        })();
      }
      const presetId = plan.presets.find(({ id }) => id === options.presetBindId)?.preset.id;
      if (presetId) {
        new RoleDialoguePresetStore(db, roleId).saveConfig({ presetId, applyTemplateDefaults: true }, appDb, now);
      }

      let outfitId: string | undefined;
      for (const outfit of plan.outfits) {
        const id = writeOutfit(storage, roleId, outfit, now, journal);
        if (outfit.id === options.outfitBindId) outfitId = id;
      }
      if (plan.portrait) {
        if (replace) {
          const asset = writePicture(storage, plan.portrait.home, "home", now, journal);
          const { replaced } = new AppearanceStore(db, roleId).replaceHome(replace.outfitId, asset, now);
          if (replaced) journal.replacedHome(replaced.assetId);
          portraitOutfitId = replace.outfitId;
        } else {
          portraitOutfitId = writeOutfit(storage, roleId, plan.portrait, now, journal);
          outfitId ??= portraitOutfitId;
        }
      }
      if (outfitId) {
        const role = storage.business.getRole(roleId);
        storage.business.setState({ roleId, state: { ...role.state, outfitId }, expectedVersion: role.stateVersion });
      }
      if (plan.voice) writeVoice(storage, roleId, plan.voice, now, journal);
      for (const item of plan.experience) writeExperience(storage, roleId, windowId, item, journal, now);
      if (created && (plan.standaloneCard || commit.kind === "publication" && plan.card)
          && !plan.experience.some(item => item.module === "conversations")) {
        writeStandaloneGreeting(storage, roleId, windowId, now, this.deps.roleAccess.userProfile(roleId).userCallName);
      }
      journal.recordCommit(db, now);
    };

    try {
      if (created) {
        if (commit.kind !== "direct" && commit.revision !== "new") revisionConflict();
        const draft = draftDefinition(plan.card, options.createDefinition);
        if (!draft.displayName || !draft.profile.trim()) {
          throw new AppError(400, "ROLE_MODULE_IMPORT_DEFINITION_REQUIRED", "请先填写新角色名称和角色定义");
        }
        const roleDir = rolePaths(this.deps.config.dataRoot, roleId).roleDir;
        fs.mkdirSync(path.dirname(roleDir), { recursive: true });
        fs.mkdirSync(roleDir);
        journal.begin();
        appDb.transaction(() => {
          this.roles.createRole({
            displayName: draft.displayName, definition: {
              text: draft.profile, payload: plan.card ? { stageCardSet: plan.card } : {},
            },
          }, {
            roleId, ...(draft.bio === undefined ? {} : { bioText: draft.bio }),
            beforeReady: (storage, role) => storage.business.db.transaction(() => write(storage, role.defaultWindowId)).immediate(),
          });
          journal.markPublished();
        }).immediate();
      } else {
        this.withTarget(roleId, storage => storage.business.db.transaction(() => {
          const current = readTarget(storage, roleId);
          if (commit.kind !== "direct" && current.revision !== commit.revision) revisionConflict();
          journal.begin();
          write(storage, storage.business.getDefaultWindow(roleId).windowId, current);
        }).immediate());
      }
    } catch (error) {
      journal.rollback();
      throw error;
    }
    if (!created && plan.card) this.deps.cancelRoleStageVerifications?.(roleId);
    journal.finish();
    return { roleId, created, portraitOutfitId };
  }
}
