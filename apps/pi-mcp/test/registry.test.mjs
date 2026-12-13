import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertBundledAdapters, readAdapterCatalog } from "../src/registry.mjs";

const builtins = path.join(import.meta.dirname, "../src/adapters");

test("内置执行器清单、入口和 SDK 安装完整，缺件时打包校验失败", async t => {
  assertBundledAdapters(builtins);
  // 仅在 CI 对仓库内置入口检查实际导出。宿主发现和用户配置的安装路径都不执行这些代码。
  for (const id of ["pi", "claude", "codex"]) {
    const adapter = await import(new URL("../src/adapters/" + id + "/index.mjs", import.meta.url));
    assert.equal(typeof adapter.run, "function", id);
  }
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "adapter-package-"));
  t.after(() => temp.remove());
  const root = path.join(temp.path, "src/adapters");
  await fs.mkdir(path.join(root, "claude"), { recursive: true });
  await fs.cp(path.join(builtins, "pi"), path.join(root, "pi"), { recursive: true });
  assert.throws(() => assertBundledAdapters(root), /codex:ENGINEERING_ADAPTER_MISSING/);
  assert.throws(() => assertBundledAdapters(root), /claude:ENGINEERING_MANIFEST_MISSING/);
  assert.throws(() => assertBundledAdapters(root), /pi:ENGINEERING_SDK_NOT_FOUND/);
  await fs.copyFile(path.join(builtins, "claude/manifest.json"), path.join(root, "claude/manifest.json"));
  assert.throws(() => assertBundledAdapters(root), /claude:ENGINEERING_ENTRY_MISSING/);
  assert.ok(readAdapterCatalog(temp.path + "/absent").every(item => item.reason === "ENGINEERING_ADAPTER_ROOT_INVALID"));
});
