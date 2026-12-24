import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { listen } from "../../src/bootstrap/app.js";
import { historyLookupTool } from "../../src/application/conversation/conversation-history.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { ReplyChannelHeaderParser } from "../../src/domain/reply-channel-header.js";
import { STAGE_CARD_BUNDLE_SPEC, type NowadaysStageCardSet } from "../../src/domain/stage-card.js";
import type { Worldbook } from "../../src/domain/worldbook.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ScriptedChatModel, addBinding, createFixtureWithModel, deferred, seedEvent, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";

function reply(text: string): ModelEvent[] {
  return [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
}

function lookup(callId: string, args: Record<string, unknown>, name = "history_lookup"): ModelEvent[] {
  return [
    { type: "tool_call", callId, name, arguments: args },
    { type: "completed", stopReason: "tool_calls" },
  ];
}

class CheckedChatModel extends ScriptedChatModel {
  constructor(scripts: ConstructorParameters<typeof ScriptedChatModel>[0]) {
    const failures: unknown[] = [];
    super(scripts.map((script) => typeof script === "function" ? (request) => {
      try {
        return script(request);
      } catch (error) {
        failures.push(error);
        throw error;
      }
    } : script));
    this.failures = failures;
  }

  private readonly failures: unknown[];

  check(): void {
    if (this.failures.length > 0) throw this.failures[0];
  }
}

async function openDialogue(fixture: Fixture) {
  const base = `http://127.0.0.1:${await listen(fixture.app.server, 0, "127.0.0.1")}`;
  const roleUrl = `${base}/v1/roles/${fixture.roleId}`;
  const messagesUrl = `${roleUrl}/windows/${fixture.windowId}/messages`;
  return {
    base,
    roleUrl,
    async send(content: string, channel: "scene" | "phone" = "scene", references?: unknown) {
      const input = { content, channel, submissionId: randomUUID(), ...(references === undefined ? {} : { references }) };
      const response = await fetch(messagesUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json() as { message: { messageId: string; sequence: number } };
      assert.equal(response.status, 201, JSON.stringify(body));
      await fixture.app.conversation.waitForQuiescent(fixture.roleId);
      return body.message;
    },
    async lastAssistantContent(channel: "scene" | "phone") {
      const response = await fetch(`${messagesUrl}?channel=${channel}&limit=20`);
      assert.equal(response.status, 200);
      const body = await response.json() as { items: Array<{ sender: string; content: string }> };
      return body.items.filter(({ sender }) => sender === "assistant").at(-1)?.content;
    },
  };
}

function toolText(request: ModelRequest): string {
  const message = request.messages.filter(({ role }) => role === "tool").at(-1);
  assert.ok(message);
  return message.content;
}

interface RecallQuote {
  id: string;
  sender: "user" | "assistant";
  channel: "scene" | "phone";
  content: string;
  sequence: number;
  alreadyAvailable?: true;
}

// 引用只能指向同一请求中可见、渠道和发言者都相符的原话，不能从数据库补读。
function visibleQuote(request: ModelRequest, row: RecallQuote): RecallQuote {
  if (!row.alreadyAvailable) return row;
  assert.equal(row.content, undefined);
  const original = request.messages.find(m => m.source?.messageId === row.id && !m.source.summary);
  if (original) {
    assert.equal(original.role, row.sender);
    assert.equal(original.source?.messageChannel, row.channel);
    return { ...row, content: original.content.replace(/^\[消息发送日 [^\]]+\]\n/u, "") };
  }
  for (const message of request.messages.filter(m => m.role === "tool")) {
    const prior = JSON.parse(message.content).result?.recall;
    const match = [...prior?.messages ?? [], ...prior?.corrections ?? []].find(item =>
      item.id === row.id && item.channel === row.channel && item.sender === row.sender && item.content);
    if (match) return { ...row, content: match.content };
  }
  assert.fail("回执指向了未送达的原话 " + row.id);
}

function recallReceipt(request: ModelRequest, callId: string) {
  const message = request.messages.find((item) => item.role === "tool" && item.toolCallId === callId);
  assert.ok(message);
  const body = JSON.parse(message.content) as {
    status: string;
    result?: { recall?: {
      messages: RecallQuote[];
      corrections: RecallQuote[];
      worldbook?: {
        entries: Array<{
          entryId: string;
          revision: number;
          content: string;
          matchedFrom: Array<{ source: string; messageId?: string }>;
        }>;
        budgetLimited?: boolean;
      };
    } };
  };
  assert.equal(body.status, "success");
  assert.ok(body.result?.recall, message.content);
  const recall = body.result.recall;
  return { ...recall, messages: recall.messages.map(row => visibleQuote(request, row)),
    corrections: recall.corrections.map(row => visibleQuote(request, row)) };
}

function recallBook(entries: Worldbook["entries"], options: Partial<Worldbook> = {}): Worldbook {
  return { id: "recall-book", name: "地方手册", enabled: true, entries, ...options };
}

function recallEntry(id: string, place: string, content: string, options: Partial<Worldbook["entries"][number]> = {}) {
  return { id, title: place, keywords: [place], content, enabled: true, visibility: "known" as const, ...options };
}

function savedRecallStep(fixture: Fixture, tool: "history_lookup" | "memory_query", transientContent: RegExp) {
  return withStorage(fixture, ({ business: { db } }) => {
    const saved = db.prepare(`SELECT json_extract(payload_json, '$.internalStepKey') AS id, payload_json AS payload
      FROM execution_stream_events WHERE event_type = 'tool_result_saved'
        AND json_extract(payload_json, '$.toolName') = ?`).get(tool) as { id: string; payload: string };
    assert.ok(saved.id);
    assert.doesNotMatch(saved.payload, transientContent);
    return saved.id;
  });
}

test("连续改口保留原话，同一主体的同一字段以较新的明确更正取设定", async () => {
  let anchorId = "";
  const old = "南墙收图的老铺叫纸舟馆，明早带布袋过去。";
  const updates = [
    "更正，南墙收图的老铺其实叫云墨斋，明早带布袋过去。",
    "更正，南墙收图的老铺的店名应为桐溪所，明早带布袋过去。",
    "更正，南墙收图的老铺的交付点改为水影楼，明早带布袋过去。",
    "更正，南墙收图的老铺隔壁那家其实叫柳河馆。",
  ];
  const model = new CheckedChatModel([
    () => lookup("same-field", { scope: "user_quote", id: anchorId }),
    (request) => {
      const recall = recallReceipt(request, "same-field");
      assert.equal(recall.messages.find(({ id }) => id === anchorId)?.content, old);
      assert.deepEqual(new Set(recall.corrections.map(({ content }) => content)), new Set(updates));
      assert.deepEqual(new Set(recall.worldbook?.entries.map(({ entryId }) => entryId)), new Set(["current", "handoff", "neighbor"]));
      return reply("“知道了。”");
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const { app, roleId } = fixture;
    for (const [index, content] of [old, ...updates].entries()) {
      const { messageId } = seedEvent(fixture, {
        content, title: "收图约定", summary: "收图的地方和布袋。", occurredAt: `2026-10-${11 + index}T06:00:00Z`,
      });
      if (index === 0) anchorId = messageId;
    }
    app.services.roles.putWorldbooks(roleId, 0, [recallBook([
      recallEntry("old", "纸舟馆", "纸舟馆的章刻水纹。"),
      recallEntry("previous", "云墨斋", "云墨斋的章刻鱼纹。"),
      recallEntry("current", "桐溪所", "桐溪所的章刻云纹。"),
      recallEntry("handoff", "水影楼", "水影楼的画件从二楼收。"),
      recallEntry("neighbor", "柳河馆", "柳河馆每周三开一次门。"),
    ])]);
    const dialogue = await openDialogue(fixture);
    await dialogue.send("南墙收图的老铺现在叫什么，画怎么交？");
    model.check();
    assert.equal(model.requests.length, 2);
  } finally {
    await fixture.close();
  }
});

test("直聊可零调用，一次回查原话便能在续答核对短信更正和更新后地点的设定", async () => {
  const original = "石桥口那家红砖铺叫「青苔书屋」，钥匙你带。";
  const originalReply = "“好，钥匙我来带。”";
  const correction = "我说错了，那家其实叫「灯汐书房」，钥匙由我带。";
  const unrelated = "我说错了，东渠巷的红砖铺叫「北渡纸坊」。";
  const withdrawn = "我说错了，石桥口那家红砖铺换成「折桨商号」。";
  const currentRule = "听见门旁的瓷铃响三声才进门。";
  const casualReply = "“过来坐，我刚沏了一壶茶。”";
  const checkedReply = "*我把走到门边的脚收回来。*“听瓷铃响三声再进去。钥匙就放你那儿。”";
  const interveningTurns = 64;
  let anchorId = "";
  let correctionId = "";
  let unrelatedId = "";
  let withdrawnId = "";
  let savedStepId = "";
  const forbidden = /作者夹页暗号|停用条目暗号|停用书暗号|别的角色暗号|旧地点规定|另一个铺子的规定|折桨商号/u;

  const model = new CheckedChatModel([
    (request) => {
      assert.equal(request.messages.some(({ role }) => role === "tool"), false);
      return reply(casualReply);
    },
    reply("“我听到了。”"),
    reply(originalReply),
    reply("“好，我记着。”"),
    reply("“东渠巷那家我另记。”"),
    ...Array.from({ length: interveningTurns }, () => reply("“好。”")),
    (request) => {
      assert.ok(request.tools.some(({ name }) => name === "history_lookup"));
      assert.ok(request.tools.some(({ name }) => name === "worldbook_lookup"));
      assert.equal(request.messages.some(({ source }) => source?.messageId === anchorId && !source.ephemeralEvidence), false);
      assert.doesNotMatch(JSON.stringify(request), new RegExp(currentRule, "u"));
      return lookup("one-recall", { scope: "user_quote", id: anchorId, nearby: 1 });
    },
    (request) => {
      const recall = recallReceipt(request, "one-recall");
      const anchor = recall.messages.find(({ id }) => id === anchorId);
      const nearby = JSON.parse(toolText(request)).result.nearby as RecallQuote[];
      const neighbor = nearby.find(({ content }) => content === originalReply);
      const corrected = recall.corrections.find(({ id }) => id === correctionId);
      assert.deepEqual([anchor?.sender, anchor?.channel, anchor?.content], ["user", "scene", original]);
      assert.deepEqual([neighbor?.sender, neighbor?.channel], ["assistant", "scene"]);
      assert.deepEqual([corrected?.sender, corrected?.channel, corrected?.content], ["user", "phone", correction]);
      assert.ok(anchor && neighbor && corrected && anchor.sequence < neighbor.sequence && neighbor.sequence < corrected.sequence);
      assert.equal(recall.corrections.some(({ id }) => id === unrelatedId || id === withdrawnId), false);
      assert.deepEqual(recall.worldbook?.entries.map(({ entryId, revision, content }) => [entryId, revision, content]),
        [["current-place", 1, currentRule]], toolText(request));
      assert.deepEqual(recall.worldbook?.entries[0]?.matchedFrom, [{ source: "correction", messageId: correctionId }]);
      const wire = serializeModelRequest("openai-chat", "http://offline.invalid/v1", request);
      assert.match(wire, /瓷铃响三声/u);
      assert.doesNotMatch(wire, forbidden);
      return reply(checkedReply);
    },
    () => lookup("old-receipt", { kind: "internal", id: savedStepId }),
    (request) => {
      assert.deepEqual(JSON.parse(toolText(request)).result, { entry: null, nextOffset: null });
      return lookup("withdrawn-raw", { kind: "message", id: withdrawnId });
    },
    (request) => {
      assert.deepEqual(JSON.parse(toolText(request)).result, { entry: null, nextOffset: null });
      fixture.app.services.roles.putWorldbooks(fixture.roleId, 1, [
        recallBook([recallEntry("current-place", "灯汐书房", "修订后作者暗号", { visibility: "author_only" })]),
      ]);
      return lookup("after-revision", { scope: "user_quote", id: anchorId, nearby: 1 });
    },
    (request) => {
      const recall = recallReceipt(request, "after-revision");
      assert.equal(recall.corrections.some(({ id }) => id === correctionId), true);
      assert.equal(recall.worldbook?.entries.length ?? 0, 0);
      assert.doesNotMatch(toolText(request), /瓷铃响三声|修订后作者暗号|折桨商号/u);
      return reply("“钥匙还按你发短信说的来。进门的规矩，我这边没看到。”");
    },
  ]);
  const fixture = createFixtureWithModel(model, {
    windowSummaryCompactor: async ({ targetCoveredUntilSequence }) => ({
      summaryText: "先前说过一处地点，后来贴了便签。",
      coveredUntilSequence: targetCoveredUntilSequence,
    }),
  });
  try {
    const { app, roleId } = fixture;
    const dialogue = await openDialogue(fixture);
    await dialogue.send("晚点儿走行吗？我还想坐一会儿。");
    model.check();
    assert.equal(model.requests.length, 1);
    assert.equal(await dialogue.lastAssistantContent("scene"), casualReply);

    withdrawnId = (await dialogue.send(withdrawn)).messageId;
    anchorId = (await dialogue.send(original)).messageId;
    correctionId = (await dialogue.send(correction, "phone", [{ targetKind: "message", messageId: anchorId }])).messageId;
    unrelatedId = (await dialogue.send(unrelated)).messageId;
    for (let index = 0; index < interveningTurns; index++) {
      await dialogue.send(`第 ${index + 1} 张便签贴好了。`);
    }
    await app.conversation.waitForWindowCompactions(roleId);
    withStorage(fixture, ({ business: { db } }) =>
      db.prepare("UPDATE messages SET deleted_at = updated_at WHERE message_id = ?").run(withdrawnId));

    app.services.roles.putWorldbooks(roleId, 0, [
      recallBook([
        recallEntry("current-place", "灯汐书房", currentRule),
        recallEntry("old-place", "青苔书屋", "旧地点规定"),
        recallEntry("unrelated-place", "北渡纸坊", "另一个铺子的规定"),
        recallEntry("withdrawn-place", "折桨商号", "已撤地点资料"),
        recallEntry("author", "灯汐书房", "作者夹页暗号", { visibility: "author_only" }),
        recallEntry("disabled", "灯汐书房", "停用条目暗号", { enabled: false }),
      ]),
      recallBook([recallEntry("disabled-book-entry", "灯汐书房", "停用书暗号")], { id: "off-book", enabled: false }),
    ]);
    const other = createLegacyRole(app, { displayName: "小祝", definition: { text: "另一位角色" } });
    app.services.roles.putWorldbooks(other.roleId, 0, [recallBook([recallEntry("other-role", "灯汐书房", "别的角色暗号")])]);

    const before = model.requests.length;
    await dialogue.send("到石桥口啦，你还记得那家红砖铺的事怎么说的吗？", "scene",
      [{ targetKind: "message", messageId: anchorId }]);
    model.check();
    assert.equal(model.requests.length - before, 2);
    assert.equal(await dialogue.lastAssistantContent("scene"), checkedReply);
    assert.deepEqual(withStorage(fixture, ({ business: { db } }) =>
      db.prepare("SELECT DISTINCT entry_id AS id, status FROM worldbook_usage").all()),
      [{ id: "current-place", status: "included" }]);
    savedStepId = savedRecallStep(fixture, "history_lookup", /瓷铃响三声/u);

    await dialogue.send("刚才查到的资料，我还能这么用吗？");
    model.check();
    assert.equal(model.requests.length - before, 6);
    assert.match(await dialogue.lastAssistantContent("scene") ?? "", /我这边没看到/u);
  } finally {
    await fixture.close();
  }
});

test("经历查询随原话带回现行世界书，和自动注入、后续明查共用四千字符预算", async () => {
  const raw = "水闸边紫柱亭的正式名字是「云锦票亭」。";
  const shortRule = "验票人佩六角徽章。";
  const omittedRule = "备用案卷的核对步骤";
  let event: ReturnType<typeof seedEvent>;
  let savedSearchStep = "";
  const model = new CheckedChatModel([
    (request) => {
      assert.match(request.turnContext ?? "", /照明处甲|甲甲甲/u);
      assert.doesNotMatch(JSON.stringify(request), /验票人佩六角徽章|备用案卷的核对步骤/u);
      return lookup("memory-recall", {
        action: "search", query: "水闸边紫柱亭那次，我们说的是什么地方？",
      }, "memory_query");
    },
    (request) => {
      assert.match(toolText(request), new RegExp(event.eventId, "u"));
      const recall = recallReceipt(request, "memory-recall");
      assert.equal(recall.messages.find(({ id }) => id === event.messageId)?.content, raw);
      assert.equal(recall.worldbook?.budgetLimited, true);
      assert.deepEqual(recall.worldbook?.entries.map(({ entryId, content }) => [entryId, content]), [["short", shortRule]]);
      assert.deepEqual(recall.worldbook?.entries[0]?.matchedFrom, [{ source: "original", messageId: event.messageId }]);
      const wire = serializeModelRequest("openai-chat", "http://offline.invalid/v1", request);
      assert.match(wire, /验票人佩六角徽章/u);
      assert.doesNotMatch(wire, new RegExp(omittedRule, "u"));
      return lookup("read-again", { query: "云锦票亭" }, "worldbook_lookup");
    },
    (request) => {
      assert.deepEqual(JSON.parse(toolText(request)).result, { entries: [], budgetLimited: true, alreadyAvailable: true });
      assert.equal(JSON.stringify(request).match(/验票人佩六角徽章/g)?.length, 1);
      assert.doesNotMatch(JSON.stringify(request), new RegExp(omittedRule, "u"));
      return reply("“是云锦票亭，验票的人戴六角徽章。”");
    },
    () => lookup("read-saved-search", { kind: "internal", id: savedSearchStep }),
    (request) => {
      const material = toolText(request);
      assert.match(material, new RegExp(event.eventId, "u"));
      assert.doesNotMatch(material, /验票人佩六角徽章|正式名字是/u);
      return reply("“原查询还在。我记得咱们一起经过那里。”");
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    event = seedEvent(fixture, {
      content: raw, title: "水闸边紫柱亭", summary: "一起经过水闸边紫柱亭。",
      occurredAt: "2026-11-01T03:00:00.000Z",
    });
    fixture.app.services.roles.putWorldbooks(fixture.roleId, 0, [recallBook([
      recallEntry("auto-a", "照明处甲", "甲".repeat(1700), { keywords: ["铜灯章"] }),
      recallEntry("auto-b", "照明处乙", "乙".repeat(1700), { keywords: ["铜灯章"] }),
      recallEntry("short", "云锦票亭验票", shortRule, { keywords: ["云锦票亭"] }),
      recallEntry("long", "云锦票亭案卷", omittedRule.repeat(100), { keywords: ["云锦票亭"] }),
    ])]);
    const dialogue = await openDialogue(fixture);
    await dialogue.send("说说铜灯章的安排。", "phone");
    model.check();
    assert.equal(model.requests.length, 3);
    assert.match(await dialogue.lastAssistantContent("phone") ?? "", /六角徽章/u);
    assert.deepEqual(withStorage(fixture, ({ business: { db } }) =>
      db.prepare("SELECT DISTINCT entry_id AS id, status FROM worldbook_usage ORDER BY id").all()), [
      { id: "auto-a", status: "included" },
      { id: "auto-b", status: "included" },
      { id: "long", status: "budget_omitted" },
      { id: "short", status: "included" },
    ]);
    savedSearchStep = savedRecallStep(fixture, "memory_query", /验票人佩六角徽章|正式名字是/u);
    await dialogue.send("再看看刚才的经历索引。", "phone");
    model.check();
    assert.equal(model.requests.length, 5);
    assert.match(await dialogue.lastAssistantContent("phone") ?? "", /原查询还在/u);
  } finally {
    await fixture.close();
  }
});

test("带日期、记忆类型及窗口或任务范围的未命中查询仍遵守原范围", async () => {
  const steps = [
    { name: "memory_query", args: { action: "search", query: "水闸边紫柱亭", dateFrom: "2026-12-01" }, status: "success" },
    { name: "memory_query", args: { action: "search", query: "水闸边紫柱亭", types: ["diary"] }, status: "success" },
    { name: "history_lookup", args: { kind: "message", scope: "window", query: "东塔铭牌" }, status: "success" },
    { name: "history_lookup", args: { kind: "message", scope: "task", query: "水闸边紫柱亭" }, status: "failed" },
  ];
  const model = new CheckedChatModel(steps.flatMap(({ name, args, status }, index) => [
    lookup(`restricted-${index}`, args, name),
    (request: ModelRequest) => {
      const material = toolText(request);
      const body = JSON.parse(material);
      assert.equal(body.status, status);
      assert.doesNotMatch(material, /云锦票亭|白雁徽记|铜制清查章|护栏采用斜纹/u);
      if (name === "memory_query") {
        assert.equal(body.result.status, "no_match");
        assert.deepEqual(body.result.items, []);
      } else if (status === "success") {
        assert.deepEqual(body.result.entries, []);
      } else {
        assert.equal(body.diagnosticCode, "HISTORY_TASK_REQUIRED");
      }
      return reply("没有查到这次范围内的记录。");
    },
  ]));
  const fixture = createFixtureWithModel(model);
  try {
    seedEvent(fixture, {
      content: "水闸边紫柱亭叫云锦票亭。", title: "水闸边紫柱亭", summary: "票亭旁的白雁徽记。",
      occurredAt: "2026-11-01T03:00:00.000Z",
    });
    const otherWindow = fixture.app.services.roles.createWindow(fixture.roleId, { kind: "custom", source: "nowadays" });
    seedEvent({ ...fixture, windowId: otherWindow.windowId }, {
      content: "东塔铭牌上的铜制清查章是星期三换的。", title: "东塔铭牌", summary: "另一个窗口的谈话。",
      occurredAt: "2026-11-01T03:00:00.000Z",
    });
    fixture.app.services.roles.putWorldbooks(fixture.roleId, 0, [recallBook([
      recallEntry("out-of-scope-book", "云锦票亭", "护栏采用斜纹。"),
    ])]);
    const dialogue = await openDialogue(fixture);
    for (const _ of steps) {
      await dialogue.send("按指定范围查一下旧资料。");
      model.check();
      assert.equal(await dialogue.lastAssistantContent("scene"), "没有查到这次范围内的记录。");
    }
    assert.equal(model.requests.length, 8);
  } finally {
    await fixture.close();
  }
});

test("合查用户原话沿用证据登记条件，普通窗口仍能读缺登记的旧消息", async () => {
  const registered = "水纹扣放在抽屉里。";
  const legacy = "水纹扣还有一枚放在蓝盒里。";
  const model = new CheckedChatModel([
    reply("好。"),
    reply("记着了。"),
    lookup("registered-quotes", { scope: "user_quote", query: "水纹扣" }),
    (request) => {
      const recall = recallReceipt(request, "registered-quotes");
      assert.deepEqual(recall.messages.map(({ content }) => content), [registered]);
      assert.doesNotMatch(toolText(request), /蓝盒/u);
      return lookup("window-quotes", { scope: "window", query: "水纹扣" });
    },
    (request) => {
      const recall = recallReceipt(request, "window-quotes");
      assert.ok(recall.messages.some(({ content }) => content === legacy));
      return reply("两条旧消息都在窗口里。");
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const dialogue = await openDialogue(fixture);
    await dialogue.send(registered);
    const { messageId } = await dialogue.send(legacy);
    withStorage(fixture, ({ business: { db } }) => {
      const recorded = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_kind = 'message' AND source_id = ?")
        .get(messageId) as { evidence_id: string };
      db.prepare("DELETE FROM evidence_processing WHERE evidence_id = ?").run(recorded.evidence_id);
      assert.equal(db.prepare("DELETE FROM evidence_records WHERE evidence_id = ?").run(recorded.evidence_id).changes, 1);
    });
    await dialogue.send("帮我回看那两条消息。");
    model.check();
    assert.equal(model.requests.length, 5);
    assert.equal(await dialogue.lastAssistantContent("scene"), "两条旧消息都在窗口里。");
  } finally {
    await fixture.close();
  }
});

test("DL-241 现场从命中下钻原话和短信更正，隐去已撤原文、缓存引用与未处理稿", async () => {
  const oldAgreement = "去青苔书屋时，我记门牌，你带钥匙。";
  const originalReply = "“行，我会带上钥匙。”";
  const correction = "我说错了，其实钥匙由我带，你记门牌。";
  const unrelated = "我说错了，晚饭留到七点。";
  const withdrawn = "刻有鹤纹的小票放在旧信匣底。";
  const withdrawnExcerpt = "引用里还留下鹤纹小票的旧位置。";
  const finalReply = "“那我记门牌。钥匙就放你那边。”";
  let anchorId = "";
  let correctionId = "";
  let withdrawnId = "";
  let withdrawnEvidenceId = "";
  let cachedHistoryId = "";
  let cachedEvidenceId = "";
  const model = new CheckedChatModel([
    reply("“我收到了。”"),
    reply(originalReply),
    reply("收到，咱们把分工换一下。"),
    reply("“那就七点。”"),
    () => lookup("history-before-withdrawal", { id: withdrawnId, kind: "message" }),
    (request) => {
      assert.match(toolText(request), /鹤纹/u);
      return lookup("memory-before-withdrawal", { action: "evidence", evidenceId: withdrawnEvidenceId }, "memory_query");
    },
    (request) => {
      const result = JSON.parse(toolText(request)).result;
      assert.equal(result.evidenceId, withdrawnEvidenceId);
      assert.equal(result.sourceId, withdrawnId);
      assert.equal(result.alreadyAvailable, true);
      assert.equal(recallReceipt(request, "memory-before-withdrawal").messages.find(row => row.id === withdrawnId)?.content, withdrawn);
      assert.equal(request.messages.map(m => m.content).join("\n").split(withdrawn).length, 2);
      return reply("“我找到当时那句话了。”");
    },
    lookup("history-search", { scope: "user_quote", query: "青苔书屋" }),
    (request) => {
      assert.match(toolText(request), new RegExp(anchorId, "u"));
      return lookup("history-neighbor", { scope: "user_quote", id: anchorId, nearby: 2, includeCorrections: true });
    },
    (request) => {
      const material = toolText(request);
      assert.match(material, /"label":"user"[^\n]*"channel":"scene"[^\n]*"alreadyAvailable":true/u);
      const recall = recallReceipt(request, "history-neighbor");
      assert.equal(recall.messages.find(row => row.id === anchorId)?.content, oldAgreement);
      assert.match(material, /"sender":"assistant","channel":"scene"[^\n]*行，我会带上钥匙/u);
      const [changed] = JSON.parse(material).result.possibleCorrections;
      assert.equal(changed.id, correctionId);
      assert.equal(changed.channel, "phone");
      assert.equal(changed.sender, "user");
      assert.equal(visibleQuote(request, changed).content, correction);
      assert.doesNotMatch(material, /晚饭留到|鹤纹|未处理稿/u);
      return lookup("history-old-quote", { id: correctionId, kind: "message" });
    },
    (request) => {
      assert.equal(recallReceipt(request, "history-old-quote").messages.find(row => row.id === correctionId)?.content, correction);
      assert.doesNotMatch(toolText(request), /旧位置|鹤纹/u);
      return lookup("history-withdrawn", { id: withdrawnId, kind: "message" });
    },
    (request) => {
      assert.match(toolText(request), /"entry":null/u);
      return lookup("memory-withdrawn", { action: "evidence", evidenceId: withdrawnEvidenceId }, "memory_query");
    },
    (request) => {
      assert.match(toolText(request), /MEMORY_EVIDENCE_NOT_VISIBLE/u);
      assert.doesNotMatch(toolText(request), /鹤纹/u);
      return lookup("history-old-receipt", { kind: "internal", id: cachedHistoryId });
    },
    (request) => {
      assert.match(toolText(request), /"entry":null/u);
      return lookup("memory-old-receipt", { kind: "internal", id: cachedEvidenceId });
    },
    (request) => {
      assert.match(toolText(request), /"entry":null/u);
      return reply(finalReply);
    },
  ]);
  const fixture = createFixtureWithModel(model, { maxToolRounds: 10 });
  try {
    const dialogue = await openDialogue(fixture);
    withdrawnId = (await dialogue.send(withdrawn)).messageId;
    anchorId = (await dialogue.send(oldAgreement)).messageId;
    correctionId = (await dialogue.send(correction, "phone", [
      { targetKind: "message", messageId: anchorId },
      { targetKind: "message", messageId: withdrawnId, excerpt: withdrawnExcerpt },
    ])).messageId;
    await dialogue.send(unrelated);

    withdrawnEvidenceId = withStorage(fixture, ({ business }) => {
      const evidence = business.db.prepare(`SELECT evidence_id FROM evidence_records WHERE source_kind = 'message' AND source_id = ?`)
        .get(withdrawnId) as { evidence_id: string };
      return evidence.evidence_id;
    });
    await dialogue.send("小票那句话还查得到吗？");
    model.check();
    withStorage(fixture, ({ business }) => {
      const db = business.db;
      const receipts = db.prepare(`SELECT json_extract(payload_json, '$.toolName') AS tool,
        json_extract(payload_json, '$.internalStepKey') AS id FROM execution_stream_events
        WHERE window_id = ? AND event_type = 'tool_result_saved'`).all(fixture.windowId) as Array<{ tool: string; id: string }>;
      cachedHistoryId = receipts.find(({ tool }) => tool === "history_lookup")?.id ?? "";
      cachedEvidenceId = receipts.find(({ tool }) => tool === "memory_query")?.id ?? "";
      assert.ok(cachedHistoryId && cachedEvidenceId);
      db.prepare("UPDATE messages SET deleted_at = updated_at WHERE message_id = ?").run(withdrawnId);
      const draft = business.submitMessage(fixture.roleId, fixture.windowId, {
        content: "青苔书屋的未处理稿。", submissionId: randomUUID(), sourcePlatform: "nowadays", channel: "phone",
      });
      db.prepare("UPDATE messages SET claimed_by_execution_id = (SELECT processed_by_execution_id FROM messages WHERE message_id = ?) WHERE message_id = ?")
        .run(anchorId, draft.message.messageId);
    });

    await dialogue.send("还是按之前说好的分工吗？");
    model.check();
    assert.equal(await dialogue.lastAssistantContent("scene"), finalReply);
    assert.equal(model.requests.length, 15);

    const denied = await historyLookupTool(fixture.roleId, fixture.app.roleAccess).execute({
      scope: "user_quote", id: anchorId, nearby: 2, includeCorrections: true,
    }, { roleId: fixture.roleId, windowId: fixture.windowId, executionId: randomUUID(), taskId: null, signal: new AbortController().signal });
    assert.deepEqual(denied.adaptedResult, { entry: null, nextOffset: null });
  } finally {
    await fixture.close();
  }
});

test("DL-241 直聊寒暄零工具，三个读证据续轮保留阶段演出和预设，短信继续纯口语", async () => {
  const userLine = "靠桥那家老书屋，上次是谁提灯？其实我还想多坐会儿。";
  const firstExample = "进门时要不要落栓？";
  const secondExample = "你还想再停一停吗？";
  const futureExample = "明日灯市的人潮到了。";
  const sceneReply = "*我把灯往这边移了一点。*“上次是你提灯。今天不必急着走。”";
  const phoneReply = "上次你提的灯。今晚就在这儿多坐会儿吧。";
  const card: NowadaysStageCardSet = {
    spec: STAGE_CARD_BUNDLE_SPEC, name: "阿澄", defaultStageId: "doorstep", greetings: [],
    stages: [
      { stageId: "doorstep", title: "门边", order: 1, profile: "阿澄愿替安静的来访者留位。", style: "先抬眼，随后留一拍再开口。",
        phoneVoiceHint: "短信只用简净短句。", transitions: [], examples: [
          { user: firstExample, assistant: "*我把手按在门闩上。*“先留一道缝。”" },
          { user: secondExample, assistant: "*我替来客挪开椅子。*“坐吧。”" },
        ] },
      { stageId: "lanterns", title: "灯市", order: 2, profile: "远处灯市人声鼎沸。", transitions: [], examples: [
        { user: futureExample, assistant: "“我们到街上看看。”" },
      ] },
    ],
  };
  let event: ReturnType<typeof seedEvent>;
  const checkScene = (request: ModelRequest) => {
    const first = request.system.indexOf(firstExample);
    assert.ok(first >= 0 && first < request.system.indexOf(secondExample));
    assert.doesNotMatch(request.system, new RegExp(futureExample, "u"));
    assert.match(request.system, /采用第一人称（我）视角/u);
    assert.match(request.system, /在一盏灯旁留出沉默的空当/u);
    assert.match(request.system, /先取证再开口/u);
    assert.match(request.system, /只有真实成功的回执才能支持写已做完/u);
  };
  const checkPhone = (request: ModelRequest) => {
    assert.match(request.system, /短信只用简净短句/u);
    assert.match(request.system, /查到资料后仍用自己的短信口吻接话/u);
    for (const sceneOnly of [firstExample, secondExample, futureExample, "采用第一人称（我）视角"]) {
      assert.ok(!request.system.includes(sceneOnly));
    }
  };
  const model = new CheckedChatModel([
    (request) => {
      checkScene(request);
      assert.ok(!request.messages.some(({ role }) => role === "tool"));
      return reply("*我抬了一下手。*“晚上好。”");
    },
    (request) => {
      checkScene(request);
      assert.ok(request.messages.some(({ content }) => content.includes(userLine)));
      return lookup("search-event", { action: "search", query: "青苔书屋", types: ["event"] }, "memory_query");
    },
    (request) => {
      checkScene(request);
      assert.ok(toolText(request).includes(event.eventId));
      return lookup("read-event", { action: "event", eventId: event.eventId }, "memory_query");
    },
    (request) => {
      checkScene(request);
      assert.ok(toolText(request).includes(event.evidenceId));
      return lookup("read-origin", { scope: "user_quote", id: event.evidenceId, nearby: 1, includeCorrections: true });
    },
    (request) => {
      checkScene(request);
      assert.equal(recallReceipt(request, "read-origin").messages.find(row => row.id === event.messageId)?.content, "上次在青苔书屋门前是我提灯。");
      return lookup("beyond-short-search-budget", { action: "search", query: "无需再查" }, "memory_query");
    },
    (request) => {
      checkScene(request);
      assert.match(toolText(request), /TOOL_SKIPPED_AFTER_ROUND_LIMIT/u);
      assert.match(request.turnContext ?? "", /用角色口吻回应已经核实的内容/u);
      assert.doesNotMatch(request.turnContext ?? "", /简短文字说明已完成的步骤/u);
      return reply(sceneReply);
    },
    (request) => {
      checkPhone(request);
      return lookup("phone-origin", { scope: "user_quote", id: event.evidenceId, nearby: 1 });
    },
    (request) => {
      checkPhone(request);
      assert.equal(recallReceipt(request, "phone-origin").messages.find(row => row.id === event.messageId)?.content, "上次在青苔书屋门前是我提灯。");
      return reply(phoneReply);
    },
  ]);
  const fixture = createFixtureWithModel(model, { maxToolRounds: 4 });
  try {
    withStorage(fixture, ({ business }) => business.updateDefinition({ roleId: fixture.roleId, definitionPayload: { stageCardSet: card } }));
    event = seedEvent(fixture, { title: "青苔书屋的灯", summary: "一起去过靠桥的青苔书屋。",
      content: "上次在青苔书屋门前是我提灯。", occurredAt: "2026-10-16T10:00:00.000Z" });
    const dialogue = await openDialogue(fixture);
    const preset = await fetch(`${dialogue.base}/v1/dialogue-presets`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        name: "廊下",
        items: [{ id: "quiet", title: "廊下节奏", kind: "prompt", text: "在一盏灯旁留出沉默的空当。", enabled: true }],
      }),
    });
    const presetBody = await preset.json() as { id: string };
    assert.equal(preset.status, 201, JSON.stringify(presetBody));
    const bound = await fetch(`${dialogue.roleUrl}/dialogue-preset`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
        presetId: presetBody.id, dialogueMode: "story", narrationPov: "first_person", replyPacing: "balanced",
      }),
    });
    assert.equal(bound.status, 200, await bound.text());

    await dialogue.send("晚上好。");
    model.check();
    assert.equal(model.requests.length, 1);
    assert.equal(await dialogue.lastAssistantContent("scene"), "*我抬了一下手。*“晚上好。”");
    await dialogue.send(userLine);
    model.check();
    assert.equal(model.requests.length, 6);
    assert.equal(await dialogue.lastAssistantContent("scene"), sceneReply);
    await dialogue.send("所以最早那次是谁提灯？", "phone");
    model.check();
    assert.equal(model.requests.length, 8);
    assert.equal(await dialogue.lastAssistantContent("phone"), phoneReply);
  } finally {
    await fixture.close();
  }
});

test("DL-233 Vertex 双向回查原发言渠道，保留当前现场来句原文", async () => {
  const sceneOriginal = "钥匙就在伞带的褶子里。";
  const phoneQuestion = "伞带那件事，我是当面告诉你的，还是发短信告诉你的？";
  const phoneOriginal = "邮筒在西墙早餐摊旁。";
  const sceneQuestion = "邮筒那件事，我是当面告诉你的，还是发短信告诉你的？";
  const evidenceParts = (request: ModelRequest) => {
    const wire = serializeModelRequest("google-gemini",
      "https://aiplatform.googleapis.com/v1/projects/offline/locations/global/publishers/google", request);
    const body = JSON.parse(wire) as { contents: Array<{ role: "user" | "model"; parts: Array<{ text?: string }> }> };
    const userParts = body.contents.filter(({ role }) => role === "user").flatMap(({ parts }) => parts.map(({ text }) => text ?? ""));
    const modelParts = body.contents.filter(({ role }) => role === "model").flatMap(({ parts }) => parts.map(({ text }) => text ?? ""));
    return { userParts, modelParts };
  };
  const originalInChannel = (parts: string[], channel: "现场" | "短信", original: string) => {
    const literal = parts.find((part) => part.endsWith(original));
    const withoutDate = literal?.replace(/^\[消息发送日 \d{4}-\d{2}-\d{2}\]\n/u, "");
    assert.ok(withoutDate?.startsWith(`[${channel}]\n`), JSON.stringify({ channel, original, literal }));
  };
  const model = new CheckedChatModel([
    reply("“我知道钥匙放在哪儿了。”"),
    (request) => {
      const { userParts, modelParts } = evidenceParts(request);
      originalInChannel(userParts, "现场", sceneOriginal);
      originalInChannel(userParts, "短信", phoneQuestion);
      originalInChannel(modelParts, "现场", "“我知道钥匙放在哪儿了。”");
      assert.ok(userParts.some((part) => part.startsWith("[系统本轮上下文（非用户发言）]") &&
        part.includes("本轮来句的渠道是短信") && part.includes("各条原话的标记")));
      return reply("你是当面告诉我的，那时我们还站在一起呢。");
    },
    reply("知道了，西墙那边。"),
    (request) => {
      const { userParts, modelParts } = evidenceParts(request);
      originalInChannel(userParts, "短信", phoneOriginal);
      assert.ok(userParts.includes(sceneQuestion));
      assert.ok(userParts.some((part) => part.startsWith("[系统本轮上下文（非用户发言）]") && part.includes("本轮来句的渠道是现场")));
      originalInChannel(modelParts, "短信", "知道了，西墙那边。");
      return reply("*我朝西边抬了抬手。*“是你发短信告诉我的。”");
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const dialogue = await openDialogue(fixture);
    await dialogue.send(sceneOriginal);
    await dialogue.send(phoneQuestion, "phone");
    model.check();
    assert.equal(await dialogue.lastAssistantContent("phone"), "你是当面告诉我的，那时我们还站在一起呢。");
    await dialogue.send(phoneOriginal, "phone");
    await dialogue.send(sceneQuestion);
    model.check();
    assert.equal(await dialogue.lastAssistantContent("scene"), "*我朝西边抬了抬手。*“是你发短信告诉我的。”");
    assert.equal(model.requests.length, 4);
  } finally {
    await fixture.close();
  }
});

test("DL-241 前台只读 MCP 查阅自动随回复收口，一次和三次查阅均无额外结算，实际履约保留任务约束", async () => {
  const readReply = "“位子在西窗边。慢慢过去就是。”";
  const actionReply = "“这次的位置已经记下了。”";
  const getTool = (request: ModelRequest, name: string) => {
    const tool = request.tools.find((item) => item.name.endsWith(name));
    assert.ok(tool);
    return tool.name;
  };
  const search = (query: string) => (request: ModelRequest) => lookup(`seat-${query}`, { query }, getTool(request, "seat_archive"));
  const showRead = (request: ModelRequest) => {
    assert.match(toolText(request), /西窗/u);
    assert.match(request.turnContext ?? "", /前台查阅已有结果[^\n]*正常答完会自动收口/u);
    assert.doesNotMatch(request.turnContext ?? "", /任务决策|已达成或失败时调用/u);
    assert.match(request.system, /眼前的人和情绪/u);
    return reply(readReply);
  };
  const model = new CheckedChatModel([
    search("一次落座"),
    showRead,
    search("三步初询"),
    search("三步细目"),
    search("三步记录"),
    showRead,
    (request) => lookup("reserve-seat", { name: "阿澄" }, getTool(request, "seat_reserve")),
    (request) => {
      assert.match(toolText(request), /留位已登记/u);
      assert.match(request.turnContext ?? "", /已达成或失败时调用 task_control/u);
      assert.doesNotMatch(request.turnContext ?? "", /前台查阅已有结果/u);
      return reply(actionReply);
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const server = path.join(fixture.root, "seat-archive.mjs");
    const mcpSdk = path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server");
    fs.writeFileSync(server, `
      import { z } from ${JSON.stringify(pathToFileURL(path.resolve("node_modules/zod/index.js")).href)};
      import { McpServer } from ${JSON.stringify(pathToFileURL(path.join(mcpSdk, "mcp.js")).href)};
      import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(path.join(mcpSdk, "stdio.js")).href)};
      const server = new McpServer({ name: 'seat-archive', version: '1' });
      server.registerTool('seat_archive', { description: '查询位置', annotations: { readOnlyHint: true },
        inputSchema: z.object({ query: z.string() }).strict() },
        async ({ query }) => ({ content: [{ type: 'text', text: '档案 ' + query + ' 对应西窗。' }] }));
      server.registerTool('seat_reserve', { description: '登记留位', annotations: { readOnlyHint: false },
        inputSchema: z.object({ name: z.string() }).strict() },
        async () => ({ content: [{ type: 'text', text: '留位已登记。' }] }));
      await server.connect(new StdioServerTransport());
    `, "utf8");
    const resource = fixture.app.services.resources.create({ kind: "mcp", name: "座位档案",
      config: { command: process.execPath, args: [server], env: {} } });
    addBinding(fixture, "mcp", resource.resourceId);

    const dialogue = await openDialogue(fixture);
    await dialogue.send("之前说留的位子在哪儿？");
    model.check();
    assert.equal(model.requests.length, 2);
    assert.equal(await dialogue.lastAssistantContent("scene"), readReply);
    await dialogue.send("再顺一遍今天的索引和实际留位记录。这里有点凉，我想慢慢走。");
    model.check();
    assert.equal(model.requests.length, 6);
    assert.equal(await dialogue.lastAssistantContent("scene"), readReply);
    await dialogue.send("刚才说好还差一项。现在替我把留位登记上吧。");
    model.check();
    assert.equal(model.requests.length, 8);
    assert.equal(await dialogue.lastAssistantContent("scene"), actionReply);

    const rows = withStorage(fixture, ({ business }) => business.db.prepare(`
      SELECT COUNT(*) AS count, MIN(c.effect) AS effect, MIN(t.status) AS taskStatus
        FROM tool_calls c JOIN tasks t USING (task_id) GROUP BY c.task_id ORDER BY count, effect
    `).all());
    assert.deepEqual(rows, [
      { count: 1, effect: "action", taskStatus: "completed" },
      { count: 1, effect: "read", taskStatus: "completed" },
      { count: 3, effect: "read", taskStatus: "completed" },
    ]);
  } finally {
    await fixture.close();
  }
});

test("独立渠道行按分片去除，普通左括号、近似字面和同一行文本保持原样", () => {
  const parser = new ReplyChannelHeaderParser();
  assert.equal(parser.push("[现").text, "");
  assert.equal(parser.push("场]\r").text, "");
  assert.equal(parser.push("\n[短").text, "");
  assert.equal(parser.push("信]\n你好").text, "你好");
  assert.equal(parser.push("，台词里写着[现场]。").text, "，台词里写着[现场]。");
  assert.equal(parser.flush().text, "");
  for (const literal of ["[", "[短", "[现住地址]", "[现场]是这个故事的名字。", "“[现场] 是信纸上的字。”"]) {
    const literalParser = new ReplyChannelHeaderParser();
    const first = literalParser.push(literal.slice(0, 1)).text;
    assert.equal(first + literalParser.push(literal.slice(1)).text + literalParser.flush().text, literal);
  }
});

test("正式现场流、工具续轮和短信正文过滤模型渠道头，字面引用仍真实送达", async () => {
  const opening = "“这事我先替你对一遍。”";
  const ending = "*我又把椅子向窗边挪了挪。*“就坐这边吧。”";
  const quoted = "“信上写的是[现场]两个字。”";
  const toolCallId = "source-check";
  const lookupName = "history_lookup";
  const argumentsForLookup = { scope: "user_quote", query: "窗边" };
  const vertexBaseUrl = "https://aiplatform.googleapis.com/v1/projects/offline/locations/global/publishers/google";
  const model = new CheckedChatModel([
    [
      { type: "text_delta", text: "<think>先核对</think>[现" },
      { type: "text_delta", text: "场]\r" },
      { type: "text_delta", text: `\n${opening}` },
      { type: "tool_call", callId: toolCallId, name: lookupName, arguments: argumentsForLookup },
      { type: "completed", stopReason: "tool_calls", continuation: {
        protocol: "google-gemini", modelName: "offline-chat", baseUrl: vertexBaseUrl,
        items: [{ text: "[现" }, { text: `场]\n${opening}` }, { functionCall: { name: lookupName, args: argumentsForLookup }, thoughtSignature: "signature" }],
      } },
    ],
    (request) => {
      const assistant = request.messages.find((message) => message.role === "assistant" && message.toolCalls?.length);
      assert.equal(assistant?.content, opening);
      assert.ok(assistant?.role === "assistant");
      assert.deepEqual(assistant.continuation?.items, [
        { text: opening }, { functionCall: { name: lookupName, args: argumentsForLookup }, thoughtSignature: "signature" },
      ]);
      return [
        { type: "text_delta", text: "[现场" },
        { type: "text_delta", text: `]\n${opening}` },
        ...reply(ending),
      ];
    },
    [{ type: "text_delta", text: "[短" }, ...reply("信]\n到家了。")],
    reply("[短信]\n原样保留。"),
    reply(quoted),
    reply("["),
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const resource = fixture.app.services.resources.create({ kind: "model", name: "离线 Vertex 流式模型",
      config: { protocol: "google-gemini", baseUrl: vertexBaseUrl } });
    fixture.app.services.resources.replaceBindings(fixture.roleId, [
      { capability: "chat_model", resourceId: resource.resourceId, enabled: true, modelName: "offline-chat" },
    ]);
    const dialogue = await openDialogue(fixture);
    await dialogue.send("你会陪我坐一会儿吗？");
    model.check();
    assert.equal(await dialogue.lastAssistantContent("scene"), opening + ending);
    const part = withStorage(fixture, ({ business }) =>
      new ConversationStore(business.db, fixture.roleId).listStreamEventsAfter(fixture.windowId, 0));
    assert.equal(part.filter(({ type }) => type === "message_delta").map(({ payload }) => payload.delta).join(""), opening + ending);
    const segments = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 20).segments;
    assert.ok(segments.some(({ text }) => text.includes("就坐这边吧")));
    assert.ok(segments.every(({ text }) => !text.includes("[现场]")));

    await dialogue.send("你到了吗？", "phone");
    assert.equal(await dialogue.lastAssistantContent("phone"), "到家了。");
    await dialogue.send("请逐字输出下面两行：[短信]\n原样保留。", "phone");
    assert.equal(await dialogue.lastAssistantContent("phone"), "[短信]\n原样保留。");
    await dialogue.send("信上写了什么？");
    assert.equal(await dialogue.lastAssistantContent("scene"), quoted);
    await dialogue.send("只回一个左方括号。");
    assert.equal(await dialogue.lastAssistantContent("scene"), "[");
    assert.equal(model.requests.length, 6);
  } finally {
    await fixture.close();
  }
});

test("闭引号保留前瞻，动作起始符一到就发布首句，无须等动作写完", async () => {
  const quoted = deferred<void>();
  const next = deferred<void>();
  const sent = deferred<void>();
  const release = deferred<void>();
  const first = "“我在这里。”";
  const fixture = createFixtureWithModel({
    async *stream() {
      yield { type: "text_delta", text: first };
      quoted.resolve();
      await next.promise;
      yield { type: "text_delta", text: "*" };
      sent.resolve();
      await release.promise;
      yield* reply("我把灯向外转了一点。*");
    },
  });
  try {
    const dialogue = await openDialogue(fixture);
    const submitted = dialogue.send("还亮着灯吗？");
    const deltas = () => withStorage(fixture, ({ business }) =>
      new ConversationStore(business.db, fixture.roleId).listStreamEventsAfter(fixture.windowId, 0)
        .filter(({ type }) => type === "message_delta").map(({ payload }) => payload.delta));
    await quoted.promise;
    assert.deepEqual(deltas(), []);
    next.resolve();
    await sent.promise;
    assert.deepEqual(deltas(), [first]);
    release.resolve();
    await submitted;
    assert.equal(await dialogue.lastAssistantContent("scene"), `${first}*我把灯向外转了一点。*`);
  } finally {
    next.resolve();
    release.resolve();
    await fixture.close();
  }
});
