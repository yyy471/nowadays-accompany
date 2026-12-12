#!/usr/bin/env node
"use strict";

// 桌面 Electron 离线 E2E 调度器：显式清单、独立临时目录、进程树超时清理。
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const desktop = path.resolve(__dirname, "..", "..");
const e2eDir = path.join(__dirname, "..", "e2e");
const repoRoot = path.resolve(desktop, "..", "..");
const outputRoot = path.join(repoRoot, "test-results", "desktop-e2e");
const distDir = path.join(desktop, "renderer", "dist");
const timeoutMs = Number(process.env.E2E_TIMEOUT_MS ?? "180000");
const poolSize = Math.max(1, Number(process.env.E2E_CONCURRENCY ?? "3"));
const keepRuns = Math.max(0, Number(process.env.E2E_KEEP_RUNS ?? "5"));
const relationModes = ["base", "slow", "switch", "batch", "inner", "many", "focus"];

const SUITE = [
  "boot-window-intent.e2e.cjs",
  "managed-backend-shutdown.e2e.cjs",
  "managed-backend-diagnostics.e2e.cjs",
  "backend-recovery.e2e.cjs",
  "startup-flow-fixes.e2e.cjs",
  "settings-workspace.e2e.cjs",
  "settings-real-backend.e2e.cjs",
  "module-export.e2e.cjs",
  "settings-review-fixes.e2e.cjs",
  "relations-desktop.e2e.cjs",
  ...relationModes.map(mode => "relations-review-234.e2e.cjs#" + mode),
  "settings-auto-reload.e2e.cjs",
  "settings-binding-recovery.e2e.cjs",
  "token-usage.e2e.cjs",
  "dialogue-layout.e2e.cjs",
  "ui-lab.e2e.cjs",
  "dl206-stage-frame.e2e.cjs",
  "cross-page-share.e2e.cjs",
  "task-reply-dl208.e2e.cjs",
  "engineering-capsule.e2e.cjs",
  "engineering-executors.e2e.cjs",
  "role-exchanges.e2e.cjs",
  "group-rooms.e2e.cjs",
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

function parseArgs(argv) {
  const options = { filter: null, list: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--list") options.list = true;
    else if (argument === "--filter" || argument.startsWith("--filter=")) {
      options.filter = argument === "--filter" ? argv[++index] : argument.slice("--filter=".length);
      if (!options.filter) throw new Error("E2E_FILTER_REQUIRED");
    } else {
      throw new Error(`E2E_UNKNOWN_ARGUMENT:${argument}`);
    }
  }
  return options;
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

function rotateRuns(current) {
  if (keepRuns === 0 || !fs.existsSync(outputRoot)) return [];
  const pattern = /^e2e-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
  const runs = fs.readdirSync(outputRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left));
  const removed = [];
  for (const name of runs.slice(keepRuns)) {
    if (path.join(outputRoot, name) === current) continue;
    fs.rmSync(path.join(outputRoot, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    removed.push(name);
  }
  return removed;
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } else {
    child.kill("SIGKILL");
  }
}

function runOne(name, runDir) {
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
        stdio: ["ignore", fd, fd],
        windowsHide: true,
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

async function runPool(names, runDir, limit) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < names.length) {
      const name = names[next];
      next += 1;
      results.push(await runOne(name, runDir));
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, names.length) }, worker));
  return results;
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("NODE_24_REQUIRED");
  const options = parseArgs(process.argv.slice(2));
  const files = new Set(SUITE.map(name => name.split("#")[0]));
  const disk = fs.readdirSync(e2eDir).filter(file => file.endsWith(".e2e.cjs"));
  const missing = [...disk.filter(file => !files.has(file)), ...[...files].filter(file => !disk.includes(file))];
  if (missing.length || new Set(SUITE).size !== SUITE.length) throw new Error("E2E_SUITE_MISMATCH:" + missing.join(","));
  const expectedSuiteSize = SUITE.length;
  if (options.list) {
    for (const name of SUITE) console.log(`${name}${serialNames.has(name) ? " (serial)" : ""}`);
    return;
  }
  const selected = options.filter ? SUITE.filter((name) => name.includes(options.filter)) : [...SUITE];
  if (selected.length === 0) throw new Error("E2E_FILTER_EMPTY");
  fs.mkdirSync(outputRoot, { recursive: true });
  const runDir = uniqueRunDirectory();
  fs.mkdirSync(runDir, { recursive: true });
  const beforeHash = hashDist();
  const summary = {
    kind: "desktop_e2e",
    startedAt: new Date().toISOString(),
    node: process.version,
    partial: Boolean(options.filter),
    filter: options.filter,
    expectedSuiteSize,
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
    const [chains, pooled] = await Promise.all([
      Promise.all(selectedSerialChains.map((chain) => runPool(chain, runDir, 1))),
      runPool(pool, runDir, poolSize),
    ]);
    const exclusiveResults = await runPool(exclusive, runDir, 1);
    summary.results = [...chains.flat(), ...pooled, ...exclusiveResults];
  }
  const afterHash = hashDist();
  summary.entryStable = beforeHash === afterHash;
  summary.complete = !summary.partial && summary.results.length === expectedSuiteSize;
  summary.finishedAt = new Date().toISOString();
  summary.passed = summary.results.length === selected.length &&
    summary.results.every((result) => result.passed) && summary.entryStable;
  summary.rotatedRuns = rotateRuns(runDir);
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    event: "e2e_completed",
    passed: summary.passed,
    complete: summary.complete,
    passedCount: summary.results.filter((result) => result.passed).length,
    total: summary.results.length,
    report: summaryFile,
  }));
  if (!summary.passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
