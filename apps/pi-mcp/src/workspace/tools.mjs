import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { normalizeWorkspacePath } from "../worker-helpers.mjs";

// SDK 已展开 ~、@ 和相对路径，在真实文件操作处检查最终路径。
export async function workspaceTools(cwd, { createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition }) {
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
    if (finalStat.isFile() && finalStat.nlink > 1) throw Error("PI_WORKSPACE_PATH_DENIED");
    return real;
  }
  const read = createReadToolDefinition(root);
  const executeRead = read.execute;
  read.execute = async (id, args, signal, update, ctx) => {
    const file = await checked(normalizeWorkspacePath(args.path, root));
    await fs.access(file);
    return executeRead(id, { ...args, path: pathToFileURL(file).href }, signal, update, { ...ctx, cwd: root });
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
  const writeFile = async (target, content) => fs.writeFile(await checked(target), content);
  return [
    read,
    createWriteToolDefinition(root, { operations: { writeFile, mkdir: async dir => fs.mkdir(await checked(dir), { recursive: true }) } }),
    createEditToolDefinition(root, { operations: { writeFile, readFile: async file => fs.readFile(await checked(file)),
      access: async file => fs.access(await checked(file), fs.constants.R_OK | fs.constants.W_OK) } }),
    draftTest,
  ];
}
