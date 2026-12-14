import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { rolePaths, type RolePaths } from "./backend-paths.js";

export const TOOL_IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TOOL_IMAGE_BYTES = 8 * 1024 * 1024;
const managedName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.img$/;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function unsafe(): never { throw new Error("TOOL_IMAGE_UNSAFE_PATH"); }

// 不从回执接收路径。逐层排除符号链接和 Windows 联接点，只允许创建最后一级。
function directory(paths: RolePaths, create = false): string {
  const { roleDir, toolImagesDir } = paths;
  const parent = path.dirname(roleDir);
  const dataRoot = path.dirname(parent);
  const expected = rolePaths(dataRoot, paths.roleId);
  if (expected.toolImagesDir !== toolImagesDir || expected.roleDir !== roleDir) unsafe();
  for (const dir of [dataRoot, parent, roleDir, toolImagesDir]) {
    if (create && dir === toolImagesDir && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) unsafe();
  }
  const real = fs.realpathSync.native(toolImagesDir);
  if (path.relative(fs.realpathSync.native(parent), real) !== path.join(paths.roleId, path.basename(toolImagesDir))) unsafe();
  return real;
}

function checkedFile(file: string, fd?: number) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) unsafe();
  if (fd !== undefined) {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== stat.ino || opened.dev !== stat.dev) unsafe();
  }
  return stat;
}

export function saveToolImage(paths: RolePaths, data: Buffer) {
  if (!data.length || data.length > MAX_TOOL_IMAGE_BYTES) throw new Error("TOOL_IMAGE_INVALID_SIZE");
  const id = randomUUID();
  const file = path.join(directory(paths, true), id + ".img");
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    checkedFile(file, fd);
    fs.writeFileSync(fd, data);
    checkedFile(file, fd);
    return { id, sha256: digest(data), byteSize: data.length };
  } finally {
    fs.closeSync(fd);
  }
}

export function readToolImage(paths: RolePaths, ref: { id: string; sha256: string; byteSize: number }): Buffer {
  const name = ref.id + ".img";
  if (!managedName.test(name) || !Number.isSafeInteger(ref.byteSize) || ref.byteSize <= 0 ||
      ref.byteSize > MAX_TOOL_IMAGE_BYTES) unsafe();
  const file = path.join(directory(paths), name);
  checkedFile(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = checkedFile(file, fd);
    if (Number(stat.size) !== ref.byteSize || Date.now() - Number(stat.mtimeMs) >= TOOL_IMAGE_TTL_MS) {
      throw new Error("TOOL_IMAGE_UNAVAILABLE");
    }
    const data = Buffer.allocUnsafe(ref.byteSize);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error("TOOL_IMAGE_TRUNCATED");
      offset += count;
    }
    checkedFile(file, fd);
    if (digest(data) !== ref.sha256) throw new Error("TOOL_IMAGE_CHANGED");
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

/** 只回收自己生成的普通文件。目录不存在、已被替换或文件占用时留待下一轮。 */
export function collectToolImages(paths: RolePaths, now = Date.now()): number {
  let removed = 0;
  try {
    const root = directory(paths);
    for (const name of fs.readdirSync(root)) {
      if (!managedName.test(name)) continue;
      try {
        const file = path.join(root, name);
        if (now - Number(checkedFile(file).mtimeMs) < TOOL_IMAGE_TTL_MS) continue;
        fs.unlinkSync(file);
        removed++;
      } catch { /* 单个文件异常不阻断其余回收。 */ }
    }
  } catch { /* 旧角色可以没有临时图片目录。 */ }
  return removed;
}

/** 保留历史的角色已不在索引内。到期清扫只访问角色根下的缓存，不触碰登录态或业务库。 */
export function sweepToolImages(dataRoot: string): void {
  const root = path.join(dataRoot, "roles");
  try {
    if (!fs.lstatSync(root).isDirectory()) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try { collectToolImages(rolePaths(dataRoot, entry.name)); }
      catch { /* 跳过不是角色编号的目录。 */ }
    }
  } catch { /* 首次启动或暂时无法访问。 */ }
}
