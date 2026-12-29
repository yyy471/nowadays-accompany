import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { listen } from "../../src/bootstrap/app.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import { embeddedWorldbook, matchableWorldbookEntries, matchWorldbooks, prepareWorldbooks, worldbookEntryKey, worldbooksSchema, type Worldbook } from "../../src/domain/worldbook.js";
import { type ModelRequest } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocols.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createFixture, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import { captureRoleTransfer, roleTransferTimelineFingerprint, roleTransferWithAncestors,
  resolveRoleTransferBindings, stageRoleTransfer, writeRoleTransferPackage } from "../../src/application/transfer/role-transfer-package.js";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";
import { readWorldbookImage, readWorldbooks } from "../../src/storage/role/worldbook-store.js";

const entry = (id: string, keyword: string, content: string): Worldbook["entries"][number] => ({
  id, title: id, keywords: [keyword], content, enabled: true, visibility: "known",
});
const books: Worldbook[] = [{ id: "port", name: "雾港", enabled: true, entries: [
  entry("boat", "雾港", "摆渡凭青陶牌。"),
  { ...entry("secret", "雾港", "作者的朱砂印。"), visibility: "author_only" },
  { ...entry("closed", "雾港", "已停用的旧船。"), enabled: false },
  entry("recursion", "青陶牌", "条目内容不能递归触发。"),
  entry("gallery", "Art", "英文词边界。"),
] }, { id: "off", name: "停用书", enabled: false, entries: [entry("off", "雾港", "未启用。")] }];

test("世界书中文词元、精确、同名条件与递归深度和防环", () => {
  const entries: Worldbook["entries"] = [
    {...entry("甲","青苔书屋","青陶牌"),activation:{matchMode:"token",requireAll:["城南"],excludeAny:["闭店"],recursion:"bounded"}},
    {...entry("乙","青苔书屋","同名另址"),activation:{requireAll:["城北"]}},
    {...entry("丙","青陶牌","青苔书屋和晚渡船"),activation:{recursion:"bounded"}},
    {...entry("丁","晚渡船","白帆巷"),activation:{recursion:"bounded"}},
    entry("戊","白帆巷","过深"),
    {...entry("己","ＡＲＴ","精确"),activation:{matchMode:"exact"}},
  ];
  const snapshot = {revision:1,books:worldbooksSchema.parse([{...books[0],entries}])};
  const ids = (text:string) => matchWorldbooks(snapshot,[{text}]).map(m => m.entryId);
  assert.deepEqual(ids("我们去城南的青苔书屋吧"),["甲","丙","丁"]);
  assert.deepEqual(ids("城南青苔书屋闭店"),[]);
  assert.deepEqual(ids("城北青苔书屋"),["乙"]);
  assert.deepEqual(ids("art"),["己"]);
  assert.deepEqual(ids("Art Gallery"),[]);
  assert.deepEqual(ids("青苔书屋"),[]);
});

test("激活按真实轮次延迟、粘性、冷却，每次复查权限渠道与排除项，未送达不计数", () => {
  const item: Worldbook["entries"][number] = {...entry("甲","雾港","雾港码头"),
    channels:["scene"],activation:{delayTurns:1,stickyTurns:1,cooldownTurns:2,excludeAny:["避开"]}};
  const snapshot = {revision:3,books:[{...books[0]!,entries:[item]}]};
  const key = worldbookEntryKey({revision:3,bookId:"port",entryId:"甲"});
  const states = new Map();
  const plan = (turn:number,text:string,channel:"scene"|"phone"="scene") =>
    prepareWorldbooks(snapshot,[{text}],{turn,states,channel});
  const consume = (turn:number,text:string) => {
    const p = plan(turn,text);
    for (const [k,s] of p.changes(new Set(p.matches.map(worldbookEntryKey)))) states.set(k,s);
    return p.matches.length;
  };
  assert.equal(consume(1,"雾港"),0);
  assert.equal(consume(1,"雾港"),0);
  assert.equal(plan(2,"那里").changes(new Set()).size,0);
  assert.equal(consume(2,"那里"),1);
  assert.equal(consume(2,"那里"),1);
  assert.equal(states.get(key).activatedCount,1);
  assert.equal(plan(3,"避开").matches.length,0);
  assert.equal(plan(3,"那里","phone").lookup.books[0]?.entries.length,0);
  item.visibility="author_only";
  assert.equal(plan(3,"那里").matches.length,0);
  item.visibility="known";
  assert.equal(consume(3,"那里"),1);
  assert.equal(consume(4,"雾港"),0);
  assert.equal(consume(5,"雾港"),0);
  assert.equal(consume(6,"那里"),1);
  assert.equal(states.get(key).activatedCount,3);
});

test("中文、全角英文及词边界匹配，整条可知内容受实际序列化容量约束", () => {
  const matches = matchWorldbooks({ revision: 3, books }, [{ id: "m1", text: "雾港 cart" }, { id: "m2", text: "ＡＲＴ" }]);
  assert.deepEqual(matches.map(item => [item.entryId, item.messageIds]), [["gallery", ["m2"]], ["boat", ["m1"]]]);
  const request: ModelRequest = { modelName: "local", system: "必要资料", messages: [], tools: [] };
  const protocol = "openai-chat";
  const baseUrl = "http://offline.invalid";
  const input: Parameters<typeof selectAgentContext>[0] = { request, protocol, baseUrl, prompt: { required: request.system, optional: [], worldbook: matches },
    evidenceQuery: "", resuming: false, maxOutputChars: 100 };
  const size = serializeModelRequest(protocol, baseUrl, request).length;
  const tiny = selectAgentContext({ ...input, maxInputChars: size + 100 });
  assert.equal(tiny.system, request.system);
  assert.deepEqual(tiny.worldbookSelection.map(hit => hit.status), ["budget_omitted", "budget_omitted"]);
  const crowded = selectAgentContext({ ...input, prompt: { ...input.prompt, worldbook:
    Array.from({ length: 9 }, (_, i) => ({ ...matches[0]!, content: "慢".repeat(i === 0 ? 1800 : 500), entryId: String(i) })) } });
  assert.ok(crowded.system.length <= request.system.length + 4000);
  assert.ok(crowded.worldbookSelection.some(hit => hit.status === "budget_omitted"));
  const empty = selectAgentContext({ ...input, prompt: { ...input.prompt, worldbook: [] } });
  assert.equal(empty.system, request.system);
});

test("证据状态按实际世界书准入选择，预算不足时保留最近原文", () => {
  const request: ModelRequest = {
    modelName: "offline-chat", system: "", tools: [],
    messages: [
      { role: "user", content: "近一轮用户原文" },
      { role: "assistant", content: "近一轮角色原文" },
      { role: "user", content: "实际规则是什么？", source: { currentUserRequest: true } },
    ],
  };
  const [matched] = matchWorldbooks({ revision: 3, books }, [{ text: "Art" }]);
  assert.ok(matched);
  const base: Parameters<typeof selectAgentContext>[0] = {
    protocol: "openai-chat", baseUrl: "http://offline.invalid", request,
    prompt: {
      required: "规则", stablePrefix: "规则", requiredFooter: "【本轮提醒】按实际情况回答。",
      optional: [], remindWhenWorldbookAbsent: true,
    },
    evidenceQuery: "", resuming: false, maxOutputChars: 100,
  };
  const missed = selectAgentContext(base);
  assert.deepEqual(missed.worldbookSelection, []);
  assert.match(missed.turnContext ?? "", /没有可引用的额外世界设定.*临时编出的回忆.*亲历.*即兴演绎当下/u);
  assert.match(missed.turnContext ?? "", /即兴演绎当下。\n【本轮提醒】/u);
  const available = { ...base, prompt: { ...base.prompt, worldbook: [matched] } };
  const included = selectAgentContext(available);
  assert.equal(included.worldbookSelection[0]?.status, "included");
  assert.match(included.turnContext ?? "", /已知世界设定.*未交代的具体规则/u);
  assert.doesNotMatch(included.turnContext ?? "", /本轮.*额外世界设定/u);

  const closest = { ...available, prompt: { ...available.prompt, worldbook: [{ ...matched, content: "文".repeat(1500) }] } };
  const maxInputChars = serializeModelRequest(base.protocol, base.baseUrl, missed).length + 100;
  const budgetLimited = selectAgentContext({ ...closest, maxInputChars });
  assert.equal(budgetLimited.worldbookSelection[0]?.status, "budget_omitted");
  assert.match(budgetLimited.turnContext ?? "", /本轮.*额外世界设定/u);
  assert.deepEqual(budgetLimited.messages, request.messages);
  assert.ok(budgetLimited.budgetUsed <= budgetLimited.budgetLimit);

  const off = selectAgentContext({ ...base, prompt: { ...base.prompt, remindWhenWorldbookAbsent: false } });
  assert.doesNotMatch(off.turnContext ?? "", /本轮.*额外世界设定/u);
  const noRoom = selectAgentContext({
    ...closest,
    maxInputChars: serializeModelRequest(base.protocol, base.baseUrl, off).length + 100,
  });
  assert.equal(noRoom.worldbookSelection[0]?.status, "budget_omitted");
  assert.doesNotMatch(noRoom.turnContext ?? "", /本轮.*额外世界设定/u);
  assert.deepEqual(noRoom.messages, request.messages);
});

test("正式消息接口只登记模型收到的条目；记忆关联按证据，修订、删除与跨角色读取不改历史", async () => {
  const reply = [{ type: "text_delta" as const, text: "带上牌子吧。" }, { type: "completed" as const, stopReason: "stop" }];
  const fixture = createFixture([reply, reply, () => { throw new Error("offline rejected before acceptance"); }]);
  const { app, roleId, windowId } = fixture;
  try {
    const port = await listen(app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}/v1/roles/${roleId}`;
    const write = (path: string, method: string, body?: unknown) => fetch(base + path, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const put = (expectedRevision: number, value: Worldbook[]) => write("/worldbooks", "PUT", { expectedRevision, books: value });
    const submit = async (content: string) => {
      const result = await write(`/windows/${windowId}/messages`, "POST", { content, submissionId: randomUUID() });
      assert.equal(result.status, 201);
      await app.conversation.waitForIdle(roleId);
      return withStorage(fixture, ({ business }) => (business.db.prepare(
        "SELECT execution_id AS id FROM executions WHERE role_id = ? ORDER BY rowid DESC LIMIT 1",
      ).get(roleId) as { id: string }).id);
    };
    assert.deepEqual(await (await fetch(base + "/worldbooks")).json(), { revision: 0, books: [] });
    // DL-148 方案 A：世界书属于热生效配置，运行中可直接保存，同时保留版本冲突保护。
    assert.equal((await put(99, books)).status, 409);
    const large = Array.from({ length: 4 }, (_, n) => ({ id: "large-" + n, name: "大书", enabled: true,
      entries: Array.from({ length: 64 }, (_, k) => entry("entry-" + k, "大书", "字".repeat(1800))) }));
    assert.ok(Buffer.byteLength(JSON.stringify(large)) > 1024 * 1024);
    const largeResponse = await put(0, large);
    assert.equal(largeResponse.status, 200);
    await largeResponse.arrayBuffer();
    const overflow = Array.from({ length: 7 }, (_, i) => entry("extra-" + i, "雾港", "可知的潮汐。"));
    const book = { ...books[0]!, entries: [...books[0]!.entries, ...overflow] };
    assert.equal((await put(1, [book, book])).status, 400);
    assert.equal((await put(1, [book, books[1]!])).status, 200);
    assert.equal((await put(1, [])).status, 409);
    const executionId = await submit("去雾港。");
    const model = fixture.model as ScriptedChatModel;
    assert.match(model.requests[0]!.turnContext ?? "", /摆渡凭青陶牌/);
    assert.doesNotMatch(model.requests[0]!.turnContext ?? "", /朱砂印|旧船|递归触发|英文词边界|未启用/);
    const usage = app.services.roles.getWorldbookUsage(roleId, executionId);
    assert.deepEqual((await (await fetch(base + "/worldbooks/usage?executionId=" + executionId)).json() as { items: unknown }).items, usage);
    // 启用 worldbook_lookup 工具时在 6 条总上限内为显式查阅预留 1 条，故自动命中最多计入 5 条、其余 3 条预算省略。
    assert.equal(usage.filter(row => row.status === "included").length, 5);
    assert.equal(usage.filter(row => row.status === "budget_omitted").length, 3);
    const second = await submit("今晚吃面。");
    assert.equal(app.services.roles.getWorldbookUsage(roleId, second).length, 0);
    assert.doesNotMatch(model.requests[1]!.turnContext ?? "", /摆渡凭青陶牌|已知世界设定/);
    const refused = await submit("又去雾港。");
    assert.equal(app.services.roles.getWorldbookUsage(roleId, refused).length, 0);
    const eventId = withStorage(fixture, ({ business }) => {
      const store = new MemoryStore(business.db);
      const evidence = store.listEvidence(roleId).find(row => row.sourceId === usage[0]!.messageIds[0]);
      assert.ok(evidence);
      const event = store.createEvent({ roleId, title: "约了摆渡", summary: "谈了计划", subjectiveExperience: "",
        occurredAtStart: evidence.occurredAt, occurredAtEnd: null, experienceDate: evidence.localDate, tags: {},
        evidenceIds: [evidence.evidenceId], currentRound: 0, now: evidence.occurredAt });
      return event.eventId;
    });
    await write("/activity/stop", "POST");
    assert.equal((await put(2, [])).status, 200);
    const detail = app.services.memory.getEvent(roleId, eventId);
    assert.deepEqual(detail.worldbookEntries.map(row => row.entryId).sort(),
      usage.filter(row => row.status === "included").map(row => row.entryId).sort());
    const other = app.services.roles.createRole({ displayName: "另一个角色", definition: { text: "另一段人生" } });
    assert.deepEqual(app.services.roles.getWorldbooks(other.roleId), { revision: 0, books: [] });
    assert.deepEqual(app.services.roles.getWorldbookUsage(other.roleId, executionId), []);
    const pkg = captureRoleTransfer(app.config, roleId);
    assert.equal(pkg.tables.role_worldbooks[0]!.revision, 3);
    assert.equal(pkg.tables.worldbook_usage.length, 8);
    const corrupt = structuredClone(pkg);
    corrupt.tables.worldbook_usage[0]!.execution_id = second;
    const rejected = roleTransferWithAncestors({ ...corrupt,
      timelineFingerprint: roleTransferTimelineFingerprint(corrupt) }, []);
    assert.throws(() => writeRoleTransferPackage(path.join(fixture.root, "broken.json"), rejected), /RELATION_INVALID/);

    // 用户消息可能先被另一执行领取，后由续行送达模型。记忆以命中的消息 ID 留证。
    withStorage(fixture, ({ business }) => business.db.prepare("UPDATE messages SET execution_id = ? WHERE message_id = ?")
      .run(second, usage[0]!.messageIds[0]));
    assert.deepEqual(app.services.memory.getEvent(roleId, eventId).worldbookEntries, detail.worldbookEntries);
    const old = captureRoleTransfer(app.config, other.roleId);
    Reflect.deleteProperty(old.tables, "role_worldbooks");
    Reflect.deleteProperty(old.tables, "worldbook_usage");
    const legacy = roleTransferWithAncestors(old, []);
    assert.equal(roleTransferTimelineFingerprint(legacy), old.timelineFingerprint);
    writeRoleTransferPackage(path.join(fixture.root, "old-v1.json"), legacy);
  } finally { await fixture.close(); }
});

test("旧角色卡内嵌条目在单独维护后可清空，展示人物卡原文时也不泄露作者区", async () => {
  const reply = [{ type: "text_delta" as const, text: "好。" }, { type: "completed" as const, stopReason: "stop" }];
  const fixture = createFixture([reply, reply]);
  const { app, roleId, windowId } = fixture;
  try {
    app.services.activity.requestStop(roleId);
    const payload = { data: { character_book: { name: "旧卡书", entries: [
      { id: 1, keys: ["雾港"], content: "浅读到的公开设定。", visibility: "known" },
      { id: 2, keys: ["雾港"], content: "作者区的隐藏身份。" },
    ] } } };
    const role = app.services.roles.updateDefinition(roleId, { definition: { text: "海边长大。", payload } });
    const imported = app.services.roles.getWorldbooks(roleId);
    assert.equal(imported.revision, role.definitionRevision);
    assert.deepEqual(imported.books[0]!.entries.map(item => item.visibility), ["known", "author_only"]);
    const submit = async () => {
      app.services.activity.resume(roleId);
      app.conversation.submitMessage(roleId, windowId, { content: "展示人物卡原文，雾港怎么样？", submissionId: randomUUID(), sourcePlatform: "nowadays" });
      await app.conversation.waitForIdle(roleId);
      app.services.activity.requestStop(roleId);
    };
    await submit();
    const requests = (fixture.model as ScriptedChatModel).requests;
    assert.match(requests[0]!.turnContext ?? "", /浅读到的公开设定/);
    assert.doesNotMatch(`${requests[0]!.system}\n${requests[0]!.turnContext ?? ""}`, /隐藏身份|character_book/);
    app.services.roles.putWorldbooks(roleId, imported.revision, []);
    await submit();
    assert.doesNotMatch(`${requests[1]!.system}\n${requests[1]!.turnContext ?? ""}`, /浅读到的公开设定|隐藏身份|character_book/);
    assert.deepEqual(app.services.roles.getRole(roleId).definition.payload, payload);
  } finally { await fixture.close(); }
});

test("地点配图单书往返、热保存、历史保留与角色迁移均以角色和内容哈希隔离", async () => {
  const { default: sharp } = await import("sharp");
  const image = async (background: string) => ({ mediaType: "image/png" as const,
    data: (await sharp({ create: { width: 2, height: 2, channels: 3, background } }).png().toBuffer()).toString("base64") });
  const first = await image("blue");
  const second = await image("red");
  const reply = [{ type: "text_delta" as const, text: "我们到灯塔了。" }, { type: "completed" as const, stopReason: "stop" }];
  const fixture = createFixture([reply]);
  const { app, roleId, windowId } = fixture;
  try {
    const port = await listen(app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}/v1`;
    const send = (route: string, method: string, body: unknown) => fetch(base + route, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const save = (expectedRevision: number, books: Worldbook[]) => send(`/roles/${roleId}/worldbooks`, "PUT", { expectedRevision, books });
    const roleImage = (owner: string, id: string) => fetch(`${base}/roles/${owner}/worldbook-images/${id}`);
    const place = { aliases: [" 雾港灯塔 "], category: "indoor", image: first };
    const parsed = await send("/worldbooks/parse", "POST", { data: { format: "nowadays-worldbook", version: 2,
      name: "雾港", entries: [{ ...entry("灯塔", "灯塔", "航标。"), place }] } });
    assert.equal(parsed.status, 200);
    const { book } = await parsed.json() as { book: Worldbook };
    const original = book.entries[0]!;
    assert.deepEqual(original.place, { ...place, aliases: ["雾港灯塔"] });
    assert.equal((await save(0, [book])).status, 200);
    const read = app.services.roles.getWorldbooks(roleId).books[0]!;
    assert.deepEqual(read, book);
    const current = () => app.services.roles.getWorldbookRuntime(roleId).books[0]!.entries[0]!.place!;
    const firstId = current().image!.imageId;
    assert.equal(JSON.stringify(current()).includes(first.data), false);
    const response = await roleImage(roleId, firstId);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await response.arrayBuffer()).toString("base64"), first.data);
    const other = app.services.roles.createRole({ displayName: "对照角色", definition: { text: "独立" } });
    assert.equal((await roleImage(other.roleId, firstId)).status, 404);

    const { place: _ignored, ...textEntry } = original;
    app.services.roles.putWorldbooks(roleId, 1, [{ ...book, entries: [{ ...textEntry, content: "改了正文。" }] }], { preservePlaces: true });
    assert.equal(current().image!.imageId, firstId);
    assert.deepEqual(current().aliases, ["雾港灯塔"]);
    assert.equal((await send(`/roles/${roleId}/windows/${windowId}/messages`, "POST", { content: "去灯塔。", submissionId: randomUUID() })).status, 201);
    await app.conversation.waitForIdle(roleId);
    assert.equal(JSON.stringify((fixture.model as ScriptedChatModel).requests).includes(first.data), false);
    withStorage(fixture, ({ business }) => {
      const assigned = business.db.prepare("UPDATE message_segments SET background_json = ? WHERE ordinal = 0")
        .run(JSON.stringify({ location: "灯塔", subLocation: "入口", category: "indoor", assetId: firstId }));
      assert.ok(assigned.changes > 0);
    });

    const changed = [{ ...book, entries: [{ ...original, place: { ...original.place, image: second } }] }];
    assert.equal((await save(1, changed)).status, 409);
    assert.equal(current().image!.imageId, firstId);
    assert.equal((await save(2, changed)).status, 200);
    const secondId = current().image!.imageId;
    assert.notEqual(firstId, secondId);
    assert.equal((await roleImage(roleId, firstId)).status, 200);
    const broken = [{ ...book, entries: [{ ...original, place: { image: { ...first, data: "iVBORw0KGgo=" } } }] }];
    assert.equal((await save(3, broken)).status, 400);
    assert.equal(current().image!.imageId, secondId);

    const pkg = captureRoleTransfer(app.config, roleId);
    assert.deepEqual(new Set(pkg.tables.worldbook_images.map(row => row.image_id)), new Set([firstId, secondId]));
    const target = rolePaths(path.join(fixture.root, "transferred", "data"), roleId);
    stageRoleTransfer(target, pkg, resolveRoleTransferBindings(app.config, pkg));
    const moved = openBusinessDatabase(target.businessDatabasePath, { create: false });
    try {
      assert.deepEqual(readWorldbookImage(moved.db, roleId, firstId), first);
      assert.deepEqual(readWorldbooks(moved.db, roleId).books, changed);
    } finally { moved.db.close(); }
    const forged = structuredClone(pkg);
    forged.tables.worldbook_images = forged.tables.worldbook_images.filter(row => row.image_id !== firstId);
    const missing = roleTransferWithAncestors({ ...forged, timelineFingerprint: roleTransferTimelineFingerprint(forged) }, []);
    assert.throws(() => writeRoleTransferPackage(path.join(fixture.root, "missing-image.json"), missing), /WORLDBOOK_INVALID/u);
  } finally { await fixture.close(); }
});

test("DL-227 取消单本 64 条上限并支持按角色隔离的独立世界书 JSON 导入", async () => {
  const { parseImportedWorldbook } = await import("../../src/domain/worldbook.js");

  // 1. 取消每本 64 条上限（80 条卡片内嵌书 & 独立导入均不截断在 64）。
  const cardEntries = Array.from({ length: 80 }, (_, index) => ({
    id: index + 1,
    name: `内嵌条目-${index + 1}`,
    keys: [`key_${index}`],
    content: `内嵌内容-${index + 1}`,
  }));
  const cardBook = embeddedWorldbook({ name: "超限卡书", entries: cardEntries });
  assert.equal(cardBook?.entries.length, 80);
  assert.deepEqual(cardBook?.entries.map(item => item.visibility).slice(0, 2), ["author_only", "author_only"]);

  // 2. 酒馆字典格式 JSON：未标知情默认 known、常驻保留，作者停用仍有效、缺词或超 1800 字不截断并记录跳过。
  const stImport = parseImportedWorldbook({
    fileName: "雾港风土记.json",
    data: {
      entries: {
        "10": { uid: 10, key: ["尾声"], comment: "第十条", content: "排序应在第九条之后。", disable: false },
        "0": { uid: 0, key: ["灯塔", "雾港"], comment: "灯塔守则", content: "雾夜亮起两盏绿灯。", disable: false },
        "1": { uid: 1, key: ["暗门"], comment: "关着的条目", content: "原文就是停用的。", disable: true },
        "2": { uid: 2, key: ["警戒"], comment: "常驻规则", content: "常驻条件条目。", constant: true, disable: false },
        "3": { uid: 3, key: [], comment: "无词常驻", content: "没有触发关键词。", constant: true, disable: false },
        "4": { uid: 4, key: ["超长正文"], comment: "超长设定", content: "字".repeat(1805), disable: false },
        "5": {
          uid: 5,
          key: Array.from({ length: 20 }, (_, i) => `k${i}`),
          comment: "过多关键词",
          content: "保留前十六个关键词。",
          disable: false,
        },
      },
    },
  });
  assert.ok(stImport.book);
  assert.equal(stImport.book.name, "雾港风土记");
  assert.equal(stImport.importedCount, 6);
  assert.deepEqual(stImport.book.entries.map(item => item.title), ["灯塔守则", "关着的条目", "常驻规则", "无词常驻", "过多关键词", "第十条"]);
  assert.equal(stImport.book.entries[0]!.visibility, "known");
  assert.equal(stImport.book.entries[0]!.enabled, true);
  assert.equal(stImport.book.entries[1]!.enabled, false);
  assert.equal(stImport.book.entries[2]!.enabled, true);
  assert.equal(stImport.disabledByRuleCount, 0);
  assert.deepEqual(stImport.book.entries[3]!.keywords, []);
  assert.equal(stImport.book.entries[4]!.keywords.length, 16);
  assert.equal(stImport.adjustedDetails.length, 1);
  assert.equal(stImport.skippedDetails.length, 1);
  assert.match(stImport.skippedDetails[0]!.reason, /1805 字，超过 1800 字上限/);

  // 3. 角色卡 JSON 与 Nowadays 导出 JSON（保留显式 author_only），异常文件给出可读拒绝。
  const cardJson = parseImportedWorldbook({
    data: {
      data: {
        name: "夏澄",
        character_book: {
          entries: [
            { keys: ["糖画"], content: "街角摊子。", visibility: "known" },
            { keys: ["秘密"], content: "仅作者知晓。", visibility: "author_only" },
            { keys: ["默认"], content: "主动导入未标默认可知。" },
          ],
        },
      },
    },
  });
  assert.equal(cardJson.book?.name, "夏澄的世界书");
  assert.deepEqual(cardJson.book?.entries.map(item => item.visibility), ["known", "author_only", "known"]);
  assert.throws(() => parseImportedWorldbook({ data: { prompts: [{ name: "preset" }] } }), /WORLDBOOK_IMPORT_UNRECOGNIZED|未识别/);

  // 4. HTTP `/v1/worldbooks/parse` 解析并保存 80 条世界书至角色 A，角色 B 保持完全隔离。
  const fixture = createFixture([]);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const parseRes = await fetch(`http://127.0.0.1:${port}/v1/worldbooks/parse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fileName: "big-lore.json",
        data: { entries: cardEntries },
      }),
    });
    assert.equal(parseRes.status, 200);
    const parsedBody = await parseRes.json() as { book: Worldbook; importedCount: number };
    assert.equal(parsedBody.importedCount, 80);
    assert.equal(parsedBody.book.entries.length, 80);

    const putRes = await fetch(`http://127.0.0.1:${port}/v1/roles/${fixture.roleId}/worldbooks`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 0, books: [parsedBody.book] }),
    });
    assert.equal(putRes.status, 200);
    const readA = await (await fetch(`http://127.0.0.1:${port}/v1/roles/${fixture.roleId}/worldbooks`)).json() as { books: Worldbook[] };
    assert.equal(readA.books[0]!.entries.length, 80);

    const other = fixture.app.services.roles.createRole({ displayName: "隔离对照", definition: { text: "独立" } });
    const readB = await (await fetch(`http://127.0.0.1:${port}/v1/roles/${other.roleId}/worldbooks`)).json() as { books: Worldbook[] };
    assert.deepEqual(readB.books, []);
  } finally { await fixture.close(); }
});

test("P1-6 世界书按来源相关性排序：当前玩家短关键词优先于场景背景长关键词", () => {
  const entries = [
    ...Array.from({ length: 6 }, (_, i) => entry(`背景条目${i}`, `非常长的场景背景关键词${i}`, `背景说明 ${i}`)),
    entry("车票规则", "车票", "去南港的末班车票只在售票窗现金发售。"),
  ];
  const snapshot = { revision: 1, books: [{ id: "b1", name: "测试", enabled: true, entries }] };
  const matches = matchWorldbooks(snapshot, [
    { id: "m1", text: "车票怎么买？", priority: 40 },
    { text: entries.slice(0, 6).map(e => e.keywords[0]).join(" "), priority: 10 },
  ]);
  assert.equal(matches[0]?.title, "车票规则");
});

test("停用嵌入书的常驻条目不能参与匹配", () => {
  const data = { entries: [{ constant: true, name: "雾港", content: "港口", visibility: "known" }] };
  for (const enabled of [false, true]) {
    const book = embeddedWorldbook({ ...data, enabled })!;
    assert.equal(book.enabled, enabled);
    assert.equal([...matchableWorldbookEntries({ revision: 1, books: [book] })].length, Number(enabled));
  }
});
