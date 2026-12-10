import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BackendConfig } from "../../bootstrap/config.js";
import { AppError } from "../../domain/errors.js";
import { ROLE_EXPORT_MODULE_KEYS, type RoleExportModuleKey } from "./role-module-export-catalog.js";
import { captureRoleModuleExport } from "./role-module-export-content.js";
import { assertRoleTransferDestinationOutsideManagedDirs } from "./role-transfer.js";

const rootName = "nowadays-files";
const previewLifetimeMs = 10 * 60 * 1000;
const maxPreviews = 128;

type Capture = Awaited<ReturnType<typeof captureRoleModuleExport>>;
type Preview = {
  roleId: string;
  modules: RoleExportModuleKey[];
  fingerprint: string;
  expiresAt: number;
  publication?: { destination: string; directory: string };
};

function expired(): AppError {
  return new AppError(409, "ROLE_MODULE_EXPORT_PREVIEW_EXPIRED", "导出预览已过期，请重新预览并确认");
}

function conflict(): AppError {
  return new AppError(409, "ROLE_MODULE_EXPORT_DESTINATION_EXISTS", "所选位置已有 nowadays-files，请选择其他目录");
}

function fingerprint(capture: Capture, paths: readonly string[]): string {
  const files = paths.map((relative) => {
    const bytes = capture.files.get(relative)!;
    return [relative, createHash("sha256").update(bytes).digest("hex")];
  });
  return createHash("sha256").update(JSON.stringify([capture.sourceVersion, capture.emptyModules, files])).digest("hex");
}

function capturePaths(capture: Capture): string[] {
  const seen = new Set<string>();
  const paths = [...capture.files.keys()].sort();
  for (const relative of paths) {
    const canonical = relative.toLowerCase();
    if (seen.has(canonical) || relative.split("/").some((part) =>
      !/^[a-z0-9_][a-z0-9_.-]{0,254}$/i.test(part) || part.endsWith(".") ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
    )) {
      throw new AppError(500, "ROLE_MODULE_EXPORT_INVALID_PATH", "角色材料包含无效的文件路径");
    }
    seen.add(canonical);
  }
  for (const relative of seen) {
    for (let parent = path.posix.dirname(relative); parent !== "."; parent = path.posix.dirname(parent)) {
      if (seen.has(parent)) {
        throw new AppError(500, "ROLE_MODULE_EXPORT_INVALID_PATH", "角色材料的文件与目录路径冲突");
      }
    }
  }
  return paths;
}

function publish(config: BackendConfig, destination: string, capture: Capture, paths: readonly string[]): string {
  if (!path.isAbsolute(destination)) {
    throw new AppError(400, "ROLE_MODULE_EXPORT_DESTINATION_INVALID", "请选择一个绝对路径的保存目录");
  }
  try {
    const parent = fs.realpathSync(destination);
    if (!fs.statSync(parent).isDirectory()) {
      throw new AppError(400, "ROLE_MODULE_EXPORT_DESTINATION_INVALID", "所选保存位置必须是目录");
    }
    const directory = path.join(parent, rootName);
    assertRoleTransferDestinationOutsideManagedDirs(config, directory);
    if (fs.lstatSync(directory, { throwIfNoEntry: false })) throw conflict();
    const staging = fs.mkdtempSync(path.join(parent, ".nowadays-files-"));
    try {
      for (const relative of paths) {
        const file = path.join(staging, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, capture.files.get(relative)!, { flag: "wx" });
      }
      if (fs.lstatSync(directory, { throwIfNoEntry: false })) throw conflict();
      fs.renameSync(staging, directory);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (fs.lstatSync(directory, { throwIfNoEntry: false })) throw conflict();
      throw error;
    }
    return directory;
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof Error && error.message === "ROLE_TRANSFER_PACKAGE_IN_MANAGED_DIRECTORY") {
      throw new AppError(400, "ROLE_MODULE_EXPORT_DESTINATION_INVALID", "请选择应用数据目录之外的保存位置");
    }
    throw new AppError(400, "ROLE_MODULE_EXPORT_WRITE_FAILED", "无法写出角色材料，请检查保存目录、权限和可用空间");
  }
}

/** 预览只保存摘要。确认重新读取来源，且仅发布路径和字节与预览一致的包。 */
export class RoleModuleExporter {
  private readonly previews = new Map<string, Preview>();

  constructor(private readonly config: BackendConfig) {}

  async preview(roleId: string, selected: readonly RoleExportModuleKey[]) {
    const modules = ROLE_EXPORT_MODULE_KEYS.filter((key) => selected.includes(key));
    const capture = await captureRoleModuleExport(this.config, roleId, modules);
    const paths = capturePaths(capture);
    const now = Date.now();
    for (const [id, preview] of this.previews) {
      if (preview.expiresAt <= now) this.previews.delete(id);
    }
    if (this.previews.size >= maxPreviews) this.previews.delete(this.previews.keys().next().value!);
    const previewId = randomUUID();
    this.previews.set(previewId, {
      roleId, modules, fingerprint: fingerprint(capture, paths), expiresAt: now + previewLifetimeMs,
    });
    return {
      previewId,
      paths: paths.map((relative) => `${rootName}/${relative}`),
      emptyModules: capture.emptyModules,
    };
  }

  async confirm(roleId: string, previewId: string, destination: string) {
    const preview = this.previews.get(previewId);
    if (!preview || preview.roleId !== roleId || preview.expiresAt <= Date.now()) throw expired();
    if (preview.publication) {
      if (preview.publication.destination !== destination) {
        throw new AppError(409, "ROLE_MODULE_EXPORT_ALREADY_PUBLISHED", "此预览已导出，请重新预览后再导出到其他位置");
      }
      return { directory: preview.publication.directory };
    }
    const capture = await captureRoleModuleExport(this.config, roleId, preview.modules);
    const paths = capturePaths(capture);
    if (preview.expiresAt <= Date.now() || fingerprint(capture, paths) !== preview.fingerprint) {
      this.previews.delete(previewId);
      throw expired();
    }
    const directory = publish(this.config, destination, capture, paths);
    preview.publication = { destination, directory };
    return { directory };
  }
}
