import fs from "node:fs";
import path from "node:path";
import { AppError } from "../../domain/errors.js";

/** 先在目标的同级目录完整写入，发布前再次检查目录身份、目的地权限和冲突。 */
export function publishFiles(
  parent: string, name: string, files: ReadonlyMap<string, string | Buffer>,
  conflict: () => AppError, check?: (directory: string) => void,
) {
  const directory = path.join(parent, name);
  const ensureFree = () => {
    if (fs.realpathSync(parent) !== parent) throw conflict();
    check?.(directory);
    if (fs.lstatSync(directory, { throwIfNoEntry: false })) throw conflict();
  };
  ensureFree();
  const temp = fs.mkdtempSync(path.join(parent, ".nowadays-"));
  try {
    for (const [relative, data] of files) {
      if (!relative.split("/").every(part => /^[a-z0-9_][a-z0-9_.-]*$/i.test(part)))
        throw new AppError(400, "MATERIAL_EXPORT_PATH", "包内文件名无效");
      const file = path.join(temp, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { flag: "wx" });
    }
    ensureFree();
    fs.renameSync(temp, directory);
    return { directory, count: files.size };
  } catch (error) {
    if (fs.realpathSync(parent) === parent) fs.rmSync(temp, { recursive: true, force: true });
    if (fs.lstatSync(directory, { throwIfNoEntry: false })) throw conflict();
    throw error;
  }
}
