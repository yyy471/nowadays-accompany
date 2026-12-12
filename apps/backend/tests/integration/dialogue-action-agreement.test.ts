import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { getTaskPlan } from "../../src/storage/conversation/task-plans.js";
import { addBinding, createFixtureWithModel, deferred, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const DONE = { type: "completed", stopReason: "stop" } as const;

function installActionMcp(fixture: Fixture): string {
  const journal = path.join(fixture.root, "action-journal.jsonl");
  const serverFile = path.join(fixture.root, "actions.mjs");
  const sdk = path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server");
  fs.writeFileSync(serverFile, `
    import fs from 'node:fs';
    import { z } from ${JSON.stringify(pathToFileURL(path.resolve("node_modules/zod/index.js")).href)};
    import { McpServer } from ${JSON.stringify(pathToFileURL(path.join(sdk, "mcp.js")).href)};
    import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(path.join(sdk, "stdio.js")).href)};
    const server = new McpServer({ name: 'offline-actions', version: '1' });
    const log = ${JSON.stringify(journal)};
    server.registerTool('play_chime', {
      description: '播放约定的铃声', annotations: { readOnlyHint: false },
      inputSchema: z.object({ tone: z.string() }).strict(),
    }, async (args) => {
      fs.appendFileSync(log, JSON.stringify(args) + '\\n');
      if (args.tone === 'unknown') process.exit(19);
      if (args.tone === 'failed') return { isError: true, content: [{ type: 'text', text: '扬声器离线' }] };
      return { content: [{ type: 'text', text: '约定的铃声已播放。' }] };
    });
    server.registerTool('chime_archive', { annotations: { readOnlyHint: true }, inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('unknown')
        ? '铃声已于当轮播放。' : '没有播放记录。' }],
    }));
    await server.connect(new StdioServerTransport());
  `);
  const resource = fixture.app.services.resources.create({ kind: "mcp", name: "离线铃声",
    config: { command: process.execPath, args: [serverFile], env: {} } });
  addBinding(fixture, "mcp", resource.resourceId);
  return journal;
}

async function send(fixture: Fixture, text: string) {
  const result = fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content: text, sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  await fixture.app.conversation.waitForQuiescent(fixture.roleId);
  return result.message;
}

function action(request: ModelRequest, id: string, tone: string, occurrence?: number): ModelEvent {
  const tool = request.tools.find(({ name }) => name.endsWith("play_chime"));
  assert.ok(tool);
  assert.ok(Object.hasOwn(tool.inputSchema.properties as object, "_nowadaysAction"));
  return { type: "tool_call", callId: id, name: tool.name, arguments: { tone,
    ...(occurrence === undefined ? {} : { _nowadaysAction: { occurrence, agreementSequences: [1, 2] } }),
  } };
}

test("本次约定命中口令才调用，重复派发沿用回执，重生成与明确的独立次数可区分", { timeout: 30_000 }, async () => {
  const agreement = "这次我说布帘拉上，你就奏一下清铃。";
  const preface = "*她用指背轻轻抵住摇晃的门闩。*";
  const suffix = "“好了，你听见了吗？”";
  let expected: "wait" | "once" | "retry" | "twice" = "wait";
  const statuses: Array<{ status: string; receipt?: { reused: boolean } }> = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      const tail = request.messages.at(-1);
      if (expected === "wait") {
        yield { type: "text_delta", text: "“好，等你说布帘拉上。”" };
      } else if (expected === "retry") {
        assert.equal(request.tools.length, 0);
        assert.match(JSON.stringify(request.messages) + request.turnContext, /约定的铃声已播放/u);
        yield { type: "text_delta", text: "“那声清铃已经响过了。”" };
      } else if (tail?.role === "tool") {
        statuses.push(JSON.parse(String(tail.content)));
        yield { type: "text_delta", text: expected === "once" ? preface + suffix : "“两次都响了。”" };
      } else if (expected === "once") {
        assert.match(JSON.stringify(request.messages), /这次我说布帘拉上/u);
        yield { type: "text_delta", text: preface };
        yield action(request, "first", "clear", 1);
        yield action(request, "duplicate", "clear", 1);
      } else {
        yield action(request, "repeat-one", "clear", 1);
        yield action(request, "repeat-two", "clear", 2);
      }
      yield DONE;
    },
  });
  try {
    const journal = installActionMcp(fixture);
    await send(fixture, "过去排练常用清铃，今天先说说稿子。");
    const promise = await send(fixture, agreement);
    assert.equal(fs.existsSync(journal), false);
    expected = "once";
    const trigger = await send(fixture, "布帘拉上了。");
    const page = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 100);
    assert.equal(page.items.at(-1)?.content, preface + suffix);
    assert.equal(page.latestTurn?.messages.find(({ messageId }) => messageId === page.items.at(-1)?.messageId)?.canRegenerate, true);
    assert.deepEqual(statuses, [{ status: "success", result: "约定的铃声已播放。", receipt: {
      toolCallId: withStorage(fixture, ({ business }) => (business.db.prepare("SELECT tool_call_id FROM tool_calls").get() as { tool_call_id: string }).tool_call_id),
      reused: true,
    } }]);
    withStorage(fixture, ({ business }) => {
      const row = business.db.prepare("SELECT effect, dialogue_scope_id, dialogue_source_json, args_json FROM tool_calls").get() as
        { effect: string; dialogue_scope_id: string; dialogue_source_json: string; args_json: string };
      assert.equal(row.effect, "action");
      assert.equal(row.dialogue_scope_id, trigger.messageId);
      assert.deepEqual(JSON.parse(row.args_json), { tone: "clear" });
      const sources = JSON.parse(row.dialogue_source_json) as Array<{ messageId: string; content: string }>;
      assert.equal(sources.find(({ messageId }) => messageId === promise.messageId)?.content, agreement);
      const streamed = business.db.prepare(`SELECT json_extract(payload_json, '$.delta') AS delta
        FROM execution_stream_events WHERE execution_id=(SELECT execution_id FROM tool_calls)
        AND event_type='message_delta' ORDER BY stream_event_id`).all() as { delta: string }[];
      assert.equal(streamed.map(({ delta }) => delta).join(""), preface + suffix);
    });
    assert.equal(fs.readFileSync(journal, "utf8").trim().split("\n").length, 1);

    expected = "retry";
    for (let i = 0; i < 2; i += 1) {
      const reply = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 100).items.at(-1)!;
      assert.equal(fixture.app.conversation.regenerateLatestReply(fixture.roleId, fixture.windowId, reply.messageId).regenerating, true);
      await fixture.app.conversation.waitForQuiescent(fixture.roleId);
      assert.equal(fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 100).items.at(-1)?.content, "“那声清铃已经响过了。”");
    }
    assert.equal(fs.readFileSync(journal, "utf8").trim().split("\n").length, 1);

    expected = "twice";
    await send(fixture, "这次请连续奏两下同一声清铃。");
    assert.deepEqual(fs.readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line)),
      [{ tone: "clear" }, { tone: "clear" }, { tone: "clear" }]);
  } finally { await fixture.close(); }
});

for (const tone of ["failed", "unknown"] as const) {
  test(`履约保留 ${tone} 回执且相同操作不重派`, { timeout: 20_000 }, async () => {
    const fixture = createFixtureWithModel({
      async *stream(request) {
        const toolResults = request.messages.filter(({ role }) => role === "tool");
        if (!toolResults.length) {
          yield action(request, "first", tone);
          yield action(request, "duplicate", tone);
        } else {
          assert.deepEqual(toolResults.slice(-2).map(({ content }) => JSON.parse(String(content)).status), [tone, tone]);
          assert.equal(JSON.parse(String(toolResults.at(-1)?.content)).receipt.reused, true);
          yield { type: "text_delta", text: tone === "failed" ? "“它没能响起来。”" : "“我还不能确定它有没有响。”" };
        }
        yield DONE;
      },
    });
    try {
      const journal = installActionMcp(fixture);
      await send(fixture, "请奏清铃。");
      assert.equal(fs.readFileSync(journal, "utf8").trim().split("\n").length, 1);
      const statuses = withStorage(fixture, ({ business }) => business.db.prepare("SELECT status FROM tool_results").all());
      assert.deepEqual(statuses, [{ status: tone }]);
    } finally { await fixture.close(); }
  });
}

test("在操作派发前来句取消，旧动作不得触达 MCP", { timeout: 20_000 }, async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  let initial = true;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (initial) {
        initial = false;
        started.resolve();
        await release.promise;
        yield action(request, "superseded", "clear");
      } else {
        yield { type: "text_delta", text: "“好，铃先放这儿。”" };
      }
      yield DONE;
    },
  });
  try {
    const journal = installActionMcp(fixture);
    const first = send(fixture, "到点了，现在奏铃。");
    await started.promise;
    const cancel = send(fixture, "等等，刚才约好的铃先别奏。");
    release.resolve();
    await Promise.all([first, cancel]);
    assert.equal(fs.existsSync(journal), false);
  } finally { release.resolve(); await fixture.close(); }
});

for (const refs of ["business", "wire-and-name", "ambiguous", "planned"] as const) {
test(`断线后经只读回执补录原动作并保留未知历史 (${refs})`, { timeout: 20_000 }, async () => {
  let originalId = "";
  let verifiedId = "";
  const observation = "实际归档中可查到本轮铃声已播放。";
  const fixture = createFixtureWithModel({
    async *stream(request) {
      const tail = request.messages.at(-1);
      if (refs === "planned" && tail?.role !== "tool") {
        const tool = request.tools.find(t => t.name.endsWith("play_chime"))!;
        const steps = [{ key: "ring", goal: "查实铃声已播放一次", check: "result", tool: tool.name, target: { tone: "unknown" } }];
        yield { type: "tool_call", callId: "plan", name: "task_control",
          arguments: { action: "plan", note: JSON.stringify({ mode: "planned", steps }) } };
      } else if (tail?.role !== "tool" || tail.toolCallId === "plan") {
        yield action(request, "start", "unknown");
      } else if (tail.toolCallId === "start") {
        const result = JSON.parse(String(tail.content));
        assert.equal(result.status, "unknown");
        originalId = result.receipt.toolCallId;
        yield { type: "tool_call", callId: "unverified", name: "tool_reconcile", arguments: {
          toolCallId: originalId, status: "success", observation: "用户说应该已经响过了。",
        } };
      } else if (tail.toolCallId === "unverified") {
        assert.equal(JSON.parse(String(tail.content)).diagnosticCode, "VERIFIED_RECEIPT_REQUIRED");
        const lookup = request.tools.find(({ name }) => name.endsWith("chime_archive"));
        assert.ok(lookup);
        assert.equal(Object.hasOwn((lookup.inputSchema.properties as object | undefined) ?? {}, "_nowadaysAction"), false);
        yield { type: "tool_call", callId: "lookup", name: lookup.name, arguments: {} };
      } else if (tail.toolCallId === "lookup" && refs === "ambiguous") {
        assert.ok(tail.toolName);
        yield { type: "tool_call", callId: "lookup-again", name: tail.toolName, arguments: {} };
      } else if (tail.toolCallId === "lookup-again") {
        assert.equal(refs, "ambiguous");
        verifiedId = JSON.parse(String(tail.content)).receipt.toolCallId;
        yield { type: "tool_call", callId: "ambiguous-lookup", name: "tool_reconcile", arguments: {
          toolCallId: originalId, verifiedByToolCallId: tail.toolName, status: "success", observation,
        } };
      } else if (tail.toolCallId === "ambiguous-lookup") {
        assert.equal(JSON.parse(String(tail.content)).diagnosticCode, "VERIFIED_BY_CALL_NOT_FOUND");
        yield { type: "tool_call", callId: "settle", name: "tool_reconcile", arguments: {
          toolCallId: originalId, verifiedByToolCallId: verifiedId, status: "success", observation,
        } };
      } else if (tail.toolCallId === "lookup") {
        const result = JSON.parse(String(tail.content));
        assert.equal(result.status, "success");
        assert.equal(result.result, "铃声已于当轮播放。");
        verifiedId = result.receipt.toolCallId;
        if (refs === "business") {
          // 无 functionCall.id 的 Gemini 续轮仍能通过响应正文看到两个业务编号。
          const serialized = serializeModelRequest("google-gemini", "https://aiplatform.googleapis.com/v1", request);
          assert.ok(serialized.includes(originalId));
          assert.ok(serialized.includes(verifiedId));
          assert.doesNotMatch(serialized, /"id":"(?:start|lookup)"/u);
        }
        yield { type: "tool_call", callId: "settle", name: "tool_reconcile", arguments: {
          toolCallId: refs === "business" ? originalId : "start",
          verifiedByToolCallId: refs === "business" ? verifiedId : tail.toolName,
          status: "success", observation,
        } };
      } else {
        assert.equal(tail.toolCallId, "settle");
        const result = JSON.parse(String(tail.content));
        assert.equal(result.status, "success");
        assert.equal(result.result.reconciled, true);
        yield { type: "text_delta", text: "“我核对过了，铃刚才已经响过。”" };
      }
      yield DONE;
    },
  });
  try {
    const journal = installActionMcp(fixture);
    await send(fixture, "奏一声铃。");
    assert.deepEqual(fs.readFileSync(journal, "utf8").trim().split("\n"), ['{"tone":"unknown"}']);
    const reply = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 100).items.at(-1);
    assert.equal(reply?.content, "“我核对过了，铃刚才已经响过。”");
    withStorage(fixture, ({ business }) => {
      const saved = business.getToolResult(fixture.roleId, originalId);
      assert.equal(saved.status, "success");
      assert.equal(saved.previousStatus, "unknown");
      if (refs === "planned") {
        const tasks = business.listTasks(fixture.roleId);
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0]!.status, "completed");
        const plan = getTaskPlan(business.db, tasks[0]!.taskId);
        assert.equal(plan?.verified, true);
        assert.equal(plan?.steps[0]?.attempt, 1);
      }
      assert.equal(saved.reconciledByCallId, verifiedId);
      assert.deepEqual(saved.adaptedResult, { observation, verifiedByToolCallId: verifiedId,
        verificationReceipt: "铃声已于当轮播放。" });
    });
  } finally { await fixture.close(); }
});
}
