import type { ImportedDialoguePreset } from "../../domain/dialogue-preset.js";
import { AppError } from "../../domain/errors.js";
import { parseNowadaysStageCardSet, type NowadaysStageCardSet } from "../../domain/stage-card.js";
import { parseImportedWorldbook, worldbooksSchema, type Worldbook } from "../../domain/worldbook.js";
import { validateWorldbookImages } from "../media/worldbook-images.js";
import type { RoleExportModuleKey } from "./role-module-export-catalog.js";
import { prepareExperience, type PreparedExperience } from "./role-module-import-experience.js";
import { prepareCardPortrait, prepareOutfit, prepareVoice, type ImportOutfit, type ImportVoice } from "./role-module-import-media.js";
import { parseMaterialPreset, type RoleModuleImportMaterial } from "./role-module-import-source.js";

export type RoleModuleImportTarget = { kind: "new" } | { kind: "existing"; roleId: string };
export type BookChoice = "replace" | "rename" | "skip";
export type BookIndexItem = Pick<Worldbook, "id" | "name">;
export interface BookImport {
  id: string;
  book: Worldbook;
  disabledRules: NonNullable<RoleModuleImportMaterial["bookDisabledRules"]>;
}
export interface RoleModuleImportOptions {
  createDefinition?: { displayName: string; bio?: string | undefined; profile?: string | undefined } | undefined;
  bookConflicts?: Record<string, BookChoice> | undefined;
  presetBindId?: string | undefined;
  outfitBindId?: string | undefined;
  wardrobe?: import("./role-outfit-discovery.js").WardrobeChoice | undefined;
  batchId?: string | undefined;
}

/** 由入口决定的动作，和可以从文件或 HTTP 读取的选项分开。 */
export type CardImportPolicy = {
  kind: "direct";
  expectedRevision?: number | undefined;
  displayName?: string | undefined;
  bio?: string | undefined;
  portraitName?: string | undefined;
};
export type ImportCommit = CardImportPolicy | {
  kind: "publication" | "modules";
  previewId: string;
  expires: number;
  revision: string;
  preserveProfile?: boolean | undefined;
};
interface PreparedCard {
  card: NowadaysStageCardSet;
  standaloneCard: boolean;
  portrait: Awaited<ReturnType<typeof prepareCardPortrait>>;
}
type PresetImport = { id: string; preset: ImportedDialoguePreset };
type MaterialMap = {
  card: PreparedCard;
  worldbooks: BookImport;
  presets: PresetImport;
  outfits: ImportOutfit;
  voice: ImportVoice;
} & { [K in PreparedExperience["module"]]: PreparedExperience };

type PreviewItem = Pick<RoleModuleImportMaterial, "module" | "id" | "label" | "warnings">;
export interface ImportPlan extends Partial<PreparedCard> {
  books: BookImport[];
  presets: PresetImport[];
  outfits: ImportOutfit[];
  voice?: ImportVoice;
  experience: PreparedExperience[];
  items: PreviewItem[];
}

interface ImportContext {
  target: RoleModuleImportTarget;
  direct?: CardImportPolicy | undefined;
}
type ImportHandler<K extends RoleExportModuleKey> = {
  normalize(item: RoleModuleImportMaterial, context: ImportContext): MaterialMap[K] | Promise<MaterialMap[K]>;
  plan(value: MaterialMap[K], plan: ImportPlan): void;
  describe?(value: MaterialMap[K]): string;
};

function experienceHandler(module: PreparedExperience["module"]) {
  return {
    normalize(item: RoleModuleImportMaterial, { target }: ImportContext) {
      if (target.kind === "existing") {
        throw new AppError(400, "ROLE_MODULE_IMPORT_EXPERIENCE_TARGET", "经历模块可随新角色创建，已有角色的完整续接请用迁移预检");
      }
      return prepareExperience(item, module);
    },
    plan: (value: PreparedExperience, plan: ImportPlan) => plan.experience.push(value),
  };
}

const handlers: { [K in RoleExportModuleKey]: ImportHandler<K> } = {
  card: {
    async normalize(item, { target, direct }) {
      const card = parseNowadaysStageCardSet(item.data);
      const portrait = target.kind === "new" || direct ? await prepareCardPortrait(item, direct?.portraitName) : undefined;
      return { card, standaloneCard: Boolean(direct) || item.fileName !== undefined, portrait };
    },
    plan(value, plan) {
      if (plan.card) throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SELECTION", "每次只能选择一张角色卡");
      Object.assign(plan, value);
    },
  },
  worldbooks: {
    async normalize(item, { direct }) {
      // 旧整卡接口接收含本地条目标识的已编辑书。作者文件按交换格式重新分配本地标识。
      const raw = direct ? item.data : parseImportedWorldbook({ fileName: item.id + ".json", data: item.data }).book;
      const parsed = worldbooksSchema.safeParse([raw]);
      if (!parsed.success) {
        throw new AppError(400, "ROLE_MODULE_IMPORT_BOOK_INVALID", "世界书无有效条目或超出配图上限", { id: item.id });
      }
      await validateWorldbookImages(parsed.data);
      return { id: item.id, book: parsed.data[0]!, disabledRules: item.bookDisabledRules ?? [] };
    },
    plan: (value, plan) => plan.books.push(value),
  },
  presets: {
    normalize: item => ({ id: item.id, preset: parseMaterialPreset(item.fileName ?? item.id + ".json", item.data) }),
    plan: (value, plan) => plan.presets.push(value),
    describe: value => value.preset.name,
  },
  outfits: {
    normalize: prepareOutfit,
    plan: (value, plan) => plan.outfits.push(value),
    describe: value => value.name,
  },
  voice: {
    normalize: prepareVoice,
    plan: (value, plan) => { plan.voice = value; },
  },
  memory: experienceHandler("memory"),
  conversations: experienceHandler("conversations"),
  diaries: experienceHandler("diaries"),
};

async function contribute<K extends RoleExportModuleKey>(
  handler: ImportHandler<K>, item: RoleModuleImportMaterial, context: ImportContext, plan: ImportPlan,
) {
  const value = await handler.normalize(item, context);
  handler.plan(value, plan);
  const { module, id, label, warnings } = item;
  plan.items.push({ module, id, label: handler.describe?.(value) ?? label, ...(warnings?.length && { warnings }) });
}

/** 只处理已选择的材料，按清单顺序折入同一计划。整个阶段不获取写租约或落盘。 */
export async function prepareImport(
  materials: readonly RoleModuleImportMaterial[], target: RoleModuleImportTarget, options: RoleModuleImportOptions,
  direct?: CardImportPolicy,
): Promise<ImportPlan> {
  const plan: ImportPlan = { books: [], presets: [], outfits: [], experience: [], items: [] };
  for (const item of materials) {
    if (item.sourceError) throw item.sourceError;
    await contribute(handlers[item.module], item, { target, direct }, plan);
  }
  if (options.presetBindId !== undefined && !plan.presets.some(item => item.id === options.presetBindId)
      || options.outfitBindId !== undefined && !plan.outfits.some(item => item.id === options.outfitBindId)) {
    throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SELECTION", "要绑定的材料必须在本次选择中");
  }
  return plan;
}
