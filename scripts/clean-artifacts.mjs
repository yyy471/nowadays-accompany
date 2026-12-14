#!/usr/bin/env node
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-paths.mjs";
import { inspectTargets, protectedReason, readProtection, removeResult, reviewInventory, runInventory } from "./artifact-policy.mjs";

const LEGACY_RELATIVE_PATHS = [
  ".cache",
  "node_modules",
  "release",
  ".nowadays-review",
  ".archify",
  "prototypes/p0/.runtime",
  "prototypes/p0/node_modules",
  "desktop/renderer",
  "desktop-dist",
  "dist",
  "release-build",
  ".packaging",
  ".packaging-28948",
];

export function parseArgs(argv) {
  const options = { apply: false, legacy: false, testResults: false, keepRuns: 5, caches: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--dry-run") options.apply = false;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--legacy") options.legacy = true;
    else if (arg === "--test-results") options.testResults = true;
    else if (arg === "--cache-only") options.cacheOnly = true;
    else if (arg === "--no-prune-review-bloat") options.caches = false;
    else if (arg === "--prune-review-bloat") options.caches = true;
    else if (arg === "--protect-status-refs") continue;
    else if (arg === "--no-protect-status-refs") throw Error("ARTIFACT_PROTECTION_REQUIRED");
    else if (arg === "--keep-runs" || arg.startsWith("--keep-runs=")) {
      const value = arg === "--keep-runs" ? argv[++i] : arg.slice("--keep-runs=".length);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error("ARTIFACT_KEEP_INVALID");
      options.keepRuns = Number(value);
    } else if (arg === "--expect") {
      options.expect = argv[++i];
      if (!/^[a-f0-9]{64}$/.test(options.expect)) throw Error("ARTIFACT_EXPECT_INVALID");
    } else throw Error("ARTIFACT_ARGUMENT_INVALID: " + arg);
  }
  if (options.cacheOnly && (options.legacy || !options.caches)) throw Error("ARTIFACT_SCOPE_CONFLICT");
  if (!options.legacy) options.testResults = true;
  return options;
}

export function planCleanup(options) {
  const protection = readProtection();
  const rows = [];
  if (options.legacy) {
    for (const relative of LEGACY_RELATIVE_PATHS) {
      const dir = path.resolve(repoRoot, relative);
      if (!fs.existsSync(dir)) continue;
      const reason = protectedReason(relative, protection);
      rows.push({ path: relative, action: reason ? "keep" : "legacy", reason: reason ?? "legacy" });
    }
  }
  if (options.testResults) {
    rows.push(...reviewInventory(repoRoot, protection, options.caches));
    for (const group of ["backend-acceptance", "desktop-e2e"]) {
      rows.push(...runInventory(repoRoot, group, protection, options.cacheOnly ? 0 : options.keepRuns));
    }
  }
  inspectTargets(repoRoot, rows);
  const targets = rows.filter(row => row.action !== "keep");
  return {
    scannedDocuments: protection.scanned, documentedRuns: protection.runs.size,
    retained: rows.length - targets.length, count: targets.length,
    bytes: targets.reduce((sum, row) => sum + row.bytes, 0),
    digest: createHash("sha256").update(JSON.stringify(targets)).digest("hex"),
    rows,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log([
      "node scripts/clean-artifacts.mjs [选项]",
      "默认仅预览测试产物。--json 导出完整清单，含保留理由、字节数与候选摘要。",
      "--test-results  检查测试产物，完整和定向成功记录分别保留最近 N 份。",
      "--keep-runs N   每类额外保留数量，默认 5，设为 0 关闭整轮清理。",
      "--cache-only    只选成功且闲置至少一周的独立 npm 缓存，保留日志。",
      "--no-prune-review-bloat  不处理 npm 缓存。未分类和文档引用材料始终保留。",
      "--legacy        另选旧目录白名单，须显式指定。可与 --test-results 合用。",
      "--dry-run       仅预览。--apply 实际执行。可加 --expect <digest> 拒绝清单变化。",
    ].join("\n"));
    return;
  }

  const plan = planCleanup(options);
  if (options.expect && options.expect !== plan.digest) throw Error("ARTIFACT_PLAN_CHANGED");
  const targets = plan.rows.filter(row => row.action !== "keep");
  if (!options.json) {
    console.log(options.apply ? "实际执行" : "仅预览，不删除文件");
    for (const row of targets) console.log("[" + row.action + "] " + row.path + " (" + row.bytes + " B)");
    console.log("候选 " + plan.count + " 项，合计 " + (plan.bytes / 2 ** 20).toFixed(2) +
      " MiB，保留 " + plan.retained + " 项。--json 查看全部原因。");
    console.log("digest " + plan.digest);
  }
  if (options.apply) {
    // 重新读取引用、Git 状态、成功日志和目标元数据，不从外部清单接收任何删除路径。
    if (planCleanup(options).digest !== plan.digest) throw Error("ARTIFACT_PLAN_CHANGED");
    for (const row of targets) {
      if (row.action === "legacy") {
        if (!options.legacy || !LEGACY_RELATIVE_PATHS.includes(row.path)) throw Error("ARTIFACT_LEGACY_REJECTED");
        const [checked] = inspectTargets(repoRoot, [{ path: row.path, action: "legacy" }]);
        if (!checked.signature || checked.signature !== row.signature) throw Error("ARTIFACT_CHANGED");
        fs.rmSync(path.resolve(repoRoot, row.path), { recursive: true, maxRetries: 3 });
      } else removeResult(row);
    }
    if (!options.json) console.log("已删除 " + targets.length + " 项。");
  }
  if (options.json) console.log(JSON.stringify({ applied: options.apply, ...plan }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
