import assert from "node:assert/strict";
import test from "node:test";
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
import { turnCheckpoints, turnHost } from "../../src/application/conversation/turn-host.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import {
  createFixtureWithModel,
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
      systemPrompt: () => "内联演出标签测试",
      signal: new AbortController().signal,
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
