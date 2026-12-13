import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  applyOutfitImportMetadata, mergeOutfitEntries, readOutfitPrompt, scanAppearanceFolder,
  type AppearanceFile, type AppearanceImportFileEntry, type AppearanceScanResult,
} from "../../domain/appearance-import.js";
import { AppError } from "../../domain/errors.js";
import type { RoleModuleImportMaterial } from "./role-module-import-source.js";
import { localFile, type LocalPicture } from "./role-outfit-files.js";
import { assertRegularPath } from "./role-transfer-files.js";

export interface WardrobeChoice {
  name?: string | undefined;
  mergeIds: string[];
  homeKey?: string | undefined;
}

const image = /\.(?:png|jpe?g|webp)$/i;
const sourceGroup = /^(?:standees|expressions|outfits)$/;
const identifier = (value: string) => "outfit-" + createHash("sha256").update(value).digest("hex").slice(0, 24);
const order = (a: string, b: string) => a.localeCompare(b, "zh-Hans-CN", { numeric: true });

function invalid(message: string): never {
  throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SOURCE", message);
}

/** 散件目录中的普通 PNG 不占角色卡读取预算。只跳读块头，命中后由角色卡解析器做完整校验。 */
export function mayContainCard(root: string, relative: string): boolean {
  const fd = fs.openSync(assertRegularPath(root, relative, false), "r");
  try {
    const { size } = fs.fstatSync(fd);
    const header = Buffer.alloc(80);
    if (fs.readSync(fd, header, 0, 8, 0) !== 8 || header.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
    let offset = 8;
    for (let chunk = 0; offset + 12 <= size; chunk++) {
      if (chunk >= 4096) return true; // 极多小块交由有界的正式解析器处理。
      if (fs.readSync(fd, header, 0, 8, offset) !== 8) return false;
      const length = header.readUInt32BE();
      const kind = header.toString("latin1", 4, 8);
      if (kind === "IEND" || offset + length + 12 > size) return false;
      if (kind === "tEXt" || kind === "zTXt" || kind === "iTXt") {
        const count = fs.readSync(fd, header, 0, Math.min(length, header.length), offset + 8);
        if (/^\s*(chara|ccv3)\s*\0/i.test(header.toString("latin1", 0, count))) return true;
      }
      offset += 12 + length;
    }
    return false;
  } finally { fs.closeSync(fd); }
}

/** 一次性确定子目录的归属。已被清单或图库认领的资源绝不再按散卡、书或预设读取。 */
export async function discoverMaterials(root: string, readOutfits: boolean, onlyOutfits: boolean) {
  const documents: string[] = [];
  const packages: string[] = [];
  const manifests: string[] = [];
  const paths = new Map<string, string>();
  const input: AppearanceImportFileEntry[] = [];
  const base = path.basename(root);
  let candidates = 0;

  async function list(relative: string) {
    const directory = relative ? assertRegularPath(root, relative, true) : root;
    const result: fs.Dirent[] = [];
    const handle = await fs.promises.opendir(directory, { bufferSize: 128 });
    for await (const entry of handle) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory() && !entry.isFile()) continue;
      if (entry.isFile() && !/\.(json|png|webp|jpe?g|md|markdown|txt|wav|ogg|flac|mp3)$/i.test(entry.name)) continue;
      if (++candidates > 100_000) invalid("候选材料与子目录超过 100000 项，请选择其中一个模块目录");
      result.push(entry);
    }
    return result.sort((a, b) => order(a.name, b.name));
  }

  function add(relative: string, virtual: string) {
    const key = identifier(relative);
    paths.set(key, relative);
    const file: AppearanceFile = { name: path.posix.basename(relative), key, size: fs.lstatSync(path.join(root, relative)).size };
    if (!image.test(relative)) {
      file.arrayBuffer = async () => Uint8Array.from(localFile(root, relative, 4096)).buffer;
    }
    input.push({ relativePath: "source/" + virtual, file });
  }

  async function part(directory: string, kind: string, id: string, files: fs.Dirent[], modern: boolean) {
    const rel = (name: string) => path.posix.join(directory, name);
    if (files.some(item => item.name === "outfit.json")) {
      manifests.push(directory);
      return;
    }
    for (const item of files) {
      const virtual = kind + "/" + id + "/" + item.name;
      if (item.isFile()) {
        if (kind !== "outfits" ? image.test(item.name) :
          /^(import\.json|prompt\.txt)$/.test(item.name) || (!modern && /^home\./i.test(item.name) && image.test(item.name))) {
          add(rel(item.name), virtual);
        }
      } else if (kind !== "outfits" || (!modern && item.name === "sprites")) {
        for (const child of await list(rel(item.name))) {
          if (child.isFile() && image.test(child.name)) add(rel(item.name + "/" + child.name), virtual + "/" + child.name);
        }
      }
    }
  }

  async function group(folder: string, name: string, files: fs.Dirent[], modern: boolean) {
    if (!readOutfits) return;
    for (const entry of files) {
      if (!entry.isDirectory()) continue;
      const directory = path.posix.join(folder, entry.name);
      await part(directory, name, entry.name, await list(directory), modern);
    }
  }

  const files = await list("");
  const parent = path.basename(path.dirname(root));
  const modern = files.some(item => item.isDirectory() && /^(standees|expressions)$/.test(item.name));
  if (files.some(item => item.name === "outfit.json")) {
    manifests.push("");
  } else if (sourceGroup.test(base)) {
    await group("", base, files, false);
  } else if (sourceGroup.test(parent) || (files.some(f => f.name === "sprites" && f.isDirectory()) &&
    files.some(f => /^home\./i.test(f.name) && image.test(f.name)))) {
    if (readOutfits) await part("", sourceGroup.test(parent) ? parent : "outfits", base, files, false);
  } else {
    for (const item of files) {
      const name = item.name;
      if (item.isFile()) {
        if (!onlyOutfits) documents.push(name);
        continue;
      }
      if (sourceGroup.test(name)) {
        if (readOutfits) await group(name, name, await list(name), modern);
        continue;
      }
      const children = await list(name);
      if (children.some(f => f.name === "manifest.json")) {
        packages.push(name);
      } else if (children.some(f => f.name === "outfit.json")) {
        manifests.push(name);
      } else if (children.some(f => f.isDirectory() && sourceGroup.test(f.name))) {
        packages.push(name);
      } else if (!onlyOutfits) {
        for (const child of children) {
          if (child.isFile()) documents.push(name + "/" + child.name);
        }
      }
    }
  }
  if (!readOutfits || !input.length) return { documents, packages, manifests, paths };
  const wardrobe = await applyOutfitImportMetadata(scanAppearanceFolder(input), new Map());
  wardrobe.root = base;
  const ids = new Map(wardrobe.entries.map(entry => [entry.id, identifier(entry.id)]));
  for (const entry of wardrobe.entries) {
    entry.id = ids.get(entry.id)!;
    delete entry.importFile;
    for (const file of entry.promptFiles ?? []) {
      file.prompt = await readOutfitPrompt(file);
      delete file.arrayBuffer;
    }
  }
  wardrobe.suggestedMerges = Object.fromEntries(Object.entries(wardrobe.suggestedMerges)
    .map(([from, to]) => [ids.get(from)!, ids.get(to)!]));
  return { documents, packages, manifests, wardrobe, paths };
}

/** 来源键只能在刚刚枚举过的清单中解析，前端不能指定本机资源路径。 */
export function wardrobeMaterials(root: string, scan: AppearanceScanResult, paths: Map<string, string>,
  manifests: string[], selected?: string[], choice?: WardrobeChoice): RoleModuleImportMaterial[] {
  const id = selected?.[0];
  const merges = choice && id ? Object.fromEntries(choice.mergeIds.map(from => [from, id])) : scan.suggestedMerges;
  if (choice && (!id || selected?.length !== 1 || new Set([id, ...choice.mergeIds]).size !== choice.mergeIds.length + 1 ||
    ![id, ...choice.mergeIds].every(key => scan.entries.some(entry => entry.id === key)))) {
    invalid("服饰归并来源已变化，请重新选择");
  }
  const entries = mergeOutfitEntries(scan.entries, merges);
  const declared = new Set(manifests.map(folder => identifier(path.posix.basename(folder))));
  function picture(file: AppearanceFile): LocalPicture {
    const relative = paths.get(file.key!);
    if (!relative) invalid("图片来源已变化，请重新选择");
    return { relative, name: path.parse(file.name).name.trim() || "立绘", size: file.size };
  }
  return entries.filter(entry => !selected || selected.includes(entry.id)).map(entry => {
    const home = choice?.homeKey ? entry.homeCandidates.find(f => f.key === choice.homeKey) : entry.home;
    if (choice?.homeKey && !home) invalid("主页立绘候选已变化，请重新选择");
    const prompts = new Set((entry.promptFiles ?? []).map(file => file.prompt));
    const prompt = prompts.size === 1 ? [...prompts][0] : undefined;
    const name = (choice?.name ?? entry.name).trim();
    if (selected && (!name || name.length > 100)) invalid("服饰名须为 1 至 100 个字符，请在衣柜预览中改名");
    const overlap = [entry.id, ...(entry.mergedFrom ?? [])].some(key => declared.has(key));
    const warnings = [];
    if (prompts.size && !prompt) warnings.push("提示词无效或相互冲突，已跳过提示词");
    if (!home) warnings.push("缺少主页图，可导入后补齐");
    return {
      module: "outfits", id: entry.id, label: overlap ? name + "（同名旧素材，需单独选择）" : name,
      needsConfirmation: overlap, data: null, files: new Map(), warnings,
      localOutfit: {
        root, legacy: true, name, ...(prompt && { prompt }),
        home: home ? picture(home) : undefined, sprites: entry.sprites.map(picture),
      },
    };
  });
}
