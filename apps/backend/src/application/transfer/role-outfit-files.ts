import { createHash } from "node:crypto";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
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

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// 单独创建读取函数，避免闭包引用校验时的图片缓冲区。确认时重新检查路径和原始字节。
function checkedReader(root: string, file: string, limit: number, digest: string) {
  return () => {
    const data = localFile(root, file, limit);
    if (sha(data) !== digest) stale();
    return data;
  };
}

async function checkPicture(outfit: LocalOutfit, picture: LocalPicture, limit = 32 * MIB): Promise<ImportPicture> {
  const { relative, name, performance } = picture;
  const bytes = localFile(outfit.root, relative, limit);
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
    load: checkedReader(outfit.root, relative, limit, sha(bytes)),
  };
}

export type CheckedOutfits = Map<string, { definition: string; value: ImportOutfit }>;

/** 预检逐张解码。确认复验摘要并复用校验过的媒体信息，不再解码全套。 */
export async function checkSelectedOutfits(items: RoleModuleImportMaterial[], previous?: CheckedOutfits) {
  const checked: CheckedOutfits = new Map();
  for (const item of items) {
    const source = item.localOutfit;
    if (!source) continue;
    const definition = sha(JSON.stringify(source));
    if (previous) {
      const saved = previous.get(item.id);
      if (!saved || saved.definition !== definition) stale();
      const { home, sprites, reference } = saved.value;
      for (const picture of [home, ...sprites, reference]) {
        if (!picture) continue;
        picture.load();
        await setImmediate();
      }
      item.preparedOutfit = saved.value;
      continue;
    }
    const value: ImportOutfit = {
      id: item.id, name: source.name, description: source.description?.trim() || null,
      home: source.home ? await checkPicture(source, source.home) : null, sprites: [],
      ...(source.prompt && { prompt: source.prompt }),
    };
    for (const sprite of source.sprites) value.sprites.push(await checkPicture(source, sprite));
    if (source.reference) value.reference = await checkPicture(source, source.reference, MAX_SCENE_REFERENCE_BYTES);
    item.preparedOutfit = value;
    checked.set(item.id, { definition, value });
  }
  if (previous && items.filter(item => item.localOutfit).length !== previous.size) stale();
  return checked;
}

export async function outfitPreview(outfit: LocalOutfit) {
  const { default: sharp } = await import("sharp");
  const home = outfit.home ?? outfit.sprites[0];
  let image: string | undefined;
  if (home) {
    const data = localFile(outfit.root, home.relative, 32 * MIB);
    const thumbnail = await sharp(data).resize(480, 540, { fit: "inside", withoutEnlargement: true })
      .webp().toBuffer().catch(() => {
        throw new AppError(400, "IMAGE_DECODE_FAILED", `无法预览图片：${home.relative}`, { file: home.relative });
      });
    image = "data:image/webp;base64," + thumbnail.toString("base64");
  }
  return {
    name: outfit.name, description: outfit.description, image,
    sections: outfit.sprites.map(({ name }) => ({ title: name, content: "" })),
  };
}
