import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { repoRoot } from "./repo-paths.mjs";
import { RUN_NAME_RE, selectRunsToRotate } from "../apps/backend/scripts/verify/acceptance-lib.mjs";
export { RUN_NAME_RE };
export const E2E_RUN_NAME_RE = /^e2e-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
const groups = {
  "backend-acceptance": { pattern: RUN_NAME_RE, file: "summary.json" },
  "desktop-e2e": { pattern: E2E_RUN_NAME_RE, file: "gates.json" },
};

function entries(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("ARTIFACT_DIRECTORY_INVALID: " + dir);
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

export function readProtection(root = repoRoot) {
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: root, encoding: "utf8", stdio: "pipe", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  }).split("\0").filter(Boolean);
  const tracked = files.map(f => f.toLowerCase());
  const runs = new Set();
  const references = new Set();
  let scanned = 0;
  function visit(dir) {
    for (const item of entries(dir)) {
      const file = path.join(dir, item.name);
      if (item.isDirectory() && dir !== root) visit(file);
      else if (item.isFile() && /\.md$/i.test(item.name)) scan(file);
    }
  }
  function scan(file) {
    scanned++;
    const content = fs.readFileSync(file, "utf8").replace(/%[0-9a-f]{2}/ig, part => {
      try { return decodeURIComponent(part); } catch { return part; }
    }).replace(/\\+/g, "/").toLowerCase();
    for (const [name, { pattern }] of Object.entries(groups)) {
      for (const match of content.matchAll(new RegExp(pattern.source.slice(1, -1), "gi"))) {
        runs.add(match[0]);
        references.add("test-results/" + name + "/" + match[0]);
      }
    }
    for (const match of content.matchAll(/test-results\/[a-z0-9_./-]+/g)) {
      references.add(path.posix.normalize(match[0]).replace(/\/$/, ""));
    }
  }
  visit(root);
  visit(path.join(root, "docs"));
  for (const file of files.filter(f => f.startsWith("apps/") && /\/readme\.md$/i.test(f))) {
    const absolute = path.join(root, file);
    if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) scan(absolute);
  }
  return { tracked, runs, references, scanned };
}

export function protectedReason(relative, protection) {
  const target = relative.toLowerCase();
  const contains = file => file === target || file.startsWith(target + "/");
  if (protection.tracked.some(contains)) return "git-tracked";
  if (protection.runs.has(path.posix.basename(target))) return "documented";
  for (const ref of protection.references) if (contains(ref)) return "documented";
}

// 只接受明确结束、清单齐全且结果一致的成功报告。损坏、失败或运行中都留在原处。
function classify(dir, group) {
  const file = path.join(dir, groups[group].file);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return "missing-report";
  let report;
  try { report = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return "invalid-report"; }
  if (!report || typeof report !== "object") return "invalid-report";
  if (!report.finishedAt) return "in-progress";
  if (!(Date.parse(report.finishedAt) >= Date.parse(report.startedAt))) return "invalid-report";
  const partial = report.partial === true;
  if (typeof report.partial !== "boolean" || report.complete !== !partial) return "invalid-report";
  if (group === "desktop-e2e") {
    if (report.kind !== "desktop_e2e" || report.passed !== true || report.entryStable !== true) return "failed";
    if (!Array.isArray(report.results) || !report.results.length || report.results.length !== report.selected ||
        (!partial && report.selected !== report.expectedSuiteSize) ||
        new Set(report.results.map(r => r?.name)).size !== report.selected ||
        !report.results.every(r => r?.passed === true && typeof r.name === "string" && !r.timedOut)) return "invalid-report";
  } else {
    if (report.kind !== "implementation_self_validation" || report.sourceUnchanged !== true || report.error ||
        typeof report.tmpRemoved !== "boolean" ||
        report.tmpCleanupError || report.selectedPassed !== true || (!partial && report.passed !== true)) return "failed";
    if (!Array.isArray(report.selectedSteps) || !Array.isArray(report.steps) || !report.steps.length ||
        report.steps.length !== report.selectedSteps.length || new Set(report.selectedSteps).size !== report.steps.length ||
        !report.steps.every((s, i) => s?.passed === true && s.status === "passed" && s.id === report.selectedSteps[i])) return "invalid-report";
  }
  return partial ? "partial" : "full";
}

// 定向和完整各自保留最近 N 份，失败、被引用、运行中和本次运行均不占名额。
export function runInventory(root, group, protection, keep, current) {
  if (!Number.isSafeInteger(keep) || keep < 0) throw Error("ARTIFACT_KEEP_INVALID");
  if (!Object.hasOwn(groups, group)) throw Error("ARTIFACT_GROUP_INVALID");
  const folder = "test-results/" + group;
  const eligible = { full: [], partial: [] };
  const rows = [];
  entries(path.join(root, "test-results"));
  for (const entry of entries(path.join(root, folder)).reverse()) {
    const relative = folder + "/" + entry.name;
    const row = { path: relative, action: "keep" };
    rows.push(row);
    if (!entry.isDirectory() || !groups[group].pattern.test(entry.name)) {
      row.reason = "unclassified";
      continue;
    }
    if (entry.name === current) {
      row.reason = "current";
      continue;
    }
    row.state = classify(path.join(root, relative), group);
    row.reason = protectedReason(relative, protection) ?? row.state;
    if (row.reason !== "full" && row.reason !== "partial") continue;
    eligible[row.state].push(entry.name);
    row.reason = keep ? "recent" : "rotation-disabled";
  }
  if (keep) {
    const older = new Set(Object.values(eligible).flatMap(names =>
      selectRunsToRotate(names, { keep, pattern: groups[group].pattern })));
    for (const row of rows) {
      if (!older.has(path.posix.basename(row.path))) continue;
      row.action = "rotate";
      row.reason = "older-success";
    }
  }
  return rows;
}

// 单独生成的 npm 缓存只处理内容缓存和 npx 安装目录，日志及所有未分类材料留存。
const cacheName = /^(?:[a-z0-9][a-z0-9_-]*-)?npm-cache$/;
const cachePath = /^test-results\/(?:[a-z0-9][a-z0-9_-]*-)?npm-cache\/(?:_cacache|_npx)$/;
const week = 7 * 24 * 60 * 60 * 1000;

function cacheFinished(dir) {
  const logs = entries(path.join(dir, "_logs"));
  return logs.length > 0 && logs.every(item => {
    if (!item.isFile() || !item.name.endsWith("-debug-0.log")) return false;
    const file = path.join(dir, "_logs", item.name);
    if (Date.now() - fs.statSync(file).mtimeMs < week) return false;
    const text = fs.readFileSync(file, "utf8");
    return / verbose exit 0\r?\n\d+ info ok\s*$/.test(text);
  });
}

function cacheShape(dir, name) {
  const content = entries(path.join(dir, name));
  if (!content.length) return false;
  if (name === "_cacache") {
    return ["content-v2", "index-v5"].every(key => content.some(e => e.name === key)) &&
      content.every(e => e.isDirectory() && ["content-v2", "index-v5", "tmp"].includes(e.name));
  }
  return content.every(e => {
    if (!e.isDirectory() || !/^[0-9a-f]{16}$/.test(e.name)) return false;
    const files = entries(path.join(dir, name, e.name));
    return files.length === 3 && files.every(f => f.isDirectory() ? f.name === "node_modules" :
      f.isFile() && ["package.json", "package-lock.json"].includes(f.name));
  });
}

export function reviewInventory(root, protection, includeCaches = true) {
  const rows = [];
  for (const entry of entries(path.join(root, "test-results"))) {
    if (Object.hasOwn(groups, entry.name)) continue;
    const relative = "test-results/" + entry.name;
    const reason = protectedReason(relative, protection);
    const row = { path: relative, action: "keep", reason: reason ?? "unclassified" };
    rows.push(row);
    if (reason || !includeCaches || !entry.isDirectory() || !cacheName.test(entry.name)) continue;
    const dir = path.join(root, relative);
    row.reason = "cache-unverified";
    const children = entries(dir);
    if (children.some(e => e.isSymbolicLink()) || !cacheFinished(dir)) continue;
    row.reason = "keep-npm-logs";
    for (const name of ["_cacache", "_npx"]) {
      if (!children.some(e => e.isDirectory() && e.name === name)) continue;
      const eligible = cacheShape(dir, name);
      rows.push({ path: relative + "/" + name, action: eligible ? "cache" : "keep",
        reason: eligible ? "finished-npm-cache" : "unclassified" });
    }
  }
  return rows;
}

// 预览和执行都从仓库根逐级核对真实路径，遇到联接点或未知对象时整项目标保留。
function describeTree(root, row) {
  const parts = row.path.split("/");
  if (parts.some(part => !part || part === ".." || part === "." || /[\\:]/.test(part))) throw Error("ARTIFACT_OUTSIDE_ROOT");
  const target = path.resolve(root, ...parts);
  if (path.relative(root, target).split(path.sep).join("/") !== row.path) throw Error("ARTIFACT_OUTSIDE_ROOT");
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { blocked: "unsafe-path" };
  }
  if (path.relative(fs.realpathSync(root), fs.realpathSync(target)) !== parts.join(path.sep)) return { blocked: "unsafe-path" };
  const hash = createHash("sha256");
  let bytes = 0, blocked;
  function visit(file) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) { blocked = "unsafe-path"; return; }
    if (row.action === "cache" && Date.now() - stat.mtimeMs < week) blocked = "recent-cache";
    if (row.action !== "legacy" && /\.html?$/i.test(file)) blocked = "html-evidence";
    hash.update(JSON.stringify([path.relative(root, file), stat.ino, stat.size, stat.mtimeMs]));
    if (stat.isFile()) bytes += stat.size;
    else for (const entry of entries(file)) visit(path.join(file, entry.name));
  }
  visit(target);
  return { bytes, signature: hash.digest("hex"), blocked };
}

export function inspectTargets(root, rows) {
  for (const row of rows) {
    if (row.action === "keep") continue;
    const info = describeTree(root, row);
    if (info.blocked) Object.assign(row, { action: "keep", reason: info.blocked });
    else Object.assign(row, { bytes: info.bytes, signature: info.signature });
  }
  return rows;
}

function isRotation(relative) {
  const [base, group, name, ...rest] = relative.split("/");
  return base === "test-results" && !rest.length && Object.hasOwn(groups, group) && groups[group].pattern.test(name);
}

export function removeResult(row) {
  if (!(row.action === "rotate" && isRotation(row.path)) && !(row.action === "cache" && cachePath.test(row.path))) {
    throw Error("ARTIFACT_TARGET_REJECTED: " + row.path);
  }
  const info = describeTree(repoRoot, row);
  if (info.blocked || !info.signature || info.signature !== row.signature) throw Error("ARTIFACT_CHANGED: " + row.path);
  fs.rmSync(path.resolve(repoRoot, row.path), { recursive: true, maxRetries: 10, retryDelay: 100 });
}

export function rotateSuccessfulRuns(group, current, keep) {
  if (keep === 0) return [];
  const rows = runInventory(repoRoot, group, readProtection(), keep, path.basename(current));
  const selected = inspectTargets(repoRoot, rows).filter(row => row.action === "rotate");
  for (const row of selected) removeResult(row);
  return selected.map(row => path.posix.basename(row.path));
}
