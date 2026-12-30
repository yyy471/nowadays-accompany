import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadAgentTools, rebindTaskTools } from "../../src/application/conversation/agent-tools.js";
import { findAgentEvidence } from "../../src/application/conversation/conversation-history.js";
import { refreshDialogueRecallMessages } from "../../src/application/conversation/dialogue-recall-projection.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { ModelEvent, ModelMessage } from "../../src/domain/model.js";
import { createFixtureWithModel, ScriptedChatModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

async function say(f: Fixture, storyTime: string, content: string, options: {
  quote?: { id: string; text: string }; channel?: "scene" | "phone"; windowId?: string;
} = {}) {
  const { app, roleId } = f;
  const { windowId = f.windowId, channel = "scene", quote } = options;
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, { expectedVersion: version,
    state: { ...state, timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime } } });
  const { message } = app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), content, channel,
    sourcePlatform: "nowadays", ...(quote && { references: [{ targetKind: "message", messageId: quote.id, excerpt: quote.text }] }) });
  await app.conversation.waitForIdle(roleId);
  return { id: message.messageId, text: content };
}

test("关闭场景展示仍按账本核对历史、记忆搜索附带的原话和跨时刻更正", async t => {
  let anchorId = "";
  const query = "铅字字模";
  const model = new ScriptedChatModel([
    reply("先装一行试印。"), reply("那我也拿走那枚缺角的。"), reply("我去调墨。"),
    () => [
      { type: "tool_call", callId: "type", name: "history_lookup", arguments: { scope: "user_quote", query } },
      { type: "tool_call", callId: "press", name: "memory_query", arguments: { action: "search", query } },
      { type: "tool_call", callId: "page", name: "history_lookup", arguments: { id: anchorId, nearby: 3, includeCorrections: true } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    reply("试印一张吧。"),
  ]);
  const f = createFixtureWithModel(model, { batchDelayMs: 1, typingMs: 1 });
  t.after(() => f.close());
  const first = await say(f, "第4天 08:00", "铅字字模放在西侧的盘子里。");
  anchorId = first.id;
  const later = await say(f, "第14天 07:00", "我刚才说错了，铅字字模已经送给旧书摊了。", { quote: first });
  const same = await say(f, "第7天 14:01", "铅字字模今天还要用。");
  await say(f, "第7天 14:01", "还有哪些话要对一下？");
  const request = model.requests.at(-1)!;
  const tools = request.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content).result);
  assert.equal(tools.length, 3);
  const ids = (items: { id: string }[]) => items.map(item => item.id).sort();
  const visible = [first.id, same.id].sort();
  assert.deepEqual(ids(tools[0].entries), visible);
  assert.deepEqual(ids(tools[1].recall.messages), visible);
  assert.deepEqual(tools[2].possibleCorrections, []);
  assert.ok(ids(tools[2].nearby).includes(same.id));
  assert.ok(!JSON.stringify(request.messages).includes(later.id));
  assert.doesNotMatch(JSON.stringify(request.messages), /旧书摊|缺角/);
});

test("续接目录按新时钟重读归档回执，既保留现实和短信，也隔离未定位的原话与引用", async t => {
  const model = new ScriptedChatModel([reply("好，我记下了。"), reply("锁在松木箱。"), reply("工具还在柜子里。"),
    reply("我到车间了。"), reply("听见了。")]);
  const f = createFixtureWithModel(model, { batchDelayMs: 1, typingMs: 1 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const elsewhere = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" }).windowId;
  const unknown = await say(f, "", "陶笛的尾音有点飘。", { windowId: elsewhere });
  const late = await say(f, "第6天 21:30", "陶笛底下藏着蓝宝石。");
  const early = await say(f, "第2天 15:30", "陶笛还缺一只。", { quote: late });
  const phone = await say(f, "第8天", "陶笛清单我用短信发给你。", { channel: "phone" });
  const current = await say(f, "第3天", "咱们再核对一遍。");
  const { executionId, workspaceDir } = withStorage(f, ({ business, paths }) => ({
    executionId: business.db.prepare("SELECT processed_by_execution_id FROM messages WHERE message_id=?")
      .pluck().get(current.id) as string,
    workspaceDir: paths.workspaceDir,
  }));
  const context = { roleId, windowId, executionId, signal: new AbortController().signal, taskId: null };
  const binding = { roleId, memory: app.services.memory, roleAccess: app.roleAccess, audience: directAudience(roleId, windowId, "scene") };
  const base = await loadAgentTools({ ...binding, appRoot: f.root, appStore: app.appStore, workspaceDir });
  t.after(() => base.close());
  const real = base.tools.find(tool => tool.name === "history_lookup")!;
  const call = { name: real.name, callId: "case", arguments: { id: late.id, offset: 2 } };
  const prior = await real.execute(call.arguments, context);
  assert.match(JSON.stringify(prior.adaptedResult), /蓝宝石/);
  const rebound = (storyTime: string) => rebindTaskTools(base, { ...binding, audience: { ...binding.audience, storyTime } }).tools;
  const tools = rebound("第3天");
  const history = tools.find(tool => tool.name === real.name)!;
  const search = { scope: "user_quote", query: "陶笛" };
  const ids = (result: unknown) => (result as { entries: { id: string }[] }).entries.map(m => m.id).sort();
  assert.deepEqual(ids((await real.execute(search, context)).adaptedResult), [unknown.id, early.id, late.id, phone.id].sort());
  assert.deepEqual(ids((await history.execute(search, context)).adaptedResult), [early.id, phone.id].sort());
  const undated = rebound("").find(tool => tool.name === real.name)!;
  assert.deepEqual(ids((await undated.execute(search, context)).adaptedResult), [phone.id]);
  const oldQuote = await history.execute({ id: early.id }, context);
  assert.match(JSON.stringify(oldQuote), /还缺一只/);
  assert.doesNotMatch(JSON.stringify(oldQuote), /蓝宝石/);
  assert.deepEqual((await history.execute({ scope: "spoken", query: "松木箱" }, context)).adaptedResult,
    { entries: [], nextOffset: null });
  const exact = withStorage(f, ({ business }) => findAgentEvidence(business.db,
    { roleId, windowId, taskId: null, scope: "window", storyTime: "第3天" }, late.id, [], false, undefined, false));
  assert.deepEqual(exact, []);

  // 非首页回执没有附加检索标记，也要在出站前重读。跳过和损坏的检查点不应重查或回放存档内容。
  const replay = async (content: string) => {
    const messages: ModelMessage[] = [
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", toolCallId: call.callId, toolName: call.name, content, source: { internalStepKey: `tool:${executionId}:2:0:history_lookup` } },
    ];
    return JSON.parse((await refreshDialogueRecallMessages(messages, tools, context))[1]!.content);
  };
  const receipt = JSON.stringify({ status: prior.status, result: prior.adaptedResult });
  assert.deepEqual((await replay(receipt)).result, { entry: null, nextOffset: null });
  assert.equal((await replay(receipt.slice(0, -3))).result, null);
  const skipped = await replay(JSON.stringify({ status: "failed", diagnosticCode: "TOOL_SKIPPED_AFTER_PAUSE" }));
  assert.equal(skipped.diagnosticCode, "TOOL_SKIPPED_AFTER_PAUSE");
  assert.equal(skipped.status, "failed");
});

test("从历史回查得到的证据编号继续查原件时，只展开当前可见的引文", async t => {
  let subject = "";
  const model = new ScriptedChatModel([
    reply("我看着炉火。"), reply("我等你回来。"), reply("两份都抄好了。"),
    () => [{ type: "tool_call", name: "history_lookup", callId: "paper", arguments: { id: subject, nearby: 1 } },
      { type: "completed", stopReason: "tool_calls" }],
    request => {
      const history = request.messages.find(m => m.role === "tool" && m.toolName === "history_lookup");
      const evidenceId = history && JSON.parse(history.content).result.entry.evidenceId;
      return [{ type: "tool_call", name: "memory_query", callId: "read", arguments: { action: "evidence", evidenceId } },
        { type: "completed", stopReason: "tool_calls" }];
    },
    reply("我把纸摊开。"),
  ]);
  const f = createFixtureWithModel(model, { batchDelayMs: 1, typingMs: 1 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const past = await say(f, "第1天", "先把茶壶烫一遍。");
  const later = await say(f, "第8天", "花茶要留给明晚来的巡察官。");
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, { expectedVersion: version,
    state: { ...state, timeAndScene: { ...state.timeAndScene, storyTime: "第3天" } } });
  subject = app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays",
    content: "把这两条写下来。", references: [past, later].map(({ id, text }) =>
      ({ targetKind: "message" as const, messageId: id, excerpt: text })) }).message.messageId;
  await app.conversation.waitForIdle(roleId);
  await say(f, "第5天", "再读一下纸上的字。");
  const result = withStorage(f, ({ business }) => business.db.prepare(`
    SELECT json_extract(payload_json,'$.outcome.adaptedResult.content') FROM execution_stream_events
     WHERE event_type='tool_result_saved' AND json_extract(payload_json,'$.toolName')='memory_query'
  `).pluck().get() as string);
  assert.match(result, /把这两条写下来/);
  assert.ok(result.includes(past.text));
  assert.ok(!result.includes(later.text) && !result.includes(later.id));
  assert.doesNotMatch(JSON.stringify(model.requests.at(-1)!.messages), /巡察官/);
  assert.equal(withStorage(f, ({ business }) => business.db.prepare(
    "SELECT count(*) FROM message_references WHERE source_message_id=?").pluck().get(subject)), 2);
});
