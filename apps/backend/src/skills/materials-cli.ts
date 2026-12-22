import fs from "node:fs";
import { exportFiles } from "./export-files.js";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AppError } from "../domain/errors.js";
import { readAuthoredMaterials } from "../domain/portable-materials.js";
import { assemble, projectSchema, projectPaths, originalPath, originalDigest, checkUnit } from "./authoring.js";

function read(root: string, relative: string) {
  const file = path.join(root, relative);
  const stat = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  if (!stat.isFile() || stat.size > 10 * 1024 * 1024 || path.relative(root, real) !== path.normalize(relative))
    throw new AppError(400, "MATERIAL_FILE", "需要作品目录内的普通文件 " + relative);
  return fs.readFileSync(file, "utf8");
}

function run() {
  const [action, input, flag, output, ...extra] = process.argv.slice(2);
  if (!input || extra.length || !(action === "check" && !flag || action === "build" && flag === "--out" && output ||
    action === "unit" && flag && !output)) throw new Error("用法：check <作品目录> | unit <作品目录> <相对文件> | build <作品目录> --out <输出父目录>");
  const cwd = process.env.NOWADAYS_WORKSPACE ?? process.cwd();
  const root = fs.realpathSync(path.resolve(cwd, input));
  const original = read(fs.realpathSync(fileURLToPath(new URL("../", import.meta.url))), originalPath);
  if (createHash("sha256").update(original).digest("hex") !== originalDigest)
    throw new AppError(400, "MATERIAL_ORIGINAL_CHANGED", "制作原稿摘要不符，请重新导出官方包");
  const project = projectSchema.parse(JSON.parse(read(root, "project.json")));
  const paths = projectPaths(project);
  if (action === "unit" && flag && paths.includes(flag)) {
    checkUnit(project, flag, read(root, flag), original);
    return { checked: flag };
  }
  if (action === "unit") throw new Error("文件不在制作计划中");
  const { files, manifest, warnings } = assemble(project, new Map(paths.map(file => [file, read(root, file)])), original);
  const { books } = readAuthoredMaterials(files);
  if (books.some(book => book.entries.some(entry => entry.place?.image || entry.visuals?.length))) {
    warnings.push("独立脚本已检查配图格式和体积。请在 Nowadays 导入预检中确认图片能完整解码。");
  }
  if (action === "check") return { manifest, warnings };
  const parent = path.resolve(cwd, output!);
  fs.mkdirSync(parent, { recursive: true });
  const { directory: destination } = exportFiles(parent, project.id + "-r" + project.revision, files);
  return { destination, files: Array.from(files.keys()), manifest, warnings };
}

try { console.log(JSON.stringify(run(), null, 2)); }
catch (err) {
  const error = err as AppError;
  console.error(JSON.stringify({ code: error.code ?? "MATERIAL_INVALID", message: error.message, details: error.details }));
  process.exitCode = 1;
}
