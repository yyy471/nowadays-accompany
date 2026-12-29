import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { AppError } from "../domain/errors.js";
import type { BackendConfig } from "./backend-paths.js";

export function defaultPcWorkspace(config: BackendConfig, roleId: string): string {
  return path.join(config.dataRoot, "pc-workspaces", roleId);
}

function invalid(): never {
  throw new AppError(400, "PC_WORKSPACE_INVALID", "请选择可用的本机目录，避开应用目录、其上级目录和链接。");
}

function checkDirectory(directory: string) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid();
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

/** 默认目录逐级创建和复核，避免先跟随被替换的父目录写入；自选目录必须已经存在。 */
export function preparePcWorkspace(config: BackendConfig, roleId: string, selected: string | null): string {
  try {
    const app = realpathSync.native(config.appRoot);
    if (selected === null) {
      const workspace = defaultPcWorkspace(config, roleId);
      checkDirectory(config.dataRoot);
      for (const directory of [path.dirname(workspace), workspace]) {
        if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
        checkDirectory(directory);
        if (path.relative(app, realpathSync.native(directory)) !== path.relative(config.appRoot, directory)) invalid();
      }
      return workspace;
    }
    if (!path.isAbsolute(selected) || /[\x00-\x1f]/u.test(selected) ||
        (process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/iu.test(selected))) invalid();
    const directory = path.resolve(selected);
    const root = path.parse(directory).root;
    if (directory === root) invalid();
    for (let current = directory; current !== root; current = path.dirname(current)) checkDirectory(current);
    const actual = realpathSync.native(directory);
    if (contains(app, actual) || contains(actual, app)) invalid();
    return actual;
  } catch {
    // 不回显文件系统错误，避免经由工具错误泄露本机目录。
    return invalid();
  }
}
