import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import type { Worldbook } from "../../src/domain/worldbook.js";
import { listen } from "../../src/bootstrap/app.js";
import { createFixture, createFixtureWithModel, deferred, type Fixture, withStorage } from "../fixtures/conversation-fixture.js";

function entry(id: string, keywords: string[], content: string, changes: Partial<Worldbook["entries"][number]> = {}) {
  return { id, title: id, keywords, content, enabled: true, visibility: "known" as const, ...changes };
}

function book(entries: Worldbook["entries"], changes: Partial<Worldbook> = {}): Worldbook {
  return { id: "book", name: "地点设定", enabled: true, entries, ...changes };
}

function send(fixture: Fixture, content: string, channel: "scene" | "phone" = "scene") {
  return fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
}

function answer(text: string): ModelEvent[] {
  return [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
}

function useTool(name: string, callId: string, arguments_: Record<string, unknown>): ModelEvent {
  return { type: "tool_call", name, callId, arguments: arguments_ };
}

function lookup(callId: string, query: string): ModelEvent {
  return useTool("worldbook_lookup", callId, { query });
}

function worldbookResults(request: ModelRequest): Map<string, {
  status: string;
  result: { entries: { entryId: string; revision: number; content: string; title: string; bookId: string }[];
    budgetLimited?: boolean; alreadyAvailable?: boolean };
}> {
  return new Map(request.messages.flatMap((message) =>
    message.role === "tool" && message.toolName === "worldbook_lookup"
      ? [[message.toolCallId, JSON.parse(message.content)]] : [],
  ));
}

function worldbookUsage(fixture: Fixture) {
  return withStorage(fixture, ({ business }) => business.db.prepare(`SELECT entry_id AS entryId, revision, status
    FROM worldbook_usage GROUP BY execution_id, revision, book_id, entry_id, status ORDER BY MIN(rowid)`).all());
}

test("真实执行成功才结算世界书，失败重试和工具续轮不推进，代词续命、预算裁剪与前缀稳定", async () => {
  const fixture = createFixture([
    () => { throw new Error("offline"); },
    [lookup("more","雾港"),{type:"completed",stopReason:"tool_calls"}],
    answer("记下了。"),answer("我在听。"),answer("好。"),
  ]);
  try {
    const {app,roleId} = fixture;
    app.services.roles.putWorldbooks(roleId,0,[book(Array.from({length:8},(_,i) =>
      entry("港"+i,["雾港"],"码头设定"+i,{activation:{stickyTurns:1,cooldownTurns:2}})))]);
    const states = () => withStorage(fixture,({business}) => business.db.prepare(
      "SELECT scope_key AS scope,activated_count AS n,last_injected_turn AS t FROM worldbook_activation_states"
    ).all() as {scope:string;n:number;t:number}[]);
    const input = {submissionId:randomUUID(),sourcePlatform:"nowadays" as const,content:"雾港"};
    app.conversation.submitMessage(roleId,fixture.windowId,input);
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(states(),[]);
    app.conversation.submitMessage(roleId,fixture.windowId,input);
    await app.conversation.waitForIdle(roleId);
    assert.equal(states().length,6);
    assert.ok(states().every(r => r.scope==="direct:"+fixture.windowId && r.n===1 && r.t===1));
    send(fixture,"那里呢");
    await app.conversation.waitForIdle(roleId);
    // 启用 worldbook_lookup 时自动命中（含粘性续命）最多占用 5 条，为显式查阅保留 1 条余量。
    assert.equal(states().filter(r => r.n===2 && r.t===2).length,5);
    send(fixture,"然后呢");
    await app.conversation.waitForIdle(roleId);
    const requests = (fixture.model as import("../fixtures/conversation-fixture.js").ScriptedChatModel).requests;
    assert.match(requests.at(-2)?.turnContext ?? "",/码头设定/);
    assert.doesNotMatch(requests.at(-1)?.turnContext ?? "",/码头设定/);
    assert.equal(requests.at(-1)?.system,requests.at(-2)?.system);
    assert.doesNotMatch(requests.at(-1)?.system ?? "",/码头设定/);
  } finally { await fixture.close(); }
});

test("延迟只推进成功对话，已消费后被来信中断的模型请求不跳过注入轮", {timeout:15_000}, async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const prompts: string[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request): AsyncIterable<ModelEvent> {
      prompts.push(request.turnContext ?? "");
      if (prompts.length === 2) {
        yield {type:"text_delta",text:"我想想。"};
        entered.resolve();
        await release.promise;
      }
      yield* answer("好。");
    },
  });
  try {
    const {app,roleId} = fixture;
    app.services.roles.putWorldbooks(roleId,0,[book([
      entry("店",["雾港"],"凭蓝色船票入场",{activation:{delayTurns:1,cooldownTurns:2}}),
    ])]);
    send(fixture,"雾港");
    await app.conversation.waitForIdle(roleId);
    const state = () => withStorage(fixture,({business}) => business.db.prepare(
      "SELECT delay_until_turn,last_injected_turn,activated_count FROM worldbook_activation_states").get());
    assert.deepEqual(state(),{delay_until_turn:2,last_injected_turn:null,activated_count:0});
    send(fixture,"那里呢");
    await entered.promise;
    send(fixture,"等一下");
    release.resolve();
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(prompts.map(p => p.includes("凭蓝色船票入场")),[false,true,true]);
    assert.deepEqual(state(),{delay_until_turn:null,last_injected_turn:2,activated_count:1});
    send(fixture,"雾港");
    await app.conversation.waitForIdle(roleId);
    assert.doesNotMatch(prompts.at(-1)!,/凭蓝色船票入场/u);
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("worldbook_lookup 由原话别称查回短信所需规则，重复查阅只投递一次", async () => {
  let oldLookupStep = "";
  const fixture = createFixture([
    answer("“我把店名记住了。”"),
    (request) => {
      assert.ok(request.tools.some((tool) => tool.name === "worldbook_lookup"));
      assert.match(request.turnContext ?? "", /桥边红砖铺常识/);
      assert.doesNotMatch(request.turnContext ?? "", /取号规程|作者禁读/u);
      return [useTool("history_lookup", "old-word", { kind: "message", scope: "user_quote", query: "其实名叫" }),
        { type: "completed", stopReason: "tool_calls" }];
    },
    (request) => {
      const original = request.messages.find((message) => message.role === "tool" && message.toolName === "history_lookup");
      assert.ok(original);
      const quote = request.messages.find(m => m.role === "user" && m.content.includes("其实名叫青苔书屋"));
      assert.ok(quote?.source?.messageId && original.content.includes(quote.source.messageId));
      assert.match(original.content, /"alreadyAvailable":true/u);
      assert.equal(request.messages.map(m => m.content).join("\n").split("其实名叫青苔书屋").length, 2);
      return [lookup("book-first", "青苔书屋"), { type: "completed", stopReason: "tool_calls" }];
    },
    (request) => {
      const result = worldbookResults(request).get("book-first");
      assert.deepEqual(result?.result.entries, [{
        revision: 1, bookId: "book", entryId: "rules", title: "青苔书屋取号规程", content: "黄铜铃响两下才取号。",
      }]);
      assert.doesNotMatch(JSON.stringify(request), /作者禁读|已停用条目正文|停用书正文/u);
      return [lookup("book-again", "青苔书屋"), { type: "completed", stopReason: "tool_calls" }];
    },
    (request) => {
      const results = worldbookResults(request);
      assert.equal(results.get("book-again")?.result.alreadyAvailable, true);
      assert.deepEqual(results.get("book-again")?.result.entries, []);
      assert.equal(JSON.stringify(request).match(/黄铜铃响两下才取号/g)?.length, 1);
      return answer("等黄铜铃响两下再取号。");
    },
    () => [useTool("history_lookup", "read-old", { kind: "internal", id: oldLookupStep }),
      { type: "completed", stopReason: "tool_calls" }],
    (request) => {
      const history = request.messages.find((message) => message.role === "tool" && message.toolName === "history_lookup");
      assert.ok(history);
      assert.match(history.content, /"entry":null/u);
      assert.doesNotMatch(JSON.stringify(request), /青苔书屋取号规程|作者禁读/u);
      return answer("这次没有查到可以引用的资料。");
    },
  ]);
  try {
    const { app, roleId } = fixture;
    send(fixture, "桥边那家红砖铺，其实名叫青苔书屋。");
    await app.conversation.waitForIdle(roleId);
    app.services.roles.putWorldbooks(roleId, 0, [
      book([
        entry("initial", ["桥边红砖铺"], "临桥门朝南。", { title: "桥边红砖铺常识" }),
        entry("rules", ["取号表"], "黄铜铃响两下才取号。", { title: "青苔书屋取号规程" }),
        entry("hidden", ["青苔书屋"], "作者禁读", { title: "作者禁读标题", visibility: "author_only" }),
        entry("off", ["青苔书屋"], "已停用条目正文", { enabled: false }),
      ]),
      book([entry("off-book-entry", ["青苔书屋"], "停用书正文")], { id: "off-book", enabled: false }),
    ]);
    send(fixture, "那家桥边红砖铺怎么排号？", "phone");
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(worldbookUsage(fixture), [
      { entryId: "initial", revision: 1, status: "included" },
      { entryId: "rules", revision: 1, status: "included" },
    ]);
    const deliveries = withStorage(fixture, ({ business }) => business.db.prepare(`SELECT
      execution_id AS executionId, model_call_id AS modelCallId
      FROM worldbook_usage WHERE entry_id = 'rules' AND status = 'included' ORDER BY rowid`).all() as
      Array<{ executionId: string; modelCallId: string }>);
    assert.equal(deliveries.length, 2);
    assert.notEqual(deliveries[0]?.modelCallId, deliveries[1]?.modelCallId);
    const { executionId, modelCallId } = deliveries[1]!;
    assert.equal(app.services.roles.getWorldbookUsage(roleId, executionId).length, 2);
    const port = await listen(app.server, 0, "127.0.0.1");
    const usageResponse = await fetch(`http://127.0.0.1:${port}/v1/roles/${roleId}/worldbooks/usage?executionId=${executionId}&modelCallId=${modelCallId}`);
    assert.equal(usageResponse.status, 200);
    const usageBody = await usageResponse.json() as { items: { entryId: string; modelCallId: string }[] };
    assert.ok(usageBody.items.some((item) => item.entryId === "rules" && item.modelCallId === modelCallId));
    oldLookupStep = withStorage(fixture, ({ business }) => {
      const stored = business.db.prepare(`SELECT json_extract(payload_json, '$.internalStepKey') AS step_key,
        json_extract(payload_json, '$.outcome') AS outcome_json
        FROM execution_stream_events WHERE event_type = 'tool_result_saved'
          AND json_extract(payload_json, '$.toolName') = 'worldbook_lookup' LIMIT 1`)
        .get() as { step_key: string; outcome_json: string } | undefined;
      assert.ok(stored);
      assert.doesNotMatch(stored.outcome_json, /青苔书屋|黄铜铃/u);
      return stored.step_key;
    });
    app.services.roles.putWorldbooks(roleId, 1, [
      book([entry("rules", ["青苔书屋"], "作者禁读的新资料", { title: "青苔书屋取号规程", visibility: "author_only" })]),
    ]);
    send(fixture, "查一下上次工具记录。");
    await app.conversation.waitForIdle(roleId);
    assert.equal(worldbookUsage(fixture).length, 2);
    const messages = app.services.messages.list(roleId, fixture.windowId, 0, 30).items;
    assert.equal(messages.filter(({ sender }) => sender === "assistant").at(-1)?.content, "这次没有查到可以引用的资料。");
  } finally {
    await fixture.close();
  }
});

test("worldbook_lookup 与自动匹配跨多个模型请求共享 4,000 字预算", async () => {
  const fixture = createFixture([
    () => [lookup("limit-ask", "青苔书屋"), { type: "completed", stopReason: "tool_calls" }],
    (request) => {
      const result = worldbookResults(request).get("limit-ask");
      assert.equal(result?.result.budgetLimited, true);
      assert.deepEqual(result?.result.entries.map(({ entryId }) => entryId), ["short"]);
      assert.doesNotMatch(JSON.stringify(request), /此项排在预算外/u);
      return answer("看到了短规则。");
    },
  ]);
  try {
    const { app, roleId } = fixture;
    app.services.roles.putWorldbooks(roleId, 0, [book([
      entry("initial-a", ["庄重"], "甲".repeat(1700)),
      entry("initial-b", ["庄重"], "乙".repeat(1700)),
      entry("short", ["青苔书屋"], "早上开门。"),
      entry("long", ["青苔书屋"], "此项排在预算外".repeat(100)),
    ])]);
    send(fixture, "说说庄重的旧店规矩。");
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(worldbookUsage(fixture), [
      { entryId: "initial-a", revision: 1, status: "included" },
      { entryId: "initial-b", revision: 1, status: "included" },
      { entryId: "short", revision: 1, status: "included" },
      { entryId: "long", revision: 1, status: "budget_omitted" },
    ]);
  } finally {
    await fixture.close();
  }
});

test("worldbook_lookup 多次工具回合累计最多六条，单独查询不绕过上限", async () => {
  const fixture = createFixture([
    () => [lookup("first-batch", "一批资料"), { type: "completed", stopReason: "tool_calls" }],
    (request) => {
      assert.equal(worldbookResults(request).get("first-batch")?.result.entries.length, 3);
      return [lookup("one-more", "二批资料"), { type: "completed", stopReason: "tool_calls" }];
    },
    (request) => {
      const second = worldbookResults(request).get("one-more")?.result;
      assert.deepEqual(second?.entries, []);
      assert.equal(second?.budgetLimited, true);
      return answer("六条背景足以回答。");
    },
  ]);
  try {
    const { app, roleId } = fixture;
    app.services.roles.putWorldbooks(roleId, 0, [book([
      ...Array.from({ length: 3 }, (_, i) => entry(`auto-${i}`, ["现场查询"], "受作者维护的已知背景。")),
      ...Array.from({ length: 3 }, (_, i) => entry(`first-${i}`, ["一批资料"], "主动查阅资料。")),
      entry("too-many", ["二批资料"], "已有六条。"),
    ])]);
    send(fixture, "现场查询");
    await app.conversation.waitForIdle(roleId);
    assert.equal(worldbookUsage(fixture).filter((item) => (item as { status: string }).status === "included").length, 6);
    const result = app.services.messages.list(roleId, fixture.windowId, 0, 30).items;
    assert.equal(result.filter(({ sender }) => sender === "assistant").at(-1)?.content, "六条背景足以回答。");
  } finally {
    await fixture.close();
  }
});

test("worldbook_lookup 一轮内权限修订后不会继续投递旧版本", async () => {
  const fixture = createFixture([
    () => {
      const { app, roleId } = fixture;
      app.services.roles.putWorldbooks(roleId, 1, [book([
        entry("removed", ["旧店"], "新作者资料", { title: "新作者标题", visibility: "author_only" }),
      ])]);
      return [lookup("old-revision", "旧店"), { type: "completed", stopReason: "tool_calls" }];
    },
    (request) => {
      assert.equal(worldbookResults(request).get("old-revision")?.status, "failed");
      assert.doesNotMatch(JSON.stringify(request), /旧版规则|新作者标题|新作者资料/u);
      return answer("现场没有额外资料。");
    },
  ]);
  try {
    const { app, roleId } = fixture;
    app.services.roles.putWorldbooks(roleId, 0, [book([
      entry("removed", ["旧店"], "旧版规则", { title: "可读旧标题" }),
    ])]);
    send(fixture, "帮我查一下相关背景。");
    await app.conversation.waitForIdle(roleId);
    assert.deepEqual(worldbookUsage(fixture), []);
    const messages = app.services.messages.list(roleId, fixture.windowId, 0, 30).items;
    assert.equal(messages.filter(({ sender }) => sender === "assistant").at(-1)?.content, "现场没有额外资料。");
  } finally {
    await fixture.close();
  }
});

test("worldbook_lookup 仅在模型实际消费时计入已投递，即使 HTTP 已返回头部", async () => {
  let secondCall: ModelRequest | undefined;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.messages.some((message) => message.role === "tool" && message.toolName === "worldbook_lookup")) {
        secondCall = request;
        request.onAccepted?.();
        throw new Error("离线测试：未得到模型事件");
      }
      yield lookup("not-delivered", "青苔书屋");
      yield { type: "completed", stopReason: "tool_calls" };
    },
  });
  try {
    fixture.app.services.roles.putWorldbooks(fixture.roleId, 0, [
      book([entry("not-delivered", ["青苔书屋"], "此资料尚未被模型消费。")]),
    ]);
    send(fixture, "帮我核对旧店规矩。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(worldbookResults(secondCall!).get("not-delivered")?.result.entries[0]?.entryId, "not-delivered");
    assert.deepEqual(worldbookUsage(fixture), []);
  } finally {
    await fixture.close();
  }
});

test("Gate 6 (P1-04)：首轮自动命中多条且中间触发 history_lookup 关联召回时，显式 worldbook_lookup 预留配额仍不被抢占", async () => {
  const fixture = createFixture([
    answer("记下了老渡口。"),
    () => [useTool("history_lookup", "hist-1", { kind: "message", scope: "user_quote", query: "老渡口" }),
      { type: "completed", stopReason: "tool_calls" }],
    () => [lookup("ticket-check", "车票"), { type: "completed", stopReason: "tool_calls" }],
    (request) => {
      const result = worldbookResults(request).get("ticket-check")?.result;
      assert.equal(result?.entries.length, 1);
      assert.equal(result?.entries[0]?.entryId, "ticket-rule");
      assert.notEqual(result?.budgetLimited, true);
      return answer("站台夜车凭淡蓝车票剪口上车。");
    },
  ]);
  try {
    const { app, roleId } = fixture;
    send(fixture, "上次去过老渡口。");
    await app.conversation.waitForIdle(roleId);
    app.services.roles.putWorldbooks(roleId, 0, [book([
      ...Array.from({ length: 6 }, (_, i) => entry(`bg-${i}`, ["雾港"], `雾港常规背景规则${i}。`)),
      entry("ferry-rule", ["老渡口"], "老渡口只在逢双日开船。"),
      entry("ticket-rule", ["车票"], "夜班车票须在检票口剪角后上车。", { title: "夜班车票规程" }),
    ])]);
    send(fixture, "雾港今晚风很大，我先问问站台情况。");
    await app.conversation.waitForIdle(roleId);
    const included = worldbookUsage(fixture).filter((item) => (item as { status: string }).status === "included");
    assert.equal(included.length, 6);
    assert.ok(included.some((item) => (item as { entryId: string }).entryId === "ticket-rule"));
  } finally {
    await fixture.close();
  }
});

test("阶段二 #5：回指短追问低优先级借扫上一轮同渠道原话命中常规世界书，不越过激活策略与新场次", async () => {
  const fixture = createFixture([
    answer("灰塔车站最近只发夜班车。"),
    answer("夜班车票在二号窗买。"),
    answer("换到明天再说。"),
    answer("另外那个话题我不清楚。"),
  ]);
  try {
    const { app, roleId } = fixture;
    app.services.roles.putWorldbooks(roleId, 0, [book([
      entry("gray-tower", ["灰塔车站"], "灰塔车站只在傍晚后开放二号检票口。"),
      entry("ticket-booth", ["票"], "夜班车票需出示青铜牌换领。"),
      entry("delayed-secret", ["灰塔车站"], "带延迟策略的条目不可被历史回指绕过。", {
        activation: { delayTurns: 2 },
      }),
    ])]);
    send(fixture, "灰塔车站现在开吗？");
    await app.conversation.waitForIdle(roleId);
    send(fixture, "那票呢？");
    await app.conversation.waitForIdle(roleId);
    send(fixture, "第二天，那票呢？");
    await app.conversation.waitForIdle(roleId);
    send(fixture, "今晚吃什么？");
    await app.conversation.waitForIdle(roleId);
    const requests = (fixture.model as import("../fixtures/conversation-fixture.js").ScriptedChatModel).requests;
    // 第 2 轮“那票呢？”同时命中当前原话“票”（优先）与回指上一轮的“灰塔车站”，且不绕过 delayTurns 条目。
    const followUpTurn = requests[1]?.turnContext ?? "";
    assert.match(followUpTurn, /夜班车票需出示青铜牌换领/);
    assert.match(followUpTurn, /灰塔车站只在傍晚后开放二号检票口/);
    assert.doesNotMatch(followUpTurn, /带延迟策略的条目不可被历史回指绕过/);
    // 第 3 轮明确换场（“第二天，那票呢？”）不借用旧一天的“灰塔车站”。
    const laterSceneTurn = requests[2]?.turnContext ?? "";
    assert.match(laterSceneTurn, /夜班车票需出示青铜牌换领/);
    assert.doesNotMatch(laterSceneTurn, /灰塔车站只在傍晚后开放二号检票口/);
    // 第 4 轮新话题不触发回指。
    assert.doesNotMatch(requests[3]?.turnContext ?? "", /灰塔车站|青铜牌/);
  } finally {
    await fixture.close();
  }
});
