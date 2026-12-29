import type { Stats } from "node:fs";
import { mkdir, open, opendir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { movePcFile, recyclePcFile } from "../../infra/pc-native/index.js";
import { TOOL_RESULT_LIMIT } from "../../domain/tool-outcome.js";
import { pcPath, sameFile, unsafePath, type PcOperation } from "./paths.js";

const location = z.string().min(1).max(1024);
export const fileRequest = z.strictObject({
  action: z.enum(["list", "search", "info", "read", "mkdir", "write", "copy", "move", "recycle"]),
  path: location.optional(),
  destination: location.optional(),
  query: z.string().trim().min(1).max(200).optional(),
  content: z.string().max(64_000).optional(),
  offset: z.number().int().min(0).optional(),
});
export const pcFiles = {
  name: "pc_files" as const,
  description: "管理用户指定的本机普通文件。list 列一层，search 按 query 搜文件名，info 查属性，前三项 path 默认电脑工作目录。read 读取 UTF-8 文本，可传字节 offset。mkdir 新建一层目录，write 用 content 新建文本。copy/move 需 destination 完整新文件名。recycle 仅将单个文件送入回收站。写入均不覆盖。相对路径从电脑工作目录起算，外部用本地绝对路径。",
  inputSchema: z.toJSONSchema(fileRequest),
  readOnlyHint: false,
};
const invalid = () => new AppError(400, "PC_FILE_ARGUMENTS", "请核对文件操作和对应的参数。");
const changed = () => new AppError(409, "PC_FILE_CHANGED", "文件已发生变化，请重新核对。");
const binary = () => new AppError(400, "PC_TEXT_REQUIRED", "仅支持 UTF-8 文本，请核对文件和起始位置。");

async function entries(ctx: PcOperation, root: string, query?: string) {
  const pending = [root];
  const found: { path: string; type: string }[] = [];
  let visited = 0, length = 0;
  while (pending.length) {
    ctx.checkDispatch();
    const dir = pending.shift()!;
    try {
      pcPath(ctx, dir, "directory");
      for await (const entry of await opendir(dir)) {
        ctx.signal.throwIfAborted();
        if (++visited > 1500) return { found, truncated: true };
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) continue;
        const full = path.join(dir, entry.name);
        const match = !query || entry.name.toLowerCase().includes(query);
        if (!match && !entry.isDirectory()) continue;
        try { pcPath(ctx, full, "any"); } catch { continue; }
        if (entry.isDirectory() && query) pending.push(full);
        if (!match) continue;
        const relative = path.relative(root, full);
        length += relative.length;
        if (found.length === 80 || length > 3800) return { found, truncated: true };
        found.push({ path: relative, type: entry.isFile() ? "file" : "directory" });
      }
    } catch (error) {
      if (dir === root || ctx.signal.aborted) throw error;
    }
  }
  return { found, truncated: false };
}

async function readText(ctx: PcOperation, file: string, stat: Stats, offset: number) {
  const handle = await open(file, "r");
  try {
    if (!sameFile(stat, await handle.stat())) throw changed();
    const bytes = Buffer.alloc(5000);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
    ctx.checkDispatch();
    const more = offset + bytesRead < stat.size;
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(bytes.subarray(0, bytesRead), { stream: more });
    } catch { throw binary(); }
    if (content.includes("\0")) throw binary();
    // JSON 中的换行、引号和控制字符会膨胀，分页要为结构和偏移量留出空间。
    while (JSON.stringify(content).length > TOOL_RESULT_LIMIT - 100)
      content = Array.from(content).slice(0, Math.ceil(content.length / 2)).join("");
    const next = offset + Buffer.byteLength(content);
    return { content, nextOffset: next < stat.size && content ? next : null };
  } finally { await handle.close(); }
}

// 仅写入独占新建的文件。中止时保留已经写入的部分，不自动删除路径上的文件。
async function copy(ctx: PcOperation, file: string, stat: Stats, destination: string) {
  if (stat.size > 64 * 1024 * 1024) throw new AppError(400, "PC_COPY_LIMIT", "单次复制限 64 MiB。");
  const source = await open(file, "r");
  try {
    if (!sameFile(stat, await source.stat())) throw changed();
    ctx.checkDispatch();
    pcPath(ctx, destination, "new");
    ctx.onDispatch();
    const output = await open(destination, "wx");
    try {
      const chunk = Buffer.alloc(512 * 1024);
      let total = 0;
      while (total < stat.size) {
        const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, stat.size - total));
        if (!bytesRead) throw changed();
        ctx.signal.throwIfAborted();
        await output.writeFile(chunk.subarray(0, bytesRead), { signal: ctx.signal });
        total += bytesRead;
      }
      if (!sameFile(stat, await source.stat())) throw changed();
    } finally { await output.close(); }
  } finally { await source.close(); }
}

export async function runPcFiles(args: Record<string, unknown>, ctx: PcOperation) {
  const parsed = fileRequest.safeParse(args);
  if (!parsed.success) throw invalid();
  const { action, path: input, destination, content, query, offset } = parsed.data;
  const transfer = action === "copy" || action === "move";
  if ((action === "write") !== (content !== undefined) || transfer !== (destination !== undefined) ||
      (action === "search") !== !!query || (action !== "read" && offset !== undefined) ||
      (!input && !["list", "info", "search"].includes(action))) throw invalid();
  ctx.checkDispatch();
  const file = input ?? ".";
  if (action === "list" || action === "search") {
    const { target } = pcPath(ctx, file, "directory");
    ctx.onDispatch();
    return { directory: target, ...await entries(ctx, target, query?.toLowerCase()) };
  }
  if (action === "write" || action === "mkdir") {
    const { target } = pcPath(ctx, file, "new");
    if (action === "write" && !/\.(?:txt|md|log|csv|tsv|json|srt)$/iu.test(target)) throw unsafePath();
    ctx.onDispatch();
    if (action === "mkdir") await mkdir(target);
    else {
      const handle = await open(target, "wx");
      try { await handle.writeFile(content!, { encoding: "utf8", signal: ctx.signal }); }
      finally { await handle.close(); }
    }
    return { created: target };
  }
  const { target, stat } = pcPath(ctx, file, action === "info" ? "any" : "file");
  if (!stat) throw changed();
  if (action === "info") {
    ctx.onDispatch();
    return { path: target, type: stat.isDirectory() ? "directory" : "file", bytes: stat.size, modified: stat.mtime };
  }
  if (action === "read") {
    ctx.onDispatch();
    return readText(ctx, target, stat, offset ?? 0);
  }
  if (action === "recycle") {
    await recyclePcFile(target, {
      ...ctx, checkDispatch() {
        ctx.checkDispatch();
        const current = pcPath(ctx, target, "file").stat;
        if (!current || !sameFile(stat, current)) throw changed();
      },
    });
    return { recycled: target };
  }
  const to = pcPath(ctx, destination!, "new").target;
  if (path.extname(target).toLowerCase() !== path.extname(to).toLowerCase()) throw unsafePath();
  if (action === "copy") await copy(ctx, target, stat, to);
  else movePcFile(target, to, {
    ...ctx, checkDispatch() {
      ctx.checkDispatch();
      const current = pcPath(ctx, target, "file").stat;
      if (!current || !sameFile(stat, current)) throw changed();
      pcPath(ctx, to, "new");
    },
  });
  return { action, from: target, to };
}
