import fs from "node:fs";
import { publishFiles } from "../application/transfer/publish-files.js";
import { AppError } from "../domain/errors.js";

/** 只接受包内的相对文件名。全部写好后同目录改名，失败时保留父目录的既有内容。 */
export function exportFiles(directory: string, name: string, files: ReadonlyMap<string, string | Buffer>,
  check?: (target: string) => void) {
  const root = fs.realpathSync(directory);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) throw new AppError(400, "MATERIAL_EXPORT_NAME", "导出名称无效");
  return publishFiles(root, name, files,
    () => new AppError(409, name === "nowadays" ? "SKILL_EXPORT_EXISTS" : "MATERIAL_EXISTS", "所选位置已有 " + name + "，请改选目录"),
    check);
}
