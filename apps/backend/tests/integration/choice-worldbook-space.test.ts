import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { ModelEvent } from "../../src/domain/model.js";
import { WORLDBOOK_LOOKUP_RESERVE_CHARS } from "../../src/domain/worldbook.js";
import { createFixture, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

test("回看旧口信和当下背景均不得挤占角色主动查阅的字符空间", async t => {
  const tool = (name: string, args: Record<string, string>): ModelEvent[] => [
    { type: "tool_call", name, callId: randomUUID(), arguments: args }, { type: "completed", stopReason: "tool_calls" }];
  const reply = (text: string): ModelEvent[] =>
    [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
  const f = createFixture([reply("那是他们从前的规矩。"),
    tool("history_lookup", { kind: "message", scope: "user_quote", query: "棋院" }),
    tool("worldbook_lookup", { query: "旁听牌" }), reply("先去旁听一场也好。")]);
  t.after(() => f.close());
  const send = async (content: string) => {
    f.app.conversation.submitMessage(f.roleId, f.windowId, { channel: "scene", content,
      submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await f.app.conversation.waitForQuiescent(f.roleId);
  };
  await send("我在棋院门口听人说，外人不让进。");
  const entry = (id: string, keyword: string, text: string, size: number) => ({
    id, title: id, enabled: true, visibility: "known" as const, keywords: [keyword],
    content: text.repeat(Math.ceil(size / text.length)).slice(0, size) });
  const policy = entry("access", "旁听牌", "执牌者可入席，须保持安静。", 172);
  f.app.services.roles.putWorldbooks(f.roleId, 0, [{ id: "local", name: "会馆手册", enabled: true, entries: [
    entry("name", "春季赛", "赛事沿革与相关人名。", 1664),
    entry("place", "春季赛", "赛场沿街，前厅朝南。", 1648),
    entry("past", "棋院", "旧例仅收在籍弟子。", 308), policy,
  ] }]);
  await send("春季赛又开始了，这次你想进去看看吗？");
  const req = (f.model as ScriptedChatModel).requests.at(-1)!;
  const result = req.messages.find(m => m.role === "tool" && m.toolName === "worldbook_lookup");
  assert.ok(result);
  const entries = JSON.parse(result.content).result.entries;
  assert.deepEqual(entries.map((e: { content: string }) => e.content), [policy.content]);
  assert.ok(JSON.stringify(entries).length <= WORLDBOOK_LOOKUP_RESERVE_CHARS);
  const usage = withStorage(f, ({ business: { db } }) => db.prepare(
    "SELECT DISTINCT entry_id AS id, status FROM worldbook_usage").all()) as { id: string; status: string }[];
  assert.deepEqual(usage.filter(row => row.status === "included").map(row => row.id).sort(), ["access","name","place"]);
  assert.ok(usage.some(row => row.id === "past" && row.status === "budget_omitted"));
});
