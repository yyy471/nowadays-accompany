import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { diaryOrigin, diaryToolPage } from "../../src/application/memory/memory-read-projection.js";
import type { ModelMessage } from "../../src/domain/model.js";
import { TOOL_RESULT_LIMIT } from "../../src/domain/tool-outcome.js";

test("长日记按工具上限拆页后能接回原文，保留编号和码点位置", () => {
  const content = '🧵"先不寄"\n'.repeat(1513) + "信封还没封。";
  const chars = Array.from(content);
  const diaryId = randomUUID();
  let read = "";
  while (read.length < content.length) {
    const from = Array.from(read).length;
    const page = diaryToolPage({ diaryId, fromChar: from, toChar: chars.length, content: content.slice(read.length),
      hasMore: false, totalChars: chars.length, experienceDate: "2031-04-01", occurredAt: "2031-04-01T10:20:00Z",
      relativePath: "diaries/2031-04-01/" + diaryId + ".md", eventIds: [] });
    assert.ok(Array.from(JSON.stringify(page)).length <= TOOL_RESULT_LIMIT);
    assert.equal(page.diaryId, diaryId);
    assert.ok(page.toChar > page.fromChar);
    assert.equal(page.content, chars.slice(from, page.toChar).join(""));
    read += page.content;
    assert.equal(page.hasMore, read.length < content.length);
  }
  assert.equal(read, content);
});

test("搜索与直读只装得下少量正文时仍能辨认私人来源和摘录边界", () => {
  for (const action of ["search", "diary"]) {
    const id = randomUUID(), term = action === "search" ? "远洋实习" : "补考";
    const snippet = term + "待定".repeat(1200) + "也许就不去了。";
    const read = { type: "diary" as const, id };
    const result = action === "search" ? { action, items: [{ ...read, origin: diaryOrigin, snippet }] }
      : { action, diaryId: id, content: snippet, origin: diaryOrigin };
    const messages: ModelMessage[] = [
      { role: "user", content: term, source: { currentUserRequest: true } },
      { role: "assistant", content: "", toolCalls: [{ name: "memory_query", callId: id, arguments: { action } }] },
      { role: "tool", toolName: "memory_query", toolCallId: id, source: { internalStepKey: id, memoryReads: [read] },
        content: JSON.stringify({ status: "success", result }) },
    ];
    const selected = selectAgentContext({
      request: { modelName: "offline", system: "当面接话", tools: [], messages },
      protocol: "openai-chat", baseUrl: "https://offline.invalid/v1", prompt: { required: "当面接话", optional: [] },
      resuming: false, maxInputChars: 1340, maxOutputChars: 150, evidenceQuery: term,
    });
    const text = selected.messages.at(-1)!.content;
    assert.ok(text.includes(term) && text.includes(diaryOrigin) && !text.includes(snippet));
    if (action === "search") assert.equal(JSON.parse(text).result.items[0].truncated, true);
    else assert.match(text, /摘录/);
    assert.deepEqual(selected.memoryReads, [read]);
  }
});
