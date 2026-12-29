import { lstatSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import { AppError } from "../../domain/errors.js";

export interface PcOperation {
  inputClock?: { last?: number; relist?: boolean };
  appRoot: string;
  workspaceDir: string;
  signal: AbortSignal;
  checkDispatch(): void;
  onDispatch(): void;
  visionSupported: boolean;
}

export const unsafePath = () => new AppError(403, "PC_PATH_DENIED", "仅支持普通本地路径，不能使用受保护目录、链接、设备或执行文件。");
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\..*)?$/iu;
const reserved = /^(?:\.|\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.git|\.codex|\.azure|\.kube|\.npmrc|\.netrc|\.docker|id_(?:rsa|ed25519|ecdsa)|AppData|ProgramData|Startup|System Volume Information|\$Recycle\.Bin|Windows|Program Files(?: \(x86\))?)$/iu;
const executable = /\.(?:exe|com|scr|dll|sys|ms[ipc]|cpl|reg|bat|cmd|ps[12]|ps[dm]1|vbs?|vbe|[mj]s|[cm]js|jse|ws[fh]|hta|lnk|url|scf|inf|jar|sh|pyw?|pl|rb|ahk|rdp|pfx|p12|pem|key)$/iu;
const comparison = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
function within(target: string, root: string) {
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

export function pcPath(ctx: PcOperation, raw: string, kind: "file" | "directory" | "new" | "any") {
  ctx.signal.throwIfAborted();
  // Windows 的盘符相对路径、设备名、短文件名和尾随点可能映射到另一份文件。
  if (!raw.trim() || /^[\\/]{2}/u.test(raw) || (process.platform === "win32" && /^(?:[\\/]|[a-z]:(?![\\/]))/iu.test(raw)))
    throw unsafePath();
  const parts = raw.slice(path.parse(raw).root.length).split(/[\\/]/u);
  if (parts.some(p => p && p !== "." && (/[. ]$|[:*?"<>|\p{Cc}]|~\d/iu.test(p) || device.test(p.trim()))))
    throw unsafePath();
  const target = path.resolve(ctx.workspaceDir, raw);
  const root = path.parse(target).root;
  const workspace = within(target, ctx.workspaceDir);
  if ((!workspace && within(target, ctx.appRoot)) || (target === root && kind === "new")) throw unsafePath();
  const relative = path.relative(workspace ? ctx.workspaceDir : root, target);
  if (relative && (relative.split(path.sep).some(p => reserved.test(p)) || executable.test(relative))) throw unsafePath();
  let current = root;
  let stat: Stats | undefined;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (kind === "new" && current === target) {
        const parent = path.dirname(target);
        if (comparison(realpathSync.native(parent)) !== comparison(parent)) throw unsafePath();
        return { target, stat: undefined };
      }
      throw new AppError(404, "PC_PATH_NOT_FOUND", "找不到指定路径，请先核对父目录。");
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
      throw unsafePath();
  }
  if (!stat || comparison(realpathSync.native(target)) !== comparison(target)) throw unsafePath();
  if (kind === "new") throw new AppError(409, "PC_PATH_EXISTS", "同名路径已存在，请选用新的名称。");
  if ((kind === "directory" && !stat.isDirectory()) || (kind === "file" && !stat.isFile()))
    throw new AppError(400, "PC_PATH_KIND", "此操作的路径类型不匹配。");
  return { target, stat };
}

export function sameFile(a: Stats, b: Stats) {
  return a.isFile() && b.isFile() && a.ino === b.ino && a.dev === b.dev && b.nlink === 1 &&
    a.size === b.size && a.mtimeMs === b.mtimeMs;
}
