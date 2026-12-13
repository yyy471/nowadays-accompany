import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ExtensionFiles } from "../../src/application/extensions/extension-files.js";
import { applyRoleTransfer, exportRoleTransfer, preflightRoleTransfer } from "../../src/application/transfer/role-transfer.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { EngineeringJobs, type EngineeringCheck } from "../../src/storage/conversation/engineering-jobs.js";
import { EngineeringSessions } from "../../src/mcp/engineering-sessions.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";

test("发布按冻结内容和真实输入继承检查，跨分支与执行器只能逐项复验", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engineering-checks-"));
  const app = createBackendApp(parseBackendConfig(["--app-root", root]), { disableMemoryRuntime: true, disablePresetAssistant: true });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { roleId, defaultWindowId: windowId } = app.services.roles.createRole({ displayName: "检查", definition: { text: "测试" } });
  const { extensions, managedEngineering } = app.services;
  const extId = "offlineproof", now = new Date().toISOString();
  const { taskId } = app.roleAccess.withStore(roleId, ({ business }) => business.createTask({ roleId, goal: "验证" }));
  const environment = `draft-test-v1/${process.version}/${process.platform}/${process.arch}`;
  const pass = { key: "a".repeat(64), state: "passed", environment } as const;
  const other = { ...pass, key: "b".repeat(64) };
  const run = (version: number, checks: EngineeringCheck[], parentJobId?: string, executorId = "pi") =>
    app.roleAccess.withStore(roleId, ({ business }) => {
      const jobs = new EngineeringJobs(business.db);
      const jobId = randomUUID(), inputDigest = parentJobId ? jobs.find(parentJobId)!.outputDigest : null;
      const workDir = extensions.work.workspace(extId, jobId);
      fs.writeFileSync(path.join(workDir, "manifest.json"), JSON.stringify({ version: "v1", entry: "entry.mjs", ui: [] }));
      fs.writeFileSync(path.join(workDir, "entry.mjs"), `export default (_ctx, api) => api.tools.register({
        name:"label",description:"标签",scope:"all_roles",inputSchema:{type:"object"}}, () => "${version}");`);
      const outputDigest = extensions.work.freezeJob(extId, jobId);
      jobs.register({ jobId, parentJobId: parentJobId ?? null, inputDigest, executorId, purpose: parentJobId ? "revise" : "build",
        roleId, taskId, windowId, extId, workDir, startedAt: now, title: "测试", origin: "user", modelResourceId: null, modelName: null });
      const verification = checks.some(c => c.state === "failed") ? "failed" : checks.length ? "passed" : "not_run";
      jobs.settle(jobId, "completed", "结束", now, { checks, outputDigest, verification });
      return jobs.find(jobId)!;
    });
  const candidate = (id: string) => managedEngineering.publishCandidate(roleId, id);
  const denied = (id: string) => assert.throws(() => candidate(id), { code: "ENGINEERING_NOT_PUBLISHABLE" });
  const first = run(1, []);
  assert.equal(first.verification, "not_run");
  candidate(first.jobId);
  const failure = run(1, [{ ...pass, state: "failed" }], first.jobId);
  denied(first.jobId);
  denied(failure.jobId);
  const repeat = run(1, [], failure.jobId, "codex");
  assert.equal(repeat.verification, "failed");
  denied(repeat.jobId);
  denied(run(1, [other], first.jobId, "claude").jobId);
  const changed = run(2, [], first.jobId);
  assert.equal(changed.verification, "unknown");
  denied(changed.jobId);
  denied(run(2, [other]).jobId);
  denied(run(2, [{ ...pass, environment: "old" }]).jobId);
  assert.equal(extensions.list().some(e => e.extId === extId), false);
  const fixed = run(2, [pass], changed.jobId, "codex");
  assert.equal(fixed.verification, "passed");
  denied(first.jobId);
  denied(run(3, [], fixed.jobId).jobId);
  candidate(run(4, []).jobId);
  // 模拟 V56 升级后只有汇总结果的历史记录。旧失败不可由任意测试解除。
  const legacy = (version: number, result: "passed" | "failed") => {
    const old = run(version, []);
    app.roleAccess.withStore(roleId, ({ business }) =>
      business.db.prepare("UPDATE engineering_jobs SET verification=?, checks_json=NULL, check_sequence=NULL WHERE job_id=?")
        .run(result, old.jobId));
    return old.jobId;
  };
  const failed = legacy(5, "failed");
  denied(run(5, [other]).jobId);
  denied(run(6, [other], failed).jobId);
  const passed = legacy(7, "passed");
  candidate(passed);
  denied(run(8, [], passed).jobId);
  candidate(run(8, [pass], passed).jobId);
  const target = candidate(fixed.jobId);
  await extensions.publishWork(target.extId, fixed.jobId, target.outputDigest);
  assert.equal(extensions.get(extId).status, "enabled");
});

test("原生续接独占同一授权的会话，跨任务、分支或已丢失目录重新分配", t => {
  const sessions = new EngineeringSessions();
  t.after(() => sessions.stop());
  const take = (taskId = "task", key = "A") => {
    const session = sessions.take("role", taskId, key, { jobId: "parent" });
    t.after(() => sessions.discard(session));
    return session;
  };
  const original = take();
  sessions.release("parent", original, "one");
  assert.equal(take("other").sessionId, undefined);
  assert.equal(take("task", "B").sessionId, undefined);
  const continued = take();
  assert.equal(continued.sessionId, "one");
  assert.notEqual(take().sessionDir, continued.sessionDir);
  sessions.release("parent", continued, "two");
  fs.rmdirSync(continued.sessionCwd);
  assert.equal(take().sessionId, undefined);
});

test("冻结、独立审查、退修和发布均以已核验的同一文件集为准", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engineering-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = new ExtensionFiles(root, "extensions-work");
  const first = randomUUID(), review = randomUUID(), revision = randomUUID();
  const src = work.workspace("runtime", first);
  fs.writeFileSync(path.join(src, "index.mjs"), "first");
  fs.writeFileSync(path.join(src, "manifest.json"), JSON.stringify({ entry: "index.mjs", version: "v1" }));
  fs.writeFileSync(path.join(src, ".env"), "private");
  const digest = work.freezeJob("runtime", first);
  fs.writeFileSync(path.join(src, "index.mjs"), "mutated");
  assert.throws(() => work.freezeJob("runtime", first));
  const reviewDir = work.copyJob("runtime", first, review, digest);
  assert.equal(fs.existsSync(path.join(reviewDir, ".env")), false);
  assert.equal(work.freezeJob("runtime", review), digest);
  const revise = work.copyJob("runtime", first, revision, digest);
  fs.writeFileSync(path.join(revise, "index.mjs"), "revision");
  const next = work.freezeJob("runtime", revision);
  assert.notEqual(digest, next);
  assert.equal(work.draft("runtime", first, digest).files["index.mjs"]?.toString(), "first");
  assert.equal(work.draft("runtime", revision, next).files["index.mjs"]?.toString(), "revision");
  assert.throws(() => work.draft("runtime", revision, digest), { code: "ENGINEERING_DIGEST_MISMATCH" });
  fs.writeFileSync(path.join(src, "..", "0-frozen", "runtime", "index.mjs"), "changed");
  assert.throws(() => work.copyJob("runtime", first, randomUUID(), digest), { code: "ENGINEERING_DIGEST_MISMATCH" });
  const unsafe = randomUUID(), dir = work.workspace("sample", unsafe);
  fs.linkSync(path.join(src, "index.mjs"), path.join(dir, "extra.mjs"));
  assert.throws(() => work.freezeJob("sample", unsafe), { code: "EXTENSION_PATH_INVALID" });
});

test("派发键与模型授权限于本机原链，迁移保留轮次和验证结果", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engineering-history-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = (name: string) => parseBackendConfig(["--app-root", path.join(root, name)]);
  const source = config("source"), target = config("target");
  const app = createBackendApp(source, { disableMemoryRuntime: true, disablePresetAssistant: true });
  const { roleId, defaultWindowId: windowId } = app.services.roles.createRole({ displayName: "历史", definition: { text: "测试" } });
  const jobId = randomUUID(), reviewId = randomUUID(), now = new Date().toISOString();
  let taskId: string;
  try {
    taskId = app.roleAccess.withStore(roleId, ({ business }) => {
      const jobs = new EngineeringJobs(business.db);
      const { taskId } = business.createTask({ roleId, goal: "工程" });
      const base = { roleId, taskId, windowId, jobId, extId: "demo", workDir: root, startedAt: now, title: "初版", origin: "user",
        executorId: "codex", dispatchKey: "private-call", dispatchDigest: "private-args", modelResourceId: "model", modelName: "m",
        protocol: "openai-responses", allowShell: false };
      jobs.register({ ...base, origin: "user", acceptance: ["private-check"] });
      assert.throws(() => jobs.register({ ...base, origin: "user", jobId: randomUUID() }), /UNIQUE/);
      assert.equal(jobs.byDispatch(roleId, "private-call")?.jobId, jobId);
      assert.deepEqual(jobs.chainModels(taskId), []);
      assert.deepEqual(jobs.chainModels(taskId, "codex"), [{ resourceId: "model", modelName: "m", protocol: "openai-responses", allowShell: false }]);
      assert.ok(jobs.settle(jobId, "completed", "初版", now, { outputDigest: "H1", verification: "failed" }));
      assert.equal(jobs.settle(jobId, "completed", "迟到", now, { verification: "passed" }), false);
      jobs.register({ ...base, origin: "user", jobId: reviewId, executorId: "claude", dispatchKey: "review-call",
        parentJobId: jobId, purpose: "review", continuationMode: "artifact", inputDigest: "H1" });
      jobs.settle(reviewId, "completed", "复核", now);
      return taskId;
    });
  } finally { await app.close(); }
  const dbPath = rolePaths(source.dataRoot, roleId).businessDatabasePath;
  const legacy = openBusinessDatabase(dbPath).db;
  try {
    legacy.exec(`ALTER TABLE engineering_jobs DROP COLUMN checks_json;
      ALTER TABLE engineering_jobs DROP COLUMN check_sequence;
      PRAGMA user_version=56;`);
  } finally { legacy.close(); }
  const upgraded = openBusinessDatabase(dbPath).db;
  try {
    const jobs = new EngineeringJobs(upgraded);
    assert.equal(jobs.verificationFor(jobs.find(jobId)!), "failed");
  } finally { upgraded.close(); }
  const file = path.join(root, "history.json");
  exportRoleTransfer(source, roleId, file);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-call|private-check|private-args|binding_json|checks_json|check_sequence/);
  const preview = preflightRoleTransfer(target, file);
  applyRoleTransfer(target, file, preview.token);
  const imported = RoleStorage.openExisting(rolePaths(target.dataRoot, roleId));
  try {
    const jobs = new EngineeringJobs(imported.business.db);
    assert.equal(jobs.find(jobId)?.verification, "failed");
    assert.equal(jobs.find(reviewId)?.parentJobId, jobId);
    assert.equal(jobs.find(reviewId)?.executorId, "claude");
    assert.equal(jobs.find(reviewId)?.inputDigest, "H1");
    assert.equal(jobs.find(reviewId)?.workDir, "");
    assert.equal(jobs.byDispatch(roleId, "private-call"), undefined);
    assert.deepEqual(jobs.chainModels(taskId, "codex"), []);
  } finally { imported.close(); }
});
