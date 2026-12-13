"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const run = promisify(require("node:child_process").execFile);
const mib = 1024 * 1024;
const kinds = new Map([
  ["role", ["选择角色材料", "json;png;md;markdown;txt"]],
  ["worldbooks", ["选择世界书或含世界书的角色卡", "json;png"]],
  ["presets", ["选择预设", "json"]],
  ["outfits", ["选择服饰清单或素材目录", "json"]],
  ["skill", ["选择 SKILL.md 或技能目录", "md"]],
]);

// 发行包只运行构建时生成的本地助手，开发模式在首次使用时按需编译。
async function buildPicker(directory) {
  const source = path.join(__dirname, "windows-import-dialog.cs");
  const manifest = path.join(__dirname, "windows-import-dialog.manifest");
  const binary = path.join(directory, "windows-import-dialog.exe");
  await fs.mkdir(directory, { recursive: true });
  const previous = await fs.stat(binary).catch(() => null);
  const inputs = await Promise.all([fs.stat(source), fs.stat(manifest)]);
  if (!previous || inputs.some(input => input.mtimeMs > previous.mtimeMs)) {
    const compiler = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await run(compiler, ["/nologo", "/platform:x64", "/target:winexe", "/optimize+", "/codepage:65001", "/win32manifest:" + manifest, "/out:" + binary, source], { windowsHide: true });
    await run(binary, ["check", "选择材料", "*.json", "single"], { windowsHide: true });
  }
  return binary;
}

async function select(window, kind, { app, dialog }) {
  const [title, formats] = kinds.get(kind);
  const extensions = formats.split(";");
  const multiple = kind === "role";
  if (process.platform === "win32") {
    try {
      const exe = app.isPackaged ? path.join(process.resourcesPath, "windows-import-dialog.exe")
        : await buildPicker(path.resolve(__dirname, "../build-staging"));
      const owner = window.getNativeWindowHandle().readBigUInt64LE().toString();
      const { stdout } = await run(exe, [owner, title, extensions.map(ext => "*." + ext).join(";"), multiple ? "multi" : "single"],
        { encoding: "utf8" });
      if (!stdout) return [];
      const [type, ...files] = stdout.split(/\r?\n/).filter(Boolean);
      if ((type === "directory" && files.length === 1) || (type === "files" && files.length)) return files;
      throw new Error("INVALID_DIALOG_RESULT");
    } catch (error) {
      if (window.isDestroyed()) return [];
      console.warn("IMPORT_PICKER_UNAVAILABLE", error.code || error.name);
    }
  }
  // 系统助手不可用的平台也保留两个来源，不要求快捷键或手填路径。
  const mac = process.platform === "darwin";
  const choice = mac ? 0 : (await dialog.showMessageBox(window, {
    title, message: "选择导入来源", buttons: ["选择文件", "选择文件夹", "取消"], cancelId: 2,
  })).response;
  if (choice === 2) return [];
  const properties = choice === 1 ? ["openDirectory"] : ["openFile", ...(mac ? ["openDirectory"] : []), ...(multiple ? ["multiSelections"] : [])];
  const result = await dialog.showOpenDialog(window, { title, properties, filters: [{ name: "支持的文件", extensions }] });
  return result.canceled ? [] : result.filePaths;
}

async function fileBytes(file, limit) {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("IMPORT_TOO_LARGE");
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error("IMPORT_CHANGED");
      offset += bytesRead;
    }
    return data;
  } finally { await handle.close(); }
}

// 旧衣柜的前端归并需要图片文件。只读取已选目录中的素材和配套说明，跳过链接与无关文件。
async function wardrobe(root) {
  const files = [];
  const sourceFolder = /^(standees|expressions|outfits)$/;
  let remaining = 256 * mib;
  let visited = 0;
  async function scan(directory, relative, depth) {
    const entries = await fs.opendir(directory);
    for await (const item of entries) {
      if (++visited > 4096) throw new Error("IMPORT_TOO_LARGE");
      if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
      const file = path.join(directory, item.name);
      const key = relative + "/" + item.name;
      if (item.isDirectory() && depth < 3 && (depth || sourceFolder.test(item.name))) {
        await scan(file, key, depth + 1);
      } else if (item.isFile() && depth >= 2 && (/\.(png|webp|jpe?g)$/i.test(item.name) || /^(import\.json|prompt\.txt)$/.test(item.name))) {
        const data = await fileBytes(file, Math.min(remaining, 32 * mib));
        remaining -= data.length;
        files.push({ name: item.name, relative: key, data });
      }
    }
  }
  const name = path.basename(root);
  await scan(root, name, sourceFolder.test(name) ? 1 : 0);
  return files.length ? { files } : { error: "未找到服饰清单或立绘素材，请选择素材根目录。" };
}

// 只处理系统选中项和 preload 从真实拖放 File 中取得的路径，不提供通用的按路径读文件接口。
async function resolveSelection(kind, paths) {
  if (!kinds.has(kind) || !Array.isArray(paths) || !paths.length) return null;
  if (paths.length > 20) return { error: "一次最多导入 20 份阶段文档。" };
  if (paths.length > 1 && (kind !== "role" || !paths.every(file => /\.(md|markdown|txt)$/i.test(file)))) {
    return { error: "只有阶段文档可以多选。混合材料请直接选择所在文件夹。" };
  }
  const files = [];
  let remaining = 64 * mib;
  for (const file of paths) {
    if (typeof file !== "string" || !path.isAbsolute(file)) return { error: "请从本机选择文件或文件夹。" };
    const info = await fs.lstat(file);
    if (info.isSymbolicLink()) return { error: "请直接选择原始文件或文件夹。" };
    if (info.isDirectory()) {
      if (paths.length > 1) return { error: "一次请选择一个文件夹。" };
      if (kind === "outfits") {
        const names = await fs.readdir(file);
        if (!names.some(name => /^(manifest|outfit)\.json$/i.test(name))) return wardrobe(file);
      }
      return { directory: file };
    }
    if (!info.isFile()) return { error: "所选材料无法读取。" };
    const name = path.basename(file);
    if (kind === "skill") return /^skill\.md$/i.test(name) ? { directory: path.dirname(file) } : { error: "请选择 SKILL.md 或技能目录。" };
    if (/^manifest\.json$/i.test(name) || (kind === "outfits" && /^outfit\.json$/i.test(name))) return { directory: path.dirname(file) };
    if (kind === "outfits") return { error: "请选择 outfit.json、manifest.json 或服饰文件夹。" };
    if (!kinds.get(kind)[1].split(";").includes(path.extname(name).slice(1).toLowerCase())) return { error: "不支持此文件格式，请选择" + kinds.get(kind)[0].slice(2) + "。" };
    // 世界书、预设与大型迁移 JSON 由后端按路径读取，避免在 IPC 复制整个包。
    const limit = /\.png$/i.test(name) ? 32 * mib : 24 * mib;
    if (kind !== "role" || (/\.json$/i.test(name) && info.size > limit)) return { path: file };
    const data = await fileBytes(file, Math.min(remaining, limit));
    remaining -= data.length;
    files.push({ name, data });
  }
  return { files, path: paths.length === 1 ? paths[0] : undefined };
}

module.exports = { buildPicker, select, resolveSelection, supports: kind => kinds.has(kind) };
