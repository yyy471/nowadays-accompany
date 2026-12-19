import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { standardScripts } from "../../scripts/eval/rp-standard-scripts.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ConversationOutputDelivery } from "../../src/application/conversation/conversation-output-delivery.js";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { groundedGoal } from "../../src/domain/goal-evidence.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, createFixtureWithModel, deferred, ScriptedChatModel, type Fixture } from "../fixtures/conversation-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import { teaEvidence } from "../fixtures/interaction-evidence.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const page = ({ app, roleId, windowId }: Fixture) => app.services.messages.list(roleId, windowId, 0, 200);
function submit({ app, roleId, windowId }: Fixture, content: string, channel: "scene" | "phone" = "scene") {
  return app.conversation.submitMessage(roleId, windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
}
async function send(f: Fixture, content: string, channel: "scene" | "phone" = "scene") {
  submit(f, content, channel);
  await f.app.conversation.waitForQuiescent(f.roleId);
  const result = page(f);
  assert.equal(result.items.at(-1)?.status, "completed", JSON.stringify({ content, failed: result.failedReply,
    count: result.items.length, last: result.items.at(-1)?.sequence }));
}
async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("RP_RUNTIME_TIMEOUT " + check);
}
function fixture(t: TestContext, scripts: ModelEvent[][]) {
  const f = createFixture(scripts);
  t.after(() => f.close());
  return f;
}

test("RP-01 极简卡首轮只发布正文，不泄漏跨片思考或内部演出指令", async t => {
  const script = standardScripts[0];
  const f = fixture(t, [[{ type: "text_delta", text: "<thi" }, { type: "text_delta", text: "nk>内部思考</think>[[nd:voi" },
    ...reply("ce=平静]]进来吧。")]]);
  f.app.services.roles.updateDefinition(f.roleId, { definition: { text: script.card } });
  await send(f, script.actions[0].text);
  assert.equal(page(f).items.at(-1)?.content, "进来吧。");
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    assert.doesNotMatch(JSON.stringify(new ConversationStore(business.db, f.roleId).listStreamEventsAfter(f.windowId, 0)),
      /内部思考|think|nd:voice/);
  });
});

test("RP-02 三十轮普通生活卡逐轮独占执行，重送同一提交不另起一轮", { timeout: 30_000 }, async t => {
  const script = standardScripts[1];
  let active = 0, peak = 0, calls = 0;
  const f = createFixtureWithModel({ async *stream() {
    peak = Math.max(peak, ++active);
    try { yield* reply("第" + ++calls + "轮，记下了。"); } finally { active--; }
  } });
  t.after(() => f.close());
  f.app.services.roles.updateDefinition(f.roleId, { definition: { text: script.card } });
  for (const action of script.actions) {
    const input = { content: action.text, submissionId: randomUUID(), sourcePlatform: "nowadays" };
    const dispatch = () => f.app.conversation.submitMessage(f.roleId, f.windowId, input);
    assert.equal(dispatch().duplicate, false);
    assert.equal(dispatch().duplicate, true);
    await f.app.conversation.waitForIdle(f.roleId);
  }
  assert.equal(calls, 30);
  assert.equal(peak, 1);
  assert.equal(page(f).items.length, 60);
});

test("RP-03 强风格作者示例保留在请求，私密场记不进入可见历史或下一轮", async t => {
  const script = standardScripts[2];
  const f = fixture(t, [[{ type: "text_delta", text: "<nd-cont" },
    { type: "text_delta", text: "inuity>私密潮汐暗号</nd-continuity>\n潮头一寸。" },
    { type: "completed", stopReason: "stop", rawResponse: { body: "私密潮汐暗号" } }],
    [{ type: "text_delta", text: "灯，低些。" }, { type: "completed", stopReason: "stop",
      rawResponse: { body: "私密续轮" }, continuation: {
        protocol: "anthropic-messages", modelName: "offline", baseUrl: "https://offline.invalid",
        items: [{ type: "text", text: "<nd-continuity>私密续轮</nd-continuity>灯，低些。" }],
      } }]]);
  f.app.services.roles.updateDefinition(f.roleId, { definition: { text: script.card, payload: { stageCardSet: {
    spec: "nowadays.stage-card-bundle/v1", name: "泊舟", defaultStageId: "watch",
    stages: [{ stageId: "watch", title: "值守", order: 1, profile: script.card,
      examples: script.examples.map((assistant, i) => ({ user: "问潮" + i, assistant })) }],
  } } } });
  for (const action of script.actions) await send(f, action.text);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.ok(requests[0]!.system.includes(script.examples[0]));
  const messages = page(f).items;
  assert.deepEqual(messages.filter(m => m.sender === "assistant").map(m => m.content), ["潮头一寸。", "灯，低些。"]);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    const events = db.prepare("SELECT payload_json FROM execution_stream_events").all();
    const raw = db.prepare("SELECT raw_response_json FROM model_calls").all();
    assert.doesNotMatch(JSON.stringify([raw, events, messages, requests[1]!.messages]), /私密潮汐暗号|私密续轮|nd-continuity/);
  });
});

test("RP-04 从真实发布锚点跳句，旧代音频不能覆盖，伪造句段不触发合成", async t => {
  const f = fixture(t, [reply("“才没在等你。”*她转开脸。*“雨伞在门边。”")]);
  await send(f, standardScripts[3].actions[0].text);
  const { app, roleId, windowId } = f;
  const view = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const id = db.prepare("SELECT execution_id FROM execution_outputs WHERE published_ordinal>0").pluck().get() as string;
    return new ConversationStore(db, roleId).outputs.readLatestOutput(id)!;
  });
  const speech = view.units.filter(u => u.kind === "speech");
  assert.equal(speech.length, 2);
  const pending = deferred<void>(), events: string[] = [];
  const synth = t.mock.method(app.services.voice, "synthesizeSegment", async (_role: string, _window: string, id: string) => {
    if (id === speech[0]!.segmentId) await pending.promise;
    return { mediaType: "audio/wav", data: Buffer.from(id) };
  });
  const player = app.services.voice.createPublishedSpeechStreamer(roleId, windowId, {
    enqueue: (id, audio) => events.push(id + "/" + audio.data.toString()),
    clearBuffered: id => events.push("clear/" + id), onSkip: (_, reason) => events.push(reason),
  });
  const play = (generationId: number, segmentId: string) => player.play({ generationId, segmentId,
    executionId: view.executionId, outputEpoch: view.outputEpoch });
  const first = play(1, speech[0]!.segmentId!);
  await play(2, speech[1]!.segmentId!);
  pending.resolve();
  await first;
  assert.deepEqual(events, ["clear/1", "2/" + speech[1]!.segmentId]);
  await assert.rejects(play(3, "draft-segment"), /SPEECH_NOT_PUBLISHED/);
  assert.equal(synth.mock.callCount(), 2);
});

test("RP-05 同窗手机与现场交替保留渠道，短信不含思考、动作或舞台指令", async t => {
  const script = standardScripts[4];
  const f = fixture(t, script.actions.map(a => reply(a.op === "scene" ? "我在这里。" : "收到。 *抬头* <think>暗想</think> [[nd:outfit=便服]]")));
  for (const a of script.actions) await send(f, a.text, a.op);
  const messages = page(f).items.filter(m => m.sender === "assistant");
  assert.deepEqual(messages.map(m => m.channel), ["scene", "phone", "scene", "phone"]);
  assert.deepEqual(messages.filter(m => m.channel === "phone").map(m => m.content), ["收到。", "收到。"]);
  assert.doesNotMatch(JSON.stringify((f.model as ScriptedChatModel).requests.at(-1)!.messages), /暗想|抬头|nd:outfit/);
});

test("RP-06 自动续写被新消息打断，未发布尾部不进入剧情、历史与续轮", { timeout: 15_000 }, async t => {
  const release = deferred<void>(), started = deferred<void>(), requests: ModelRequest[] = [];
  const f = createFixtureWithModel({ async *stream(req) {
    requests.push(req);
    if (requests.length === 2) {
      yield { type: "text_delta", text: "尚未公开的信件草稿" };
      started.resolve();
      await release.promise;
    }
    yield* reply("“我先收好。”");
  } });
  t.after(async () => { release.resolve(); await f.close(); });
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business }) => business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", storyAutoContinue: true,
  }));
  await send(f, "先别拆开。");
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await started.promise;
  submit(f, "等一下，交给失主。");
  release.resolve();
  await app.conversation.waitForQuiescent(roleId);
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify([page(f), app.conversation.getWindowSceneState(roleId, windowId), requests[2]!.messages]),
    /尚未公开的信件草稿/);
  assert.equal(page(f).items.filter(m => m.sender === "assistant").length, 2);
});

test("RP-07 假设不换阶段，触发轮冻结原卡，独立核准后才使用新卡", async t => {
  const actors: string[] = [];
  const f = createFixtureWithModel({ async *stream(req) {
    if (req.system.includes("严格复核器")) {
      const evidence = req.messages[0]!.content.match(/#(\d+) 用户："我亲手把铜钥匙交还给你。"/u);
      yield* reply(JSON.stringify(evidence ? scriptedProof(req.messages[0]!.content, [+evidence[1]!]) : { approved: false }));
    } else {
      actors.push(req.system + req.turnContext);
      yield* reply("“我听着。”");
    }
  } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const s = standardScripts[6];
  app.services.roles.updateDefinition(roleId, { definition: { text: s.card, payload: { stageCardSet: {
    spec: "nowadays.stage-card-bundle/v1", name: "阿澄", defaultStageId: "initial",
    stages: [{ stageId: "initial", title: "试探", order: 1, profile: "柜台蓝色卡片",
      transitions: s.branches.map(({ trigger, exclude }, i) => ({ toStageId: "next" + i, trigger, exclude })) },
      { stageId: "next0", title: "信任", order: 2, profile: "信任后的金色卡片" },
      { stageId: "next1", title: "疏远", order: 3, profile: "疏远后的黑色卡片" }],
  } } } });
  app.conversation.setWindowStage(roleId, windowId, { stageId: "initial" });
  for (const a of s.actions) if ("text" in a) await send(f, a.text);
  assert.equal(actors.length, 3);
  for (const prompt of actors.slice(0, 2)) {
    assert.match(prompt, /柜台蓝色卡片/);
    assert.doesNotMatch(prompt, /金色卡片|黑色卡片/);
  }
  assert.match(actors[2]!, /信任后的金色卡片/);
  assert.doesNotMatch(actors[2]!, /柜台蓝色卡片|黑色卡片/);
});

test("RP-08 以真实原话核验改口、否定和撤回，次日追问不构成完成证据", async t => {
  const f = fixture(t, [reply("好。"), reply("知道了。"), reply("先等等。"), reply("我还没买。")]);
  for (const a of standardScripts[7].actions) {
    if ("text" in a) await send(f, a.text);
    if (a.op === "withdraw") {
      for (let i = 0; i < 2; i++) f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, page(f).items.at(-1)!.messageId);
    }
  }
  const users = page(f).items.filter(m => m.sender === "user");
  assert.deepEqual(users.map(m => m.content), ["明早我去买票。", "改口，我没买票，也不去了。", "昨天说的票到底买了吗？"]);
  const lines = users.map(m => ({ source: "user" as const, sequence: m.sequence, text: m.content }));
  const context = { lines, checkProgress: true };
  const intent = { title: "买票", step: "intent", basis: lines[0]!.text, progress: lines[0]!.text } as const;
  assert.ok(groundedGoal(undefined, intent, { ...context, lines: lines.slice(0, 1) }));
  assert.equal(groundedGoal(undefined, intent, context), undefined);
  for (const { text } of lines) assert.equal(groundedGoal(undefined, {
    title: "买票", step: "done", basis: text, progress: "买票已完成", status: "completed",
  }, context), undefined);
  assert.doesNotMatch(JSON.stringify((f.model as ScriptedChatModel).requests.at(-1)!.messages), /换你去吧/);
});

test("RP-09 四人房点名与在途直聊共用一槽，忙碌后仅领取一次", { timeout: 15_000 }, async t => {
  let active = 0, peak = 0;
  const release = deferred<void>(), started = deferred<void>();
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) { yield* reply("{}"); return; }
    peak = Math.max(peak, ++active);
    try {
      started.resolve();
      await release.promise;
      yield* reply("“可以。”");
    } finally { active--; }
  } });
  t.after(async () => { release.resolve(); await f.close(); });
  const { app, roleId, secondId } = f;
  const { resources, activity, rooms } = app.services;
  const script = standardScripts[8];
  const ids = [roleId, secondId];
  ids.forEach((id, i) => app.services.roles.updateDefinition(id, { definition: { text: script.cast[i]!.card } }));
  for (const { name, card } of script.cast.slice(2)) {
    const extra = createLegacyRole(app, { displayName: name, definition: { text: card } });
    resources.replaceBindings(extra.roleId, [{ resourceId: resources.listBindings(roleId)[0]!.resourceId,
      modelName: "offline-chat", enabled: true, capability: "chat_model" }]);
    activity.resume(extra.roleId);
    ids.push(extra.roleId);
  }
  const { roomId } = rooms.create("码头", ids);
  submit(f, "还在吗？");
  await started.promise;
  rooms.submit(roomId, randomUUID(), "阿澄，你看船还开吗？");
  await until(() => rooms.view(roomId).waitReason === "ROLE_BUSY");
  assert.equal(rooms.isRunning(roleId), false);
  release.resolve();
  await app.conversation.waitForIdle(roleId);
  rooms.input(roomId, "player", false);
  await until(() => rooms.view(roomId).turns[1]?.status === "completed");
  const turns = rooms.view(roomId).turns;
  assert.equal(turns.length, 2);
  assert.equal(turns[1]!.speakerRoleId, roleId);
  assert.equal(peak, 1);
});

test("RP-10 进出场按原见证人封存，隔离房间不能触发主线投递", async t => {
  const requests: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    requests.push(JSON.stringify(req));
    yield* reply(req.system.includes("你是群聊导演") ? "{}" : "好。");
  } });
  t.after(() => f.close());
  const { app, roleId, secondId } = f;
  const { rooms } = app.services;
  const { roomId } = rooms.create("书店", [roleId, secondId], null, "isolated");
  rooms.presence(roomId, randomUUID(), secondId, false);
  rooms.submit(roomId, randomUUID(), "只告诉在场的人，暗号是雾灯七号。");
  await until(() => rooms.view(roomId).turns[1]?.status === "completed");
  requests.length = 0;
  rooms.presence(roomId, randomUUID(), secondId, true);
  rooms.submit(roomId, randomUUID(), "晓枫，能复述刚才的暗号吗？");
  await until(() => rooms.view(roomId).turns[3]?.status === "completed");
  assert.ok(requests.length > 0);
  assert.doesNotMatch(requests.join(""), /雾灯七号/);
  rooms.end(roomId, randomUUID());
  for (const id of [roleId, secondId]) app.roleAccess.withStore(id, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM main_stage_evidence_candidates").pluck().get(), 0);
    const mirrors = db.prepare("SELECT * FROM group_turn_mirrors").all();
    assert.ok(mirrors.length);
    assert.equal(JSON.stringify(mirrors).includes("雾灯七号"), id === roleId);
  });
});

test("RP-11 晚间候选不能重写锁定偏好，跨日整理不能复活删除项", async t => {
  const f = fixture(t, []);
  const { app, roleId, windowId } = f;
  const now = "2026-12-16T13:00:00.000Z";
  const proposal = app.roleAccess.withStore(roleId, ({ business }) => {
    const service = new LearnedPreferenceService(business.db, roleId);
    const p = teaEvidence(business, roleId, windowId);
    const saved = service.propose(p, now)!;
    const locked = service.manage(saved.preferenceId, saved.revision, "lock", now);
    const again = service.propose({ ...p, description: "只喜欢红茶" }, now);
    assert.equal(again?.revision, locked.revision);
    assert.equal(again?.description, p.description);
    service.manage(saved.preferenceId, locked.revision, "delete", now);
    return p;
  });
  app.roleAccess.withStore(roleId, ({ business }) => {
    const next = new LearnedPreferenceService(business.db, roleId);
    assert.equal(next.propose(proposal, "2026-12-17T13:00:00.000Z"), undefined);
    assert.deepEqual(next.list(), []);
    assert.equal(business.db.prepare("SELECT count(*) FROM preference_suppressions").pluck().get(), 1);
  });
});

test("RP-12 长历史中断后重启两次，保留已发布原件一次，草稿和新调用均为零", { timeout: 40_000 }, async t => {
  const history = standardScripts[11].history;
  const f = createFixture(history.filter(row => row.speaker === "阿澄").map(row => reply(row.text)), {
    windowSummaryCompactor: async input => ({
      summaryText: "按顺序整理港口旧信。", coveredUntilSequence: input.targetCoveredUntilSequence,
    }),
  });
  t.after(() => f.close());
  for (const row of history) if (row.speaker === "玩家") await send(f, row.text);
  const { app, roleId, windowId } = f;
  const id = app.roleAccess.withStore(roleId, ({ business }) => {
    business.submitMessage(roleId, windowId, { content: "请记下最后一封。", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    const store = new ConversationStore(business.db, roleId);
    const { execution: { executionId } } = store.beginExecution({ windowId })!;
    const delivery = new ConversationOutputDelivery(store, {
      executionId, windowId, roleName: "阿澄", dialogueMode: "chat", channel: "scene", resume: false, now: () => new Date(),
    });
    delivery.append("最后一封已登记。未发布的秘密", {});
    const view = store.outputs.readLatestOutput(executionId)!;
    assert.equal(view.publishedText, "最后一封已登记。");
    return view.messageId;
  });
  await app.close();
  const model = new ScriptedChatModel([]);
  for (let i = 0; i < 2; i++) {
    const next = createBackendApp(app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => model });
    try {
      const restored = next.services.messages.list(roleId, windowId, null, 200);
      assert.equal(restored.items.length, 122);
      assert.deepEqual(restored.items.filter(m => m.messageId === id).map(m => [m.content, m.status]), [["最后一封已登记。", "interrupted"]]);
      assert.doesNotMatch(JSON.stringify(restored), /未发布的秘密/);
      assert.equal(model.requests.length, 0);
    } finally { await next.close(); }
  }
});
