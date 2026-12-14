import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { repoRoot } from "./repo-paths.mjs";
import { inspectTargets, readProtection, runInventory } from "./artifact-policy.mjs";
import { parseArgs } from "./clean-artifacts.mjs";

// 把入口复制进临时仓库，验证真实轮转和清理时绝不指向开发目录。
function sandbox(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nowadays-retention-"));
  t.after(() => temp.remove());
  const root = temp.path;
  const options = { cwd: root, windowsHide: true, encoding: "utf8", stdio: "pipe" };
  const git = (...args) => execFileSync("git", args, options);
  git("init", "-q");
  function write(file, value = "") {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
    return target;
  }
  for (const file of ["scripts/clean-artifacts.mjs", "scripts/artifact-policy.mjs", "scripts/repo-paths.mjs",
    "apps/backend/scripts/verify/acceptance-lib.mjs"]) write(file, fs.readFileSync(path.join(repoRoot, file), "utf8"));
  const cli = (...args) => spawnSync(process.execPath, ["scripts/clean-artifacts.mjs", "--json", ...args], options);
  return { root, git, write, cli, options, exists: file => fs.existsSync(path.join(root, file)) };
}

function sample(write, group, day, partial = false, patch = {}) {
  const desktop = group === "desktop-e2e";
  const name = (desktop ? "e2e" : "p5") + "-2026-11-" + String(day).padStart(2, "0") + "T01-02-03-456Z-1234abcd";
  const dir = "test-results/" + group + "/" + name;
  const fields = desktop
    ? { kind: "desktop_e2e", entryStable: true, selected: 1, expectedSuiteSize: partial ? 3 : 1,
        results: [{ name: "scenario", passed: true }] }
    : { kind: "implementation_self_validation", tmpRemoved: true, sourceUnchanged: true, selectedPassed: true,
        selectedSteps: ["tests"], steps: [{ id: "tests", passed: true, status: "passed" }] };
  write(dir + (desktop ? "/gates.json" : "/summary.json"), {
    ...fields, startedAt: "2026-11-01T00:00:00Z", finishedAt: "2026-11-01T00:01:00Z",
    partial, complete: !partial, passed: desktop || !partial, ...patch,
  });
  return dir;
}

for (const group of ["desktop-e2e", "backend-acceptance"]) {
  test(group + " 自动轮转与手工预览共用分组，排除当前、失败、缺件、在跑、文档及 Git 引用", t => {
    const { root, write, options, exists, git, cli } = sandbox(t);
    const run = (day, ...args) => sample(write, group, day, ...args);
    const old = run(1), latest = run(2), oldPartial = run(3, true), latestPartial = run(4, true);
    const cited = run(5), failed = run(6, false, { passed: false, selectedPassed: false });
    const active = run(7, false, { finishedAt: undefined });
    const tracked = run(8), current = run(9, false, { finishedAt: undefined });
    const invalid = run(10, false, { steps: [], results: [] });
    const broken = run(11);
    write(broken + (group === "desktop-e2e" ? "/gates.json" : "/summary.json"), "{");
    const missing = broken.replace("11T01", "12T01");
    write(missing + "/tmp/in-progress");
    write(failed + "/tmp/reproduction");
    write("docs/archive/record.md", "历史引用 " + path.basename(cited) + "  和  test-results\\sheets\\index.html");
    write("test-results/sheets/index.html", '<img src="resources/screenshot.png">');
    write("test-results/sheets/resources/screenshot.png");
    write(tracked + "/evidence.log");
    git("add", "--force", "--", tracked + "/evidence.log");
    const inventory = runInventory(root, group, readProtection(root), 1, path.basename(current));
    const row = p => inventory.find(item => item.path === p);
    assert.equal(row(cited).reason, "documented");
    assert.equal(row(tracked).reason, "git-tracked");
    for (const dir of [latest, latestPartial, cited, failed, active, tracked, current, invalid, broken, missing]) {
      assert.equal(row(dir).action, "keep", dir);
    }
    assert.deepEqual(inventory.filter(r => r.action === "rotate").map(r => r.path).sort(), [old, oldPartial]);
    const dry = cli("--keep-runs", "1");
    assert.equal(dry.status, 0, dry.stderr);
    const rows = JSON.parse(dry.stdout).rows;
    assert.equal(rows.find(r => r.path === "test-results/sheets").reason, "documented");
    assert.deepEqual(rows.filter(r => r.action === "rotate").map(r => r.path).sort(), [old, oldPartial]);
    assert.ok(exists(old));
    const rotate = "import { rotateSuccessfulRuns } from './scripts/artifact-policy.mjs';" +
      "rotateSuccessfulRuns(" + JSON.stringify(group) + "," + JSON.stringify(current) + ",1)";
    execFileSync(process.execPath, ["--input-type=module", "-e", rotate], options);
    assert.ok(!exists(old) && !exists(oldPartial));
    for (const dir of [latest, latestPartial, cited, failed, active, tracked, current, invalid, broken, missing]) assert.ok(exists(dir));
    assert.ok(exists(failed + "/tmp/reproduction") && exists("test-results/sheets/resources/screenshot.png"));
  });
}

test("缓存仅在长期闲置且所有 npm 记录成功时允许清理，执行前核对预览摘要", t => {
  const { root, write, exists, cli } = sandbox(t);
  const old = new Date("2020-01-01");
  function age(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) age(file);
      else fs.utimesSync(file, old, old);
    }
    fs.utimesSync(dir, old, old);
  }
  function cache(name, success = true) {
    const dir = "test-results/" + name + "-npm-cache";
    write(dir + "/_logs/test-debug-0.log", success ? "2 verbose exit 0\n3 info ok\n" : "2 verbose exit 1\n");
    write(dir + "/_cacache/content-v2/example", "cached");
    write(dir + "/_cacache/index-v5/key");
    age(path.join(root, dir));
    return dir;
  }
  const good = cache("ok"), failed = cache("failed", false), cited = cache("report"), active = cache("busy");
  write("AGENTS.md", cited + "/_cacache/content-v2/example");
  write(active + "/_cacache/content-v2/current");
  write("test-results/unknown/app/data.sqlite");
  for (let i = 0; i < 70; i++) write("test-results/review-" + i + "/report.log");
  const dry = cli("--cache-only", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  const plan = JSON.parse(dry.stdout);
  assert.ok(plan.rows.length > 70);
  assert.deepEqual(plan.rows.filter(r => r.action !== "keep").map(r => r.path), [good + "/_cacache"]);
  const newFile = write(good + "/_cacache/content-v2/update");
  const refused = cli("--cache-only", "--apply", "--expect", plan.digest);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /ARTIFACT_PLAN_CHANGED/);
  assert.ok(fs.existsSync(newFile));
  age(path.join(root, good));
  const refreshed = JSON.parse(cli("--cache-only").stdout);
  const applied = cli("--cache-only", "--apply", "--expect", refreshed.digest);
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(!exists(good + "/_cacache") && exists(good + "/_logs/test-debug-0.log"));
  for (const dir of [failed, cited, active]) assert.ok(exists(dir + "/_cacache/content-v2/example"));
  assert.ok(exists("test-results/unknown/app/data.sqlite"));
});

test("清理拒绝越界、联接、HTML 证据目录和不安全参数", t => {
  const { root, write } = sandbox(t);
  write("test-results/linked/folder/file");
  write("test-results/report/index.html");
  fs.symlinkSync(path.join(root, "test-results/report"), path.join(root, "test-results/linked/link"), "junction");
  const rows = ["linked", "report"].map(name => ({ path: "test-results/" + name, action: "rotate" }));
  assert.deepEqual(inspectTargets(root, rows).map(r => r.reason), ["unsafe-path", "html-evidence"]);
  assert.throws(() => inspectTargets(root, [{ path: "../outside", action: "rotate" }]), /OUTSIDE_ROOT/);
  assert.throws(() => parseArgs(["--cache-only", "--legacy"]), /SCOPE_CONFLICT/);
  assert.throws(() => parseArgs(["--no-protect-status-refs"]), /PROTECTION_REQUIRED/);
  assert.throws(() => parseArgs(["--keep-runs", "-1"]), /KEEP_INVALID/);
});
