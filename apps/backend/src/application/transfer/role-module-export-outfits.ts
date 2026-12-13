import type { OutfitRecord, SpritePerformance } from "../../domain/appearance.js";
import { AppError } from "../../domain/errors.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { MAX_SCENE_REFERENCE_BYTES } from "../../storage/media/scene-reference.js";
import { SceneImageSettingsStore } from "../../storage/media/scene-image-settings-store.js";
import { detectImageFormat, inspectImage } from "../media/image-inspect.js";
import {
  emptyModule, exportJson, materialKey, readManagedMaterial,
  type CapturedModule, type ExportModuleContent, type ModuleSource,
} from "./role-module-export-source.js";

const MAX_OUTFIT_IMAGE_BYTES = 32 * 1024 * 1024;
type Picture = { data: Buffer; ext: "png" | "jpg" | "webp" };
type Sprite = Picture & { id: string; name: string; performance?: SpritePerformance };

interface Candidate {
  outfitId: string;
  key: string;
  name: string;
  description: string | null;
  home: Picture;
  sprites: Sprite[];
  prompt: string | undefined;
  reference: Picture | null;
}

function capturePicture(roleDir: string, relativePath: string, maxBytes: number): Picture | null {
  const data = readManagedMaterial(roleDir, relativePath, "appearance", maxBytes);
  const format = data && detectImageFormat(data);
  if (!data || !format) return null;
  return { data, ext: format.format === "jpeg" ? "jpg" : format.format };
}

function captureOutfit(
  roleDir: string,
  outfit: OutfitRecord,
  rawPrompt: string | undefined,
  referencePath: string | undefined,
): Candidate | null {
  if (!outfit.home || !outfit.name.trim() || outfit.name.length > 100 || (outfit.description?.length ?? 0) > 500) return null;
  const home = capturePicture(roleDir, outfit.home.relativePath, MAX_OUTFIT_IMAGE_BYTES);
  if (!home) return null;
  const sprites: Sprite[] = [];
  for (const asset of outfit.sprites) {
    const image = capturePicture(roleDir, asset.relativePath, MAX_OUTFIT_IMAGE_BYTES);
    if (!image || !asset.displayName.trim() || asset.displayName.length > 100) return null;
    sprites.push({
      ...image, id: materialKey(asset.assetId, "sprite"), name: asset.displayName,
      ...(asset.performance && { performance: asset.performance }),
    });
  }
  // 提示词与生图参考是独立的可选字段，失效时可省略。
  const prompt = rawPrompt?.trim() && rawPrompt.length <= 1000 && !rawPrompt.includes("\0")
    ? rawPrompt.replace(/\r\n?/g, "\n") : undefined;
  return {
    outfitId: outfit.outfitId, key: materialKey(outfit.outfitId, "outfit"), name: outfit.name,
    description: outfit.description, home, sprites, prompt,
    reference: referencePath ? capturePicture(roleDir, referencePath, MAX_SCENE_REFERENCE_BYTES) : null,
  };
}

async function validPicture(picture: Picture, file: string): Promise<boolean> {
  try {
    await inspectImage(picture.data, file);
    return true;
  } catch (error) {
    if (!(error instanceof AppError) || !["IMAGE_FORMAT_UNSUPPORTED", "IMAGE_DECODE_FAILED"].includes(error.code)) throw error;
    return false;
  }
}

async function validateOutfit(outfit: Candidate | null): Promise<Candidate | null> {
  if (!outfit || !await validPicture(outfit.home, `home.${outfit.home.ext}`)) return null;
  for (const sprite of outfit.sprites) {
    if (!await validPicture(sprite, `${sprite.id}.${sprite.ext}`)) return null;
  }
  if (outfit.reference && !await validPicture(outfit.reference, `reference.${outfit.reference.ext}`)) {
    return { ...outfit, reference: null };
  }
  return outfit;
}

function outfitFiles(outfit: Candidate): ExportModuleContent["files"] {
  const dir = `outfits/${outfit.key}/`;
  const home = `home.${outfit.home.ext}`;
  const files: ExportModuleContent["files"] = [[dir + home, outfit.home.data]];
  for (const { data, id, ext } of outfit.sprites) files.push([`${dir}sprites/${id}.${ext}`, data]);
  const prompt = outfit.prompt ? "prompt.txt" : undefined;
  if (outfit.prompt && prompt) files.push([dir + prompt, outfit.prompt]);
  const reference = outfit.reference ? `reference.${outfit.reference.ext}` : undefined;
  if (outfit.reference && reference) files.push([dir + reference, outfit.reference.data]);
  files.push([dir + "outfit.json", exportJson({
    name: outfit.name, description: outfit.description ?? undefined, home,
    sprites: outfit.sprites.map(({ id, name, ext, performance }) => ({ id, name, ext, performance })), prompt, reference,
  })]);
  return files;
}

export function captureModuleOutfits({ db, roleId, roleDir }: ModuleSource): CapturedModule {
  const active = db.prepare("SELECT json_extract(state_json, '$.outfitId') AS id FROM roles WHERE role_id = ?")
    .get(roleId) as { id: string | null };
  const outfits = new AppearanceStore(db, roleId).listOutfits();
  const prompts = new SceneImageSettingsStore(db, roleId).listOutfitPrompts();
  const rows = db.prepare("SELECT outfit_id, asset_id, relative_path FROM role_scene_references WHERE role_id = ?")
    .all(roleId) as { outfit_id: string; asset_id: string; relative_path: string }[];
  const references = new Map(rows.map(row => [row.outfit_id, row]));
  const drafts = outfits.map(outfit => captureOutfit(
    roleDir, outfit, prompts[outfit.outfitId], references.get(outfit.outfitId)?.relative_path,
  ));
  return {
    version: [active.id, outfits.map(({ outfitId, home, sprites }) =>
      [outfitId, home?.assetId ?? null, sprites.map(sprite => [sprite.assetId, sprite.performance]), references.get(outfitId)?.asset_id ?? null])],
    finish: async () => {
      const complete: Candidate[] = [];
      for (const draft of drafts) {
        const outfit = await validateOutfit(draft);
        if (outfit) complete.push(outfit);
      }
      const current = complete.find(item => item.outfitId === active.id);
      const selected = complete.length === outfits.length ? complete : current ? [current] : [];
      const notices = [`衣柜共 ${outfits.length} 套，本次导出 ${selected.length} 套。`];
      if (complete.length < outfits.length) {
        notices.push(current ? `衣柜无法完整导出，仅导出当前穿着的「${current.name}」。`
          : "衣柜无法完整导出，当前穿着也不可用。服装模块将为空。");
        const valid = new Set(complete.map(outfit => outfit.outfitId));
        for (const item of outfits) {
          if (!valid.has(item.outfitId)) notices.push(`「${item.name}」${item.home ? "立绘或服饰资料无法校验" : "缺少主页立绘"}。`);
        }
      }
      for (const item of selected) {
        if (references.has(item.outfitId) && !item.reference) notices.push(`「${item.name}」的参考图不可用，已省略。`);
        if (prompts[item.outfitId] && !item.prompt) notices.push(`「${item.name}」的提示词无效，已省略。`);
      }
      if (!selected.length) return { ...emptyModule(), notices };
      return {
        notices,
        value: { items: selected.map(item => item.key), ...(current && { default: current.key }) },
        files: selected.flatMap(outfitFiles),
      };
    },
  };
}
