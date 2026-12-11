import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";

const backend = fileURLToPath(new URL("../../", import.meta.url));

function setup(t: TestContext) {
  const results = process.env.P1_REVIEW_TMP_ROOT ?? path.resolve(backend, "../../test-results/backend-acceptance");
  fs.mkdirSync(results, { recursive: true });
  const root = fs.mkdtempSync(path.join(results, "module-apply-"));
  const config = parseBackendConfig(["--app-root", path.join(root, "install"), "--port", "0"]);
  const app = createBackendApp(config, { disableMemoryRuntime: true, disablePresetAssistant: true });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { app, root, transfer: app.services.roleTransfer };
}

test("世界书草稿在确认前不写入，手填设定可创建角色并保留空书", async t => {
  const { app, root, transfer } = setup(t);
  const source = path.join(root, "empty-book.json");
  fs.writeFileSync(source, JSON.stringify({
    format: "nowadays-worldbook-v1", book: { name: "留待填写", enabled: false, entries: [] },
  }));
  const inspected = await transfer.inspectModuleImport({ entry: "create", source });
  assert.equal(inspected.kind, "modules");
  const item = inspected.modules[0]?.items[0];
  assert.ok(item);
  const draft = {
    entry: "create" as const, source, target: { kind: "new" as const },
    selection: [{ module: "worldbooks" as const, id: item.id }],
  };
  const before = app.services.roles.listRoles();
  const missing = await transfer.previewModuleImport(draft);
  assert.equal(missing.requiresDefinition, true);
  assert.equal(missing.previewId, null);
  const options = { createDefinition: { displayName: "手填角色", profile: "这是手填设定" } };
  const cancelled = await transfer.previewModuleImport({ ...draft, options });
  assert.ok(cancelled.previewId);
  assert.deepEqual(app.services.roles.listRoles(), before);
  const confirmed = await transfer.previewModuleImport({ ...draft, options });
  assert.ok(confirmed.previewId);
  const result = await transfer.confirmModuleImport(confirmed.previewId);
  const created = app.services.roles.getRole(result.roleId);
  assert.equal(created.displayName, "手填角色");
  assert.equal(created.definition.text, "这是手填设定");
  const [book] = app.services.roles.getWorldbooks(created.roleId).books;
  assert.ok(book);
  assert.equal(book.name, "留待填写");
  assert.equal(book.enabled, false);
  assert.deepEqual(book.entries, []);
});

test("外观入口按套选择标准服饰并可确认导入独立服饰目录", async t => {
  const { app, root, transfer } = setup(t);
  const role = app.services.roles.createRole({ displayName: "试衣角色", definition: { text: "试衣" } });
  const source = path.join(root, "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  const manifestFile = path.join(source, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.modules.outfits.items.push("second");
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const second = path.join(source, "outfits", "second");
  fs.cpSync(path.join(source, "outfits", "everyday"), second, { recursive: true });
  const secondManifest = path.join(second, "outfit.json");
  const outfit = JSON.parse(fs.readFileSync(secondManifest, "utf8"));
  fs.mkdirSync(path.join(second, "sprites"), { recursive: true });
  fs.copyFileSync(path.join(second, "home.webp"), path.join(second, "sprites", "smile.webp"));
  const performance = { voice: "轻声回应", motion: "nod" };
  outfit.sprites = [{ id: "smile", name: "微笑", ext: "webp", performance }];
  fs.writeFileSync(secondManifest, JSON.stringify({ ...outfit, name: "午后便装" }));

  const current = { entry: "outfits" as const, roleId: role.roleId };
  const target = { kind: "existing" as const, roleId: role.roleId };
  const inspected = await transfer.inspectModuleImport({ ...current, source });
  assert.equal(inspected.kind, "modules");
  assert.deepEqual(inspected.modules.map(module => module.key), ["outfits"]);
  assert.deepEqual(inspected.modules[0]?.items.map(item => item.id), ["everyday", "second"]);
  const before = app.services.appearance.list(role.roleId);
  const preview = await transfer.previewModuleImport({
    ...current, source, target, selection: [{ module: "outfits", id: "everyday" }],
  });
  assert.ok(preview.previewId);
  assert.deepEqual(preview.items.map(item => item.id), ["everyday"]);
  assert.deepEqual(app.services.appearance.list(role.roleId), before);
  await transfer.confirmModuleImport(preview.previewId);
  assert.equal(app.services.appearance.list(role.roleId).items.some(item => item.name === "午后便装"), false);

  const independent = await transfer.inspectModuleImport({ ...current, source: second });
  assert.equal(independent.kind, "modules");
  assert.deepEqual(independent.modules[0]?.items.map(item => item.label), ["午后便装"]);
  const input = { ...current, source: second, target, selection: [{ module: "outfits" as const, id: "second" }] };
  const loose = await transfer.previewModuleImport(input);
  assert.ok(loose.previewId);
  fs.writeFileSync(secondManifest, JSON.stringify({ ...outfit, name: "午后便装", description: "预检后编辑" }));
  await assert.rejects(transfer.confirmModuleImport(loose.previewId), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
  const updated = await transfer.previewModuleImport(input);
  assert.ok(updated.previewId);
  await transfer.confirmModuleImport(updated.previewId);
  const imported = app.services.appearance.list(role.roleId).items.find(item => item.name === "午后便装");
  assert.ok(imported?.home);
  assert.equal(imported.description, "预检后编辑");
  assert.deepEqual(imported.sprites[0]?.performance, performance);
});

test("模块导入在素材写入后遇到数据库错误时回收文件、模板和角色数据，可重试同一确认", async t => {
  const { app, root, transfer } = setup(t);
  const role = app.services.roles.createRole({ displayName: "目标", definition: { text: "原有设定" } });
  const paths = rolePaths(app.config.dataRoot, role.roleId);
  const source = path.join(root, "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  const manifestFile = path.join(source, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  fs.mkdirSync(path.join(source, "voice"));
  fs.writeFileSync(path.join(source, "voice/reference.wav"),
    Buffer.from("524946462800000057415645666d74201000000001000100c05d000080bb000002001000646174610400000001000200", "hex"));
  manifest.modules.voice = "voice/reference.wav";
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));

  const target = { kind: "existing" as const, roleId: role.roleId };
  const materials = await transfer.inspectModuleImport({ source, entry: "status" });
  assert.equal(materials.kind, "modules");
  const selection = materials.modules.filter(module => module.key !== "card")
    .flatMap(module => module.items.map(item => ({ module: module.key, id: item.id })));
  const prepared = await transfer.previewModuleImport({
    source, entry: "status", target, selection, options: { presetBindId: "quiet-scene", outfitBindId: "everyday" },
  });
  const previewId = prepared.previewId;
  assert.ok(previewId);
  const presets = app.services.roles.listDialoguePresets();
  const preset = app.services.roles.getRoleDialoguePreset(role.roleId);
  const assets = fs.readdirSync(paths.appearanceDir);
  const voice = fs.readdirSync(paths.voiceDir);
  app.roleAccess.withStore(role.roleId, storage => storage.business.db.exec(
    "CREATE TRIGGER fail_import_voice BEFORE INSERT ON voice_assets BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
  ));
  await assert.rejects(transfer.confirmModuleImport(previewId), /fixture write failure/);
  assert.deepEqual(app.services.roles.getWorldbooks(role.roleId).books, []);
  assert.deepEqual(app.services.roles.listDialoguePresets(), presets);
  assert.deepEqual(app.services.roles.getRoleDialoguePreset(role.roleId), preset);
  assert.deepEqual(fs.readdirSync(paths.appearanceDir), assets);
  assert.deepEqual(fs.readdirSync(paths.voiceDir), voice);
  app.roleAccess.withStore(role.roleId, storage => storage.business.db.exec("DROP TRIGGER fail_import_voice"));
  const { roleId, created } = await transfer.confirmModuleImport(previewId);
  assert.equal(roleId, role.roleId);
  assert.equal(created, false);
  assert.equal(app.services.roles.getWorldbooks(role.roleId).books.length, 1);
  assert.deepEqual(await transfer.confirmModuleImport(previewId), { roleId, created });
});

test("新角色发布失败时不保留角色索引、目录或全局模板", async t => {
  const { app, root, transfer } = setup(t);
  const source = path.join(root, "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  const inspected = await transfer.inspectModuleImport({ source, entry: "create" });
  assert.equal(inspected.kind, "modules");
  const selection = inspected.modules.flatMap(module => module.items.map(item => ({ module: module.key, id: item.id })));
  const preview = await transfer.previewModuleImport({ source, entry: "create", target: { kind: "new" }, selection });
  const previewId = preview.previewId;
  assert.ok(previewId);
  const roles = app.services.roles.listRoles();
  const presets = app.services.roles.listDialoguePresets();
  const rolesDir = path.join(app.config.dataRoot, "roles");
  const directories = fs.existsSync(rolesDir) ? fs.readdirSync(rolesDir) : [];
  app.appStore.db.exec(`CREATE TRIGGER fail_publish_role BEFORE UPDATE OF init_status ON roles
    WHEN NEW.init_status = 'ready' BEGIN SELECT RAISE(ABORT, 'fixture publish failure'); END`);
  await assert.rejects(transfer.confirmModuleImport(previewId), /fixture publish failure/);
  assert.deepEqual(app.services.roles.listRoles(), roles);
  assert.deepEqual(app.services.roles.listDialoguePresets(), presets);
  assert.deepEqual(fs.readdirSync(rolesDir), directories);
  app.appStore.db.exec("DROP TRIGGER fail_publish_role");
  assert.equal((await transfer.confirmModuleImport(previewId)).created, true);
});

test("导入的记忆和日记能全文检索，现场和手机历史可读且不排队重放", async t => {
  const { app, root, transfer } = setup(t);
  const source = path.join(root, "experience");
  const records = {
    memory: [{ id: "garden", date: "2026-12-01", title: "温室初访", summary: "找到了石榴树", subjectiveExperience: "时光标本" }],
    diaries: [{ id: "daily", date: "2026-12-01", content: "# 温室日记\n水彩颜料在架上。" }],
    conversations: [
      { id: "phone", windowId: "direct", sequence: 1, sender: "user", channel: "phone", content: "把水彩放哪里？", createdAt: "2026-12-01T10:00:00+08:00" },
      { id: "scene", windowId: "direct", sequence: 2, sender: "assistant", channel: "scene", content: "画笔和颜料已经收好。", createdAt: "2026-12-01T10:01:00+08:00" },
    ],
  };
  const modules = Object.fromEntries(Object.keys(records).map(key => [key, key + "/records.json"]));
  for (const [key, rows] of Object.entries(records)) {
    fs.mkdirSync(path.join(source, key), { recursive: true });
    fs.writeFileSync(path.join(source, key, "records.json"), JSON.stringify(rows));
  }
  fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ spec: "nowadays.files/v2", id: "history", revision: 1, modules }));
  const inspected = await transfer.inspectModuleImport({ source, entry: "create" });
  assert.equal(inspected.kind, "modules");
  const selection = inspected.modules.flatMap(module => module.items.map(item => ({ module: module.key, id: item.id })));
  const preview = await transfer.previewModuleImport({
    source, entry: "create", target: { kind: "new" }, selection,
    options: { createDefinition: { displayName: "温室角色", profile: "负责照料植物。" } },
  });
  assert.ok(preview.previewId);
  const { roleId } = await transfer.confirmModuleImport(preview.previewId);
  const memory = app.services.memory;
  const found = await memory.searchHybrid(roleId, { query: "时光标本", types: ["event"] }, { mode: "manual" });
  assert.equal(found.items.length, 1);
  assert.equal(memory.getEvent(roleId, found.items[0]!.id).summary, "找到了石榴树");
  const diary = await memory.searchHybrid(roleId, { query: "水彩颜料", types: ["diary"] }, { mode: "manual" });
  assert.equal(diary.items.length, 1);
  assert.equal(memory.getDiary(roleId, diary.items[0]!.id).content, records.diaries[0]!.content);
  const { defaultWindowId } = app.services.roles.getRole(roleId);
  const history = app.services.messages.list(roleId, defaultWindowId, null, 10);
  assert.deepEqual(history.items.map(({ channel, content }) => ({ channel, content })),
    records.conversations.map(({ channel, content }) => ({ channel, content })));
  app.roleAccess.withStore(roleId, storage => {
    assert.deepEqual(new ConversationStore(storage.business.db, roleId).listPendingWindows(), []);
  });
});
