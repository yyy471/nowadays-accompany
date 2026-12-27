import type {
  OutfitPictureChoice, RoleModuleImportEntry, RoleModuleImportMaterial, RoleModuleSource, WardrobeChoice,
} from "./import-material.js";
import { discoverMaterials, mayContainCard, wardrobeMaterials } from "./role-outfit-discovery.js";
import { outfitPreview } from "./role-outfit-files.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readPortableBooks, readPortableCard } from "../../domain/portable-materials.js";
import type { BackendConfig } from "../../infra/backend-paths.js";
import { importDialoguePreset } from "../../domain/dialogue-preset.js";
import { AppError } from "../../domain/errors.js";
import {
  buildStageCardSummaryText, STAGE_CARD_BUNDLE_SPEC, type NowadaysStageCardSet,
} from "../../domain/stage-card.js";
import { parseImportedWorldbook, type Worldbook, type WorldbookImportResult } from "../../domain/worldbook.js";
import { inspectAudio, isPcmWav } from "../media/audio-inspect.js";
import { inspectImage } from "../media/image-inspect.js";
import { validateWorldbookImages } from "../../infra/worldbook-images.js";
import { extractSillyTavernJsonFromPng, parseRoleCardFiles, type RoleCardUploadFile } from "../role/role-card-importer.js";
import { type RoleExportModuleKey, ROLE_EXPORT_MODULE_KEYS } from "./role-module-export-catalog.js";
import { MIB } from "./role-module-export-source.js";
import {
  conversationWindowIndexFile, conversationWindowIndexSchema, type ConversationWindowIndex,
  legacyRoleModuleManifestSchema, roleModuleManifestSchema, roleModuleMaterialKey, roleModuleOutfitSchema, roleModuleRecordSchemas,
} from "../../domain/role-module-format.js";
import { INTERNAL_WINDOW_SOURCE } from "../../storage/memory/evidence.js";
import { assertRegularPath, readBoundedFile } from "./role-transfer-files.js";
import { assertRoleTransferDestinationOutsideManagedDirs } from "./role-transfer.js";

export function isModuleSpecificEntry(entry: RoleModuleImportEntry): entry is Extract<RoleModuleImportEntry, RoleExportModuleKey> {
  return entry !== "create" && entry !== "status";
}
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
    format: entries.some(entry => entry.place || entry.visuals?.length) ? "nowadays-worldbook-v2" : "nowadays-worldbook-v1",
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

  constructor(readonly directory: string, private readonly maxTotalBytes = Number.POSITIVE_INFINITY) {}

  bytes(relative: string, maxBytes: number): Buffer {
    if (this.paths.has(relative)) throw invalid("材料清单重复引用同一文件", { file: relative });
    this.paths.add(relative);
    let data: Buffer;
    try {
      data = readBoundedFile(assertRegularPath(this.directory, relative, false), Math.min(maxBytes, this.maxTotalBytes - this.totalBytes));
    } catch (error) {
      if (error instanceof Error && error.message === "ROLE_TRANSFER_PACKAGE_TOO_LARGE") {
        const limit = this.maxTotalBytes - this.totalBytes < maxBytes
          ? `散件累计超过 ${this.maxTotalBytes / MIB} MiB，请缩小所选目录范围`
          : `超过单文件 ${maxBytes >= MIB ? maxBytes / MIB + " MiB" : maxBytes + " 字节"} 上限`;
        throw new AppError(413, "ROLE_MODULE_IMPORT_TOO_LARGE", `${relative} · ${limit}`, { file: relative });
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

  addDigest(digest: string) { this.hash.update(digest); }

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

function conversationMaterial(reader: MaterialReader, records: z.infer<typeof roleModuleRecordSchemas.conversations>) {
  const item = material("conversations", "conversations", `${records.length} 条记录`, records);
  const ids = new Set(records.map(row => row.windowId));
  const file = conversationWindowIndexFile;
  if (!fs.lstatSync(path.join(reader.directory, file), { throwIfNoEntry: false })) {
    // 旧包没有来源信息。单窗仍可接续，多窗不凭记录顺序猜哪个是主窗。
    if (ids.size > 1) item.warnings = ["旧包未标明主对话。各段对话会分别保留在旧记录中，新角色从空白主对话开始。"];
    item.conversationWindows = {
      version: 1, defaultWindowId: ids.size === 1 ? records[0]!.windowId : null,
      windows: Array.from(ids, windowId => ({ windowId, source: "nowadays" })),
    };
    return item;
  }
  // 索引与正文同属对话模块，二者都计入预检摘要。损坏时不能静默按旧包降级。
  const index: ConversationWindowIndex = parseMaterial(conversationWindowIndexSchema, reader.json(file, MIB), file);
  if (index.defaultWindowId !== null) ids.add(index.defaultWindowId);
  for (const row of index.windows) {
    if (row.source === INTERNAL_WINDOW_SOURCE || !ids.delete(row.windowId)) {
      throw invalid("对话窗口来源无效、重复或与记录不符", { file });
    }
  }
  if (ids.size) throw invalid("对话窗口索引不完整", { file });
  item.conversationWindows = index;
  return item;
}

async function readBooks(reader: MaterialReader, ids: readonly string[], metadataOnly: boolean) {
  const { entries, books } = readPortableBooks(reader, ids);
  if (!metadataOnly) await validateWorldbookImages(books);
  return entries.map(({ id, book, data }) => material("worldbooks", id, book.name, data));
}

type DirectorySelection = ReadonlyArray<{ module: RoleExportModuleKey; id: string }>;

/** 标准套装在包内、集合和单套三层共用同一清单。只有发行校验需要立即读回所有原图。 */
async function readOutfit(reader: MaterialReader, id: string, metadataOnly: boolean, prefix: string, strictFiles = false) {
  const file = prefix + "outfit.json";
  try {
    const outfit = parseMaterial(roleModuleOutfitSchema, reader.json(file, MIB), file);
    const item = material("outfits", id, outfit.name, outfit);
    const sprites = outfit.sprites.map(sprite => ({
      relative: prefix + `sprites/${sprite.id}.${sprite.ext}`, name: sprite.name, performance: sprite.performance,
    }));
    const home = { relative: prefix + outfit.home, name: "主页" };
    const reference = outfit.reference ? { relative: prefix + outfit.reference, name: "参考图" } : undefined;
    let prompt: string | undefined;
    if (!metadataOnly && outfit.prompt) {
      const bytes = reader.bytes(prefix + outfit.prompt, 4000);
      prompt = utf8(bytes).replace(/\r\n?/g, "\n").trim();
      if (!prompt || prompt.length > 1000 || prompt.includes("\0")) throw invalid("服装提示词内容无效", { file });
    }
    item.localOutfit = { root: reader.directory, name: outfit.name, description: outfit.description, home, sprites, reference, prompt };
    if (strictFiles) {
      const files = new Map<string, Buffer>();
      for (const picture of [home, ...sprites, ...(reference ? [reference] : [])]) {
        files.set(picture.relative.slice(prefix.length), await reader.picture(picture.relative, picture === reference ? 8 * MIB : 32 * MIB));
      }
      if (outfit.prompt && prompt) files.set(outfit.prompt, Buffer.from(prompt));
      item.files = files;
      delete item.localOutfit;
    }
    return item;
  } catch (error) {
    if (!metadataOnly || !(error instanceof AppError)) throw error;
    return { ...material("outfits", id, file, null), sourceError: error };
  }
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
        if (forStageAppend) {
          const data = reader.json(modules.card, 24 * MIB);
          if ("worldbooks" in record(data)) throw invalid("请把角色卡中的世界书声明为独立模块");
          card = (await parseRoleCardFiles([{ fileName: modules.card, data: Buffer.from(JSON.stringify(data)) }], { forStageAppend })).stageCardSet;
        } else card = readPortableCard(reader, modules.card);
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
            materials.push(await readOutfit(reader, id, metadataOnly, `outfits/${id}/`, strictFiles));
            continue;
          }
          const file = `presets/${id}.json`;
          const data = reader.json(file, MIB);
          const preset = parseMaterialPreset(file, data);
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
        if (key === "conversations") {
          materials.push(conversationMaterial(reader, parseMaterial(roleModuleRecordSchemas.conversations, rawData, file)));
        } else {
          const result = roleModuleRecordSchemas[key].safeParse(rawData);
          if (!result.success) throw invalid("经历记录格式错误，或记录 ID／对话顺序重复", { file });
          materials.push(material(key, key, `${result.data.length} 条记录`, result.data));
        }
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

/** 相对路径只负责定位和区分来源，酒馆预设缺名时始终使用文件名。 */
export function parseMaterialPreset(fileName: string, raw: unknown) {
  return importDialoguePreset(path.posix.basename(fileName), raw);
}

function presetMaterial(fileName: string, raw: unknown, id: string) {
  const preset = parseMaterialPreset(fileName, raw);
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

function looksLikeWorldbook(data: unknown, loose: boolean): boolean {
  const shape = record(data);
  if (!loose && (Array.isArray(shape.entries) || Array.isArray(data) && !data.length)) return true;
  const entries = Array.isArray(data) ? data
    : Array.isArray(shape.entries) ? shape.entries : Object.values(record(shape.entries));
  return shape.format === "nowadays-worldbook-v1" || shape.format === "nowadays-worldbook-v2" ||
    "book" in shape || "books" in shape || "character_book" in shape || "character_book" in record(shape.data) ||
    entries.some(item => typeof record(item).content === "string");
}

function isLegacyTransfer(data: Record<string, unknown>): boolean {
  return data.version === 1 && typeof data.roleId === "string" && "timelineFingerprint" in data && "tables" in data;
}

// 散件和单文件共用判别顺序。显式单选接受最简卡，批量读取时跳过同形的项目配置。
function jsonKind(raw: unknown, loose: boolean) {
  const shape = record(raw);
  if (isLegacyTransfer(shape)) return "transfer";
  if (looksLikeCard(shape, loose)) return "card";
  if (isPreset(shape, loose)) return "presets";
  if (looksLikeWorldbook(raw, loose)) return "worldbooks";
  return undefined;
}

const recordsName = /^records\.json$/i;
const recordsHint = "经历记录须由 manifest.json 声明，请选择所在角色包或单模块包";

async function readStandalone(file: string, entry: RoleModuleImportEntry, maxBytes: number, forStageAppend: boolean): Promise<RoleModuleSource> {
  const extension = path.extname(file).toLowerCase();
  if (![".json", ".png", ".md", ".markdown", ".txt"].includes(extension)) throw invalid("请选择材料目录或受支持的单文件");
  if (entry === "presets" && extension !== ".json") throw invalid("请选择预设 JSON 文件或材料目录");
  const fileName = path.basename(file);
  if (recordsName.test(fileName)) throw invalid(recordsHint);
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
    const kind = jsonKind(raw, false);
    if (kind === "transfer") return { kind: "legacy-transfer", file };
    if (kind === "presets") {
      materials = [presetMaterial(fileName, raw, "preset")];
    } else if (kind === "worldbooks" || (entry === "worldbooks" && kind === "card" && shape.spec !== STAGE_CARD_BUNDLE_SPEC)) {
      materials = [await worldbookMaterial(fileName, raw, "worldbook")];
    } else if (!kind) {
      throw invalid("无法识别此 JSON，请检查角色卡、世界书、预设或材料清单格式", { file: fileName });
    }
  } else if (entry === "worldbooks" && extension === ".png") {
    materials = [await worldbookMaterial(fileName, extractSillyTavernJsonFromPng(data), "worldbook")];
  }
  materials ??= await cardMaterials([{ fileName, data }], fileName, "card", false, forStageAppend);
  const card = materials.find(item => item.module === "card")?.cardPreview?.stageCardSet;
  return { kind: "modules", materials, defaults: {}, digest: reader.digest(), ...(card && { createDefinition: createDefinition(card), stageCardSet: card }) };
}

const LOOSE_EXTENSIONS = new Set([".json", ".png", ".md", ".markdown", ".txt"]);
const audioFile = /\.(?:wav|flac|ogg|mp3)$/i;

function voiceMaterial(reader: MaterialReader, file: string, metadataOnly: boolean) {
  const name = path.basename(file);
  const files = new Map<string, Buffer>();
  if (!metadataOnly) {
    const bytes = reader.bytes(file, 8 * MIB);
    if (inspectAudio(bytes)?.extension !== path.extname(file).toLowerCase()) throw invalid("语音编码与文件扩展名不一致", { file });
    files.set(name, bytes);
  }
  return material("voice", "voice", name, null, files);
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
  choice?: WardrobeChoice, depth = 0,
): Promise<RoleModuleSource> {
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

  const selectedOutfits = selection?.filter(item => item.module === "outfits").map(item => item.id);
  const scan = await discoverMaterials(directory, allow("outfits") && (!selection || !!selectedOutfits?.length), entry === "outfits");
  if (allow("outfits")) {
    const outfitReader = new MaterialReader(directory);
    const used = new Set(scan.wardrobe?.entries.map(item => item.id));
    for (const folder of scan.manifests) {
      const name = path.basename(folder || directory);
      const key = roleModuleMaterialKey.safeParse(name);
      const id = key.success && !used.has(key.data) ? key.data : looseMaterialId("outfit", path.join(directory, folder));
      used.add(id);
      if (!include("outfits", id)) continue;
      materials.push(await readOutfit(outfitReader, id, !selection, folder ? folder + "/" : ""));
    }
    if (scan.wardrobe) materials.push(...wardrobeMaterials(directory, scan.wardrobe, scan.paths, scan.manifests, selectedOutfits, choice));
    reader.addDigest(outfitReader.digest());
  }
  if (allow("voice") && include("voice", "voice")) {
    const voices = scan.documents.filter(file => /^(?:voice\/)?reference\.(?:wav|flac|ogg|mp3)$/i.test(file));
    if (voices.length === 1) materials.push(voiceMaterial(reader, voices[0]!, !selection));
    if (voices.length > 1) throw invalid("目录含多份参考音频，请单独选择一份");
  }
  const onlyMedia = selection?.every(item => item.module === "outfits" || item.module === "voice");
  let undeclaredRecords = false;
  for (const file of onlyMedia ? [] : scan.documents) {
    if (!LOOSE_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const extension = path.extname(file).toLowerCase();
    const fileName = path.posix.basename(file);
    if (recordsName.test(fileName)) { undeclaredRecords = true; continue; }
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
      const kind = jsonKind(raw, true);
      if (kind === "card") {
        if (allow("card")) await addCard([{ fileName, data: bytes }], file, looseMaterialId("card", file));
        else if (entry === "worldbooks") {
          if (shape.spec === STAGE_CARD_BUNDLE_SPEC) {
            const items = await cardMaterials([{ fileName, data: bytes }], file, looseMaterialId("card", file), true);
            materials.push(...items.filter(item => item.module === "worldbooks"));
          } else if ("character_book" in shape || "character_book" in record(shape.data)) await addBook(file, raw);
        }
      } else if (kind === "presets") {
        const id = looseMaterialId("preset", file);
        if (allow("presets") && include("presets", id)) materials.push(presetMaterial(file, raw, id));
      } else if (kind === "worldbooks" && allow("worldbooks")) await addBook(file, raw);
      continue;
    }
    if (extension === ".png") {
      if (!allow("card") && entry !== "worldbooks") continue;
      if (!mayContainCard(directory, file)) continue;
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
  if (scan.packages.length && !materials.length && !scan.manifests.length && !scan.wardrobe) {
    if (scan.packages.length !== 1) {
      throw invalid(`目录包含多个角色来源，请选择一个角色子目录（${scan.packages.slice(0, 4).join("、")}）`);
    }
    if (depth >= 2) throw invalid("目录嵌套较深，请直接选择角色目录");
    const child = assertRegularPath(directory, scan.packages[0]!, true);
    return fs.existsSync(path.join(child, "manifest.json"))
      ? readDirectory(child, maxBytes, false, entry, selection, forStageAppend)
      : readLooseDirectory(child, entry, maxBytes, selection, forStageAppend, choice, depth + 1);
  }
  if (!materials.length && undeclaredRecords) throw invalid(recordsHint);
  const cards = materials.filter(item => item.module === "card");
  const card = cards.length === 1 ? cards[0]?.cardPreview?.stageCardSet : undefined;
  return {
    kind: "modules", materials, defaults: {}, digest: reader.digest(), loose: true,
    ...(entry === "outfits" && scan.wardrobe && !scan.manifests.length && { wardrobe: scan.wardrobe }),
    ...(card && { createDefinition: createDefinition(card), stageCardSet: card }),
  };
}
/** 脚本与应用共用格式校验。脚本模式另外报告未声明的文件。 */
export function readRoleModuleDirectoryForValidation(directory: string) {
  return readDirectory(directory, MAX_SOURCE_BYTES, true);
}

export async function readRoleModuleImportSource(
  config: BackendConfig, source: string, entry: RoleModuleImportEntry, maxBytes = MAX_SOURCE_BYTES,
  selection?: DirectorySelection, forStageAppend = false, choice?: WardrobeChoice,
): Promise<RoleModuleSource> {
  try {
    const requested = path.resolve(source);
    const stat = fs.lstatSync(requested);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw invalid("材料路径不安全");
    const resolved = fs.realpathSync(requested);
    assertRoleTransferDestinationOutsideManagedDirs(config, resolved);
    if (!stat.isDirectory()) {
      const name = path.basename(resolved);
      if (name === "manifest.json") return await readDirectory(path.dirname(resolved), maxBytes, false, entry, selection, forStageAppend);
      if (name === "outfit.json") return await readLooseDirectory(path.dirname(resolved), entry, maxBytes, selection, forStageAppend, choice);
      if (audioFile.test(name) && !isModuleSpecificEntry(entry)) {
        const reader = new MaterialReader(path.dirname(resolved));
        const voice = voiceMaterial(reader, name, !selection);
        return { kind: "modules", materials: [voice], defaults: {}, digest: reader.digest() };
      }
      if (entry === "outfits") throw invalid("请选择 outfit.json、manifest.json 或服饰目录");
      return await readStandalone(resolved, entry, maxBytes, forStageAppend);
    }
    const manifest = fs.readdirSync(resolved).some(name => name.toLowerCase() === "manifest.json");
    return manifest
      ? await readDirectory(resolved, maxBytes, false, entry, selection, forStageAppend)
      : await readLooseDirectory(resolved, entry, maxBytes, selection, forStageAppend, choice);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof Error && error.message === "ROLE_TRANSFER_PACKAGE_IN_MANAGED_DIRECTORY") {
      throw invalid("请在应用数据目录之外选择导入材料");
    }
    throw invalid("材料路径不安全、无法读取或内容格式不受支持");
  }
}

/** 详情按需读取，只返回阅读用字段。目录路径、内部标识和原始图片不传给界面。 */
export async function previewMaterial(item: RoleModuleImportMaterial, picture?: OutfitPictureChoice) {
  if (item.sourceError) throw item.sourceError;
  if (item.module === "voice") {
    const bytes = item.files.get(item.label);
    const audio = bytes && inspectAudio(bytes);
    if (!bytes || !audio) throw invalid("无法读取参考音频");
    return { name: item.label, sections: [], audio: { type: audio.mediaType, data: bytes.toString("base64"), size: bytes.length } };
  }
  if (item.module === "memory" || item.module === "diaries" || item.module === "conversations") {
    const rows = item.data as Record<string, unknown>[];
    let first = "", last = "";
    for (const row of rows) {
      const day = String(row.date ?? row.createdAt).slice(0, 10);
      if (!first || day < first) first = day;
      if (last < day) last = day;
    }
    return {
      name: item.module === "memory" ? "记忆" : item.module === "diaries" ? "日记" : "对话记录",
      total: rows.length, description: first === last ? first : `${first} 至 ${last}`,
      sections: rows.slice(0, 3).map(row => ({
        title: item.module === "conversations"
          ? `${row.channel === "phone" ? "手机" : "现场"} · ${row.sender === "user" ? "用户" : "角色"}`
          : String(row.title ?? row.date),
        content: String(row.content ?? row.summary).slice(0, 300),
      })),
    };
  }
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
    const preset = parseMaterialPreset(item.fileName ?? item.id + ".json", item.data);
    return {
      name: preset.name, description: preset.description,
      sections: preset.items.map(({ title, text, enabled, channelScope }) => ({
        title, enabled, content: text, channelScope: channelScope ?? "scene",
      })),
    };
  }
  if (item.module === "outfits") {
    if (item.localOutfit) return outfitPreview(item.localOutfit, picture);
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
