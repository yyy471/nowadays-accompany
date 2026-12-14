import fs from "node:fs";
import path from "node:path";
import { isRoleRuntimePath } from "../../infra/backend-paths.js";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { checkedInstallEntry } from "../../storage/core/installation-lock.js";
import { sha256 } from "./role-transfer-data.js";
import { assertRegularPath, readBoundedFile } from "./role-transfer-files.js";

export const MIB = 1024 * 1024;
const KEY = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export type FileContent = string | Buffer;
export type ModuleValue = string | string[] | { items: string[]; default?: string } | null;
export interface ExportModuleContent {
  notices?: string[];
  value: ModuleValue;
  files: Array<[string, FileContent]>;
}

export type CapturedModule = {
  version?: unknown;
  finish: () => ExportModuleContent | Promise<ExportModuleContent>;
};

export type ModuleSource = {
  db: Database.Database;
  roleId: string;
  roleDir: string;
};

export function emptyModule(): ExportModuleContent {
  return { value: null, files: [] };
}

export function materialKey(value: string, prefix: string): string {
  return value.length <= 64 && KEY.test(value) ? value : `${prefix}-${sha256(value).slice(0, 24)}`;
}

export function exportJson(value: unknown, maxBytes = MIB): string {
  const content = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(content) > maxBytes) {
    throw new AppError(422, "ROLE_MODULE_EXPORT_FILE_TOO_LARGE", "导出的材料文件超过格式上限");
  }
  return content;
}

/** 已删除的绑定素材视为不可用；路径越界与实际读取失败应终止导出。 */
export function readManagedMaterial(
  roleDir: string, relative: string, directory: "appearance" | "voice", maxBytes: number,
): Buffer | null {
  const base = path.posix.basename(relative);
  if (isRoleRuntimePath(relative) || relative !== directory + "/" + base || !/^[a-f0-9-]+\.[a-z0-9]+$/i.test(base)) {
    throw new AppError(500, "ROLE_MODULE_EXPORT_UNSAFE_MEDIA_PATH", "保存的材料路径无效");
  }
  if (!checkedInstallEntry(path.join(roleDir, directory), "directory")) return null;
  const stat = fs.lstatSync(path.join(roleDir, relative), { throwIfNoEntry: false });
  if (stat === undefined) return null;
  const file = assertRegularPath(roleDir, relative, false);
  return stat.size > maxBytes ? null : readBoundedFile(file, maxBytes);
}
