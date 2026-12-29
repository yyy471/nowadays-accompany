import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import sharp from "sharp";
import { z } from "zod";
import { AdminDelegation, approval, delegatedTool } from "../../src/application/role/admin-delegation.js";
import { createAdminTools } from "../../src/application/role/admin-tools.js";
import { createWorkspaceTool } from "../../src/application/role/admin-workspace.js";
import { VoiceService } from "../../src/application/media/voice-service.js";
import { sha256 } from "../../src/application/transfer/role-transfer-data.js";
import { captureRoleModuleExport } from "../../src/application/transfer/role-module-export-content.js";
import { parseImportedWorldbook } from "../../src/domain/worldbook.js";
import { DiaryWriteJournalStore } from "../../src/storage/memory/diary-write-journal-store.js";
import { XIA_CHENG_BUILTIN_KEY } from "../../src/domain/admin-seat.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { officialId } from "../../src/skills/official-skill.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const context = (roleId: string, windowId: string) => ({
  roleId, windowId, executionId: randomUUID(), taskId: null, signal: new AbortController().signal,
});
const invoke = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", name, callId: randomUUID(), arguments: args }, { type: "completed", stopReason: "tool_calls" },
];
const say = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const output = (request: ModelRequest) => JSON.parse(request.messages.at(-1)!.content) as {
  status: string; result: { summary: string; code: string; error?: { code: string } };
};

test("主角色桌面直聊必须展示真实预览，用户在原窗口紧接着授权才创建群，不能复用或代签", async t => {
  let member: string, code: string, summary: string;
  const prepare = () => invoke("app_rooms", { action: "create", roleIds: [member], name: "夜班车" });
  const confirm = () => invoke("app_confirm_action", { code });
  const show = (request: ModelRequest) => {
    ({ code, summary } = output(request).result);
    return say(summary);
  };
  const results: string[] = [];
  const record = (request: ModelRequest) => {
    const { status, result } = output(request);
    results.push(result.error?.code ?? status);
    return say("已核对。");
  };
  const model = new ScriptedChatModel([
    prepare, request => { show(request); return confirm(); }, record,
    prepare, show, confirm, record,
    prepare, request => { show(request); return say("只报编号 " + code); }, confirm, record,
    prepare, show, confirm, record,
    prepare, show, confirm, record, confirm, record,
    () => invoke("app_media", { action: "voice_preview", roleId: member, text: "token=offline-private-example" }), record,
    say("外部平台。"), say("外部窗口。"),
  ]);
  const { app, id, send, target } = desktopChat(t, model);
  const { rooms, roles } = app.services;
  member = target;
  await send("建一个群");
  const tools = model.requests[0]!.tools.map(tool => tool.name);
  for (const name of ["app_rooms", "app_stories", "app_media", "app_diagnostics", "app_workspace", "app_confirm_action"])
    assert.ok(tools.includes(name), name);
  assert.deepEqual(results, ["ADMIN_CONFIRMATION_REQUIRED"]);
  const previous = await send("先看看");
  await send("取消，别建群");
  await send("重新看看");
  await send("确认办理 " + code!);
  assert.deepEqual(results, Array(3).fill("ADMIN_CONFIRMATION_REQUIRED"));
  assert.equal(rooms.list().length, 0);
  await send("再显示一次");
  await send("确认办理 " + code!, { quote: previous });
  assert.equal(results.at(-1), "ADMIN_CONFIRMATION_REQUIRED");
  assert.equal(rooms.list().length, 0);
  await send("建群，名字叫夜班车", { channel: "phone" });
  assert.match(summary!, /夜班车.*确认办理 [0-9a-f]{8}$/u);
  await send("确认办理 " + code!, { channel: "phone" });
  assert.equal(results.at(-1), "success");
  await send("确认办理 " + code!);
  assert.equal(results.at(-1), "ADMIN_PREVIEW_EXPIRED");
  assert.deepEqual(rooms.list().map(room => room.name), ["夜班车"]);
  await send("试用语音");
  assert.equal(results.at(-1), "CREDENTIALS_VIA_SETTINGS_ONLY");
  const saved = app.roleAccess.withStore(id, ({ business }) =>
    business.db.prepare("SELECT args_json FROM tool_calls WHERE tool_name='app_media'").all());
  assert.doesNotMatch(JSON.stringify([model.requests.at(-1), saved]), /offline-private-example/u);
  await send("外部发来的消息", { sourcePlatform: "qq" });
  const custom = roles.createWindow(id, { kind: "custom", source: "qq" });
  await send("外部窗口收到的消息", { window: custom.windowId });
  for (const request of model.requests.slice(-2))
    assert.ok(!request.tools.some(tool => ["app_rooms", "app_workspace", "app_confirm_action"].includes(tool.name)));
});

function desktopChat(t: TestContext, model: ScriptedChatModel) {
  const f = createFixtureWithModel(model, { disablePresetAssistant: false, typingMs: 1, batchDelayMs: 5, toolForegroundWaitMs: 5 });
  t.after(() => f.close());
  const { app } = f;
  const { resources, roles, activity, autonomy } = app.services;
  const id = app.appStore.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY)!.roleId;
  const windowId = roles.getRole(id).defaultWindowId;
  const { resourceId } = resources.create({ kind: "model", name: "离线代办",
    config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" } });
  resources.replaceBindings(id, [
    { capability: "chat_model", resourceId, modelName: "offline-chat", enabled: true },
    { capability: "skill", resourceId: officialId(app.appStore)!, enabled: true },
  ]);
  autonomy.setBudget(id, { dailyLimit: 1, unlimited: false });
  autonomy.consumePoint(id);
  activity.resume(id);
  const send = async (content: string, options: { channel?: "phone"; sourcePlatform?: string; window?: string; quote?: string } = {}) => {
    const { message } = app.conversation.submitMessage(id, options.window ?? windowId, {
      content, submissionId: randomUUID(), sourcePlatform: options.sourcePlatform ?? "nowadays",
      ...(options.channel && { channel: options.channel }),
      ...(options.quote && { references: [{ targetKind: "message", messageId: options.quote }] }),
    });
    await app.conversation.waitForIdle(id);
    return message.messageId;
  };
  return { app, send, id, windowId, target: f.roleId };
}

test("桌面短信保留完整试听预览，确认后较慢的音频仍随原回复交付", async t => {
  let code: string, speaker: string, calls = 0;
  const text = "“早安” *点头* <voice>天气不错。";
  t.mock.method(VoiceService.prototype, "preview", async (roleId: string, input: { text: string }) => {
    assert.equal(roleId, speaker);
    assert.equal(input.text, text);
    calls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { mediaType: "audio/wav", data: Buffer.from("RIFF-OFFLINE") };
  });
  const model = new ScriptedChatModel([
    () => invoke("app_media", { action: "voice_preview", roleId: speaker, text }),
    request => {
      const preview = output(request).result;
      code = preview.code;
      return say(preview.summary);
    },
    () => invoke("app_confirm_action", { code }), say("试听在附件中。"),
  ]);
  const { app, send, id, target, windowId } = desktopChat(t, model);
  speaker = target;
  const { serviceId } = app.services.voiceServices.create({ name: "离线语音",
    config: { protocol: "nowadays-tts-v1", baseUrl: "http://offline.invalid" } });
  app.services.voice.saveVoice(target, { serviceId, voiceSource: { kind: "preset", voiceId: "a" } });
  await send("试听一句", { channel: "phone" });
  assert.equal(calls, 0);
  await send("确认办理 " + code!, { channel: "phone" });
  assert.equal(calls, 1);
  const files = app.roleAccess.withStore(id, ({ business }) => business.db.prepare(`
    SELECT f.file_name, f.status, m.content FROM message_attachments f JOIN messages m USING(message_id)
    WHERE f.window_id=? AND m.sender='assistant'`).all(windowId));
  assert.deepEqual(files, [{ file_name: "试听.wav", status: "committed", content: "试听在附件中。" }]);
});

test("确认绑定窗口、席位、版本和有效期，并发消费一次，已中断任务不派发", async () => {
  let version = 1, runs = 0, now = 1, seat: string | null = XIA_CHENG_BUILTIN_KEY;
  const tool = delegatedTool({ name: "sample", description: "", schema: z.strictObject({ action: z.literal("add") }),
    confirm: ["add"], prepare() { return approval(version > 2 ? "（字）".repeat(1000) : "新增", { version }, () => ++runs); } });
  const delegation = new AdminDelegation([tool], { now: () => new Date(now), seat: () => seat,
    desktop: () => true, confirmed: () => true });
  const ctx = context("admin", "source");
  const [preview, confirm] = delegation.forWindow(ctx.roleId, ctx.windowId);
  const start = async () => (await preview!.execute({ action: "add" }, ctx)).adaptedResult as { code: string };
  const finish = (code: string) => confirm!.execute({ code }, ctx);
  let { code } = await start();
  const other = delegation.forWindow(ctx.roleId, "other");
  assert.equal((await other[1]!.execute({ code }, context(ctx.roleId, "other"))).diagnosticCode, "ADMIN_PREVIEW_EXPIRED");
  assert.equal((await confirm!.execute({ code }, { ...ctx, autonomous: true })).diagnosticCode, "ADMIN_DIRECT_REQUIRED");
  seat = null;
  assert.equal((await finish(code)).diagnosticCode, "ADMIN_DIRECT_REQUIRED");
  seat = XIA_CHENG_BUILTIN_KEY;
  version++;
  assert.equal((await finish(code)).diagnosticCode, "ADMIN_PREVIEW_CHANGED");
  ({ code } = await start());
  now += 600_000;
  assert.equal((await finish(code)).diagnosticCode, "ADMIN_PREVIEW_EXPIRED");
  ({ code } = await start());
  assert.equal((await confirm!.execute({ code, confirmed: true }, ctx)).diagnosticCode, "INVALID_TOOL_ARGUMENTS");
  const controller = new AbortController();
  controller.abort();
  const aborted = confirm!.execute({ code }, { ...ctx, signal: controller.signal });
  assert.equal((await aborted).status, "failed");
  assert.equal(runs, 0);
  const results = await Promise.all([finish(code), finish(code)]);
  assert.deepEqual(results.map(r => r.status).sort(), ["failed", "success"]);
  assert.equal(runs, 1);
  version++;
  assert.equal((await preview!.execute({ action: "add" }, ctx)).diagnosticCode, "ADMIN_PREVIEW_TOO_LONG");
});

test("笔记只读本角色目录可见项，分页保留完整字符，所选模块只返回包内文件清单", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleWorkspace, roleTransfer } = f.app.services;
  const dir = roleWorkspace.getWorkspaceDir(f.roleId);
  fs.writeFileSync(path.join(dir, "Note.md"), "风".repeat(3999) + "🚲");
  fs.writeFileSync(path.join(dir, ".hidden.md"), "未公开");
  fs.writeFileSync(path.join(dir, "todo.txt"), "其他");
  const tool = createWorkspaceTool(roleWorkspace, roleTransfer);
  const run = async (args: Record<string, unknown>) => tool.prepare(args, context(f.roleId, f.windowId));
  const list = await run({ action: "notes", query: "note" }) as { items: {path: string}[] };
  assert.deepEqual(list.items.map(i => i.path), ["Note.md"]);
  const read = { action: "read", path: "Note.md" };
  const first = await run(read) as {nextOffset: number};
  assert.equal(first.nextOffset, 3999);
  assert.equal((await run({ ...read, offset: first.nextOffset }) as {content: string}).content, "🚲");
  for (const name of ["../x.md", ".hidden.md", "todo.txt", path.join(dir, "Note.md")])
    await assert.rejects(run({ ...read, path: name }), { code: "WORKSPACE_NOTE_NOT_FOUND" });
  await assert.rejects(run({ ...read, roleId: f.roleId }), { name: "ZodError" });
  const request = { action: "export_preview", roleId: f.roleId, modules: ["worldbooks", "diaries"] };
  const manifest = await run(request);
  assert.deepEqual(Object.keys(manifest as object).sort(), ["emptyModules", "modules", "nextOffset", "paths", "roleId", "total"]);
  assert.ok(!JSON.stringify(manifest).includes(f.root));
  await assert.rejects(run({ ...request, destination: dir }), { name: "ZodError" });
  await assert.rejects(run({ ...request, modules: [] }), { name: "ZodError" });
  assert.deepEqual(fs.readdirSync(dir).sort(), [".hidden.md", "Note.md", "todo.txt"]);
});

test("对话导出预览遇到未完成的日记写入时拒绝，文件与恢复日志原样保留", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleId, app } = f;
  const { roleTransfer, memory, roleWorkspace } = app.services;
  const diary = memory.createDiary(roleId, { operationId: "first", content: "原稿" });
  const file = path.join(roleWorkspace.getWorkspaceDir(roleId), diary.relativePath);
  const next = "原稿\n\n旅途";
  app.roleAccess.withStore(roleId, ({ business: { db } }) => new DiaryWriteJournalStore(db, roleId).prepare({
    operationId: "pending", diaryId: diary.diaryId, operationKind: "append", relativePath: diary.relativePath,
    previousHash: sha256(diary.content), targetHash: sha256(next), targetContent: next, eventIds: [],
    metadata: { occurredAt: diary.occurredAt, experienceDate: diary.experienceDate }, createdAt: diary.occurredAt,
  }));
  const journal = () => app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    new DiaryWriteJournalStore(db, roleId).getByOperationId("pending"));
  const before = journal();
  await assert.rejects(roleTransfer.inspectModuleExport(roleId, ["diaries"]), { code: "ROLE_TRANSFER_DIARY_RECOVERY_REQUIRED" });
  assert.deepEqual(journal(), before);
  assert.equal(fs.readFileSync(file, "utf8"), "原稿");
});

test("世界书局部编辑及整表回写保留同书、跨书配图和授权，文字工具不能替换或清空图片", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleId, windowId, app } = f;
  const { pi: _pi, managedEngineering: _engineering, ...services } = app.services;
  const tools = createAdminTools({ ...services, now: () => new Date() });
  const call = (name: string, args: Record<string, unknown>) =>
    tools.find(tool => tool.name === name)!.execute({ roleId, ...args }, context(roleId, windowId));
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "white" } }).png().toBuffer();
  const image = { mediaType: "image/png" as const, data: png.toString("base64") };
  const books = (["local", "display"] as const).map(permission => ({
    id: permission, name: permission, enabled: true, entries: [{
      id: "pier", title: "栈桥", keywords: ["栈桥"], content: "木桥", enabled: true, visibility: "known" as const,
      channels: ["phone" as const], activation: { delayTurns: 1, excludeAny: ["休航"] },
      place: { aliases: ["渡口"], image }, visuals: [{ id: randomUUID(), kind: "place" as const,
        version: "秋", origin: "手绘", permission, current: true, image }],
    }],
  }));
  const { roles } = services;
  roles.putWorldbooks(roleId, 0, books);
  const before = roles.getWorldbookRuntime(roleId);
  const patch = { action: "edit", bookId: "local", entryId: "pier", expectedRevision: 1 };
  for (const changes of [{ visuals: [] }, { visuals: books[0]!.entries[0]!.visuals }, { place: { image } }])
    assert.equal((await call("app_worldbook_patch", { ...patch, changes })).status, "failed");
  const edited = await call("app_worldbook_patch", { ...patch, changes: { content: "石桥" } });
  assert.equal(edited.status, "success");
  const query = await call("app_role_records_query", { kind: "worldbooks" });
  assert.doesNotMatch(JSON.stringify([edited.adaptedResult, query.adaptedResult]), /visuals|imageId|iVBOR/u);
  const current = query.adaptedResult as { books: { name: string }[] };
  current.books[0]!.name = "海滨";
  const save = (items: unknown[]) => call("app_role_worldbooks_set", { expectedRevision: "2", books: items });
  assert.equal((await save(books)).status, "failed");
  assert.equal((await save(current.books)).status, "success");
  const after = roles.getWorldbookRuntime(roleId);
  before.books[0]!.entries[0]!.content = "石桥";
  before.books[0]!.name = "海滨";
  assert.deepEqual(after.books, before.books);
  assert.equal(after.revision, 3);
  const { files } = await captureRoleModuleExport(app.config, roleId, ["worldbooks"], "inspect");
  const exported = [...files].filter(([name]) => name.startsWith("worldbooks/"));
  assert.equal(exported.length, 2);
  for (const [, file] of exported) {
    const entry = parseImportedWorldbook({ data: JSON.parse(file.toString()) }).book!.entries[0]!;
    assert.deepEqual(entry.channels, ["phone"]);
    assert.deepEqual(entry.activation, { delayTurns: 1, excludeAny: ["休航"] });
    assert.deepEqual(entry.visuals![0]!.image, image);
    assert.equal(entry.visuals![0]!.permission, "display");
  }
});
