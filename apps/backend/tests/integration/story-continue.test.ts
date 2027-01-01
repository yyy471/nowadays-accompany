import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { rebuildStoryProgress } from "../../src/application/conversation/story-progress.js";
import { projectStoryProgress } from "../../src/domain/story-progress.js";
import { STORY_AUTO_CONTINUE_PROMPT_TEXT, STORY_MODE_PROMPT_TEXT } from "../../src/domain/dialogue-preset.js";
import { sceneFields } from "../../src/domain/scene-field-overlay.js";
import { STORY_CONTINUE_INPUT } from "../../src/application/conversation/conversation-prompt-builder.js";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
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
import { api, errorCode, start } from "../fixtures/fixture-http.js";

/**
 * DL-203：无用户消息的故事自动推进（story continue）后端主链。
 *
 * 覆盖模式/开关拒绝、成功落库与 SSE 意图关联、无需用户消息气泡、
 * submissionId 幂等、开始时对话模式快照以及重启后可重新调度。
 */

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
    assert.equal((initialPresets.body.items as unknown[]).length, 3);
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
    assert.equal(listed.find((item) => item.id === presetId)?.name, "雨夜");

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
    assert.match(requests[0]?.system ?? "", /让 阿澄 低声回答 你/u);
    assert.doesNotMatch(requests[0]?.system ?? "", /用一句话/u);
    assert.doesNotMatch(requests[0]?.turnContext ?? "", /让 阿澄 低声回答/u);

    // 另一扇直聊窗口同样自动继承角色预设。
    await submit(second.windowId, "另一个窗口");
    assert.match(requests[1]?.system ?? "", /让 阿澄 低声回答 你/u);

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

test("故事进度按正式原件重建，动态区保留未决问题，不重复已送达的叙述", async () => {
  const fixture = createFixture(["窑门缝里透出红光。你愿意守下半夜吗？","她给炉膛添了些松枝。"].map(text => [
    {type:"text_delta",text}, {type:"completed",stopReason:"stop"},
  ]));
  try {
    await enableStory(await start(fixture),fixture);
    for (let n=0;n<2;n++) {
      fixture.app.conversation.submitStoryContinue(fixture.roleId,fixture.windowId,{submissionId:randomUUID()});
      await fixture.app.conversation.waitForIdle(fixture.roleId);
    }
    const [first,second] = (fixture.model as ScriptedChatModel).requests;
    assert.ok(first && second);
    assert.equal(first.system,second.system);
    assert.doesNotMatch(second.system,/【故事进度】/);
    assert.match(second.turnContext ?? "",/【故事进度】待玩家决定.*你愿意守下半夜吗/);
    assert.ok(second.messages.some(m => m.role === "assistant" && m.content.includes("窑门缝里透出红光")));
    assert.doesNotMatch(second.turnContext ?? "", /窑门缝里透出红光/u);
    assert.ok(second.turnContext?.includes(STORY_AUTO_CONTINUE_PROMPT_TEXT));
    assert.match(second.turnContext ?? "", /没拿定主意.*不替玩家.*选择/u);
    withStorage(fixture,({business:{db}}) => {
      const row = db.prepare("SELECT * FROM story_progress_projections").get() as Record<string,unknown>;
      assert.equal(row.active_thread_ids_json,"[]");
      assert.equal(row.source_sequence,1);
      db.exec("UPDATE messages SET deleted_at='x' WHERE sequence=1; DELETE FROM story_progress_projections");
      const p = rebuildStoryProgress(db,fixture.roleId,fixture.windowId,new Date().toISOString());
      assert.equal(p.sourceSequence,2);
      assert.deepEqual(p.pendingPlayerChoices,[]);
      assert.doesNotMatch(JSON.stringify(p),/守下半夜吗/);
    });
  } finally { await fixture.close(); }
});

test("普通卡的剧情时钟随已发表片段保留，中断时不带出未完成的打算", async t => {
  const model = new ScriptedChatModel([[
    { type: "text_delta", text: "“南面的梯田留着种荞麦。”" },
    { type: "text_delta", text: "至于那批麦秸我准备" },
    { type: "completed", stopReason: "length", incomplete: true },
  ], [
    { type: "text_delta", text: "“等开春再看。”" },
    { type: "completed", stopReason: "stop" },
  ]]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  const { roleId, windowId, app } = f;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story", storyAutoContinue: true });
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, {
    expectedVersion: version, state: { ...state, timeAndScene: { ...state.timeAndScene, storyTime: "第6天午后" } },
  });
  app.conversation.submitMessage(roleId, windowId, {
    submissionId: randomUUID(), sourcePlatform: "nowadays", content: "河滩上那两亩我来管。",
  });
  await app.conversation.waitForIdle(roleId);
  assert.equal(app.services.messages.list(roleId, windowId, null, 20).items.at(-1)?.status, "interrupted");
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  const next = model.requests.at(-1)!;
  assert.match(JSON.stringify(next.messages), /河滩上那两亩.*南面的梯田/u);
  assert.doesNotMatch(JSON.stringify(next), /麦秸/u);
});

test("配角表态写入正文后，续写仍把选择留给玩家本人", async t => {
  const model = new ScriptedChatModel([
    "“你愿意收这笔定金吗？”", "账房把银锭拿了回去。", "门边的灯晃了一下。",
  ].map(text => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]));
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story", storyAutoContinue: true });
  for (const content of ["来客在门边。", "掌柜说：“我不要收这笔定金。”"]) {
    app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays", content });
    await app.conversation.waitForIdle(roleId);
  }
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  const next = model.requests.at(-1)!;
  assert.match(JSON.stringify(next.messages), /掌柜说.*我不要收这笔定金/u);
  assert.match(next.turnContext ?? "", /【故事进度】待玩家决定.*愿意收这笔定金/u);
  assert.doesNotMatch(next.turnContext ?? "", /玩家已拒绝或暂缓/u);
});

test("重新生成回复不复活玩家已经拒绝的选择，也不保留被替换的追问", async t => {
  const model = new ScriptedChatModel([
    "“你愿意收这笔定金吗？”", "“那你要不要看仓单？”", "“我叫账房收回去。”", "“账本在这儿。”",
  ].map(text => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]));
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story", storyAutoContinue: true });
  for (const content of ["客人到了。", "我不收。"]) {
    app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays", content });
    await app.conversation.waitForIdle(roleId);
  }
  const last = app.services.messages.list(roleId, windowId, null, 20).items.at(-1)!;
  app.conversation.regenerateLatestReply(roleId, windowId, last.messageId);
  await app.conversation.waitForQuiescent(roleId);
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  const next = model.requests.at(-1)!;
  assert.match(next.turnContext ?? "", /玩家已拒绝或暂缓.*收这笔定金.*我不收/u);
  assert.doesNotMatch(JSON.stringify(next), /看仓单|待玩家决定/u);
  assert.match(JSON.stringify(next.messages), /账房收回去/u);
});

test("故事只采纳已启用且已确认的场景字段，待核与禁用状态不经续写投影泄露", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const {roleId,windowId} = fixture;
  withStorage(fixture,({business:{db}}) => {
    const now = new Date().toISOString();
    const ledger = new SceneLedgerStore(db,roleId);
    const state = ledger.getWindowState(windowId,"story").state;
    state.timeAndScene.location = "清风书局";
    ledger.saveWindowState({windowId,state,now});
    db.prepare(`INSERT OR REPLACE INTO scene_field_versions
      (window_id,field_key,role_id,revision,manual_revision,source_sequence,status,updated_at)
      VALUES (?,'place',?,1,0,0,'confirmed',?)`).run(windowId,roleId,now);
    const rebuild = (enabled: boolean, uncertain: string[] = []) =>
      rebuildStoryProgress(db,roleId,windowId,now,new Set(enabled ? ["time_and_scene"] : []),uncertain);
    assert.match(JSON.stringify(rebuild(true).recentChanges),/清风书局/);
    assert.deepEqual(rebuild(false).recentChanges,[]);
    assert.deepEqual(rebuild(true,["place"]).recentChanges,[]);
    db.exec("UPDATE scene_field_versions SET status='uncertain' WHERE field_key='place'");
    assert.deepEqual(rebuild(true).recentChanges,[]);
  });
});

test("输入期间只保留一条未领取续写，真实来信原子取消，重复提交不误取消", async () => {
  const fixture = createFixture([]);
  try {
    await enableStory(await start(fixture),fixture);
    const {roleId,windowId,app:{conversation:c}} = fixture;
    c.updateInputState({roleId,windowId,clientId:"test",typing:true});
    const first = c.submitStoryContinue(roleId,windowId,{submissionId:randomUUID()});
    const second = c.submitStoryContinue(roleId,windowId,{submissionId:randomUUID()});
    assert.equal(second.intent.intentId,first.intent.intentId);
    const input = {submissionId:randomUUID(),content:"等一下",sourcePlatform:"nowadays" as const};
    c.submitMessage(roleId,windowId,input);
    assert.equal(readIntentFacts(fixture,first.intent.intentId).status,"superseded");
    const third = c.submitStoryContinue(roleId,windowId,{submissionId:randomUUID()});
    c.submitMessage(roleId,windowId,input);
    assert.equal(readIntentFacts(fixture,third.intent.intentId).status,"pending");
  } finally { await fixture.close(); }
});

test("重放已完成的续写意图不解除后来消息的失败阻塞", async t => {
  const fixture = createFixture([
    [{ type: "text_delta", text: "雨停了。" }, { type: "completed", stopReason: "stop" }],
    () => { throw Error("offline failure"); },
  ]);
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  withStorage(fixture, ({ business }) => business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", storyAutoContinue: true,
  }));
  const intent = { submissionId: randomUUID() };
  app.conversation.submitStoryContinue(roleId, windowId, intent);
  await app.conversation.waitForIdle(roleId);
  app.conversation.submitMessage(roleId, windowId, {
    submissionId: randomUUID(), content: "我打开了门。", sourcePlatform: "nowadays",
  });
  await app.conversation.waitForIdle(roleId);
  const failed = () => app.services.messages.list(roleId, windowId, null, 20).failedReply;
  const target = failed();
  assert.ok(target);
  const replay = app.conversation.submitStoryContinue(roleId, windowId, intent);
  assert.equal(replay.intent.status, "completed");
  assert.equal(replay.duplicate, true);
  app.conversation.wakePendingWork(roleId);
  await app.conversation.waitForIdle(roleId);
  assert.deepEqual(failed(), target);
});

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
  const content = "拉链卡在了拐角。“先别拽，夹着布了。”\n她把箱子放平。";
  const fixture = createFixture([
    [
      { type: "text_delta", text: "拉链卡在了拐角。“先别拽，" },
      { type: "text_delta", text: "夹着布了。”\n她把箱子放平。" },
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
      ["narration", "拉链卡在了拐角。"],
      ["speech", "先别拽，夹着布了。"],
      ["narration", "她把箱子放平。"],
    ]);
    // 首次发布只包含已闭合的旁白，随后追加完整台词与动作。终态沿用原句段 ID。
    const streamed = withStorage(fixture, ({ business }) => business.db.prepare(
      "SELECT payload_json FROM execution_stream_events WHERE role_id = ? AND event_type = 'message_segments' " +
      "AND json_extract(payload_json, '$.partial') = 1 ORDER BY stream_event_id",
    ).all(fixture.roleId) as { payload_json: string }[]).map(({ payload_json }) =>
      (JSON.parse(payload_json).segments as { segmentId: string }[]).map(segment => segment.segmentId));
    assert.deepEqual(streamed[0], [segments[0]!.segmentId]);
    assert.deepEqual(streamed.flat(), segments.map(segment => segment.segmentId));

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
        system: string;
        messages: Array<{ role: string; content: string }>;
        turnContext?: string;
      }>;
    }).requests[0];
    assert.ok(request);
    assert.equal(request!.messages.at(-1)?.role, "user");
    assert.equal(request!.messages.at(-1)?.content, STORY_CONTINUE_INPUT);
    assert.doesNotMatch(request!.system, /自动推进/);
    assert.match(request!.turnContext ?? "", /自动推进/);
    assert.ok(request!.turnContext?.includes(STORY_AUTO_CONTINUE_PROMPT_TEXT));
    assert.match(request!.turnContext ?? "", /避免复述旧段/);
    assert.ok(request!.system.includes(STORY_MODE_PROMPT_TEXT));
    assert.match(request!.system, /本轮的节奏与篇幅/u);
  } finally {
    await fixture.close();
  }
});

test("故事模式普通续写保留小说叙事，默认不规定段落数量，与自动推进区别", async () => {
  const fixture = createFixture([
    [
      { type: "text_delta", text: "她把砂糖推了回去。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    const base = await start(fixture);
    await enableStory(base, fixture);
    const sent = await api(base, "POST", messageRoute(fixture), {
      content: "只写她尝完这口杏仁茶的反应。",
      submissionId: randomUUID(),
    });
    assert.equal(sent.status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const request = (fixture.model as unknown as {
      requests: Array<{ system: string; turnContext?: string }>;
    }).requests[0];
    assert.ok(request);
    assert.ok(request!.system.includes(STORY_MODE_PROMPT_TEXT));
    assert.match(request!.system, /小说叙述/u);
    assert.doesNotMatch(request!.system, /写成几段|用数段|两三个紧凑段落/u);
    assert.doesNotMatch(request!.system, /自动推进/);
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
    assert.doesNotMatch(model.requests[0]?.system ?? "", /自动推进/);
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


test("排雷回归：故事续写复用正式场景投影，隐藏过期动作、待核地点旧站位与配角私密潜台词", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const { roleId, windowId } = fixture;
  withStorage(fixture, ({ business }) => {
    const { db } = business;
    const now = new Date().toISOString();
    const ledger = new SceneLedgerStore(db, roleId);
    const state = ledger.getWindowState(windowId, "story").state;
    state.timeAndScene.location = "旧站台";
    state.spatialRelations = "并肩站在站台边";
    state.present = [{
      name: "守门人", kind: "npc", position: "旧站台", action: "点了一下头",
      holding: "", appearanceDelta: "", mood: "紧张", subtext: "未说出口的私密潜台词",
    }];
    ledger.saveWindowState({ windowId, state, now });
    for (const [key, status] of [
      ["place", "uncertain"],
      ["spatial", "confirmed"],
      ["present:npc:guard", "confirmed"],
    ] as const) {
      db.prepare(`INSERT OR REPLACE INTO scene_field_versions
        (window_id,field_key,role_id,revision,manual_revision,source_sequence,status,updated_at)
        VALUES (?,?,?,1,0,0,?,?)`).run(windowId, key, roleId, status, now);
    }
    for (const key of sceneFields(state).keys()) {
      if (key.startsWith("present:") || key.startsWith("position:") || key.startsWith("action:")) {
        db.prepare(`INSERT OR REPLACE INTO scene_field_versions
          (window_id,field_key,role_id,revision,manual_revision,source_sequence,status,updated_at)
          VALUES (?,?,?,1,0,0,'confirmed',?)`).run(windowId, key, roleId, now);
      }
    }
    const progress = rebuildStoryProgress(db, roleId, windowId, now, new Set(["time_and_scene", "present_and_spatial"]), ["place"]);
    const dump = JSON.stringify(progress.recentChanges);
    assert.doesNotMatch(dump, /点了一下头|旧站台|并肩站在站台边|未说出口的私密潜台词/u);

    // P2-05：较早消息(#2)的地点仍待核，但较新消息(#4)已确认新地点时，续写投影与直聊一致保留新地点与站位
    state.timeAndScene.location = "新茶馆";
    state.present = [{
      name: "角色", kind: "role", position: "靠窗座位", action: "倒茶",
      actionOngoing: true, holding: "", appearanceDelta: "", mood: "平静", subtext: "",
    }];
    ledger.saveWindowState({ windowId, state, now });
    const exec = business.createExecution({ roleId, windowId, triggerType: "user_message" });
    db.prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?").run(exec.executionId);
    const convStore = new ConversationStore(db, roleId, "Asia/Shanghai");
    const m2 = convStore.insertAssistantMessage({
      windowId, content: "她走向老站台。", status: "completed", executionId: exec.executionId, now,
    });
    db.prepare(`INSERT OR REPLACE INTO scene_extraction_jobs
      (message_id,execution_id,role_id,window_id,sequence,dialogue_mode,binding_key,source_key,reply_key,
       stage_entry_id,definition_revision,preset_version,version,expected_version,reset_scene,protect_place,status,created_at,updated_at)
      VALUES (?,?,?,?,?,'story','00000000000000000000000000000000',
              '0000000000000000000000000000000000000000000000000000000000000000',
              '0000000000000000000000000000000000000000000000000000000000000000',
              '',1,1,1,1,0,0,'pending',?,?)`).run(m2.messageId, exec.executionId, roleId, windowId, m2.sequence, now, now);
    db.prepare(`INSERT OR REPLACE INTO pending_scene_fields
      (message_id,field_key,role_id,window_id,sequence,stage_entry_id,definition_revision,preset_version,base_revision,base_manual_revision,operation,status,created_at,updated_at)
      VALUES (?,'place',?,?,?,'',1,1,1,0,'replace','pending',?,?)`).run(m2.messageId, roleId, windowId, m2.sequence, now, now);
    for (const key of ["place", "position:role"]) {
      db.prepare(`INSERT OR REPLACE INTO scene_field_versions
        (window_id,field_key,role_id,revision,manual_revision,source_sequence,status,updated_at)
        VALUES (?,?,?,2,0,?,'confirmed',?)`).run(windowId, key, roleId, m2.sequence + 2, now);
    }
    const fresh = rebuildStoryProgress(db, roleId, windowId, now, new Set(["time_and_scene", "present_and_spatial"]), []);
    const freshDump = JSON.stringify(fresh.recentChanges);
    assert.match(freshDump, /新茶馆/u);
    assert.match(freshDump, /靠窗座位/u);

    // P1-3：超长否定单句不被 slice(-150) 截成肯定句
    const longNeg = "我不同意这个方案，" + "因为细节尚需进一步核对确认。".repeat(20);
    const projected = projectStoryProgress(windowId, [
      { sender: "user", sequence: 10, content: longNeg, createdAt: now, status: "received" },
    ], 1, [], []);
    assert.ok(projected.recentChanges[0]?.startsWith("玩家节选 我不同意"));

    // 阶段三 #10：StoryProgressStore 按渠道隔离，已完成处理的手机消息也不得污染或抹除现场待玩家选择（Codex M10-1）
    const mScene = convStore.insertAssistantMessage({
      windowId, content: "灯塔门虚掩着。你愿意上去看看吗？", status: "completed", channel: "scene", executionId: exec.executionId, now,
    });
    assert.ok(mScene.messageId);
    const phoneSubmission = business.submitMessage(roleId, windowId, {
      content: "好，我决定去买了。", channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    db.prepare("UPDATE messages SET status='processed' WHERE message_id=?").run(phoneSubmission.message.messageId);
    const phoneReply = convStore.insertAssistantMessage({
      windowId, content: "那你早点回。", status: "completed", channel: "phone", executionId: exec.executionId, now,
    });
    assert.ok(phoneReply.messageId);
    const sceneProgress = rebuildStoryProgress(db, roleId, windowId, now, new Set(), [], "scene");
    assert.deepEqual(sceneProgress.pendingPlayerChoices, ["你愿意上去看看吗？"]);
    assert.doesNotMatch(JSON.stringify(sceneProgress.recentChanges), /早点回|决定去买了/);
  });
});
