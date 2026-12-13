import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import { checkedInstallEntry } from "../../storage/core/installation-lock.js";
import { assertRegularPath } from "./role-transfer-files.js";
import type { ImportOutfit } from "./role-module-import-media.js";
import type { ImportOperation } from "./role-import-progress.js";

export type CheckedFile = { root: string; relative: string; digest: string; size: number };
const prefix = ".material-stage-";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function stale(): never {
  throw new AppError(409, "ROLE_MODULE_IMPORT_PREFLIGHT_STALE", "服饰文件已变化，请重新预检");
}

function noSpace(): never {
  throw new AppError(507, "ROLE_MODULE_IMPORT_NO_SPACE", "保存角色的磁盘空间不足，请释放空间后重试");
}

export function checkImportSpace(root: string, bytes: number) {
  if (!bytes) return;
  const disk = fs.statfsSync(root, { bigint: true });
  if (disk.bavail * disk.bsize < BigInt(bytes)) noSpace();
}

// 只清理持安装锁时创建的独占目录与其中的随机文件，不递归跟随任何路径。
function clearStage(dir: string) {
  if (!checkedInstallEntry(dir, "directory")) return;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (uuid.test(name) && checkedInstallEntry(file, "file")) fs.unlinkSync(file);
  }
  fs.rmdirSync(dir);
}

export function recoverOutfitStages(root: string) {
  if (!fs.existsSync(root)) return;
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(prefix) || !uuid.test(name.slice(prefix.length))) continue;
    // 遇到占用、链接或非本次导入创建的文件时保留目录，不阻塞其他批次和角色启动。
    try { clearStage(path.join(root, name)); } catch { /* 下次启动再检查。 */ }
  }
}

const CHUNK = 256 * 1024;

// 预检只保留待解码的一张图片，确认只复用一个小缓冲区。两次读取都按相同顺序计算摘要。
async function readChunks(source: fs.promises.FileHandle, size: number, task: ImportOperation,
  buffer: Buffer, target?: fs.promises.FileHandle) {
  const hash = createHash("sha256");
  let offset = 0;
  while (offset < size) {
    task.check();
    const start = target ? 0 : offset;
    const { bytesRead } = await source.read(buffer, start, Math.min(CHUNK, size - offset), offset);
    if (!bytesRead) stale();
    const chunk = buffer.subarray(start, start + bytesRead);
    hash.update(chunk);
    if (target) await target.writeFile(chunk);
    offset += bytesRead;
  }
  task.check();
  if ((await source.stat()).size !== size) stale();
  return hash.digest("hex");
}

export async function readOutfitPicture(root: string, relative: string, limit: number, task: ImportOperation) {
  try {
    const source = await fs.promises.open(assertRegularPath(root, relative, false), "r");
    try {
      const info = await source.stat();
      if (!info.isFile() || info.nlink !== 1) stale();
      if (info.size > limit) {
        const actual = (info.size / 1048576).toFixed(2);
        const size = Number(actual) === limit / 1048576 ? info.size + " 字节" : actual + " MiB";
        throw new AppError(413, "ROLE_MODULE_IMPORT_TOO_LARGE",
          `${relative}（${size}）超出单张 ${limit / 1048576} MiB 上限。请替换图片或取消勾选该套。`,
          { file: relative, bytes: info.size, limit });
      }
      const bytes = Buffer.allocUnsafe(info.size);
      const digest = await readChunks(source, info.size, task, bytes);
      return { bytes, digest };
    } finally { await source.close(); }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SOURCE", `材料缺失或无法安全读取：${relative}`, { file: relative });
  }
}

async function stageFile(file: CheckedFile, destination: string, buffer: Buffer, task: ImportOperation) {
  const source = await fs.promises.open(assertRegularPath(file.root, file.relative, false), "r");
  try {
    const info = await source.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== file.size) stale();
    const target = await fs.promises.open(destination, "wx");
    try {
      if (await readChunks(source, file.size, task, buffer, target) !== file.digest) stale();
    } finally { await target.close(); }
  } finally { await source.close(); }
}

/** 在写事务之前逐图分块复制并复验摘要。暂存文件与角色库同卷，提交时仅需移入目标目录。 */
export async function stageOutfits(root: string, outfits: ImportOutfit[], task: ImportOperation) {
  const images = outfits.flatMap(row => [row.home, ...row.sprites, row.reference])
    .flatMap(image => image?.local ? [{ image, file: image.local }] : []);
  if (!images.length) return () => {};
  checkImportSpace(root, images.reduce((sum, { file }) => sum + file.size, 0));
  const dir = path.join(root, prefix + randomUUID());
  const buffer = Buffer.allocUnsafe(CHUNK);
  let created = false;
  const cleanup = () => {
    for (const { image } of images) delete image.staged;
    if (created) try { clearStage(dir); } catch { /* 有文件被占用时留给下次持锁启动处理。 */ }
  };
  try {
    fs.mkdirSync(dir);
    created = true;
    for (const [done, { image, file }] of images.entries()) {
      task.update({ phase: "staging", done, total: images.length, file: file.relative });
      image.staged = path.join(dir, randomUUID());
      await stageFile(file, image.staged, buffer, task);
    }
    task.check();
    return cleanup;
  } catch (error) {
    cleanup();
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOSPC") noSpace();
    if (["ENOENT", "ROLE_TRANSFER_UNSAFE_PATH"].includes((error as NodeJS.ErrnoException).code ?? (error as Error).message)) stale();
    throw new AppError(500, "ROLE_MODULE_IMPORT_STAGE_FAILED", "服饰暂存失败，请检查文件和磁盘访问权限");
  }
}
