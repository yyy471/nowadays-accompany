import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  AgentGraphRunner,
  stripInlinePerformanceTagsFromContinuation,
} from "../../src/application/conversation/agent-graph.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import type { AgentExecutionState } from "../../src/domain/conversation.js";
import type { InlinePerformanceDirective } from "../../src/domain/inline-performance-tags.js";
import type {
  ModelContinuation,
  ModelEvent,
  ModelPort,
} from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { MessageAttachmentStore } from "../../src/storage/conversation/message-attachments.js";
import { turnCheckpoints, turnHost } from "../../src/application/conversation/turn-host.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import {
  createFixtureWithModel,
  withStorage,
  ScriptedChatModel,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const fixedNow = "2026-11-10T00:00:00.000Z";

function setup(model: ModelPort): {
  fixture: Fixture;
  storage: RoleStorage;
  store: ConversationStore;
  state: AgentExecutionState;
  close(): Promise<void>;
} {
  const fixture = createFixtureWithModel(model);
  const storage = RoleStorage.openExisting(
    rolePaths(fixture.app.config.dataRoot, fixture.roleId),
  );
  const store = new ConversationStore(storage.business.db, fixture.roleId);
  const execution = storage.business.createExecution({
    roleId: fixture.roleId,
    windowId: fixture.windowId,
    triggerType: "user_message",
  });
  const state: AgentExecutionState = {
    executionId: execution.executionId,
    roleId: fixture.roleId,
    windowId: fixture.windowId,
    round: 0,
    messages: [{ role: "user", content: "你好" }],
    text: "",
    lastRoundEchoOnly: false,
    pendingCalls: [],
    statePatch: {},
    rounds: [],
    taskAction: null,
    taskId: null,
    modelCallId: null,
    wireMapping: {},
    stopKind: null,
    successfulToolCalls: 0,
    progressNotes: 0,
  };
  return {
    fixture,
    storage,
    store,
    state,
    async close() {
      storage.close();
      await fixture.close();
    },
  };
}

function createRunner(input: {
  f: ReturnType<typeof setup>;
  deltas: string[];
  continuitySignal?: AbortSignal;
  inline?: {
    directives: InlinePerformanceDirective[];
    bases: number[];
  };
}): AgentGraphRunner {
  const binding = input.f.fixture.app.services.resources
    .listBindings(input.f.fixture.roleId)
    .find((item) => item.capability === "chat_model");
  assert.ok(binding);
  return new AgentGraphRunner(
    {
      ...turnHost(input.f.store, input.f.storage.business),
      resolveModel: () => ({
        model: input.f.fixture.model,
        resourceId: binding.resourceId,
        modelName: binding.modelName ?? "offline-chat",
        protocol: "openai-chat",
      }),
      tools: [],
      systemPrompt: () => input.continuitySignal
        ? { required: "场记保护", optional: [], stripContinuityTags: true }
        : "内联演出标签测试",
      signal: input.continuitySignal ?? new AbortController().signal,
      checkRunning: () => {},
      emitDelta: (text) => input.deltas.push(text),
      ensureTask: () => input.f.state.executionId,
      now: () => new Date(fixedNow),
      ...(input.inline === undefined
        ? {}
        : {
            inlinePerformanceTags: {
              onDirectives: (
                directives: readonly InlinePerformanceDirective[],
                baseOffset: number,
              ) => {
                input.inline?.bases.push(baseOffset);
                input.inline?.directives.push(...directives);
              },
            },
          }),
    },
    turnCheckpoints(input.f.storage.checkpoint),
  );
}

async function continuityTurn(f: Fixture, content: string) {
  f.app.conversation.submitMessage(f.roleId, f.windowId, { sourcePlatform: "nowadays", content, submissionId: randomUUID() });
  await f.app.conversation.waitForQuiescent(f.roleId);
}

const opening: ModelEvent[] = [{ type: "text_delta", text: "“我可以去。你能帮忙递申请吗？”" }, { type: "completed", stopReason: "stop" }];
function brokenRecord(prefix = "", overflow = false): ModelEvent[] {
  return [
    { type: "text_delta", text: prefix + "<nd-continuity>私密草稿" + (overflow ? "字".repeat(257) : "") },
    { type: "text_delta", text: "[[nd:sprite=泄露]][[nd:scene]]{}" },
    { type: "usage", outputTokens: 39 },
    { type: "completed", stopReason: "stop", rawResponse: { secret: "私密草稿" } },
  ];
}

test("场记未闭合只去场记补答一次，失败、补答分别计量且不回放私有内容", async t => {
  const model = new ScriptedChatModel([opening, brokenRecord(), brokenRecord("", true)]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await continuityTurn(f, "明天你要参加么？");
  await continuityTurn(f, "第二天，事情有进展了吗？");
  assert.deepEqual(model.requests.map(q => !!q.turnContext?.includes("<nd-continuity>")), [false, true, false]);
  assert.doesNotMatch(JSON.stringify(model.requests), /私密草稿|sprite=泄露/u);
  withStorage(f, ({ business: { db } }) => {
    const calls = db.prepare("SELECT status, usage_json, raw_response_json FROM model_calls ORDER BY rowid").all();
    assert.deepEqual(calls.slice(1), Array(2).fill({ status: "failed", usage_json: '{"outputTokens":39}', raw_response_json: null }));
    const events = JSON.stringify(db.prepare("SELECT payload_json FROM execution_stream_events").all());
    assert.match(events, /CONTINUITY_BLOCK_UNCLOSED/u);
    assert.match(events, /CONTINUITY_BLOCK_TOO_LONG/u);
    assert.doesNotMatch(events, /私密草稿|sprite=泄露/u);
  });
});

test("场记越界保留同分片已发布的安全正文，隔离剩余演出且不补答", async t => {
  const model = new ScriptedChatModel([opening, brokenRecord("“我去看看。”", true)]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await continuityTurn(f, "明天你要参加么？");
  await continuityTurn(f, "第二天，事情有进展了吗？");
  assert.equal(model.requests.length, 2);
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT content,status FROM messages WHERE sender='assistant' ORDER BY sequence DESC LIMIT 1").get(),
      { content: "“我去看看。”", status: "interrupted" });
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM execution_stream_events").all()), /私密草稿|sprite=泄露/u);
  });
});

test("取消与损坏的场记终帧同时抵达时仍结算用量，不落库未清洗的续轮", async t => {
  const controller = new AbortController();
  const f = setup({ async *stream() {
    yield { type: "text_delta", text: "<nd-continuity>" + "私".repeat(257) };
    controller.abort();
    yield { type: "usage", outputTokens: 8 };
    yield { type: "completed", stopReason: "stop", continuation: {
      protocol: "google-gemini", modelName: "offline", baseUrl: "https://offline.invalid", items: [{ text: "私密草稿" }],
    } };
  } });
  t.after(() => f.close());
  const runner = createRunner({ f, deltas: [], continuitySignal: controller.signal });
  await assert.rejects(runner.modelNode(f.state), { code: "MODEL_REQUEST_FAILED" });
  assert.deepEqual(f.storage.business.db.prepare("SELECT status, usage_json, raw_response_json FROM model_calls").get(),
    { status: "failed", usage_json: '{"outputTokens":8}', raw_response_json: null });
});

test("仅原生续轮含损坏的场记也会阻止派发，安全补答可成功提交", async t => {
  const model = new ScriptedChatModel([opening, [
    { type: "tool_call", callId: "do-not-send", name: "history_lookup", arguments: { scope: "spoken", query: "申请" } },
    { type: "completed", stopReason: "tool_calls", continuation: {
      protocol: "anthropic-messages", modelName: "offline", baseUrl: "https://offline.invalid",
      items: [{ type: "text", text: "<nd-cont" }, { type: "text", text: "inuity>私密草稿" }],
    } },
  ], [{ type: "text_delta", text: "“我这就去问。”" }, { type: "completed", stopReason: "stop" }]]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await continuityTurn(f, "明天你要参加么？");
  await continuityTurn(f, "第二天，事情有进展了吗？");
  assert.equal(model.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(model.requests[2]), /nd-continuity|私密草稿|do-not-send/u);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT 1 FROM execution_stream_events WHERE event_type='tool_started'").get(), undefined);
    assert.deepEqual(db.prepare("SELECT content FROM messages WHERE sender='assistant' ORDER BY sequence DESC LIMIT 1").get(),
      { content: "“我这就去问。”" });
  });
});

test("场记故障遇到已暂存的助手附件不能整轮重试", async t => {
  const model = new ScriptedChatModel([opening, () => {
    withStorage(f, ({ business: { db } }) => {
      const { id } = db.prepare("SELECT execution_id AS id FROM executions WHERE status='running'").get() as { id: string };
      new MessageAttachmentStore(db, f.roleId).stageDelivered({
        roleId: f.roleId, windowId: f.windowId, executionId: id, attachmentId: randomUUID(),
        kind: "document", fileName: "稿件.txt", relativePath: "draft.txt", mediaType: "text/plain",
        sha256: "a".repeat(64), byteSize: 1, width: null, height: null, now: new Date().toISOString(),
      });
    });
    return brokenRecord();
  }]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await continuityTurn(f, "明天你要参加么？");
  await continuityTurn(f, "第二天，事情有进展了吗？");
  assert.equal(model.requests.length, 2);
  withStorage(f, ({ business: { db } }) => {
    const row = db.prepare("SELECT payload_json AS payload FROM execution_stream_events WHERE event_type='execution_failed'").get() as { payload: string };
    assert.match(row.payload, /CONTINUITY_BLOCK_UNCLOSED/u);
    assert.equal(JSON.parse(row.payload).autoRetryPending, undefined);
  });
});

test("continuity_failure_does_not_replay_tools", async t => {
  const model = new ScriptedChatModel([opening, [
    { type: "tool_call", callId: "check-once", name: "history_lookup", arguments: { scope: "spoken", query: "申请" } },
    { type: "completed", stopReason: "tool_calls" },
  ], brokenRecord()]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await continuityTurn(f, "明天你要参加么？");
  await continuityTurn(f, "第二天，事情有进展了吗？");
  assert.equal(model.requests.length, 3);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT * FROM execution_stream_events WHERE event_type='tool_started'").all().length, 1);
    const failure = db.prepare("SELECT payload_json AS payload FROM execution_stream_events WHERE event_type='execution_failed'").get() as { payload: string };
    assert.match(failure.payload, /CONTINUITY_BLOCK_UNCLOSED/u);
    assert.equal(JSON.parse(failure.payload).autoRetryPending, undefined);
  });
});

test("未显式开启时内联标签原样透传", async () => {
  const f = setup(new ScriptedChatModel([[
    { type: "text_delta", text: "[[nd:sprite=smile]]你好" },
    { type: "completed", stopReason: "stop" },
  ]]));
  try {
    const deltas: string[] = [];
    const result = await createRunner({ f, deltas }).modelNode(f.state);
    assert.equal(deltas.join(""), "[[nd:sprite=smile]]你好");
    assert.equal(result.text, "[[nd:sprite=smile]]你好");
  } finally {
    await f.close();
  }
});

test("开启后跨分片标签在发布、落库与续轮材料前剥离，工具事实与思考签名保持", async () => {
  const continuation: ModelContinuation = {
    protocol: "anthropic-messages",
    modelName: "offline-chat",
    baseUrl: "http://offline.invalid/v1",
    items: [
      {
        type: "thinking",
        thinking: "思考内容[[nd:sprite=x]]保留",
        signature: "sig-1",
      },
      { type: "text", text: "[[nd:sprite=smile;voice=温柔]]你好" },
      {
        type: "tool_use",
        id: "call-1",
        name: "state_update",
        input: { patch: { mood: "平静" } },
      },
    ],
  };
  const f = setup(new ScriptedChatModel([[
    { type: "text_delta", text: "[[nd:spr" },
    { type: "text_delta", text: "ite=smile;voice=温柔]]你" },
    { type: "text_delta", text: "好" },
    { type: "completed", stopReason: "stop", continuation },
  ]]));
  try {
    const deltas: string[] = [];
    const directives: InlinePerformanceDirective[] = [];
    const bases: number[] = [];
    const result = await createRunner({
      f,
      deltas,
      inline: { directives, bases },
    }).modelNode({ ...f.state, text: "前文" });

    assert.equal(deltas.join(""), "你好");
    assert.equal(result.text, "前文你好");
    const assistant = result.messages?.at(-1);
    assert.equal(assistant?.role, "assistant");
    assert.equal(assistant?.content, "你好");
    assert.deepEqual(directives, [
      { offset: 0, sprite: "smile", voice: "温柔" },
    ]);
    assert.deepEqual(bases, [2]);

    const sanitized = assistant?.role === "assistant"
      ? assistant.continuation?.items
      : undefined;
    assert.deepEqual(sanitized, [
      {
        type: "thinking",
        thinking: "思考内容[[nd:sprite=x]]保留",
        signature: "sig-1",
      },
      { type: "text", text: "你好" },
      {
        type: "tool_use",
        id: "call-1",
        name: "state_update",
        input: { patch: { mood: "平静" } },
      },
    ]);
    assert.equal(assistant?.role === "assistant" ? assistant.continuation?.resourceId : undefined, bindingResourceId(f));
  } finally {
    await f.close();
  }
});

function bindingResourceId(f: ReturnType<typeof setup>): string {
  const binding = f.fixture.app.services.resources
    .listBindings(f.fixture.roleId)
    .find((item) => item.capability === "chat_model");
  assert.ok(binding);
  return binding.resourceId;
}

test("尾部暂存的普通前缀在流结束时 flush，未闭合标签被丢弃", async () => {
  const f = setup(new ScriptedChatModel([[
    { type: "text_delta", text: "先说[[n" },
    { type: "completed", stopReason: "stop" },
  ]]));
  try {
    const deltas: string[] = [];
    const result = await createRunner({
      f,
      deltas,
      inline: { directives: [], bases: [] },
    }).modelNode(f.state);
    assert.equal(deltas.join(""), "先说[[n");
    assert.equal(result.text, "先说[[n");
  } finally {
    await f.close();
  }

  const g = setup(new ScriptedChatModel([[
    { type: "text_delta", text: "先说[[nd:sprite=smile;voi" },
    { type: "completed", stopReason: "stop" },
  ]]));
  try {
    const deltas: string[] = [];
    const result = await createRunner({
      f: g,
      deltas,
      inline: { directives: [], bases: [] },
    }).modelNode(g.state);
    assert.equal(deltas.join(""), "先说");
    assert.equal(result.text, "先说");
  } finally {
    await g.close();
  }
});

test("断流时已产出的净正文照常交付，标签不泄漏", async () => {
  const model: ModelPort = {
    async *stream() {
      yield { type: "text_delta", text: "部分[[nd:sprite=smile]]正文" };
      throw new Error("STREAM_BOOM");
    },
  };
  const f = setup(model);
  try {
    const deltas: string[] = [];
    const directives: InlinePerformanceDirective[] = [];
    const runner = createRunner({ f, deltas, inline: { directives, bases: [] } });
    await assert.rejects(runner.modelNode(f.state), /STREAM_BOOM/);
    assert.equal(deltas.join(""), "部分正文");
    assert.deepEqual(directives, [{ offset: 2, sprite: "smile" }]);
  } finally {
    await f.close();
  }
});

test("工具多轮的助手历史与后续模型输入只含净正文", async () => {
  const events: ModelEvent[][] = [
    [
      { type: "text_delta", text: "[[nd:sprite=smile]]第一轮" },
      { type: "tool_call", callId: "wire-1", name: "missing_tool", arguments: {} },
      { type: "completed", stopReason: "tool_calls" },
    ],
    [
      { type: "text_delta", text: "第二轮" },
      { type: "completed", stopReason: "stop" },
    ],
  ];
  const f = setup(new ScriptedChatModel(events));
  try {
    const deltas: string[] = [];
    const runner = createRunner({
      f,
      deltas,
      inline: { directives: [], bases: [] },
    });
    const first = await runner.modelNode(f.state);
    const assistant = first.messages?.at(-1);
    assert.equal(assistant?.role, "assistant");
    assert.equal(assistant?.content, "第一轮");
    assert.equal(first.pendingCalls?.length, 1);

    await runner.modelNode(Object.assign({}, f.state, first));
    const secondRequest = (
      f.fixture.model as unknown as { requests: Array<{ messages: Array<{ role: string; content: string }> }> }
    ).requests[1];
    assert.ok(secondRequest);
    const history = secondRequest.messages.find((message) => message.role === "assistant");
    assert.equal(history?.content, "第一轮");
    assert.ok(secondRequest.messages.every((message) => !message.content.includes("[[nd:")));
  } finally {
    await f.close();
  }
});

test("续轮材料按协议结构清理可见正文并保留非可见字段", () => {
  const anthropic = stripInlinePerformanceTagsFromContinuation({
    protocol: "anthropic-messages",
    modelName: "m",
    baseUrl: "b",
    items: [
      { type: "text", text: "[[nd:sprite=x]]甲" },
      { type: "thinking", thinking: "[[nd:sprite=y]]思考", signature: "sig" },
      { type: "text", text: "乙" },
      { type: "tool_use", id: "t", name: "n", input: { x: 1 } },
      { type: "redacted_thinking", data: "opaque" },
    ],
  });
  assert.deepEqual(anthropic?.items, [
    { type: "text", text: "甲" },
    { type: "thinking", thinking: "[[nd:sprite=y]]思考", signature: "sig" },
    { type: "text", text: "乙" },
    { type: "tool_use", id: "t", name: "n", input: { x: 1 } },
    { type: "redacted_thinking", data: "opaque" },
  ]);
  assert.equal(
    stripInlinePerformanceTagsFromContinuation({
      protocol: "anthropic-messages",
      modelName: "m",
      baseUrl: "b",
      items: [{ type: "text", text: "[[nd:sprite=x]]" }],
    }),
    undefined,
  );

  const responses = stripInlinePerformanceTagsFromContinuation({
    protocol: "openai-responses",
    modelName: "m",
    baseUrl: "b",
    items: [
      {
        type: "reasoning",
        id: "r",
        summary: [{ type: "summary_text", text: "思考[[nd:sprite=x]]" }],
        encrypted_content: "enc",
      },
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "[[nd:sprite=smile]]答", annotations: [] },
        ],
      },
      { type: "function_call", call_id: "c", name: "n", arguments: "{}" },
    ],
  });
  assert.deepEqual(responses?.items, [
    {
      type: "reasoning",
      id: "r",
      summary: [{ type: "summary_text", text: "思考[[nd:sprite=x]]" }],
      encrypted_content: "enc",
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "答", annotations: [] }],
    },
    { type: "function_call", call_id: "c", name: "n", arguments: "{}" },
  ]);
  assert.equal(
    stripInlinePerformanceTagsFromContinuation({
      protocol: "openai-responses",
      modelName: "m",
      baseUrl: "b",
      items: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "[[nd:sprite=x]]" }],
        },
      ],
    }),
    undefined,
  );

  const gemini = stripInlinePerformanceTagsFromContinuation({
    protocol: "google-gemini",
    modelName: "m",
    baseUrl: "b",
    items: [
      { text: "[[nd:sprite=smile]]甲" },
      { text: "思考[[nd:sprite=x]]", thought: true },
      { text: "", thoughtSignature: "sig" },
      { functionCall: { name: "n", args: {} } },
      { thoughtSignature: "sig-2" },
      { text: "[[nd:sprite=y]]" },
    ],
  });
  assert.deepEqual(gemini?.items, [
    { text: "甲" },
    { text: "思考[[nd:sprite=x]]", thought: true },
    { thoughtSignature: "sig" },
    { functionCall: { name: "n", args: {} } },
    { thoughtSignature: "sig-2" },
  ]);
});

test("超长私密记录最外层闭合后恢复正文，事件、输出、原始计量和检查点均无私密后缀", async t => {
  const stream = "<nd-continuity>" + "🐾".repeat(257) + "<nd-continuity>草稿密文</nd-continuity>" +
    "私密尾句[[nd:scene]]{}[[/nd:scene]]</nd-continuity>“已公开。”";
  const model = new ScriptedChatModel([[
    ...stream.split("").map(text => ({ type: "text_delta" as const, text })),
    { type: "completed", stopReason: "stop", rawResponse: { body: "草稿密文" }, continuation: {
      protocol: "google-gemini", modelName: "offline", baseUrl: "https://offline.invalid",
      items: [{ text: "私密尾句" }],
    } },
  ]]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await continuityTurn(f, "到了吗？");
  assert.equal(model.requests.length, 1);
  withStorage(f, ({ business: { db }, checkpoint }) => {
    const { execution_id: executionId, published_text: text } = db.prepare(
      "SELECT execution_id,published_text FROM execution_outputs ORDER BY rowid DESC LIMIT 1"
    ).get() as { execution_id: string; published_text: string };
    assert.equal(text, "“已公开。”");
    const saved = checkpoint.loadLatestCheckpoint(executionId);
    const records = ["execution_outputs", "execution_stream_events", "published_output_units", "messages", "model_calls"]
      .map(table => db.prepare("SELECT * FROM " + table).all());
    assert.doesNotMatch(JSON.stringify([records, saved]), /草稿密文|私密尾句|🐾/u);
    assert.equal(db.prepare("SELECT raw_response_json FROM model_calls LIMIT 1").pluck().get(), null);
  });
});

test("私密块内穿插的工具事件不可派发，原生续轮超长但闭合时只保留公开正文", async t => {
  const privateStream = setup({ async *stream() {
    yield { type: "text_delta", text: "<nd-continuity>内层隐私" };
    yield { type: "tool_call", name: "history_lookup", arguments: { query: "内层隐私" }, callId: "secret-call" };
    yield { type: "text_delta", text: "</nd-continuity>“正文。”" };
    yield { type: "completed", stopReason: "tool_calls", rawResponse: { thought: "内层隐私" } };
  } });
  t.after(() => privateStream.close());
  const deltas: string[] = [];
  await assert.rejects(createRunner({ f: privateStream, deltas }).modelNode(privateStream.state),
    { code: "MODEL_REQUEST_FAILED" });
  assert.doesNotMatch(JSON.stringify(deltas), /内层隐私|secret-call/u);
  assert.equal(privateStream.storage.business.db.prepare("SELECT raw_response_json FROM model_calls").pluck().get(), null);
  const native = setup({ async *stream() {
    yield { type: "text_delta", text: "“正文。”" };
    yield { type: "completed", stopReason: "stop", rawResponse: { thought: "内层隐私" }, continuation: {
      protocol: "anthropic-messages", modelName: "offline", baseUrl: "https://offline.invalid",
      items: [{ type: "text", text: "<nd-continuity>内层隐私" + "甲".repeat(257) },
        { type: "text", text: "</nd-continuity>“正文。”" }],
    } };
  } });
  t.after(() => native.close());
  const next = await createRunner({ f: native, deltas: [] }).modelNode(native.state);
  assert.equal(next.text, "“正文。”");
  assert.doesNotMatch(JSON.stringify(next), /内层隐私|nd-continuity|continuation/u);
  assert.equal(native.storage.business.db.prepare("SELECT raw_response_json FROM model_calls").pluck().get(), null);
});
