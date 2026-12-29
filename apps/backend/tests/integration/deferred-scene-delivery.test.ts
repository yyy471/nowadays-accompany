import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelPort, ModelRequest, ModelEvent } from "../../src/domain/model.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import { SceneImageStore } from "../../src/storage/media/scene-image-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { SceneExtractionStore } from "../../src/storage/conversation/scene-extraction-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, deferred } from "../fixtures/conversation-fixture.js";

const first = "我负责整理相册。";
const second = "我正在整理相册。";
const arrived = "*她走进车站。*";
const proposal = JSON.stringify({
  changes: [{ field: "location", value: "车站", source: "R1", quote: "她走进车站" }],
  goals: [{ title: "整理相册", quote: first, step: "accepted", source: "U1" }],
});
const started = JSON.stringify({ goals: [{ title: "整理相册", quote: second, step: "started", source: "U1" }] });
const empty = '{"changes":[],"goals":[]}';
const script = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

async function openConversation(t: TestContext, options: {
  once?: boolean;
  staged?: boolean;
  blockSecond?: boolean;
  handoff?: boolean;
  nominate?: boolean;
  approve?: boolean;
} = {}) {
  const fixture = createFixture([]);
  const { roleId, windowId } = fixture;
  const resourceId = fixture.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
  if (options.staged) {
    fixture.app.services.roles.updateDefinition(roleId, {
      definition: { text: "书店角色", payload: { stageCardSet: {
        spec: "nowadays.stage-card-bundle/v1", name: "书店角色", defaultStageId: "closed",
        stages: [
          { stageId: "closed", title: "等待", order: 1, profile: "站在柜台前。",
            transitions: [{ toStageId: "open", trigger: "用户已当面在柜台递出纸质信封。" }] },
          { stageId: "open", title: "完成", order: 2, profile: "继续当前活动。" },
        ],
      } } },
    });
    fixture.app.conversation.setWindowStage(roleId, windowId, { stageId: "closed" });
  }
  fixture.app.roleAccess.withStore(roleId, ({ business }) => {
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null);
  });
  await fixture.app.close();
  const release = deferred<void>(), begun = deferred<void>(), secondTurn = deferred<void>(), continueTurn = deferred<void>();
  const aux: ModelRequest[] = [], primary: ModelRequest[] = [], reviews: string[] = [], automatic: string[] = [];
  const extractor: ModelPort = {
    async *stream(request) {
      aux.push(request);
      const index = aux.length;
      if (index === 1) {
        begun.resolve();
        await release.promise;
      }
      const { sources } = JSON.parse(request.messages[0]!.content as string);
      if (options.handoff) {
        yield* script(index === 1 ? JSON.stringify({ changes: [
          { field: "holding", value: "纸袋", source: "R1", quote: "她握着纸袋" },
        ] }) : empty);
        return;
      }
      yield* script(sources.R1 === arrived ? proposal : sources.U1 === second ? started : empty);
    },
  };
  const actor: ModelPort = {
    async *stream(request) {
      if (request.system.includes("这是自动判图")) {
        automatic.push(String(request.messages[0]?.content));
        yield* script('{"draw":false,"reason":"本轮不需出图。"}');
        return;
      }
      if (request.system.includes("严格复核器（Verifier）")) {
        reviews.push(String(request.messages[0]?.content));
        const sequence = Number(reviews.at(-1)!.match(/#(\d+) 用户：/u)?.[1]);
        yield* script(options.approve
          ? JSON.stringify(scriptedProof(reviews.at(-1)!, [sequence]))
          : '{"approved":false}');
        return;
      }
      primary.push(request);
      if (options.blockSecond && primary.length === 2) {
        secondTurn.resolve();
        await continueTurn.promise;
      }
      const hint = options.nominate
        ? '[[nd:scene]]{"stageProposal":{"to":"open","evidence":"用户当面递出了纸质信封。"}}[[/nd:scene]]'
        : "";
      if (options.handoff) {
        yield* script(primary.length === 1 ? "*她握着纸袋。*" : "*她把纸袋交给你。*");
        return;
      }
      yield* script(primary.length === 1 ? arrived + hint : "“嗯。”");
    },
  };
  const open = (modelName: string | null = "offline-scene") => createBackendApp(fixture.app.config, {
    disableMemoryRuntime: true, disablePresetAssistant: true,
    ...(modelName ? { sceneExtraction: { mode: options.once ? "assisted_once" as const : "deferred" as const, roleIds: [roleId], resourceId, modelName, timeoutMs: 20_000 } } : {}),
    modelPortFactory: binding => binding.capability === "scene_extraction" ? extractor : actor,
  });
  let app = open();
  t.after(async () => { release.resolve(); continueTurn.resolve(); await app.close(); await fixture.close(); });
  return {
    get app() { return app; }, roleId, windowId, aux, primary, reviews, automatic, release, begun, secondTurn, continueTurn,
    restart: async (model?: string | null) => { await app.close(); app = open(model); },
    send: (content: string) => app.conversation.submitMessage(roleId, windowId,
      { content, submissionId: randomUUID(), sourcePlatform: "nowadays" }),
    idle: () => app.conversation.waitForIdle(roleId, 4000),
    settled: () => app.conversation.waitForQuiescent(roleId, 5000),
    ledger: () => app.conversation.getWindowSceneState(roleId, windowId),
    job: (id: string) => app.roleAccess.withStore(roleId, ({ business }) => new SceneExtractionStore(business.db, roleId).get(id)),
    snapshot: (id: string) => app.roleAccess.withStore(roleId, ({ business }) => new SceneLedgerStore(business.db, roleId).getMessageSnapshot(id)),
    replies: () => app.services.messages.list(roleId, windowId, null, 40).items.filter(m => m.sender === "assistant"),
    events: () => app.roleAccess.withStore(roleId, ({ business }) => new ConversationStore(business.db, roleId).listStreamEventsAfter(windowId, 0)),
  };
}

test("后台提取未返回时可立即接话，前台不重交付，轮末快照按原话顺序追平", { timeout: 15_000 }, async t => {
  const f = await openConversation(t);
  const initial = f.ledger();
  initial.state.timeAndScene.location = "待更新旧地点";
  initial.state.userLocked.windowRules.push("请保留固定窗口规则");
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state: initial.state, expectedVersion: initial.version });
  f.send(first);
  await f.begun.promise;
  await f.idle();
  const a = f.replies()[0]!;
  assert.equal(a.status, "completed");
  assert.equal(f.job(a.messageId)?.status, "running");
  assert.equal(f.events().filter(e => e.type === "message_completed").length, 1);
  assert.equal(f.ledger().state.goals.length, 0);
  const user = f.send(second);
  await f.idle();
  const b = f.replies()[1]!;
  assert.equal(f.job(b.messageId)?.status, "pending");
  assert.equal(f.aux.length, 1);
  const turn = f.primary[1]!;
  assert.doesNotMatch(turn.system + turn.turnContext, /待更新旧地点|nd:scene|upsertPresent/);
  assert.match(turn.turnContext!, /请保留固定窗口规则/);
  assert.match(JSON.stringify(turn.messages), /她走进车站/);
  f.release.resolve();
  await f.settled();
  assert.deepEqual([a, b].map(r => f.job(r.messageId)?.status), ["applied", "applied"]);
  assert.equal(f.aux.length, 2);
  const input = JSON.parse(String(f.aux[1]!.messages[0]!.content));
  assert.deepEqual(input.before.goals, [{ title: "整理相册", step: "accepted", source: "user" }]);
  assert.deepEqual(input.sources, { U1: second, R1: "“嗯。”" });
  assert.equal(f.snapshot(a.messageId)?.snapshot.goals[0]?.lastStep?.step, "accepted");
  assert.deepEqual(f.ledger().state.goals[0]?.lastStep, { step: "started", sequence: user.message.sequence, source: "user" });
  assert.equal(f.ledger().state.timeAndScene.location, "车站");
  assert.deepEqual(f.snapshot(b.messageId)?.snapshot, f.ledger().state);
  const events = f.events().filter(e => e.type === "message_completed" || e.type === "scene_state_updated");
  assert.deepEqual(events.map(e => e.type), ["scene_state_updated", "message_completed",
    "scene_state_updated", "message_completed", "scene_state_updated", "scene_state_updated"]);
  assert.equal(f.primary.length, 2);
});

test("前一轮在新正文生成途中补写，允许跨过纯后台版本且不漏掉新一轮", { timeout: 12_000 }, async t => {
  const f = await openConversation(t, { blockSecond: true });
  f.send(first);
  await f.begun.promise;
  const id = f.replies()[0]!.messageId;
  f.send(second);
  await f.secondTurn.promise;
  f.release.resolve();
  for (let i = 0; i < 200 && f.job(id)?.status === "running"; i++) await delay(10);
  assert.equal(f.job(id)?.status, "applied");
  f.continueTurn.resolve();
  await f.settled();
  assert.equal(f.aux.length, 2);
  assert.equal(f.ledger().state.goals[0]?.lastStep?.step, "started");
  assert.equal(f.ledger().state.timeAndScene.location, "车站");
});

test("手改地点后旧地点被拒，独立的目标按真实原话落账且只通知实际变化", { timeout: 12_000 }, async t => {
  const f = await openConversation(t);
  f.send(first);
  await f.begun.promise;
  const initial = f.ledger();
  initial.state.timeAndScene.location = "用户已更正";
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state: initial.state, expectedVersion: initial.version });
  const latest = f.ledger();
  f.release.resolve();
  await f.settled();
  const updated = f.ledger();
  assert.deepEqual(updated.state, { ...latest.state, goals: [{ title: "整理相册", progress: first, status: "active",
    lastStep: { source: "user", sequence: 1, step: "accepted" } }] });
  assert.deepEqual(updated.updatedKeys, ["builtin:goals"]);
  assert.equal(updated.version, latest.version + 1);
  const job = f.job(f.replies()[0]!.messageId)!;
  assert.equal(job.status, "applied");
  assert.equal(job.expectedVersion, latest.version);
  assert.equal(job.appliedVersion, updated.version);
  assert.equal(f.events().filter(e => e.type === "scene_state_updated").length, 2);
});

test("重新回答使已发出的旧请求失效，删除替代消息后不复活旧事实", { timeout: 12_000 }, async t => {
  const f = await openConversation(t);
  f.send(first);
  await f.begun.promise;
  await f.idle();
  const old = f.replies()[0]!.messageId;
  f.app.conversation.regenerateLatestReply(f.roleId, f.windowId, old);
  await f.idle();
  const replacement = f.replies().at(-1)!;
  assert.notEqual(replacement.messageId, old);
  f.release.resolve();
  await f.settled();
  assert.equal(f.job(old)?.status, "stale");
  assert.equal(f.job(replacement.messageId)?.status, "empty");
  assert.equal(f.ledger().state.timeAndScene.location, "");
  assert.deepEqual(f.ledger().state.goals, []);
  f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, replacement.messageId);
  await f.restart();
  await f.settled();
  assert.deepEqual(f.ledger().state.goals, []);
  assert.equal(f.aux.length, 2);
});

test("阶段复核在补写后读取同一条消息的完整现场，未返回前不触发", { timeout: 12_000 }, async t => {
  const f = await openConversation(t, { staged: true });
  f.send("我在柜台当面递出纸质信封。");
  await f.begun.promise;
  await f.idle();
  assert.equal(f.reviews.length, 0);
  f.release.resolve();
  await f.settled();
  assert.equal(f.reviews.length, 1);
  assert.match(f.reviews[0]!, /车站/);
  assert.equal(f.ledger().state.progression?.currentStageId, "closed");
});

test("用户在提取等待期更正现场后，旧提名连同补写失效", { timeout: 12_000 }, async t => {
  const f = await openConversation(t, { staged: true, nominate: true, approve: true });
  f.send("我在柜台当面递出纸质信封。");
  await f.begun.promise;
  await f.idle();
  const { state, version } = f.ledger();
  state.userLocked.windowRules = ["之前是排演，纸质信封尚未交接。"];
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state, expectedVersion: version });
  f.release.resolve();
  await f.settled();
  assert.equal(f.job(f.replies()[0]!.messageId)?.status, "stale");
  assert.equal(f.reviews.length, 0);
  assert.deepEqual(f.ledger().state.userLocked.windowRules, state.userLocked.windowRules);
  assert.equal(f.ledger().state.progression?.currentStageId, "closed");
  await f.restart();
  await f.settled();
  assert.equal(f.reviews.length, 0);
});

test("修改已触发换段的原话后，不能把修改后的话当成获准引文", { timeout: 12_000 }, async t => {
  const f = await openConversation(t, { staged: true, nominate: true, approve: true });
  const source = f.send("我在柜台当面递出纸质信封。");
  await f.begun.promise;
  f.release.resolve();
  await f.settled();
  assert.equal(f.ledger().state.progression?.currentStageId, "open");
  const edited = "我没有递出信封，只在柜台前看书。";
  f.app.conversation.editLatestUserMessage(f.roleId, f.windowId, source.message.messageId, edited);
  f.send("接着呢？");
  await f.settled();
  assert.doesNotMatch(f.primary.at(-1)!.turnContext!, /此前的现场来句.*我没有递出信封/u);
});

for (const approve of [true, false]) {
  test(`有明确提名时连续追问等现场与裁决一并结算，${approve ? "批准即启用新卡" : "驳回保留旧卡"}`,
    { timeout: 12_000 }, async t => {
      const f = await openConversation(t, { staged: true, nominate: true, approve });
      f.send("我在柜台当面递出纸质信封。");
      await f.begun.promise;
      await f.idle();
      const waiting = deferred<void>();
      const verifier = f.app.conversation.stageVerifier;
      const wait = verifier.awaitWindowVerification.bind(verifier);
      t.mock.method(verifier, "awaitWindowVerification", (role: string, window: string, signal: AbortSignal) => {
        waiting.resolve();
        return wait(role, window, signal);
      });
      f.send("接下来你有什么打算？");
      await waiting.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(f.primary.length, 1, "已完成的提名不能在异步提取和复核之间消失");
      assert.equal(f.reviews.length, 0);
      f.release.resolve();
      await f.settled();
      assert.match(f.reviews[0]!, /车站/u);
      assert.match(f.primary[1]!.system, approve ? /继续当前活动/u : /站在柜台前/u);
      assert.equal(f.snapshot(f.replies()[0]!.messageId)?.replyStageId, "closed");
      assert.equal(f.snapshot(f.replies()[1]!.messageId)?.replyStageId, approve ? "open" : "closed");
      assert.equal(f.ledger().state.progression?.currentStageId, approve ? "open" : "closed");
    });
}

for (const nominate of [true, false]) {
  test(nominate ? "已提名但提取超时放行后保留未决事实，补判只生效一次"
    : "没有提名的多阶段现场可以立即接话，稍后补判保留早一轮未裁决的真实触发",
    { timeout: 12_000 }, async t => {
    const f = await openConversation(t, { staged: true, approve: true, nominate });
    f.send("我在柜台当面递出纸质信封。");
    await f.begun.promise;
    await f.idle();
    if (nominate) {
      const verifier = f.app.conversation.stageVerifier;
      const wait = verifier.awaitWindowVerification.bind(verifier);
      t.mock.method(verifier, "awaitWindowVerification",
        (role: string, window: string, signal: AbortSignal) => wait(role, window, signal, 1));
    }
    f.send("天色暗了。");
    await f.idle();
    assert.equal(f.primary.length, 2);
    assert.equal(f.reviews.length, 0);
    f.release.resolve();
    await f.settled();
    assert.equal(f.reviews.length, 1);
    assert.match(f.reviews[0]!, /递出纸质信封/u);
    assert.equal(f.snapshot(f.replies()[1]!.messageId)?.replyStageId, "closed");
    assert.equal(f.ledger().state.progression?.currentStageId, "open");
    assert.equal(f.ledger().state.progression?.lastTransitionMessageId, f.replies()[1]!.messageId);
  });
}

test("中断接话等待不会丢失原提名，手动锁定才会取消待审", { timeout: 10_000 }, async t => {
  const f = await openConversation(t, { staged: true, approve: true, nominate: true });
  f.send("我在柜台当面递出纸质信封。");
  await f.begun.promise;
  await f.idle();
  const wait = (signal: AbortSignal) =>
    f.app.conversation.stageVerifier.awaitWindowVerification(f.roleId, f.windowId, signal);
  const controller = new AbortController();
  const firstWait = wait(controller.signal);
  controller.abort();
  await firstWait;
  let released = false;
  const nextWait = wait(new AbortController().signal).then(() => { released = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(released, false);
  f.app.conversation.setWindowStage(f.roleId, f.windowId, { stageId: "closed", stageLocked: true });
  await nextWait;
  f.release.resolve();
  await f.settled();
  assert.equal(f.ledger().state.progression?.stageLocked, true);
  assert.equal(f.reviews.length, 0);
});

for (const action of ["重启", "停止再恢复"] as const) {
  test("同事务创建的自动判图等待提取，" + action + "后仍只判一次", { timeout: 12_000 }, async t => {
    const f = await openConversation(t);
    const service = f.app.services.imageServices.create({
      name: "离线占位", config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:1" },
    });
    f.app.services.sceneImageSettings.save(f.roleId, sceneImageSettingsSchema.parse({
      serviceId: service.serviceId, modelType: "text2img", modelPath: "offline.safetensors", autoGenerateEnabled: true,
    }));
    f.send(first);
    await f.begun.promise;
    const id = f.replies()[0]!.messageId;
    const task = () => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
      new SceneImageStore(business.db, f.roleId).listForMessages(f.windowId, [id])[0]!);
    assert.equal(task().status, "queued");
    assert.equal(f.automatic.length, 0);
    if (action === "重启") {
      await f.restart();
      assert.equal(task().status, "queued");
      f.release.resolve();
    } else {
      f.app.services.activity.requestStop(f.roleId);
      f.release.resolve();
      await f.settled();
      assert.equal(f.app.services.activity.view(f.roleId).state, "stopped");
      assert.equal(task().status, "queued");
      f.app.services.activity.resume(f.roleId);
    }
    await f.settled();
    await f.app.services.sceneImages.waitForIdle(f.roleId);
    assert.equal(f.job(id)?.status, action === "重启" ? "applied" : "stale");
    assert.equal(f.automatic.length, 1);
    assert.equal(task().errorCode, "SCENE_IMAGE_AUTO_NOT_SELECTED");
  });
}

for (const mode of ["same", "changed", "disabled"] as const) {
  test("已提交的待办跨重启只在授权和路由保持一致时恢复 " + mode, { timeout: 12_000 }, async t => {
    const f = await openConversation(t);
    f.send(first);
    await f.begun.promise;
    const id = f.replies()[0]!.messageId;
    await f.restart(mode === "disabled" ? null : mode === "same" ? undefined : "another-model");
    f.release.resolve();
    await f.settled();
    const expected = mode === "same";
    assert.equal(f.aux.length, expected ? 2 : 1);
    assert.equal(f.primary.length, 1);
    // 领取次数包含校验后拒绝的任务，实际外发次数按上面的模型请求单独核对。
    assert.equal(f.job(id)?.attempt, mode === "disabled" ? 1 : 2);
    assert.equal(f.job(id)?.status, expected ? "applied" : "stale");
    assert.equal(f.ledger().state.timeAndScene.location, expected ? "车站" : "");
    assert.equal(f.events().filter(e => e.type === "message_completed").length, 1);
    await f.restart();
    await f.settled();
    assert.equal(f.aux.length, expected ? 2 : 1);
  });
}

test("前轮持物迟于本轮交出，空候选也要按原文核对本轮的新快照，重开不再持有", { timeout: 12_000 }, async t => {
  const f = await openConversation(t, { handoff: true });
  f.send("你手里是什么？");
  await f.begun.promise;
  f.send("我来吧。");
  await f.idle();
  const [before, after] = f.replies();
  f.release.resolve();
  await f.settled();
  assert.equal(f.aux.length, 2);
  assert.equal(f.snapshot(before!.messageId)?.snapshot.present.find(p => p.kind === "role")?.holding, "纸袋");
  assert.equal(f.snapshot(after!.messageId)?.snapshot.present.find(p => p.kind === "role")?.holding, "");
  assert.equal(f.job(after!.messageId)?.status, "applied");
  await f.restart();
  assert.equal(f.ledger().state.present.find(p => p.kind === "role")?.holding, "");
  assert.equal(f.ledger().state.present.some(p => p.kind === "protagonist" && p.holding === "纸袋"), false);
});

test("assisted_once 正文先完成，原轮仅允许一次场记写入", { timeout: 12_000 }, async t => {
  const f = await openConversation(t, { once: true });
  f.send(first);
  await f.begun.promise;
  await f.idle();
  const id = f.replies()[0]!.messageId;
  assert.equal(f.job(id)?.strategy, "assisted_once");
  assert.equal(f.job(id)?.attempt, 1);
  assert.equal(f.job(id)?.status, "running");
  assert.equal(f.events().filter(e => e.type === "message_completed").length, 1);
  assert.ok(f.snapshot(id));
  f.release.resolve();
  await f.settled();
  assert.equal(f.job(id)?.status, "applied");
  assert.equal(f.ledger().state.timeAndScene.location, "车站");
  assert.equal(f.aux.length, 1);
  assert.equal(f.events().filter(e => e.type === "message_completed").length, 1);
});

for (const path of ["新轮冻结", "崩溃重开"] as const) {
  test("assisted_once " + path + "作废未决写权，不跨轮追写或重发原话", { timeout: 12_000 }, async t => {
    const f = await openConversation(t, { once: true, blockSecond: true });
    const old = f.ledger();
    old.state.timeAndScene.location = "待更新旧地点";
    f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, { state: old.state, expectedVersion: old.version });
    f.send(first);
    await f.begun.promise;
    const id = f.replies()[0]!.messageId;
    const version = f.job(id)!.expectedVersion;
    if (path === "新轮冻结") {
      f.send(second);
      await f.secondTurn.promise;
      assert.doesNotMatch(f.primary[1]!.turnContext ?? "", /待更新旧地点|她走进车站/u);
    } else await f.restart();
    assert.equal(f.job(id)?.status, "failed");
    f.app.roleAccess.withStore(f.roleId, ({ business }) => {
      const status = business.db.prepare("SELECT status FROM scene_field_versions WHERE window_id=? AND field_key='place'")
        .pluck().get(f.windowId);
      assert.equal(status, "uncertain");
    });
    f.release.resolve();
    f.continueTurn.resolve();
    await f.settled();
    assert.equal(f.job(id)?.attempt, 1);
    assert.equal(f.job(id)?.expectedVersion, version);
    assert.notEqual(f.ledger().state.timeAndScene.location, "车站");
    assert.equal(f.aux.filter(req => String(req.messages[0]?.content).includes(first)).length, 1);
  });
}
