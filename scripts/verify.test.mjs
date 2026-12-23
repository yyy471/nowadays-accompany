import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { desktopDir } from "./repo-paths.mjs";
import { changedFiles, createPlan, executePlan, parseArgs } from "./verify-plan.mjs";
import { indexBackendImports, selectBackend } from "./verify-backend.mjs";

const fast = (...files) => createPlan({ mode: "fast", files });
const ids = plan => plan.steps.map(step => step.id);
const find = (plan, id) => plan.steps.find(step => step.id === id);
const unit = createPlan({ mode: "unit" });
const gate = createPlan({ mode: "gate" });
const all = find(unit, "backend-tests").tests;

test("全仓门禁只调一次后端离线验收，常规回归只调一次正式测试", async () => {
  for (const plan of [unit, gate]) {
    const calls = [];
    const results = await executePlan(plan, async ({ id }) => {
      calls.push(id);
      return { id, passed: true };
    });
    assert.deepEqual(calls.toSorted(), ids(plan).toSorted());
    assert.equal(new Set(calls).size, results.length);
    assert.ok(calls.includes("verify-tests"));
    assert.ok(calls.includes("renderer-build"));
    if (plan === gate) {
      for (const id of ["backend-skill", "backend-tests", "backend-typecheck", "backend-delivery-tests"]) assert.ok(!calls.includes(id));
      assert.ok(calls.includes("accept-offline"));
      assert.deepEqual(calls.slice(-2), ["pi-tests", "desktop-e2e"]);
    } else {
      assert.ok(!calls.includes("accept-offline") && !calls.includes("desktop-e2e"));
      assert.equal(find(plan, "backend-tests").full, true);
      assert.ok(calls.includes("backend-delivery-tests"));
      assert.equal(calls[0], "backend-skill");
      assert.deepEqual(calls.slice(-2), ["backend-tests", "pi-tests"]);
    }
  }
});

test("检查或构建失败后禁止复用上一次的 Electron 产物", async () => {
  for (const [plan, fault] of [[gate, "renderer-check"], [gate, "renderer-build"],
    [gate, "accept-offline"], [createPlan({ mode: "e2e" }), "renderer-build"], [unit, "backend-skill"]]) {
    const results = await executePlan(plan, async ({ id }) => ({ id, passed: id !== fault }));
    assert.ok(results.some(step => !step.passed));
    assert.ok(!results.some(step => step.id === "desktop-e2e"));
    if (["renderer-check", "backend-skill"].includes(fault)) assert.ok(!results.some(step => step.id === "renderer-build"));
  }
  await assert.rejects(executePlan(gate, () => assert.fail(), NaN), /VERIFY_CONCURRENCY_INVALID/);
});

test("交付脚本测试改动只跑对应套件，门禁仍由后端验收覆盖", () => {
  const file = "scripts/verify/acceptance.test.mjs";
  for (const plan of [fast("apps/backend/" + file), createPlan(parseArgs(["fast", "--", "acceptance.test.mjs"]))]) {
    assert.deepEqual(ids(plan), ["docs", "hygiene", "backend-delivery-tests"]);
    assert.deepEqual(find(plan, "backend-delivery-tests").tests, [file]);
  }
  assert.ok(find(fast("apps/backend/scripts/verify/acceptance-lib.mjs"), "backend-delivery-tests"));
  assert.ok(find(fast("scripts/clean-artifacts.mjs"), "verify-tests"));
  assert.ok(find(createPlan(parseArgs(["fast", "--", "verify.test.mjs"])), "verify-tests"));
});

test("Electron 多次筛选取并集并保留清单顺序，预览和清单不启动构建", () => {
  const selected = createPlan(parseArgs(["e2e", "--filter", "token-usage", "--filter=settings-media",
    "--filter", "token-usage"]));
  assert.match(selected.scope, /定向/);
  assert.deepEqual(find(selected, "desktop-e2e").tests, ["token-usage.e2e.cjs", "settings-media-sheet.e2e.cjs"]);
  assert.equal(ids(selected).filter(id => id === "renderer-build").length, 1);
  assert.deepEqual(ids(createPlan(parseArgs(["e2e", "--list"]))), ["desktop-e2e"]);
  assert.equal(parseArgs(["gate", "--plan"]).preview, true);
  assert.throws(() => createPlan(parseArgs(["e2e", "--filter=token-usage", "--filter=missing-suite"])), /E2E_FILTER_EMPTY/);
  assert.throws(() => createPlan(parseArgs(["e2e", "--filter"])), /E2E_FILTER_REQUIRED/);
});

test("Windows 脱仓仅随交付验证，暂存、冒烟和打包顺序固定", () => {
  for (const plan of [unit, gate, fast("apps/desktop/electron/main.cjs")]) {
    assert.ok(!find(plan, "desktop-tests").tests.some(file => file.includes("packaged-backend-smoke")));
  }
  const { scripts } = JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8"));
  assert.match(scripts["package:win"], /prepare:win && npm run test:packaged && .*electron-builder/);
  const file = "tests/packaging/packaged-backend-smoke.test.cjs";
  assert.ok(scripts["test:packaged"].includes(file));
  assert.ok(fs.existsSync(path.join(desktopDir, file)));
});

test("Electron 截图随运行编号隔离，直接运行不写历史专项目录", () => {
  function output(name) {
    const env = { ...process.env };
    if (name === undefined) delete env.NOWADAYS_E2E_RUN;
    else env.NOWADAYS_E2E_RUN = name;
    return spawnSync(process.execPath, ["-p", "require('./tests/helpers/paths.cjs').testResultsDir"],
      { cwd: desktopDir, env, encoding: "utf8", windowsHide: true });
  }
  const name = "e2e-2026-12-14T01-02-03-456Z-1234abcd";
  const base = path.resolve(desktopDir, "../../test-results/desktop-e2e");
  assert.equal(output(name).stdout.trim(), path.join(base, name, "artifacts"));
  assert.equal(output().stdout.trim(), path.join(base, "manual", "artifacts"));
  assert.match(output("../outside").stderr, /E2E_RUN_NAME_INVALID/);
});

test("无改动与纯文档不启动业务回归，脚本和设计令牌按实际消费者补检", () => {
  for (const plan of [fast(), fast("README.md", "apps/backend/README.md", "docs/STATUS.md")]) {
    assert.deepEqual(ids(plan), ["docs", "hygiene"]);
  }
  assert.ok(find(fast("scripts/verify.mjs"), "verify-tests"));
  assert.ok(find(fast("apps/desktop/tests/helpers/run-e2e.cjs"), "verify-tests"));
  const token = fast("docs/design/character-studio/tokens.json");
  for (const id of ["renderer-check", "renderer-tests", "desktop-tests"]) assert.ok(find(token, id));
  assert.ok(find(fast("apps/desktop/renderer/src/feed/page.tsx"), "feed-integration"));
  assert.ok(find(fast("apps/desktop/package-lock.json"), "desktop-tests"));
});

test("页面样式保留检查并合并对应专项，公共、移除、混合源码或跨包影响恢复全量", () => {
  const src = "apps/desktop/renderer/src/";
  const story = src + "stories/workspace.css";
  const plan = fast(story, src + "styles/conversation.css");
  const { tests } = find(plan, "renderer-tests");
  const full = find(unit, "renderer-tests").tests;
  assert.ok(find(plan, "renderer-check"));
  assert.ok(tests.length < full.length);
  assert.equal(new Set(tests).size, tests.length);
  for (const name of ["interactive-story", "conversation-stage", "ui-layouts", "ui-motion"]) {
    assert.ok(tests.includes("tests/" + name + ".test.ts"), name);
  }
  for (const file of [src + "ui/theme.css", src + "styles/shell.css", src + "stories/removed.css",
    src + "stories/StoryStudio.tsx", "apps/backend/src/domain/model-providers.ts"]) {
    assert.deepEqual(find(fast(story, file), "renderer-tests").tests, full, file);
  }
  assert.deepEqual(find(gate, "renderer-tests").tests, full);
});

test("单改渲染器使用的后端值、类型或间接依赖时，同时验证消费者", () => {
  const sources = ["appearance-import", "model-providers", "message-segments", "reply-format",
    "model-capabilities", "image-service", "scene-image-settings", "sprite-performance", "token-usage",
    // message-segments 通过 .js 后缀引用这个 TS 模块。
    "dialogue-markup", "conversation-stream"];
  for (const name of sources) {
    const file = "apps/backend/src/domain/" + name + ".ts";
    const plan = fast(file);
    assert.ok(find(plan, "backend-typecheck"), file);
    assert.ok(find(plan, "renderer-check"), file);
    assert.match(find(plan, "renderer-tests").reason, /跨包/, file);
    assert.ok(!find(plan, "renderer-build"), file);
  }
  assert.ok(!find(fast("apps/backend/src/storage/core/schema.ts"), "renderer-check"));
  const both = fast("apps/backend/src/domain/token-usage.ts", "apps/desktop/renderer/src/token-usage.ts");
  assert.equal(ids(both).filter(id => id === "renderer-tests").length, 1);
});

test("RP 剧本、共享前缀和流式语音变动保留正式运行时与离线对照", () => {
  for (const path of ["scripts/eval/rp-standard-scripts.ts", "src/application/conversation/room-shared-prefix-experiment.ts"]) {
    const plan = fast("apps/backend/" + path);
    assert.ok(find(plan, "backend-eval-tests").tests.includes("scripts/eval/rp-prefix.test.mjs"));
    assert.ok(find(plan, "backend-tests").tests.includes("tests/integration/rp-phase7-gates.test.ts"));
  }
});

test("单文件改动保留直接引用和业务回归，跨模块合并不重复", () => {
  const imports = indexBackendImports(all);
  const cases = [
    ["src/application/story/story-service.ts", "interactive-story-store", "interactive-story-api", "story-continue", "group-rooms"],
    ["src/scene/comfyui-client.ts", "comfyui-client", "scene-image-auto"],
    ["src/domain/user-profile.ts", "user-profile", "roleplay-runtime", "staged-card-and-progression"],
    ["src/model/outbound-network.ts", "outbound-network", "network-proxy-settings"],
    ["src/mcp/browser/pages.ts", "managed-browser", "tool-images", "role-external-runtimes"],
    ["src/domain/worldbook.ts", "story-continue", "worldbook-lookup", "room-prefix-cache"],
    ["src/storage/conversation/proactive-share-store.ts", "proactive-shares", "autonomy-reflection-and-diary", "role-exchanges"],
    ["src/mcp/model-proxy.ts", "pi-wire-protocols", "mcp-execution"],
    ["src/application/conversation/tool-image-receipt.ts", "tool-images", "conversation-attachments", "group-rooms"],
    ["src/application/conversation/room-stage-evidence-service.ts", "room-stage-evidence", "stage-evidence-policy", "group-rooms"],
    ["src/domain/room-stage-policy.ts", "room-stage-evidence", "stage-verification-boundaries"],
    ["src/application/role/role-external-runtimes.ts", "role-external-runtimes", "role-deletion", "role-transfer"],
    ["src/skills/official-skill.ts", "official-skill", "skill-run"],
    ["src/application/transfer/role-module-import.ts", "role-module-import-apply", "role-transfer"],
    ["src/tts/cloud-speech.ts", "provider-catalog", "voice-tts", "streaming-speech", "rp-phase7-gates"],
  ];
  for (const [file, ...names] of cases) {
    const { tests } = selectBackend([file], all, () => imports);
    assert.ok(tests.length < all.length, file);
    for (const name of names) assert.ok(tests.some(test => test.endsWith("/" + name + ".test.ts")), name);
  }
  // 这些用例的文件名与源码不同，专门验证导入索引本身。
  assert.ok(imports.get("src/model/protocols.ts").has("tests/integration/dialogue-context-cache.test.ts"));
  for (const [source, direct] of imports) {
    if (!source.startsWith("src/")) continue;
    const { tests } = selectBackend([source], all, () => imports);
    for (const file of direct) assert.ok(tests.includes(file), source + " → " + file);
  }
  const changed = "tests/unit/role-access.test.ts";
  const selection = selectBackend([...cases.map(([file]) => file), changed], all, () => imports);
  assert.equal(new Set(selection.tests).size, selection.tests.length);
  assert.ok(selection.tests.includes(changed));
  assert.ok(selection.tests.includes("tests/unit/architecture-boundaries.test.ts"));
});

test("对话核心沿夹具与源码回溯，补入运行时装配的直聊、群聊、恢复及工具边界", () => {
  let imports;
  const getImports = (tests, indirect) => imports ??= indexBackendImports(tests, indirect);
  const source = name => "src/application/conversation/" + name + ".ts";
  for (const [name, ...specific] of [
    ["agent-context", "prompt-budget", "room-prefix-cache"],
    ["agent-graph", "model-stream", "agent-graph-inline-performance", "tool-images", "memory-delivery", "autonomy-boundaries"],
    ["agent-tools", "mcp-execution", "skill-run", "resource-task", "pi-shared-tools", "behavior-context", "proactive-shares"],
    ["conversation-execution-runner", "stage-proof-delivery", "autonomy-scheduling", "execution-output-crash-recovery",
      "conversation-inline-performance", "scene-relocation-delivery", "scene-field-overlay-delivery", "behavior-context"],
    ["turn-engine", "agent-graph", "scene-output-execution", "task-plan-control"],
  ]) {
    const { tests } = selectBackend([source(name)], all, getImports);
    assert.ok(tests.length < all.length && tests.every(test => all.includes(test)), name);
    for (const suite of ["architecture-boundaries", "conversation-loop", "checkpoint-recovery", "background-tools",
      "dialogue-action-agreement", "autonomy-runtime", "group-rooms", "rp-phase7-gates", ...specific]) {
      assert.ok(tests.some(test => test.endsWith("/" + suite + ".test.ts")), name + " → " + suite);
    }
  }
  // 不依赖某条业务用例恰好经由特定夹具，模拟两条路径及夹具相互引用。
  const viaFixture = "tests/integration/fixture-user.test.ts";
  const edges = new Map([
    [source("agent-context"), ["helper.ts", "fixture.ts"]],
    ["helper.ts", ["fixture.ts", viaFixture]],
    ["fixture.ts", ["helper.ts", viaFixture]],
  ]);
  const indirect = selectBackend([source("agent-context")], [...all, viaFixture], (_, trace) => trace ? edges : new Map());
  assert.deepEqual(indirect.tests.filter(file => !all.includes(file)), [viaFixture]);
  const core = "apps/backend/" + source("agent-graph");
  const mixed = fast(core, "apps/backend/src/application/role/role-access.ts");
  assert.ok(find(mixed, "backend-tests").full);
});

test("共享存储、权限、未知或移除路径、锁文件及公共样例升级全量", () => {
  for (const file of ["src/storage/core/schema.ts", "src/application/role/role-access.ts",
    "src/security/secret-cipher.ts", "src/scene/deleted.ts", "src/unknown-module.ts", "package-lock.json",
    "tests/fixtures/conversation-fixture.ts", "tests/integration/deleted.test.ts"]) {
    const step = find(fast("apps/backend/" + file), "backend-tests");
    assert.equal(step.full, true, file);
    assert.match(step.reason, /全量/);
  }
  assert.ok(find(fast("apps/pi-mcp/src/registry.mjs"), "backend-tests").tests.includes("tests/unit/architecture-boundaries.test.ts"));
  assert.deepEqual(find(fast("apps/backend/tests/unit/model-protocols.test.ts"), "backend-tests").tests,
    ["tests/unit/model-protocols.test.ts"]);
});

test("关键字只检查命中包，拼写错误和无效 Git 基线均不能静默通过", () => {
  for (const args of [["fast", "--", "worker-helpers"], ["fast", "--filter", "worker-helpers"]]) {
    const plan = createPlan(parseArgs(args));
    assert.deepEqual(ids(plan), ["docs", "hygiene", "pi-tests"]);
    assert.deepEqual(find(plan, "pi-tests").tests, ["test/worker-helpers.test.mjs"]);
  }
  assert.throws(() => createPlan(parseArgs(["fast", "model", "no-such-test"])), /VERIFY_FILTER_EMPTY/);
  assert.throws(() => parseArgs(["fast", "--filter"]), /VERIFY_FILTER_REQUIRED/);
  assert.throws(() => parseArgs(["fast", "--base", "HEAD", "model"]), /VERIFY_BASE_WITH_FILTER/);
  assert.throws(() => parseArgs(["gate", "--filter", "foo"]), /VERIFY_ARGUMENT_INVALID/);
  assert.throws(() => changedFiles("invalid ref name"));
});
