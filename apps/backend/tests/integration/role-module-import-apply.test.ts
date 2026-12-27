import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { sceneReference } from "../../src/storage/media/scene-reference.js";
import { inspectImage } from "../../src/application/media/image-inspect.js";
import { writeExperience } from "../../src/application/transfer/role-module-import-experience.js";
import { writePicture } from "../../src/application/transfer/role-module-import-media.js";
import { readRoleModuleDirectoryForValidation } from "../../src/application/transfer/role-module-import-source.js";
import { parsePortableWorldbook } from "../../src/domain/portable-worldbook.js";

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

for (const point of ["before", "after"] as const) {
  test("材料跨库导入意外退出后按角色库凭据恢复 " + point, async t => {
    const results = process.env.P1_REVIEW_TMP_ROOT ?? path.resolve(backend, "../../test-results/backend-acceptance");
    fs.mkdirSync(results, { recursive: true });
    const root = fs.mkdtempSync(path.join(results, "module-crash-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const child = spawnSync(process.execPath, ["--import", "tsx", "tests/fixtures/material-import-crash.ts", root, point],
      { cwd: backend, encoding: "utf8", timeout: 60_000 });
    assert.equal(child.status, point === "before" ? 73 : 74, child.stderr);
    const { roleId, previewId } = JSON.parse(fs.readFileSync(path.join(root, "preview.json"), "utf8"));
    const config = parseBackendConfig(["--app-root", path.join(root, "install"), "--port", "0"]);
    const app = createBackendApp(config, { disableMemoryRuntime: true, disablePresetAssistant: true });
    await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
    const { roles, roleTransfer } = app.services;
    assert.equal(app.appStore.getMeta("material.pending." + previewId), null);
    const committed = point === "after";
    const count = Number(committed);
    assert.equal(roles.getRole(roleId).definitionRevision, 1 + count);
    assert.equal(roles.getWorldbooks(roleId).books.length, count);
    assert.equal(roles.listDialoguePresets().filter(preset => preset.name === "书房对话").length, count);
    assert.equal(app.services.appearance.list(roleId).items.length, count);
    assert.equal(fs.readdirSync(rolePaths(config.dataRoot, roleId).appearanceDir).length > 0, committed);
    if (committed) {
      assert.deepEqual(await roleTransfer.confirmModuleImport(previewId), { roleId, created: false });
      assert.equal(roles.getRole(roleId).definitionRevision, 2);
      assert.equal(roles.getWorldbooks(roleId).books.length, 1);
    } else await assert.rejects(roleTransfer.confirmModuleImport(previewId), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
  });
}

for (const kind of ["modules", "publication"] as const) {
  test("导入提交后收尾失败，删除保留历史再重启不回收角色或模板，旧回执失效 " + kind, async t => {
    const results = process.env.P1_REVIEW_TMP_ROOT ?? path.resolve(backend, "../../test-results/backend-acceptance");
    fs.mkdirSync(results, { recursive: true });
    const root = fs.mkdtempSync(path.join(results, "module-retained-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const config = parseBackendConfig(["--app-root", path.join(root, "install"), "--port", "0"]);
    const boot = () => createBackendApp(config, { disableMemoryRuntime: true, disablePresetAssistant: true });
    const source = path.join(backend, "examples/role-materials/nowadays-files");
    const packet = await readRoleModuleDirectoryForValidation(source);
    assert.equal(packet.kind, "modules");
    const app = boot();
    const { roleTransfer: transfer, feedEvents } = app.services;
    const confirm = (service: typeof transfer, key: string) => kind === "modules"
      ? service.confirmModuleImport(key) : service.confirmPublication(key, null, () => undefined);
    let roleId: string;
    let key: string;
    try {
      app.services.roles.createRole({ displayName: "其他角色", definition: { text: "保留" } });
      const preview = await transfer.previewModuleImport({
        entry: "status", source, target: { kind: "new" }, ...(kind === "publication" && { publication: () => packet }),
        selection: [{ module: "card", id: "card" }, { module: "presets", id: "quiet-scene" }],
        options: { presetBindId: "quiet-scene" },
      });
      assert.ok(preview.previewId);
      key = preview.previewId;
      const emit = feedEvents.emit;
      if (kind === "modules") feedEvents.emit = () => { throw new Error("EVENT_FAILURE"); };
      else app.appStore.db.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON app_meta
        WHEN OLD.key GLOB 'material.pending.*' BEGIN SELECT RAISE(ABORT, 'fixture cleanup failure'); END`);
      try { roleId = (await confirm(transfer, key)).roleId; }
      finally {
        feedEvents.emit = emit;
        app.appStore.db.exec("DROP TRIGGER IF EXISTS fail_cleanup");
      }
      assert.equal(JSON.parse(app.appStore.getMeta("material.pending." + key)!).published, true);
      assert.deepEqual(await confirm(transfer, key), { roleId, created: true });
      await app.services.roleDeletion.remove(roleId, true);
      assert.ok(fs.existsSync(rolePaths(config.dataRoot, roleId).businessDatabasePath));
      await assert.rejects(confirm(transfer, key), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
    } finally { await app.close(); }
    const next = boot();
    try {
      assert.equal(next.appStore.getMeta("material.pending." + key), null);
      assert.equal(next.appStore.getRoleIndex(roleId), null);
      assert.ok(fs.existsSync(rolePaths(config.dataRoot, roleId).businessDatabasePath));
      assert.equal(next.services.roles.listDialoguePresets().filter(preset => preset.name === "书房对话").length, 1);
      await assert.rejects(confirm(next.services.roleTransfer, key), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
    } finally { await next.close(); }
  });
}

test("整卡更换当前服饰主图失败时回滚定义和文件，重试保留服饰、角色名及简介", async t => {
  const { app } = setup(t);
  const { roles, roleCards, appearance } = app.services;
  const stageCardSet = JSON.parse(fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/card/card.json"), "utf8"));
  const photo = async (fileName: string, background: string) => ({ fileName, data: await sharp({
    create: { width: 1, height: 1, channels: 3, background },
  }).png().toBuffer() });
  const { role: { roleId } } = await roleCards.importNewRole({ stageCardSet, displayName: "原名", bio: "原简介",
    portrait: await photo("original.png", "red") });
  const selected = await appearance.importOutfit(roleId, { name: "第二套", home: await photo("active.png", "blue") });
  const state = roles.getState(roleId);
  roles.setState(roleId, { state: { ...state.state, outfitId: selected.outfitId }, expectedVersion: state.stateVersion });
  const before = roles.getRole(roleId);
  const outfits = appearance.list(roleId);
  const paths = rolePaths(app.config.dataRoot, roleId);
  const files = fs.readdirSync(paths.appearanceDir);
  const input = { stageCardSet: { ...stageCardSet, name: "新版卡" }, portrait: await photo("replacement.png", "green"),
    expectedRevision: before.definitionRevision };
  app.roleAccess.withStore(roleId, ({ business }) => business.db.exec(
    "CREATE TRIGGER stop_card BEFORE INSERT ON material_applications BEGIN SELECT RAISE(ABORT,'rollback portrait'); END"));
  await assert.rejects(roleCards.reimportExistingRole(roleId, input), /rollback portrait/);
  assert.deepEqual(roles.getRole(roleId), before);
  assert.deepEqual(appearance.list(roleId), outfits);
  assert.deepEqual(fs.readdirSync(paths.appearanceDir), files);
  app.roleAccess.withStore(roleId, ({ business }) => business.db.exec("DROP TRIGGER stop_card"));
  const result = await roleCards.reimportExistingRole(roleId, input);
  assert.equal(result.portraitOutfitId, selected.outfitId);
  assert.equal(result.role.displayName, "原名");
  assert.equal(result.role.bio, "原简介");
  assert.equal(result.role.definitionRevision, before.definitionRevision + 1);
  assert.equal(roles.getState(roleId).state.outfitId, selected.outfitId);
  assert.deepEqual(appearance.list(roleId).items.map(item => item.home?.fileName), ["original.png", "replacement.png"]);
  assert.equal(fs.readdirSync(paths.appearanceDir).length, files.length);
  await assert.rejects(roleCards.reimportExistingRole(roleId, input), { code: "REVISION_CONFLICT" });
});

test("整卡、模块和签审作品按相同策略替换时定义、书库内容和修订一致", async t => {
  const { app, transfer } = setup(t);
  const source = path.join(backend, "examples/role-materials/nowadays-files");
  const packet = await readRoleModuleDirectoryForValidation(source);
  assert.equal(packet.kind, "modules");
  const card = packet.stageCardSet!;
  const raw = packet.materials.find(item => item.module === "worldbooks")!;
  const { book } = parsePortableWorldbook(raw.data, raw.id, "district.json");
  const { roles } = app.services;
  const results: unknown[] = [];
  for (const kind of ["direct", "modules", "publication"] as const) {
    const { roleId } = roles.createRole({ displayName: "原名", definition: { text: "旧设定" } });
    roles.putWorldbooks(roleId, 0, [{ id: "local", name: book.name, enabled: false, entries: [] }]);
    if (kind === "direct") {
      await app.services.roleCards.reimportExistingRole(roleId, {
        expectedRevision: 1, displayName: card.name, bio: card.bio, worldbooks: [book], stageCardSet: card,
      });
    } else {
      const preview = await transfer.previewModuleImport({
        entry: "status", source, target: { kind: "existing", roleId },
        ...(kind === "publication" && { publication: () => packet }),
        selection: [{ module: "card", id: "card" }, { module: "worldbooks", id: raw.id }, { module: "presets", id: "quiet-scene" }],
        options: { bookConflicts: { [raw.id]: "replace" }, presetBindId: "quiet-scene" },
      });
      assert.ok(preview.previewId);
      assert.deepEqual(preview.bookActions, [{ id: raw.id, name: book.name, action: "replace" }]);
      const key = preview.previewId;
      if (kind === "publication") {
        await assert.rejects(transfer.confirmModuleImport(key), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
        const first = await transfer.confirmPublication(key, roleId, () => undefined);
        assert.deepEqual(await transfer.confirmPublication(key, roleId, () => assert.fail()), first);
      } else {
        await transfer.confirmModuleImport(key);
        assert.equal(transfer.committedPublication(key, roleId), null);
      }
    }
    const { definition, definitionRevision, displayName, bio } = roles.getRole(roleId);
    const { books, revision } = roles.getWorldbooks(roleId);
    assert.equal(books[0]?.id, "local");
    results.push({ definition, definitionRevision, displayName, bio, revision,
      books: books.map(b => ({ ...b, entries: b.entries.map(({ id, ...entry }) => entry) })) });
  }
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[1], results[2]);
});

test("替换旧卡时保留未勾选的内嵌书并清除旧定义字段", async t => {
  const { app } = setup(t);
  const { roles, roleCards } = app.services;
  const { roleId } = roles.createRole({ displayName: "旧卡", definition: { text: "旧设定", payload: {
    data: { character_book: { name: "旧书", entries: [{ keys: ["灯塔"], content: "灯塔在南岸。", enabled: true }] } },
  } } });
  const before = roles.getWorldbooks(roleId).books;
  assert.equal(before.length, 1);
  const stageCardSet = JSON.parse(fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/card/card.json"), "utf8"));
  const saved = await roleCards.reimportExistingRole(roleId, { stageCardSet, expectedRevision: 1, importWorldbook: false });
  assert.deepEqual(saved.role.definition.payload.data, {});
  assert.deepEqual(roles.getWorldbooks(roleId).books, before);
});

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

test("从根、服装集合、单套或单套清单进入，按同一份声明识别并隔离坏套装", async t => {
  const { app, root, transfer } = setup(t);
  const role = app.services.roles.createRole({ displayName: "层级测试", definition: { text: "试衣" } });
  const source = path.join(root, "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  const collection = path.join(source, "outfits");
  const one = path.join(collection, "everyday");
  const file = path.join(one, "outfit.json");
  const home = path.join(one, "home.webp");
  const performance = { voice: "轻声回应", motion: "nod" };
  fs.mkdirSync(path.join(one, "sprites"), { recursive: true });
  for (const name of ["reference", "sprites/quiet", "sprites/happy"]) {
    fs.copyFileSync(home, path.join(one, name + ".webp"));
  }
  fs.writeFileSync(path.join(one, "prompt.txt"), "针织外套");
  fs.writeFileSync(file, JSON.stringify({
    name: "日常常服", home: "home.webp", reference: "reference.webp", prompt: "prompt.txt",
    sprites: [{ id: "quiet", name: "安静", ext: "webp", performance }, { id: "happy", name: "开心", ext: "webp" }],
  }));
  for (const entry of ["outfits", "create", "status"] as const) {
    for (const from of [source, path.join(source, "manifest.json"), collection, one, file]) {
      const result = await transfer.inspectModuleImport({ entry, roleId: role.roleId, source: from });
      assert.equal(result.kind, "modules");
      const items = result.modules.find(item => item.key === "outfits")!.items;
      assert.deepEqual(items.map(item => [item.id, item.label]), [["everyday", "日常常服"]]);
      const defaults = result.modules.find(item => item.key === "outfits")!.defaultItemId;
      assert.equal(defaults, from === source || from === path.join(source, "manifest.json") ? "everyday" : undefined);
      assert.equal(result.wardrobe, undefined);
      if (entry !== "outfits") continue;
      const detail = await transfer.previewModuleItem({
        source: from, entry, roleId: role.roleId, module: "outfits", id: "everyday", picture: 0,
      });
      assert.ok("hasReference" in detail && detail.hasReference);
      assert.equal(detail.prompt, "针织外套");
      assert.equal(detail.sections[0]?.motion, performance.motion);
      assert.equal(detail.sections[0]?.content, performance.voice);
      await assert.rejects(transfer.previewModuleItem({
        source: from, entry, roleId: role.roleId, module: "outfits", id: "everyday", picture: 100,
      }), { code: "ROLE_MODULE_IMPORT_INVALID_SELECTION" });
      const { roleId } = app.services.roles.createRole({ displayName: "局部导入", definition: { text: "试衣" } });
      const plan = await transfer.previewModuleImport({
        source: from, entry, roleId, target: { kind: "existing", roleId }, selection: [{ module: "outfits", id: "everyday" }],
      });
      await transfer.confirmModuleImport(plan.previewId!);
      const suit = app.services.appearance.list(roleId).items[0]!;
      assert.deepEqual(suit.sprites.map(row => row.displayName), ["安静", "开心"]);
      assert.deepEqual(suit.sprites[0]?.performance, performance);
      assert.equal(suit.imagePrompt, "针织外套");
      app.roleAccess.withStore(roleId, store => assert.ok(sceneReference(store, roleId, suit.outfitId)));
    }
  }
  const bad = path.join(collection, "bad");
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, "outfit.json"), "{");
  const pack = path.join(source, "manifest.json");
  const json = JSON.parse(fs.readFileSync(pack, "utf8"));
  json.modules.outfits.items.push("bad");
  fs.writeFileSync(pack, JSON.stringify(json));
  const input = { source, entry: "status" as const };
  const checked = await transfer.inspectModuleImport(input);
  assert.equal(checked.kind, "modules");
  assert.ok(checked.modules.find(item => item.key === "outfits")!.items.find(item => item.id === "bad")?.issue);
  fs.unlinkSync(pack);
  fs.mkdirSync(path.join(source, "standees", "everyday"), { recursive: true });
  fs.copyFileSync(path.join(one, "home.webp"), path.join(source, "standees", "everyday", "other.webp"));
  const mixed = await transfer.inspectModuleImport(input);
  assert.equal(mixed.kind, "modules");
  assert.deepEqual(mixed.modules.map(m => m.key), ["card", "worldbooks", "presets", "outfits"]);
  const variants = mixed.modules.find(m => m.key === "outfits")!.items;
  assert.ok(variants.find(item => item.id === "everyday")?.defaultSelected);
  assert.equal(variants.find(item => item.label.includes("同名旧素材"))?.defaultSelected, false);
  const target = { kind: "existing" as const, roleId: role.roleId };
  const selection = [{ module: "outfits" as const, id: "everyday" }];
  const result = await transfer.previewModuleImport({ ...input, target, selection });
  await transfer.confirmModuleImport(result.previewId!);
  assert.deepEqual(app.services.appearance.list(role.roleId).items.map(item => item.name), ["日常常服"]);
});

test("目录和独立文件区分参考音频、未声明经历与未知 JSON，角色包之间不拼接", async t => {
  const { root, transfer } = setup(t);
  const inspect = (source: string) => transfer.inspectModuleImport({ source, entry: "status" });
  const source = path.join(root, "散件");
  fs.mkdirSync(source);
  const records = path.join(source, "records.json");
  fs.writeFileSync(records, JSON.stringify([{ id: "m1", channel: "scene", content: "历史对话" }]));
  for (const from of [source, records]) await assert.rejects(inspect(from), /manifest\.json/);
  const unknown = path.join(source, "settings.json");
  fs.writeFileSync(unknown, '{"color":"red"}');
  await assert.rejects(inspect(unknown), /无法识别此 JSON/);
  const voice = path.join(source, "voice");
  fs.mkdirSync(voice);
  const file = path.join(voice, "reference.WAV");
  fs.writeFileSync(file, Buffer.from("524946462800000057415645666d74201000000001000100c05d000080bb000002001000646174610400000001000200", "hex"));
  for (const from of [source, voice, file]) {
    const scanned = await inspect(from);
    assert.equal(scanned.kind, "modules");
    assert.deepEqual(scanned.modules.map(m => m.key), ["voice"]);
    const sample = await transfer.previewModuleItem({ source: from, entry: "status", module: "voice", id: "voice" });
    assert.ok("audio" in sample && sample.audio.type === "audio/wav");
    assert.deepEqual(Buffer.from(sample.audio.data, "base64"), fs.readFileSync(file));
    const preview = await transfer.previewModuleImport({
      entry: "status", target: { kind: "new" }, source: from, selection: [{ module: "voice", id: "voice" }],
      options: { createDefinition: { displayName: "试听", profile: "试音" } },
    });
    assert.ok(preview.previewId);
  }
  const parent = path.join(root, "集合");
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, "README.md"), "# 使用说明");
  const sample = path.join(backend, "examples/role-materials/nowadays-files");
  fs.cpSync(sample, path.join(parent, "甲"), { recursive: true });
  assert.equal((await inspect(parent)).kind, "modules");
  fs.cpSync(sample, path.join(parent, "乙"), { recursive: true });
  await assert.rejects(inspect(parent), /多个角色来源/);
});

test("旧素材只传索引，匹配编号并忽略锚点，未选的大图与坏图不影响其他服饰", async t => {
  const { app, root, transfer } = setup(t);
  const { roleId } = app.services.roles.createRole({ displayName: "大衣柜", definition: { text: "试衣" } });
  const source = path.join(root, "角色");
  const image = fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday/home.webp"));
  const write = (name: string, value: string | Buffer = image) => {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  write("standees/06_white_b/home.webp");
  write("expressions/06_white/happy.webp");
  write("outfits/06_white_b/import.json", JSON.stringify({ name: "白衣" }));
  write("outfits/06_white_b/prompt.txt", "白色针织衫");
  fs.truncateSync(write("outfits/06_white_b/anchor.webp"), 270 * 1024 * 1024);
  fs.truncateSync(write("anchor.png", Buffer.from("89504e470d0a1a0a0000000049454e4400000000", "hex")), 270 * 1024 * 1024);
  write("standees/07_skip/home.webp");
  write("outfits/07_skip/import.json", JSON.stringify({ import: false }));
  write("standees/broken/home.webp");
  write("expressions/broken/bad.webp", "bad");
  fs.truncateSync(write("standees/large/home.webp"), 32 * 1024 * 1024 + 1);
  const input = { source, roleId, entry: "outfits" as const };
  const current = await transfer.inspectModuleImport(input);
  const status = await transfer.inspectModuleImport({ source, entry: "status" });
  assert.equal(current.kind, "modules");
  assert.equal(status.kind, "modules");
  assert.deepEqual(current.modules, status.modules);
  assert.ok(current.wardrobe);
  assert.equal(Object.keys(current.wardrobe.suggestedMerges).length, 1);
  const items = current.modules[0]!.items;
  assert.equal(items.length, 3);
  const row = (name: string) => ({ module: "outfits" as const, id: items.find(item => item.label === name)!.id });
  assert.ok(!JSON.stringify(current).includes("anchor.webp"));
  assert.ok(!JSON.stringify(current).includes("base64"));
  const preview = await transfer.previewModuleItem({ ...input, ...row("broken") });
  assert.ok("image" in preview && preview.image);
  const target = { kind: "existing" as const, roleId };
  for (const [name, code] of [["large", "ROLE_MODULE_IMPORT_TOO_LARGE"], ["broken", "IMAGE_FORMAT_UNSUPPORTED"]] as const) {
    await assert.rejects(transfer.previewModuleImport({ ...input, target, selection: [row(name)] }), { code });
  }
  const choice = { name: "白色针织", mergeIds: Object.keys(current.wardrobe.suggestedMerges) };
  const picked = { ...input, target, selection: [row("白衣")], options: { wardrobe: choice } };
  await assert.rejects(transfer.previewModuleImport({ ...picked, options: { wardrobe: { ...choice, homeKey: "unknown" } } }));
  const first = await transfer.previewModuleImport(picked);
  write("expressions/06_white/happy.webp", "更改了文件");
  await assert.rejects(transfer.confirmModuleImport(first.previewId!), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
  assert.equal(app.services.appearance.list(roleId).items.length, 0);
  write("expressions/06_white/happy.webp");
  const second = await transfer.previewModuleImport(picked);
  await transfer.confirmModuleImport(second.previewId!);
  await transfer.confirmModuleImport(second.previewId!);
  const suits = app.services.appearance.list(roleId).items;
  assert.equal(suits.length, 1);
  assert.equal(suits[0]?.name, choice.name);
  assert.equal(suits[0]?.imagePrompt, "白色针织衫");
  assert.ok(suits[0]?.home);
  assert.equal(suits[0]?.sprites.length, 1);
});

test("图片和日记写入只需文件登记接口，创建后写入前各登记一次实际路径", async t => {
  const { app } = setup(t);
  const { roleId, defaultWindowId } = app.services.roles.createRole({ displayName: "登记测试", definition: { text: "记录日常" } });
  const image = fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday/home.webp"));
  const info = await inspectImage(image, "home.webp");
  const content = "# 试衣日记\n今天穿了日常服。";
  const now = "2026-12-01T10:00:00.000Z";
  const tracked: string[] = [];
  const tracker = {
    track(file: string) {
      assert.equal(fs.statSync(file).size, 0);
      tracked.push(file);
    },
  };
  app.roleAccess.withStore(roleId, storage => {
    const asset = writePicture(storage, {
      info, displayName: "日常", fileName: "home.webp", load: () => image,
    }, "home", now, tracker);
    writeExperience(storage, roleId, defaultWindowId, {
      module: "diaries", records: [{ id: "daily", date: "2026-12-01", content }],
    }, tracker, now);
    const diary = storage.business.db.prepare("SELECT relative_path FROM diaries WHERE role_id = ?").pluck().get(roleId);
    assert.ok(typeof diary === "string");
    const picturePath = path.join(storage.paths.roleDir, asset.relativePath);
    const diaryPath = path.join(storage.paths.workspaceDir, diary);
    assert.deepEqual(tracked, [picturePath, diaryPath]);
    assert.deepEqual(fs.readFileSync(picturePath), image);
    assert.equal(fs.readFileSync(diaryPath, "utf8"), content);
  });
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
  for (const module of ["memory", "conversations", "diaries"] as const) {
    const detail = await transfer.previewModuleItem({ source, entry: "create", module, id: module });
    assert.ok("total" in detail && detail.total === records[module].length);
    assert.ok(detail.sections.length <= 3);
    assert.ok(!("id" in detail.sections[0]!));
  }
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

function conversationImportInput(source: string) {
  return {
    source, entry: "create" as const, target: { kind: "new" as const },
    selection: [{ module: "conversations" as const, id: "conversations" }],
    options: { createDefinition: { displayName: "温室角色", profile: "负责照料植物。" } },
  };
}

test("对话模块排除内部窗口，空主窗和有内容的主窗都按身份恢复，次窗保持独立", async t => {
  const { app, root, transfer } = setup(t);
  const { roles, messages } = app.services;
  const { roleId, defaultWindowId } = roles.createRole({ displayName: "原角色", definition: { text: "园艺师" } });
  function add(windowId: string, content: string, channel: "phone" | "scene") {
    app.roleAccess.withStore(roleId, ({ business }) => {
      const at = new Date().toISOString();
      business.db.prepare(`INSERT INTO messages
        (message_id, window_id, sender, content, source_platform, channel, status, sequence, created_at, updated_at)
        VALUES (?, ?, 'assistant', ?, 'nowadays', ?, 'completed', 1, ?, ?)`)
        .run(randomUUID(), windowId, content, channel, at, at);
    });
  }
  const internal = app.roleAccess.withStore(roleId, ({ business }) =>
    business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" }).windowId);
  add(internal, "仅内部收尾", "scene");
  const empty = await transfer.previewModuleExport(roleId, ["conversations"]);
  assert.deepEqual(empty.emptyModules, ["conversations"]);
  assert.deepEqual(empty.paths, ["nowadays-files/manifest.json"]);
  add(roles.createWindow(roleId, { kind: "custom", source: "qq" }).windowId, "第一份记录", "phone");
  add(roles.createWindow(roleId, { kind: "custom", source: "nowadays" }).windowId, "第二份记录", "scene");
  for (const withMain of [false, true]) {
    if (withMain) add(defaultWindowId, "主窗消息", "phone");
    const preview = await transfer.previewModuleExport(roleId, ["conversations"]);
    const destination = path.join(root, withMain ? "filled" : "empty");
    fs.mkdirSync(destination);
    const { directory } = await transfer.confirmModuleExport(roleId, preview.previewId, destination);
    const recordFile = path.join(directory, "conversations/records.json");
    const indexFile = path.join(directory, "conversations/windows.json");
    const records = fs.readFileSync(recordFile, "utf8");
    const index = fs.readFileSync(indexFile, "utf8");
    assert.doesNotMatch(records + index, /仅内部收尾|nowadays-autonomy/);
    assert.equal((records + index).includes(internal), false);
    assert.equal(JSON.parse(index).defaultWindowId, defaultWindowId);
    fs.writeFileSync(recordFile, JSON.stringify(JSON.parse(records).reverse()));
    await readRoleModuleDirectoryForValidation(directory);
    const input = conversationImportInput(directory);
    const checked = await transfer.previewModuleImport(input);
    assert.ok(checked.previewId);
    assert.equal(JSON.stringify(checked).includes(defaultWindowId), false);
    const imported = await transfer.confirmModuleImport(checked.previewId);
    const windows = roles.listWindows(imported.roleId);
    assert.equal(windows.length, 3);
    const primary = roles.getRole(imported.roleId).defaultWindowId;
    assert.notEqual(primary, defaultWindowId);
    const read = (id: string) => messages.list(imported.roleId, id, null, 10).items.map(m => [m.content, m.channel]);
    assert.deepEqual(read(primary), withMain ? [["主窗消息", "phone"]] : []);
    assert.deepEqual(windows.filter(w => w.kind === "custom").map(w => [w.source, read(w.windowId)]), [
      ["qq", [["第一份记录", "phone"]]], ["nowadays", [["第二份记录", "scene"]]],
    ]);
  }
});

test("无索引的旧多窗对话逐窗保留，伪造内部来源、索引缺项和确认前换窗均被拦截", async t => {
  const { app, root, transfer } = setup(t);
  const source = path.join(root, "legacy");
  fs.mkdirSync(path.join(source, "conversations"), { recursive: true });
  fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ spec: "nowadays.files/v2", id: "legacy",
    revision: 1, modules: { conversations: "conversations/records.json" } }));
  const windows = ["a", "b"].map(windowId => ({ windowId, source: "nowadays" }));
  fs.writeFileSync(path.join(source, "conversations/records.json"), JSON.stringify(windows.map(({ windowId }) => ({
    id: windowId, windowId, sequence: 1, sender: "assistant", channel: "scene", content: windowId, createdAt: "2026-12-01T18:00:00Z",
  }))));
  const input = conversationImportInput(source);
  const preview = await transfer.previewModuleImport(input);
  assert.ok(preview.previewId);
  assert.match(preview.items[0]!.warnings![0]!, /未标明主对话/);
  const { roleId } = await transfer.confirmModuleImport(preview.previewId);
  const restored = app.services.roles.listWindows(roleId).map(w => [w.kind,
    app.services.messages.list(roleId, w.windowId, null, 10).items.map(m => m.content)]);
  assert.deepEqual(restored, [["main", []], ["custom", ["a"]], ["custom", ["b"]]]);
  const save = (items: typeof windows, main = "a") => fs.writeFileSync(path.join(source, "conversations/windows.json"),
    JSON.stringify({ version: 1, defaultWindowId: main, windows: items }));
  for (const invalid of [windows.slice(1), [...windows, windows[0]!], [{ windowId: "a", source: " nowadays-autonomy " }, windows[1]!]]) {
    save(invalid);
    await assert.rejects(transfer.previewModuleImport(input), { code: "ROLE_MODULE_IMPORT_INVALID_SOURCE" });
  }
  save(windows);
  const current = await transfer.previewModuleImport(input);
  assert.ok(current.previewId);
  save(windows, "b");
  await assert.rejects(transfer.confirmModuleImport(current.previewId), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
});

test("批次按角色和来源恢复，改名与重启不重复写入已提交的套装", async t => {
  const results = process.env.P1_REVIEW_TMP_ROOT ?? path.resolve(backend, "../../test-results/backend-acceptance");
  fs.mkdirSync(results, { recursive: true });
  const root = fs.mkdtempSync(path.join(results, "resume-"));
  const config = parseBackendConfig(["--app-root", path.join(root, "install"), "--port", "0"]);
  let app = createBackendApp(config, { disableMemoryRuntime: true, disablePresetAssistant: true });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { roleId } = app.services.roles.createRole({ displayName: "目标", definition: { text: "试衣" } });
  const other = app.services.roles.createRole({ displayName: "另一个", definition: { text: "试衣" } });
  const source = path.join(root, "来源");
  const image = path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday/home.webp");
  for (const name of ["a", "b"]) {
    fs.mkdirSync(path.join(source, "standees", name), { recursive: true });
    fs.copyFileSync(image, path.join(source, "standees", name, "home.webp"));
  }
  const input = { source, roleId, entry: "outfits" as const };
  const initial = await app.services.roleTransfer.inspectModuleImport(input);
  assert.ok(initial.kind === "modules" && initial.wardrobe);
  const items = initial.wardrobe.entries.map(row => ({ id: row.id, choice: {
    mergeIds: [], name: "改名" + row.name, homeKey: row.home!.key,
  } }));
  const batchId = await app.services.roleTransfer.updateOutfitBatch({ ...input, items });
  assert.ok(batchId);
  const preflight = (index: number, target = roleId) => app.services.roleTransfer.previewModuleImport({
    ...input, roleId: target, target: { kind: "existing", roleId: target },
    selection: [{ module: "outfits", id: items[index]!.id }], options: { wardrobe: items[index]!.choice, batchId },
  });
  await assert.rejects(preflight(0, other.roleId), { code: "ROLE_OUTFIT_BATCH_CHANGED" });
  const first = await preflight(0);
  assert.ok(first.previewId);
  await app.services.roleTransfer.confirmModuleImport(first.previewId);
  // 模拟已提交但桌面没有收到确认答复，同时有上次退出时没有清完的暂存文件。
  const abandoned = path.join(config.dataRoot, ".material-stage-" + randomUUID());
  fs.mkdirSync(abandoned);
  fs.writeFileSync(path.join(abandoned, randomUUID()), "partial");
  await app.close();
  app = createBackendApp(config, { disableMemoryRuntime: true, disablePresetAssistant: true });
  assert.ok(!fs.existsSync(abandoned));
  const api = app.services.roleTransfer;
  assert.equal((await api.confirmModuleImport(first.previewId)).roleId, roleId);
  const resumed = await api.inspectModuleImport(input);
  assert.ok(resumed.kind === "modules" && resumed.batch);
  assert.deepEqual(resumed.batch.items.map(row => row.done), [true, false]);
  assert.equal(resumed.batch.items[0]!.choice.name, "改名a");
  await assert.rejects(preflight(0), { code: "ROLE_OUTFIT_BATCH_CHANGED" });
  const second = await preflight(1);
  await api.confirmModuleImport(second.previewId!);
  assert.deepEqual(app.services.appearance.list(roleId).items.map(row => row.name).sort(), ["改名a", "改名b"]);
  assert.equal(app.services.appearance.list(other.roleId).items.length, 0);
  await api.updateOutfitBatch({ source, roleId, previous: batchId });
  const closed = await api.inspectModuleImport(input);
  assert.ok(closed.kind === "modules" && !closed.batch);
});

test("排队与分块暂存均可停止，空间不足或改源时拒绝写入，原凭据能安全重试", async t => {
  const { root, app, transfer } = setup(t);
  const { roleId } = app.services.roles.createRole({ displayName: "目标", definition: { text: "试衣" } });
  const source = path.join(root, "单套");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday"), source, { recursive: true });
  const file = path.join(source, "home.webp");
  fs.truncateSync(file, 3 * 1024 * 1024);
  const input = { source, roleId, entry: "outfits" as const };
  const initial = await transfer.inspectModuleImport(input);
  assert.equal(initial.kind, "modules");
  const selection = [{ module: "outfits" as const, id: initial.modules[0]!.items[0]!.id }];
  const request = { ...input, target: { kind: "existing" as const, roleId }, selection };
  const queuedId = randomUUID();
  const queued = transfer.previewModuleImport(request, queuedId);
  assert.equal(transfer.importProgress(queuedId, true)?.phase, "queued");
  await assert.rejects(queued, { code: "ROLE_MODULE_IMPORT_CANCELLED" });
  assert.equal(transfer.importProgress(queuedId), null);
  const preview = await transfer.previewModuleImport(request);
  assert.equal(preview.totalBytes, 3 * 1024 * 1024);
  const id = preview.previewId!;
  const checkEmpty = () => {
    assert.equal(app.services.appearance.list(roleId).items.length, 0);
    assert.deepEqual(fs.readdirSync(rolePaths(app.config.dataRoot, roleId).appearanceDir), []);
    assert.ok(!fs.readdirSync(app.config.dataRoot).some(name => name.startsWith(".material-stage-")));
  };
  const operation = randomUUID();
  const confirm = transfer.confirmModuleImport(id, operation);
  const stopped = assert.rejects(confirm, { code: "ROLE_MODULE_IMPORT_CANCELLED" });
  const until = Date.now() + 5000;
  while (transfer.importProgress(operation)?.phase === "queued" && Date.now() < until) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(transfer.importProgress(operation, true)?.phase, "staging");
  await stopped;
  assert.equal(transfer.importProgress(operation), null);
  checkEmpty();
  const checkingId = randomUUID();
  const checking = transfer.previewModuleImport(request, checkingId);
  const cancelled = assert.rejects(checking, { code: "ROLE_MODULE_IMPORT_CANCELLED" });
  const deadline = Date.now() + 5000;
  while (transfer.importProgress(checkingId)?.phase === "queued" && Date.now() < deadline) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(transfer.importProgress(checkingId, true)?.phase, "checking");
  await cancelled;
  checkEmpty();
  const disk = t.mock.method(fs, "statfsSync", () => ({ bavail: 0n, bsize: 1n }));
  try { await assert.rejects(transfer.confirmModuleImport(id), { code: "ROLE_MODULE_IMPORT_NO_SPACE" }); }
  finally { disk.mock.restore(); }
  checkEmpty();
  const edit = (byte: number) => {
    const fd = fs.openSync(file, "r+");
    try { fs.writeSync(fd, Buffer.from([byte]), 0, 1, fs.statSync(file).size - 1); } finally { fs.closeSync(fd); }
  };
  edit(1);
  await assert.rejects(transfer.confirmModuleImport(id), { code: "ROLE_MODULE_IMPORT_PREFLIGHT_STALE" });
  checkEmpty();
  edit(0);
  await transfer.confirmModuleImport(id);
  await transfer.confirmModuleImport(id);
  assert.equal(app.services.appearance.list(roleId).items.length, 1);
  const media = rolePaths(app.config.dataRoot, roleId).appearanceDir;
  const files = fs.readdirSync(media);
  assert.equal(files.length, 1);
  assert.ok(fs.readFileSync(path.join(media, files[0]!)).equals(fs.readFileSync(file)), "大图跨块写入后字节完全一致");
});

test("阶段流转从 JSON 导入、追加 Markdown、模块导出再导入到重开角色库，保留显式证据和旧规则缺省", async t => {
  const { root, app, transfer } = setup(t);
  const { roleCards, roles } = app.services;
  const card = {
    spec: "nowadays.stage-card-bundle/v1", name: "校对员", defaultStageId: "draft", greetings: [],
    stages: [
      { stageId: "draft", order: 1, title: "草稿", profile: "核对图纸。", examples: [], transitions: [
        { toStageId: "signed", trigger: "共同核验并签署。", exclude: "代签不算。", evidenceMode: "progressive", actorScope: "mutual", minimumDistinctEvents: 3 },
      ] },
      { stageId: "signed", order: 2, title: "签署", profile: "保留原稿。", examples: [], transitions: [
        { toStageId: "draft", trigger: "退回修改。" },
      ] },
    ],
  };
  const { role } = await roleCards.importNewRole({ files: [{ fileName: "card.json", data: Buffer.from(JSON.stringify(card)) }] });
  assert.deepEqual(role.definition.payload.stageCardSet, card);
  const extra = await roleCards.parseFiles([{ fileName: "review.md", data: Buffer.from([
    "---", "stageId: review", "title: 复查", "transitions:",
    "  - evidenceMode: event", "    minimumDistinctEvents: 16", "    actorScope: role",
    "    trigger: 核完附录。", "    toStageId: signed", "---", "## 核心设定", "复查附录。",
  ].join("\n")) }], { forStageAppend: true });
  const expected = { ...card, stages: [...card.stages, {
    stageId: "review", order: 3, title: "复查", profile: "复查附录。", examples: [],
    transitions: [{ toStageId: "signed", trigger: "核完附录。", evidenceMode: "event", actorScope: "role", minimumDistinctEvents: 16 }],
  }] };
  roleCards.appendExistingRoleStages(role.roleId, {
    expectedRevision: role.definitionRevision, stageCardSet: extra.stageCardSet, selectedStageIds: ["review"],
  });
  assert.deepEqual(roles.getRole(role.roleId).definition.payload.stageCardSet, expected);
  const out = await transfer.previewModuleExport(role.roleId, ["card"]);
  const { directory } = await transfer.confirmModuleExport(role.roleId, out.previewId, root);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "card/card.json"), "utf8")), expected);
  const incoming = await transfer.previewModuleImport({
    source: directory, entry: "create", target: { kind: "new" }, selection: [{ module: "card", id: "card" }],
  });
  assert.deepEqual(incoming.stageCardSet, expected);
  assert.ok(incoming.previewId);
  const restored = await transfer.confirmModuleImport(incoming.previewId);
  assert.notEqual(restored.roleId, role.roleId);
  await app.close();
  const reopened = createBackendApp(app.config, { disableMemoryRuntime: true, disablePresetAssistant: true });
  try {
    for (const id of [role.roleId, restored.roleId]) {
      assert.deepEqual(reopened.services.roles.getRole(id).definition.payload.stageCardSet, expected);
    }
  } finally { await reopened.close(); }
});

test("导出预览说明衣柜回退，重导入仅含实际写出的当前服装", async t => {
  const { root, app, transfer } = setup(t);
  const { roleId } = app.services.roles.createRole({ displayName: "目标", definition: { text: "试衣" } });
  const source = path.join(root, "衣柜");
  const image = path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday/home.webp");
  for (const file of ["standees/完整/home.webp", "expressions/仅差分/smile.webp"]) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.copyFileSync(image, path.join(source, file));
  }
  const input = { source, roleId, entry: "outfits" as const };
  const initial = await transfer.inspectModuleImport(input);
  assert.equal(initial.kind, "modules");
  const choices = initial.modules[0]!.items;
  const preview = await transfer.previewModuleImport({
    ...input, target: { kind: "existing", roleId },
    selection: choices.map(row => ({ module: "outfits", id: row.id })),
    options: { outfitBindId: choices.find(row => row.label === "完整")!.id },
  });
  await transfer.confirmModuleImport(preview.previewId!);
  const exported = await transfer.previewModuleExport(roleId, ["outfits"]);
  const notice = exported.notices?.join(" ");
  assert.match(notice!, /共 2 套，本次导出 1 套/);
  assert.match(notice!, /当前穿着的「完整」/);
  assert.match(notice!, /仅差分.*缺少主页立绘/);
  const dest = path.join(root, "exports");
  fs.mkdirSync(dest);
  const { directory } = await transfer.confirmModuleExport(roleId, exported.previewId, dest);
  const result = await transfer.inspectModuleImport({ source: directory, entry: "status" });
  assert.equal(result.kind, "modules");
  assert.deepEqual(result.modules[0]?.items.map(item => item.label), ["完整"]);
  const restored = await transfer.previewModuleImport({
    source: directory, entry: "create", target: { kind: "new" },
    selection: [{ module: "outfits", id: result.modules[0]!.items[0]!.id }],
    options: { createDefinition: { displayName: "试衣", profile: "还原服饰" } },
  });
  const next = await transfer.confirmModuleImport(restored.previewId!);
  assert.deepEqual(app.services.appearance.list(next.roleId).items.map(row => row.name), ["完整"]);
});
