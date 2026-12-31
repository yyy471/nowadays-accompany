import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { messageBlock, projectRecallEvidence } from "../../src/application/conversation/roleplay/context/prompt-budget.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { messageSource, PromptSources } from "../../src/domain/prompt-budget.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const lookup = (id: string, scope = "window"): ModelEvent[] => [
  { type: "tool_call", name: "history_lookup", callId: "read", arguments: { id, scope } },
  { type: "completed", stopReason: "tool_calls" },
];
const options = { now: () => new Date("2026-11-12T02:00:00Z"), autonomyReflection: { enabled: false } };
const incoming = (content: string) => ({ content, sourcePlatform: "nowadays" as const, channel: "scene" as const, submissionId: randomUUID() });
function receipt(request: ModelRequest) {
  const tool = request.messages.find(m => m.role === "tool" && m.toolName === "history_lookup");
  assert.ok(tool);
  return JSON.parse(tool.content).result;
}
const wire = (request: ModelRequest) => serializeModelRequest("openai-chat", "https://offline.invalid/v1", request);

test("单查三轮前的一条普通来信保留同轮补充和原答，正文各出现一次", async t => {
  const first = "小剧场门口有座石狮。", extra = "西门还有两棵桂树。", answer = "我认得那扇绿窗。";
  let anchor = "";
  const model = new ScriptedChatModel([reply(answer), reply("我闻见了。"), reply("开小火。"),
    reply("还早呢。"), () => lookup(anchor), reply("找到了。")]);
  const f = createFixtureWithModel(model, options);
  t.after(() => f.close());
  const { app: { conversation: c }, roleId, windowId } = f;
  const typing = (value: boolean) => c.updateInputState({ roleId, windowId, clientId: "batch", typing: value });
  typing(true);
  anchor = c.submitMessage(roleId, windowId, incoming(first)).message.messageId;
  c.submitMessage(roleId, windowId, incoming(extra));
  typing(false);
  await c.waitForIdle(roleId);
  for (const content of ["厨房里一股香气。", "锅底烫手。", "已经九点半了。", "翻一下前面的消息。"]) {
    c.submitMessage(roleId, windowId, incoming(content));
    await c.waitForIdle(roleId);
  }
  assert.equal(model.requests.length, 6);
  const request = model.requests.at(-1)!;
  const result = receipt(request);
  assert.equal(result.entry.id, anchor);
  assert.deepEqual(result.recall.messages.map((m: { id: string }) => m.id), [anchor]);
  const body = wire(request);
  for (const text of [first, extra, answer]) assert.equal(body.split(text).length - 1, 1, text);
  assert.ok(request.messages.some(m => m.role === "assistant" && m.content.endsWith(answer)));
});

test("跨窗查一条带附件和引用的原话，正文、引用及附件编号均只投递一次", async t => {
  let anchor = "";
  let clock = options.now().getTime();
  const model = new ScriptedChatModel([reply("等我拿夹子。"), reply("好。"), () => lookup(anchor, "user_quote"), reply("看到了。")]);
  const f = createFixtureWithModel(model, { ...options, now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const [file] = await app.services.attachments.upload(roleId, [{ fileName: "校样.md", data: Buffer.from("夹页。") }]);
  const c = app.conversation;
  const previously = c.submitMessage(roleId, windowId, incoming("蓝印的那张在最上头。")).message.messageId;
  await c.waitForIdle(roleId);
  const text = "请看这张新印的单页。";
  anchor = c.submitMessage(roleId, windowId, { ...incoming(text), attachmentIds: [file!.attachmentId],
    references: [{ targetKind: "message", messageId: previously }] }).message.messageId;
  await c.waitForIdle(roleId);
  const other = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" });
  clock += 60_000;
  c.submitMessage(roleId, other.windowId, incoming("帮我翻一下那条来信。"));
  await c.waitForIdle(roleId);
  const request = model.requests.at(-1)!;
  const result = receipt(request);
  assert.equal(result.entry.id, anchor);
  assert.equal(result.recall.messages[0].id, anchor);
  assert.equal(result.recall.messages[0].sender, "user");
  assert.ok(result.entry.content.includes(file!.attachmentId));
  assert.ok(result.entry.content.includes(previously));
  const body = wire(request);
  for (const part of [text, file!.attachmentId, previously]) assert.equal(body.split(part).length - 1, 1, part);
});

test("合查短正文不会覆盖同源的主回查分页，页片不认领未送达的余文", () => {
  const sources = new PromptSources();
  const text = "手写稿的序。", id = "page-source";
  const row = { id, content: text, offset: 0, nextOffset: null, evidenceId: null, windowId: "press",
    sequence: 1, sender: "user" as const, channel: "scene" as const, occurredAt: options.now().toISOString(),
    status: "received", match: "id" as const };
  const entry = { kind: "message", id, content: text + "\n[附件 1：序言", offset: 0 };
  const first = projectRecallEvidence(sources, { entry, nextOffset: entry.content.length }, { messages: [row], corrections: [] });
  first.commit();
  assert.ok(JSON.stringify(first.result).includes("序言"));
  assert.equal(sources.has(messageSource(id)), false);
  const next = { ...entry, offset: entry.content.length, content: ".md，attachmentId=folio]" };
  const second = projectRecallEvidence(sources, { entry: next, nextOffset: null }, { messages: [], corrections: [] });
  assert.deepEqual(second.result.entry, next);
  second.commit();
  assert.equal(sources.has(messageSource(id)), false);
});

test("同轮两条同文原话各有来源，只有两条都送达后才整组去重", () => {
  const block = messageBlock({ index: 4, active: false, required: false, messages: [
    { role: "user", content: "向南走。", source: { messageId: "u", windowSequenceKey: "w:3", interactionKey: "share" } },
    { role: "assistant", content: "向南走。", source: { messageId: "a", windowSequenceKey: "w:4", interactionKey: "share" } },
  ] });
  const sources = new PromptSources();
  sources.retain({ sourceKey: messageSource("u") });
  assert.equal(sources.duplicate(block), false);
  sources.retain({ sourceKey: messageSource("a") });
  assert.equal(sources.duplicate(block), true);
});

test("前一份回执只有正文，再查完整消息时仍返回追加的引用且偏移可复核", () => {
  const sources = new PromptSources();
  const empty = { messages: [], corrections: [] };
  const plain = { kind: "message", id: "ticket", content: "两张连座。" };
  projectRecallEvidence(sources, { entry: plain }, empty).commit();
  const entry = { ...plain, content: plain.content + "\n[引用 1：消息 guest]" };
  const next = projectRecallEvidence(sources, { entry }, empty);
  assert.deepEqual(next.result.entry, { ...entry, content: "\n[引用 1：消息 guest]", offset: plain.content.length });
  next.commit();
  assert.deepEqual(projectRecallEvidence(sources, { entry }, empty).result.entry,
    { kind: "message", id: "ticket", alreadyAvailable: true });
});
