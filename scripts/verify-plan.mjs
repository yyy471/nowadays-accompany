import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { backendDir, desktopDir, piMcpDir, rendererDir, repoRoot } from "./repo-paths.mjs";
import { collectBackendTestFiles } from "../apps/backend/scripts/verify/acceptance-lib.mjs";
import { rendererDependency, selectBackend } from "./verify-backend.mjs";
import e2e from "../apps/desktop/tests/helpers/run-e2e.cjs";

export function changedFiles(base = "HEAD") {
  const git = (...args) => execFileSync("git", args, {
    cwd: repoRoot, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: "pipe",
  });
  // 不把 Git 失败当作干净工作区。改名要同时保留旧路径和新路径的影响范围。
  const commit = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const tracked = git("diff", "--name-only", "--no-renames", "-z", commit, "--");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  return [...new Set((tracked + "\0" + untracked).split("\0").filter(Boolean))].sort();
}

export function parseArgs(argv) {
  const [mode = "gate", ...args] = argv;
  if (mode === "report") {
    if (args.length && (args.length !== 1 || args[0] !== "--json")) throw Error("VERIFY_REPORT_ARGUMENT_INVALID");
    return { mode, json: args.length === 1 };
  }
  if (!["fast", "unit", "gate", "e2e", "changed"].includes(mode)) throw Error("VERIFY_MODE_INVALID: " + mode);
  let base, preview = false, sincePass = false;
  const paths = [];
  const filters = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") continue;
    if (arg === "--plan" && mode !== "changed") {
      preview = true;
    } else if ((arg === "--base" || arg.startsWith("--base=")) && ["changed", "fast"].includes(mode)) {
      base = arg === "--base" ? args[++i] : arg.slice(7);
      if (!base || base.startsWith("-")) throw Error("VERIFY_BASE_REQUIRED");
    } else if (mode === "fast" && arg === "--since-pass") {
      sincePass = true;
    } else if (mode === "fast" && (arg === "--file" || arg.startsWith("--file="))) {
      const file = arg === "--file" ? args[++i] : arg.slice(7);
      if (!file || file.startsWith("-")) throw Error("VERIFY_FILE_REQUIRED");
      paths.push(file);
    } else if (mode === "e2e") {
      filters.push(arg);
    } else if (mode === "fast" && (arg === "--filter" || arg.startsWith("--filter=") || !arg.startsWith("-"))) {
      const value = arg === "--filter" ? args[++i] : arg.replace(/^--filter=/, "");
      if (!value || value.startsWith("-")) throw Error("VERIFY_FILTER_REQUIRED");
      filters.push(value.toLowerCase());
    } else throw Error("VERIFY_ARGUMENT_INVALID: " + arg);
  }
  if (base && filters.length) throw Error("VERIFY_BASE_WITH_FILTER");
  if ([base, filters.length, paths.length, sincePass].filter(Boolean).length > 1) throw Error("VERIFY_SCOPE_CONFLICT");
  return { mode, base, preview, filters, paths, sincePass };
}

function discover(dir, subdir, suffix) {
  const files = fs.readdirSync(path.join(dir, subdir), { recursive: true, withFileTypes: true });
  return files.filter(entry => entry.isFile() && entry.name.endsWith(suffix))
    .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort();
}

const suites = {
  "verify-tests": () => discover(repoRoot, "scripts", ".test.mjs"),
  "backend-delivery-tests": () => discover(backendDir, "scripts/verify", ".test.mjs"),
  "backend-tests": () => collectBackendTestFiles(path.join(backendDir, "tests"), { baseDir: backendDir }),
  "backend-eval-tests": () => discover(backendDir, "scripts/eval", ".test.mjs"),
  "pi-tests": () => discover(piMcpDir, "test", ".test.mjs"),
  "desktop-tests": () => discover(desktopDir, "tests/unit", ".test.cjs"),
  "renderer-tests": () => discover(rendererDir, "tests", ".test.ts"),
  "feed-integration": () => discover(desktopDir, "tests/integration", ".test.ts"),
};

// 只收窄有对应专项的页面样式。未识别、删除、公共主题或混合源码改动均沿用渲染器全量。
const pageStyles = [
  [/^stories\/[^/]+\.css$/, /^(interactive-story|story-)/],
  [/^(conversation\/(rooms|theater)|styles\/conversation(-feedback|-scene-state)?)\.css$/,
    /^(conversation-|room-|theater-|scene-state|performance-controller|segment-voice-)/],
  [/^(components\/config\/model-directory|styles\/settings-(catalog|workspace))\.css$/,
    /^(config-|model-|provider-catalog|network-proxy|image-config|voice-|binding-)/],
  [/^(components\/image\/visual-editor|styles\/image)\.css$/, /^(image-config|provider-catalog|outfit-)/],
  [/^styles\/relations-exlibris\.css$/, /^(relations-dossier|experience|role-exchanges)/],
  [/^styles\/feed\.css$/, /^feed-/],
];

function pageStyleTests(files) {
  const sources = files.filter(file => file.startsWith("apps/desktop/renderer/"));
  if (!sources.length) return;
  const patterns = new Set();
  for (const file of sources) {
    if (!file.startsWith("apps/desktop/renderer/src/")) return;
    const [, pattern] = pageStyles.find(([source]) => source.test(file.slice("apps/desktop/renderer/src/".length))) ?? [];
    if (!pattern || !fs.existsSync(path.join(repoRoot, file))) return;
    patterns.add(pattern);
  }
  const all = suites["renderer-tests"]();
  const selected = new Set();
  for (const pattern of [...patterns, /^ui-/]) {
    const related = all.filter(file => pattern.test(path.posix.basename(file)));
    if (!related.length) return;
    for (const test of related) selected.add(test);
  }
  return [...selected].sort();
}

function fastSuites(files, filters, add, hints, fallback) {
  if (filters.length) {
    const unmatched = new Set(filters);
    for (const [id, discoverTests] of Object.entries(suites)) {
      const all = discoverTests();
      const selected = new Set();
      for (const filter of filters) {
        const matches = all.filter(test => test.toLowerCase().includes(filter));
        if (matches.length) unmatched.delete(filter);
        for (const test of matches) selected.add(test);
      }
      if (selected.size) add(id, "文件名筛选", [...selected].sort());
    }
    if (unmatched.size) throw Error("VERIFY_FILTER_EMPTY: " + [...unmatched].join(", "));
    return;
  }

  const shared = fallback || files.find(f => /^(package(-lock)?\.json|scripts\/(repo-paths|ensure-tools)\.mjs)$/.test(f) ||
    /^apps\/(?!(backend|desktop|pi-mcp)\/)/.test(f));
  const touches = prefix => files.some(file => file.startsWith(prefix));
  if (shared || touches("scripts/") || touches("apps/desktop/tests/helpers/")) {
    add("verify-tests", "验证入口、选测与产物清理");
  }
  if (shared || touches("apps/backend/scripts/verify/")) add("backend-delivery-tests", "后端验收脚本");
  const backend = files.filter(file => file.startsWith("apps/backend/"))
    .map(file => file.slice("apps/backend/".length))
    .filter(file => !/^(README\.md$|secrets\/|scripts\/eval\/|scripts\/verify\/.*\.test\.mjs$)/.test(file));
  const piSource = touches("apps/pi-mcp/src/") || touches("apps/pi-mcp/package");
  if (touches("apps/backend/scripts/eval/rp-standard-scripts.ts")) backend.push("tests/integration/rp-phase7-gates.test.ts");
  if (shared || backend.length || piSource) {
    const all = suites["backend-tests"]();
    if (shared) add("backend-tests", "后端全量，" + (fallback || "共用或未知输入 " + shared), all);
    else {
      const selection = backend.length ? selectBackend(backend, all) : { tests: [], reason: "" };
      if (piSource) {
        const cross = all.filter(file => /\/(architecture-boundaries|pi-.*|managed-pi|engineering-executors)\.test\.ts$/.test(file));
        selection.tests = [...new Set([...selection.tests, ...cross])].sort();
        selection.reason = [selection.reason, "Pi 跨包调用"].filter(Boolean).join("、");
      }
      add("backend-tests", selection.reason, selection.tests);
    }
  }
  if (shared || touches("apps/backend/scripts/eval/") ||
      touches("apps/backend/src/application/conversation/room-shared-prefix-experiment.ts")) {
    add("backend-eval-tests", "离线评测工具");
  }
  const pi = files.filter(file => file.startsWith("apps/pi-mcp/")).map(file => file.slice("apps/pi-mcp/".length));
  if (shared || pi.length) {
    const all = suites["pi-tests"]();
    if (!shared && pi.every(file => all.includes(file))) add("pi-tests", "Pi 测试文件改动", pi);
    else add("pi-tests", "Pi 执行与回收", all);
  }
  const desktopConfig = shared || files.find(file => /^apps\/desktop\/(?!renderer\/|tests\/|electron\/|README\.md$)/.test(file)) ||
    files.includes("docs/design/character-studio/tokens.json");
  const styles = !desktopConfig && pageStyleTests(files);
  if (desktopConfig || (!styles && touches("apps/desktop/renderer/"))) add("renderer-tests", "渲染器与设计系统全量");
  else {
    const source = rendererDependency(files);
    if (source) add("renderer-tests", "渲染器跨包依赖 " + source);
    else if (styles) {
      add("renderer-tests", "页面样式、布局与动效", styles);
      hints.push("页面样式选测不覆盖真实窗口，按改动用 e2e --filter <名称> 核对实际布局和操作。");
    }
  }
  if (desktopConfig || touches("apps/desktop/electron/") || touches("apps/desktop/tests/")) {
    add("desktop-tests", "桌面壳与原生边界");
  }
  if (desktopConfig || touches("apps/desktop/tests/integration/") || touches("apps/desktop/renderer/src/feed/") ||
    backend.some(file => /\/feed-/.test(file))) add("feed-integration", "动态跨端集成");
  if (touches("apps/desktop/tests/e2e/") || touches("apps/desktop/tests/helpers/")) {
    hints.push("Electron 用例或调度已改动，使用 e2e --filter <名称> 验证对应窗口。");
  }
  if (touches("apps/desktop/tests/packaging/") || touches("apps/desktop/scripts/prepare-package-")) {
    hints.push("交付暂存就绪后运行 npm --prefix apps/desktop run test:packaged。");
  }
}

// 同一份计划驱动预览、执行和汇总。gate 中的后端类型、正式测试及 Skill 构建均由离线验收负责。
export function createPlan({ mode, filters = [], files = [], paths = [], sincePass = false, fallback }) {
  if (!["fast", "unit", "gate", "e2e"].includes(mode)) throw Error("VERIFY_MODE_INVALID: " + mode);
  const steps = new Map();
  const hints = [];
  function add(id, reason, tests = suites[id]?.()) {
    if (tests && !tests.length) throw Error("VERIFY_SUITE_EMPTY: " + id);
    if (steps.has(id)) throw Error("VERIFY_DUPLICATE_STEP: " + id);
    const step = { id, reason, tests };
    if (id === "backend-tests") {
      const selected = new Set(tests);
      step.full = suites[id]().every(file => selected.has(file));
    }
    steps.set(id, step);
  }
  if (mode !== "e2e") {
    add("docs", "文档链接");
    add("hygiene", "仓库卫生");
    if (mode === "fast") {
      fastSuites(files, filters, add, hints, fallback);
      if (steps.size === 2) hints.push("本轮范围无需业务测试，只检查文档和仓库卫生。");
      if (paths.length || sincePass || filters.length) hints.push("结果只覆盖本轮所选范围。全仓离线验收用 gate。");
    } else {
      add("verify-tests", "验证入口、选测与产物清理");
      add("backend-eval-tests", "离线评测工具");
      add("desktop-tests", "桌面壳");
      add("renderer-tests", "渲染器");
      add("feed-integration", "跨端集成");
      add("pi-tests", "Pi 串行回归");
      if (mode === "gate") add("accept-offline", "含后端 Skill 构建、类型、正式测试、进程重启与业务矩阵");
      else {
        add("backend-delivery-tests", "后端验收脚本");
        add("backend-tests", "后端全量");
      }
    }
    if (steps.has("backend-tests")) add("backend-typecheck", "后端类型");
    if (steps.has("renderer-tests")) add("renderer-check", "令牌、样式、UI 与类型");
  }
  let scope = mode === "unit" ? "常规回归" : filters.length ? "定向测试" : "改动检查";
  if (paths.length) scope = "指定文件选测";
  if (sincePass) scope = fallback ? "快速检查全套" : "增量检查";
  if (mode === "gate" || mode === "e2e") {
    const suite = e2e.selectSuite(filters);
    if (suite.list) return { mode, scope: "Electron 清单", list: true, steps: [{ id: "desktop-e2e", args: filters, tests: suite.selected, reason: "仅列出" }], hints };
    scope = mode === "gate" ? "完整离线门禁" : suite.retryOf ? "Electron 失败项复跑" :
      suite.filters.length ? "Electron 定向测试" : "Electron 全套";
    if (suite.retryOf) hints.push("来源 " + suite.retryOf + "，只验证原失败项。");
    add("desktop-e2e", scope, suite.selected);
    steps.get("desktop-e2e").args = filters;
  }
  if (mode !== "fast") add("renderer-build", "构建一次供本轮使用");
  if (steps.has("backend-tests") || mode === "e2e") add("backend-skill", "准备后端 Skill");
  const order = ["backend-skill", "docs", "hygiene", "verify-tests", "backend-typecheck", "renderer-check",
    "accept-offline", "backend-delivery-tests", "backend-eval-tests", "desktop-tests", "renderer-tests", "feed-integration",
    "renderer-build", "backend-tests", "pi-tests", "desktop-e2e"];
  return { mode, scope, steps: [...steps.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)), hints };
}

// 前端检查与后端离线验收并行。Pi 进程回收与 Electron 动画检查各自独占运行。
export async function executePlan(plan, run, limit = 4) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("VERIFY_CONCURRENCY_INVALID");
  const pending = new Map(plan.steps.map(step => [step.id, step]));
  const results = [];
  async function execute(id) {
    const step = pending.get(id);
    if (!step) return;
    pending.delete(id);
    const result = await run(step);
    results.push(result);
    return result;
  }
  if (plan.list) return [await run(plan.steps[0])];
  if ((await execute("backend-skill"))?.passed === false) return results;
  const acceptance = execute("accept-offline");
  const serial = ["renderer-build", "pi-tests", "desktop-e2e"];
  if (plan.mode === "unit") serial.push("backend-tests");
  const queue = [...pending.keys()].filter(id => !serial.includes(id));
  async function worker() {
    while (queue.length) await execute(queue.shift());
  }
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  const check = results.find(result => result.id === "renderer-check");
  const build = check?.passed === false ? undefined : await execute("renderer-build");
  const backend = await acceptance;
  if (plan.mode === "unit") await execute("backend-tests");
  await execute("pi-tests");
  // gate 的后端 Skill 由验收入口构建，失败时不能假定本次产物可用。
  if (build?.passed && backend?.passed !== false) await execute("desktop-e2e");
  return results;
}
