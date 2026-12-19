import assert from "node:assert/strict";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { historyTimeProjection } from "../../src/application/conversation/roleplay/context/history-time.js";
import type { SummaryEvidenceItem } from "../../src/domain/memory.js";
import type { ModelMessage, ModelProtocol } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { createLocalClockFormatter } from "../../src/storage/memory/evidence.js";

const original = "2026-12-14T18:38:41.127Z";
const text = "原文中的时间不变 " + JSON.stringify({ occurredAt: original });
const entry = { kind: "message", id: "a", channel: "phone", occurredAt: original, content: text, offset: 8 };
const neighbor = { id: "b", channel: "scene", sender: "user", occurredAt: original, alreadyAvailable: true };
const result = {
  entry, entries: [entry], nearby: [neighbor], possibleCorrections: [neighbor], nextOffset: 15,
  recall: { messages: [neighbor], corrections: [neighbor], groupTurns: [neighbor] },
};
const asTool = (toolName = "history_lookup", data: unknown = result, status = "success") => ({
  role: "tool" as const, toolCallId: "q", toolName, content: JSON.stringify({ status, result: data }),
  source: { internalStepKey: "tool:run:1" },
});

test("回查的同一条消息按本轮时区送达，合查与本体一致，原始证据和分页不受影响", () => {
  const baseUrl = "https://offline.invalid/v1";
  const protocols: ModelProtocol[] = ["openai-chat", "openai-responses", "google-gemini", "anthropic-messages"];
  const tool = asTool();
  const messages: ModelMessage[] = [
    { role: "user", content: "那条短信是本地几点？", source: { currentUserRequest: true } },
    { role: "assistant", content: "", toolCalls: [{ callId: "q", name: tool.toolName, arguments: { id: "a" } }] },
    tool,
  ];
  for (const protocol of protocols) {
    const run = (story: boolean) => selectAgentContext({
      prompt: { required: "人物", stablePrefix: "人物", optional: [],
        ...(story ? {} : { dialogueClock: { today: "2026-12-16", timeZone: "Asia/Kathmandu" } }) },
      protocol, baseUrl, resuming: false, evidenceQuery: "短信", maxInputChars: 32_000, maxOutputChars: 100,
      request: { system: "", modelName: "offline", messages, tools: [] },
    });
    const projected = run(false);
    const data = JSON.parse(projected.messages.at(-1)!.content).result;
    const stamp = "2026-12-15T00:23:41.127+05:45";
    for (const row of [data.entry, ...data.entries, ...data.nearby, ...data.possibleCorrections,
      ...data.recall.messages, ...data.recall.corrections]) {
      assert.equal(row.occurredAt, stamp);
      assert.equal(Date.parse(row.occurredAt), Date.parse(original));
    }
    assert.deepEqual(data.recall.groupTurns, result.recall.groupTurns);
    assert.deepEqual(data.entry, { ...entry, occurredAt: stamp });
    assert.equal(data.nextOffset, 15);
    assert.ok(serializeModelRequest(protocol, baseUrl, projected).includes(stamp));
    assert.equal(run(true).messages.at(-1)!.content, tool.content);
    assert.deepEqual(tool, asTool());
  }
});

test("只投影成功的完整历史消息，记忆查询只动消息证据和合查原话，不解释工具或用户内容", () => {
  const project = historyTimeProjection(createLocalClockFormatter("America/New_York"));
  const wrongKind = { ...entry, kind: "internal" };
  for (const message of [
    asTool("external"), asTool("history_lookup", result, "failed"),
    { ...asTool(), content: "截断的 JSON {" }, { ...asTool(), source: { summary: true } },
    asTool("history_lookup", { entries: [wrongKind, { ...entry, channel: "autonomy" },
      { ...entry, occurredAt: "坏时间" }, { ...entry, occurredAt: "2026-05-02" }, null] }),
    { role: "user" as const, content: asTool().content },
  ]) assert.equal(project(message), message);
  const memory = asTool("memory_query");
  const data = JSON.parse(project(memory).content).result;
  assert.deepEqual(data.entry, entry);
  assert.equal(data.recall.corrections[0].occurredAt, "2026-12-14T13:38:41.127-05:00");
  const fold = ["2026-11-01T05:36:00Z", "2026-11-01T06:36:00Z"];
  const historical = { ...asTool("history_lookup", { entries: fold.map(occurredAt => ({ ...entry, occurredAt })) }),
    source: { historical: true } };
  const stamps = JSON.parse(project(historical).content).result.entries.map((row: typeof entry) => row.occurredAt);
  assert.deepEqual(stamps, ["2026-11-01T01:36:00-04:00", "2026-11-01T01:36:00-05:00"]);
  assert.equal(project(project(historical)).content, project(historical).content);
});

test("记忆证据、逐条摘要证据和补充原话的时间一致，保留非消息证据与检索日期", () => {
  const project = historyTimeProjection(createLocalClockFormatter("Asia/Shanghai"));
  const item = {
    evidenceId: "ev", sourceKind: "message", sender: "user", occurredAt: original, content: text,
    sequence: 3, roleSequence: 8, windowId: "win",
  } satisfies SummaryEvidenceItem;
  const evidence = { ...item, sourceId: "b", localDate: "2026-12-15" };
  const other = { ...item, sourceKind: "group_turn" };
  const projected = { ...item, occurredAt: "2026-12-15T02:38:41.127+08:00" };
  const render = (payload: unknown) => JSON.parse(project(asTool("memory_query", payload)).content).result;
  const single = render({ action: "evidence", ...evidence, recall: result.recall });
  assert.equal(single.occurredAt, single.recall.messages[0].occurredAt);
  assert.equal(single.occurredAt, projected.occurredAt);
  assert.equal(single.localDate, evidence.localDate);
  assert.deepEqual(render({ action: "summary_evidence", items: [other, item] }).items, [other, projected]);
  assert.deepEqual(render({ action: "search", items: [evidence] }).items, [evidence]);
});

test("压缩后补入的原话单列回查时刻，不冒充新来句或改变近期历史与本轮的时间", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "早。", source: {
      messageId: "today", messageChannel: "scene", sentAt: "2026-12-15T01:45:00.000Z" } },
    { role: "assistant", content: "早安。", source: {
      messageId: "greeting", messageChannel: "scene", sentAt: "2026-12-15T01:46:00.000Z" } },
    { role: "user", content: "先别动。", source: {
      messageId: "before", messageChannel: "scene", ephemeralEvidence: true, sentAt: "2026-12-14T05:30:00.000Z" } },
    { role: "assistant", content: "已经收好。", source: {
      messageId: "reply", messageChannel: "phone", ephemeralEvidence: true, sentAt: "2026-12-15T00:18:00.000Z" } },
    { role: "user", content: "我后来怎么说的？", source: { currentUserRequest: true, messageChannel: "scene" } },
  ];
  const baseUrl = "https://offline.invalid/v1";
  const protocols: ModelProtocol[] = ["openai-chat", "openai-responses", "google-gemini", "anthropic-messages"];
  for (const protocol of protocols) {
    const run = (items: ModelMessage[]) => selectAgentContext({
      prompt: { required: "人物", stablePrefix: "人物", optional: [],
        dialogueClock: { today: "2026-12-15", timeZone: "Asia/Shanghai" } },
      protocol, baseUrl, resuming: false, evidenceQuery: "先别动 收好", maxInputChars: 32_000, maxOutputChars: 100,
      request: { system: "", modelName: "offline", messages: items, tools: [] },
    });
    const projected = run(messages);
    assert.deepEqual(projected.messages.filter(m => !m.source?.ephemeralEvidence),
      run(messages.filter(m => !m.source?.ephemeralEvidence)).messages);
    const wire = serializeModelRequest(protocol, baseUrl, projected);
    for (const line of ["[回查旧消息 2026-12-14 13:30]\n[现场]\n先别动。",
      "[回查旧消息 2026-12-15 08:18]\n[短信]\n已经收好。"]) {
      assert.ok(wire.includes(JSON.stringify(line).slice(1, -1)), line);
    }
    assert.equal(projected.messages.at(-1)?.content, "我后来怎么说的？");
    assert.equal(messages[2]?.content, "先别动。");
  }
});
