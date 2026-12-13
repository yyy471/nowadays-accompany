import { createHash } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { readOutfitPicture } from "./role-outfit-staging.js";
import type { ImportOperation } from "./role-import-progress.js";
import type { SpritePerformance } from "../../domain/appearance.js";
import { AppError } from "../../domain/errors.js";
import { MAX_SCENE_REFERENCE_BYTES } from "../../storage/media/scene-reference.js";
import { inspectImage } from "../media/image-inspect.js";
import type { ImportOutfit, ImportPicture } from "./role-module-import-media.js";
import type { RoleModuleImportMaterial } from "./role-module-import-source.js";
import { assertRegularPath, readBoundedFile } from "./role-transfer-files.js";

const MIB = 1024 * 1024;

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

export function outfitSummary(outfit: LocalOutfit) {
  let bytes = 0;
  for (const image of [outfit.home, ...outfit.sprites, outfit.reference]) {
    if (!image) continue;
    try {
      bytes += image.size ?? fs.statSync(assertRegularPath(outfit.root, image.relative, false)).size;
    } catch {
      return { issue: `图片缺失或无法读取：${image.relative}`, defaultSelected: false };
    }
  }
  return { bytes, sprites: outfit.sprites.length };
}

export function localFile(root: string, file: string, limit: number) {
  try {
    return readBoundedFile(assertRegularPath(root, file, false), limit);
  } catch (error) {
    if (error instanceof Error && error.message === "ROLE_TRANSFER_PACKAGE_TOO_LARGE") {
      throw new AppError(413, "ROLE_MODULE_IMPORT_TOO_LARGE",
        `${file} 超过单文件 ${limit >= MIB ? limit / MIB + " MiB" : limit + " 字节"} 上限`, { file });
    }
    throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SOURCE", `材料缺失或无法安全读取：${file}`, { file });
  }
}

function stale(): never {
  throw new AppError(409, "ROLE_MODULE_IMPORT_PREFLIGHT_STALE", "服饰文件已变化，请重新预检");
}

const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

async function checkPicture(task: ImportOperation, outfit: LocalOutfit, picture: LocalPicture, limit = 32 * MIB): Promise<ImportPicture> {
  const { relative, name, performance } = picture;
  const { bytes, digest } = await readOutfitPicture(outfit.root, relative, limit, task);
  const info = await inspectImage(bytes, relative).catch(error => {
    if (error instanceof AppError) throw new AppError(400, error.code, `${relative} · ${error.message}`, { file: relative });
    throw error;
  });
  const suffix = path.extname(relative);
  const extension = outfit.legacy ? suffix.toLowerCase().replace(/^\.jpeg$/, ".jpg") : suffix;
  if (info.extension !== extension) {
    throw new AppError(400, "ROLE_MODULE_IMPORT_MEDIA_INVALID", `图片编码与扩展名不一致：${relative}`, { file: relative });
  }
  return {
    fileName: path.posix.basename(relative), displayName: name, info, ...(performance && { performance }),
    local: { root: outfit.root, relative, digest, size: bytes.length },
  };
}

export type CheckedOutfits = Map<string, { definition: string; value: ImportOutfit }>;

/** 预检逐张解码。确认复验摘要并复用校验过的媒体信息，不再解码全套。 */
export async function checkSelectedOutfits(items: RoleModuleImportMaterial[], task: ImportOperation, previous?: CheckedOutfits) {
  const total = items.reduce((sum, { localOutfit: o }) => sum + (o ? Number(!!o.home) + o.sprites.length + Number(!!o.reference) : 0), 0);
  let done = 0;
  const check = async (outfit: LocalOutfit, pic: LocalPicture, limit?: number) => {
    task.update({ phase: "checking", done, total, file: pic.relative });
    const result = await checkPicture(task, outfit, pic, limit);
    task.check();
    done++;
    return result;
  };
  const checked: CheckedOutfits = new Map();
  for (const item of items) {
    const source = item.localOutfit;
    if (!source) continue;
    const definition = sha(JSON.stringify(source));
    if (previous) {
      const saved = previous.get(item.id);
      if (!saved || saved.definition !== definition) stale();
      item.preparedOutfit = saved.value;
      continue;
    }
    const value: ImportOutfit = {
      id: item.id, name: source.name, description: source.description?.trim() || null,
      home: source.home ? await check(source, source.home) : null, sprites: [],
      ...(source.prompt && { prompt: source.prompt }),
    };
    for (const sprite of source.sprites) value.sprites.push(await check(source, sprite));
    if (source.reference) value.reference = await check(source, source.reference, MAX_SCENE_REFERENCE_BYTES);
    item.preparedOutfit = value;
    checked.set(item.id, { definition, value });
  }
  if (previous && items.filter(item => item.localOutfit).length !== previous.size) stale();
  return checked;
}

export type OutfitPictureChoice = number | "reference";

export async function outfitPreview(outfit: LocalOutfit, choice?: OutfitPictureChoice) {
  const { default: sharp } = await import("sharp");
  const home = choice === "reference" ? outfit.reference : choice === undefined ? outfit.home ?? outfit.sprites[0] : outfit.sprites[choice];
  if (!home && choice !== undefined) throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SELECTION", "图片不存在，请重新选择");
  let image: string | undefined;
  if (home) {
    const data = localFile(outfit.root, home.relative, choice === "reference" ? MAX_SCENE_REFERENCE_BYTES : 32 * MIB);
    const thumbnail = await sharp(data).resize(480, 540, { fit: "inside", withoutEnlargement: true })
      .webp().toBuffer().catch(() => {
        throw new AppError(400, "IMAGE_DECODE_FAILED", `无法预览图片：${home.relative}`, { file: home.relative });
      });
    image = "data:image/webp;base64," + thumbnail.toString("base64");
  }
  return {
    name: outfit.name, description: outfit.description, image, prompt: outfit.prompt,
    hasHome: Boolean(outfit.home), hasReference: Boolean(outfit.reference),
    sections: outfit.sprites.map(({ name, performance }, index) => ({
      title: name, content: performance?.voice ?? "", motion: performance?.motion, index,
    })),
  };
}
