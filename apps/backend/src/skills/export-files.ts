import fs from "node:fs";
import path from "node:path";
import { AppError } from "../domain/errors.js";

/** 只接受包内的相对文件名。全部写好后同目录改名，失败时保留父目录的既有内容。 */
export function exportFiles(directory: string, name: string, files: ReadonlyMap<string, string | Buffer>,
  check?: (target: string) => void) {
  const root = fs.realpathSync(directory);
  const target = path.join(root, name);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) throw new AppError(400, "MATERIAL_EXPORT_NAME", "导出名称无效");
  check?.(target);
  if (fs.lstatSync(target, { throwIfNoEntry: false }))
    throw new AppError(409, name === "nowadays" ? "SKILL_EXPORT_EXISTS" : "MATERIAL_EXISTS", "所选位置已有 " + name + "，请改选目录");
  const temp = fs.mkdtempSync(path.join(root, ".nowadays-"));
  try {
    for (const [relative, data] of files) {
      if (!relative.split("/").every(part => /^[a-z0-9][a-z0-9_.-]*$/i.test(part)))
        throw new AppError(400, "MATERIAL_EXPORT_PATH", "包内文件名无效");
      const file = path.join(temp, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { flag: "wx" });
    }
    fs.renameSync(temp, target);
    return { directory: target, count: files.size };
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}
