import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { normalizeWorkspacePath } from "../worker-helpers.mjs";

const string = { type: "string" };
const positive = { type: "integer", minimum: 1 };
const schema = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const text = value => ({ content: [{ type: "text", text: value }] });
const maxDraftBytes = 128 * 1024 * 1024;

function decode(bytes) {
  if (!isUtf8(bytes) || bytes.includes(0)) throw Error("PI_WORKSPACE_TEXT_REQUIRED");
  return bytes.toString("utf8");
}

function readResult(bytes, offset, limit) {
  if (![offset, limit].every(n => Number.isSafeInteger(n) && n > 0)) throw Error("PI_READ_RANGE_INVALID");
  const mime = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? "image/jpeg" :
    bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png" :
    /^GIF8[79]a/.test(bytes.toString("latin1", 0, 6)) ? "image/gif" :
    bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" ? "image/webp" : null;
  if (mime) {
    if (bytes.length > 5 * 1024 * 1024) throw Error("PI_READ_IMAGE_LIMIT");
    return { content: [{ type: "image", mimeType: mime, data: bytes.toString("base64") }] };
  }
  // 不拆分整份大文档，续读从下一行开始。
  const source = decode(bytes);
  let start = 0;
  for (let line = 1; line < offset; line++) {
    start = source.indexOf("\n", start) + 1;
    if (!start) throw Error("PI_READ_RANGE_INVALID");
  }
  let end = start, count = 0, size = 0;
  while (end < source.length && count < Math.min(limit, 2000)) {
    const newline = source.indexOf("\n", end);
    const next = newline === -1 ? source.length : newline + 1;
    size += Buffer.byteLength(source.slice(end, next));
    if (size > 50 * 1024) {
      if (!count) throw Error("PI_READ_LINE_LIMIT");
      break;
    }
    end = next;
    count++;
  }
  const suffix = end < source.length ? "\n[Continue with offset=" + (offset + count) + "]" : "";
  return text(source.slice(start, end) + suffix);
}

// 所有替换基于同一份原文定位。任一项缺失、重复或重叠则整批拒绝，保留 BOM 与换行习惯。
function replaceText(source, edits) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 256) throw Error("PI_EDIT_INVALID");
  const lf = value => value.replaceAll("\r\n", "\n");
  const original = lf(source);
  const ranges = edits.map(edit => {
    if (typeof edit?.oldText !== "string" || !edit.oldText || typeof edit.newText !== "string") throw Error("PI_EDIT_INVALID");
    const needle = lf(edit.oldText);
    const start = original.indexOf(needle);
    if (start < 0) throw Error("PI_EDIT_NOT_FOUND");
    if (original.indexOf(needle, start + 1) !== -1) throw Error("PI_EDIT_AMBIGUOUS");
    return { start, end: start + needle.length, replacement: lf(edit.newText) };
  }).sort((a, b) => a.start - b.start);
  // 匹配用 LF，写回时只转换新增片段。混合行尾文件的其余字节不变。
  let cursor = 0, raw = 0, result = "";
  const crlf = source.includes("\r\n");
  const advance = end => {
    if (!crlf) { raw = cursor = end; return; }
    while (cursor < end) {
      raw += source.startsWith("\r\n", raw) ? 2 : 1;
      cursor++;
    }
  };
  for (const range of ranges) {
    if (range.start < cursor) throw Error("PI_EDIT_OVERLAP");
    const previous = raw;
    advance(range.start);
    result += source.slice(previous, raw) + (crlf ? range.replacement.replaceAll("\n", "\r\n") : range.replacement);
    advance(range.end);
  }
  result += source.slice(raw);
  if (result === source) throw Error("PI_EDIT_UNCHANGED");
  return result;
}

// Pi 自定义工具和 CLI 的 MCP 桥共用参数、执行与边界检查。
export async function workspaceTools(cwd) {
  const root = await fs.realpath(cwd);
  function requireInside(target) {
    const relative = path.relative(root, target);
    if (process.platform === "win32" && relative.includes(":")) throw Error("PI_WORKSPACE_PATH_DENIED");
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw Error("PI_WORKSPACE_PATH_DENIED");
  }
  async function checked(target) {
    requireInside(target);
    // 新文件可缺少多级父目录。悬空链接由 realpath 拒绝。
    const stat = await fs.lstat(target).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat) {
      return path.join(await checked(path.dirname(target)), path.basename(target));
    }
    const real = await fs.realpath(target);
    requireInside(real);
    const finalStat = await fs.stat(real);
    if (!finalStat.isDirectory() && (!finalStat.isFile() || finalStat.nlink !== 1)) throw Error("PI_WORKSPACE_PATH_DENIED");
    return real;
  }
  async function load(file, signal) {
    const info = await fs.stat(file);
    if (!info.isFile()) throw Error("PI_WORKSPACE_PATH_DENIED");
    if (info.size > maxDraftBytes) throw Error("ENGINEERING_DRAFT_LIMIT");
    return fs.readFile(file, { signal });
  }
  async function save(file, content, signal) {
    if (typeof content !== "string") throw Error("PI_WRITE_INVALID");
    if (Buffer.byteLength(content) > maxDraftBytes) throw Error("ENGINEERING_DRAFT_LIMIT");
    signal?.throwIfAborted();
    await fs.mkdir(await checked(path.dirname(file)), { recursive: true });
    // 取消或写入失败时不截断旧稿。临时文件仅在目标目录创建，提交前再次核对边界。
    const target = await checked(file);
    const staging = path.join(path.dirname(target), ".draft-" + randomUUID());
    const handle = await fs.open(staging, "wx");
    try {
      try { await handle.writeFile(content, { signal }); }
      finally { await handle.close(); }
      if (await checked(target) !== target) throw Error("PI_WORKSPACE_PATH_DENIED");
      signal?.throwIfAborted();
      await fs.rename(staging, target);
    } catch (error) {
      await fs.unlink(staging).catch(() => {});
      throw error;
    }
    const relative = path.relative(root, target).split(path.sep).join("/");
    return text("Wrote " + Buffer.byteLength(content) + " bytes to " + JSON.stringify(relative));
  }
  const read = {
    name: "read", label: "read", description: "Read a draft text file or image. Text offset starts at line 1, limit is a line count.",
    parameters: schema({ path: string, offset: positive, limit: positive }, ["path"]),
    async execute(_id, { path: name, offset = 1, limit = 2000 }, signal) {
      const file = await checked(normalizeWorkspacePath(name, root));
      return readResult(await load(file, signal), offset, limit);
    },
  };
  const write = {
    name: "write", label: "write", description: "Create or overwrite a UTF-8 draft file, including missing directories.",
    parameters: schema({ path: string, content: string }),
    async execute(_id, { path: name, content }, signal) {
      return save(await checked(normalizeWorkspacePath(name, root)), content, signal);
    },
  };
  const edit = {
    name: "edit", label: "edit", description: "Replace unique, non-overlapping oldText fragments in the original draft file with newText.",
    parameters: schema({ path: string, edits: { type: "array", minItems: 1, maxItems: 256, items: schema({ oldText: string, newText: string }) } }),
    async execute(_id, { path: name, edits }, signal) {
      const file = await checked(normalizeWorkspacePath(name, root));
      const source = decode(await load(file, signal));
      return save(file, replaceText(source, edits), signal);
    },
  };
  const draftTest = {
    name: "draft_test", label: "draft_test", description: "Run a JavaScript test file in the draft workspace.",
    parameters: { type: "object", properties: { file: { type: "string" } }, required: ["file"], additionalProperties: false },
    async execute(_id, { file }, signal) {
      if (!file || path.isAbsolute(file) || !/\.(?:js|mjs)$/i.test(file)) throw Error("PI_WORKSPACE_PATH_DENIED");
      const target = await checked(path.resolve(root, file));
      const relativeTarget = path.relative(root, target);
      if (/[{}*?!]|[@+]\(/.test(relativeTarget)) throw Error("PI_WORKSPACE_PATH_DENIED");
      const testPattern = relativeTarget.replace(/[[\]]/g, character => character === "[" ? "[[]" : "[]]");
      const stat = await fs.stat(target).catch(() => { throw Error("PI_WORKSPACE_PATH_DENIED"); });
      if (!stat.isFile() || stat.nlink > 1 || !/\.(?:js|mjs)$/i.test(target)) throw Error("PI_WORKSPACE_PATH_DENIED");
      if (signal?.aborted) throw Error("PI_DRAFT_TEST_CANCELLED");
      const temp = await fs.mkdtemp(path.join(root, ".pi-test-tmp-"));
      try { return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--permission", "--allow-fs-read=" + root, "--allow-fs-write=" + root,
          "--test", "--test-isolation=none", "--", testPattern], { cwd: root, shell: false, windowsHide: true,
          env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            HOME: "", USERPROFILE: "", HOMEDRIVE: "", HOMEPATH: "", APPDATA: "", LOCALAPPDATA: "", PATH: "", NODE_OPTIONS: "", NODE_V8_COVERAGE: "", TEMP: temp, TMP: temp } });
        let output = Buffer.alloc(0), reason;
        const stop = value => { if (!reason) { reason = value; child.kill("SIGKILL"); } };
        const timer = setTimeout(() => stop("PI_DRAFT_TEST_TIMEOUT"), 30000);
        const abort = () => stop("PI_DRAFT_TEST_CANCELLED");
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
          const remaining = 65536 - output.length;
          output = Buffer.concat([output, chunk.subarray(0, Math.max(0, remaining))]);
          if (chunk.length > remaining) stop("PI_DRAFT_TEST_OUTPUT_LIMIT");
        });
        child.once("error", error => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); });
        child.once("close", code => {
          clearTimeout(timer); signal?.removeEventListener("abort", abort);
          if (reason) reject(Error(reason));
          else {
            const text = output.toString("utf8");
            resolve({ content: [{ type: "text", text: `Exit code: ${code ?? "signal"}\n${text}` }], details: { exitCode: code } });
          }
        });
      }); } finally { await fs.rm(temp, { recursive: true, force: true }); }
    },
  };
  return [read, write, edit, draftTest];
}
