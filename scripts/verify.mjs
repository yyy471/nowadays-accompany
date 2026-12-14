#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { backendDir, desktopDir, localNode24Exe, piMcpDir, rendererDir, repoRoot, toolsDir } from "./repo-paths.mjs";
import { ensureToolsDirectories } from "./ensure-tools.mjs";
import { changedFiles, createPlan, executePlan, parseArgs } from "./verify-plan.mjs";
import { captureInputs, requestedFiles, savePass, sinceLastPass } from "./verify-inputs.mjs";
import { makeReport, reviewHistory, saveReport, stepReader, formatHistory } from "./verify-report.mjs";

const baseEnv = {
  ...process.env,
  NODE_COMPILE_CACHE: path.join(toolsDir, "compile-cache"),
  NO_COLOR: "1",
};

if (Number(process.versions.node.split(".")[0]) < 24) {
  const result = spawnSync(localNode24Exe, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    cwd: repoRoot, env: baseEnv, stdio: "inherit", windowsHide: true,
  });
  if (result.error) console.error("需要 Node 24", result.error.message);
  process.exit(result.status ?? 1);
}

const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
function command({ id, tests, args, full }) {
  switch (id) {
    case "docs": return [repoRoot, "scripts/check-docs.mjs"];
    case "hygiene": return [repoRoot, "scripts/check-repo-hygiene.mjs"];
    case "verify-tests": return [repoRoot, "--test", ...tests];
    case "backend-delivery-tests": return [backendDir, "--test", ...tests];
    case "backend-skill": return [backendDir, "scripts/build-skill.mjs"];
    case "backend-typecheck": return [backendDir, "node_modules/typescript/bin/tsc", "--noEmit"];
    case "backend-tests": {
      if (full) return [backendDir, "scripts/verify/run-tests.mjs"];
      const parallel = process.env.ACCEPT_TEST_CONCURRENCY ?? Math.min(16, Math.max(8, Math.floor(os.availableParallelism() / 2)));
      return [backendDir, "--import", "tsx", "--test", "--test-concurrency=" + parallel, ...tests];
    }
    case "accept-offline": return [backendDir, "scripts/verify/accept-offline.mjs"];
    case "backend-eval-tests": return [backendDir, "--import", "tsx", "--test", ...tests];
    case "renderer-check": return [rendererDir, npmCli, "run", "check"];
    case "renderer-build": return [rendererDir, npmCli, "run", "build"];
    case "renderer-tests": return [rendererDir, "--import", "../node_modules/tsx/dist/loader.mjs", "--test", ...tests];
    case "desktop-tests": return [desktopDir, "--test", ...tests];
    case "feed-integration": return [desktopDir, "--import", "tsx", "--test", ...tests];
    case "pi-tests": return [piMcpDir, "--test", "--test-concurrency=1", ...tests];
    case "desktop-e2e": return [desktopDir, "tests/helpers/run-e2e.cjs", ...args];
    default: throw Error("VERIFY_STEP_UNKNOWN: " + id);
  }
}

function run(step) {
  const [cwd, ...args] = command(step);
  const started = Date.now();
  console.log("\n[verify] " + step.id + " 开始");
  return new Promise(resolve => {
    const reader = step.tests || step.id === "accept-offline" ? stepReader(step.id) : undefined;
    const child = spawn(process.execPath, args, { cwd, env: baseEnv, windowsHide: true,
      stdio: reader ? ["inherit", "pipe", "inherit"] : "inherit" });
    if (reader) {
      child.stdout.pipe(process.stdout, { end: false });
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", reader.line);
    }
    child.once("error", error => console.error("[verify] " + step.id + " 启动失败", error.message));
    child.once("close", code => {
      const ms = Date.now() - started;
      console.log("[verify] " + step.id + (code === 0 ? " PASS" : " FAIL") + " (" + (ms / 1000).toFixed(1) + "s)");
      resolve({ id: step.id, passed: code === 0, ms, details: reader?.finish() });
    });
  });
}

async function main() {
  const started = Date.now();
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "report") {
    const history = reviewHistory();
    console.log(options.json ? JSON.stringify(history, null, 2) : formatHistory(history));
    return;
  }
  if (options.mode === "changed") {
    console.log(changedFiles(options.base).join("\n") || "（无改动）");
    return;
  }
  let before;
  if (options.sincePass) {
    before = captureInputs();
    Object.assign(options, sinceLastPass(before));
    console.log("[verify] " + (options.fallback ? "扩大到全部快速测试，" + options.fallback :
      "与上次通过时比较，共 " + options.files.length + " 个路径"));
  } else if (options.paths.length) {
    options.files = requestedFiles(options.paths, changedFiles());
    console.log("[verify] 仅按指定路径选测 " + options.files.join(", "));
  } else if (options.mode === "fast" && !options.filters.length) {
    options.files = changedFiles(options.base);
    console.log("[verify] 比较 " + (options.base ?? "HEAD") + " 与工作区，共 " + options.files.length + " 个路径");
  }
  const canUpdate = options.sincePass || ["gate", "unit"].includes(options.mode);
  if (!before && !options.preview && (canUpdate || (options.mode === "e2e" && !options.filters.includes("--list")))) {
    try { before = captureInputs(); }
    catch (error) { console.warn("[verify] 无法生成输入摘要", error.message); }
  }
  if (options.sincePass && options.preview) for (const file of options.files) console.log("  " + file);
  const plan = createPlan(options);
  console.log("[verify] " + plan.scope + (options.preview ? " · 仅预览，不执行" : ""));
  for (const { id, tests, reason } of plan.steps) {
    console.log("  " + id + (tests ? " (" + tests.length + ")" : "") + "  " + reason);
    if (options.preview && tests) for (const test of tests) console.log("    " + test);
  }
  for (const hint of plan.hints) console.log("[verify] " + hint);
  if (options.preview) return;
  ensureToolsDirectories();
  const results = await executePlan(plan, run, Number(process.env.VERIFY_CONCURRENCY ?? "4"));
  const failed = results.filter(item => !item.passed);
  const skipped = plan.steps.filter(step => !results.some(result => result.id === step.id));
  const finished = Date.now();
  const wall = ((finished - started) / 1000).toFixed(1);
  const total = (results.reduce((sum, item) => sum + item.ms, 0) / 1000).toFixed(1);
  console.log("\n[verify] " + plan.scope + " " + (results.length - failed.length) + "/" + plan.steps.length +
    " 通过，墙钟 " + wall + "s（子项累计 " + total + "s）");
  if (skipped.length) console.error("[verify] 未执行", skipped.map(item => item.id).join(", "));
  if (failed.length) console.error("[verify] 失败", failed.map(item => item.id).join(", "));
  const passed = !failed.length && !skipped.length;
  if (!passed) process.exitCode = 1;
  if (plan.list) return;
  let after, baselineUpdated = false;
  if (before) {
    try {
      after = captureInputs();
      if (passed && canUpdate) {
        baselineUpdated = savePass(before, after);
        console.log(baselineUpdated ? "[verify] 已更新增量基线" : "[verify] 验证期间输入变化，保留原增量基线");
      }
    } catch (error) { console.warn("[verify] 未能更新增量基线", error.message); }
  }
  try {
    const report = makeReport({ plan, options, results, started, finished, before, after, baselineUpdated });
    console.log("[verify] 报告 " + saveReport(report));
  } catch (error) { console.warn("[verify] 报告写入失败", error.message); }
}

main().catch(error => {
  console.error("[verify]", error.message);
  process.exitCode = 2;
});
