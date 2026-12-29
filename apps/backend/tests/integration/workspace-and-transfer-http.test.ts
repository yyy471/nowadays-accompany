import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { z } from "zod";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths, type BackendConfig } from "../../src/bootstrap/config.js";
import { RoleTransferHttpService } from "../../src/application/transfer/role-transfer-service.js";
import { readRoleTransferPackageAsync } from "../../src/application/transfer/role-transfer-package.js";
import { RoleWorkspaceService } from "../../src/application/role/role-workspace-service.js";
import { AppError } from "../../src/domain/errors.js";
import { roleModuleManifestSchema, roleModuleOutfitSchema } from "../../src/domain/role-module-format.js";
import { WORLDBOOK_BOOKS_MAX, type Worldbook } from "../../src/domain/worldbook.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";

/**
 * 409 UX-05：角色工作空间 Markdown 笔记只读浏览与运行态单角色迁移接口。
 * 全部用例走真实 HTTP，确认运行中导出被停机租约拒绝、停机导出不触发
 * INSTALLATION_BUSY，以及新机预检／映射／导入与分化选择闭环。
 */

const options = { disableMemoryRuntime: true, disablePresetAssistant: true };
const backend = fileURLToPath(new URL("../../", import.meta.url));

test("材料校验脚本输出两种 JSON Schema，并能读取普通和选择性导入样例", () => {
  function check(arg: string) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/verify/check-role-materials.mjs", arg],
      { cwd: backend, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.deepEqual(JSON.parse(check("--schema")), z.toJSONSchema(roleModuleManifestSchema));
  assert.deepEqual(JSON.parse(check("--outfit-schema")), z.toJSONSchema(roleModuleOutfitSchema));
  for (const example of ["nowadays-files", "selective/nowadays-files"]) {
    assert.equal(check("examples/role-materials/" + example).trim(), "study-host r1: PASS");
  }
});

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

async function api(base: string, method: string, route: string, body?: unknown): Promise<ApiResult> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return { status: response.status, body: raw.length === 0 ? {} : (JSON.parse(raw) as Record<string, unknown>) };
}

function errorOf(result: ApiResult): { code: string; details?: Record<string, unknown> } {
  const error = result.body.error as { code: string; details?: Record<string, unknown> } | undefined;
  assert.ok(error, `响应不是结构化错误：${JSON.stringify(result.body)}`);
  return error;
}

function installation(t: TestContext, label: string): BackendConfig {
  const resultRoot = process.env.P1_REVIEW_TMP_ROOT ?? path.resolve(backend, "../../test-results/backend-acceptance");
  fs.mkdirSync(resultRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(resultRoot, `${label}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return parseBackendConfig(["--app-root", root, "--port", "0"]);
}

/** 迁移包必须放在安装目录之外：测试统一用独立兄弟目录承载。 */
function exportDir(t: TestContext): string {
  const resultRoot = process.env.P1_REVIEW_TMP_ROOT ?? path.resolve(backend, "../../test-results/backend-acceptance");
  fs.mkdirSync(resultRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(resultRoot, "transfer-packets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return dir;
}

function start(app: ReturnType<typeof createBackendApp>): Promise<string> {
  return listen(app.server, 0, "127.0.0.1").then((port) => `http://127.0.0.1:${port}`);
}

test("整卡导入第 17 本无图书时保留定义和书库，同名替换保留本地标识", async t => {
  const app = createBackendApp(installation(t, "import-card-books"), options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const { roles } = app.services;
  const { roleId } = roles.createRole({ displayName: "原名", definition: {
    text: "原有设定", payload: { character_book: {}, data: { keep: true, character_book: {} } },
  } });
  const books = Array.from({ length: WORLDBOOK_BOOKS_MAX }, (_, i) => ({
    id: "sample" + i, name: "设定" + i, enabled: true, entries: [],
  }));
  roles.putWorldbooks(roleId, 0, books);
  const before = roles.getRole(roleId);
  const library = roles.getWorldbooks(roleId);
  const stageCardSet = JSON.parse(fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/card/card.json"), "utf8"));
  const submit = (name: string) => api(base, "POST", `/v1/roles/${roleId}/import-card`, {
    stageCardSet, expectedRevision: before.definitionRevision, displayName: "新名", bio: "简介",
    worldbooks: [{ id: "replacement", name, enabled: false, entries: [] }],
  });
  const rejected = await submit("超额");
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.deepEqual(roles.getWorldbooks(roleId), library);
  assert.equal(roles.getRole(roleId).displayName, before.displayName);
  assert.deepEqual(roles.getRole(roleId), before);
  assert.equal(errorOf(rejected).code, "ROLE_MODULE_IMPORT_BOOK_LIMIT");
  const accepted = await submit(books[0]!.name);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const after = roles.getRole(roleId);
  assert.equal(after.displayName, "新名");
  assert.equal(after.definitionRevision, before.definitionRevision + 1);
  assert.equal(after.definition.payload.character_book, undefined);
  assert.deepEqual(after.definition.payload.data, { keep: true });
  assert.deepEqual(roles.getWorldbooks(roleId).books[0], { ...books[0], enabled: false });
});

test("子目录预设在列表、详情、预检与入库时均用文件名推导名称", async t => {
  const app = createBackendApp(installation(t, "import-preset-name"), options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = exportDir(t);
  fs.mkdirSync(path.join(source, "sub"));
  fs.writeFileSync(path.join(source, "sub/quiet.json"), JSON.stringify({
    prompts: [{ identifier: "quiet", name: "安静", content: "夜间轻声说话" }],
  }));
  const { roleId } = app.services.roles.createRole({ displayName: "甲", definition: { text: "原设定" } });
  const input = { source, entry: "presets", roleId };
  const post = async (action: string, body: unknown) => {
    const response = await api(base, "POST", "/v1/role-module-imports/" + action, body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const inspected = (await post("inspect", input)).source as { modules: { items: { label: string; id: string }[] }[] };
  const { label, id } = inspected.modules[0]!.items[0]!;
  assert.equal(label, "quiet");
  const detail = await post("item-preview", { ...input, module: "presets", id });
  assert.equal((detail.preview as { name: string }).name, label);
  const preview = (await post("preflight", { ...input, target: { kind: "existing", roleId },
    selection: [{ module: "presets", id }] })).preview as { items: { label: string }[]; previewId: string };
  assert.equal(preview.items[0]!.label, label);
  await post("confirm", { previewId: preview.previewId });
  assert.ok(app.services.roles.listDialoguePresets().some(preset => preset.name === label),
    JSON.stringify(app.services.roles.listDialoguePresets().map(preset => preset.name)));
});

for (const choice of ["local", "package"] as const) {
  test("HTTP 仅保留历史的角色可确认迁移选择 " + choice, async t => {
    const from = createBackendApp(installation(t, "history-from"), options);
    const to = createBackendApp(installation(t, "history-to"), options);
    await using cleanup = { [Symbol.asyncDispose]: async () => { await to.close(); await from.close(); } };
    const base = await start(to);
    const { roleId } = from.services.roles.createRole({ displayName: "迁移", definition: { text: "旅途" } });
    to.services.roles.createRole({ displayName: "常驻", definition: { text: "留在这里" } });
    const file = path.join(exportDir(t), "history.json");
    await from.services.roleTransfer.exportRole(roleId, file);
    const preflight = async () => {
      const response = await api(base, "POST", "/v1/role-transfers/preflight", { file });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.preview as { token: string; registered: boolean; requiresChoice: boolean };
    };
    const apply = (token: string, decision?: string) => api(base, "POST", "/v1/role-transfers/apply", { file, token, choice: decision });
    assert.equal((await apply((await preflight()).token)).status, 200);
    const deleted = await api(base, "DELETE", `/v1/roles/${roleId}?keepHistory=1`);
    assert.ok(deleted.status < 300, JSON.stringify(deleted.body));
    const preview = await preflight();
    assert.equal(preview.registered, false);
    assert.equal(preview.requiresChoice, true);
    const result = await apply(preview.token, choice);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal((result.body.result as { outcome: string }).outcome, choice === "local" ? "kept-local" : "published");
    assert.equal(Boolean(to.appStore.getRoleIndex(roleId)), choice === "package");
    assert.ok(fs.existsSync(rolePaths(to.config.dataRoot, roleId).roleDir));
  });
}

test("DL-243 同包按项导入、新建时恢复经历、确认去重与再次导出", async t => {
  const config = installation(t, "module-import");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = path.join(exportDir(t), "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  const json = (dir: string, file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  const manifest = json(source, "manifest.json");
  const voice = Buffer.from("524946462800000057415645666d74201000000001000100c05d000080bb000002001000646174610400000001000200", "hex");
  fs.mkdirSync(path.join(source, "voice"));
  fs.writeFileSync(path.join(source, "voice/reference.wav"), voice);
  manifest.modules.voice = "voice/reference.wav";
  const histories = {
    memory: [{ id: "first", title: "借书", summary: "一起借书", date: "2026-12-01" }],
    diaries: [{ id: "diary", content: "今天借书。", date: "2026-12-01" }],
    conversations: [{ id: "msg", windowId: "original", sequence: 1, sender: "user", channel: "phone",
      content: "能帮我留一本吗？", createdAt: "2026-12-01T10:00:00+08:00" }],
  };
  for (const [key, records] of Object.entries(histories)) {
    fs.mkdirSync(path.join(source, key));
    manifest.modules[key] = key + "/records.json";
    fs.writeFileSync(path.join(source, manifest.modules[key]), JSON.stringify(records));
  }
  fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify(manifest));
  const endpoint = (action: string, body: unknown) => api(base, "POST", "/v1/role-module-imports/" + action, body);
  const ok = (r: ApiResult) => {
    assert.ok(r.status >= 200 && r.status < 300, JSON.stringify(r.body));
    return r.body;
  };
  const context = { source, entry: "create" };
  const inspect = ok(await endpoint("inspect", context)).source as {
    stageCardSet?: { stages: unknown[]; greetings: unknown[] };
    modules: Array<{ key: string; items: Array<{ id: string; defaultSelected: boolean }> }>;
  };
  const selection = inspect.modules.flatMap(m => m.items.map(i => ({ module: m.key, id: i.id })));
  assert.equal(new Set(selection.map(i => i.module)).size, 8);
  for (const m of inspect.modules.filter(m => m.key in histories)) {
    assert.ok(m.items.every(i => !i.defaultSelected));
  }
  const rolesBefore = (await api(base, "GET", "/v1/roles")).body;
  const templatesBefore = (await api(base, "GET", "/v1/dialogue-presets")).body;
  const input = { ...context, target: { kind: "new" }, selection,
    options: { presetBindId: "quiet-scene", outfitBindId: "everyday" } };
  const preflight = ok(await endpoint("preflight", input)).preview;
  // 识别和确认预览只能交付公开投影，不能带出后端定位目录、待写入文件或加载材料。
  for (const view of [inspect, preflight]) {
    const jsonView = JSON.stringify(view);
    assert.ok(!jsonView.includes(path.basename(path.dirname(source))));
    assert.doesNotMatch(jsonView, /"(?:localOutfit|preparedOutfit|files|staged|sourceError)"\s*:/);
  }
  const { previewId, stageCardSet } = preflight as {
    previewId: string; stageCardSet: { stages: unknown[]; greetings: unknown[] };
  };
  assert.ok(previewId);
  const sourceCard = json(source, "card/card.json");
  assert.deepEqual(inspect.stageCardSet, stageCardSet);
  assert.deepEqual(stageCardSet.stages, sourceCard.stages);
  assert.deepEqual(stageCardSet.greetings, sourceCard.greetings);
  assert.deepEqual((await api(base, "GET", "/v1/roles")).body, rolesBefore);
  assert.deepEqual((await api(base, "GET", "/v1/dialogue-presets")).body, templatesBefore);
  const confirmed = await Promise.all([endpoint("confirm", { previewId }), endpoint("confirm", { previewId })]);
  const result = ok(confirmed[0]).result as { roleId: string; created: boolean };
  assert.deepEqual(ok(confirmed[1]).result, result);
  assert.equal(result.created, true);
  const route = "/v1/roles/" + result.roleId + "/transfer/export";
  const exported = ok(await api(base, "POST", route, { action: "preview", modules: Object.keys(manifest.modules) }));
  const preview = exported.preview as { previewId: string; emptyModules: string[] };
  assert.deepEqual(preview.emptyModules, []);
  const destination = exportDir(t);
  ok(await api(base, "POST", route, { action: "confirm", previewId: preview.previewId, destination }));
  const output = path.join(destination, "nowadays-files");
  const { modules } = json(output, "manifest.json");
  assert.equal(json(output, modules.card).stages[0].profile, json(source, manifest.modules.card).stages[0].profile);
  assert.equal(json(output, "worldbooks/" + modules.worldbooks[0] + ".json").book.name, "街区手册");
  assert.equal(json(output, "presets/" + modules.presets.default + ".json").items[0].text,
    json(source, "presets/quiet-scene.json").items[0].text);
  const costume = "outfits/" + modules.outfits.default + "/";
  assert.deepEqual(fs.readFileSync(path.join(output, costume, json(output, costume + "outfit.json").home)),
    fs.readFileSync(path.join(source, "outfits/everyday/home.webp")));
  assert.deepEqual(fs.readFileSync(path.join(output, modules.voice)), voice);
  assert.equal(json(output, modules.memory)[0].summary, "一起借书");
  assert.equal(json(output, modules.diaries)[0].content, "今天借书。");
  const [message] = json(output, modules.conversations);
  assert.equal(message.content, "能帮我留一本吗？");
  assert.equal(message.channel, "phone");
  const roleRoute = "/v1/roles/" + result.roleId;
  const search = ok(await api(base, "POST", roleRoute + "/memory/search", { query: "借书" }));
  const hits = search.items as Array<{ id: string; type: string }>;
  assert.deepEqual(hits.map(item => item.type).sort(), ["diary", "event"]);
  const event = hits.find(item => item.type === "event")!;
  assert.equal(ok(await api(base, "GET", roleRoute + "/memory/events/" + event.id)).summary, "一起借书");
  const diaries = ok(await api(base, "GET", roleRoute + "/diaries")).items as Array<{ diaryId: string }>;
  assert.equal(diaries.length, 1);
  assert.equal(ok(await api(base, "GET", roleRoute + "/diaries/" + diaries[0]!.diaryId)).content, "今天借书。");
  const messages = ok(await api(base, "GET", roleRoute + "/windows/" + message.windowId + "/messages"));
  assert.match(JSON.stringify(messages), /能帮我留一本吗？/);
});

test("DL-243 两个窗口选同一目标的局部导入只提交已确认的书与模板", async t => {
  const config = installation(t, "module-import-windows");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = path.join(exportDir(t), "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  const manifestFile = path.join(source, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const extra = JSON.parse(fs.readFileSync(path.join(source, "worldbooks/district.json"), "utf8"));
  extra.book.name = "支线设定";
  manifest.modules.worldbooks.push("annex");
  fs.writeFileSync(path.join(source, "worldbooks/annex.json"), JSON.stringify(extra));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const role = app.services.roles.createRole({ displayName: "甲", definition: { text: "甲原有的设定" } });
  const other = app.services.roles.createRole({ displayName: "乙", definition: { text: "乙原有的设定" } });
  const roleRoute = "/v1/roles/" + role.roleId;
  const target = { kind: "existing", roleId: role.roleId };
  const request = (action: string, body: unknown) => api(base, "POST", "/v1/role-module-imports/" + action, body);
  const books = async (id: string) => (await api(base, "GET", "/v1/roles/" + id + "/worldbooks")).body.books as Array<{ name: string }>;
  const preflight = async (body: unknown) => {
    const response = await request("preflight", body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.preview as { previewId: string | null; bookConflicts: Array<{ id: string }> };
  };
  const confirm = async (previewId: string | null) => {
    assert.ok(previewId);
    return request("confirm", { previewId });
  };
  const bookRequest = { source, roleId: role.roleId, entry: "worldbooks", target,
    selection: [{ module: "worldbooks", id: "annex" }] };
  const before = await preflight(bookRequest);
  assert.ok(!("stageCardSet" in before));
  const concurrent = await preflight(bookRequest);
  assert.deepEqual(await books(role.roleId), []);
  assert.equal((await confirm(before.previewId)).status, 200);
  assert.equal((await confirm(concurrent.previewId)).status, 409);
  assert.deepEqual((await books(role.roleId)).map(b => b.name), ["支线设定"]);
  assert.deepEqual(await books(other.roleId), []);
  const conflict = await preflight(bookRequest);
  assert.equal(conflict.previewId, null);
  assert.deepEqual(conflict.bookConflicts.map(c => c.id), ["annex"]);
  const renamed = await preflight({ ...bookRequest, options: { bookConflicts: { annex: "rename" } } });
  assert.equal((await confirm(renamed.previewId)).status, 200);
  assert.equal(new Set((await books(role.roleId)).map(b => b.name)).size, 2);
  const originalPreset = (await api(base, "GET", roleRoute + "/dialogue-preset")).body;
  const presetRequest = { source, roleId: role.roleId, target, entry: "presets",
    selection: [{ module: "presets", id: "quiet-scene" }] };
  const presetPreview = await preflight(presetRequest);
  const presetFile = path.join(source, "presets/quiet-scene.json");
  const changed = JSON.parse(fs.readFileSync(presetFile, "utf8"));
  changed.name = "改过的预设";
  fs.writeFileSync(presetFile, JSON.stringify(changed));
  assert.equal((await confirm(presetPreview.previewId)).status, 409);
  const libraryOnly = await preflight(presetRequest);
  assert.equal((await confirm(libraryOnly.previewId)).status, 200);
  assert.deepEqual((await api(base, "GET", roleRoute + "/dialogue-preset")).body, originalPreset);
  assert.match(JSON.stringify((await api(base, "GET", "/v1/dialogue-presets")).body), /改过的预设/);
  const foreignTarget = await request("preflight", { ...bookRequest, target: { kind: "existing", roleId: other.roleId } });
  assert.ok(foreignTarget.status >= 400);
  const foreignModule = await request("preflight", { ...bookRequest, selection: presetRequest.selection });
  assert.ok(foreignModule.status >= 400);
});

test("世界书模块预检以草稿索引处理重名，保留配图和停用原因且不提交", async t => {
  const ok = (response: ApiResult) => {
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const config = installation(t, "module-import-draft-books");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = exportDir(t);
  const image = { mediaType: "image/webp", data: fs.readFileSync(
    path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday/home.webp"), "base64",
  ) };
  const name = "旧城";
  const entry = { title: "地图", keywords: ["(旧城+)+"], content: "旧城地图", use_regex: true, place: { image } };
  fs.writeFileSync(path.join(source, "a.json"), JSON.stringify({ name, entries: [{ ...entry, title: "第一版" }] }));
  fs.writeFileSync(path.join(source, "b.json"), JSON.stringify({ name, entries: [{ ...entry, title: "第二版" }] }));
  const { roleId } = app.services.roles.createRole({ displayName: "甲", definition: { text: "甲的设定" } });
  const other = app.services.roles.createRole({ displayName: "乙", definition: { text: "乙的设定" } });
  const worldbookRoute = `/v1/roles/${roleId}/worldbooks`;
  const initial = ok(await api(base, "GET", worldbookRoute));
  const importRoute = "/v1/role-module-imports/";
  const post = (action: string, body: unknown) => api(base, "POST", importRoute + action, body);
  const request = { source, entry: "worldbooks", roleId, target: { kind: "existing", roleId } };
  const inspected = ok(await post("inspect", { source, entry: request.entry, roleId })).source as {
    modules: { items: { id: string }[] }[];
  };
  const [first, second] = inspected.modules[0]!.items.map(({ id }) => id);
  assert.ok(first && second);
  const selection = [first, second].map(id => ({ module: "worldbooks", id }));
  const draftBookIndex = [{ id: "draft", name: " 旧城 " }, { id: "empty", name: "" }, { id: "long", name: "字".repeat(90) }];
  const preview = async (body: unknown) => ok(await post("preflight", body)).preview as {
    previewId: string | null;
    bookConflicts: { id: string }[];
    draftBookEdits?: Worldbook[];
    draftBookDisabledRules?: { bookName: string; entryIndex: number; reasons: string[] }[];
    items: { warnings?: string[] }[];
  };

  const draftRequest = { ...request, draftBookIndex, selection };
  const conflicts = await preview(draftRequest);
  assert.equal(conflicts.previewId, null);
  assert.deepEqual(conflicts.bookConflicts.map(({ id }) => id), [first, second]);
  assert.equal(conflicts.draftBookEdits, undefined);
  const replaced = await preview({ ...draftRequest, options: { bookConflicts: { [first]: "replace", [second]: "replace" } } });
  assert.equal(replaced.previewId, null);
  assert.deepEqual(replaced.draftBookEdits?.map(book => ({ id: book.id, name: book.name })), [{ id: "draft", name }]);
  assert.equal(replaced.draftBookEdits?.[0]?.entries[0]?.title, "第二版");
  assert.equal(replaced.draftBookEdits?.[0]?.entries[0]?.enabled, false);
  assert.deepEqual(replaced.draftBookEdits?.[0]?.entries[0]?.place?.image, image);
  assert.deepEqual(replaced.draftBookDisabledRules, [{ bookName: name, entryIndex: 0, reasons: ["正则(use_regex)超出安全子集"] }]);
  assert.match(replaced.items[1]?.warnings?.[0] ?? "", /停用「第二版」/);

  const renamed = await preview({ ...draftRequest, options: { bookConflicts: { [first]: "rename", [second]: "skip" } } });
  assert.equal(renamed.draftBookEdits?.length, 1);
  assert.notEqual(renamed.draftBookEdits?.[0]?.name, name);
  assert.equal(renamed.draftBookDisabledRules?.[0]?.bookName, renamed.draftBookEdits?.[0]?.name);
  const skipped = await preview({ ...draftRequest, options: { bookConflicts: { [first]: "skip", [second]: "skip" } } });
  assert.deepEqual(skipped.draftBookEdits, []);
  assert.deepEqual(skipped.draftBookDisabledRules, []);
  assert.equal((await post("confirm", { previewId: replaced.previewId })).status, 400);
  const fullIndex = Array.from({ length: WORLDBOOK_BOOKS_MAX }, (_, index) => ({ id: `book-${index}`, name: "" }));
  const limit = await post("preflight", { ...draftRequest, selection: [selection[0]], draftBookIndex: fullIndex });
  assert.equal(errorOf(limit).code, "ROLE_MODULE_IMPORT_BOOK_LIMIT");
  assert.equal((await post("preflight", { ...draftRequest, entry: "status" })).status, 400);
  assert.equal((await post("preflight", { ...draftRequest, target: { kind: "existing", roleId: other.roleId } })).status, 400);
  assert.deepEqual(ok(await api(base, "GET", worldbookRoute)), initial);

  const direct = await preview({ ...request, selection, options: { bookConflicts: { [second]: "replace" } } });
  assert.ok(direct.previewId);
  assert.equal(direct.draftBookEdits?.length, 1);
  assert.equal(direct.draftBookEdits?.[0]?.entries[0]?.title, "第二版");
  const result = ok(await post("confirm", { previewId: direct.previewId }));
  assert.deepEqual(ok(await post("confirm", { previewId: direct.previewId })), result);
  const saved = ok(await api(base, "GET", worldbookRoute)).books as Worldbook[];
  assert.deepEqual(saved.map(book => book.name), [name]);
  assert.deepEqual(saved[0]?.entries[0]?.place?.image, image);

  const emptyDraft = await preview({ ...request, selection: [selection[0]], draftBookIndex: [] });
  assert.equal(emptyDraft.previewId, null);
  assert.deepEqual(emptyDraft.bookConflicts, []);
  assert.equal(emptyDraft.draftBookEdits?.[0]?.name, name);
});

test("DL-243 模块导入验证清单，并限制读取到声明的安全路径", async t => {
  const config = installation(t, "module-import-paths");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = path.join(exportDir(t), "nowadays-files");
  fs.cpSync(path.join(backend, "examples/role-materials/nowadays-files"), source, { recursive: true });
  fs.writeFileSync(path.join(source, "undeclared.json"), "无须读取");
  const manifestFile = path.join(source, "manifest.json");
  const original = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const route = "/v1/role-module-imports/";
  const input = { source, entry: "create" };
  const inspect = (modules: unknown) => {
    fs.writeFileSync(manifestFile, JSON.stringify({ ...original, modules }));
    return api(base, "POST", route + "inspect", input);
  };
  assert.equal((await inspect({ ...original.modules, unknown: null })).status, 400);
  assert.equal((await inspect({ ...original.modules, card: "../card.json" })).status, 400);
  assert.equal((await inspect(original.modules)).status, 200);

  const externalOutfits = path.join(exportDir(t), "outfits");
  fs.renameSync(path.join(source, "outfits"), externalOutfits);
  fs.symlinkSync(externalOutfits, path.join(source, "outfits"), process.platform === "win32" ? "junction" : "dir");
  const preview = (selection: Array<{ module: string; id: string }>) =>
    api(base, "POST", route + "preflight", { ...input, target: { kind: "new" }, selection });
  const linked = await preview([{ module: "outfits", id: "everyday" }]);
  assert.equal(linked.status, 400);
  assert.equal(errorOf(linked).code, "ROLE_MODULE_IMPORT_INVALID_SOURCE");
  const partial = await preview([{ module: "card", id: "card" }]);
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.ok((partial.body.preview as { previewId: string }).previewId);
});

test("普通目录按入口区分阶段卡、酒馆内嵌书、散装世界书与预设", async t => {
  const app = createBackendApp(installation(t, "loose-role-materials"), options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = exportDir(t);
  const route = (action: string, body: unknown) => api(base, "POST", "/v1/role-module-imports/" + action, body);
  const write = (file: string, text: string) => fs.writeFileSync(path.join(source, file), text);
  const docs = path.join(backend, "examples/role-materials/nowadays-files");
  for (const name of ["云岚", "林雪"]) {
    fs.mkdirSync(path.join(source, name));
    for (const number of [2, 1]) {
      const extension = number === 1 ? "md" : "markdown";
      write(`${name}/stage${number}.${extension}`, `# 角色指令集：${name} —— 阶段${number}：第${number}幕\n\n## 设定\n这段属于${name}的第${number}幕。\n`);
    }
    write(`${name}/README.md`, "# 编辑说明\n\n无关文档。");
  }
  const tavern = {
    spec: "chara_card_v2",
    data: {
      name: "晴雨", description: "记录天气。", first_mes: "今天会下雨。",
      character_book: { name: "晴雨的世界书", entries: [{ id: 0, keys: ["雨"], content: "雨落在瓦上。", enabled: true }] },
    },
  };
  write("17.json", JSON.stringify(tavern));
  const noBook = { ...tavern, data: { name: "晴空", description: tavern.data.description } };
  write("18.json", JSON.stringify(noBook));
  const basePng = await sharp({ create: { width: 1, height: 1, channels: 3, background: "#abcdef" } }).png().toBuffer();
  for (const [file, value] of [["book.png", tavern], ["no-book.png", noBook]] as const) {
    const metadata = Buffer.from("chara\0" + Buffer.from(JSON.stringify(value)).toString("base64"));
    const chunk = Buffer.alloc(metadata.length + 12);
    chunk.writeUInt32BE(metadata.length);
    chunk.write("tEXt", 4);
    metadata.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    fs.writeFileSync(path.join(source, file), Buffer.concat([basePng.subarray(0, -12), chunk, basePng.subarray(-12)]));
  }
  write("unrelated.json", "[]");
  write("package.json", JSON.stringify({ name: "example", description: "项目说明" }));
  write("prompt-config.json", JSON.stringify({ prompts: ["本文档只是配置"] }));
  fs.copyFileSync(path.join(docs, "worldbooks/district.json"), path.join(source, "district.json"));
  fs.copyFileSync(path.join(docs, "worldbooks/district.json"), path.join(source, "district-copy.json"));
  fs.copyFileSync(path.join(docs, "presets/quiet-scene.json"), path.join(source, "quiet.json"));
  fs.copyFileSync(path.join(docs, "presets/quiet-scene.json"), path.join(source, "quiet-copy.json"));

  type Item = { id: string; label: string; parentCardId?: string; defaultSelected: boolean; createDefinition?: { displayName: string } };
  const catalog = (result: ApiResult) => {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.source as { modules: { key: string; items: Item[] }[]; createDefinition?: unknown };
  };
  const input = { source, entry: "create" };
  const inspected = catalog(await route("inspect", input));
  assert.equal(inspected.createDefinition, undefined);
  assert.ok(!("stageCardSet" in inspected), "多卡目录在选中前不下发阶段正文");
  const cards = inspected.modules.find(module => module.key === "card")!.items;
  assert.equal(cards.length, 6);
  const card = cards.find(item => item.createDefinition?.displayName === "云岚")!;
  const embedded = inspected.modules.find(module => module.key === "worldbooks")!.items.find(item => item.parentCardId);
  assert.equal(embedded?.defaultSelected, false);
  assert.ok(cards.every(item => item.defaultSelected === false));

  const detail = (module: string, id: string) => route("item-preview", { ...input, module, id });
  const book = await detail("worldbooks", embedded!.id);
  assert.equal(book.status, 200, JSON.stringify(book.body));
  assert.match(JSON.stringify(book.body.preview), /雨落在瓦上/);
  assert.doesNotMatch(JSON.stringify(book.body.preview), /"id"|stageCardSet|data:image|晴空/);
  const template = inspected.modules.find(module => module.key === "presets")!.items[0]!;
  const presetDetail = await detail("presets", template.id);
  assert.equal(presetDetail.status, 200, JSON.stringify(presetDetail.body));
  assert.match(JSON.stringify(presetDetail.body.preview), /书桌的位置/);
  assert.equal((await detail("worldbooks", template.id)).status, 400);
  assert.equal((await detail("memory", "memory")).status, 400);
  const inspectPreview = await route("card-preview", { source, id: card.id });
  assert.equal(inspectPreview.status, 200, JSON.stringify(inspectPreview.body));
  const parsed = inspectPreview.body.preview as { stageCardSet: { name: string; stages: { profile: string }[] }; worldbooks: unknown[] };
  assert.equal(parsed.stageCardSet.name, "云岚");
  assert.equal(parsed.stageCardSet.stages.length, 2);
  assert.deepEqual(parsed.stageCardSet.stages.map(stage => stage.profile), ["这段属于云岚的第1幕。", "这段属于云岚的第2幕。"]);
  assert.deepEqual(parsed.worldbooks, []);

  const preflight = (selection: { module: string; id: string }[]) =>
    route("preflight", { ...input, target: { kind: "new" }, selection });
  assert.equal(errorOf(await preflight(cards.map(({ id }) => ({ module: "card", id })))).code, "ROLE_MODULE_IMPORT_INVALID_SELECTION");
  assert.equal(errorOf(await preflight([{ module: "card", id: card.id }, { module: "worldbooks", id: embedded!.id }])).code,
    "ROLE_MODULE_IMPORT_INVALID_SELECTION");
  const result = await preflight([{ module: "card", id: card.id }]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { previewId } = result.body.preview as { previewId: string };
  const confirm = await route("confirm", { previewId });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  const { roleId } = confirm.body.result as { roleId: string };
  for (const [entry, count] of [["worldbooks", 4], ["presets", 2]] as const) {
    const focused = catalog(await route("inspect", { source, entry, roleId }));
    assert.deepEqual(focused.modules.map(module => module.key), [entry]);
    assert.equal(focused.modules[0]?.items.length, count);
  }

  // 清单一出现即按标准包读取，损坏时不能悄悄改走普通目录识别。
  write("manifest.json", "broken");
  assert.equal(errorOf(await route("inspect", input)).code, "ROLE_MODULE_IMPORT_INVALID_SOURCE");
  fs.rmSync(path.join(source, "manifest.json"));
  fs.cpSync(docs, source, { recursive: true });
  const standard = catalog(await route("inspect", { source, entry: "card" }));
  assert.deepEqual(standard.modules[0]?.items.map(item => item.id), ["card"]);
  const standardPreview = await route("card-preview", { source, id: "card" });
  assert.equal(standardPreview.status, 200, JSON.stringify(standardPreview.body));
  assert.equal((standardPreview.body.preview as { worldbooks: unknown[] }).worldbooks.length, 1);
  // 追加阶段只需要角色卡，未选的世界书文件缺失也不阻断阶段预览。
  fs.unlinkSync(path.join(source, "worldbooks/district.json"));
  const stagesOnly = await route("card-preview", { source, id: "card", forStageAppend: true });
  assert.equal(stagesOnly.status, 200, JSON.stringify(stagesOnly.body));
  assert.deepEqual((stagesOnly.body.preview as { worldbooks: unknown[] }).worldbooks, []);

  const freeText = exportDir(t);
  const freeFile = path.join(freeText, "随笔.markdown");
  fs.writeFileSync(freeFile, "独立角色设定正文。");
  const empty = await route("inspect", { source: freeText, entry: "card" });
  assert.match(JSON.stringify(empty.body), /自由文本角色卡请单独选择/);
  const separate = catalog(await route("inspect", { source: freeFile, entry: "card" }));
  assert.equal(separate.modules[0]?.items[0]?.createDefinition?.displayName, "随笔");
});

test("DL-243 现有活动角色可导入世界书，导入角色卡须先停机", async t => {
  const config = installation(t, "module-import-activity");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const source = path.join(backend, "examples/role-materials/nowadays-files");
  const role = app.services.roles.createRole({ displayName: "原角色", definition: { text: "原设定" } });
  app.services.activity.resume(role.roleId);
  const route = "/v1/role-module-imports/";
  const preview = async (module: string, id: string) => {
    const result = await api(base, "POST", route + "preflight", {
      source, entry: "status", target: { kind: "existing", roleId: role.roleId }, selection: [{ module, id }],
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.preview as { previewId: string; requiresStopped?: boolean; targetActivityState?: string };
  };
  const confirm = (previewId: string) => api(base, "POST", route + "confirm", { previewId });
  const books = await preview("worldbooks", "district");
  assert.equal(books.requiresStopped, undefined);
  assert.equal((await confirm(books.previewId)).status, 200);
  const card = await preview("card", "card");
  assert.equal(card.requiresStopped, true);
  assert.equal(card.targetActivityState, "active");
  const blocked = await confirm(card.previewId);
  assert.equal(blocked.status, 409);
  assert.equal(errorOf(blocked).code, "ROLE_NOT_STOPPED");
  assert.equal((await api(base, "POST", "/v1/roles/" + role.roleId + "/activity/stop")).status, 200);
  assert.equal((await confirm(card.previewId)).status, 200);
});

test("DL-243 模块预览、选择隔离、过期检测与确认写出的真实文件", async t => {
  const config = installation(t, "module-export");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const { roleId, defaultWindowId } = app.services.roles.createRole({
    displayName: "书房管理员", definition: { text: "在书房整理图鉴。" },
  });
  const route = `/v1/roles/${roleId}/transfer/export`;
  const moduleList = (await api(base, "GET", route)).body.modules as Array<{ key: string; defaultSelected: boolean }>;
  assert.deepEqual(moduleList.filter(item => item.defaultSelected).map(item => item.key).sort(),
    ["card", "outfits", "presets", "worldbooks"]);
  const preview = async (modules: string[]) => {
    const response = await api(base, "POST", route, { action: "preview", modules });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.preview as { previewId: string; paths: string[]; emptyModules: string[] };
  };
  const confirm = (previewId: string, destination: string) =>
    api(base, "POST", route, { action: "confirm", previewId, destination });
  const destination = exportDir(t);
  const packet = path.join(destination, "nowadays-files");
  const time = "2026-12-10T08:30:00Z";
  const storage = RoleStorage.openExisting(rolePaths(config.dataRoot, roleId));
  try {
    storage.business.submitMessage(roleId, defaultWindowId, {
      content: "单独保存的聊天原话", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    storage.business.db.prepare(`INSERT INTO memory_events(event_id,role_id,title,summary,occurred_at_start,
      experience_date,lifecycle_status,version,created_at,updated_at) VALUES (?,?,?,?,?,?,'active',1,?,?)`)
      .run(randomUUID(), roleId, "借书", "只在记忆里出现", time, "2026-12-10", time, time);
    storage.business.db.prepare(`INSERT INTO diaries(diary_id,role_id,relative_path,content,content_hash,occurred_at,
      experience_date,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), roleId, "diaries/one.md", "只在日记里出现", "fixture", time, "2026-12-10", time, time);

    for (const bad of [[], ["mystery"], ["memory", "memory"]]) {
      const response = await api(base, "POST", route, { action: "preview", modules: bad });
      assert.equal(response.status, 400, JSON.stringify(response.body));
    }
    const selection = await preview(["memory", "voice"]);
    assert.deepEqual(selection.emptyModules, ["voice"]);
    assert.deepEqual(selection.paths.filter(p => p.endsWith(".json")).sort(),
      ["nowadays-files/manifest.json", "nowadays-files/memory/records.json"]);
    assert.deepEqual(fs.readdirSync(destination), []);
    storage.business.db.prepare("UPDATE memory_events SET summary=? WHERE role_id=?").run("修正后的借书记忆", roleId);
    const expired = await confirm(selection.previewId, destination);
    assert.equal(expired.status, 409);
    assert.equal(errorOf(expired).code, "ROLE_MODULE_EXPORT_PREVIEW_EXPIRED");
    assert.deepEqual(fs.readdirSync(destination), []);
    const fresh = await preview(["memory", "voice"]);
    const published = await confirm(fresh.previewId, destination);
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.deepEqual(fs.readdirSync(packet).sort(), ["manifest.json", "memory"]);
    const manifest = JSON.parse(fs.readFileSync(path.join(packet, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.modules, { memory: "memory/records.json", voice: null });
    const memory = fs.readFileSync(path.join(packet, "memory/records.json"), "utf8");
    assert.match(memory, /修正后的借书记忆/);
    assert.doesNotMatch(memory, /单独保存的聊天原话|只在日记里出现/);
    const check = spawnSync(process.execPath, ["--import", "tsx", "scripts/verify/check-role-materials.mjs", packet],
      { cwd: backend, encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    const other = await preview(["conversations", "diaries"]);
    const conflict = await confirm(other.previewId, destination);
    assert.equal(conflict.status, 409);
    assert.equal(fs.readFileSync(path.join(packet, "memory/records.json"), "utf8"), memory);
    const next = exportDir(t);
    const saved = await confirm(other.previewId, next);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(fs.readdirSync(path.join(next, "nowadays-files")).sort(), ["conversations", "diaries", "manifest.json"]);
    assert.match(fs.readFileSync(path.join(next, "nowadays-files/conversations/records.json"), "utf8"), /单独保存的聊天原话/);
    assert.match(fs.readFileSync(path.join(next, "nowadays-files/diaries/records.json"), "utf8"), /只在日记里出现/);
  } finally {
    storage.close();
  }
});

/** 复用运行态组件的迁移服务；测试可注入读包实现统计读取次数。 */
function transferService(
  app: ReturnType<typeof createBackendApp>,
  config: BackendConfig,
  extra: {
    maxPackageBytes?: number;
    readPackage?: (file: string, options?: { maxBytes?: number }) =>
      Promise<Awaited<ReturnType<typeof readRoleTransferPackageAsync>>>;
  } = {},
): RoleTransferHttpService {
  return new RoleTransferHttpService({
    config,
    appStore: app.appStore,
    roleAccess: app.roleAccess,
    activity: app.services.activity,
    feedEvents: app.services.feedEvents,
    ...extra,
  });
}

test("DL-243 实际角色的四类默认材料与当前语音经 HTTP 导出后可独立校验", async t => {
  const config = installation(t, "module-assets");
  const app = createBackendApp(config, options);
  await using cleanup = { [Symbol.asyncDispose]: () => app.close() };
  const base = await start(app);
  const { roleId } = app.services.roles.createRole({ displayName: "书房管理员", definition: { text: "守着一座图书馆。" } });
  const role = `/v1/roles/${roleId}`;
  const imageBytes = fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/outfits/everyday/home.webp"));
  const image = new Blob([imageBytes], { type: "image/webp" });
  const form = new FormData();
  form.set("name", "读书会常服"); form.set("home", image, "home.webp"); form.set("sprites", image, "微笑.webp");
  const outfit = await fetch(base + role + "/appearance/outfits", { method: "POST", body: form });
  assert.equal(outfit.status, 201, await outfit.text());
  const costume = app.services.appearance.list(roleId).items.find(item => item.name === "读书会常服")!;
  const performance = { voice: "压低声音", motion: "back" as const };
  await app.services.appearance.renameOutfit(roleId, costume.outfitId, {
    spritePerformances: { [costume.sprites[0]!.assetId]: performance },
  });
  const world = await api(base, "GET", role + "/worldbooks");
  const book = JSON.parse(fs.readFileSync(path.join(backend, "examples/role-materials/nowadays-files/worldbooks/district.json"), "utf8")).book;
  book.entries[0].id = "cafe";
  book.entries[0].place.image = { mediaType: "image/webp", data: imageBytes.toString("base64") };
  const put = await api(base, "PUT", role + "/worldbooks", { expectedRevision: world.body.revision, books: [{ id: "district", ...book }] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const preset = await api(base, "POST", "/v1/dialogue-presets", { name: "读书", items: [
    { id: "voice", title: "文风", kind: "prompt", enabled: true, text: "简短回应借书请求。" },
  ] });
  assert.equal(preset.status, 201);
  assert.equal((await api(base, "PUT", role + "/dialogue-preset", { presetId: preset.body.id })).status, 200);
  // 两份可识别的 PCM WAV 使用相同头和不同样本值，显式绑定第一份。
  const bytes = Buffer.from("524946462800000057415645666d74201000000001000100c05d000080bb000002001000646174610400000001000200", "hex");
  async function uploadVoice(data: Buffer) {
    const audio = new FormData();
    audio.set("file", new Blob([new Uint8Array(data)], { type: "audio/wav" }), "音色.wav");
    const uploaded = await fetch(base + role + "/voice/reference", { method: "POST", body: audio });
    const response = await uploaded.json() as { reference: { assetId: string } };
    assert.equal(uploaded.status, 201, JSON.stringify(response));
    return response.reference.assetId;
  }
  const first = await uploadVoice(bytes);
  const second = Buffer.from(bytes); second.writeUInt16LE(3, 44);
  await uploadVoice(second);
  const binding = await api(base, "PUT", role + "/voice", { baseUrl: "http://127.0.0.1:1", referenceAssetId: first });
  assert.equal(binding.status, 200, JSON.stringify(binding.body));
  const route = role + "/transfer/export";
  const requested = ["card", "worldbooks", "presets", "outfits", "voice"];
  const response = await api(base, "POST", route, { action: "preview", modules: requested });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const preview = response.body.preview as { previewId: string; paths: string[]; emptyModules: string[] };
  assert.deepEqual(preview.emptyModules, []);
  const destination = exportDir(t);
  const saved = await api(base, "POST", route, { action: "confirm", destination, previewId: preview.previewId });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const packet = path.join(destination, "nowadays-files");
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(packet, file), "utf8"));
  const { modules } = read("manifest.json");
  assert.deepEqual(Object.keys(modules).sort(), requested.sort());
  assert.equal(read(modules.card).stages[0].profile, "守着一座图书馆。");
  assert.equal(read("worldbooks/" + modules.worldbooks[0] + ".json").book.entries[0].place.image.data, imageBytes.toString("base64"));
  assert.equal(read("presets/" + modules.presets.default + ".json").items[0].text, "简短回应借书请求。");
  const outfitDir = "outfits/" + modules.outfits.items[0] + "/";
  const savedOutfit = read(outfitDir + "outfit.json");
  assert.equal(savedOutfit.name, "读书会常服");
  assert.equal(savedOutfit.sprites.length, 1);
  assert.deepEqual(savedOutfit.sprites[0].performance, performance);
  assert.deepEqual(fs.readFileSync(path.join(packet, outfitDir + savedOutfit.home)), imageBytes);
  assert.deepEqual(fs.readFileSync(path.join(packet, modules.voice)), bytes);
  const check = spawnSync(process.execPath, ["--import", "tsx", "scripts/verify/check-role-materials.mjs", packet],
    { cwd: backend, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

test("角色模块导出：预览绑定角色，拒绝应用目录，重复确认只发布一次", async (t) => {
  const config = installation(t, "module-export");
  const destination = exportDir(t);
  const otherDestination = exportDir(t);
  const app = createBackendApp(config, options);
  try {
    const base = await start(app);
    const role = app.services.roles.createRole({ displayName: "导出角色", definition: { text: "整理资料。" } });
    const route = `/v1/roles/${role.roleId}/transfer/export`;
    const response = await api(base, "POST", route, { action: "preview", modules: ["card", "voice"] });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { previewId } = response.body.preview as { previewId: string };
    function confirm(previewId: string, parent: string) {
      return api(base, "POST", route, { action: "confirm", previewId, destination: parent });
    }

    const otherRole = app.services.roles.createRole({ displayName: "其他角色", definition: { text: "新的资料。" } });
    const mismatched = await api(base, "POST", `/v1/roles/${otherRole.roleId}/transfer/export`,
      { action: "confirm", previewId, destination });
    assert.equal(errorOf(mismatched).code, "ROLE_MODULE_EXPORT_PREVIEW_EXPIRED");
    assert.deepEqual(fs.readdirSync(destination), []);

    const managed = await confirm(previewId, config.dataRoot);
    assert.equal(errorOf(managed).code, "ROLE_MODULE_EXPORT_DESTINATION_INVALID");
    fs.mkdirSync(path.join(otherDestination, "nowadays-files"));
    const collision = await confirm(previewId, otherDestination);
    assert.equal(collision.status, 409);
    assert.equal(errorOf(collision).code, "ROLE_MODULE_EXPORT_DESTINATION_EXISTS");

    const [confirmed, repeated] = await Promise.all([
      confirm(previewId, destination),
      confirm(previewId, destination),
    ]);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.deepEqual(repeated, confirmed);
    const directory = path.join(fs.realpathSync(destination), "nowadays-files");
    assert.deepEqual(confirmed.body.result, { directory });
    assert.deepEqual(fs.readdirSync(destination), ["nowadays-files"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8")).modules, {
      card: "card/card.json", voice: null,
    });
    const duplicate = await confirm(previewId, otherDestination);
    assert.equal(errorOf(duplicate).code, "ROLE_MODULE_EXPORT_ALREADY_PUBLISHED");
  } finally {
    await app.close();
  }
});

test("工作空间笔记只读浏览：过滤扩展名、递归排序、越界与大文件限制", async (t) => {
  const config = installation(t, "workspace");
  const app = createBackendApp(config, options);
  try {
    const base = await start(app);
    const role = app.services.roles.createRole({ displayName: "笔记角色", definition: { text: "记录日常。" } });
    const workspace = rolePaths(config.dataRoot, role.roleId).workspaceDir;
    fs.mkdirSync(path.join(workspace, "日记", "第二章"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "日常.md"), "# 日常\n今天的记录");
    fs.writeFileSync(path.join(workspace, "计划.markdown"), "两周计划");
    fs.writeFileSync(path.join(workspace, "日记", "第二章", "片段.MD"), "大小写扩展名也应识别");
    fs.writeFileSync(path.join(workspace, "备注.txt"), "不是笔记");
    fs.writeFileSync(path.join(workspace, ".隐藏.md"), "隐藏项不展示");
    fs.writeFileSync(path.join(workspace, "超大.md"), Buffer.alloc(512 * 1024 + 1, 0x61));
    const describe = (relative: string, iso: string) =>
      fs.utimesSync(path.join(workspace, relative), new Date(iso), new Date(iso));
    describe("日常.md", "2026-01-02T00:00:00.000Z");
    describe("计划.markdown", "2026-02-01T00:00:00.000Z");
    describe("日记/第二章/片段.MD", "2026-03-01T00:00:00.000Z");
    describe("超大.md", "2026-01-01T00:00:00.000Z");

    const listed = await api(base, "GET", `/v1/roles/${role.roleId}/workspace/notes`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const items = listed.body.items as Array<{ relativePath: string; name: string; sizeBytes: number; updatedAt: string }>;
    assert.deepEqual(items.map((item) => item.relativePath), [
      "日记/第二章/片段.MD",
      "计划.markdown",
      "日常.md",
      "超大.md",
    ]);
    assert.equal(items[0]?.name, "片段.MD");
    assert.equal(items[3]?.sizeBytes, 512 * 1024 + 1);
    assert.equal(items[0]?.updatedAt, "2026-03-01T00:00:00.000Z");

    const read = await api(base, "GET", `/v1/roles/${role.roleId}/workspace/note?path=${encodeURIComponent("日常.md")}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const note = read.body.note as { relativePath: string; name: string; content: string; sizeBytes: number };
    assert.equal(note.relativePath, "日常.md");
    assert.equal(note.name, "日常.md");
    assert.equal(note.content, "# 日常\n今天的记录");

    const nested = await api(base, "GET",
      `/v1/roles/${role.roleId}/workspace/note?path=${encodeURIComponent("日记/第二章/片段.MD")}`);
    assert.equal(nested.status, 200);
    assert.equal((nested.body.note as { content: string }).content, "大小写扩展名也应识别");

    for (const invalid of ["../app.sqlite", "日记/../日常.md", "/etc/passwd", "C:/secret.md", "备注.txt"]) {
      const rejected = await api(base, "GET",
        `/v1/roles/${role.roleId}/workspace/note?path=${encodeURIComponent(invalid)}`);
      assert.equal(rejected.status, 400, `应当拒绝越界路径 ${invalid}`);
      assert.equal(errorOf(rejected).code, "WORKSPACE_NOTE_PATH_INVALID");
    }

    const missingQuery = await api(base, "GET", `/v1/roles/${role.roleId}/workspace/note`);
    assert.equal(missingQuery.status, 400);
    assert.equal(errorOf(missingQuery).code, "INVALID_QUERY");

    const missing = await api(base, "GET",
      `/v1/roles/${role.roleId}/workspace/note?path=${encodeURIComponent("不存在.md")}`);
    assert.equal(missing.status, 404);
    assert.equal(errorOf(missing).code, "WORKSPACE_NOTE_NOT_FOUND");

    const tooLarge = await api(base, "GET",
      `/v1/roles/${role.roleId}/workspace/note?path=${encodeURIComponent("超大.md")}`);
    assert.equal(tooLarge.status, 413);
    assert.equal(errorOf(tooLarge).code, "WORKSPACE_NOTE_TOO_LARGE");

    const dir = await api(base, "GET", `/v1/roles/${role.roleId}/workspace/path`);
    assert.equal(dir.status, 200);
    assert.equal(dir.body.path, fs.realpathSync(workspace));
  } finally {
    await app.close();
  }
});

test("工作空间笔记扫描：跳过依赖目录并受访问数与笔记数上限约束", async (t) => {
  const config = installation(t, "workspace-limits");
  const app = createBackendApp(config, options);
  try {
    const base = await start(app);
    const role = app.services.roles.createRole({ displayName: "扫描角色", definition: { text: "扫描工作空间。" } });
    const workspace = rolePaths(config.dataRoot, role.roleId).workspaceDir;
    const dependencyNotes: Array<[string, string]> = [
      ["node_modules/pkg", "README.md"],
      ["dist", "out.md"],
      ["__pycache__", "doc.md"],
      ["build", "b.md"],
      ["target", "t.md"],
    ];
    for (const [directory, file] of dependencyNotes) {
      fs.mkdirSync(path.join(workspace, directory), { recursive: true });
      fs.writeFileSync(path.join(workspace, directory, file), `依赖目录笔记 ${file}`);
    }
    fs.writeFileSync(path.join(workspace, "保留.md"), "真正的笔记");

    // 依赖目录整体跳过：既不进入列表，也不触发截断提示。
    const listed = await api(base, "GET", `/v1/roles/${role.roleId}/workspace/notes`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const items = listed.body.items as Array<{ relativePath: string }>;
    assert.deepEqual(items.map((item) => item.relativePath), ["保留.md"]);
    assert.equal(listed.body.truncated, false);

    // 访问条目上限：40 个文件只允许统计到 15 个，返回 truncated 且列表不超过访问上限。
    const visitedRole = app.services.roles.createRole({ displayName: "访问上限角色", definition: { text: "大量文件。" } });
    const visitedWorkspace = rolePaths(config.dataRoot, visitedRole.roleId).workspaceDir;
    for (let index = 0; index < 40; index += 1) {
      fs.writeFileSync(path.join(visitedWorkspace, `note-${String(index).padStart(2, "0")}.md`), `# ${index}`);
    }
    const visitedService = new RoleWorkspaceService({
      dataRoot: config.dataRoot,
      roleAccess: app.roleAccess,
      maxVisitedEntries: 15,
    });
    const visited = visitedService.listNotesWithMeta(visitedRole.roleId);
    assert.equal(visited.truncated, true);
    assert.ok(visited.items.length <= 15, `访问上限内条目数应不超过 15，实际 ${visited.items.length}`);
    const visitedAsync = await visitedService.listNotesWithMetaAsync(visitedRole.roleId);
    assert.equal(visitedAsync.truncated, true);
    assert.ok(visitedAsync.items.length <= 15, `异步访问上限内条目数应不超过 15，实际 ${visitedAsync.items.length}`);

    // 笔记数上限：5 篇笔记只返回前 3 篇，并标记截断。
    const noteRole = app.services.roles.createRole({ displayName: "笔记上限角色", definition: { text: "多篇笔记。" } });
    const noteWorkspace = rolePaths(config.dataRoot, noteRole.roleId).workspaceDir;
    for (let index = 0; index < 5; index += 1) {
      fs.writeFileSync(path.join(noteWorkspace, `第${index}篇.md`), `# 第 ${index} 篇`);
    }
    const noteService = new RoleWorkspaceService({
      dataRoot: config.dataRoot,
      roleAccess: app.roleAccess,
      maxNoteEntries: 3,
    });
    const limited = noteService.listNotesWithMeta(noteRole.roleId);
    assert.equal(limited.items.length, 3);
    assert.equal(limited.truncated, true);
    const limitedAsync = await noteService.listNotesWithMetaAsync(noteRole.roleId);
    assert.equal(limitedAsync.items.length, 3);
    assert.equal(limitedAsync.truncated, true);
  } finally {
    await app.close();
  }
});

test("HTTP 迁移：运行中导出 409，停机导出后新机预检映射并导入且默认停机", async (t) => {
  const source = installation(t, "transfer-source");
  const target = installation(t, "transfer-target");
  const sourceApp = createBackendApp(source, options);
  const targetApp = createBackendApp(target, options);
  try {
    const sourceBase = await start(sourceApp);
    const targetBase = await start(targetApp);
    const role = sourceApp.services.roles.createRole({ displayName: "迁移角色", definition: { text: "保持自己的经历。" } });
    const model = sourceApp.services.resources.create({ kind: "model", name: "源模型",
      config: { protocol: "openai-chat", baseUrl: "http://127.0.0.1:2", modelName: "source" } });
    sourceApp.services.resources.replaceBindings(role.roleId, [
      { capability: "chat_model", resourceId: model.resourceId, modelName: "source", enabled: true },
    ]);
    const packet = path.join(exportDir(t), "role.json");

    // 新建角色默认停机；恢复活动后导出必须被停机租约拒绝。
    assert.equal((await api(sourceBase, "POST", `/v1/roles/${role.roleId}/activity/resume`)).status, 200);
    const running = await api(sourceBase, "POST", `/v1/roles/${role.roleId}/transfer/export`, { file: packet });
    assert.equal(running.status, 409);
    assert.equal(errorOf(running).code, "ROLE_NOT_STOPPED");
    assert.equal(fs.existsSync(packet), false);

    assert.equal((await api(sourceBase, "POST", `/v1/roles/${role.roleId}/activity/stop`)).status, 200);
    await sourceApp.conversation.waitForIdle(role.roleId);
    const exported = await api(sourceBase, "POST", `/v1/roles/${role.roleId}/transfer/export`, { file: packet });
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const result = exported.body.result as { file: string; digest: string; bindings: Array<{ key: string }> };
    assert.equal(result.file, path.resolve(packet));
    assert.equal(fs.existsSync(packet), true);
    assert.equal(result.bindings.length, 1);
    const inspected = await api(targetBase, "POST", "/v1/role-module-imports/inspect", { source: packet, entry: "status" });
    assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
    assert.deepEqual(inspected.body.source, { kind: "legacy-transfer", file: path.resolve(packet) });

    const targetModel = targetApp.services.resources.create({ kind: "model", name: "目标模型",
      config: { protocol: "openai-chat", baseUrl: "http://127.0.0.1:3", modelName: "target" } });

    const first = await api(targetBase, "POST", "/v1/role-transfers/preflight", { file: packet });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const preview = first.body.preview as {
      relation: string; displayName: string | null; localActivityState: string | null;
      bindings: unknown; unresolved: unknown[]; token: string;
    };
    assert.equal(preview.relation, "new");
    assert.equal(preview.displayName, "迁移角色");
    assert.equal(preview.localActivityState, null);
    assert.deepEqual(preview.bindings, result.bindings);
    assert.equal(preview.unresolved.length, 1);

    const mapping = { [result.bindings[0]!.key]: targetModel.resourceId };
    const mapped = await api(targetBase, "POST", "/v1/role-transfers/preflight", { file: packet, mapping });
    assert.equal(mapped.status, 200, JSON.stringify(mapped.body));
    const mappedPreview = mapped.body.preview as { token: string; unresolved: unknown[] };
    assert.equal(mappedPreview.unresolved.length, 0);

    const applied = await api(targetBase, "POST", "/v1/role-transfers/apply", {
      file: packet, token: mappedPreview.token, mapping,
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal((applied.body.result as { outcome: string }).outcome, "published");

    const activity = await api(targetBase, "GET", `/v1/roles/${role.roleId}/activity`);
    assert.equal(activity.status, 200);
    assert.equal((activity.body.activity as { state: string }).state, "stopped");

    // 已存在的角色再次预检应带出本机活动状态，且时间线一致。
    const repeated = await api(targetBase, "POST", "/v1/role-transfers/preflight", { file: packet, mapping });
    const repeatedPreview = repeated.body.preview as { relation: string; localActivityState: string | null };
    assert.equal(repeatedPreview.relation, "same");
    assert.equal(repeatedPreview.localActivityState, "stopped");
  } finally {
    await targetApp.close();
    await sourceApp.close();
  }
});

test("HTTP 迁移：本机与迁移包分化时要求显式选择，可保留本机或覆盖采用", async (t) => {
  const source = installation(t, "diverge-source");
  const target = installation(t, "diverge-target");
  const sourceApp = createBackendApp(source, options);
  const targetApp = createBackendApp(target, options);
  try {
    const sourceBase = await start(sourceApp);
    const targetBase = await start(targetApp);
    const role = sourceApp.services.roles.createRole({ displayName: "分化角色", definition: { text: "各自经历。" } });
    const roleId = role.roleId;
    const windowId = role.defaultWindowId!;
    const send = (app: ReturnType<typeof createBackendApp>, content: string) =>
      app.conversation.submitMessage(roleId, windowId, {
        content, sourcePlatform: "nowadays", submissionId: randomUUID(),
      });

    send(sourceApp, "共同生活的第一天");
    const packets = exportDir(t);
    const baseline = path.join(packets, "base.json");
    assert.equal((await api(sourceBase, "POST", `/v1/roles/${roleId}/transfer/export`, { file: baseline })).status, 200);
    const firstPreflight = await api(targetBase, "POST", "/v1/role-transfers/preflight", { file: baseline });
    assert.equal(firstPreflight.status, 200, JSON.stringify(firstPreflight.body));
    const firstPreview = firstPreflight.body.preview as { relation: string; token: string };
    assert.equal(firstPreview.relation, "new");
    const imported = await api(targetBase, "POST", "/v1/role-transfers/apply", {
      file: baseline, token: firstPreview.token,
    });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal((imported.body.result as { outcome: string }).outcome, "published");

    // 两边从同一基线各自新增用户消息，形成分化时间线。
    send(sourceApp, "在源机的新经历");
    send(targetApp, "在目标机的新经历");
    const branch = path.join(packets, "branch.json");
    assert.equal((await api(sourceBase, "POST", `/v1/roles/${roleId}/transfer/export`, { file: branch })).status, 200);

    const preflight = await api(targetBase, "POST", "/v1/role-transfers/preflight", { file: branch });
    assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
    const preview = preflight.body.preview as {
      relation: string; requiresChoice: boolean; token: string; localActivityState: string | null;
    };
    assert.equal(preview.relation, "diverged");
    assert.equal(preview.requiresChoice, true);
    assert.equal(preview.localActivityState, "stopped");

    const missingChoice = await api(targetBase, "POST", "/v1/role-transfers/apply", {
      file: branch, token: preview.token,
    });
    assert.equal(missingChoice.status, 409);
    assert.equal(errorOf(missingChoice).code, "ROLE_TRANSFER_CHOICE_REQUIRED");

    const keepLocal = await api(targetBase, "POST", "/v1/role-transfers/apply", {
      file: branch, token: preview.token, choice: "local",
    });
    assert.equal(keepLocal.status, 200, JSON.stringify(keepLocal.body));
    assert.equal((keepLocal.body.result as { outcome: string }).outcome, "kept-local");

    const overwrite = await api(targetBase, "POST", "/v1/role-transfers/apply", {
      file: branch, token: preview.token, choice: "package",
    });
    assert.equal(overwrite.status, 200, JSON.stringify(overwrite.body));
    assert.equal((overwrite.body.result as { outcome: string }).outcome, "published");

    const activity = await api(targetBase, "GET", `/v1/roles/${roleId}/activity`);
    assert.equal(activity.status, 200);
    assert.equal((activity.body.activity as { state: string }).state, "stopped");
  } finally {
    await targetApp.close();
    await sourceApp.close();
  }
});

test("HTTP 迁移：导出拒绝应用目录内路径与非 JSON 扩展名", async (t) => {
  const source = installation(t, "export-path-source");
  const app = createBackendApp(source, options);
  try {
    const base = await start(app);
    const role = app.services.roles.createRole({ displayName: "路径角色", definition: { text: "拒绝越界。" } });
    // 预置真实安装中常见的子目录，验证它们同样属于受管区域。
    for (const directory of ["secrets", "extensions"]) {
      fs.mkdirSync(path.join(source.appRoot, directory), { recursive: true });
    }
    const packets = exportDir(t);
    const candidates: Array<[string, string]> = [
      [path.join(source.appRoot, "role.json"), "ROLE_TRANSFER_PACKAGE_IN_MANAGED_DIRECTORY"],
      [path.join(source.appRoot, "data", "app.sqlite"), "ROLE_TRANSFER_PACKAGE_EXTENSION_INVALID"],
      [path.join(source.appRoot, "secrets", "x.json"), "ROLE_TRANSFER_PACKAGE_IN_MANAGED_DIRECTORY"],
      [path.join(source.appRoot, "extensions", "x.json"), "ROLE_TRANSFER_PACKAGE_IN_MANAGED_DIRECTORY"],
      [path.join(packets, "out.txt"), "ROLE_TRANSFER_PACKAGE_EXTENSION_INVALID"],
    ];
    for (const [file, code] of candidates) {
      const rejected = await api(base, "POST", `/v1/roles/${role.roleId}/transfer/export`, { file });
      assert.equal(rejected.status, 400, `${file}: ${JSON.stringify(rejected.body)}`);
      assert.equal(errorOf(rejected).code, code, file);
    }
  } finally {
    await app.close();
  }
});

test("HTTP 迁移：预检拒绝超过体积上限的迁移包并返回 413", async (t) => {
  const source = installation(t, "oversized-source");
  const target = installation(t, "oversized-target");
  const sourceApp = createBackendApp(source, options);
  const targetApp = createBackendApp(target, options);
  try {
    const sourceBase = await start(sourceApp);
    const role = sourceApp.services.roles.createRole({ displayName: "大包角色", definition: { text: "体积上限。" } });
    const packet = path.join(exportDir(t), "role.json");
    const exported = await api(sourceBase, "POST", `/v1/roles/${role.roleId}/transfer/export`, { file: packet });
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    assert.ok(fs.statSync(packet).size > 64);

    // 直接构造带小上限的服务实例，验证预检在读取内容前就拒绝超大包。
    const service = new RoleTransferHttpService({
      config: target,
      appStore: targetApp.appStore,
      roleAccess: targetApp.roleAccess,
      activity: targetApp.services.activity,
      feedEvents: targetApp.services.feedEvents,
      maxPackageBytes: 64,
    });
    await assert.rejects(service.preflightImport(packet), (error: unknown) => {
      if (!(error instanceof AppError)) throw error;
      assert.equal(error.status, 413);
      assert.equal(error.code, "ROLE_TRANSFER_PACKAGE_TOO_LARGE");
      return true;
    });
  } finally {
    await targetApp.close();
    await sourceApp.close();
  }
});

test("HTTP 迁移：运行态导出与读取共用体积预算，超限清理临时文件并保留目标", async (t) => {
  const source = installation(t, "export-budget");
  const app = createBackendApp(source, options);
  try {
    const role = app.services.roles.createRole({ displayName: "导出预算", definition: { text: "跨语言导出预算。" } });
    const workspace = rolePaths(source.dataRoot, role.roleId).workspaceDir;
    fs.writeFileSync(path.join(workspace, "中文笔记.md"), "多字节导出内容\n".repeat(16));
    fs.writeFileSync(path.join(workspace, "素材.bin"), Buffer.from(Array.from({ length: 257 }, (_, index) => index & 0xff)));
    const packets = exportDir(t);
    const baseline = path.join(packets, "baseline.json");
    await app.services.roleTransfer.exportRole(role.roleId, baseline);
    const exact = fs.statSync(baseline).size;

    const exactFile = path.join(packets, "exact.json");
    const exactService = transferService(app, source, { maxPackageBytes: exact });
    assert.equal((await exactService.exportRole(role.roleId, exactFile)).roleId, role.roleId);
    assert.equal(fs.statSync(exactFile).size, exact);

    const target = path.join(packets, "target.json");
    fs.writeFileSync(target, "已有目标文件");
    const overService = transferService(app, source, { maxPackageBytes: exact - 1 });
    await assert.rejects(overService.exportRole(role.roleId, target), (error: unknown) => {
      if (!(error instanceof AppError)) throw error;
      assert.equal(error.status, 413);
      assert.equal(error.code, "ROLE_TRANSFER_PACKAGE_TOO_LARGE");
      return true;
    });
    assert.equal(fs.readFileSync(target, "utf8"), "已有目标文件");
    assert.equal(fs.readdirSync(packets).filter((name) => name.startsWith(".role-transfer-")).length, 0);
  } finally {
    await app.close();
  }
});

test("HTTP 迁移：预检与应用各自只读取一次包，换包后令牌失效", async (t) => {
  const source = installation(t, "once-source");
  const target = installation(t, "once-target");
  const sourceApp = createBackendApp(source, options);
  const targetApp = createBackendApp(target, options);
  try {
    const role = sourceApp.services.roles.createRole({ displayName: "单次读包", definition: { text: "只读取一次。" } });
    const packets = exportDir(t);
    const packet = path.join(packets, "role.json");
    await sourceApp.services.roleTransfer.exportRole(role.roleId, packet);

    let reads = 0;
    const service = transferService(targetApp, target, {
      readPackage: (file, options) => {
        reads += 1;
        return readRoleTransferPackageAsync(file, options);
      },
    });
    const preview = await service.preflightImport(packet);
    assert.equal(reads, 1, "预检只能读取一次包");
    assert.equal(preview.roleId, role.roleId);
    const applied = await service.applyImport({ file: packet, token: preview.token });
    assert.equal(reads, 2, "应用只能再读取一次包");
    assert.equal(applied.outcome, "published");

    // 两次操作之间把文件替换为另一份合法包：应用重读后必须判定预检过期。
    fs.writeFileSync(path.join(rolePaths(source.dataRoot, role.roleId).workspaceDir, "新增.md"), "预检之后的新事实");
    const changed = path.join(packets, "changed.json");
    await sourceApp.services.roleTransfer.exportRole(role.roleId, changed);
    fs.copyFileSync(changed, packet);
    await assert.rejects(service.applyImport({ file: packet, token: applied.token }), (error: unknown) => {
      if (!(error instanceof AppError)) throw error;
      assert.equal(error.code, "ROLE_TRANSFER_PREFLIGHT_STALE");
      return true;
    });
  } finally {
    await targetApp.close();
    await sourceApp.close();
  }
});

test("HTTP 迁移：读包后文件发生变化时，当次操作仍使用同一份快照", async (t) => {
  const source = installation(t, "mutate-source");
  const target = installation(t, "mutate-target");
  const sourceApp = createBackendApp(source, options);
  const targetApp = createBackendApp(target, options);
  try {
    const originalRole = sourceApp.services.roles.createRole({ displayName: "原始角色", definition: { text: "原始定义。" } });
    const otherRole = sourceApp.services.roles.createRole({ displayName: "另一角色", definition: { text: "另一份包。" } });
    const packets = exportDir(t);
    const packet = path.join(packets, "role.json");
    const alternate = path.join(packets, "alternate.json");
    await sourceApp.services.roleTransfer.exportRole(originalRole.roleId, packet);
    await sourceApp.services.roleTransfer.exportRole(otherRole.roleId, alternate);
    const originalBytes = fs.readFileSync(packet);
    const original = await readRoleTransferPackageAsync(packet);

    let reads = 0;
    const service = transferService(targetApp, target, {
      readPackage: async (file, options) => {
        const snapshot = await readRoleTransferPackageAsync(file, options);
        reads += 1;
        // 读取完成后立刻替换磁盘文件，模拟同一次操作内的外部变更。
        fs.copyFileSync(alternate, packet);
        return snapshot;
      },
    });
    const preview = await service.preflightImport(packet);
    assert.equal(reads, 1);
    assert.equal(preview.roleId, original.roleId);
    assert.equal(preview.displayName, "原始角色");
    assert.equal(preview.packageDigest, original.digest);
    assert.match(fs.readFileSync(packet, "utf8"), /另一角色/);

    // 应用前恢复原始文件；应用读取后再次替换，发布仍基于本次读取的快照。
    fs.writeFileSync(packet, originalBytes);
    const applied = await service.applyImport({ file: packet, token: preview.token });
    assert.equal(applied.outcome, "published");
    assert.equal(applied.roleId, original.roleId);
    assert.equal(reads, 2);
  } finally {
    await targetApp.close();
    await sourceApp.close();
  }
});

test("HTTP 迁移：角色运行时应用仍由守卫拒绝", async (t) => {
  const source = installation(t, "running-source");
  const target = installation(t, "running-target");
  const sourceApp = createBackendApp(source, options);
  const targetApp = createBackendApp(target, options);
  try {
    const role = sourceApp.services.roles.createRole({ displayName: "运行守卫", definition: { text: "运行时拒绝导入。" } });
    const packet = path.join(exportDir(t), "role.json");
    await sourceApp.services.roleTransfer.exportRole(role.roleId, packet);
    const service = transferService(targetApp, target);
    const first = await service.preflightImport(packet);
    assert.equal((await service.applyImport({ file: packet, token: first.token })).outcome, "published");

    targetApp.services.activity.resume(role.roleId);
    const active = await service.preflightImport(packet);
    assert.equal(active.localActivityState, "active");
    await assert.rejects(service.applyImport({ file: packet, token: active.token }), (error: unknown) => {
      if (!(error instanceof AppError)) throw error;
      assert.equal(error.code, "ROLE_NOT_STOPPED");
      return true;
    });
    assert.equal(targetApp.services.activity.view(role.roleId).state, "active");
  } finally {
    await targetApp.close();
    await sourceApp.close();
  }
});
