import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import { STORY_CONTINUE_INPUT } from "../../src/application/conversation/conversation-prompt-builder.js";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import {
  createFixture,
  createFixtureWithModel,
  deferred,
  GatedChatModel,
  ScriptedChatModel,
  withStorage,
  type Deferred,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

/**
 * DL-203：无用户消息的故事自动推进（story continue）后端主链。
 *
 * 覆盖模式/开关拒绝、成功落库与 SSE 意图关联、无需用户消息气泡、
 * submissionId 幂等、开始时对话模式快照以及重启后可重新调度。
 */

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

async function start(fixture: Fixture): Promise<string> {
  const port = await listen(fixture.app.server, 0, "127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

async function api(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<ApiResult> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return {
    status: response.status,
    body: raw.length === 0 ? {} : (JSON.parse(raw) as Record<string, unknown>),
  };
}

function errorCode(result: ApiResult): string {
  return (result.body.error as { code?: string } | undefined)?.code ?? "";
}

function settingsRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/settings`;
}

function storyRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/story-continue`;
}

function retryRoute(fixture: Fixture): string {
  return `${storyRoute(fixture)}/retry`;
}

function messageRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`;
}

test("对话预设支持导入、模板库列出，并按角色绑定与故事模式/账本自由叠加且入 Layer 2", { timeout: 30_000 }, async () => {
  const fixture = createFixture(Array.from({ length: 3 }, () => [
    { type: "text_delta", text: "收到。" },
    { type: "completed", stopReason: "stop" },
  ]));
  try {
    const base = await start(fixture);
    const rolePresetRoute = `/v1/roles/${fixture.roleId}/dialogue-preset`;
    const initialPresets = await api(base, "GET", "/v1/dialogue-presets");
    assert.deepEqual(initialPresets.body.items, []);
    assert.equal((initialPresets.body.systemPreset as { id: string }).id, "system");

    const result = await api(base, "POST", "/v1/dialogue-presets", {
      fileName: "雨夜.json",
      data: {
        prompts: [
          { identifier: "length", name: "简洁", content: "用一句话。" },
          { identifier: "tone", name: "语气", content: "让 {{char}} 低声回答 {{user}}。" },
          { identifier: "chatHistory", name: "历史", marker: true },
        ],
        prompt_order: [{ character_id: 100001, order: [
          { identifier: "tone", enabled: true },
          { identifier: "length", enabled: false },
          { identifier: "chatHistory", enabled: true },
        ] }],
      },
    });
    assert.equal(result.status, 201);
    const presetId = String(result.body.id);
    assert.deepEqual(result.body.skipped, ["历史"]);
    const listed = (await api(base, "GET", "/v1/dialogue-presets")).body.items as Array<{ id: string; name: string }>;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, presetId);
    assert.equal(listed[0]?.name, "雨夜");

    const disabledImport = await api(base, "POST", "/v1/dialogue-presets", {
      fileName: "全部关闭.json",
      data: { prompts: [{ identifier: "tone", content: "安静一些。" }], prompt_order: [] },
    });
    assert.equal(disabledImport.status, 201);
    assert.equal((disabledImport.body.items as Array<{ id: string; enabled: boolean }>)[0]?.enabled, false);

    // 创建第二个直聊窗口，开启故事模式 + 关闭内置场景账本，再切换到自定义预设：
    // 预设为角色级配置，保留故事模式并覆盖全部直聊窗口。
    const second = fixture.app.services.roles.createWindow(fixture.roleId, { kind: "custom", source: "nowadays" });
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story", storyAutoContinue: true, sceneLedgerEnabled: false });
    const active = await api(base, "PATCH", settingsRoute(fixture), { dialoguePresetId: presetId });
    assert.equal(active.status, 200);
    assert.equal(active.body.dialogueMode, "story");
    assert.equal(active.body.storyAutoContinue, true);
    assert.equal(active.body.sceneLedgerEnabled, false);

    const submit = async (windowId: string, content: string) => {
      fixture.app.conversation.submitMessage(fixture.roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
      await fixture.app.conversation.waitForIdle(fixture.roleId);
    };
    await submit(fixture.windowId, "你好");
    const requests = (fixture.model as ScriptedChatModel).requests;
    assert.match(requests[0]?.system ?? "", /让 阿澄 低声回答 用户/u);
    assert.doesNotMatch(requests[0]?.system ?? "", /用一句话/u);
    assert.doesNotMatch(requests[0]?.turnContext ?? "", /让 阿澄 低声回答 用户/u);

    // 另一扇直聊窗口同样自动继承角色预设。
    await submit(second.windowId, "另一个窗口");
    assert.match(requests[1]?.system ?? "", /让 阿澄 低声回答 用户/u);

    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialoguePresetToggle: { presetId, itemId: "length", enabled: true } })).status, 200);
    await api(base, "PUT", rolePresetRoute, { presetId: "system" });
    await api(base, "PUT", rolePresetRoute, {
      presetId,
      toggleItem: { presetId, itemId: "length", enabled: true },
    });
    await submit(fixture.windowId, "继续聊");
    assert.match(requests[2]?.system ?? "", /语气[^]*用一句话/u);
  } finally {
    await fixture.close();
  }
});

/**
 * 首次请求直接失败、后续成功的离线模型；可选在第二次调用处阻塞，
 * 用于验证重复重试不会并发启动第二个执行。
 */
class FailThenContinueStoryModel implements ModelPort {
  readonly requests: ModelRequest[] = [];
  private calls = 0;

  constructor(
    private readonly reply: string,
    private readonly startedSecond?: Deferred<void>,
    private readonly releaseSecond?: Deferred<void>,
  ) {}

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    this.calls += 1;
    if (this.calls === 1) {
      throw new ModelRequestFailedError("上游模型暂时不可用");
    }
    if (this.calls === 2) {
      this.startedSecond?.resolve();
      if (this.releaseSecond !== undefined) {
        await this.releaseSecond.promise;
      }
    }
    yield { type: "text_delta", text: this.reply };
    yield { type: "completed", stopReason: "stop" };
  }
}

interface IntentFacts {
  status: string | null;
  count: number;
  executions: number;
  userMessages: number;
  assistants: string[];
}

function readIntentFacts(fixture: Fixture, intentId: string): IntentFacts {
  return withStorage(fixture, (storage) => {
    const db = storage.business.db;
    const intent = db
      .prepare("SELECT status FROM story_continue_intents WHERE intent_id = ?")
      .get(intentId) as { status: string } | undefined;
    const countIntents = db
      .prepare(
        "SELECT COUNT(*) AS count FROM story_continue_intents WHERE role_id = ?",
      )
      .get(fixture.roleId) as { count: number };
    const countExecutions = db
      .prepare("SELECT COUNT(*) AS count FROM executions WHERE role_id = ?")
      .get(fixture.roleId) as { count: number };
    const countUsers = db
      .prepare(
        "SELECT COUNT(*) AS count FROM messages WHERE window_id = ? AND sender = 'user'",
      )
      .get(fixture.windowId) as { count: number };
    const assistants = db
      .prepare(
        "SELECT content FROM messages WHERE window_id = ? AND sender = 'assistant' ORDER BY sequence ASC",
      )
      .all(fixture.windowId) as Array<{ content: string }>;
    return {
      status: intent?.status ?? null,
      count: countIntents.count,
      executions: countExecutions.count,
      userMessages: countUsers.count,
      assistants: assistants.map((row) => row.content),
    };
  });
}

async function enableStory(base: string, fixture: Fixture): Promise<void> {
  const result = await api(base, "PATCH", settingsRoute(fixture), {
    dialogueMode: "story",
    storyAutoContinue: true,
  });
  assert.equal(result.status, 200);
}

function readExecutionFacts(fixture: Fixture): {
  dialogueMode: string;
  storyIntentId: string | null;
  replyContent: string | null;
  userMessageCount: number;
} {
  return withStorage(fixture, (storage) => {
    const db = storage.business.db;
    const execution = db
      .prepare(
        "SELECT dialogue_mode, story_intent_id FROM executions WHERE role_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(fixture.roleId) as
      | { dialogue_mode: string; story_intent_id: string | null }
      | undefined;
    const reply = db
      .prepare(
        "SELECT content FROM messages WHERE window_id = ? AND sender = 'assistant' ORDER BY sequence DESC LIMIT 1",
      )
      .get(fixture.windowId) as { content: string } | undefined;
    const userCount = db
      .prepare(
        "SELECT COUNT(*) AS count FROM messages WHERE window_id = ? AND sender = 'user'",
      )
      .get(fixture.windowId) as { count: number };
    return {
      dialogueMode: execution?.dialogue_mode ?? "",
      storyIntentId: execution?.story_intent_id ?? null,
      replyContent: reply?.content ?? null,
      userMessageCount: userCount.count,
    };
  });
}

test("故事自动推进守卫：普通模式与关闭开关均拒绝", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const first = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(first.status, 409);
    assert.equal(errorCode(first), "STORY_MODE_REQUIRED");

    // 仅切到故事模式但未开启自动推进。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" }))
        .status,
      200,
    );
    const second = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(second.status, 409);
    assert.equal(errorCode(second), "STORY_AUTO_CONTINUE_DISABLED");
  } finally {
    await fixture.close();
  }
});

test("故事自动推进守卫：内部自主窗口被拒绝，历史自定义直接窗口照常判定", async () => {
  const fixture = createFixture([]);
  try {
    const internal = withStorage(fixture, ({ business }) =>
      business.getOrCreateWindow({
        roleId: fixture.roleId,
        kind: "custom",
        source: "nowadays-autonomy",
      }),
    );
    const legacy = withStorage(fixture, ({ business }) =>
      business.createWindow({
        roleId: fixture.roleId,
        kind: "custom",
        source: "qq",
      }),
    );
    const base = await start(fixture);

    const denied = await api(
      base,
      "POST",
      `/v1/roles/${fixture.roleId}/windows/${internal.windowId}/story-continue`,
      { submissionId: randomUUID() },
    );
    assert.equal(denied.status, 400);
    assert.equal(errorCode(denied), "WINDOW_SOURCE_RESERVED");

    // 旧自定义来源未被当作内部窗口，仍走模式判定而非来源拒绝。
    const legacyStory = await api(
      base,
      "POST",
      `/v1/roles/${fixture.roleId}/windows/${legacy.windowId}/story-continue`,
      { submissionId: randomUUID() },
    );
    assert.equal(legacyStory.status, 409);
    assert.equal(errorCode(legacyStory), "STORY_MODE_REQUIRED");
  } finally {
    await fixture.close();
  }
});

test("故事自动推进成功：无用户气泡、模式快照与 SSE 意图关联", async () => {
  const content = "雨停之后，她推开了窗。“你听，雨停了。”\n院子里传来鸟鸣。";
  const fixture = createFixture([
    [
      { type: "text_delta", text: "雨停之后，她推开了窗。“你听，" },
      { type: "text_delta", text: "雨停了。”\n院子里传来鸟鸣。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);

    const submissionId = randomUUID();
    const submitted = await api(base, "POST", storyRoute(fixture), {
      submissionId,
    });
    assert.equal(submitted.status, 201);
    assert.equal(submitted.body.duplicate, false);
    assert.equal(submitted.body.decisionScheduled, true);
    const intent = submitted.body.intent as { intentId: string };
    assert.ok(intent.intentId);

    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 聊天流没有用户侧气泡，只有一轮故事正文。
    const page = (await api(
      base,
      "GET",
      `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`,
    )).body;
    const items = page.items as Array<{ sender: string; content: string }>;
    assert.equal(items.filter((item) => item.sender === "user").length, 0);
    assert.deepEqual(
      items.filter((item) => item.sender === "assistant").map((item) => item.content),
      [content],
    );
    const segments = page.segments as Array<{ kind: string; text: string; segmentId: string }>;
    assert.deepEqual(segments.map(({ kind, text }) => [kind, text]), [
      ["narration", "雨停之后，她推开了窗。"],
      ["speech", "“你听，雨停了。”"],
      ["narration", "院子里传来鸟鸣。"],
    ]);
    const firstStreamed = withStorage(fixture, (storage) => storage.business.db.prepare(
      "SELECT payload_json FROM execution_stream_events WHERE role_id = ? AND event_type = 'message_segments' ORDER BY stream_event_id LIMIT 1",
    ).get(fixture.roleId) as { payload_json: string });
    const streamed = JSON.parse(firstStreamed.payload_json).segments as Array<{ segmentId: string }>;
    assert.deepEqual(streamed.map(({ segmentId }) => segmentId), segments.slice(0, 2).map(({ segmentId }) => segmentId));

    // 业务库：无用户消息行、执行固化故事模式并关联意图、意图已完成。
    const facts = readExecutionFacts(fixture);
    assert.equal(facts.userMessageCount, 0);
    assert.equal(facts.dialogueMode, "story");
    assert.equal(facts.storyIntentId, intent.intentId);
    assert.equal(facts.replyContent, content);
    const intentStatus = withStorage(fixture, (storage) =>
      (
        storage.business.db
          .prepare("SELECT status FROM story_continue_intents WHERE intent_id = ?")
          .get(intent.intentId) as { status: string } | undefined
      )?.status,
    );
    assert.equal(intentStatus, "completed");

    // SSE：完成事件带意图编号，可供前端关联本轮。
    const completion = withStorage(fixture, (storage) => {
      const rows = storage.business.db
        .prepare(
          "SELECT payload_json FROM execution_stream_events WHERE role_id = ? AND event_type = 'message_completed' ORDER BY stream_event_id DESC LIMIT 1",
        )
        .all(fixture.roleId) as Array<{ payload_json: string }>;
      return rows[0]?.payload_json ?? "";
    });
    assert.match(completion, new RegExp(intent.intentId));
    assert.match(completion, /story_continue/);

    // 模型输入补足了内部续写提示，而非伪造用户消息。
    const request = (fixture.model as unknown as {
      requests: Array<{
        messages: Array<{ role: string; content: string }>;
        turnContext?: string;
      }>;
    }).requests[0];
    assert.ok(request);
    assert.equal(request!.messages.at(-1)?.role, "user");
    assert.equal(request!.messages.at(-1)?.content, STORY_CONTINUE_INPUT);
    assert.match(request!.turnContext ?? "", /自动推进/);
    // 自动推进默认写成多段充实叙述，但不设硬性字数门槛。
    assert.match(request!.turnContext ?? "", /几段自然分段、彼此连贯且内容充实/);
    assert.match(request!.turnContext ?? "", /旁白、对白、动作与环境/);
    assert.match(request!.turnContext ?? "", /没有硬性字数要求/);
    assert.match(request!.turnContext ?? "", /不要替用户决定言行/);
  } finally {
    await fixture.close();
  }
});

test("故事模式普通续写使用多段叙述提示，与自动推进区别", async () => {
  const fixture = createFixture([
    [
      { type: "text_delta", text: "她把窗合上了一半。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const sent = await api(base, "POST", messageRoute(fixture), {
      content: "继续。",
      submissionId: randomUUID(),
    });
    assert.equal(sent.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const request = (fixture.model as unknown as {
      requests: Array<{ turnContext?: string }>;
    }).requests[0];
    assert.ok(request);
    assert.match(request!.turnContext ?? "", /当前是故事模式：/);
    assert.match(request!.turnContext ?? "", /几段自然分段、彼此连贯且内容充实/);
    assert.match(request!.turnContext ?? "", /旁白、对白、动作与环境/);
    assert.match(request!.turnContext ?? "", /没有硬性字数要求/);
    assert.match(request!.turnContext ?? "", /不要替用户决定言行/);
    assert.doesNotMatch(request!.turnContext ?? "", /自动推进/);
  } finally {
    await fixture.close();
  }
});

test("故事自动推进成功登记观察批次：只含真实助手回复，不伪造用户消息", async () => {
  const fixture = createFixture([
    [
      { type: "text_delta", text: "她点亮了桌上的灯。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const submitted = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(submitted.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const observed = withStorage(fixture, (storage) => {
      const db = storage.business.db;
      const batch = db
        .prepare(
          "SELECT after_seq AS afterSeq, up_to_seq AS upToSeq, message_count AS messageCount FROM observed_dialogue_batches WHERE role_id = ?",
        )
        .get(fixture.roleId) as
        | { afterSeq: number; upToSeq: number; messageCount: number }
        | undefined;
      const members = db
        .prepare(
          `SELECT m.message_id AS messageId, m.sender AS sender, m.content AS content,
                  m.sequence AS sequence
             FROM observed_dialogue_members j
             JOIN messages m ON m.message_id = j.message_id
            WHERE j.batch_id = (
              SELECT batch_id FROM observed_dialogue_batches WHERE role_id = ? LIMIT 1
            )
            ORDER BY m.sequence`,
        )
        .all(fixture.roleId) as Array<{
        messageId: string;
        sender: string;
        content: string;
        sequence: number;
      }>;
      const reply = db
        .prepare(
          "SELECT message_id AS messageId, sequence FROM messages WHERE window_id = ? AND sender = 'assistant' ORDER BY sequence DESC LIMIT 1",
        )
        .get(fixture.windowId) as
        | { messageId: string; sequence: number }
        | undefined;
      const userMessages = db
        .prepare(
          "SELECT COUNT(*) AS count FROM messages WHERE window_id = ? AND sender = 'user'",
        )
        .get(fixture.windowId) as { count: number };
      return { batch, members, reply, userMessages };
    });

    assert.ok(observed.batch);
    assert.ok(observed.reply);
    assert.equal(observed.batch.messageCount, 1);
    assert.equal(observed.batch.afterSeq, observed.reply.sequence - 1);
    assert.equal(observed.batch.upToSeq, observed.reply.sequence);
    // 批次成员只有真实助手回复，没有空或伪造的用户 messageId。
    assert.deepEqual(
      observed.members.map((member) => [member.sender, member.content]),
      [["assistant", "她点亮了桌上的灯。"]],
    );
    assert.equal(observed.members[0]!.messageId, observed.reply.messageId);
    assert.equal(observed.userMessages.count, 0);
  } finally {
    await fixture.close();
  }
});

test("故事自动推进 submissionId 幂等：重复提交不新建执行", async () => {
  const fixture = createFixture([
    [
      { type: "text_delta", text: "她把书放回原处。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const submissionId = randomUUID();

    const first = await api(base, "POST", storyRoute(fixture), { submissionId });
    const second = await api(base, "POST", storyRoute(fixture), { submissionId });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(
      (second.body.intent as { intentId: string }).intentId,
      (first.body.intent as { intentId: string }).intentId,
    );

    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const counts = withStorage(fixture, (storage) => {
      const db = storage.business.db;
      return {
        executions: (
          db.prepare("SELECT COUNT(*) AS count FROM executions WHERE role_id = ?")
            .get(fixture.roleId) as { count: number }
        ).count,
        intents: (
          db.prepare(
            "SELECT COUNT(*) AS count FROM story_continue_intents WHERE role_id = ?",
          ).get(fixture.roleId) as { count: number }
        ).count,
        userMessages: (
          db.prepare(
            "SELECT COUNT(*) AS count FROM messages WHERE window_id = ? AND sender = 'user'",
          ).get(fixture.windowId) as { count: number }
        ).count,
      };
    });
    assert.equal(counts.executions, 1);
    assert.equal(counts.intents, 1);
    assert.equal(counts.userMessages, 0);
  } finally {
    await fixture.close();
  }
});

test("执行使用开始时的故事模式快照，运行中切回普通不影响本轮", async () => {
  const model = new GatedChatModel();
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);

    const submitted = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(submitted.status, 201);
    await model.started.promise;

    // 执行开始后切回普通模式：本轮仍按开始时的故事快照收尾；
    // 新触发的空输入续写被模式守卫拒绝。
    const back = await api(base, "PATCH", settingsRoute(fixture), {
      dialogueMode: "chat",
    });
    assert.equal(back.status, 200);
    const rejected = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(rejected.status, 409);
    assert.equal(errorCode(rejected), "STORY_MODE_REQUIRED");

    model.release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const facts = readExecutionFacts(fixture);
    assert.equal(facts.userMessageCount, 0);
    assert.equal(facts.dialogueMode, "story");
    assert.equal(facts.replyContent, "旧回复");
    assert.match(
      model.requests[0]?.turnContext ?? "",
      /自动推进/,
    );
  } finally {
    model.release.resolve();
    await fixture.close();
  }
});

test("重启后只按持久化意图即可重新调度并续写", async () => {
  const fixture = createFixture([
    [
      { type: "text_delta", text: "她循着旧地图继续往前。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    // 模拟进程在意图已持久化、尚未执行时退出：只写库，不经过提交入口调度。
    withStorage(fixture, (storage) => {
      storage.business.updateWindowSettings({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        dialogueMode: "story",
        storyAutoContinue: true,
      });
      new ConversationStore(
        storage.business.db,
        fixture.roleId,
        "Asia/Shanghai",
      ).createStoryContinueIntent({
        windowId: fixture.windowId,
        submissionId: randomUUID(),
        now: new Date().toISOString(),
      });
    });

    fixture.app.conversation.recoverOnStartup();
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const page = (await api(
      await start(fixture),
      "GET",
      `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`,
    )).body;
    const items = page.items as Array<{ sender: string; content: string }>;
    assert.equal(items.filter((item) => item.sender === "user").length, 0);
    assert.deepEqual(
      items.filter((item) => item.sender === "assistant").map((item) => item.content),
      ["她循着旧地图继续往前。"],
    );
  } finally {
    await fixture.close();
  }
});

test("失败续写原位重试：复用同一意图编号且不伪造用户消息", async () => {
  const model = new FailThenContinueStoryModel("她继续沿着河岸走。");
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const submissionId = randomUUID();
    const submitted = await api(base, "POST", storyRoute(fixture), { submissionId });
    assert.equal(submitted.status, 201);
    const intentId = (submitted.body.intent as { intentId: string }).intentId;
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const failed = readIntentFacts(fixture, intentId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.executions, 1);

    const retried = await api(base, "POST", retryRoute(fixture), { intentId });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.requeued, true);
    assert.equal(retried.body.duplicate, false);
    assert.equal(
      (retried.body.intent as { intentId: string }).intentId,
      intentId,
    );
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const after = readIntentFacts(fixture, intentId);
    assert.equal(after.status, "completed");
    // 同一条意图原地重试，不新建意图、不写伪造用户消息，也不并发多跑一轮。
    assert.equal(after.count, 1);
    assert.equal(after.executions, 2);
    assert.equal(after.userMessages, 0);
    assert.deepEqual(after.assistants, ["她继续沿着河岸走。"]);

    // 已完成的续写保持完成：再次点击只返回过期，不复活旧轮。
    const again = await api(base, "POST", retryRoute(fixture), { intentId });
    assert.equal(again.status, 409);
    assert.equal(errorCode(again), "STORY_RETRY_STALE");
    assert.equal(readIntentFacts(fixture, intentId).status, "completed");
  } finally {
    await fixture.close();
  }
});

test("失败续写重试重复点击：排队或执行中不再启动第二次", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const model = new FailThenContinueStoryModel("第二次续写成功。", started, release);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const submitted = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(submitted.status, 201);
    const intentId = (submitted.body.intent as { intentId: string }).intentId;
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(readIntentFacts(fixture, intentId).status, "failed");

    const first = await api(base, "POST", retryRoute(fixture), { intentId });
    assert.equal(first.status, 200);
    assert.equal(first.body.requeued, true);
    await started.promise;

    const second = await api(base, "POST", retryRoute(fixture), { intentId });
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.requeued, false);
    assert.equal(
      (second.body.intent as { intentId: string }).intentId,
      intentId,
    );

    release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const after = readIntentFacts(fixture, intentId);
    assert.equal(after.status, "completed");
    assert.equal(after.count, 1);
    assert.equal(after.executions, 2);
    assert.equal(after.userMessages, 0);
    assert.deepEqual(after.assistants, ["第二次续写成功。"]);
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("失败续写后出现更新轮次：旧意图重试返回过期且不再执行", async () => {
  const model = new FailThenContinueStoryModel("新的对话回复。");
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const submitted = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(submitted.status, 201);
    const intentId = (submitted.body.intent as { intentId: string }).intentId;
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(readIntentFacts(fixture, intentId).status, "failed");

    // 用户发来新话，形成比失败续写更新的轮次并正常完成。
    const sent = await api(base, "POST", messageRoute(fixture), {
      content: "我们换个话题。",
      submissionId: randomUUID(),
    });
    assert.equal(sent.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const before = readIntentFacts(fixture, intentId);
    assert.equal(before.executions, 2);
    assert.deepEqual(before.assistants, ["新的对话回复。"]);

    const retried = await api(base, "POST", retryRoute(fixture), { intentId });
    assert.equal(retried.status, 409);
    assert.equal(errorCode(retried), "STORY_RETRY_STALE");
    // 旧失败意图保持原状，没有被复活成越序的新一轮。
    const after = readIntentFacts(fixture, intentId);
    assert.equal(after.status, "failed");
    assert.equal(after.executions, 2);
    assert.deepEqual(after.assistants, ["新的对话回复。"]);
  } finally {
    await fixture.close();
  }
});

test("消息快照恢复失败续写意图：整页重载一致，新用户消息后隐藏", async () => {
  const model = new FailThenContinueStoryModel("新的对话回复。");
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const submitted = await api(base, "POST", storyRoute(fixture), {
      submissionId: randomUUID(),
    });
    assert.equal(submitted.status, 201);
    const intentId = (submitted.body.intent as { intentId: string }).intentId;
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(readIntentFacts(fixture, intentId).status, "failed");

    // 模拟整页重载后的两次消息快照读取：仍投射同一条失败意图与错误码。
    const first = (await api(base, "GET", messageRoute(fixture))).body
      .storyRetry as { intentId: string; errorCode: string | null } | null;
    assert.equal(first?.intentId, intentId);
    assert.equal(first?.errorCode, "MODEL_REQUEST_FAILED");
    const reloaded = (await api(base, "GET", messageRoute(fixture))).body
      .storyRetry as { intentId: string; errorCode: string | null } | null;
    assert.deepEqual(reloaded, first);

    // 新用户消息形成更新轮次后，旧失败意图不再投射。
    const sent = await api(base, "POST", messageRoute(fixture), {
      content: "我们换个话题。",
      submissionId: randomUUID(),
    });
    assert.equal(sent.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(
      (await api(base, "GET", messageRoute(fixture))).body.storyRetry,
      null,
    );
  } finally {
    await fixture.close();
  }
});
