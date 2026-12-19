import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MemoryQueryService, type MemoryQueryServiceOptions } from "../../src/application/memory/memory-query-service.js";
import type { RoleAccess } from "../../src/application/role/role-access.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { MemoryClaimRecord } from "../../src/domain/memory.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const now = "2026-12-12T08:00:00.000Z";

function setup() {
  const roleId = randomUUID();
  const business = new RoleStore(":memory:");
  const { window } = business.createRoleRecord({
    roleId, displayName: "校对", definitionText: "", definitionPayload: {}, initialState: {},
  });
  const { message } = business.submitMessage(roleId, window.windowId, {
    content: "我只同意校对。", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  registerMessageEvidence(business.db, { roleId, executionId: null, messageIds: [message.messageId] });
  const store = new MemoryStore(business.db);
  const evidenceId = store.listEvidence(roleId)[0]!.evidenceId;
  const access = { withStore: (_id: string, use: (s: { business: RoleStore }) => unknown) => use({ business }) };
  const service = (onEmbed?: (texts: readonly string[]) => void, options: MemoryQueryServiceOptions = {}) => new MemoryQueryService(access as RoleAccess, {
    now: () => new Date(now),
    ...options,
    resolveEmbeddingPort: () => ({
      modelKey: "offline",
      async embed(texts) {
        onEmbed?.(texts);
        return texts.map(() => new Float32Array([1, 0]));
      },
    }),
  });
  const claim = (kind: MemoryClaimRecord["kind"], text: string): MemoryClaimRecord => ({
    kind, text, evidenceId, sourceKind: "message", sourceSender: kind === "commitment" ? "assistant" : "user",
    sourceAt: now, recordedAt: now, learnedAt: now,
  });
  const create = (summary: string, claims: MemoryClaimRecord[] = [], subjectiveExperience = "") => store.createEvent({
    roleId, title: "交接", summary, subjectiveExperience, occurredAtStart: now, occurredAtEnd: null,
    experienceDate: now.slice(0, 10), tags: {}, currentRound: 0, evidenceIds: [evidenceId], now, claims,
  }).eventId;
  return { roleId, windowId: window.windowId, business, store, service, claim, create };
}

test("只有自动召回的入选事件补齐来源、现行摘要、有效更正和承诺", async t => {
  const { roleId, business, service, claim, create } = setup();
  t.after(() => business.close());
  const query = service();
  const eventId = create("用户最后只同意内部校对。", [
    claim("user_quote", "雨停了。".repeat(90) + "那册靛蓝样书可以给你看，但不能外借。"),
    claim("observation", "旧交付地点已经作废。"),
    claim("commitment", "我答应保密，除非用户授权，否则不交给第三人。"),
  ], "想到那天的事。".repeat(64));
  query.correctEvent(roleId, eventId, {
    expectedVersion: 1, patch: {}, supersedeClaimIds: ["v1:1"], claimReplacements: { "v1:1": "改到工作室核对。" },
  }, "user_correction");
  const request = { query: "靛蓝样书" };
  const auto = query.search(roleId, request, { mode: "auto" });
  const excerpt = auto.items[0]!.snippet;
  assert.ok(excerpt.length <= 400);
  assert.match(excerpt, /用户最后只同意内部校对/u);
  assert.match(excerpt, /用户原话.*据用户当时的发言.*靛蓝样书可以给你看，但不能外借。/u);
  assert.match(excerpt, /用户更正.*改到工作室核对/u);
  assert.match(excerpt, /角色承诺.*据角色当时的发言.*除非用户授权，否则不交给第三人/u);
  assert.doesNotMatch(excerpt, /旧交付地点/u);
  assert.deepEqual((await query.searchHybrid(roleId, request, { mode: "auto" })).items, auto.items);
  const semantic = await query.searchHybrid(roleId, { query: "装帧设计" }, { mode: "auto" });
  assert.match(semantic.items[0]!.snippet, /保密/u);
  for (const mode of ["agent", "manual"] as const) {
    const direct = query.search(roleId, request, { mode });
    assert.match(direct.items[0]!.snippet, /靛蓝样书/u);
    assert.doesNotMatch(direct.items[0]!.snippet, /工作室|保密/u);
    assert.deepEqual((await query.searchHybrid(roleId, request, { mode })).items, direct.items);
  }
  assert.equal(business.db.prepare("SELECT count(*) FROM retrieval_results WHERE delivered=1").pluck().get(), 0);
});

test("新增反思不挤掉仍生效的交接更正", async t => {
  const { roleId, business, store, service, claim, create } = setup();
  t.after(() => business.close());
  const query = service();
  const eventId = create("交接约定后来有变。", [
    claim("commitment", "带着档案袋到东门等。"),
    claim("observation", "东门是交接地点。"),
  ], "需要再核对。".repeat(100));
  query.correctEvent(roleId, eventId, {
    expectedVersion: 1, patch: {}, supersedeClaimIds: ["v1:1"], claimReplacements: { "v1:1": "东门交接作废，改在北门。" },
  }, "user_correction");
  store.updateEvent({ roleId, eventId, expectedVersion: 2, patch: {}, addEvidenceIds: [], currentRound: 1,
    now, claims: [claim("reflection", "提前出发更稳妥。")] });
  const request = { query: "档案袋" };
  const text = query.search(roleId, request, { mode: "auto" }).items[0]!.snippet;
  assert.ok(text.length <= 400);
  assert.match(text, /角色承诺.*档案袋到东门等。.*用户更正.*东门交接作废，改在北门。/u);
  assert.doesNotMatch(text, /东门是交接地点/u);
  assert.equal((await query.searchHybrid(roleId, request, { mode: "auto" })).items[0]?.snippet, text);
});

test("精炼后只保留可检索线索，不恢复已撤下或被替换的做法", async t => {
  const { roleId, business, service, store, claim, create } = setup();
  t.after(() => business.close());
  const query = service();
  const practice = (text: string) => ({ ...claim("practice", text), practice: { key: "校订", scope: "样书", outcome: text } });
  const eventId = create("原档案里的长桌不能再出现。", [
    practice("比封面"), claim("interest", "看样书。".repeat(120)), claim("commitment", "私下签收。"),
    claim("observation", "橱柜位置。"),
  ], "担心受潮。");
  store.updateEvent({ roleId, eventId, expectedVersion: 1, patch: {}, addEvidenceIds: [], currentRound: 1,
    now, claims: [practice("比版权页")] });
  store.refineEvent({ roleId, events: [{ eventId, expectedVersion: 2 }], summary: "讨论书籍。", now });
  const read = () => query.search(roleId, { query: "样书", types: ["event"] }, { mode: "auto" }).items[0]!.snippet;
  assert.match(read(), /私下签收/u);
  assert.match(read(), /比版权页/u);
  assert.doesNotMatch(read(), /长桌|橱柜|受潮|比封面/u);
  query.correctEvent(roleId, eventId, {
    expectedVersion: store.getEvent(roleId, eventId).version, patch: {}, supersedeClaimIds: ["v2:0", "v1:2"],
  }, "user_correction");
  assert.doesNotMatch(read(), /长桌|橱柜|受潮|比封面|比版权页|私下签收/u);
});

test("长摘要保留末句反转，文字里的标签不提升为线索，短摘要不重复同一条承诺", t => {
  const { roleId, business, service, claim, create } = setup();
  t.after(() => business.close());
  const query = service();
  create("原计划在春季展出珐琅盒。" + "候选人分别登记。".repeat(80) + "后来物主撤回许可，不能展出。",
    [], "角色承诺（据用户当时的发言） 曾经承诺送出其他物品。");
  const long = query.search(roleId, { query: "珐琅盒" }, { mode: "auto" }).items[0]!.snippet;
  assert.ok(long.length <= 400);
  assert.match(long, /珐琅盒.*后来物主撤回许可，不能展出。/u);
  assert.doesNotMatch(long, /其他物品/u);
  create("只读目录。", [claim("commitment", "只读目录。")]);
  const short = query.search(roleId, { query: "只读目录" }, { mode: "auto" }).items[0]!.snippet;
  assert.match(short, /角色承诺.*只读目录/u);
  assert.equal(short.match(/只读目录/gu)?.length, 1);
});

test("自动召回只换算可核准的来源时刻，索引、正文中的时间和手动查询保持原样", async t => {
  const { roleId, windowId, business, store, service, claim, create } = setup();
  t.after(() => business.close());
  const stamp = "2026-12-11T17:05:00.000Z";
  const value = "天蓝画册保留原始编号 " + stamp;
  const eventId = create("存档安排。", [{ ...claim("user_quote", value), sourceAt: stamp }]);
  const document = store.getSearchDocument(roleId, "event", eventId)!.body;
  const request = { query: "天蓝画册" };
  for (const [timeZone, expected] of [["Asia/Shanghai", "2026-12-12 01:05"], ["America/New_York", "2026-12-11 12:05"]] as const) {
    const query = service(undefined, { timeZone });
    const auto = query.search(roleId, request, { mode: "auto" }).items[0]!;
    assert.ok(auto.snippet.includes("用户原话（本地 " + expected));
    assert.ok(auto.snippet.includes(value));
    assert.ok(auto.snippet.length <= 400);
    assert.deepEqual((await query.searchHybrid(roleId, request, { mode: "auto" })).items[0], auto);
    for (const storyTime of ["", "次日，天将明"]) {
      const audience = { ...directAudience(roleId, windowId, "scene"), storyTime };
      const story = query.search(roleId, request, { mode: "auto", audience }).items[0]!;
      assert.ok(story.snippet.includes("用户原话（" + stamp));
      assert.ok(story.snippet.includes(value));
      assert.deepEqual((await query.searchHybrid(roleId, request, { mode: "auto", audience })).items[0], story);
    }
    for (const mode of ["agent", "manual"] as const) {
      const item = query.search(roleId, request, { mode }).items[0]!;
      assert.ok(item.snippet.includes("用户原话（" + stamp));
    }
  }
  assert.equal(store.getSearchDocument(roleId, "event", eventId)!.body, document);
});

test("旧记录的短时间戳换算后重新按展示长度选取，只有日期的来源不补造本地钟点", async t => {
  const { roleId, business, store, service, claim, create } = setup();
  t.after(() => business.close());
  const query = service(undefined, { timeZone: "Asia/Shanghai" });
  const letters = Array.from("甲乙丙丁戊己庚辛壬癸午");
  const id = create("短。", letters.map((text, i) =>
    ({ ...claim("user_quote", text), sourceAt: "2026-12-31T18:" + (10 + i) + "Z" })));
  assert.ok(store.getSearchDocument(roleId, "event", id)!.body.length <= 400);
  const request = { query: "午" };
  const item = query.search(roleId, request, { mode: "auto" }).items[0]!;
  assert.equal(item.id, id);
  assert.ok(item.snippet.length <= 400);
  assert.match(item.snippet, /本地 2027-01-01 02:20[^）]*） 午/u);
  assert.deepEqual((await query.searchHybrid(roleId, request, { mode: "auto" })).items[0], item);
  create("日期。", [{ ...claim("user_quote", "薄荷绿"), sourceAt: "2026-12-31" }]);
  const day = query.search(roleId, { query: "薄荷绿" }, { mode: "auto" }).items[0]!;
  assert.ok(day.snippet.includes("用户原话（2026-12-31"));
  assert.ok(!day.snippet.includes("本地"));
});

test("向量请求途中撤回的文字不从旧候选泄漏，简短的有效内容只出现一次", async t => {
  const { roleId, business, store, service, claim, create } = setup();
  t.after(() => business.close());
  const eventId = create("只看目录。", [claim("commitment", "带来正本。")]);
  const archived = create("之前正本放在书柜。");
  const sent: string[] = [];
  const query = service(texts => {
    sent.push(...texts);
    if (sent.length !== 1) return;
    query.correctEvent(roleId, eventId, { expectedVersion: 1, patch: {}, supersedeClaimIds: ["v1:0"] });
    store.refineEvent({ roleId, events: [{ eventId: archived, expectedVersion: 1 }], summary: "整理旧书。", now });
  });
  const result = await query.searchHybrid(roleId, { query: "正本" }, { mode: "auto" });
  assert.deepEqual(sent, ["正本"], "查询后撤下的文档不能再送去补算");
  assert.doesNotMatch(JSON.stringify(result.items), /正本/u);
  assert.equal(query.search(roleId, { query: "目录" }, { mode: "auto" }).items[0]!.snippet, "只看目录。");
});

for (const onlineBackfillMaxBatches of [2, 0]) {
  test(`${onlineBackfillMaxBatches ? "在线" : "后台"}向量补算逐批复查，跳过变更项且保留同批有效项`, async t => {
    const { roleId, business, service, claim, create } = setup();
    const events = ["甲", "乙", "丙", "丁"].map(name => ({
      name, id: create(name, [claim("observation", name + "的原稿")]),
    }));
    const sent: string[][] = [];
    let changed = "";
    const query = service(texts => {
      sent.push([...texts]);
      if (sent.length !== 2) return;
      const other = events.find(e => !texts.some(text => text.includes(e.name)))!;
      changed = other.name;
      query.correctEvent(roleId, other.id, {
        expectedVersion: 1, patch: {}, supersedeClaimIds: ["v1:0"], claimReplacements: { "v1:0": "已撤换" },
      }, "user_correction");
    }, { embeddingBatchSize: 2, onlineBackfillMaxBatches });
    t.after(async () => { await query.close(); business.close(); });
    const result = await query.searchHybrid(roleId, { query: "原稿" }, { mode: "auto" });
    assert.equal(query.isBackfilling(roleId), onlineBackfillMaxBatches === 0);
    if (query.isBackfilling(roleId)) await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(query.isBackfilling(roleId), false);
    assert.ok(changed);
    assert.deepEqual(sent.map(batch => batch.length), [1, 2, 1]);
    assert.ok(!sent.flat().some(text => text.includes(changed + "的原稿")));
    if (onlineBackfillMaxBatches) assert.ok(!result.items.some(item => item.snippet.includes(changed + "的原稿")));
    assert.equal(business.db.prepare("SELECT count(*) FROM memory_search_embeddings").pluck().get(), 3);
  });
}
