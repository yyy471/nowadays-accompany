import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import {
  captureRoleTransfer,
  resolveRoleTransferBindings,
  stageRoleTransfer,
} from "../../src/application/transfer/role-transfer-package.js";
import { AppError } from "../../src/domain/errors.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import type { WindowRecord } from "../../src/storage/role/role-store.js";

const options = { disablePresetAssistant: true, disableMemoryRuntime: true };

function installation() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-role-window-source-"));
  return parseBackendConfig(["--app-root", root, "--port", "0"]);
}

function removeInstallation(config: ReturnType<typeof installation>): void {
  fs.rmSync(config.appRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** 运行时内部窗口沿用调度器的存储层专用路径，不经过 RoleService 的用户入口。 */
function createInternalWindow(
  config: ReturnType<typeof installation>,
  roleId: string,
): WindowRecord {
  const storage = RoleStorage.openExisting(rolePaths(config.dataRoot, roleId));
  try {
    return storage.business.getOrCreateWindow({
      roleId,
      kind: "custom",
      source: "nowadays-autonomy",
    });
  } finally {
    storage.close();
  }
}

test("RoleService 默认隐藏内部自主窗口、保留历史来源并拒绝外部写入保留来源", async (t) => {
  const config = installation();
  const app = createBackendApp(config, options);
  t.after(async () => {
    await app.close();
    removeInstallation(config);
  });
  const role = app.services.roles.createRole({
    displayName: "阿澄",
    definition: { text: "记得一起看过的旧地图。" },
  });
  const legacy = app.services.roles.createWindow(role.roleId, {
    kind: "custom",
    source: "qq",
  });

  const internal = createInternalWindow(config, role.roleId);

  const visible = app.services.roles.listWindows(role.roleId);
  assert.deepEqual(visible.map((window) => window.windowId), [
    role.defaultWindowId,
    legacy.windowId,
  ]);
  assert.ok(visible.every((window) => window.source !== "nowadays-autonomy"));

  const all = app.services.roles.listWindows(role.roleId, { includeInternal: true });
  assert.ok(all.some((window) =>
    window.windowId === internal.windowId && window.source === "nowadays-autonomy"));

  assert.throws(
    () => app.services.roles.createWindow(role.roleId, {
      kind: "custom",
      source: "nowadays-autonomy",
    }),
    (error: unknown) => error instanceof AppError && error.code === "WINDOW_SOURCE_RESERVED",
  );

  // 旧历史自定义来源不受保留值校验影响。
  const historical = app.services.roles.createWindow(role.roleId, {
    kind: "custom",
    source: "legacy-client",
  });
  assert.equal(historical.source, "legacy-client");
});

test("角色包导入复原内部自主窗口与历史自定义来源", async (t) => {
  const source = installation();
  const target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => {
    await app.close();
    removeInstallation(source);
    removeInstallation(target);
  });
  const role = app.services.roles.createRole({
    displayName: "阿澄",
    definition: { text: "记得一起看过的旧地图。" },
  });
  app.services.roles.createWindow(role.roleId, { kind: "custom", source: "qq" });

  const internal = createInternalWindow(source, role.roleId);

  const pkg = captureRoleTransfer(source, role.roleId);
  assert.equal(
    pkg.tables.windows.find((row) => row.window_id === internal.windowId)?.source,
    "nowadays-autonomy",
  );

  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    const sources = restored.business.listWindows(role.roleId)
      .map((window) => window.source)
      .sort();
    assert.deepEqual(sources, ["nowadays", "nowadays-autonomy", "qq"]);
  } finally {
    restored.close();
  }
});
