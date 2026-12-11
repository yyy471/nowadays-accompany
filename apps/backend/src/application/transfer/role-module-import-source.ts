import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { BackendConfig } from "../../bootstrap/config.js";
import { importDialoguePreset } from "../../domain/dialogue-preset.js";
import { AppError } from "../../domain/errors.js";
import {
  buildStageCardSummaryText, parseNowadaysStageCardSet, STAGE_CARD_BUNDLE_SPEC, type NowadaysStageCardSet,
} from "../../domain/stage-card.js";
import { parseImportedWorldbook, worldbooksSchema, type Worldbook, type WorldbookImportResult } from "../../domain/worldbook.js";
import { inspectAudio, isPcmWav } from "../media/audio-inspect.js";
import { inspectImage } from "../media/image-inspect.js";
import { validateWorldbookImages } from "../media/worldbook-images.js";
import { extractSillyTavernJsonFromPng, parseRoleCardFiles, type RoleCardParsePreview, type RoleCardUploadFile } from "../role/role-card-importer.js";
import { type RoleExportModuleKey, ROLE_EXPORT_MODULE_KEYS } from "./role-module-export-catalog.js";
import { MIB } from "./role-module-export-source.js";
import {
  legacyRoleModuleManifestSchema, roleModuleManifestSchema, roleModuleMaterialKey, roleModuleOutfitSchema, roleModuleRecordSchemas,
} from "./role-module-import-format.js";
import { assertRegularPath, readBoundedFile } from "./role-transfer-files.js";
import { assertRoleTransferDestinationOutsideManagedDirs } from "./role-transfer.js";

export type RoleModuleImportEntry = "create" | "status" | "worldbooks" | "presets" | "card" | "outfits";
export function isModuleSpecificEntry(entry: RoleModuleImportEntry): entry is Extract<RoleModuleImportEntry, RoleExportModuleKey> {
  return entry !== "create" && entry !== "status";
}
export type RoleModuleImportMaterial = {
  module: RoleExportModuleKey;
  id: string;
  label: string;
  data: unknown;
  files: ReadonlyMap<string, Buffer>;
  fileName?: string;
  warnings?: string[];
  bookDisabledRules?: { entryIndex: number; reasons: string[] }[];
  cardPreview?: RoleCardParsePreview;
  parentCardId?: string;
  sourceError?: AppError;
};
type RoleModuleSource = {
  kind: "modules";
  materials: RoleModuleImportMaterial[];
  digest: string;
  defaults: Partial<Record<RoleExportModuleKey, string>>;
  work?: { id: string; revision: number };
  createDefinition?: { displayName: string; bio?: string; profile: string };
  stageCardSet?: NowadaysStageCardSet;
  loose?: boolean;
} | { kind: "legacy-transfer"; file: string };

const MAX_SOURCE_BYTES = 256 * MIB;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function invalid(message: string, details?: unknown): AppError {
  return new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SOURCE", message, details);
}

export function createDefinition(card: NowadaysStageCardSet) {
  return {
    displayName: card.name,
    ...(card.bio === undefined ? {} : { bio: card.bio }),
    profile: buildStageCardSummaryText(card),
  };
}

function authorBookData({ name, enabled, entries }: Worldbook) {
  return {
    format: entries.some(entry => entry.place) ? "nowadays-worldbook-v2" : "nowadays-worldbook-v1",
    book: { name, enabled, entries: entries.map(({ id: _id, ...entry }) => entry) },
  };
}

function bookWarnings(result: WorldbookImportResult): string[] {
  return [
    ...result.skippedDetails.map(({ title, reason }) => `跳过「${title}」 · ${reason}`),
    ...result.adjustedDetails.map(({ title, reason }) => `调整「${title}」 · ${reason}`),
    ...result.disabledByRuleDetails.map(({ title, reasons }) => `停用「${title}」 · ${reasons.join("、")}`),
  ];
}

function utf8(data: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

/** 读取只接收固定路径及经清单校验的键；摘要覆盖来源清单和每份被读材料的原始字节。 */
class MaterialReader {
  private readonly hash = createHash("sha256");
  private readonly paths = new Set<string>();
  private totalBytes = 0;

  constructor(private readonly directory: string, private readonly maxTotalBytes = Number.POSITIVE_INFINITY) {}

  bytes(relative: string, maxBytes: number): Buffer {
    if (this.paths.has(relative)) throw invalid("材料清单重复引用同一文件", { file: relative });
    this.paths.add(relative);
    let data: Buffer;
    try {
      data = readBoundedFile(assertRegularPath(this.directory, relative, false), Math.min(maxBytes, this.maxTotalBytes - this.totalBytes));
    } catch (error) {
      if (error instanceof Error && error.message === "ROLE_TRANSFER_PACKAGE_TOO_LARGE") {
        throw new AppError(413, "ROLE_MODULE_IMPORT_TOO_LARGE", "材料文件体积超限", { file: relative });
      }
      throw invalid("材料文件缺失、路径不安全或无法读取", { file: relative });
    }
    this.totalBytes += data.length;
    this.hash.update(JSON.stringify([relative, data.length])).update(data);
    return data;
  }

  json(relative: string, maxBytes: number): unknown {
    const bytes = this.bytes(relative, maxBytes);
    try {
      return JSON.parse(utf8(bytes));
    } catch {
      throw invalid("材料文件不是有效的 UTF-8 JSON", { file: relative });
    }
  }

  async picture(relative: string, maxBytes: number) {
    const bytes = this.bytes(relative, maxBytes);
    const image = await inspectImage(bytes, relative);
    if (path.extname(relative) !== image.extension) throw invalid("图片编码与扩展名不一致", { file: relative });
    return bytes;
  }

  digest(): string {
    return this.hash.digest("hex");
  }

  assertAllFilesDeclared(directory = "", depth = 0): void {
    if (depth > 3) throw invalid("材料目录超出约定层级", { directory });
    for (const entry of fs.readdirSync(path.join(this.directory, directory), { withFileTypes: true })) {
      const file = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) this.assertAllFilesDeclared(file, depth + 1);
      else if (!entry.isFile() || !this.paths.has(file)) throw invalid("目录含未声明的文件", { file });
    }
  }
}

function parseMaterial<T>(schema: z.ZodType<T>, data: unknown, file: string): T {
  const result = schema.safeParse(data);
  if (!result.success) throw invalid("材料格式错误", {
    file, issues: result.error.issues.slice(0, 10).map(({ path, message }) => ({ path, message })),
  });
  return result.data;
}

function material(module: RoleExportModuleKey, id: string, label: string, data: unknown,
  files: ReadonlyMap<string, Buffer> = new Map()): RoleModuleImportMaterial {
  return { module, id, label, data, files };
}

async function readBooks(reader: MaterialReader, ids: readonly string[], metadataOnly: boolean) {
  const books: Worldbook[] = [];
  const items: RoleModuleImportMaterial[] = [];
  for (const id of ids) {
    const file = `worldbooks/${id}.json`;
    const data = record(reader.json(file, 10 * MIB));
    const source = record(data.book);
    if (!Array.isArray(source.entries) || "id" in source || source.entries.some(entry => "id" in record(entry))) {
      throw invalid("世界书材料须声明条目且不能包含运行时 ID", { file });
    }
    const entries = source.entries.map((entry, index) => ({ ...record(entry), id: String(index) }));
    const [book] = parseMaterial(worldbooksSchema, [{ ...source, id, entries }], file);
    const expected = entries.some(entry => "place" in entry) ? "nowadays-worldbook-v2" : "nowadays-worldbook-v1";
    if (data.format !== expected || Object.keys(data).length !== 2) throw invalid("世界书材料版本不匹配", { file });
    const parsed = parseImportedWorldbook({ fileName: file, data });
    if (!parsed.book || parsed.skippedDetails.length || parsed.adjustedDetails.length ||
        parsed.disabledByRuleCount || parsed.importedCount !== book!.entries.length) {
      throw invalid("世界书材料存在无法原样导入的条目", { file });
    }
    books.push(book!);
    items.push(material("worldbooks", id, book!.name, data));
  }
  parseMaterial(worldbooksSchema, books, "worldbooks");
  if (!metadataOnly) await validateWorldbookImages(books);
  return items;
}

async function readOutfit(reader: MaterialReader, id: string, metadataOnly: boolean, prefix = `outfits/${id}/`) {
  const file = prefix + "outfit.json";
  const outfit = parseMaterial(roleModuleOutfitSchema, reader.json(file, MIB), file);
  if (metadataOnly) return material("outfits", id, outfit.name, outfit);
  const files = new Map<string, Buffer>();
  files.set(outfit.home, await reader.picture(prefix + outfit.home, 32 * MIB));
  if (outfit.reference) files.set(outfit.reference, await reader.picture(prefix + outfit.reference, 8 * MIB));
  for (const sprite of outfit.sprites) {
    const name = `sprites/${sprite.id}.${sprite.ext}`;
    files.set(name, await reader.picture(prefix + name, 32 * MIB));
  }
  if (outfit.prompt) {
    const bytes = reader.bytes(prefix + outfit.prompt, MIB);
    const prompt = utf8(bytes).trim();
    if (!prompt || prompt.length > 1000 || prompt.includes("\0")) throw invalid("服装提示词内容无效", { file });
    files.set(outfit.prompt, bytes);
  }
  return material("outfits", id, outfit.name, outfit, files);
}

type DirectorySelection = ReadonlyArray<{ module: RoleExportModuleKey; id: string }>;

/** 独立服装目录与材料包复用同一套清单和图片校验。 */
async function readLooseOutfits(directory: string, selection?: DirectorySelection): Promise<RoleModuleSource> {
  const reader = new MaterialReader(directory);
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const id = roleModuleMaterialKey.safeParse(path.basename(directory));
  const materialId = id.success ? id.data : "outfit";
  const include = entries.some(entry => entry.name === "outfit.json") &&
    (!selection || selection.some(item => item.module === "outfits" && item.id === materialId));
  const materials = include ? [await readOutfit(reader, materialId, !selection, "")] : [];
  if (include && selection) reader.assertAllFilesDeclared();
  return { kind: "modules", materials, digest: reader.digest(), defaults: {} };
}

async function readDirectory(
  directory: string, maxBytes: number, strictFiles: boolean,
  entry?: RoleModuleImportEntry, selection?: DirectorySelection, forStageAppend = false,
): Promise<RoleModuleSource> {
  const reader = new MaterialReader(directory);
  const raw = record(reader.json("manifest.json", MIB));
  const legacy = raw.spec === "nowadays.files/v1"
    ? parseMaterial(legacyRoleModuleManifestSchema, raw, "manifest.json") : undefined;
  if (legacy?.mode === "transfer") {
    const file = assertRegularPath(directory, legacy.snapshot, false);
    if (strictFiles) {
      reader.bytes(legacy.snapshot, maxBytes);
      reader.assertAllFilesDeclared();
    }
    return { kind: "legacy-transfer", file };
  }
  const manifest = legacy ?? parseMaterial(roleModuleManifestSchema, raw, "manifest.json");
  const modules = "modules" in manifest ? manifest.modules : {
    card: manifest.card,
    worldbooks: manifest.worldbooks,
    presets: { items: manifest.presets, default: manifest.defaultPreset },
    outfits: { items: manifest.outfits, default: manifest.defaultOutfit },
    voice: manifest.voice,
    memory: undefined, conversations: undefined, diaries: undefined,
  };
  const materials: RoleModuleImportMaterial[] = [];
  const defaults: Partial<Record<RoleExportModuleKey, string>> = {};
  const metadataOnly = !strictFiles && selection === undefined;
  const chosen = selection && new Set(selection.map(({ module, id }) => `${module}:${id}`));
  const include = (module: RoleExportModuleKey, id: string) => !chosen || chosen.has(`${module}:${id}`);
  let card: NowadaysStageCardSet | undefined;
  for (const key of ROLE_EXPORT_MODULE_KEYS) {
    if (entry && isModuleSpecificEntry(entry) && key !== entry &&
        !(entry === "card" && key === "worldbooks" && selection && !forStageAppend)) continue;
    switch (key) {
      case "card": {
        if (!modules.card || !include(key, key)) break;
        const data = reader.json(modules.card, 24 * MIB);
        if ("worldbooks" in record(data)) throw invalid("请把角色卡中的世界书声明为独立模块");
        card = forStageAppend
          ? (await parseRoleCardFiles([{ fileName: modules.card, data: Buffer.from(JSON.stringify(data)) }], { forStageAppend })).stageCardSet
          : parseNowadaysStageCardSet(data);
        materials.push(material(key, key, card.name, card));
        break;
      }
      case "worldbooks":
        if (modules.worldbooks) materials.push(...await readBooks(reader, modules.worldbooks.filter(id => entry === "card" || include(key, id)), metadataOnly));
        break;
      case "presets":
      case "outfits": {
        const catalog = modules[key];
        if (!catalog) break;
        if (catalog.default !== undefined) {
          if (!catalog.items.includes(catalog.default)) throw invalid("默认材料不在清单中", { module: key });
          defaults[key] = catalog.default;
        }
        for (const id of catalog.items.filter(id => include(key, id))) {
          if (key === "outfits") {
            materials.push(await readOutfit(reader, id, metadataOnly));
            continue;
          }
          const file = `presets/${id}.json`;
          const data = reader.json(file, MIB);
          const preset = importDialoguePreset(file, data);
          if (record(data).version !== 2 || preset.sourceKind !== "native_json") throw invalid("预设材料格式不受支持", { file });
          materials.push(material(key, id, preset.name, data));
        }
        break;
      }
      case "voice": {
        const file = modules.voice;
        if (!file || !include(key, key)) break;
        const bytes = metadataOnly ? undefined : reader.bytes(file, 8 * MIB);
        if (bytes && (legacy ? !isPcmWav(bytes) : inspectAudio(bytes)?.extension !== path.extname(file))) {
          throw invalid("语音编码与材料格式不一致", { file });
        }
        const name = path.basename(file);
        materials.push(material(key, key, name, null, bytes ? new Map([[name, bytes]]) : undefined));
        break;
      }
      case "memory":
      case "conversations":
      case "diaries": {
        const file = modules[key];
        if (!file || !include(key, key)) break;
        if (metadataOnly) {
          materials.push(material(key, key, path.basename(file), null));
          break;
        }
        const rawData = reader.json(file, MAX_SOURCE_BYTES);
        const result = roleModuleRecordSchemas[key].safeParse(rawData);
        if (!result.success) throw invalid("经历记录格式错误，或记录 ID／对话顺序重复", { file });
        materials.push(material(key, key, `${result.data.length} 条记录`, result.data));
        break;
      }
    }
  }
  if (strictFiles) reader.assertAllFilesDeclared();
  return {
    kind: "modules", materials, defaults, digest: reader.digest(),
    work: { id: manifest.id, revision: manifest.revision },
    ...(card && { createDefinition: createDefinition(card), stageCardSet: card }),
  };
}

function looksLikeCard(data: Record<string, unknown>, loose = false) {
  const nested = record(data.data);
  return data.spec === STAGE_CARD_BUNDLE_SPEC || data.spec === "chara_card_v2" || data.spec === "chara_card_v3" ||
    [data, nested].some(shape => "name" in shape &&
      ((!loose && "description" in shape) ||
       ["personality", "scenario", "first_mes", "character_book", "mes_example"].some(key => key in shape)));
}

function looseMaterialId(module: string, source: string) {
  return `${module}-${createHash("sha256").update(source).digest("hex").slice(0, 20)}`;
}

function presetMaterial(fileName: string, raw: unknown, id: string) {
  const preset = importDialoguePreset(path.posix.basename(fileName), raw);
  return {
    ...material("presets", id, preset.name, raw), fileName,
    warnings: [
      ...preset.skippedDetails.map(({ title, reason }) => `跳过「${title}」 · ${reason}`),
      ...(preset.warnings ?? []).map(({ title, reason }) => `「${title}」 · ${reason}`),
    ],
  };
}

async function worldbookMaterial(fileName: string, data: unknown, id: string) {
  const parsed = parseImportedWorldbook({ fileName: path.posix.basename(fileName), data });
  const warnings = bookWarnings(parsed);
  if (!parsed.book) throw invalid("文件没有可导入的世界书条目", { file: fileName, warnings });
  await validateWorldbookImages([parsed.book]);
  return {
    ...material("worldbooks", id, parsed.book.name, authorBookData(parsed.book)), fileName, warnings,
    bookDisabledRules: bookDisabledRules(parsed.book, parsed),
  };
}

function bookDisabledRules(book: Worldbook, parsed: WorldbookImportResult | null) {
  const reasonsById = new Map(parsed?.disabledByRuleDetails.map(({ entryId, reasons }) => [entryId, reasons]));
  return book.entries.flatMap(({ id }, entryIndex) => {
    const reasons = reasonsById.get(id);
    return reasons ? [{ entryIndex, reasons }] : [];
  });
}

async function cardMaterials(files: RoleCardUploadFile[], fileName: string, id: string, loose: boolean, forStageAppend = false) {
  const parsed = await parseRoleCardFiles(files, { forStageAppend });
  const card = parsed.stageCardSet;
  await validateWorldbookImages(parsed.worldbooks);
  const label = loose && fileName !== card.name ? `${card.name} · ${fileName}` : card.name;
  return [
    {
      ...material("card", id, label, card, parsed.portrait ? new Map([["portrait.png", files[0]!.data]]) : undefined),
      fileName, cardPreview: parsed,
      warnings: [
        ...parsed.warnings,
        ...(!parsed.worldbooks.length && parsed.worldbookPreview ? bookWarnings(parsed.worldbookPreview) : []),
      ],
    },
    ...parsed.worldbooks.map((book, index) => ({
      ...material("worldbooks", loose ? `book-${id}-${index + 1}` : `embedded-${index + 1}`,
        loose ? `${book.name} · ${fileName}` : book.name, authorBookData(book)),
      parentCardId: id,
      warnings: parsed.worldbookPreview ? bookWarnings(parsed.worldbookPreview) : [],
      bookDisabledRules: bookDisabledRules(book, parsed.worldbookPreview),
    })),
  ];
}

function isPreset(data: Record<string, unknown>, loose = false): boolean {
  return (Array.isArray(data.prompts) && (!loose || data.prompts.some(prompt => typeof record(prompt).identifier === "string"))) ||
    ((data.version === 1 || data.version === 2) && Array.isArray(data.items) &&
      (!loose || data.items.some(item => typeof record(item).id === "string")));
}

function looksLikeWorldbook(data: unknown): boolean {
  const shape = record(data);
  const entries = Array.isArray(data) ? data
    : Array.isArray(shape.entries) ? shape.entries : Object.values(record(shape.entries));
  return shape.format === "nowadays-worldbook-v1" || shape.format === "nowadays-worldbook-v2" ||
    "book" in shape || "books" in shape ||
    entries.some(item => typeof record(item).content === "string");
}

function isLegacyTransfer(data: Record<string, unknown>): boolean {
  return data.version === 1 && typeof data.roleId === "string" && "timelineFingerprint" in data && "tables" in data;
}

async function readStandalone(file: string, entry: RoleModuleImportEntry, maxBytes: number, forStageAppend: boolean): Promise<RoleModuleSource> {
  const extension = path.extname(file).toLowerCase();
  if (![".json", ".png", ".md", ".markdown", ".txt"].includes(extension)) throw invalid("请选择材料目录或受支持的单文件");
  if (entry === "presets" && extension !== ".json") throw invalid("请选择预设 JSON 文件或材料目录");
  const fileName = path.basename(file);
  const reader = new MaterialReader(path.dirname(file));
  const data = reader.bytes(fileName, extension === ".json" ? maxBytes : 32 * MIB);
  let materials: RoleModuleImportMaterial[] | undefined;
  if (extension === ".json") {
    let raw: unknown;
    try {
      raw = JSON.parse(utf8(data));
    } catch {
      throw invalid("材料文件不是有效的 UTF-8 JSON");
    }
    const shape = record(raw);
    if (isLegacyTransfer(shape)) return { kind: "legacy-transfer", file };
    if (entry === "presets" || ((entry === "status" || entry === "create") && isPreset(shape))) {
      materials = [presetMaterial(fileName, raw, "preset")];
    } else if ((entry !== "card" && !looksLikeCard(shape)) || (entry === "worldbooks" && shape.spec !== STAGE_CARD_BUNDLE_SPEC)) {
      materials = [await worldbookMaterial(fileName, raw, "worldbook")];
    }
  } else if (entry === "worldbooks" && extension === ".png") {
    materials = [await worldbookMaterial(fileName, extractSillyTavernJsonFromPng(data), "worldbook")];
  }
  materials ??= await cardMaterials([{ fileName, data }], fileName, "card", false, forStageAppend);
  const card = materials.find(item => item.module === "card")?.cardPreview?.stageCardSet;
  return { kind: "modules", materials, defaults: {}, digest: reader.digest(), ...(card && { createDefinition: createDefinition(card), stageCardSet: card }) };
}

const LOOSE_EXTENSIONS = new Set([".json", ".png", ".md", ".markdown", ".txt"]);
const LOOSE_MAX_ENTRIES = 4096;

function looseFiles(directory: string) {
  let visited = 0;
  function list(root: string, depth: number): string[] {
    const entries = fs.readdirSync(path.join(directory, root), { withFileTypes: true });
    visited += entries.length;
    if (visited > LOOSE_MAX_ENTRIES) throw invalid("目录包含过多文件，请选择更具体的材料目录");
    return entries.flatMap(entry => {
      const relative = path.posix.join(root, entry.name);
      if (entry.isDirectory() && depth === 0 && !entry.name.startsWith(".")) return list(relative, depth + 1);
      return !entry.isDirectory() && LOOSE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) ? [relative] : [];
    });
  }
  return list("", 0).sort();
}

/** 普通文档仅在明确标记为角色阶段时进入批量识别。 */
function markdownStageIdentity(text: string, fileName: string) {
  const firstTitle = /^\s{0,3}#\s+(.+)$/mu.exec(text)?.[1]?.trim() ?? "";
  const explicit = /^(?:角色指令集[：:]\s*)?(.+?)\s*[—–-]{2,}\s*(?:阶段|stage\b|phase\b)/iu.exec(firstTitle)?.[1];
  if (explicit) return explicit.replace(/\s*\([A-Za-z\s.-]+\)\s*/gu, " ").trim();
  if (/^---\s*\r?\n(?:(?!^---\s*$)[\s\S])*?^stageId\s*:/mu.test(text) ||
      (/^(?:stage|phase|阶段)[_-]?\d+(?:[_-][^.]+)?\.(?:md|markdown|txt)$/iu.test(fileName) &&
       /^(?:阶段|stage\b|phase\b)/iu.test(firstTitle))) return "";
  return undefined;
}

async function readLooseDirectory(
  directory: string, entry: RoleModuleImportEntry, maxBytes: number, selection?: DirectorySelection, forStageAppend = false,
): Promise<RoleModuleSource> {
  if (entry === "outfits") return readLooseOutfits(directory, selection);
  const reader = new MaterialReader(directory, maxBytes);
  const materials: RoleModuleImportMaterial[] = [];
  const markdown = new Map<string, { files: RoleCardUploadFile[]; label: string }>();
  const include = (module: RoleExportModuleKey, id: string) =>
    !selection || selection.some(item => item.module === module && item.id === id);
  const allow = (module: RoleExportModuleKey) => !isModuleSpecificEntry(entry) || entry === module;
  async function addCard(files: RoleCardUploadFile[], label: string, id: string, group = false) {
    const wantsBooks = !isModuleSpecificEntry(entry) || entry === "card";
    const selectedBook = selection?.some(item => item.module === "worldbooks" && item.id.startsWith(`book-${id}-`));
    if (!include("card", id) && !selectedBook) return;
    try {
      const items = await cardMaterials(files, label, id, true, forStageAppend);
      materials.push(...(wantsBooks ? items : items.filter(item => item.module === "card")));
    } catch (error) {
      // 同级的另一份阶段卡即使有冲突，仍可继续选择其他角色。
      if (!group || !(error instanceof AppError)) throw error;
      materials.push({ ...material("card", id, label, null), sourceError: error });
    }
  }
  async function addBook(file: string, data: unknown) {
    const id = looseMaterialId("book", file);
    if (!include("worldbooks", id)) return;
    try {
      materials.push(await worldbookMaterial(file, data, id));
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "WORLDBOOK_IMPORT_UNRECOGNIZED") throw error;
    }
  }

  for (const file of looseFiles(directory)) {
    const extension = path.extname(file).toLowerCase();
    const fileName = path.posix.basename(file);
    if (extension === ".json") {
      const bytes = reader.bytes(file, Math.min(24 * MIB, maxBytes));
      let raw: unknown;
      try {
        raw = JSON.parse(utf8(bytes));
      } catch {
        // 普通目录中非材料的文件无需符合导入格式。
        continue;
      }
      const shape = record(raw);
      if (looksLikeCard(shape, true)) {
        if (allow("card")) await addCard([{ fileName, data: bytes }], file, looseMaterialId("card", file));
        else if (entry === "worldbooks") {
          if (shape.spec === STAGE_CARD_BUNDLE_SPEC) {
            const items = await cardMaterials([{ fileName, data: bytes }], file, looseMaterialId("card", file), true);
            materials.push(...items.filter(item => item.module === "worldbooks"));
          } else if ("character_book" in shape || "character_book" in record(shape.data)) await addBook(file, raw);
        }
      } else if (isPreset(shape, true)) {
        const id = looseMaterialId("preset", file);
        if (allow("presets") && include("presets", id)) materials.push(presetMaterial(file, raw, id));
      } else if (!isLegacyTransfer(shape) && allow("worldbooks") && looksLikeWorldbook(raw)) await addBook(file, raw);
      continue;
    }
    if (extension === ".png") {
      if (!allow("card") && entry !== "worldbooks") continue;
      const data = reader.bytes(file, 32 * MIB);
      let raw: Record<string, unknown>;
      try {
        raw = extractSillyTavernJsonFromPng(data);
      } catch (error) {
        if (error instanceof AppError && (error.code === "ROLE_CARD_PNG_NO_METADATA" || error.code === "ROLE_CARD_PNG_INVALID")) continue;
        throw error;
      }
      if (entry === "worldbooks") {
        if ("character_book" in raw || "character_book" in record(raw.data)) await addBook(file, raw);
      } else await addCard([{ fileName, data }], file, looseMaterialId("card", file));
      continue;
    }
    if (!allow("card")) continue;
    const data = reader.bytes(file, 32 * MIB);
    let text: string;
    try { text = utf8(data); } catch { continue; }
    const identity = markdownStageIdentity(text, fileName);
    if (identity === undefined) continue;
    const parent = path.posix.dirname(file);
    const key = JSON.stringify([parent, identity]);
    const label = parent === "." ? identity || path.basename(directory) : identity ? `${identity} · ${parent}` : parent;
    const group = markdown.get(key) ?? { files: [], label };
    group.files.push({ fileName, data });
    markdown.set(key, group);
  }
  for (const [key, group] of markdown) {
    await addCard(group.files, group.label, looseMaterialId("card", key), true);
  }
  const cards = materials.filter(item => item.module === "card");
  const card = cards.length === 1 ? cards[0]?.cardPreview?.stageCardSet : undefined;
  return {
    kind: "modules", materials, defaults: {}, digest: reader.digest(), loose: true,
    ...(card && { createDefinition: createDefinition(card), stageCardSet: card }),
  };
}
/** 脚本与应用共用格式校验。脚本模式另外报告未声明的文件。 */
export function readRoleModuleDirectoryForValidation(directory: string) {
  return readDirectory(directory, MAX_SOURCE_BYTES, true);
}

export async function readRoleModuleImportSource(
  config: BackendConfig, source: string, entry: RoleModuleImportEntry, maxBytes = MAX_SOURCE_BYTES,
  selection?: DirectorySelection, forStageAppend = false,
): Promise<RoleModuleSource> {
  try {
    const requested = path.resolve(source);
    const stat = fs.lstatSync(requested);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw invalid("材料路径不安全");
    const resolved = fs.realpathSync(requested);
    assertRoleTransferDestinationOutsideManagedDirs(config, resolved);
    if (!stat.isDirectory()) return await readStandalone(resolved, entry, maxBytes, forStageAppend);
    const manifest = fs.readdirSync(resolved).some(name => name.toLowerCase() === "manifest.json");
    return manifest
      ? await readDirectory(resolved, maxBytes, false, entry, selection, forStageAppend)
      : await readLooseDirectory(resolved, entry, maxBytes, selection, forStageAppend);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof Error && error.message === "ROLE_TRANSFER_PACKAGE_IN_MANAGED_DIRECTORY") {
      throw invalid("请在应用数据目录之外选择导入材料");
    }
    throw invalid("材料路径不安全、无法读取或内容格式不受支持");
  }
}

/** 详情按需读取，只返回阅读用字段。目录路径、内部标识和原始图片不传给界面。 */
export async function previewMaterial(item: RoleModuleImportMaterial) {
  if (item.sourceError) throw item.sourceError;
  if (item.module === "worldbooks") {
    const { book } = parseImportedWorldbook({ data: item.data });
    if (!book) throw invalid("没有可预览的世界书条目");
    return {
      name: book.name, enabled: book.enabled,
      sections: book.entries.map(({ title, enabled, content, keywords, visibility }) => ({
        title, enabled, content, keywords, visibility,
      })),
    };
  }
  if (item.module === "presets") {
    const preset = importDialoguePreset(path.basename(item.fileName ?? "preset.json"), item.data);
    return {
      name: preset.name, description: preset.description,
      sections: preset.items.map(({ title, text, enabled, channelScope }) => ({
        title, enabled, content: text, channelScope: channelScope ?? "scene",
      })),
    };
  }
  if (item.module === "outfits") {
    const outfit = roleModuleOutfitSchema.parse(item.data);
    const home = item.files.get(outfit.home);
    if (!home) throw invalid("服装缺少主页立绘");
    const { default: sharp } = await import("sharp");
    const thumbnail = await sharp(home).resize(480, 540, { fit: "inside", withoutEnlargement: true }).webp().toBuffer();
    return {
      name: outfit.name, description: outfit.description, image: "data:image/webp;base64," + thumbnail.toString("base64"),
      sections: outfit.sprites.map(({ name }) => ({ title: name, content: "" })),
    };
  }
  throw invalid("不支持预览此类材料");
}

export async function previewRoleModuleCard(config: BackendConfig, source: string, id: string, maxBytes = MAX_SOURCE_BYTES, forStageAppend = false) {
  const data = await readRoleModuleImportSource(config, source, "card", maxBytes, [{ module: "card", id }], forStageAppend);
  const selected = data.kind === "modules" ? data.materials.find(item => item.module === "card" && item.id === id) : undefined;
  if (selected?.sourceError) throw selected.sourceError;
  if (!selected || data.kind !== "modules") throw invalid("来源中没有选中的角色卡");
  if (selected.cardPreview) return selected.cardPreview;
  // 标准包由清单显式关联角色卡与世界书，散文件仅带角色卡自己的内嵌书。
  const preview = await parseRoleCardFiles([{ fileName: "card.json", data: Buffer.from(JSON.stringify(selected.data)) }], { forStageAppend });
  return {
    ...preview,
    worldbooks: data.materials.filter(item => item.module === "worldbooks")
      .flatMap(item => {
        const { book } = parseImportedWorldbook({ data: item.data });
        return book ? [book] : [];
      }),
  };
}
