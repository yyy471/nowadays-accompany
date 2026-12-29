import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { sceneSourceKey } from "../../src/application/conversation/roleplay/scene-output.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import { normalizeWindowSceneState } from "../../src/domain/scene-ledger.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, deferred, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const actorText = "*她走进车站。*";
const hidden = '[[nd:scene]]{"timeAndScene":{"location":"错误地点"},"appendNotes":["未采纳"]}[[/nd:scene]]';
const arrival = { field: "location", value: "车站", source: "R1", quote: "她走进车站" };
const extracted = JSON.stringify({ changes: [arrival] });
const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

async function startTurn(t: TestContext, options: {
  mode?: "shadow" | "assisted" | "deferred" | "inline";
  primary?: ScriptedChatModel;
  auxiliary: ModelPort;
  timeoutMs?: number;
}) {
  const fixture = createFixture([]);
  const { roleId, windowId } = fixture;
  const resourceId = fixture.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
  fixture.app.roleAccess.withStore(roleId, ({ business }) => {
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null);
  });
  await fixture.app.close();
  const primary = options.primary ?? new ScriptedChatModel([reply(actorText + hidden)]);
  const app = createBackendApp(fixture.app.config, {
    disableMemoryRuntime: true, disablePresetAssistant: true,
    ...(options.mode !== "inline" && { sceneExtraction: { mode: options.mode ?? "assisted", resourceId, modelName: "offline-second",
      roleIds: [roleId], timeoutMs: options.timeoutMs ?? 3000 } }),
    modelPortFactory: binding => binding.capability === "scene_extraction" ? options.auxiliary : primary,
  });
  t.after(async () => { await app.close(); await fixture.close(); });
  const submit = (content: string) => app.conversation.submitMessage(roleId, windowId,
    { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
  const ledger = () => app.conversation.getWindowSceneState(roleId, windowId);
  const messages = () => app.services.messages.list(roleId, windowId, 0, 20).items;
  const idle = () => app.conversation.waitForIdle(roleId, 5000);
  return { app, roleId, windowId, primary, submit, ledger, messages, idle };
}

function gatedExtraction() {
  const started = deferred<ModelRequest>();
  const finish = deferred<void>();
  const auxiliary: ModelPort = {
    async *stream(request) {
      started.resolve(request);
      await finish.promise;
      yield* reply(extracted);
    },
  };
  return { auxiliary, started: started.promise, finish: () => finish.resolve() };
}

test("辅助提取全拒绝时仍保留玩家明示的时段，不采纳虚构字段", async t => {
  const auxiliary = new ScriptedChatModel([reply(JSON.stringify({changes: [
    {field: "storyTime", value: "凌晨", source: "U1", quote: "不存在的凌晨"},
  ]}))]);
  const f = await startTurn(t, { auxiliary });
  f.submit("【场景：车站，午后】（我把车票摊开。）“还早吗？”");
  await f.idle();
  assert.equal(auxiliary.requests.length, 1);
  assert.equal(f.ledger().state.timeAndScene.storyTime, "午后");
  assert.equal(f.ledger().lastScenePatchInvalid, true);
});

test("辅助账本跨工具续轮只提取一次净正文，场景与完成事件同次提交", { timeout: 10_000 }, async t => {
  const primary = new ScriptedChatModel([[
    { type: "text_delta", text: "“稍等。”" + hidden },
    { type: "tool_call", callId: "current", name: "state_update", arguments: { patch: { mood: "期待" } } },
    { type: "completed", stopReason: "tool_calls" },
  ], reply("<think>私下想法</think>" + actorText + hidden)]);
  const auxiliary = new ScriptedChatModel([reply(extracted)]);
  const f = await startTurn(t, { primary, auxiliary });
  f.submit("到了吗？");
  await f.idle();
  assert.equal(primary.requests.length, 2);
  for (const request of primary.requests) {
    assert.doesNotMatch(request.system + request.turnContext, /nd:scene|upsertPresent|初始场景状态/);
    assert.match(request.turnContext ?? "", /nd:place/);
    assert.ok(request.tools.some(tool => tool.name === "state_update"));
  }
  assert.equal(auxiliary.requests.length, 1);
  const sources = JSON.parse(auxiliary.requests[0]!.messages[0]!.content).sources;
  assert.deepEqual(sources, { U1: "到了吗？", R1: "“稍等。”" + actorText });
  assert.equal(f.ledger().state.timeAndScene.location, "车站");
  assert.deepEqual(f.ledger().state.notes, []);
  assert.equal(f.ledger().lastScenePatchInvalid, false);
  assert.equal(f.messages().at(-1)?.content, sources.R1);
  f.app.roleAccess.withStore(f.roleId, storage => {
    const store = new ConversationStore(storage.business.db, f.roleId);
    const events = store.listStreamEventsAfter(f.windowId, 0);
    assert.deepEqual(events.filter(e => ["scene_state_updated", "message_completed"].includes(e.type))
      .map(e => e.type), ["scene_state_updated", "message_completed"]);
    const saved = storage.checkpoint.loadLatestCheckpoint(events.at(-1)!.executionId);
    assert.equal(saved?.state.sceneOutput?.mode, "assisted");
    assert.doesNotMatch(JSON.stringify(saved?.state.sceneOutput), /到了吗|车站|私下想法/);
  });
});

test("部分拒绝仍提交通过校验的字段，只有全拒标记无效，计量保留拒绝数", { timeout: 10_000 }, async t => {
  const unsupported = { field: "weather", source: "R1", value: "大雨", quote: "下着大雨" };
  const auxiliary = new ScriptedChatModel([
    reply(JSON.stringify({ changes: [unsupported] })),
    reply(JSON.stringify({ changes: [arrival, unsupported] })),
    reply('{"changes":[]}'),
  ]);
  const primary = new ScriptedChatModel([reply(actorText), reply(actorText), reply("“嗯。”")]);
  const f = await startTurn(t, { primary, auxiliary });
  for (const [question, location, invalid, count] of [
    ["到哪儿了？", "", true, 1],
    ["你再确认一下？", "车站", false, 1],
    ["还在那儿？", "车站", false, 0],
  ] as const) {
    f.submit(question);
    await f.idle();
    const ledger = f.ledger();
    assert.equal(ledger.state.timeAndScene.location, location);
    assert.equal(ledger.state.timeAndScene.weather, "");
    assert.equal(ledger.lastScenePatchInvalid, invalid);
    f.app.roleAccess.withStore(f.roleId, ({ business }) => {
      const raw = business.db.prepare(`SELECT raw_response_json FROM model_calls
        WHERE call_kind = 'other' AND model_name = 'offline-second' ORDER BY rowid DESC LIMIT 1`).pluck().get();
      assert.equal(JSON.parse(String(raw)).rawResponse.rejectedCount, count);
    });
  }
});

test("影子对照隔离主模型的补丁，正式账本只用原内联输出", { timeout: 10_000 }, async t => {
  const auxiliary = new ScriptedChatModel([reply(extracted)]);
  const f = await startTurn(t, { mode: "shadow", auxiliary });
  f.submit("到了吗？");
  await f.idle();
  assert.match(f.primary.requests[0]!.system + f.primary.requests[0]!.turnContext, /nd:scene/);
  assert.equal(JSON.parse(auxiliary.requests[0]!.messages[0]!.content).sources.R1, actorText);
  assert.equal(f.ledger().state.timeAndScene.location, "错误地点");
  assert.deepEqual(f.ledger().state.notes, ["未采纳"]);
});

test("等待期间手改账本，已发布句段照常交付，原候选与换场清理均不能改写新版本", { timeout: 10_000 }, async t => {
  const gate = gatedExtraction();
  const f = await startTurn(t, { auxiliary: gate.auxiliary });
  f.submit("次日，你到了吗？");
  await gate.started;
  try {
    f.app.roleAccess.withStore(f.roleId, ({ business }) => {
      assert.equal(business.db.inTransaction, false);
      const store = new ConversationStore(business.db, f.roleId);
      const active = store.getActiveReply(f.windowId);
      assert.equal(active?.text, actorText);
      const events = store.listStreamEventsAfter(f.windowId, 0);
      assert.ok(events.some(e => e.type === "message_delta"));
      assert.ok(!events.some(e => e.type === "message_completed"));
      const ledger = new SceneLedgerStore(business.db, f.roleId);
      const current = ledger.getWindowState(f.windowId, "chat");
      current.state.timeAndScene.location = "用户指定";
      current.state.userLocked.windowRules = ["新规则"];
      current.state.spatialRelations = "已确认站位";
      ledger.saveWindowState({ windowId: f.windowId, state: current.state, expectedVersion: current.version,
        now: new Date().toISOString() });
    });
  } finally { gate.finish(); }
  await f.idle();
  assert.equal(f.messages().at(-1)?.status, "completed");
  assert.equal(f.messages().at(-1)?.content, actorText);
  const ledger = f.ledger();
  assert.equal(ledger.version, 1);
  assert.equal(ledger.state.timeAndScene.location, "用户指定");
  assert.equal(ledger.state.spatialRelations, "已确认站位");
  assert.deepEqual(ledger.state.userLocked.windowRules, ["新规则"]);
  assert.deepEqual(ledger.state.notes, []);
});

test("辅助超时只使本轮提取失败，正文完成一次，迟到的有效提取也不补写", { timeout: 10_000 }, async t => {
  const gate = gatedExtraction();
  const f = await startTurn(t, { auxiliary: gate.auxiliary, timeoutMs: 50 });
  const before = normalizeWindowSceneState({
    present: [
      { name: "旅人", kind: "role", holding: "车票", action: "排队", actionOngoing: true, position: "检票口" },
      { name: "用户", kind: "protagonist", holding: "背包" },
    ],
    userLocked: { windowRules: ["留在站内"] },
    goals: [{ title: "等车", status: "active", progress: "正在等车" }],
  });
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state: before, expectedVersion: f.ledger().version });
  f.submit("到了吗？");
  const request = await gate.started;
  try {
    await f.idle();
    assert.equal(request.signal?.aborted, true);
    assert.equal(f.primary.requests.length, 1);
    assert.deepEqual(f.messages().filter(m => m.sender === "assistant").map(m => [m.content, m.status]),
      [[actorText, "completed"]]);
    assert.equal(f.ledger().lastScenePatchInvalid, true);
    assert.equal(f.ledger().state.timeAndScene.location, "");
  } finally { gate.finish(); }
  assert.equal(await f.app.services.resources.waitForRoleInflightIdle(f.roleId, 1000), true);
  assert.equal(f.ledger().state.timeAndScene.location, "");
  assert.deepEqual(f.ledger().state.notes, []);
  assert.deepEqual(f.ledger().state.present, before.present);
  assert.deepEqual(f.ledger().state.userLocked, before.userLocked);
  assert.deepEqual(f.ledger().state.goals, before.goals);
});

test("辅助等待中发送新消息，旧正文仅作为中断保存，旧候选不能进入下一轮", { timeout: 10_000 }, async t => {
  const gate = gatedExtraction();
  const primary = new ScriptedChatModel([reply(actorText + hidden), reply("“好，我听着。”")]);
  const f = await startTurn(t, { primary, auxiliary: gate.auxiliary });
  f.submit("到了吗？");
  const request = await gate.started;
  f.submit("等一下。");
  gate.finish();
  await f.idle();
  assert.equal(request.signal?.aborted, true);
  assert.equal(primary.requests.length, 2);
  assert.deepEqual(f.messages().filter(m => m.sender === "assistant").map(m => [m.content, m.status]),
    [[actorText, "interrupted"], ["“好，我听着。”", "completed"]]);
  assert.equal(f.ledger().state.timeAndScene.location, "");
  assert.deepEqual(f.ledger().state.notes, []);
});

test("主模型断流保留已发布文本，不把失败尝试中的隐藏补丁交给宿主", { timeout: 10_000 }, async t => {
  let received = 0;
  const fixture = createFixture([[
    { type: "text_delta", text: actorText + hidden },
  ]], { createTurnEngine: (deps, checkpoints) => new AgentGraphRunner({
    ...deps,
    inlineSceneTags: { onPatches: patches => { received += patches.length; } },
  }, checkpoints) });
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  app.conversation.submitMessage(roleId, windowId, { content: "出发。", submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await app.conversation.waitForIdle(roleId);
  assert.equal(received, 0);
  const interrupted = app.services.messages.list(roleId, windowId, 0, 20).items.at(-1)!;
  assert.equal(interrupted.content, actorText);
  assert.equal(interrupted.status, "interrupted");
});

for (const recovery of ["done", "changed", "legacy"] as const) {
  test(`重启恢复 ${recovery} 时旧正文不重发，已结束的请求、改绑与旧检查点均不外发给辅助模型`, { timeout: 10_000 }, async t => {
    const fixture = createFixture([]);
    const { app, roleId, windowId } = fixture;
    const resourceId = app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
    const binding = new ModelBindingResolver(app.appStore, app.roleAccess).resolveSceneExtraction(resourceId, "original");
    const before = "“我先看看。”";
    app.roleAccess.withStore(roleId, ({ business, checkpoint }) => {
      const now = new Date().toISOString();
      const preset = new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null);
      const scene = new SceneLedgerStore(business.db, roleId).getWindowState(windowId, "chat");
      const store = new ConversationStore(business.db, roleId);
      business.submitMessage(roleId, windowId, { content: "到了吗？", submissionId: randomUUID(), sourcePlatform: "nowadays" });
      const begun = store.beginExecution({ windowId, now });
      assert.ok(begun);
      const { execution, messages } = begun;
      const { executionId } = execution;
      store.appendMessageDelta({ windowId, executionId, text: before, fullText: before, now });
      checkpoint.saveCheckpoint(1, recovery === "done" ? "done" : "model", {
        executionId, roleId, windowId, round: 1, text: before,
        messages: [
          { role: "user", content: messages[0]!.content, source: { currentUserRequest: true } },
          { role: "assistant", content: before },
        ],
        lastRoundEchoOnly: false, pendingCalls: [], statePatch: {}, rounds: [],
        taskAction: null, taskId: null, modelCallId: null, wireMapping: {}, stopKind: null,
        successfulToolCalls: 0, progressNotes: 0,
        ...(recovery === "legacy" ? {} : { sceneOutput: {
          mode: "assisted" as const, bindingKey: binding.bindingKey, nowIso: now, sourceKey: sceneSourceKey(execution, messages),
          version: scene.version, stageEntryId: scene.stageEntryId, presetVersion: preset.version,
          definitionRevision: store.getRoleContext().definitionRevision,
        } }),
      }, now);
    });
    await app.close();
    const primary = new ScriptedChatModel([reply(actorText + hidden)]);
    const auxiliary = new ScriptedChatModel([reply(extracted)]);
    const restarted = createBackendApp(app.config, {
      disableMemoryRuntime: true, disablePresetAssistant: true,
      sceneExtraction: { mode: "assisted", resourceId, modelName: recovery === "changed" ? "different" : "original",
        roleIds: [roleId] },
      modelPortFactory: binding => binding.capability === "scene_extraction" ? auxiliary : primary,
    });
    t.after(async () => { await restarted.close(); await fixture.close(); });
    await restarted.conversation.waitForIdle(roleId);
    const replies = restarted.services.messages.list(roleId, windowId, 0, 20).items.filter(m => m.sender === "assistant");
    assert.equal(auxiliary.requests.length, 0);
    assert.equal(primary.requests.length, recovery === "done" ? 0 : 1);
    assert.deepEqual(replies.map(m => [m.status, m.content]), [["completed", before + (recovery === "done" ? "" : actorText)]]);
    const ledger = restarted.conversation.getWindowSceneState(roleId, windowId);
    assert.equal(ledger.state.timeAndScene.location, recovery === "legacy" ? "错误地点" : "");
    assert.equal(ledger.lastScenePatchInvalid, recovery !== "legacy");
  });
}

for (const mode of ["inline", "assisted", "deferred"] as const) {
  test(mode + " 只接受双方真实原话，拒绝反转、错主体和例外，保留单方隐私限制", { timeout: 20000 }, async t => {
    const samples = [
      ["今后借书先问我。", "“好。”"],
      ["以后进门前先敲门。", "“好。”*她停了一下。*“不过我反悔了。”"],
      ["以后每次见面都握手。", "路人：“好。”"],
      ["以后别把我们的聊天告诉别人。", "“好。”*她犹豫了。*“不过小林不算吧？”"],
      ["合照只供咱们自己看，别发出去。", "“好。”"],
      ["以后让小林先问我。", "“好。”"],
      ["以后不要把照片公开。", "“好，以后把照片公开。”"],
      ["约好明天六点出发。", "“好，明天八点出发。”"],
      ["约好明天东门见面。", "“好，明天西门见面。”"],
      ["以后每次买两杯咖啡。", "“好，以后每次买一杯咖啡。”"],
    ] as const;
    const candidates = samples.map(([quote, body], i) => ({ source: "U1", quote, reply: i < 6 ? "好。" : body.slice(1, -1) }));
    const primary = new ScriptedChatModel(samples.map(([, body], i) => reply(body + (mode === "inline"
      ? "[[nd:scene]]" + JSON.stringify({ agreement: candidates[i] }) + "[[/nd:scene]]" : ""))));
    const auxiliary = new ScriptedChatModel(candidates.map(agreement => reply(JSON.stringify({ changes: [], agreement }))));
    const f = await startTurn(t, { mode, primary, auxiliary });
    const first = "双方说定（用户提议「今后借书先问我。」，角色应允「好。」）";
    let expected = first;
    for (const [index, [quote]] of samples.entries()) {
      f.submit(quote);
      await f.app.conversation.waitForQuiescent(f.roleId, 6000);
      const actual = f.ledger().state.relationshipAndTone.relationshipDynamics;
      if (index === 3 || index === 6) expected += "\n用户单方边界「" + quote + "」";
      if (index === 4) expected += "\n双方说定（用户提议「" + quote + "」，角色应允「好。」）";
      assert.equal(actual, expected, mode + index);
    }
    assert.equal(auxiliary.requests.length, mode === "inline" ? 0 : samples.length);
  });
}

test("局部损坏后五轮空增量保持不确定，同值明确复核和删除回滚恢复各自锚点", { timeout: 20000 }, async t => {
  const tag = (patch: unknown) => "[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]";
  const content = "“嗯。”";
  const primary = new ScriptedChatModel([
    reply(content + tag({ upsertPresent: "坏数组", timeAndScene: { storyTime: "黄昏" } })),
    ...Array.from({ length: 5 }, () => reply(content + tag({}))),
    reply(content + tag({ upsertPresent: [{ name: "阿澄", holding: "瓷杯" }] })),
  ]);
  const f = await startTurn(t, { mode: "inline", primary, auxiliary: new ScriptedChatModel([]) });
  const original = normalizeWindowSceneState({
    timeAndScene: { location: "茶室" },
    present: [{ name: "阿澄", kind: "role", holding: "瓷杯", position: "靠窗的长凳", mood: "惊讶不已" }],
    relationshipAndTone: { relationshipDynamics: "双方约好每次见面先敲门" },
    characterProfiles: [{ name: "小禾", clothing: "蓝色外套" }],
  });
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state: original, expectedVersion: 0 });
  for (let i = 0; i <= 6; i++) {
    f.submit("接着说。" + i);
    await f.idle();
    const view = f.ledger();
    if (i < 6) assert.ok(view.uncertainFields?.includes("手持物"));
    if (i) {
      const prompt = primary.requests.at(-1)!.turnContext ?? "";
      assert.doesNotMatch(prompt, /瓷杯|靠窗的长凳|惊讶不已|最新一份/u);
      assert.match(prompt, /每次见面先敲门/u);
      assert.match(prompt, /黄昏/u);
      assert.match(prompt, /蓝色外套/u);
    }
    assert.equal(view.state.present[0]?.holding, "瓷杯");
    assert.equal(view.lastScenePatchInvalid, i === 0);
  }
  const restored = f.ledger();
  assert.ok(!restored.uncertainFields?.includes("手持物"));
  assert.ok(restored.uncertainFields?.includes("站位"));
  f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, restored.lastMessageId!);
  const rolled = f.ledger();
  assert.ok(rolled.uncertainFields?.includes("手持物"));
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    const ledger = new SceneLedgerStore(db, f.roleId);
    const snapshot = ledger.getMessageSnapshot(rolled.lastMessageId!)!;
    assert.equal(ledger.projectSnapshot(snapshot).present[0]?.holding, "");
    assert.doesNotMatch(JSON.stringify(snapshot.changeFlags.fieldTrustV1), /瓷杯|靠窗|甲乙|惊讶/u);
  });
  rolled.state.present[0]!.holding = "新茶壶";
  const edited = f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state: rolled.state, expectedVersion: rolled.version });
  assert.ok(!edited.uncertainFields?.includes("手持物"));
  assert.ok(edited.uncertainFields?.includes("站位"));
});

test("场记缺失或残缺 JSON 只遮蔽旧易变字段，换场遮蔽地点和依赖关系，重启仍生效", async t => {
  const primary = new ScriptedChatModel([reply("*她走进另一间屋子。*[[nd:scene]]{\"timeAndScene\":"), reply("“嗯。”")]);
  const f = await startTurn(t, { mode: "inline", primary, auxiliary: new ScriptedChatModel([]) });
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { expectedVersion: 0, state: normalizeWindowSceneState({
    timeAndScene: { location: "旧茶室", fixedAppearance: "青花屏风", backgroundCategory: "indoor" },
    spatialRelations: "两人并肩", contactPresence: "face_to_face",
    present: [{ name: "阿澄", kind: "role", holding: "旧瓷杯", mood: "警惕" }],
    userLocked: { windowRules: ["只演自己"] },
  }) });
  for (let i = 0; i < 2; i++) {
    f.submit("继续。" + i);
    await f.idle();
    assert.equal(f.ledger().lastScenePatchInvalid, true);
    assert.ok(f.ledger().uncertainFields?.includes("手持物"));
  }
  assert.doesNotMatch(primary.requests[1]!.turnContext ?? "", /旧茶室|青花屏风|旧瓷杯|两人并肩/u);
  await f.app.close();
  const reopened = createBackendApp(f.app.config, { disableMemoryRuntime: true, disablePresetAssistant: true });
  const view = await (async () => {
    try { return reopened.conversation.getWindowSceneState(f.roleId, f.windowId); }
    finally { await reopened.close(); }
  })();
  assert.ok(view.uncertainFields?.includes("手持物"));
  assert.ok(view.uncertainFields?.includes("地点"));
  assert.equal(view.state.present[0]?.holding, "旧瓷杯");
});

for (const [reason, pending, expected] of [
  ["length", "", "completed"], ["max_tokens", "", "completed"], ["max_output_tokens", "", "completed"],
  ["length", "“我还想", "interrupted"], ["unknown", "", "interrupted"],
] as const) {
  test("单聊正文边界与场记触顶 " + reason + " " + (pending || "完整"), async t => {
    const primary = new ScriptedChatModel([[
      { type: "text_delta", text: "“已经到了。”" + pending + "[[nd:scene]]" },
      { type: "text_delta", text: '{"timeAndScene":{"location":"半截地点' },
      { type: "completed", stopReason: reason, incomplete: true },
    ]]);
    const f = await startTurn(t, { mode: "inline", primary, auxiliary: new ScriptedChatModel([]) });
    f.submit("到了吗？");
    await f.idle();
    const last = f.messages().at(-1);
    assert.equal(last?.status, expected);
    assert.equal(last?.content, "“已经到了。”");
    assert.equal(f.ledger().lastScenePatchInvalid, expected === "completed");
    assert.doesNotMatch(JSON.stringify(f.ledger()), /半截地点/u);
    assert.equal(primary.requests.length, 1);
  });
}

for (const mode of ["assisted", "deferred"] as const) {
  test(mode + " 辅助提取仅拒持物时，地点与旧神情不连带降级", async t => {
    const primary = new ScriptedChatModel([reply(actorText), reply("“嗯。”")]);
    const auxiliary = new ScriptedChatModel([reply(JSON.stringify({ changes: [arrival,
      { field: "holding", source: "R1", value: "新茶杯", quote: "她拿了新茶杯" },
    ] })), reply('{"changes":[]}')]);
    const f = await startTurn(t, { mode, primary, auxiliary });
    f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { expectedVersion: 0, state: normalizeWindowSceneState({
      present: [{ name: "阿澄", kind: "role", holding: "旧瓷杯", mood: "欣喜" }],
    }) });
    for (const content of ["到了吗？", "后来呢？"]) {
      f.submit(content);
      await f.app.conversation.waitForQuiescent(f.roleId, 6000);
      const view = f.ledger();
      assert.equal(view.state.timeAndScene.location, "车站");
      assert.ok(view.uncertainFields?.includes("手持物"));
      assert.ok(!view.uncertainFields?.includes("神情与情绪"));
    }
    assert.doesNotMatch(primary.requests[1]!.turnContext ?? "", /旧瓷杯|新茶杯/u);
    assert.match(primary.requests[1]!.turnContext ?? "", /车站/u);
  });
}

test("同轮场记按先后核验，后续同值修正只解封指定字段，末块损坏与明确清空分开处理", async t => {
  const tag = (upsertPresent: unknown) => "[[nd:scene]]" + JSON.stringify({ upsertPresent }) + "[[/nd:scene]]";
  const named = (holding: string) => tag([{ name: "阿澄", kind: "role", holding }]);
  const primary = new ScriptedChatModel([
    reply("“好。”" + tag(1) + named("杯子")),
    reply("“嗯。”" + named("新杯子") + tag(2)),
    reply("“好了。”" + named("")),
  ]);
  const f = await startTurn(t, { mode: "inline", primary, auxiliary: new ScriptedChatModel([]) });
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { expectedVersion: 0, state: normalizeWindowSceneState({
    present: [{ name: "阿澄", kind: "role", holding: "杯子", mood: "微笑" }],
  }) });
  for (const [index, unverified] of [false, true, false].entries()) {
    f.submit("接着说" + index);
    await f.idle();
    const view = f.ledger();
    assert.equal(view.uncertainFields?.includes("手持物"), unverified);
    assert.ok(view.uncertainFields?.includes("神情与情绪"));
    assert.equal(view.state.present[0]!.holding, index === 2 ? "" : "杯子");
  }
});
