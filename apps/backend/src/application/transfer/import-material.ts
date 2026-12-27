import type { InspectedImage, SpritePerformance } from "../../domain/appearance.js";
import type { AppearanceScanResult } from "../../domain/appearance-import.js";
import type { AppError } from "../../domain/errors.js";
import type { NowadaysStageCardSet } from "../../domain/stage-card.js";
import type { RoleCardParsePreview } from "../../domain/stage-card-markdown.js";
import type { Worldbook } from "../../domain/worldbook.js";
import type { ConversationWindowIndex } from "../../domain/role-module-format.js";
import type { RoleExportModuleKey } from "./role-module-export-catalog.js";

// 材料含本地路径、原始文件和加载函数。HTTP 仅返回预览投影。
export type RoleModuleImportEntry = "create" | "status" | "worldbooks" | "presets" | "card" | "outfits";

export type RoleModuleImportMaterial = {
  module: RoleExportModuleKey;
  id: string;
  label: string;
  data: unknown;
  files: ReadonlyMap<string, Buffer>;
  fileName?: string;
  warnings?: string[];
  conversationWindows?: ConversationWindowIndex;
  bookDisabledRules?: { entryIndex: number; reasons: string[] }[];
  cardPreview?: RoleCardParsePreview;
  parentCardId?: string;
  sourceError?: AppError;
  needsConfirmation?: boolean;
  localOutfit?: LocalOutfit;
  preparedOutfit?: ImportOutfit;
};
export type RoleModuleSource = {
  kind: "modules";
  materials: RoleModuleImportMaterial[];
  digest: string;
  defaults: Partial<Record<RoleExportModuleKey, string>>;
  work?: { id: string; revision: number };
  createDefinition?: { displayName: string; bio?: string; profile: string };
  stageCardSet?: NowadaysStageCardSet;
  loose?: boolean;
  wardrobe?: AppearanceScanResult;
} | { kind: "legacy-transfer"; file: string };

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
  wardrobe?: WardrobeChoice | undefined;
  batchId?: string | undefined;
}

export interface WardrobeChoice {
  name?: string | undefined;
  mergeIds: string[];
  homeKey?: string | undefined;
}

export type OutfitPictureChoice = number | "reference";

export interface LocalPicture {
  relative: string;
  name: string;
  size?: number;
  performance?: SpritePerformance | undefined;
}

/** 只在后端存放相对定位信息。预览凭据不保留整套图片或解码后的像素。 */
export interface LocalOutfit {
  root: string;
  name: string;
  description?: string | undefined;
  home?: LocalPicture | undefined;
  sprites: LocalPicture[];
  reference?: LocalPicture | undefined;
  prompt?: string | undefined;
  legacy?: boolean;
}

export type CheckedFile = { root: string; relative: string; digest: string; size: number };

export type ImportPicture = { info: InspectedImage; displayName: string; fileName: string; performance?: SpritePerformance;
  load?: () => Buffer; local?: CheckedFile; staged?: string };
export type ImportVoice = { data: Buffer; fileName: string; extension: string; mediaType: string };
export interface ImportOutfit {
  id: string;
  name: string;
  description: string | null;
  home: ImportPicture | null;
  sprites: ImportPicture[];
  reference?: ImportPicture;
  prompt?: string;
}

export type CheckedOutfits = Map<string, { definition: string; value: ImportOutfit }>;
