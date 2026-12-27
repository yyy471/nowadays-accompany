#!/usr/bin/env node
"use strict";

// 桌面 Electron 离线 E2E 调度器：显式清单、独立临时目录、进程树超时清理。
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { runPattern } = require("./paths.cjs");

const desktop = path.resolve(__dirname, "..", "..");
const e2eDir = path.join(__dirname, "..", "e2e");
const repoRoot = path.resolve(desktop, "..", "..");
const outputRoot = path.join(repoRoot, "test-results", "desktop-e2e");
const distDir = path.join(desktop, "renderer", "dist");
const timeoutMs = Number(process.env.E2E_TIMEOUT_MS ?? "180000");
const poolSize = Math.max(1, Number(process.env.E2E_CONCURRENCY ?? "3"));
const keepRuns = Number(process.env.E2E_KEEP_RUNS ?? "5");
const relationModes = ["base", "slow", "switch", "batch", "inner", "many", "focus"];

const SUITE = [
  "boot-window-intent.e2e.cjs",
  "managed-backend-shutdown.e2e.cjs",
  "managed-backend-diagnostics.e2e.cjs",
  "backend-recovery.e2e.cjs",
  "startup-flow-fixes.e2e.cjs",
  "settings-workspace.e2e.cjs",
  "mobile-devices.e2e.cjs",
  "settings-real-backend.e2e.cjs",
  "user-profile.e2e.cjs",
  "module-export.e2e.cjs",
  "settings-review-fixes.e2e.cjs",
  "relations-desktop.e2e.cjs",
  ...relationModes.map(mode => "relations-review-234.e2e.cjs#" + mode),
  "settings-auto-reload.e2e.cjs",
  "settings-binding-recovery.e2e.cjs",
  "token-usage.e2e.cjs",
  "dialogue-layout.e2e.cjs",
  "stream-cursor-v2.e2e.cjs",
  "ui-lab.e2e.cjs",
  "dl206-stage-frame.e2e.cjs",
  "cross-page-share.e2e.cjs",
  "task-reply-dl208.e2e.cjs",
  "engineering-capsule.e2e.cjs",
  "engineering-executors.e2e.cjs",
  "role-exchanges.e2e.cjs",
  "group-rooms.e2e.cjs",
  "interactive-story.e2e.cjs",
  "extension-ui-slots.e2e.cjs",
  "pack3-entry.e2e.cjs",
  "theme-transition.e2e.cjs",
  "settings-media-sheet.e2e.cjs",
  "settings-sheet-focus.e2e.cjs",
  "workflow-real-backend-chain.e2e.cjs",
  "staged-card-flow.e2e.cjs",
  "settings-v6-behavior.e2e.cjs",
];

// 共享 Electron 会话、精确动画或长等待的用例单独成链，避免与并发池抢时序。
const SERIAL_CHAINS = [
  ["workflow-real-backend-chain.e2e.cjs"],
  [
    "theme-transition.e2e.cjs",
    "settings-media-sheet.e2e.cjs",
    "settings-sheet-focus.e2e.cjs",
  ],
];
const serialNames = new Set(SERIAL_CHAINS.flat());
// v6 断言精确过渡时长；DL-206 断言差分图解码与首帧同帧揭示。两者都最后独占运行，
// 避免同机其他 Electron 实例拉长动画或解码窗口。
const EXCLUSIVE_STEPS = ["settings-v6-behavior.e2e.cjs", "dl206-stage-frame.e2e.cjs"];

// 只允许在当前清单中精确匹配失败项。报告中的字符串不能作为脚本路径或模糊筛选条件。
function failedCases(root, run) {
  const directory = path.join(root, run);
  const file = path.join(directory, "gates.json");
  if (!runPattern.test(run) || !fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error("E2E_FAILED_RUN_INVALID: " + run);
  let report;
  try { report = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw Error("E2E_FAILED_REPORT_INVALID: " + run); }
  const results = report?.results;
  // 全套报告必须收齐当轮清单。定向报告也必须收齐所选项，不能把中途写出的快照用作复跑依据。
  if (report?.kind !== "desktop_e2e" || !Number.isFinite(Date.parse(report.startedAt)) ||
      !Number.isFinite(Date.parse(report.finishedAt)) || Date.parse(report.finishedAt) < Date.parse(report.startedAt) ||
      typeof report.partial !== "boolean" || report.complete !== !report.partial ||
      !Number.isSafeInteger(report.expectedSuiteSize) || report.expectedSuiteSize < report.selected ||
      (!report.partial && report.selected !== report.expectedSuiteSize) || !Array.isArray(results) ||
      results.length !== report.selected || !results.length || new Set(results.map(r => r?.name)).size !== results.length ||
      results.some(r => typeof r?.name !== "string" || typeof r.passed !== "boolean")) {
    throw Error("E2E_FAILED_REPORT_INVALID: " + run);
  }
  const failed = results.filter(r => !r.passed).map(r => r.name);
  if (!failed.length) throw Error("E2E_NO_FAILED_CASES: " + run);
  if (report.passed !== false || report.entryStable !== true) throw Error("E2E_FAILED_REPORT_UNSTABLE: " + run);
  if (failed.some(name => !SUITE.includes(name))) throw Error("E2E_FAILED_CASE_UNKNOWN: " + run);
  return SUITE.filter(name => failed.includes(name));
}

function selectSuite(argv, root = outputRoot) {
  const filters = [];
  let list = false;
  let retryOf;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--list") list = true;
    else if (argument === "--failed" || argument.startsWith("--failed=")) {
      if (retryOf) throw Error("E2E_FAILED_RUN_DUPLICATE");
      retryOf = argument === "--failed" ? argv[++index] : argument.slice("--failed=".length);
      if (!retryOf || retryOf.startsWith("--")) throw Error("E2E_FAILED_RUN_REQUIRED");
    }
    else if (argument === "--filter" || argument.startsWith("--filter=")) {
      const filter = argument === "--filter" ? argv[++index] : argument.slice("--filter=".length);
      if (!filter || filter.startsWith("--")) throw new Error("E2E_FILTER_REQUIRED");
      if (!SUITE.some(name => name.includes(filter))) throw new Error("E2E_FILTER_EMPTY:" + filter);
      filters.push(filter);
    } else {
      throw new Error(`E2E_UNKNOWN_ARGUMENT:${argument}`);
    }
  }
  if (retryOf) {
    if (filters.length) throw Error("E2E_FAILED_WITH_FILTER");
    return { list, filters, retryOf, selected: failedCases(root, retryOf) };
  }
  // 多个专项取并集，仍由原始清单决定顺序、串行链和独占步骤。
  const selected = SUITE.filter(name => !filters.length || filters.some(filter => name.includes(filter)));
  return { list, filters, selected };
}

function hashDist() {
  if (!fs.existsSync(distDir)) throw new Error("E2E_RENDERER_DIST_MISSING");
  const hash = crypto.createHash("sha256");
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && (entry.name === "index.html" || entry.name.endsWith(".js"))) {
        hash.update(path.relative(distDir, target).replaceAll(path.sep, "/"));
        hash.update(fs.readFileSync(target));
      }
    }
  }
  visit(distDir);
  return hash.digest("hex");
}

function uniqueRunDirectory() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(outputRoot, `e2e-${stamp}-${crypto.randomBytes(4).toString("hex")}`);
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } else {
    child.kill("SIGKILL");
  }
}

function runOne(name, runDir, measured) {
  const [file, mode] = name.split("#");
  const caseDir = path.join(runDir, name.replace(/\.cjs$/, ""));
  fs.mkdirSync(caseDir, { recursive: true });
  const log = path.join(runDir, `${name.replace(/\.cjs$/, "")}.log`);
  const fd = fs.openSync(log, "w");
  const env = {
    ...process.env,
    TEMP: path.join(caseDir, "tmp"),
    TMP: path.join(caseDir, "tmp"),
    TMPDIR: path.join(caseDir, "tmp"),
    NOWADAYS_E2E_CASE: name,
    NOWADAYS_E2E_RUN: path.basename(runDir),
  };
  fs.mkdirSync(env.TEMP, { recursive: true });
  delete env.NOWADAYS_REVIEW_OUTPUT;
  delete env.NOWADAYS_APP_ROOT;
  delete env.ELECTRON_RUN_AS_NODE;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  return new Promise((resolve) => {
    let timedOut = false;
    let child;
    try {
      child = spawn(process.execPath, [path.join(e2eDir, file), ...(mode ? [mode] : [])], {
        cwd: desktop,
        env,
        stdio: measured ? ["ignore", fd, fd, "ipc"] : ["ignore", fd, fd],
        windowsHide: true,
      });
      if (measured) child.once("message", message => {
        if (message === "cold-boot-measured") measured();
      });
    } catch (error) {
      fs.closeSync(fd);
      resolve({ name, passed: false, error: error.message, startedAt, finishedAt: new Date().toISOString(), ms: 0 });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ name, passed: false, error: error.message, timedOut, startedAt, finishedAt: new Date().toISOString(), ms: Date.now() - started });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
      const passed = code === 0 && !timedOut;
      if (passed) {
        try {
          fs.rmSync(caseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        } catch { /* 临时目录残留留待 clean-artifacts 清理 */ }
      }
      resolve({
        name,
        passed,
        exitCode: code,
        signal,
        timedOut,
        startedAt,
        finishedAt: new Date().toISOString(),
        ms: Date.now() - started,
      });
      console.log(JSON.stringify({ event: "e2e_finished", name, passed, ms: Date.now() - started }));
    });
  });
}

// 进程启动争用会污染冷启动的 300ms 测量。只提前启动该用例一次，仍在原池中收取结果。
// 测量前失败或子进程提前退出时同样放行其他用例，并保留本项的失败。
async function prepareLaunch(pool, dir, launch = runOne) {
  const name = "boot-window-intent.e2e.cjs";
  if (!pool.includes(name)) return launch;
  const measured = Promise.withResolvers();
  const running = launch(name, dir, measured.resolve);
  await Promise.race([running, measured.promise]);
  return (item, runDir) => item === name ? running : launch(item, runDir);
}

async function runPool(names, runDir, limit, launch = runOne) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < names.length) {
      const name = names[next];
      next += 1;
      results.push(await launch(name, runDir));
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, names.length) }, worker));
  return results;
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("NODE_24_REQUIRED");
  if (!Number.isSafeInteger(keepRuns) || keepRuns < 0) throw new Error("E2E_KEEP_RUNS_INVALID");
  const { list, filters, retryOf, selected } = selectSuite(process.argv.slice(2));
  const files = new Set(SUITE.map(name => name.split("#")[0]));
  const disk = fs.readdirSync(e2eDir).filter(file => file.endsWith(".e2e.cjs"));
  const missing = [...disk.filter(file => !files.has(file)), ...[...files].filter(file => !disk.includes(file))];
  if (missing.length || new Set(SUITE).size !== SUITE.length) throw new Error("E2E_SUITE_MISMATCH:" + missing.join(","));
  const expectedSuiteSize = SUITE.length;
  if (list) {
    for (const name of selected) console.log(`${name}${serialNames.has(name) ? " (serial)" : ""}`);
    return;
  }
  if (selected.length === 0) throw new Error("E2E_FILTER_EMPTY");
  fs.mkdirSync(outputRoot, { recursive: true });
  const runDir = uniqueRunDirectory();
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(runDir, "artifacts"));
  const beforeHash = hashDist();
  const summary = {
    kind: "desktop_e2e",
    startedAt: new Date().toISOString(),
    node: process.version,
    partial: !!retryOf || filters.length > 0,
    retryOf,
    filter: filters.join(",") || null,
    filters,
    expectedSuiteSize,
    artifacts: "artifacts",
    selected: selected.length,
    entryHash: beforeHash,
    concurrency: poolSize,
    results: [],
    passed: false,
  };
  const summaryFile = path.join(runDir, "gates.json");
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ event: "e2e_started", runDirectory: runDir, selected: selected.length }));

  const selectedSerialChains = SERIAL_CHAINS
    .map((chain) => chain.filter((name) => selected.includes(name)))
    .filter((chain) => chain.length);
  const serialSelected = new Set(selectedSerialChains.flat());
  const exclusive = selected.filter((name) => EXCLUSIVE_STEPS.includes(name));
  const pool = selected.filter((name) => !serialSelected.has(name) && !exclusive.includes(name));

  if (poolSize === 1) {
    summary.results = await runPool(selected, runDir, 1);
  } else {
    const launch = await prepareLaunch(pool, runDir);
    const [chains, pooled] = await Promise.all([
      Promise.all(selectedSerialChains.map((chain) => runPool(chain, runDir, 1))),
      runPool(pool, runDir, poolSize, launch),
    ]);
    const exclusiveResults = await runPool(exclusive, runDir, 1);
    summary.results = [...chains.flat(), ...pooled, ...exclusiveResults];
  }
  const afterHash = hashDist();
  for (const item of summary.results) {
    item.log = item.name.replace(/\.cjs$/, "") + ".log";
    const diagnostic = "artifacts/failures/" + item.name + "/state.json";
    if (!item.passed && fs.existsSync(path.join(runDir, diagnostic))) item.diagnostic = diagnostic;
  }
  summary.entryStable = beforeHash === afterHash;
  summary.complete = !summary.partial && summary.results.length === expectedSuiteSize;
  summary.finishedAt = new Date().toISOString();
  summary.passed = summary.results.length === selected.length &&
    summary.results.every((result) => result.passed) && summary.entryStable;
  summary.rotatedRuns = [];
  if (summary.passed && keepRuns > 0) {
    try {
      const { rotateSuccessfulRuns } = await import("../../../../scripts/artifact-policy.mjs");
      summary.rotatedRuns = rotateSuccessfulRuns("desktop-e2e", runDir, keepRuns);
    } catch (error) {
      summary.rotationError = String(error.message ?? error);
      console.warn("E2E_ROTATION_SKIPPED", summary.rotationError);
    }
  }
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    event: "e2e_completed",
    passed: summary.passed,
    complete: summary.complete,
    passedCount: summary.results.filter((result) => result.passed).length,
    total: summary.results.length,
    report: summaryFile,
  }));
  if (!summary.passed) {
    process.exitCode = 1;
    if (summary.entryStable && summary.results.some(item => !item.passed)) {
      console.error("单独复跑失败项：node scripts/verify.mjs e2e --failed " + path.basename(runDir));
    }
  }
}

module.exports = { selectSuite, prepareLaunch };
if (require.main === module) main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
