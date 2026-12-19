import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { XIA_CHENG_BUILTIN_KEY } from "../../src/application/role/preset-assistant.js";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { HttpClient } from "../../src/cli/client.js";
import { runCli } from "../../src/cli/commands.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { assemble, checkUnit, originalDigest, originalPath, projectPaths, projectSchema } from "../../src/skills/authoring.js";
import { officialDirectory, officialGuide, officialId, originalInstructions } from "../../src/skills/official-skill.js";
import { types } from "../../src/skills/author-checks.js";
import { readStageCardSetFromPayload } from "../../src/domain/stage-card.js";
import { ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import type { ConversationToolContext } from "../../src/domain/conversation.js";
import { MaterialStore } from "../../src/skills/material-store.js";
import { exportFiles } from "../../src/skills/export-files.js";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";
import { RoleStopRequestedError } from "../../src/domain/errors.js";
import { serializeModelRequest } from "../../src/model/protocols.js";

const read = (file: string) => fs.readFileSync(path.join(officialDirectory, "examples/bookshop", file), "utf8");
const project = projectSchema.parse(JSON.parse(read("project.json")));
const sources = new Map(projectPaths(project).map(file => [file, read(file)]));
const first = "stages/first.md";
const second = "stages/trust.md";
const book = "nowadays-files/worldbooks/town.json";
const original = originalInstructions();
const pass = JSON.stringify({ pass: true, issues: [] });
const brief = "林夏守着一家旧书店，先接待来客，再与对方同行。";

function fixture(root: string, model?: ScriptedChatModel, maxToolRounds = 15) {
  const config = parseBackendConfig(["--app-root", path.join(root, "app"), "--port", "0"]);
  const app = createBackendApp(config, { disableMemoryRuntime: true,
    ...(model && { modelPortFactory: () => model, typingMs: 1, batchDelayMs: 5, maxToolRounds }) });
  const id = app.appStore.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY)!.roleId;
  const resourceId = officialId(app.appStore)!;
  const services = app.services;
  const { pi: _pi, managedEngineering: _engineering, ...admin } = services;
  const catalog = async (roleId = id, continuationResourceIds: string[] = []) =>
    loadAgentTools({ roleId, appStore: app.appStore, roleAccess: app.roleAccess, memory: services.memory,
      continuationResourceIds, appRoot: config.appRoot, attachments: services.attachments,
      workspaceDir: rolePaths(config.dataRoot, roleId).workspaceDir,
      admin: { ...admin, proxy: services.networkProxySettings, engineering: services.engineeringPool,
        now: () => new Date() } });
  return { app, services, catalog, id, resourceId };
}

test("官方包可离线独立发行，主角色解绑与停用在重启后不被恢复", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-bundle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const { resourceId } = f;
  try {
    assert.ok(resourceId);
    const originalFile = officialGuide().topics.find(p => p.file === originalPath);
    assert.ok(originalFile?.content.includes("交互节奏"));
    const exported = f.services.roleTransfer.exportSystemSkill(root);
    const bytes = fs.readFileSync(path.join(exported.directory, originalPath));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), originalDigest);
    assert.throws(() => f.services.roleTransfer.exportSystemSkill(root), { code: "SKILL_EXPORT_EXISTS" });
    const build = () => execFileSync(process.execPath, ["scripts/materials.mjs", "build", "examples/bookshop", "--out", "releases"],
      { cwd: exported.directory, encoding: "utf8", stdio: "pipe" });
    build();
    assert.throws(build);
    const dir = path.join(exported.directory, "releases/bookshop-r1");
    for (const [name, text] of assemble(project, sources, original).files)
      assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), text);
    const inspected = await f.services.roleTransfer.inspectModuleImport({ source: path.join(dir, "nowadays-files"), entry: "status" });
    assert.equal(inspected.kind, "modules");
    f.services.resources.update(resourceId, { enabled: false });
    const disabled = await f.catalog();
    assert.ok(!disabled.tools.some(tool => tool.name === "material"));
    await disabled.close();
    const continued = await f.catalog(f.id, [resourceId]);
    assert.ok(continued.tools.some(tool => tool.name === "material"));
    await continued.close();
    f.services.resources.replaceBindings(f.id, []);
  } finally { await f.app.close(); }
  const next = fixture(root);
  try {
    assert.equal(next.resourceId, resourceId);
    assert.equal(next.services.resources.get(resourceId).enabled, false);
    assert.ok(!next.services.resources.bindingsView(next.id).items.some(b => b.resourceId === resourceId));
  } finally { await next.app.close(); }
});

test("发行临时目录写入中断或目标被占用时只清除本次暂存文件", t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-publish-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const files = new Map([["manifest.json", "{}"], ["card", "文件"], ["card/sub.json", "{}"]]);
  assert.throws(() => exportFiles(parent, "nowadays", files), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(parent), []);
  files.delete("card");
  let checks = 0;
  assert.throws(() => exportFiles(parent, "nowadays", files, directory => {
    if (++checks === 2) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "owner.txt"), "已有内容");
    }
  }), { code: "SKILL_EXPORT_EXISTS" });
  assert.equal(checks, 2);
  assert.deepEqual(fs.readdirSync(parent), ["nowadays"]);
  assert.deepEqual(fs.readdirSync(path.join(parent, "nowadays")), ["owner.txt"]);
  assert.equal(fs.readFileSync(path.join(parent, "nowadays", "owner.txt"), "utf8"), "已有内容");
});

test("阶段可达性按作者指定的默认阶段计算一次，保留手动切换", () => {
  const reverse = new Map(sources);
  reverse.set(first, read(first).replace("order: 1", "order: 2"));
  reverse.set(second, read(second).replace("order: 2", "order: 1"));
  const make = (defaultStageId: string) => assemble({
    ...project, card: { ...project.card!, stages: ["trust", "first"], defaultStageId },
  }, reverse, original);
  const reachable = make("first");
  assert.equal(reachable.card?.defaultStageId, "first");
  assert.equal(reachable.card?.stages[0]?.stageId, "trust");
  assert.deepEqual(reachable.warnings.filter(message => message.includes("默认阶段")), []);
  const manual = make("trust");
  const warnings = manual.warnings.filter(message => message.includes("默认阶段"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /first.*手动/);
});

test("世界书发行前只读解码实际交付的配图，坏图不能得到发行凭据", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-release-image-"));
  const { db } = openBusinessDatabase(path.join(root, "role.sqlite"));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const store = new MaterialStore(db, original);
  const { id, revision } = store.plan({ id: "image", revision: 1, worldbooks: ["town"] }, 0, randomUUID());
  const bad = JSON.parse(read(book));
  bad.book.entries[0].place.image = { mediaType: "image/png", data: Buffer.from("89504e470d0a1a0a", "hex").toString("base64") };
  // 独立脚本不要求安装图像解码库，只能给出结构检查和导入提示。
  const independent = path.join(root, "bundle");
  fs.cpSync(officialDirectory, independent, { recursive: true });
  fs.writeFileSync(path.join(independent, "examples/bookshop", book), JSON.stringify(bad));
  const checked = JSON.parse(execFileSync(process.execPath, ["scripts/materials.mjs", "check", "examples/bookshop"],
    { cwd: independent, encoding: "utf8", stdio: "pipe" }));
  assert.match(JSON.stringify(checked.warnings), /预检.*完整解码/);
  const draft = store.write(id, revision, book, JSON.stringify(bad), randomUUID());
  assert.ok(store.compile(id, draft.revision, "check").files.has(book));
  await assert.rejects(store.publish(id, draft.revision), { code: "WORLDBOOK_IMAGE_DECODE_FAILED" });
  assert.deepEqual(store.releases(), []);
  assert.deepEqual(db.prepare("SELECT * FROM material_applications").all(), []);
  assert.deepEqual(db.prepare("SELECT * FROM roles").all(), []);
  const fixed = store.write(id, draft.revision, book, read(book), randomUUID());
  const publishing = store.publish(id, fixed.revision);
  const updated = store.write(id, fixed.revision, book, read(book) + "\n", randomUUID());
  await assert.rejects(publishing, { code: "MATERIAL_REVISION_CONFLICT" });
  assert.deepEqual(store.releases(), []);
  const release = await store.publish(id, updated.revision);
  assert.equal(store.compile(id, updated.revision, "published").digest, release.digest);
  assert.deepEqual(db.prepare("SELECT * FROM roles").all(), []);
});

test("原稿五节、门控、阶段权重和问号限制生效，其他路线可独立制卡或只写书", () => {
  const plan = projectSchema.parse({ ...project, card: { ...project.card, type: "关系发展",
    stages: ["first", "trust", "promise", "home"],
    phases: { first: "early", trust: "early", promise: "breakthrough", home: "settled" } } });
  const daily = read(first) + ["请坐。", "明天再来。", "我来查日期。"]
    .map(reply => "\n<START>\n{{user}}：谢谢。\n{{char}}：*林夏点点头。*“" + reply + "”\n").join("");
  const check = (text: string) => checkUnit(plan, first, text, original);
  check(daily);
  assert.throws(() => check(daily.replace("想找什么？", "欢迎。")), /问号/);
  assert.throws(() => check(daily.replace("请坐。", "一丝")), /禁词/);
  assert.throws(() => check(daily.replace("阶段防 OOC 护栏", "护栏")), /门控/);
  assert.throws(() => check(daily.replace("{{user}}", "你")), /指令区/);
  assert.throws(() => check(daily.replace("trigger: 林夏", "trigger: 昨天林夏")), /触发|流转/);
  assert.throws(() => check(daily.replace("toStageId: trust", "toStageId: missing")), /流转目标/);
  plan.card!.group = true;
  assert.throws(() => check(daily), /群聊/);
  for (const type of types.slice(1)) {
    const result = assemble({ ...project, card: { ...project.card!, type } }, sources, original);
    assert.equal(result.card!.stages[0]!.transitions[0]!.toStageId, "trust");
    assert.doesNotMatch(result.card!.stages[0]!.style ?? "", /阶段升级触发器/);
    assert.ok(result.card!.stages[1]!.terminalNote);
  }
  const lone = assemble({ id: "town", revision: 1, worldbooks: ["town"] }, sources, original);
  assert.equal(lone.files.get(book), read(book));
  assert.equal(lone.card, undefined);
  assert.throws(() => assemble({ ...project, checks: [{ message: "白鹭", titles: ["店铺旧档"] }] }, sources, original),
    { code: "MATERIAL_BOOK_CHECK" });
});

function relationshipProject(count: number) {
  const stages = Array.from({ length: count }, (_, i) => "s" + (i + 1));
  const phases = Object.fromEntries(stages.map((id, i) => [id, i === count - 1 ? "settled" : i === count - 2 ? "breakthrough" : "early"]));
  const group = count === 5;
  const plan = projectSchema.parse({ id: "sunset", revision: 1,
    card: { name: "林夏", type: "关系发展", defaultStageId: "s1", stages, phases, group } });
  const units = new Map<string, string>();
  for (const [i, id] of stages.entries()) {
    const phase = phases[id];
    const number = phase === "early" ? 4 : 6;
    const daily = phase === "breakthrough" ? 3 : 4;
    const samples = Array.from({ length: number }, (_, index) => {
      const label = index === daily ? "### 随境亲密\n" : "";
      const answer = ["还记得吗？", "我记得。", "慢慢说。", "我听着。", "要再近一点吗？", "好。"][index];
      return label + "<START>\n{{user}}：嗯。\n{{char}}：*林夏点头。*“" + answer + "”";
    });
    let text = read(i + 1 === count ? second : first).split("<START>")[0]!
      .replace(/stageId: \w+/u, "stageId: " + id).replace(/order: \d+/u, "order: " + (i + 1))
      .replace("toStageId: trust", "toStageId: " + stages[i + 1]);
    if (group) text = text.replace("林夏经营", "【实名互认锚点】林夏经营").replace("若 {{user}}", "独处、双人单聊、多人同场分别回应在场者。若 {{user}}")
      .replace("留出对方", "严禁代写他人动作台词。留出对方");
    // 模板在 Windows 上可能以 CRLF 检出。保留原换行，确保两种检出方式都能组装同一条规则。
    if (phase !== "early") text = text.replace(/（IF-THEN）(\r?\n)/u, "$&【日常与亲密分流规则】未收到明确信号时照常聊天。$1");
    units.set("stages/" + id + ".md", text + samples.join("\n"));
  }
  return { plan, units };
}

test("关系发展型四阶段、五阶段及群聊约束可逐张校验并回读", () => {
  for (const count of [4, 5]) {
    const { plan, units } = relationshipProject(count);
    const { card } = assemble(plan, units, original);
    assert.equal(card?.stages.length, count);
    assert.deepEqual(card?.stages.map(stage => stage.examples.length), [...Array(count - 2).fill(4), 6, 6]);
    assert.equal(card?.stages.at(-1)?.terminalNote, "本阶段即为最终常驻阶段。");
  }
});

function toolCaller(main: Awaited<ReturnType<ReturnType<typeof fixture>["catalog"]>>, { services, id }: ReturnType<typeof fixture>) {
  const windowId = services.roles.getRole(id).defaultWindowId;
  const ctx: ConversationToolContext = { roleId: id, windowId, executionId: randomUUID(), taskId: null,
    signal: new AbortController().signal, materialRound: async ({ kind }) => kind === "scene" ? "我听着。" : pass };
  const call = async (name: string, args: Record<string, unknown>, failure?: string) => {
    const tool = main.tools.find(item => item.name === name);
    assert.ok(tool, name);
    const response = await tool.execute(args, ctx);
    assert.equal(response.status, failure ? "failed" : "success", JSON.stringify(response.adaptedResult));
    if (failure) assert.equal(response.diagnosticCode, failure);
    return response.adaptedResult as Record<string, unknown>;
  };
  return { call, ctx, windowId };
}

test("Responses 接收的材料工具声明不含前后查找，本地仍拒绝设备保留名", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-material-schema-"));
  const f = fixture(root);
  t.after(async () => { await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const main = await f.catalog();
  t.after(() => main.close());
  const { call } = toolCaller(main, f);
  const wire = JSON.parse(serializeModelRequest("openai-responses", "https://api.openai.com/v1", {
    modelName: "gpt-6.2-sol", system: "test", messages: [{ role: "user", content: "ping" }], tools: main.tools,
  }));
  for (const name of ["material", "app_material"]) {
    const tool = wire.tools.find((item: { name: string }) => item.name === name);
    assert.ok(tool, name);
    const { pattern, maxLength } = tool.parameters.properties.id;
    assert.equal(maxLength, 64);
    assert.doesNotMatch(pattern, /\(\?<?[=!]/u);
    assert.match("book-01", new RegExp(pattern));
    assert.doesNotMatch("book--01", new RegExp(pattern));
    const args = name === "material" ? { action: "list" } : { action: "status", revision: 1 };
    for (const id of ["con", "com1", "lpt9", "aux", "a".repeat(65)]) {
      await call(name, { ...args, id }, "MATERIAL_INVALID");
    }
  }
});

test("HTTP、CLI 和主角色仅切换无限额度时均保留限额，拒绝相同的越界额度", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-budget-entries-"));
  const f = fixture(root);
  const main = await f.catalog();
  t.after(async () => { await main.close(); await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const port = await listen(f.app.server, 0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const http = (body: object) => fetch(`${baseUrl}/v1/roles/${f.id}/autonomy/budget`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const cli = (unlimited: boolean, ...args: string[]) => runCli(
    ["autonomy", "budget", "set", "--role", f.id, "--unlimited", String(unlimited), ...args],
    new HttpClient(baseUrl),
  );
  const { call } = toolCaller(main, f);
  const limit = 37;
  for (const entry of ["http", "cli", "role"]) {
    f.services.autonomy.setBudget(f.id, { dailyLimit: limit, unlimited: false });
    for (const unlimited of [true, false]) {
      if (entry === "http") assert.equal((await http({ unlimited })).status, 200);
      if (entry === "cli") await cli(unlimited);
      if (entry === "role") await call("app_role_autonomy_set", { roleId: f.id, unlimited });
      const actual = f.services.autonomy.getBudget(f.id);
      assert.equal(actual.dailyLimit, limit, entry);
      assert.equal(actual.unlimited, unlimited, entry);
    }
    const body = { dailyLimit: 1_000_001, unlimited: true };
    if (entry === "http") assert.equal((await http(body)).status, 400);
    if (entry === "cli") await assert.rejects(cli(true, "--limit", String(body.dailyLimit)), { status: 400 });
    if (entry === "role") await call("app_role_autonomy_set", { roleId: f.id, ...body }, "INVALID_TOOL_ARGUMENTS");
    const current = f.services.autonomy.getBudget(f.id);
    assert.equal(current.dailyLimit, limit);
    assert.equal(current.unlimited, false);
  }
});

test("主角色代办代理、工程池、角色预设和本地接入，探测与同名 Skill 读取保持来源隔离", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-setting-"));
  const f = fixture(root);
  const main = await f.catalog();
  t.after(async () => { await main.close(); await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { call } = toolCaller(main, f);
  const setting = (action: string, args = {}, code?: string) => call("app_settings", { action, ...args }, code);
  await setting("proxy_save", { config: { mode: "off" } });
  assert.equal((await setting("proxy_get")).mode, "off");
  await setting("proxy_save", { config: { mode: "manual", proxyUrl: "http://example:fake@localhost" } }, "CREDENTIALS_VIA_SETTINGS_ONLY");
  await setting("engineering_save", { config: { mode: "round_robin" } });
  assert.equal((await setting("engineering_get")).mode, "round_robin");
  const { roleId } = await call("app_role_create", { displayName: "小夏", definitionText: "喜欢旧书。" });
  const before = await setting("preset_get", { roleId });
  const config = { expectedVersion: before.version, dialogueMode: "story" };
  await setting("preset_save", { roleId: f.id, config }, "SELF_MODIFICATION_VIA_SETTINGS_ONLY");
  await setting("preset_save", { roleId, config });
  assert.equal((await setting("preset_get", { roleId })).dialogueMode, "story");
  const { resourceId } = f.services.resources.create({ name: "本地搜索", kind: "mcp", config: {
    command: process.execPath, env: { TEST_KEY: "sample-never-print" }, args: ["--import",
      pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href, path.resolve("src/mcp/local-server.ts")],
  } });
  assert.doesNotMatch(JSON.stringify(await call("app_resource_inspect", { resourceId })), /sample-never-print|local-server/);
  const probe = await setting("mcp_probe", { resourceId });
  assert.deepEqual((probe.tools as string[]).sort(), ["workspace_read", "workspace_search", "workspace_write"]);
  const sourcePath = path.join(root, "library");
  fs.mkdirSync(path.join(sourcePath, "nowadays"), { recursive: true });
  fs.writeFileSync(path.join(sourcePath, "nowadays/SKILL.md"), "---\nname: nowadays\ndescription: 手动导入\n---\n外部样例");
  assert.equal((await setting("skill_discover", { config: { sourcePath } })).length, 1);
  const imports = await setting("skill_import", { config: { sourcePath, directories: ["nowadays"] } });
  const external = (imports[0] as { resourceId: string }).resourceId;
  assert.notEqual(external, f.resourceId);
  f.services.resources.replaceBindings(f.id, [external, f.resourceId].map(resourceId =>
    ({ resourceId, capability: "skill", enabled: true })));
  const both = await f.catalog();
  try {
    const { call: read } = toolCaller(both, f);
    assert.equal(both.skillBriefs.filter(s => s.name === "nowadays").length, 2);
    assert.equal(await read("skill_read", { skill: "nowadays", path: originalPath }), original);
    assert.match(String(await read("skill_read", { skill: "nowadays", resourceId: external })), /外部样例/);
  } finally { await both.close(); }
});

test("主角色逐卡修订、预检、用户确认、幂等建角及局部管理，普通角色只获创作能力", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-material-"));
  const f = fixture(root);
  const { id, catalog, app, services, resourceId } = f;
  const main = await catalog();
  t.after(async () => { await main.close(); await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { call, ctx, windowId } = toolCaller(main, f);
  assert.ok(main.skillBriefs.some(item => item.official && item.name === "nowadays"));
  assert.equal(await call("skill_read", { skill: "nowadays", path: originalPath }), original);
  await call("app_settings", { action: "proxy_get" });
  await call("app_resource_create", { config: { env: { ACCESS_KEY: "fake" } } }, "CREDENTIALS_VIA_SETTINGS_ONLY");
  let revision = 0;
  const edit = async (action: string, args = {}, failure?: string) => {
    const result = await call("material", { action, id: project.id, revision, ...args }, failure);
    if (!failure && typeof result.revision === "number") revision = result.revision;
    return result;
  };
  await edit("plan", { content: JSON.stringify(project), brief });
  for (const [file, content] of sources) await edit("write", { file, content });
  await edit("write", { file: first, content: read(first), revision: 1 }, "MATERIAL_REVISION_CONFLICT");
  await edit("check");
  await edit("build");
  const prior = await edit("read");
  await edit("plan", { content: JSON.stringify({ ...project, revision: 2 }) });
  await edit("replace", { file: second, find: "林夏", content: "别名" }, "MATERIAL_AMBIGUOUS_EDIT");
  await edit("replace", { file: second, find: "我来查日期。", content: "日期交给我。"});
  const next = await edit("read");
  const oldIndex = prior.index as Record<string, string>;
  const newIndex = next.index as Record<string, string>;
  for (const file of [first, book]) assert.equal(newIndex[file], oldIndex[file]);
  assert.notEqual(newIndex[second], oldIndex[second]);
  await edit("build");
  const works = services.roleTransfer.listPublications();
  assert.equal(works.length, 2);
  for (const work of works) {
    assert.deepEqual(work.files, [first, second, book]);
    const view = (file: string) => services.roleTransfer.readPublication({ ...work, file });
    assert.equal(view(first).content, read(first));
    assert.equal(view("nowadays-files/card/card.json").card!.stages.length, 2);
    assert.equal(view(second).content!.includes("日期交给我。"), work.release === 2);
    assert.throws(() => view("../SKILL.md"), { code: "MATERIAL_NOT_FOUND" });
    assert.throws(() => services.roleTransfer.readPublication({ ...work, file: first, digest: "0".repeat(64) }),
      { code: "MATERIAL_REVISION_CONFLICT" });
    const { directory } = services.roleTransfer.exportPublication({ ...work, destination: root });
    assert.equal(fs.readFileSync(path.join(directory, first), "utf8"), read(first));
    assert.equal(fs.readFileSync(path.join(directory, second), "utf8").includes("日期交给我。"), work.release === 2);
    assert.throws(() => services.roleTransfer.exportPublication({ ...work, destination: root }), { code: "MATERIAL_EXISTS" });
  }
  const ref = { id: project.id, revision };
  const preview = await call("app_material", { action: "preview", ...ref });
  assert.ok(preview.previewId && preview.summary);
  const confirm = { action: "confirm", previewId: preview.previewId, ...ref };
  await assert.rejects(services.roleTransfer.confirmModuleImport(String(preview.previewId)));
  await call("app_material", confirm, "MATERIAL_CONFIRMATION_REQUIRED");
  function reply(summary: unknown, answer = "确认导入") {
    const before = ctx.executionId;
    ctx.executionId = randomUUID();
    app.roleAccess.withStore(id, ({ business }) => {
      const db = business.db;
      for (const execution of [before, ctx.executionId]) db.prepare(`INSERT OR IGNORE INTO executions
        (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
        VALUES(?,?,?,'user_message',?,datetime('now'),datetime('now'))`)
        .run(execution, id, windowId, execution === before ? "completed" : "running");
      const append = db.prepare(`INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,
        created_at,updated_at,execution_id,claimed_by_execution_id)
        VALUES(?,?,?,?,'nowadays','completed',(SELECT coalesce(max(sequence),0)+1 FROM messages),datetime('now'),datetime('now'),?,?)`);
      append.run(randomUUID(), windowId, "assistant", summary, before, null);
      append.run(randomUUID(), windowId, "user", answer, null, ctx.executionId);
    });
  }
  reply(preview.summary);
  const applied = await call("app_material", confirm);
  assert.deepEqual(await call("app_material", confirm), applied);
  const roleId = String(applied.roleId);
  const role = services.roles.getRole(roleId);
  assert.equal(role.displayName, "林夏");
  assert.match(JSON.stringify(readStageCardSetFromPayload(role.definition.payload)), /日期交给我/);
  app.roleAccess.withStore(roleId, ({ business }) => assert.match(JSON.stringify(business.db.prepare("SELECT content FROM messages").all()), /进来吧/));
  const old = services.roles.getWorldbookRuntime(roleId);
  const oldBook = old.books[0]!;
  const patch = { roleId, bookId: oldBook.id, entryId: oldBook.entries[0]!.id,
    expectedRevision: old.revision, action: "edit", changes: { content: "周二店休。" } };
  await call("app_worldbook_patch", patch);
  await call("app_worldbook_patch", patch, "WORLDBOOK_REVISION_CONFLICT");
  const updated = services.roles.getWorldbookRuntime(roleId).books[0]!;
  assert.equal(updated.entries[0]!.content, "周二店休。");
  assert.deepEqual(updated.entries[0]!.place, oldBook.entries[0]!.place);
  assert.deepEqual(updated.entries[1], oldBook.entries[1]);
  const bind = { roleId, resourceId, capability: "skill", enabled: true,
    expectedRevision: (await call("app_bindings_read", { roleId })).revision };
  await call("app_bindings_patch", { ...bind, roleId: id }, "SELF_MODIFICATION_VIA_SETTINGS_ONLY");
  await call("app_bindings_patch", bind);
  await call("app_bindings_patch", bind, "BINDING_REVISION_CONFLICT");
  const activeBefore = services.activity.view(roleId).state;
  assert.equal(activeBefore, "stopped");
  services.roles.updateDefinition(roleId, { displayName: "用户另取的名字", bio: "用户自留简介" });
  const target = { targetRoleId: roleId, expectedRevision: services.roles.getRole(roleId).definitionRevision };
  await edit("plan", { content: JSON.stringify({ ...project, revision: 3, card: {
    ...project.card, stages: ["first", "trust", "return"] } }) });
  await edit("write", { file: "stages/return.md", content: read(second).replace("stageId: trust", "stageId: return")
    .replace("order: 2", "order: 3").replaceAll("同行", "重逢") });
  await edit("replace", { file: second, find: "日期交给我。", content: "交给我吧。" });
  const checked = await edit("build");
  assert.match(JSON.stringify(checked.warnings), /return/);
  const partial = { action: "preview", id: project.id, revision, ...target };
  const append = await call("app_material", { ...partial, scope: "append", stageIds: ["return"] });
  assert.match(String(append.summary), /追加阶段 return/);
  const submit = { action: "confirm", id: project.id, revision, previewId: append.previewId };
  reply(append.summary, "我还没确认导入。");
  await call("app_material", submit, "MATERIAL_CONFIRMATION_REQUIRED");
  const renewed = await call("app_material", { ...partial, scope: "append", stageIds: ["return"] });
  reply(renewed.summary);
  await call("app_material", submit, "MATERIAL_CONFIRMATION_REQUIRED");
  await call("app_material", { ...submit, previewId: renewed.previewId });
  const added = services.roles.getRole(roleId);
  assert.equal(added.displayName, "用户另取的名字");
  assert.equal(readStageCardSetFromPayload(added.definition.payload)!.stages.length, 3);
  await call("app_material", { ...partial, scope: "revise", stageIds: ["trust"] }, "MATERIAL_REVISION_CONFLICT");
  const revised = await call("app_material", { ...partial, scope: "revise", stageIds: ["trust"], expectedRevision: added.definitionRevision });
  reply(revised.summary);
  await call("app_material", { ...submit, previewId: revised.previewId });
  const result = services.roles.getRole(roleId);
  // 模拟写入已提交、主角色尚未来得及更新对话回执。
  app.roleAccess.withStore(id, ({ business }) => business.db.exec("UPDATE material_previews SET result_json=NULL"));
  const stored = await call("app_material", { action: "status", ...ref, previewId: preview.previewId });
  assert.match(JSON.stringify(stored.previews), new RegExp(roleId));
  const replayed = await call("app_material", { ...submit, previewId: revised.previewId });
  assert.equal(replayed.definitionRevision, result.definitionRevision);
  const card = readStageCardSetFromPayload(result.definition.payload)!;
  assert.equal(result.displayName, "用户另取的名字");
  assert.deepEqual(card.stages[0], readStageCardSetFromPayload(role.definition.payload)!.stages[0]);
  assert.match(JSON.stringify(card.stages[1]), /交给我吧/);
  assert.deepEqual(services.roles.getWorldbookRuntime(roleId).books[0], updated);
  assert.equal(services.activity.view(roleId).state, activeBefore);
  services.activity.resume(roleId);
  const temporary = await services.activity.pauseForWrite(roleId);
  assert.equal(temporary.wasActive, true);
  services.activity.requestStop(roleId);
  assert.equal(temporary.finish(), false);
  assert.equal(services.activity.view(roleId).state, "stopped");
  const ordinary = await catalog(roleId);
  try {
    assert.ok(ordinary.tools.some(tool => tool.name === "material"));
    assert.ok(!ordinary.tools.some(tool => tool.name.startsWith("app_")));
  } finally { await ordinary.close(); }
});

test("超限作品只暂存制作计划，保存入口固定原稿次且不会混淆同名书", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-large-"));
  const f = fixture(root);
  const main = await f.catalog();
  t.after(async () => { await main.close(); await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { call, ctx } = toolCaller(main, f);
  f.app.roleAccess.withStore(f.id, ({ business }) => business.db.prepare(`INSERT INTO executions
    (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
    VALUES(?,?,?,'user_message','running',datetime('now'),datetime('now'))`)
    .run(ctx.executionId, ctx.roleId, ctx.windowId));
  const id = "collection";
  const worldbooks = ["project", "town", "fair", "days", "city", "sea", "tree", "night"];
  const plan = { id, revision: 1, worldbooks };
  let revision = 0;
  const edit = async (action: string, input = {}) => {
    const result = await call("material", { action, id, revision, ...input });
    revision = Number(result.revision);
    return result;
  };
  await edit("plan", { content: JSON.stringify(plan) });
  for (const key of worldbooks) await edit("write", {
    file: "nowadays-files/worldbooks/" + key + ".json",
    content: read(book).replace("沿街小店", key).replaceAll("白鹭", key),
  });
  await edit("build");
  const delivery = await edit("deliver");
  assert.deepEqual(delivery.staged, ["project.json"]);
  assert.equal(delivery.fullSetViaReader, true);
  assert.deepEqual((await edit("deliver", { file: "nowadays-files/worldbooks/project.json" })).staged, ["worldbook.project.json"]);
  await edit("plan", { content: JSON.stringify({ ...plan, revision: 2 }) });
  const pointers = f.app.roleAccess.withStore(f.id, ({ business }) => business.db.prepare(
    "SELECT project_id,revision FROM material_deliveries").all());
  assert.deepEqual(pointers, [{ project_id: id, revision: delivery.revision }]);
  const work = f.services.roleTransfer.listPublications()[0]!;
  assert.equal(f.services.roleTransfer.exportPublication({ ...work, destination: root }).count, 10);
});

test("关系卡批量定点退修，独立试演中断可续，升阶判定隔离且不沿用旧稿签审", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-material-rehearsal-"));
  const f = fixture(root);
  const main = await f.catalog();
  t.after(async () => { await main.close(); await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { ctx, call } = toolCaller(main, f);
  const { plan, units } = relationshipProject(4);
  const id = plan.id;
  const draft = (revision: number, action: string, args = {}, failure?: string) =>
    call("material", { id, revision, action, ...args }, failure);
  const store = <T>(fn: (s: MaterialStore) => T) =>
    f.app.roleAccess.withStore(f.id, ({ business }) => fn(new MaterialStore(business.db, original)));
  const rounds: Parameters<NonNullable<typeof ctx.materialRound>>[0][] = [];
  let interrupted = false;
  let accepted = false;
  ctx.materialRound = async request => {
    rounds.push(request);
    if (request.kind === "cases") return JSON.stringify({
      positive: { user: "来一起整理吧。", role: "好，约好了。" },
      negative: { user: "要不要一起整理？", role: "还没决定。" },
    });
    if (request.kind === "transition") {
      if (request.input.includes("约好了")) return '{"approved":true,"ruleId":"rule-1","evidenceSequences":[1,2]}';
      if (!interrupted) {
        interrupted = true;
        return '{"approved":true,"ruleId":"rule-1","evidenceSequences":[9]}';
      }
      return '{"approved":false}';
    }
    if (request.kind === "scene") return request.input.includes("松开") ? "我松开了。" : "好。";
    if (request.kind === "verdict" && !accepted) return JSON.stringify({ pass: false, issues: ["末卡动作重复，修订第二句。"] });
    return pass;
  };
  const direction = "从独自经营到彼此信任。此段只在制作时使用。";
  await draft(0, "plan", { brief: direction, content: JSON.stringify(plan) });
  const file = "stages/s1.md";
  const raw = units.get(file)!;
  const changed = raw.replace("若 {{user}}", "若你").replace("还记得吗？", "还记得。");
  const receipt = await draft(1, "write", { file, content: changed });
  const issues = (receipt.review as { issues: string[] }).issues;
  assert.ok(issues.some(s => s.includes("{{user}}")) && issues.some(s => s.includes("问号结尾比例")));
  assert.equal(rounds.length, 1);
  const saved = await draft(2, "read", { file });
  assert.equal(saved.firstLine, 1);
  assert.equal(saved.content, changed);
  const edits = raw.split("\n").flatMap((line, i) => line !== changed.split("\n")[i] ?
    [{ first: i + 1, last: i + 1, content: line }] : []);
  await draft(2, "revise", { file, edits: [edits[0], edits[0]] }, "MATERIAL_EDIT_RANGE");
  await draft(2, "revise", { file, edits });
  assert.equal((await draft(3, "read", { file })).content, raw);
  let revision = 3;
  for (const [key, content] of [...units].slice(1)) await draft(revision++, "write", { file: key, content });
  await draft(revision, "check", {}, "MATERIAL_REVIEW_INVALID");
  assert.equal(store(s => s.read(id).review.transitions?.[0]?.decisions.length), 1);
  await draft(revision, "build", {}, "MATERIAL_REVIEW_REQUIRED");
  await assert.rejects(store(s => s.publish(id, revision)), { code: "MATERIAL_REVIEW_REQUIRED" });
  await draft(revision, "deliver", {}, "MATERIAL_NOT_READY");
  assert.equal(f.services.roleTransfer.listPublications().length, 0);
  const get = (kind: typeof rounds[number]["kind"]) => rounds.filter(r => r.kind === kind);
  assert.equal(get("outline").length, 1);
  assert.equal(get("stage").length, 4);
  assert.equal(get("collection").length, 1);
  assert.equal(get("cases").length, 3);
  assert.equal(get("transition").length, 7);
  assert.equal(get("transition").filter(r => r.input.includes("约好了")).length, 3);
  assert.equal(get("scene").length, 6);
  assert.equal(get("scene").filter(r => r.input.includes("松开")).length, 2);
  assert.doesNotMatch(get("scene")[0]!.system, /我来查日期|已经约定|先核对出处/);
  for (const round of rounds) {
    const critic = ["outline", "stage", "collection", "verdict"].includes(round.kind);
    assert.equal(round.system.includes(original), critic);
    assert.equal(round.input.includes(direction), critic);
    if (round.kind === "transition") assert.doesNotMatch(round.input, /positive|negative|matched/);
  }
  const count = rounds.length;
  await draft(revision, "check", {}, "MATERIAL_REVIEW_REQUIRED");
  assert.equal(rounds.length, count);
  accepted = true;
  await draft(revision++, "replace", { file: "stages/s4.md", find: "我记得。", content: "还记得那一天。" });
  assert.equal(store(s => s.read(id).review.trials), undefined);
  const result = await draft(revision, "check");
  assert.deepEqual(result.review, { step: "verdict", pass: true, issues: [], trials: 6, transitionCases: 6, transitionHits: 6 });
  assert.equal(get("stage").length, 5);
  assert.equal(get("collection").length, 2);
  assert.equal(get("scene").length, 12);
  const total = rounds.length;
  await draft(revision, "build");
  assert.equal(rounds.length, total);
  const work = store(s => s.compile(id, revision, "published"));
  for (const text of work.files.values()) assert.doesNotMatch(text, /此段只在制作时使用|我松开了|约好了|末卡动作重复/);
});

test("审稿缺少执行上下文、结论矛盾、返回时稿次改变均不能签审，当前稿可恢复", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-review-conflict-"));
  const f = fixture(root);
  const main = await f.catalog();
  t.after(async () => { await main.close(); await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { ctx, call } = toolCaller(main, f);
  const args = { id: project.id, content: JSON.stringify(project), brief };
  const review = { action: "review", id: project.id, revision: 1 };
  delete ctx.materialRound;
  await call("material", { ...args, action: "plan", revision: 0 }, "MATERIAL_REVIEW_UNAVAILABLE");
  ctx.materialRound = async () => '{"pass":true,"issues":["未解决"]}';
  await call("material", review, "MATERIAL_REVIEW_INVALID");
  ctx.materialRound = async () => {
    f.app.roleAccess.withStore(f.id, ({ business }) => new MaterialStore(business.db, original)
      .plan(project, 1, ctx.executionId, "另一稿"));
    return pass;
  };
  await call("material", review, "MATERIAL_REVISION_CONFLICT");
  const read = await call("material", { id: project.id, action: "read" });
  assert.equal(read.brief, "另一稿");
  assert.equal((read.review as { outline?: boolean }).outline, undefined);
  ctx.materialRound = async () => { throw new RoleStopRequestedError(f.id); };
  await assert.rejects(call("material", { ...review, revision: 2 }), { code: "ROLE_STOP_REQUESTED" });
  ctx.materialRound = async () => pass;
  await call("material", { ...review, revision: 2 });
  assert.equal(((await call("material", { id: project.id, action: "read" })).review as { outline: boolean }).outline, true);
});

test("v53 作品升级后仍可原样读取旧发行稿，新草稿不能跳过复核", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-review-upgrade-"));
  const location = path.join(root, "role.sqlite");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { db } = openBusinessDatabase(location);
  const store = new MaterialStore(db, original);
  const { id } = project;
  let revision = store.plan(project, 0, randomUUID(), brief).revision;
  let digest: string;
  try {
    for (const [file, text] of sources) revision = store.write(id, revision, file, text, randomUUID()).revision;
    const approvedDigest = store.compile(id, revision, "check").digest;
    store.recordReview(id, revision, store.read(id).review, { approvedDigest, verdict: { pass: true, issues: [] } });
    digest = (await store.publish(id, revision)).digest;
    store.plan({ ...project, revision: 2 }, revision, randomUUID(), brief);
    db.exec("ALTER TABLE material_revisions DROP COLUMN review_json; PRAGMA user_version=53");
  } finally { db.close(); }
  const upgraded = openBusinessDatabase(location).db;
  try {
    const latest = new MaterialStore(upgraded, original);
    const work = latest.compile(id, revision, "published");
    assert.equal(work.digest, digest);
    assert.equal(work.files.get(first), read(first));
    assert.deepEqual(latest.read(id).review, {});
    await assert.rejects(latest.publish(id, revision + 1), { code: "MATERIAL_REVIEW_REQUIRED" });
  } finally { upgraded.close(); }
});

test("非关系型使用各自的审稿要点和独立试演，单独制书不调用审稿模型", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-routes-"));
  const f = fixture(root);
  const main = await f.catalog();
  t.after(async () => { await main.close(); await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { ctx, call } = toolCaller(main, f);
  const topics = new Set<string>();
  const reviewers = new Set<string>();
  for (const [i, type] of types.slice(1).entries()) {
    const id = "story-" + (i + 1);
    const plan = { ...project, id, card: { ...project.card!, type } };
    const steps: string[] = [];
    ctx.materialRound = async ({ kind, system, input }) => {
      assert.ok(!system.includes(original));
      steps.push(kind);
      if (kind === "stage") reviewers.add(system);
      if (kind === "scene") { topics.add(input); return "让我想一想。"; }
      return pass;
    };
    await call("material", { id, revision: 0, action: "plan", content: JSON.stringify(plan), brief });
    let revision = 1;
    for (const [file, content] of sources) await call("material", { id, revision: revision++, action: "write", file, content });
    await call("material", { id, revision, action: "build" });
    assert.deepEqual(steps, ["outline", "stage", "stage", "collection", "scene", "scene", "verdict"]);
  }
  assert.equal(reviewers.size, 6);
  assert.equal(topics.size, 6);
  delete ctx.materialRound;
  const id = "town";
  await call("material", { id, revision: 0, action: "plan", content: JSON.stringify({ id, revision: 1, worldbooks: ["town"] }) });
  await call("material", { id, revision: 1, action: "write", file: book, content: read(book) });
  await call("material", { id, revision: 2, action: "build" });
});

function bindOfflineAuthor({ services, id, resourceId }: ReturnType<typeof fixture>) {
  const windowId = services.roles.getRole(id).defaultWindowId;
  const modelResource = services.resources.create({ kind: "model", name: "制卡",
    config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" } });
  services.resources.replaceBindings(id, [
    { capability: "chat_model", resourceId: modelResource.resourceId, modelName: "offline-chat", enabled: true },
    { capability: "skill", resourceId, enabled: true },
  ]);
  // 阻止首次启动的自主问候占用为制卡准备的离线脚本。
  services.autonomy.setBudget(id, { dailyLimit: 1, unlimited: false });
  services.autonomy.consumePoint(id);
  services.activity.resume(id);
  return windowId;
}

test("未登记通用计划的制卡任务也必须处理退修，成功保存不能代替通过审稿", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-returned-draft-"));
  const invoke = (name: string, args: Record<string, unknown>): ModelEvent[] => [
    { type: "tool_call", name, callId: randomUUID(), arguments: args },
    { type: "completed", stopReason: "tool_calls" },
  ];
  const say = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
  const model = new ScriptedChatModel([
    invoke("material", { action: "plan", revision: 0, content: JSON.stringify(project), brief }),
    say('{"pass":false,"issues":["提案未涵盖已确认方向"]}'),
    say("已经全部成功。"),
    invoke("material", { action: "plan", revision: 1, content: JSON.stringify({ ...project, revision: 2 }), brief }),
    say(pass), say("提案已修正并通过。"),
  ]);
  const f = fixture(root, model);
  t.after(async () => { await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const windowId = bindOfflineAuthor(f);
  f.app.conversation.submitMessage(f.id, windowId, {
    content: "请先提交并审好制作提案。", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  await f.app.conversation.waitForIdle(f.id);
  assert.equal(model.requests.length, 6);
  const tasks = f.app.conversation.listTasks(f.id).filter(task => task.origin === "user");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.status, "completed");
  const messages = f.services.messages.list(f.id, windowId, null, 100).items;
  assert.equal(messages.at(-1)?.content, "提案已修正并通过。");
  assert.ok(!messages.some(m => m.content.includes("已经全部成功")));
});

test("关系型作者、复审读完整原稿，五阶段群聊试演隔离，交付消息不泄露内部回复", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-relation-dialogue-"));
  const { plan, units } = relationshipProject(5);
  const invoke = (action: string, revision: number, data = {}): ModelEvent[] => [
    { type: "tool_call", name: "material", callId: randomUUID(), arguments: { id: plan.id, action, revision, ...data } },
    { type: "completed", stopReason: "tool_calls" },
  ];
  const say = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
  const judge = (request: ModelRequest) => {
    assert.ok(request.system.includes(original));
    assert.equal(request.tools.length, 0);
    return say(pass);
  };
  const scripts: ConstructorParameters<typeof ScriptedChatModel>[0] = [
    invoke("plan", 0, { content: JSON.stringify(plan), brief: "五阶段群聊，从初识到相伴。" }), judge,
  ];
  let revision = 1;
  for (const [file, content] of units) {
    const current = revision++;
    scripts.push(request => {
      assert.ok(request.turnContext?.includes(original));
      return invoke("write", current, { file, content });
    }, judge);
  }
  scripts.push(invoke("check", revision), judge);
  for (let i = 0; i < 8; i++) scripts.push(request => {
    assert.equal(request.tools.length, 0);
    assert.ok(!request.system.includes(original));
    if (i === 5) assert.match(request.messages[0]!.content, /用户已经离场/u);
    return say("试演专用回复。");
  });
  for (let i = 0; i < 4; i++) scripts.push(
    say(JSON.stringify({ positive: { user: "一起整理？", role: "好。" }, negative: { user: "一起整理？", role: "再说吧。" } })),
    say('{"approved":true,"ruleId":"rule-1","evidenceSequences":[1,2]}'), say('{"approved":false}'),
  );
  scripts.push(judge, invoke("build", revision), invoke("deliver", revision), say("请查收林夏的五张阶段卡。"));
  const model = new ScriptedChatModel(scripts);
  const f = fixture(root, model);
  t.after(async () => { await f.app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const windowId = bindOfflineAuthor(f);
  f.app.conversation.submitMessage(f.id, windowId, { content: "确认五阶段群聊方案，请把卡发给我。",
    submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await f.app.conversation.waitForIdle(f.id);
  assert.equal(model.requests.length, scripts.length);
  assert.equal(f.services.roleTransfer.listPublications().length, 1);
  const msgs = f.app.roleAccess.withStore(f.id, ({ business }) => business.db.prepare(
    "SELECT content FROM messages WHERE sender='assistant'").all());
  assert.deepEqual(msgs, [{ content: "请查收林夏的五张阶段卡。" }]);
});

test("离线直聊逐卡退修，触及轮次上限自动续审并交付，下一轮用户答复才能确认导入", { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-author-dialogue-"));
  const invoke = (name: string, args: Record<string, unknown>): ModelEvent[] => [
    { type: "tool_call", name, callId: randomUUID(), arguments: args },
    { type: "completed", stopReason: "tool_calls" },
  ];
  const say = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
  const ref = { id: project.id, revision: 5 };
  const toolOutput = (request: ModelRequest) => {
    const last = request.messages.at(-1)!;
    return JSON.parse(last.content) as { status: string; result: { summary: string; name: string; review: {pass: boolean} } };
  };
  const independent = (marker: string, response = pass) => (request: ModelRequest) => {
    assert.ok(request.system.includes(marker), request.system.slice(0, 100));
    assert.equal(request.tools.length, 0);
    assert.equal(request.messages.length, 1);
    assert.equal(request.messages[0]?.role, "user");
    assert.doesNotMatch(JSON.stringify(request.messages), /按书店样例制作/);
    return say(response);
  };
  const line = read(first).split("\n").findIndex(item => item.includes("先问缘由")) + 1;
  const model = new ScriptedChatModel([
    invoke("skill_read", { skill: "nowadays" }),
    invoke("material", { action: "plan", revision: 0, content: JSON.stringify(project), brief }),
    independent("核对已确认提案"),
    invoke("material", { id: project.id, action: "write", file: first, content: read(first), revision: 1 }),
    independent("独立逐卡复审", JSON.stringify({ pass: false, issues: ["来客阶段请让林夏先问来意，保留拒答空间"] })),
    request => {
      assert.equal(toolOutput(request).result.review.pass, false);
      return invoke("material", { id: project.id, action: "revise", file: first, revision: 2,
        edits: [{ first: line, last: line, content: "若 {{user}} 追问私人往事，林夏先问来意，必要时可以拒答。" }] });
    },
    independent("独立逐卡复审"),
    invoke("material", { id: project.id, action: "write", file: second, content: read(second), revision: 3 }),
    independent("独立逐卡复审"),
    invoke("material", { id: project.id, action: "write", file: book, content: read(book), revision: 4 }),
    invoke("material", { ...ref, action: "check" }),
    request => {
      assert.match(request.turnContext ?? "", /本段收尾（round_limit）/u);
      assert.match(request.messages.at(-1)!.content, /TOOL_SKIPPED_AFTER_ROUND_LIMIT/u);
      return say("书和卡已写完，我继续复核整套内容。");
    },
    request => {
      assert.match(request.turnContext ?? "", /当前执行在继续原任务/u);
      assert.match(request.turnContext ?? "", /id=bookshop，revision=5/u);
      assert.ok(!request.turnContext?.includes(original));
      return invoke("material", { id: project.id, action: "read" });
    },
    invoke("material", { ...ref, action: "check" }),
    independent("审阅整套实际交付"),
    independent("按当前角色卡进行一次现场对话", "我还没听说呢。"),
    independent("按当前角色卡进行一次现场对话", "我先去找本旧档。"),
    independent("逐条对照试演"),
    invoke("material", { ...ref, action: "build" }),
    invoke("material", { ...ref, action: "deliver" }),
    invoke("app_material", { ...ref, action: "preview" }),
    request => say(toolOutput(request).result.summary),
    invoke("app_material", { ...ref, action: "confirm" }),
    request => say("已核对角色" + toolOutput(request).result.name),
  ]);
  const fixtureState = fixture(root, model, 7);
  const { app, services, id } = fixtureState;
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const windowId = bindOfflineAuthor(fixtureState);
  const send = async (content: string) => {
    app.conversation.submitMessage(id, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(id);
    for (let i = 0; i < 200 && app.conversation.listTasks(id).some(task => task.status === "active"); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await app.conversation.waitForIdle(id);
    return app.roleAccess.withStore(id, ({ business }) => {
      const reply = business.db.prepare("SELECT content FROM messages WHERE sender='assistant' ORDER BY sequence DESC LIMIT 1")
        .get() as { content: string } | undefined;
      const outputs = model.requests.map(r => r.messages.at(-1)).filter(m => m?.role === "tool");
      assert.ok(outputs.length, "应收到真实工具回执");
      for (const m of outputs.filter(m => !m!.content.includes("TOOL_SKIPPED_AFTER_ROUND_LIMIT")))
        assert.equal(JSON.parse(m!.content).status, "success", m!.content.slice(0, 500) + " " +
        JSON.stringify(business.db.prepare("SELECT execution_id,trigger_type,status FROM executions").all()));
      return reply?.content ?? "";
    });
  };
  const response = await send("确认这份制卡方案，按书店样例制作，发我文件并预检新建角色。");
  assert.match(response, /确认导入 [0-9a-f]{8}/u);
  const rounds = app.roleAccess.withStore(id, ({ business }) => business.db.prepare(
    "SELECT task_id, execution_id, status FROM model_calls WHERE call_kind='other' AND task_id IS NOT NULL"
  ).all() as { task_id: string; execution_id: string; status: string }[]);
  assert.equal(rounds.length, 8);
  assert.equal(new Set(rounds.map(r => r.task_id)).size, 1);
  assert.equal(new Set(rounds.map(r => r.execution_id)).size, 2);
  assert.ok(rounds.every(r => r.status === "succeeded"));
  assert.equal(app.appStore.listRoleIndexes().length, 1);
  const files = app.roleAccess.withStore(id, ({ business }) => business.db.prepare(
    "SELECT file_name FROM message_attachments WHERE status='committed' AND sender='assistant' ORDER BY file_name"
  ).all() as { file_name: string }[]);
  assert.deepEqual(files.map(row => row.file_name), ["card.json", "first.md", "manifest.json", "project.json", "town.json", "trust.md"]);
  const links = app.roleAccess.withStore(id, storage => {
    const row = storage.business.db.prepare("SELECT message_id FROM message_attachments WHERE status='committed' LIMIT 1")
      .get() as { message_id: string };
    return services.attachments.listForMessages(storage, id, [row.message_id]).get(row.message_id)!
      .flatMap(item => item.publication ?? []);
  });
  assert.deepEqual(links, [ref]);
  assert.match(await send("确认导入"), /已核对角色林夏/u);
  assert.equal(app.appStore.listRoleIndexes().length, 2);
});
