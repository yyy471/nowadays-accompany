import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./repo-paths.mjs";

const digest = data => createHash("sha256").update(data).digest("hex");
const baselinePath = root => path.join(root, "test-results", "verify", "last-pass.json");
const excluded = /^apps\/backend\/secrets\//i;

function workspaceFiles(root) {
  const names = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  return new Set(names.split("\0").filter(file => file && !excluded.test(file)));
}

// 指定路径仅接受仓库内的文件，允许显式检查本轮已移除的旧路径。不能把错字当成无差异。
export function requestedFiles(paths, changes, root = repoRoot) {
  const known = workspaceFiles(root);
  return [...new Set(paths.map(input => {
    const file = input.replaceAll("\\", "/").replace(/^\.\//, "");
    if (excluded.test(file) || (!known.has(file) && !changes.includes(file))) throw Error("VERIFY_FILE_UNKNOWN: " + input);
    return file;
  }))].sort();
}

// 按工作树实际内容比较。只存相对路径和摘要，涵盖跨提交、未跟踪、撤销、改名和删除。
export function captureInputs(root = repoRoot) {
  const names = workspaceFiles(root);
  const files = Object.create(null);
  for (const name of [...names].sort()) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw Error("VERIFY_INPUT_UNSUPPORTED: " + name);
    files[name] = digest(fs.readFileSync(file));
  }
  const installed = ["", "apps/backend", "apps/pi-mcp", "apps/desktop", "apps/desktop/renderer"].map(dir => {
    const lock = path.join(root, dir, "node_modules", ".package-lock.json");
    return fs.existsSync(lock) ? digest(fs.readFileSync(lock)) : null;
  });
  const runtime = [process.version, process.platform, process.arch, ...installed].join("/");
  const inputs = { version: 1, runtime, files };
  return { ...inputs, checksum: digest(JSON.stringify(inputs)) };
}

export function sinceLastPass(current, root = repoRoot) {
  const full = fallback => ({ files: [], fallback });
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(baselinePath(root), "utf8"));
  } catch (error) {
    return full(error.code === "ENOENT" ? "尚无通过记录" : "通过记录无法读取");
  }
  const { version, runtime, files, checksum } = previous ?? {};
  if (version !== current.version || !files || checksum !== digest(JSON.stringify({ version, runtime, files }))) {
    return full("通过记录无效或格式已变");
  }
  if (runtime !== current.runtime) return full("运行环境或已安装依赖变化");
  const names = new Set([...Object.keys(files), ...Object.keys(current.files)]);
  const changed = [...names].filter(name => files[name] !== current.files[name]).sort();
  const selector = changed.find(name => /^scripts\/verify(?:-.*)?\.mjs$/.test(name) && !name.endsWith(".test.mjs"));
  if (selector) return full("选测逻辑变化 " + selector);
  return { files: changed };
}

// 不合并并发运行的局部结果。即使另一轮先写入，也只保存完整且实际验过的同一份快照。
export function savePass(before, after, root = repoRoot) {
  if (before.checksum !== after.checksum) return false;
  const target = baselinePath(root);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = target + "." + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(before), { flag: "wx" });
  fs.renameSync(temp, target);
  return true;
}
