import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { XIA_CHENG_BUILTIN_KEY } from "../../src/application/role/preset-assistant.js";
import { AppearanceStore } from "../../src/storage/media/appearance-store.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p21-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

/**
 * 包 3 §3.2：打包产物把预置素材放在应用资源目录，由桌面壳显式传给后端；
 * 这里用隔离的 resources 布局验证后端能按该路径初始化夏澄的官方介绍与预置服饰差分。
 */
test("包3：按隔离构建产物的预置素材目录初始化夏澄外观并保持重启幂等", async () => {
  const root = tempRoot();
  try {
    const resources = path.join(root, "resources");
    const presetAssetsDir = path.join(resources, "preset-assets");
    fs.mkdirSync(presetAssetsDir, { recursive: true });
    // 模拟 electron-builder extraResources 的拷贝结果：只有素材，不含源码路径。
    fs.cpSync(path.resolve("assets", "presets"), presetAssetsDir, { recursive: true });
    const outfitsDir = path.join(presetAssetsDir, "xiacheng", "outfits");
    fs.cpSync(path.join(outfitsDir, "default"), path.join(outfitsDir, "unlisted"), { recursive: true });

    const config = parseBackendConfig([
      "--app-root",
      path.join(root, "app"),
      "--preset-assets-dir",
      presetAssetsDir,
      "--port",
      "0",
    ]);
    assert.equal(config.presetAssetsDir, path.resolve(presetAssetsDir));

    const first = createBackendApp(config, { disableMemoryRuntime: true });
    const builtin = first.appStore.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY);
    assert.ok(builtin, "隔离布局下仍应创建内置夏澄");
    const outfits = first.services.appearance.list(builtin.roleId).items;
    assert.equal(outfits.length, 1, "只播种日常常服");
    assert.ok(outfits.every((item) => item.isPreset));
    assert.ok(outfits.every((item) => item.presetKey !== null));

    const daily = outfits.find((item) => item.presetKey === "default");
    assert.ok(daily, "应存在 default 预置服饰");
    assert.ok(daily.home, "预置服饰应带主页立绘");
    assert.ok(daily.sprites.length > 0, "预置服饰应带对话差分");
    assert.equal(daily.sprites.filter(asset => asset.performance).length, 7);
    const happy = daily.sprites.find(asset => asset.fileName === "happy.png")!;
    const shy = daily.sprites.find(asset => asset.fileName === "shy.png")!;
    assert.equal(happy.performance?.motion, "hop");
    assert.ok(happy.performance?.voice);
    await first.services.appearance.renameOutfit(builtin.roleId, daily.outfitId, {
      spritePerformances: { [happy.assetId]: {}, [shy.assetId]: { voice: "我的语气" } },
    });
    const homeFile = first.services.appearance.readAsset(builtin.roleId, daily.home.assetId);
    assert.ok(homeFile.data.length > 0);
    assert.match(homeFile.mediaType, /^image\//);

    // 初始化后默认穿着预置服饰，避免进入对话卡在「正在换装」。
    const state = first.services.roles.getState(builtin.roleId).state;
    assert.equal(state.outfitId, daily.outfitId);

    const roleView = first.services.roles.getRole(builtin.roleId);
    assert.equal(roleView.isBuiltin, true);
    assert.ok(roleView.bio.length > 20, "官方介绍应随隔离布局写入");

    const custom = first.roleAccess.withStore(builtin.roleId, storage => {
      const store = new AppearanceStore(storage.business.db, builtin.roleId);
      const now = new Date().toISOString();
      const retired = store.createOutfitWithAssets({ name: "旧预置", description: null, assets: [], now, isPreset: true, presetKey: "unlisted" });
      const own = store.createOutfitWithAssets({ name: "自定义礼服", description: null, assets: [], now });
      storage.business.setState({ roleId: builtin.roleId, state: { ...state, outfitId: retired.outfitId } });
      return own;
    });
    const idsBefore = [daily.outfitId, custom.outfitId].sort();
    await first.close();

    // 升级重启：退役第二套系统预置，保留自定义服饰，切回同一套常服。
    const second = createBackendApp(config, { disableMemoryRuntime: true });
    try {
      const after = second.services.appearance.list(builtin.roleId).items;
      assert.deepEqual(after.map((item) => item.outfitId).sort(), idsBefore);
      const saved = after.find(item => item.outfitId === daily.outfitId)!.sprites;
      assert.deepEqual(saved.find(asset => asset.assetId === happy.assetId)?.performance, {});
      assert.deepEqual(saved.find(asset => asset.assetId === shy.assetId)?.performance, { voice: "我的语气" });
      assert.equal(second.services.roles.getState(builtin.roleId).state.outfitId, daily.outfitId);
    } finally {
      await second.close();
    }
  } finally {
    cleanupDir(root);
  }
});

test("退役保留旧预置上的自传主页图、参考图与提示词，并维持原服饰 ID", async () => {
  const root = tempRoot();
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const first = createBackendApp(config, { disableMemoryRuntime: true });
  try {
    const roleId = first.appStore.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY)!.roleId;
    const old = first.roleAccess.withStore(roleId, ({ business }) =>
      new AppearanceStore(business.db, roleId).createOutfitWithAssets({
        name: "旧预置", description: null, assets: [], now: new Date().toISOString(), isPreset: true, presetKey: "unlisted",
      }));
    const data = fs.readFileSync(path.resolve("assets/presets/xiacheng/outfits/default/home.png"));
    const home = await first.services.appearance.replaceHome(roleId, old.outfitId, { fileName: "user-home.png", data });
    const reference = await first.services.sceneImageSettings.uploadReference(roleId, old.outfitId, { fileName: "user-anchor.png", data });
    first.services.appearance.importOutfitPrompt(roleId, old.outfitId, "个人提示词", null);
    await first.close();

    const second = createBackendApp(config, { disableMemoryRuntime: true });
    try {
      const outfits = second.services.appearance.list(roleId).items;
      assert.deepEqual(outfits.filter(outfit => outfit.isPreset).map(outfit => outfit.presetKey), ["default"]);
      const custom = outfits.find(outfit => outfit.outfitId === old.outfitId);
      assert.equal(custom?.presetKey, null);
      assert.equal(custom?.home?.assetId, home.assetId);
      assert.equal(custom?.imagePrompt, "个人提示词");
      assert.deepEqual(second.services.appearance.readAsset(roleId, home.assetId).data, data);
      assert.deepEqual(second.services.sceneImageSettings.listReferences(roleId).items, [reference]);
      assert.ok(fs.existsSync(path.join(rolePaths(config.dataRoot, roleId).appearanceDir, `${reference.assetId}.png`)));
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
    cleanupDir(root);
  }
});

test("主角色库缺少索引时，退役检查延后且其他角色仍可读取", async () => {
  const root = tempRoot();
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const first = createBackendApp(config, { disableMemoryRuntime: true });
  try {
    const admin = first.appStore.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY)!;
    const other = createLegacyRole(first, { displayName: "普通角色", definition: { text: "测试" }, state: {} });
    await first.close();
    const db = new Database(rolePaths(config.dataRoot, admin.roleId).businessDatabasePath);
    try {
      db.exec("DROP INDEX idx_messages_window_submission");
    } finally {
      db.close();
    }

    const second = createBackendApp(config, { disableMemoryRuntime: true });
    try {
      assert.equal(second.services.roles.getRole(other.roleId).displayName, "普通角色");
      assert.throws(() => second.services.roles.getRole(admin.roleId), { code: "STORAGE_ERROR" });
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
    cleanupDir(root);
  }
});
