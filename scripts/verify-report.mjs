import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./repo-paths.mjs";
import { RUN_NAME_RE } from "../apps/backend/scripts/verify/acceptance-lib.mjs";
import { runPattern } from "../apps/desktop/tests/helpers/paths.cjs";

const historyDir = root => path.join(root, "test-results", "verify", "runs");
const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const slowest = cases => cases.toSorted((a, b) => b.ms - a.ms).slice(0, 10);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

// 只摘录用例名、结果和耗时。原始输出仍交给终端，不复制错误堆栈、环境变量或业务快照。
function summarize(cases, totals) {
  const names = cases.map(item => item.name).sort();
  const repeated = [...new Set(names.filter((name, i) => name === names[i - 1]))];
  const failed = cases.filter(item => !item.passed).map(item => item.name);
  const complete = cases.length > 0 && totals.tests === cases.length && totals.fail === failed.length &&
    totals.pass + totals.fail === totals.tests;
  return { totals, observed: cases.length, slow: slowest(cases), failed, repeated,
    caseSet: complete ? digest(names) : undefined };
}

// Node 24 默认 spec 输出及后端已有的 TAP 日志。格式变化不影响门禁，样本不齐时不推断波动。
export function testReader() {
  const cases = [], suites = new Set(), totals = {};
  let pending;
  function line(text) {
    const count = /^(?:ℹ|#) (tests|pass|fail|skipped|cancelled|todo) (\d+)$/.exec(text);
    if (count) totals[count[1]] = Number(count[2]);
    // spec 在总数之后重印失败项及堆栈。只接收首份结果。
    if (totals.tests !== undefined) return;
    const tap = /^(not ok|ok) \d+ - (.+)$/.exec(text);
    if (tap) pending = { name: tap[2], passed: tap[1] === "ok" };
    const duration = /^  duration_ms: ([\d.]+)$/.exec(text);
    if (pending && duration) {
      cases.push({ ...pending, ms: Math.round(Number(duration[1])) });
      pending = undefined;
    }
    const suite = /^(\s*)▶ (.+)$/.exec(text);
    if (suite) suites.add(suite[1] + suite[2]);
    const spec = /^(\s*)(✔|✖) (.+) \(([\d.]+)ms\)$/.exec(text);
    if (spec && !suites.delete(spec[1] + spec[3])) {
      cases.push({ name: spec[3], passed: spec[2] === "✔", ms: Math.round(Number(spec[4])) });
    }
  }
  return { line, finish: () => summarize(cases, totals) };
}

function backendDetails(dir, report) {
  const stages = report.steps.map(({ id, status, startedAt, finishedAt, testFiles, caseIds }) => ({
    id, status, ms: finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : null, testFiles, caseIds,
  }));
  for (const stage of stages.filter(s => ["tests", "delivery-tests"].includes(s.id))) {
    const file = path.join(dir, stage.id + ".log");
    if (!fs.existsSync(file)) continue;
    const reader = testReader();
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) reader.line(line);
    Object.assign(stage, reader.finish());
  }
  for (const [id, file] of [["p4-boundaries", "p4-remaining-report.json"], ["p5-background", "p5-background-report.json"]]) {
    const stage = stages.find(s => s.id === id);
    const target = path.join(dir, id, file);
    if (!stage || !fs.existsSync(target)) continue;
    stage.slow = slowest(read(target).filter(r => Number.isFinite(r.ms))
      .map(r => ({ name: r.id, passed: r.contractPassed, ms: r.ms })));
  }
  return { stages, sourceUnchanged: report.sourceUnchanged };
}

// 只关联本进程声明的运行编号，避免并行验收串用另一轮的最新报告。
export function stepReader(id, root = repoRoot) {
  const backend = id === "accept-offline";
  if (!backend && id !== "desktop-e2e") return testReader();
  const [event, group, pattern, file] = backend
    ? ["acceptance_started", "backend-acceptance", RUN_NAME_RE, "summary.json"]
    : ["e2e_started", "desktop-e2e", runPattern, "gates.json"];
  let dir;
  function line(text) {
    if (dir || !text.startsWith('{"event":"' + event + '"')) return;
    try {
      const { runDirectory } = JSON.parse(text);
      if (path.dirname(runDirectory) === path.join(root, "test-results", group) &&
          pattern.test(path.basename(runDirectory))) dir = runDirectory;
    } catch { /* 残缺的启动日志不能作为报告路径。 */ }
  }
  function finish() {
    if (!dir) return { missingReport: true };
    const relative = ["test-results", group, path.basename(dir), file].join("/");
    try {
      const report = read(path.join(dir, file));
      const meta = { report: relative, partial: report.partial, complete: report.complete };
      if (backend) return { ...meta, ...backendDetails(dir, report) };
      const cases = report.results.map(({ name, passed, ms }) => ({ name, passed, ms }));
      const pass = cases.filter(row => row.passed).length;
      return { ...meta, retryOf: report.retryOf, entryStable: report.entryStable,
        ...summarize(cases, { tests: report.selected, pass, fail: cases.length - pass }) };
    } catch { return { report: relative, missingReport: true }; }
  }
  return { line, finish };
}

export function makeReport({ plan, options, results, started, finished, before, after, baselineUpdated }) {
  const steps = plan.steps.map(({ id, tests, reason, full }) => {
    const result = results.find(item => item.id === id);
    return { id, reason, tests, full, status: !result ? "skipped" : result.passed ? "passed" : "failed",
      ms: result?.ms, ...result?.details };
  });
  return {
    schema: 1, startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(),
    mode: plan.mode, scope: plan.scope, passed: steps.every(s => s.status === "passed"), wallMs: finished - started,
    totalMs: results.reduce((n, r) => n + r.ms, 0), inputHash: before?.checksum,
    inputsStable: before && after ? before.checksum === after.checksum : null, baselineUpdated,
    selection: { sincePass: options.sincePass, base: options.base, fallback: options.fallback, filters: options.filters,
      files: options.files?.filter(file => !/^apps\/backend\/secrets\//i.test(file)), hints: plan.hints },
    steps,
  };
}

export function saveReport(report, root = repoRoot) {
  const dir = historyDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, report.finishedAt.replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8) + ".json");
  fs.writeFileSync(file + ".tmp", JSON.stringify(report), { flag: "wx" });
  fs.renameSync(file + ".tmp", file);
  return path.relative(root, file).replaceAll("\\", "/");
}

function groups(run) {
  return run.steps.flatMap(step => step.stages ?? [step]);
}

// 只比较同一输入、同一模式、同一批完整采集的用例。失败项复跑与全套结果始终分开。
function mixedResults(runs) {
  const samples = new Map();
  for (const run of runs) {
    if (!run.inputHash || run.inputsStable !== true) continue;
    for (const step of run.steps) {
      if (step.retryOf || step.entryStable === false || step.sourceUnchanged === false) continue;
      for (const group of step.stages ?? [step]) {
        if (!group.caseSet) continue;
        const key = digest([run.inputHash, run.mode, run.scope, group.id, step.tests, group.caseSet]);
        const sample = samples.get(key) ?? { id: group.id, failures: new Map() };
        if (group.status === "passed") sample.pass ??= run.file;
        if (group.status === "failed") {
          for (const name of group.failed) {
            if (!group.repeated.includes(name) && !sample.failures.has(name)) sample.failures.set(name, run.file);
          }
        }
        samples.set(key, sample);
      }
    }
  }
  return [...samples.values()].filter(row => row.pass)
    .flatMap(({ id, pass, failures }) => [...failures].map(([name, fail]) => ({ id, pass, fail, name })));
}

export function reviewHistory(root = repoRoot) {
  const dir = historyDir(root);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && /^\d{4}-[\dT-]+Z-[0-9a-f]{8}\.json$/.test(f.name))
    .map(f => f.name).sort().reverse().slice(0, 20) : [];
  const runs = [], unreadable = [];
  for (const file of files) {
    try {
      const run = read(path.join(dir, file));
      if (run?.schema !== 1 || !Array.isArray(run.steps) || !run.steps.length || typeof run.passed !== "boolean" ||
          !Number.isFinite(run.wallMs) || !groups(run).every(g => typeof g?.id === "string" &&
            (!g.failed || Array.isArray(g.failed)) && (!g.repeated || Array.isArray(g.repeated)) &&
            (!g.caseSet || (g.failed && g.repeated)) && (!g.slow || g.slow.every(item => Number.isFinite(item?.ms))))) {
        throw Error("VERIFY_REPORT_INVALID");
      }
      runs.push({ ...run, file });
    } catch { unreadable.push(file); }
  }
  const latest = runs[0], gate = runs.find(run => run.mode === "gate");
  const recent = runs.map(({ file, scope, passed, wallMs, finishedAt }) => ({ file, scope, passed, wallMs, finishedAt }));
  return { recent, latest, lastGate: gate !== latest ? gate : undefined, mixed: mixedResults(runs), unreadable };
}

const seconds = ms => (ms / 1000).toFixed(1) + "s";
export function formatHistory({ recent, latest, lastGate, mixed, unreadable }) {
  const lines = ["最近 " + recent.length + " 轮本机自验"];
  if (unreadable.length) lines.push("已跳过无法读取的报告 " + unreadable.join(", "));
  if (!latest) return [...lines, "暂无可用记录，实际执行 fast、unit、gate 或 e2e 后生成。"].join("\n");
  for (const run of recent.slice(0, 5)) {
    lines.push([run.finishedAt, run.scope, run.passed ? "PASS" : "FAIL", seconds(run.wallMs)].join("  "));
  }
  for (const run of [latest, lastGate].filter(Boolean)) {
    lines.push("", run.scope + "  test-results/verify/runs/" + run.file);
    if (run.selection?.fallback) lines.push(run.selection.fallback);
    if (run.inputsStable === false) lines.push("运行期间输入有变化，已排除出波动比较");
    for (const step of run.steps) {
      lines.push("  " + step.id + "  " + step.status + (step.ms == null ? "" : " " + seconds(step.ms)) +
        (step.tests ? " 选中 " + step.tests.length + " 项" : "") +
        (step.totals?.tests ? " 通过 " + step.totals.pass + "/" + step.totals.tests : "") + "  " + step.reason);
      if (step.stages) {
        const stages = step.stages, totals = stages.find(s => s.id === "tests")?.totals;
        lines.push("    后端验收 " + stages.filter(s => s.status === "passed").length + "/" + stages.length +
          (totals?.tests ? "  正式测试 " + totals.pass + "/" + totals.tests : ""));
        for (const stage of stages.filter(s => s.status !== "passed")) lines.push("    " + stage.id + "  " + stage.status);
      }
      if (step.report) lines.push("    " + step.report);
      if (step.retryOf) lines.push("    仅复跑失败项，来源 " + step.retryOf);
      if (step.missingReport) lines.push("    子报告缺失或无法解析");
    }
    const cases = groups(run);
    for (const g of cases) {
      if (g.totals && !g.caseSet) lines.push("  " + g.id + "  用例统计不全或有跳过，排除出波动比较");
      if (g.failed?.length) lines.push("  " + g.id + "  失败 " + g.failed.join("、"));
      if (g.repeated?.length) lines.push("  " + g.id + "  同名待核对 " + g.repeated.join("、"));
    }
    const slow = slowest(cases.flatMap(g => (g.slow ?? []).slice(0, 4).map(item => ({ ...item, id: g.id }))));
    if (slow.length) lines.push("耗时靠前的用例", ...slow.map(item => "  " + seconds(item.ms) + "  " + item.id + "  " + item.name));
  }
  lines.push("", "相同输入下既有失败又有通过的用例 " + (mixed.length ? "（待复核）" : "暂无记录"));
  for (const row of mixed) lines.push("  " + row.id + "  " + row.name + "  " + row.fail + " / " + row.pass);
  return lines.join("\n");
}
