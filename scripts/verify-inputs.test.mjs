import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { captureInputs, requestedFiles, savePass, sinceLastPass } from "./verify-inputs.mjs";
import { createPlan, parseArgs } from "./verify-plan.mjs";
import { repoRoot } from "./repo-paths.mjs";

function workspace(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nowadays-verify-"));
  t.after(() => temp.remove());
  const root = temp.path;
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe" });
  const write = (name, data = "") => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  git("init", "-q");
  write(".gitignore", ".tools/\ntest-results/\nnode_modules/\n");
  return { root, git, write, capture: () => captureInputs(root) };
}

test("按源码路径选测取并集，错字、私有路径、空路径及混合范围直接报错", t => {
  const { root, write } = workspace(t);
  const a = "apps/backend/src/model/protocols.ts", b = "apps/desktop/renderer/src/feed/page.tsx";
  write(a);
  write(b);
  write("apps/backend/secrets/private.json");
  const options = parseArgs(["fast", "--file", ".\\" + a.replaceAll("/", "\\"), "--file=" + b, "--file", a, "--plan"]);
  const files = requestedFiles(options.paths, [], root);
  assert.deepEqual(files, [a, b]);
  const { steps } = createPlan({ ...options, files });
  const backend = steps.find(s => s.id === "backend-tests");
  assert.equal(backend.full, false);
  assert.ok(backend.tests.includes("tests/integration/dialogue-context-cache.test.ts"));
  assert.ok(steps.some(s => s.id === "feed-integration"));
  assert.deepEqual(requestedFiles(["old.ts"], ["old.ts"], root), ["old.ts"]);
  for (const file of ["typo", "../outside", "apps/backend/secrets/private.json", "apps/backend"]) {
    assert.throws(() => requestedFiles([file], [], root), /VERIFY_FILE_UNKNOWN/);
  }
  for (const args of [["--file"], ["--file="], ["--file", a, "--base=HEAD"], ["--file", a, "foo"],
    ["--file", a, "--since-pass"], ["--since-pass", "--base", "HEAD"], ["--since-pass", "foo"]]) {
    assert.throws(() => parseArgs(["fast", ...args]), /VERIFY_(FILE_REQUIRED|SCOPE_CONFLICT)/);
  }
  assert.throws(() => parseArgs(["gate", "--since-pass"]), /VERIFY_ARGUMENT_INVALID/);
});

test("基线按内容捕获暂存、未暂存、未跟踪、移除与撤销，验证中变化不推进", t => {
  const { root, write, git, capture } = workspace(t);
  const a = write("a.ts", "old");
  write("b.ts");
  git("add", ".");
  write("c.ts");
  write("apps/backend/secrets/private.json");
  const before = capture();
  assert.ok(!Object.keys(before.files).some(file => file.includes("private")));
  assert.ok(savePass(before, capture(), root));
  assert.deepEqual(sinceLastPass(capture(), root).files, []);
  fs.renameSync(a, path.join(root, "d.ts"));
  write("b.ts", "new");
  git("add", "b.ts");
  write("c.ts", "changed");
  const after = capture();
  assert.equal(savePass(before, after, root), false);
  assert.deepEqual(sinceLastPass(after, root).files, ["a.ts", "b.ts", "c.ts", "d.ts"]);
  assert.ok(savePass(after, capture(), root));
  write("b.ts");
  assert.deepEqual(sinceLastPass(capture(), root).files, ["b.ts"]);
});

test("缺失或损坏的基线、选测规则与安装依赖变化扩大为全套快速检查", t => {
  const { root, write, capture } = workspace(t);
  function full(pattern) {
    const delta = sinceLastPass(capture(), root);
    assert.match(delta.fallback, pattern);
    const plan = createPlan({ ...parseArgs(["fast", "--since-pass"]), ...delta });
    assert.ok(plan.steps.find(s => s.id === "backend-tests").full);
    for (const id of ["renderer-tests", "desktop-tests", "pi-tests", "verify-tests", "feed-integration"]) {
      assert.ok(plan.steps.some(s => s.id === id));
    }
    assert.ok(!plan.steps.some(s => s.id === "desktop-e2e"));
  }
  full(/尚无/);
  write("test-results/verify/last-pass.json", "{");
  full(/无法读取/);
  const before = capture();
  write("test-results/verify/last-pass.json", JSON.stringify({ ...before, files: {} }));
  full(/无效/);
  savePass(before, before, root);
  write("scripts/verify-inputs.test.mjs");
  const testOnly = createPlan({ ...parseArgs(["fast", "--since-pass"]), ...sinceLastPass(capture(), root) });
  assert.deepEqual(testOnly.steps.map(step => step.id), ["docs", "hygiene", "verify-tests"]);
  write("scripts/verify-plan.mjs");
  full(/选测逻辑/);
  write("node_modules/.package-lock.json");
  full(/依赖/);
});

test("真实入口仅在完整选中范围通过且输入稳定后推进基线", t => {
  const { root, write, git, capture } = workspace(t);
  for (const file of ["scripts/verify.mjs", "scripts/verify-plan.mjs", "scripts/verify-backend.mjs",
    "scripts/verify-inputs.mjs", "scripts/verify-report.mjs", "scripts/ensure-tools.mjs", "scripts/repo-paths.mjs",
    "apps/desktop/tests/helpers/run-e2e.cjs", "apps/desktop/tests/helpers/paths.cjs",
    "apps/backend/scripts/verify/acceptance-lib.mjs"]) write(file, fs.readFileSync(path.join(repoRoot, file)));
  write("scripts/check-docs.mjs", "if (process.env.TEST_BLOCK_DOCS) process.exitCode = 1;");
  write("scripts/check-repo-hygiene.mjs");
  write("README.md");
  git("add", ".");
  git("-c", "user.name=offline", "-c", "user.email=offline@example.invalid", "commit", "--no-gpg-sign", "-qm", "test: 离线样例");
  const before = capture();
  savePass(before, before, root);
  write("README.md", "revision");
  const run = (args, fail = false) => spawnSync(process.execPath, ["scripts/verify.mjs", "fast", ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, env: { ...process.env, TEST_BLOCK_DOCS: fail ? "yes" : "" },
  });
  for (const [args, fail] of [[["--since-pass", "--plan"], false], [["--file", "README.md"], false], [["--since-pass"], true]]) {
    const result = run(args, fail);
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    assert.deepEqual(sinceLastPass(capture(), root).files, ["README.md"]);
  }
  const checked = run(["--since-pass"]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(sinceLastPass(capture(), root).files, []);
  const reports = () => fs.readdirSync(path.join(root, "test-results/verify/runs"));
  assert.equal(reports().length, 3);
  const view = spawnSync(process.execPath, ["scripts/verify.mjs", "report", "--json"], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(view.status, 0, view.stderr);
  const { latest, recent } = JSON.parse(view.stdout);
  assert.equal(latest.baselineUpdated, true);
  assert.deepEqual(recent.map(r => r.passed), [true, false, true]);
  assert.equal(reports().length, 3);
});
