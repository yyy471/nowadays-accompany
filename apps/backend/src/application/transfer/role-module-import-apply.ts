import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { rolePaths } from "../../bootstrap/config.js";
import { importDialoguePreset } from "../../domain/dialogue-preset.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { AppError } from "../../domain/errors.js";
import { buildStageCardSummaryText, parseNowadaysStageCardSet, type NowadaysStageCardSet } from "../../domain/stage-card.js";
import { parseImportedWorldbook, worldbooksSchema, WORLDBOOK_BOOKS_MAX, WORLDBOOK_TITLE_MAX, type Worldbook } from "../../domain/worldbook.js";
import { saveImportedDialoguePreset } from "../../storage/conversation/dialogue-preset-store.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { SceneImageSettingsStore } from "../../storage/media/scene-image-settings-store.js";
import { listSceneReferences } from "../../storage/media/scene-reference.js";
import { VoiceStore } from "../../storage/media/voice-store.js";
import { localDateTimeLabelFromIso } from "../../storage/memory/evidence.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { readWorldbooks, replaceWorldbooks } from "../../storage/role/worldbook-store.js";
import { validateWorldbookImages } from "../media/worldbook-images.js";
import { resolveActiveRoleCardProjection } from "../role/role-card-compiler.js";
import { RoleService } from "../role/role-service.js";
import { prepareExperience, writeExperience, type PreparedExperience } from "./role-module-import-experience.js";
import {
  prepareCardPortrait, prepareOutfit, prepareVoice, uniqueImportName, writeOutfit, writeVoice,
  type ImportOutfit, type ImportVoice,
} from "./role-module-import-media.js";
import type { RoleModuleImportMaterial } from "./role-module-import-source.js";
import { canonicalJson, sha256 } from "./role-transfer-data.js";
import type { RoleTransferHttpServiceDeps } from "./role-transfer-service.js";

export type RoleModuleImportTarget = { kind: "new" } | { kind: "existing"; roleId: string };
type BookChoice = "replace" | "rename" | "skip";
type BookAction = { id: string; name: string; action: BookChoice | "append" };
export interface RoleModuleImportOptions {
  createDefinition?: { displayName: string; bio?: string | undefined; profile?: string | undefined } | undefined;
  bookConflicts?: Record<string, BookChoice> | undefined;
  presetBindId?: string | undefined;
  outfitBindId?: string | undefined;
}
type BookIndexItem = Pick<Worldbook, "id" | "name">;
interface BookImport {
  id: string;
  book: Worldbook;
  disabledRules: NonNullable<RoleModuleImportMaterial["bookDisabledRules"]>;
}
interface ImportPlan {
  card?: NowadaysStageCardSet;
  standaloneCard?: boolean;
  portrait?: ImportOutfit;
  books: BookImport[];
  presets: RoleModuleImportMaterial[];
  outfits: ImportOutfit[];
  voice?: ImportVoice;
  experience: PreparedExperience[];
}

const createDefinitionSchema = z.object({
  displayName: z.string().trim().max(200),
  bio: z.string().max(800_000).optional(),
  profile: z.string().max(800_000).optional(),
}).strict();

function draftDefinition(card?: NowadaysStageCardSet, input?: RoleModuleImportOptions["createDefinition"]) {
  const parsed = createDefinitionSchema.safeParse(input ?? { displayName: card?.name ?? "" });
  if (!parsed.success) throw new AppError(400, "ROLE_MODULE_IMPORT_DEFINITION_INVALID", "角色定义的格式无效");
  return {
    displayName: parsed.data.displayName || card?.name || "",
    bio: parsed.data.bio ?? card?.bio,
    profile: parsed.data.profile ?? (card ? buildStageCardSummaryText(card) : ""),
  };
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError(499, "ROLE_MODULE_IMPORT_CANCELLED", "角色材料导入已取消");
}

function revisionConflict(): never {
  throw new AppError(409, "ROLE_MODULE_IMPORT_PREFLIGHT_STALE", "目标角色资料已更新，请重新预检后确认导入");
}

function planBooks<T extends BookIndexItem>(
  existing: readonly T[], incoming: BookImport[], decisions: RoleModuleImportOptions["bookConflicts"],
  draft = false,
) {
  const books: Array<T | Worldbook> = [...existing];
  const bookConflicts: Array<{ id: string; name: string }> = [];
  const bookActions: BookAction[] = [];
  const conflictsFound = new Set<string>();
  const edits = new Map<string, BookImport>();
  for (const item of incoming) {
    const { id, book } = item;
    const matches = books.filter(value => value.name.trim() === book.name);
    if (matches.length === 0) {
      books.push(book);
      edits.set(book.id, item);
      bookActions.push({ id, name: book.name, action: "append" });
      continue;
    }
    conflictsFound.add(id);
    const decision = decisions && Object.hasOwn(decisions, id) ? decisions[id] : undefined;
    if (decision === "skip") {
      bookActions.push({ id, name: book.name, action: decision });
    } else if (decision === "rename") {
      const name = uniqueImportName(book.name, value => books.some(item => item.name.trim() === value), WORLDBOOK_TITLE_MAX);
      const renamed = { ...book, name };
      books.push(renamed);
      edits.set(renamed.id, { ...item, book: renamed });
      bookActions.push({ id, name, action: decision });
    } else if (decision === "replace" && matches.length === 1) {
      const prior = matches[0]!;
      const replacement = { ...book, id: prior.id };
      books[books.indexOf(prior)] = replacement;
      edits.set(replacement.id, { ...item, book: replacement });
      bookActions.push({ id, name: book.name, action: decision });
    } else {
      bookConflicts.push({ id, name: book.name });
    }
  }
  if (Object.keys(decisions ?? {}).some(id => !conflictsFound.has(id))) {
    throw new AppError(409, "ROLE_MODULE_IMPORT_BOOK_CHOICE_STALE", "重名世界书已变化，请重新选择导入方式");
  }
  const changed = [...edits.values()];
  const draftBookEdits = changed.map(({ book }) => book);
  // 草稿索引不含正文或配图。保存时再按完整草稿校验全部内容和总配图量。
  if (!bookConflicts.length && (books.length > WORLDBOOK_BOOKS_MAX ||
      !worldbooksSchema.safeParse(draft ? draftBookEdits : books).success)) {
    throw new AppError(400, "ROLE_MODULE_IMPORT_BOOK_LIMIT", "导入后世界书数量或配图总量超过上限");
  }
  return {
    books, bookConflicts, bookActions, draftBookEdits,
    draftBookDisabledRules: changed.flatMap(({ book, disabledRules }) =>
      disabledRules.map(rule => ({ bookName: book.name, ...rule }))),
  };
}

async function prepare(
  materials: readonly RoleModuleImportMaterial[], target: RoleModuleImportTarget,
  options: RoleModuleImportOptions, signal?: AbortSignal,
): Promise<ImportPlan> {
  const plan: ImportPlan = { books: [], presets: [], outfits: [], experience: [] };
  for (const material of materials) {
    cancelled(signal);
    switch (material.module) {
      case "card":
        plan.card = parseNowadaysStageCardSet(material.data);
        plan.standaloneCard = material.fileName !== undefined;
        if (target.kind === "new") {
          const portrait = await prepareCardPortrait(material);
          if (portrait) plan.portrait = portrait;
        }
        break;
      case "worldbooks": {
        const { book } = parseImportedWorldbook({ fileName: material.id + ".json", data: material.data });
        if (!book || !worldbooksSchema.safeParse([book]).success) {
          throw new AppError(400, "ROLE_MODULE_IMPORT_BOOK_INVALID", "世界书无有效条目或超出配图上限", { id: material.id });
        }
        await validateWorldbookImages([book]);
        plan.books.push({ id: material.id, book, disabledRules: material.bookDisabledRules ?? [] });
        break;
      }
      case "presets":
        importDialoguePreset(material.fileName ?? material.id + ".json", material.data);
        plan.presets.push(material);
        break;
      case "outfits":
        plan.outfits.push(await prepareOutfit(material));
        break;
      case "voice":
        plan.voice = prepareVoice(material);
        break;
      case "memory":
      case "conversations":
      case "diaries":
        if (target.kind === "existing") {
          throw new AppError(400, "ROLE_MODULE_IMPORT_EXPERIENCE_TARGET", "经历模块可随新角色创建，已有角色的完整续接请用迁移预检");
        }
        plan.experience.push(prepareExperience(material, material.module));
        break;
    }
  }
  if (options.presetBindId !== undefined && !plan.presets.some(item => item.id === options.presetBindId)
      || options.outfitBindId !== undefined && !plan.outfits.some(item => item.id === options.outfitBindId)) {
    throw new AppError(400, "ROLE_MODULE_IMPORT_BINDING_INVALID", "请选择本次导入中的预设或服饰作为绑定");
  }
  cancelled(signal);
  return plan;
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
  return { role, worldbooks, revision };
}

function cleanupFiles(written: string[]): void {
  for (const file of written) {
    try { fs.rmSync(file, { force: true }); } catch { /* 尽力清理失败的导入文件，保留原错误。 */ }
  }
}

function writeStandaloneGreeting(storage: RoleStorage, roleId: string, windowId: string, now: string): void {
  const role = storage.business.getRole(roleId);
  const greeting = resolveActiveRoleCardProjection({
    displayName: role.displayName, definition: role.definition, ...localDateTimeLabelFromIso(now),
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

  constructor(private readonly deps: RoleTransferHttpServiceDeps) {
    this.roles = new RoleService(deps.appStore, deps.config.dataRoot, deps.roleAccess);
  }

  private withTarget<T>(roleId: string, action: (storage: RoleStorage) => T): T {
    if (this.deps.appStore.isRoleDeletionPending(roleId)) {
      throw new AppError(409, "ROLE_MODULE_IMPORT_TARGET_DELETING", "目标角色正在删除");
    }
    return this.deps.roleAccess.withStore(roleId, action);
  }

  revision(target: RoleModuleImportTarget): string {
    if (target.kind === "new") return "new";
    return this.withTarget(target.roleId, storage => readTarget(storage, target.roleId).revision);
  }

  async preview(
    materials: readonly RoleModuleImportMaterial[], target: RoleModuleImportTarget, options: RoleModuleImportOptions,
    draftBookIndex?: readonly BookIndexItem[],
  ) {
    const plan = await prepare(materials, target, options);
    if (target.kind === "new") {
      const createDefinition = draftDefinition(plan.card, options.createDefinition);
      const { bookConflicts, bookActions } = planBooks([], plan.books, options.bookConflicts);
      return {
        revision: "new", targetDisplayName: createDefinition.displayName, createDefinition,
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
        draftBookIndex ?? current!.worldbooks.books, plan.books, options.bookConflicts, draftBookIndex !== undefined,
      );
      return {
        revision: current?.revision ?? "draft", targetDisplayName: role.displayName, requiresDefinition: false,
        bookConflicts, bookActions, draftBookEdits, draftBookDisabledRules,
      };
    });
  }

  async apply(
    materials: readonly RoleModuleImportMaterial[], target: RoleModuleImportTarget, options: RoleModuleImportOptions,
    expectedRevision: string, signal?: AbortSignal, publicationId?: string, preserveProfile = false,
  ): Promise<{ roleId: string; created: boolean }> {
    const plan = await prepare(materials, target, options, signal);
    cancelled(signal);
    const appDb = this.deps.appStore.db;
    const written: string[] = [];
    const insertedPresets: string[] = [];
    const created = target.kind === "new";
    const roleId = target.kind === "existing" ? target.roleId : randomUUID();
    let reservedDirectory = false;

    const applyMaterials = (storage: RoleStorage, windowId: string) => {
      const now = new Date().toISOString();
      const books = readWorldbooks(storage.business.db, roleId);
      const mergedBooks = planBooks(books.books, plan.books, options.bookConflicts);
      if (mergedBooks.bookConflicts.length) {
        throw new AppError(409, "ROLE_MODULE_IMPORT_BOOK_CHOICE_REQUIRED", "请为每本重名世界书选择处理方式", {
          books: mergedBooks.bookConflicts,
        });
      }
      if (mergedBooks.bookActions.some(({ action }) => action !== "skip")) {
        replaceWorldbooks(storage.business.db, roleId, books.revision, mergedBooks.books);
      }

      // 角色库事务失败时回收同次确认新增的全局模板。
      const presetIds = appDb.transaction(() => new Map(plan.presets.map(material => {
        const preset = saveImportedDialoguePreset(appDb, material.fileName ?? material.id + ".json", material.data, now);
        insertedPresets.push(preset.id);
        return [material.id, preset.id];
      })))();
      const presetId = options.presetBindId && presetIds.get(options.presetBindId);
      if (presetId) {
        new RoleDialoguePresetStore(storage.business.db, roleId).saveConfig({
          presetId, applyTemplateDefaults: true,
        }, appDb, now);
      }

      const outfitIds = new Map(plan.outfits.map(outfit => [outfit.id, writeOutfit(storage, roleId, outfit, now, written)]));
      const portraitId = plan.portrait && writeOutfit(storage, roleId, plan.portrait, now, written);
      const outfitId = options.outfitBindId ? outfitIds.get(options.outfitBindId) : portraitId;
      if (outfitId) {
        const role = storage.business.getRole(roleId);
        storage.business.setState({ roleId, state: { ...role.state, outfitId }, expectedVersion: role.stateVersion });
      }
      if (plan.voice) writeVoice(storage, roleId, plan.voice, now, written);
      for (const experience of plan.experience) writeExperience(storage, roleId, windowId, experience, written, now);
      if (created && (plan.standaloneCard || publicationId && plan.card) && !plan.experience.some(item => item.module === "conversations")) {
        writeStandaloneGreeting(storage, roleId, windowId, now);
      }
      cancelled(signal);
    };

    try {
      if (created) {
        if (expectedRevision !== "new") revisionConflict();
        const draft = draftDefinition(plan.card, options.createDefinition);
        if (!draft.displayName || !draft.profile.trim()) {
          throw new AppError(400, "ROLE_MODULE_IMPORT_DEFINITION_REQUIRED", "请先填写新角色名称和角色定义");
        }
        const roleDir = rolePaths(this.deps.config.dataRoot, roleId).roleDir;
        fs.mkdirSync(path.dirname(roleDir), { recursive: true });
        fs.mkdirSync(roleDir);
        reservedDirectory = true;
        appDb.transaction(() => {
          if (publicationId) this.deps.appStore.setMeta("material.created." + publicationId, roleId);
          return this.roles.createRole({
            displayName: draft.displayName, definition: {
              text: draft.profile, payload: plan.card ? { stageCardSet: plan.card } : {},
            },
          }, {
            roleId, ...(draft.bio === undefined ? {} : { bioText: draft.bio }),
            beforeReady: (storage, role) =>
              storage.business.db.transaction(() => applyMaterials(storage, role.defaultWindowId)).immediate(),
          });
        }).immediate();
      } else {
        this.withTarget(roleId, storage => storage.business.db.transaction(() => {
          const current = readTarget(storage, roleId);
          if (current.revision !== expectedRevision) revisionConflict();
          if (plan.card) {
            const card = plan.card;
            this.roles.updateDefinition(roleId, {
              ...(!preserveProfile && { displayName: card.name, bio: card.bio }), expectedRevision: current.role.definitionRevision,
              definition: {
                text: buildStageCardSummaryText(card), payload: { ...current.role.definition.payload, stageCardSet: card },
              },
            });
          }
          applyMaterials(storage, storage.business.getDefaultWindow(roleId).windowId);
          // 更新和写入凭据在同一角色库提交，主角色异常退出后可核查，避免重复追加书或阶段。
          if (publicationId) storage.business.db.prepare("INSERT INTO material_applications VALUES(?,?)")
            .run(publicationId, new Date().toISOString());
        }).immediate());
      }
    } catch (error) {
      cleanupFiles(written);
      if (reservedDirectory) {
        const target = rolePaths(this.deps.config.dataRoot, roleId).roleDir;
        try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 保留原导入错误。 */ }
      } else if (insertedPresets.length) {
        appDb.transaction(() => {
          const remove = appDb.prepare("DELETE FROM dialogue_presets WHERE preset_id = ?");
          for (const id of insertedPresets) remove.run(id);
        })();
      }
      throw error;
    }
    this.deps.feedEvents.emit("role_state", roleId);
    if (plan.experience.some(item => item.module !== "conversations")) this.deps.feedEvents.emit("memory", roleId);
    return { roleId, created };
  }
}
