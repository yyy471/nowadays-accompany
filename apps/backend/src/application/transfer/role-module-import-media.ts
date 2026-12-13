import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { InspectedImage, SpritePerformance } from "../../domain/appearance.js";
import { AppError } from "../../domain/errors.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { AppearanceStore, type NewAssetInput } from "../../storage/media/appearance-store.js";
import { MAX_SCENE_REFERENCE_BYTES, saveSceneReference } from "../../storage/media/scene-reference.js";
import { SceneImageSettingsStore } from "../../storage/media/scene-image-settings-store.js";
import { VoiceStore } from "../../storage/media/voice-store.js";
import { inspectAudio } from "../media/audio-inspect.js";
import { inspectImage } from "../media/image-inspect.js";
import { roleModuleOutfitSchema } from "./role-module-import-format.js";
import type { ImportJournal } from "./role-module-import-journal.js";
import type { RoleModuleImportMaterial } from "./role-module-import-source.js";

const MIB = 1024 * 1024;

export type ImportPicture = { info: InspectedImage; displayName: string; fileName: string; performance?: SpritePerformance;
  load?: () => Buffer; local?: import("./role-outfit-staging.js").CheckedFile; staged?: string };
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

function invalidMedia(message: string, file: string): never {
  throw new AppError(400, "ROLE_MODULE_IMPORT_MEDIA_INVALID", message, { file });
}

async function picture(files: ReadonlyMap<string, Buffer>, fileName: string, name: string, limit = 32 * MIB): Promise<ImportPicture> {
  const data = files.get(fileName);
  if (!data || data.length === 0 || data.length > limit) invalidMedia("导入图片缺失或超出体积上限", fileName);
  const info = await inspectImage(data, fileName);
  if (info.extension !== path.extname(fileName)) invalidMedia("图片扩展名与实际格式不符", fileName);
  return { fileName: path.posix.basename(fileName), displayName: name, load: () => data, info };
}

export async function prepareOutfit(material: RoleModuleImportMaterial): Promise<ImportOutfit> {
  if (material.preparedOutfit) return material.preparedOutfit;
  const parsed = roleModuleOutfitSchema.safeParse(material.data);
  if (!parsed.success) invalidMedia("服饰清单格式无效", material.id);
  const { name, description, home, sprites, reference, prompt } = parsed.data;
  const result: ImportOutfit = {
    id: material.id, name, description: description?.trim() || null,
    home: await picture(material.files, home, "主页"), sprites: [],
  };
  for (const sprite of sprites) {
    const image = await picture(material.files, `sprites/${sprite.id}.${sprite.ext}`, sprite.name);
    if (sprite.performance) image.performance = sprite.performance;
    result.sprites.push(image);
  }
  if (reference) result.reference = await picture(material.files, reference, "参考图", MAX_SCENE_REFERENCE_BYTES);
  if (prompt) {
    const data = material.files.get(prompt);
    if (!data || data.length > 4000) invalidMedia("服饰提示词缺失或超出体积上限", prompt);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/\r\n?/g, "\n").trim();
    if (!text || text.length > 1000 || text.includes("\0")) invalidMedia("服饰提示词格式无效", prompt);
    result.prompt = text;
  }
  return result;
}

export async function prepareCardPortrait(material: RoleModuleImportMaterial, originalName?: string): Promise<(ImportOutfit & { home: ImportPicture }) | undefined> {
  if (!material.files.has("portrait.png")) return undefined;
  const home = await picture(material.files, "portrait.png", "主页");
  if (originalName !== undefined) {
    home.fileName = path.basename(originalName);
    home.displayName = home.fileName.replace(/\.[^.]+$/, "").trim();
    if (!home.displayName) throw new AppError(400, "IMAGE_NAME_INVALID", "图片文件名不能为空", { fileName: originalName });
  }
  return {
    id: "card-portrait", name: "默认外观", description: null,
    home, sprites: [],
  };
}

export function prepareVoice(material: RoleModuleImportMaterial): ImportVoice {
  const pair = material.files.entries().next().value;
  if (!pair) invalidMedia("导入语音参考缺失", material.id);
  const [fileName, data] = pair;
  const info = inspectAudio(data);
  if (!info || info.extension !== path.extname(fileName).toLowerCase() || data.length > 8 * MIB) {
    invalidMedia("导入语音格式无效或超出体积上限", fileName);
  }
  return { fileName, data, ...info };
}

function writeMaterial(file: string, data: Buffer, journal: ImportJournal): void {
  const fd = fs.openSync(file, "wx");
  try { journal.track(file); fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
}

export function writePicture(storage: RoleStorage, picture: ImportPicture, usage: "home" | "sprite", now: string, journal: ImportJournal): NewAssetInput {
  const assetId = picture.staged ? path.basename(picture.staged) : randomUUID();
  const file = assetId + picture.info.extension;
  const relativePath = "appearance/" + file;
  fs.mkdirSync(storage.paths.appearanceDir, { recursive: true });
  const destination = path.join(storage.paths.appearanceDir, file);
  if (picture.staged) {
    fs.renameSync(picture.staged, destination);
  } else if (picture.load) writeMaterial(destination, picture.load(), journal);
  else invalidMedia("服饰图片尚未完成预检", picture.fileName);
  return {
    assetId, usage, fileName: picture.fileName, displayName: picture.displayName,
    ...(picture.performance && { performance: picture.performance }),
    mediaType: picture.info.mediaType, relativePath, createdAt: now,
  };
}

export function uniqueImportName(name: string, taken: (value: string) => boolean, maxLength: number): string {
  let candidate = name;
  for (let index = 2; taken(candidate); index++) {
    const suffix = ` (${index})`;
    candidate = name.slice(0, maxLength - suffix.length) + suffix;
  }
  return candidate;
}

export function writeOutfit(storage: RoleStorage, roleId: string, outfit: ImportOutfit, now: string, journal: ImportJournal): string {
  const db = storage.business.db;
  const store = new AppearanceStore(db, roleId);
  const name = uniqueImportName(outfit.name, value => store.findByName(value) !== null, 100);
  const assets = outfit.home ? [writePicture(storage, outfit.home, "home", now, journal)] : [];
  for (const sprite of outfit.sprites) assets.push(writePicture(storage, sprite, "sprite", now, journal));
  const created = store.createOutfitWithAssets({ name, description: outfit.description, assets, now });
  if (outfit.prompt) new SceneImageSettingsStore(db, roleId).setOutfitPrompt(created.outfitId, outfit.prompt, now);
  if (outfit.reference) {
    const data = outfit.reference.staged ? fs.readFileSync(outfit.reference.staged) : outfit.reference.load?.();
    if (!data) invalidMedia("服饰参考图尚未完成预检", outfit.reference.fileName);
    saveSceneReference(storage, roleId, created.outfitId, { fileName: outfit.reference.fileName, data }, outfit.reference.info,
      { onCreate: file => journal.track(file) });
  }
  return created.outfitId;
}

export function writeVoice(storage: RoleStorage, roleId: string, voice: ImportVoice, now: string, journal: ImportJournal): void {
  const assetId = randomUUID();
  const file = assetId + voice.extension;
  fs.mkdirSync(storage.paths.voiceDir, { recursive: true });
  writeMaterial(path.join(storage.paths.voiceDir, file), voice.data, journal);
  const store = new VoiceStore(storage.business.db, roleId);
  store.addReference({
    assetId, fileName: voice.fileName, mediaType: voice.mediaType, relativePath: "voice/" + file, createdAt: now,
  });
  const previous = store.getSettings();
  store.saveSettings({
    serviceId: previous?.serviceId ?? null,
    protocol: previous?.protocol ?? "indextts",
    ttsEngine: previous?.ttsEngine ?? null,
    engines: previous?.engines ?? null,
    defaultEngine: previous?.defaultEngine ?? null,
    baseUrl: previous?.baseUrl ?? "",
    language: previous?.language ?? "zh",
    speed: previous?.speed ?? 1,
    emoAlpha: previous?.emoAlpha ?? 1,
    capabilities: previous?.capabilities ?? null,
    voiceSource: { kind: "reference", referenceAssetId: assetId, referenceMode: null, referenceText: null },
    referenceModeConfirmed: false,
    now,
  });
  if (!previous) store.setEnabled(false, now);
}
