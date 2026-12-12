import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";

function component(value: string) {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(value) && !value.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}
export const extIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/).refine(component);
const relativeFile = z.string().max(240).refine(s => s.split("/").every(component));
const sourceFile = relativeFile.refine(s => s.endsWith(".mjs") || s.startsWith("ui/"),
  "文件名须使用原始相对路径，例如 index.mjs 或 ui/index.html，并与清单一致");
export const sourceQuery = z.object({
  extId: extIdSchema, file: sourceFile.optional(), version: z.string().max(64).refine(component).optional(),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
});
const actionName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
export const visibleSlot = (slot: string) => ["page", "widget", "overlay"].includes(slot);
export const definition = z.object({
  version: z.string().max(64).refine(component),
  entry: relativeFile.refine(s => s.endsWith(".mjs")),
  ui: z.array(z.object({ slot: z.string().min(1), file: relativeFile.refine(s => s.startsWith("ui/")),
    coplay: z.array(z.object({ action: actionName, label: z.string().trim().min(1).max(32) })).max(4).optional(),
  }).refine(ui => ui.coplay === undefined || visibleSlot(ui.slot), "只有可见槽位可声明 coplay")).default([]),
});
export const upsertSchema = z.object({
  extId: extIdSchema, manifest: definition,
  files: z.record(sourceFile, z.string()),
});
export interface KvLimits {
  maxKeys: number;
  maxKeyLength: number;
  maxValueBytes: number;
  maxTotalBytes: number;
  flushDebounceMs: number;
  maxWritesPerSecond: number;
}
export const DEFAULT_KV_LIMITS: KvLimits = {
  maxKeys: 256,
  maxKeyLength: 128,
  maxValueBytes: 65_536,
  maxTotalBytes: 1_048_576,
  flushDebounceMs: 150,
  maxWritesPerSecond: 60,
};
export const KV_FORBIDDEN_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];
const forbiddenKvKey = new Set(KV_FORBIDDEN_KEYS);
export function createKvStore(initial?: Record<string, unknown>): Record<string, unknown> {
  const store: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(initial ?? {})) {
    if (forbiddenKvKey.has(key) || !key.trim()) continue;
    store[key] = value;
  }
  return store;
}
export function assertValidKvKey(key: string, maxKeyLength = DEFAULT_KV_LIMITS.maxKeyLength): string {
  if (!key || !key.trim() || key.length > maxKeyLength || forbiddenKvKey.has(key))
    throw new AppError(400, "EXTENSION_KV_KEY_INVALID", "扩展 KV 键名不合法");
  return key;
}
export const uiActionPayloadBytes = 16 * 1024;
export const uiActionSchema = z.object({
  version: definition.shape.version,
  action: actionName,
  payload: z.json().default(null),
  coplay: z.boolean().optional(),
  roleId: z.string().min(1).max(128).optional(),
  slot: z.string().max(64).optional(),
  file: relativeFile.optional(),
});
export type UiActionTrigger = Pick<z.infer<typeof uiActionSchema>, "coplay" | "roleId" | "slot" | "file">;
const toolFields = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  description: z.string().min(1), inputSchema: z.record(z.string(), z.unknown()).refine(s => s.type === "object"),
});
export const toolSpec = z.discriminatedUnion("scope", [
  toolFields.extend({ scope: z.enum(["admin_only", "all_roles"]) }),
  toolFields.extend({
    scope: z.literal("selected_roles"),
    roleIds: z.array(z.string().trim().min(1)).transform(ids => [...new Set(ids)]),
  }),
]);
export type ToolSpec = z.infer<typeof toolSpec>;
const manifestSchema = definition.extend({
  status: z.enum(["enabled", "disabled", "failed"]),
  tools: z.array(toolSpec),
  lastError: z.object({ code: z.string(), message: z.string() }).nullable(),
});
const kvFileSchema = z.record(z.string(), z.unknown());
export type Manifest = z.infer<typeof manifestSchema>;
export type Definition = z.infer<typeof definition>;

export class ExtensionFiles {
  private readonly root: string;
  constructor(appRoot: string, private readonly directory: "extensions" | "extensions-work" = "extensions") { this.root = fs.realpathSync.native(appRoot); }

  // 对不存在的尾部逐级核实最近父目录。拒绝链接本身，包括悬空 junction。
  private checked(...parts: string[]): string {
    let current = this.root;
    for (const part of [this.directory, ...parts.flatMap(s => s.split("/"))]) {
      if (!component(part)) throw new AppError(400, "EXTENSION_PATH_INVALID", "扩展路径包含非法分量");
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (stat && (stat.isSymbolicLink() || fs.realpathSync.native(current) !== current ||
          (stat.isFile() && stat.nlink !== 1))) {
        throw new AppError(400, "EXTENSION_PATH_INVALID", "扩展路径必须位于独立受管目录中", { part });
      }
    }
    return current;
  }
  private draftParts(id: string, jobId?: string) {
    extIdSchema.parse(id);
    return jobId === undefined ? [id] : ["0-pi-jobs", z.uuid().parse(jobId), id];
  }
  workspacePath(id: string, jobId?: string) {
    return this.checked(...this.draftParts(id, jobId));
  }
  workspace(id: string, jobId?: string) {
    const target = this.workspacePath(id, jobId);
    fs.mkdirSync(target, { recursive: true });
    return this.workspacePath(id, jobId);
  }
  private frozenParts(id: string, jobId: string) {
    return ["0-pi-jobs", z.uuid().parse(jobId), "0-frozen", extIdSchema.parse(id)];
  }
  // 摘要、续接与发布共用同一批字节。内部目录和本机凭据不进入候选版本。
  private snapshot(parts: string[]) {
    const files = new Map<string, Buffer>();
    let bytes = 0, count = 0;
    const visit = (prefix: string) => {
      const dir = this.checked(...parts, ...prefix.split("/").filter(Boolean));
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (++count > 10_000) throw new AppError(400, "ENGINEERING_DRAFT_LIMIT", "工程文件过多");
        if (entry.name.startsWith(".") ||
            /^(node_modules|credentials?|secrets?|sessions?|auth|tokens?)(\.(json|toml|ya?ml|txt))?$|\.(pem|key|p12|pfx|jsonl)$/i.test(entry.name)) continue;
        const name = prefix + entry.name;
        if (name.length > 240) throw new AppError(400, "EXTENSION_PATH_INVALID", "工程文件路径过长");
        const target = this.checked(...parts, name);
        if (entry.isDirectory()) { visit(name + "/"); continue; }
        const stat = fs.lstatSync(target);
        if (!stat.isFile() || stat.nlink !== 1) throw new AppError(400, "EXTENSION_PATH_INVALID", "草稿包含非普通文件");
        if ((bytes += stat.size) > 128 * 1024 * 1024) throw new AppError(400, "ENGINEERING_DRAFT_LIMIT", "工程文件过大");
        files.set(name, fs.readFileSync(target));
      }
    };
    visit("");
    const index = [...files.keys()].sort().map(name => [name, createHash("sha256").update(files.get(name)!).digest("hex")]);
    return { files, digest: createHash("sha256").update(JSON.stringify(index)).digest("hex") };
  }
  private writeSnapshot(parts: string[], files: Map<string, Buffer>) {
    const dir = this.checked(...parts);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(this.checked(...parts));
    for (const [name, bytes] of files) {
      fs.mkdirSync(path.dirname(this.checked(...parts, name)), { recursive: true });
      fs.writeFileSync(this.checked(...parts, name), bytes, { flag: "wx" });
    }
    return dir;
  }
  freezeJob(id: string, jobId: string) {
    const { files, digest } = this.snapshot(this.draftParts(id, jobId));
    this.writeSnapshot(this.frozenParts(id, jobId), files);
    return digest;
  }
  private verifiedFiles(id: string, jobId: string, digest: string) {
    const frozen = this.snapshot(this.frozenParts(id, jobId));
    if (frozen.digest !== digest) throw new AppError(409, "ENGINEERING_DIGEST_MISMATCH", "工程冻结版本已变化，请重新核验");
    return frozen.files;
  }
  copyJob(id: string, sourceJobId: string, jobId: string, digest: string) {
    return this.writeSnapshot(this.draftParts(id, jobId), this.verifiedFiles(id, sourceJobId, digest));
  }
  discardJob(jobId: string) {
    fs.rmSync(this.checked("0-pi-jobs", z.uuid().parse(jobId)), { recursive: true, force: true });
  }
  draft(id: string, jobId?: string, outputDigest?: string) {
    if (outputDigest !== undefined) {
      if (!jobId) throw new AppError(400, "ENGINEERING_JOB_REQUIRED", "缺少工程编号");
      const frozen = this.verifiedFiles(id, jobId, outputDigest);
      const raw = frozen.get("manifest.json");
      if (!raw) throw new AppError(400, "EXTENSION_FILE_MISSING", "缺少扩展清单");
      const manifest = definition.parse(JSON.parse(raw.toString("utf8")));
      const files = Object.fromEntries([...frozen].filter(([name]) => sourceFile.safeParse(name).success));
      return { manifest, files };
    }
    const parts = this.draftParts(id, jobId);
    const manifest = definition.parse(JSON.parse(fs.readFileSync(this.checked(...parts, "manifest.json"), "utf8")));
    const files: Record<string, Buffer> = Object.create(null);
    const collect = (prefix: string) => {
      for (const entry of fs.readdirSync(this.checked(...parts, ...prefix.split("/").filter(Boolean)), { withFileTypes: true })) {
        const name = prefix + entry.name;
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const file = this.checked(...parts, name);
        if (entry.isDirectory()) collect(name + "/");
        else if (sourceFile.safeParse(name).success) {
          if (!fs.statSync(file).isFile()) throw new AppError(400, "EXTENSION_PATH_INVALID", "草稿包含非普通文件");
          files[name] = fs.readFileSync(file);
        }
      }
    };
    collect("");
    return { manifest, files };
  }
  ids() {
    const root = this.checked();
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).filter(id => extIdSchema.safeParse(id).success);
  }
  read(id: string): Manifest | undefined {
    const file = this.checked(id, "manifest.json");
    if (!fs.existsSync(file)) return;
    return manifestSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  }
  uiAsset(id: string, spec: Manifest, file: string) {
    const missing = () => new AppError(404, "EXTENSION_ASSET_NOT_FOUND", "此扩展资源不可用");
    if (!file.startsWith("ui/") || /\.mjs$/i.test(file) || file === spec.entry ||
        !spec.ui.some(item => item.file === file)) throw missing();
    try {
      const target = this.checked(id, "versions", spec.version, file);
      if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) throw missing();
      return fs.readFileSync(target);
    } catch (error) {
      if (error instanceof AppError && error.code === "EXTENSION_PATH_INVALID") throw missing();
      throw error;
    }
  }
  save(id: string, record: Manifest) {
    const target = this.checked(id, "manifest.json");
    const temp = this.checked(id, randomUUID() + ".tmp");
    fs.writeFileSync(temp, JSON.stringify(record), { flag: "wx" });
    try { fs.renameSync(temp, target); }
    finally { fs.rmSync(this.checked(id, path.basename(temp)), { force: true }); }
  }
  // KV 独立落盘；缺少 kv.json 时回退读取旧 manifest.json，迁移后由调用方清理清单。
  readKv(id: string): { kv: Record<string, unknown>; migrated: boolean } {
    const file = this.checked(id, "kv.json");
    if (fs.existsSync(file)) {
      const parsed = kvFileSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
      return { kv: createKvStore(parsed), migrated: false };
    }
    const manifestFile = this.checked(id, "manifest.json");
    if (!fs.existsSync(manifestFile)) return { kv: createKvStore(), migrated: false };
    const raw: unknown = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    const legacy = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).kv : undefined;
    const source = legacy && typeof legacy === "object" && !Array.isArray(legacy)
      ? legacy as Record<string, unknown> : undefined;
    return { kv: createKvStore(source), migrated: legacy !== undefined };
  }
  saveKvSync(id: string, kv: Record<string, unknown>) {
    const target = this.checked(id, "kv.json");
    const temp = this.checked(id, randomUUID() + ".tmp");
    fs.writeFileSync(temp, JSON.stringify(kv), { flag: "wx" });
    try { fs.renameSync(temp, target); }
    finally { fs.rmSync(this.checked(id, path.basename(temp)), { force: true }); }
  }
  async saveKvTextAsync(id: string, text: string) {
    const target = this.checked(id, "kv.json");
    const temp = this.checked(id, randomUUID() + ".tmp");
    await fs.promises.writeFile(temp, text, { flag: "wx" });
    try { await fs.promises.rename(temp, target); }
    finally { await fs.promises.rm(this.checked(id, path.basename(temp)), { force: true }).catch(() => {}); }
  }
  private verifyTree(parts: string[], visit?: (parts: string[]) => void): void {
    const base = this.checked(...parts);
    for (const name of fs.readdirSync(base)) {
      const child = [...parts, name];
      const stat = fs.statSync(this.checked(...child));
      if (stat.isDirectory()) this.verifyTree(child, visit);
      else if (!stat.isFile()) throw new AppError(400, "EXTENSION_PATH_INVALID", "扩展目录包含非普通文件");
      else visit?.(child);
    }
  }
  source(id: string, version: string, file: string | undefined, offset: number) {
    const parts = [id, "versions", version];
    if (file === undefined) {
      const names: string[] = [];
      this.verifyTree(parts, child => {
        const name = child.slice(parts.length).join("/");
        if (sourceFile.safeParse(name).success) names.push(name);
      });
      names.sort();
      const files = names.slice(offset, offset + 50);
      const end = offset + files.length;
      return { extId: id, version, files, nextOffset: end < names.length ? end : null };
    }
    const target = this.checked(...parts, file);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new AppError(404, "EXTENSION_FILE_MISSING", "此版本没有该源码文件", { file });
    const invalidOffset = () => new AppError(400, "EXTENSION_SOURCE_OFFSET_INVALID", "请使用上一页返回的 UTF-8 字节偏移");
    if (offset > stat.size) throw invalidOffset();
    const fd = fs.openSync(target, "r");
    try {
      // 多读一字节以判断分页边缘，完整保留中文和非 BMP 字符。
      const buffer = Buffer.alloc(Math.min(6001, stat.size - offset));
      const size = fs.readSync(fd, buffer, 0, buffer.length, offset);
      if (size && (buffer[0]! & 0xc0) === 0x80) throw invalidOffset();
      let end = Math.min(6000, size);
      while (end < size && (buffer[end]! & 0xc0) === 0x80) end--;
      return { extId: id, version, file, content: buffer.toString("utf8", 0, end),
        nextOffset: offset + end < stat.size ? offset + end : null };
    } finally { fs.closeSync(fd); }
  }
  entry(id: string, spec: Definition) {
    const parts = [id, "versions", spec.version];
    this.verifyTree(parts);
    for (const file of [spec.entry, ...spec.ui.map(item => item.file)]) {
      if (!fs.statSync(this.checked(...parts, file), { throwIfNoEntry: false })?.isFile())
        throw new AppError(400, "EXTENSION_FILE_MISSING", "扩展声明的文件不存在", { file });
    }
    return { dir: this.checked(...parts), entry: this.checked(...parts, spec.entry) };
  }
  stage(id: string, spec: Definition, files: Record<string, string | Buffer>) {
    const parts = [id, "versions", spec.version];
    const dir = this.checked(...parts);
    fs.mkdirSync(this.checked(id, "versions"), { recursive: true });
    if (fs.existsSync(dir)) throw new AppError(409, "EXTENSION_VERSION_EXISTS", "请为新版选择独立的版本目录");
    fs.mkdirSync(dir);
    try {
      for (const [file, source] of Object.entries(files)) {
        const target = this.checked(...parts, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source, { flag: "wx" });
      }
      this.entry(id, spec);
    } catch (error) { this.remove(id, spec.version); throw error; }
  }
  remove(id: string, version?: string) {
    const parts = version === undefined ? [id] : [id, "versions", version];
    this.verifyTree(parts);
    fs.rmSync(this.checked(...parts), { recursive: true });
  }
}
