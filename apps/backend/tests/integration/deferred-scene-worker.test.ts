import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sceneReplyKey, sceneSourceKey } from "../../src/application/conversation/roleplay/scene-source.js";
import {
  SceneExtractionService, type SceneExtractionOptions,
} from "../../src/application/conversation/scene-extraction-service.js";
import { CredentialResolver } from "../../src/application/resources/credential-resolver.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import { resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import type { TokenUsageCallEvent } from "../../src/domain/token-usage.js";
import { SecretCipher } from "../../src/security/secret-cipher.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneExtractionStore, type SceneExtractionJob } from "../../src/storage/conversation/scene-extraction-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { SecretStore } from "../../src/storage/core/secret-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, deferred, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";

const arrival = JSON.stringify({ changes: [{ field: "location", value: "车站", source: "R1", quote: "她走进车站" }] });
const response = (text = '{"changes":[]}'): ModelEvent[] => [
  { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
];

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "后台任务未在期限内完成");
    await delay(5);
  }
}

function setup(t: TestContext, count = 1) {
  const fixture = createFixture([]);
  const { app, roleId, windowId } = fixture;
  const actors = [{ roleId, windowId }];
  for (let n = 1; n < count; n++) {
    const other = createLegacyRole(app, { displayName: "同学" + n, definition: { text: "一起读书。" } });
    actors.push({ roleId: other.roleId, windowId: other.defaultWindowId });
  }
  for (const actor of actors) app.roleAccess.withStore(actor.roleId, ({ business }) => {
    new RoleDialoguePresetStore(business.db, actor.roleId).saveConfig({ legacySceneLedgerEnabled: true }, null);
  });
  const { resources } = app.services;
  const { resourceId } = resources.create({
    kind: "model", name: "离线提取", config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
  });
  const secrets = new SecretStore(app.appStore.db, new SecretCipher(fixture.root));
  const credentials = new CredentialResolver(fixture.root, secrets);
  const bindings = new ModelBindingResolver(app.appStore, app.roleAccess, credentials);
  const modelName = "offline-extraction";
  const services: SceneExtractionService[] = [];
  const usage: TokenUsageCallEvent[] = [];
  const settled: string[] = [];
  const idle: boolean[] = [];
  const boundaries: (string | null)[] = [];
  const versions: number[] = [];
  const claims: string[] = [];
  const stopped = new Set<string>();
  const create = (model: ModelPort, options: Partial<SceneExtractionOptions> = {}) => {
    const service = new SceneExtractionService({
      mode: "deferred", roleIds: actors.map(actor => actor.roleId), resourceId, modelName, timeoutMs: 4000, ...options,
    }, {
      roleAccess: app.roleAccess, bindings, now: () => new Date(),
      checkCredential: binding => { credentials.boundValue(binding.resourceId, binding.config); },
      canStart: id => !stopped.has(id),
      isUnderMaintenance: id => resources.isUnderMaintenance(id),
      modelFactory: () => model,
      claimModelCall(id, resource) {
        const claim = resources.claimModelCall(id, resource);
        claims.push("claim");
        return { admitted: claim.admitted, release() { claims.push("release"); claim.release(); } };
      },
      onModelCallFinished(event) { usage.push(event); app.services.tokenUsage.recordCall(event); },
      onIdle(id, executionId) { idle.push(!service.isBusy(id)); boundaries.push(executionId); },
      onSettled(_id, window) { settled.push(window); },
      onSceneUpdated(_id, _window, version) { versions.push(version); },
    });
    services.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    await fixture.close();
  });

  function enqueue(content: string, index = 0, reply = "*她走进车站。*", invalidScenePatch = false) {
    const actor = actors[index]!;
    const { roleId, windowId } = actor;
    const { bindingKey } = bindings.resolveSceneExtraction(resourceId, modelName, true);
    return app.roleAccess.withStore(roleId, ({ business }) => {
      const { db } = business;
      const store = new ConversationStore(db, roleId);
      const ledger = new SceneLedgerStore(db, roleId);
      const queue = new SceneExtractionStore(db, roleId);
      const preset = resolveEffectiveRolePreset(new RoleDialoguePresetStore(db, roleId).getConfig());
      const { dialogueMode } = preset;
      business.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
      const { execution, messages } = store.beginExecution({ windowId })!;
      const { executionId } = execution;
      const { replyMessage } = store.commitConversation({
        executionId, content: reply, statePatch: {}, countsAsConversationRound: false,
        onBeforeComplete({ replyMessage: { messageId, sequence }, now }) {
          const { version, stageEntryId } = ledger.commitTurnSceneState({
            windowId, dialogueMode, messageId, sequence, patches: [], capturedBlocks: [],
            enabledSectionKeys: new Set([...preset.enabledBuiltinGroups].map(key => "builtin:" + key)),
            invalidScenePatch, now,
          });
          assert.ok(queue.enqueue({
            windowId, dialogueMode, messageId, sequence, executionId, version, stageEntryId, now,
            bindingKey, sourceKey: sceneSourceKey(execution, messages), replyKey: sceneReplyKey(reply),
            definitionRevision: store.getRoleContext().definitionRevision, presetVersion: preset.version,
            resetScene: false, protectPlace: false,
          }));
        },
      });
      return queue.get(replyMessage.messageId)!;
    });
  }
  const record = (job: SceneExtractionJob) => app.roleAccess.withStore(job.roleId, ({ business: { db } }) => {
    const ledger = new SceneLedgerStore(db, job.roleId);
    return {
      ...new SceneExtractionStore(db, job.roleId).get(job.messageId)!,
      invalid: ledger.hasInvalidPatch(job.windowId, job.messageId),
      latest: ledger.getWindowState(job.windowId, job.dialogueMode),
      events: new ConversationStore(db, job.roleId).listStreamEventsAfter(job.windowId, 0),
    };
  });
  return { app, actors, roleId, windowId, resources, resourceId, secrets, usage, settled, idle, versions, claims,
    boundaries, stopped, create, enqueue, record };
}

test("已交付的正文只能经领取调用，同角色串行，队首补写后下一轮读取推进过的快照", async t => {
  const f = setup(t);
  const gate = deferred<void>();
  const requests: ModelRequest[] = [];
  const service = f.create({
    async *stream(request) {
      requests.push(request);
      if (requests.length === 1) {
        await gate.promise;
        yield* response(arrival);
      } else {
        yield* response(JSON.stringify({ goals: [
          { title: "整理相册", source: "U1", quote: "我想整理相册。", step: "intent" },
        ] }));
      }
    },
  });
  const first = f.enqueue("到哪儿了？");
  const route = service.forRole(f.roleId)!;
  assert.equal(route.mode, "deferred");
  const preset = f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    resolveEffectiveRolePreset(new RoleDialoguePresetStore(business.db, f.roleId).getConfig()));
  const direct = await route.extract(first.executionId, {
    userLines: ["任意原话"], reply: "任意正文", roleName: "阿澄", scene: f.record(first).latest.state, preset,
  }, new AbortController().signal);
  assert.deepEqual(direct.rejected, ["SCENE_EXTRACTION_UNAVAILABLE"]);
  service.schedule(f.roleId);
  assert.ok(service.isBusy(f.roleId));
  assert.equal(requests.length, 0);
  await until(() => requests.length === 1);
  assert.equal(service.forRole(f.roleId)?.bindingKey, first.bindingKey);
  const second = f.enqueue("我想整理相册。", 0, "好。");
  service.schedule(f.roleId);
  service.recoverRole(f.roleId);
  assert.equal(f.record(first).status, "running");
  assert.equal(f.record(second).status, "pending");
  gate.resolve();
  await until(() => !service.isBusy(f.roleId));
  assert.equal(requests.length, 2);
  const prompt = JSON.parse(requests[1]!.messages[0]!.content);
  assert.deepEqual(prompt.sources, { U1: "我想整理相册。", R1: "好。" });
  assert.equal(prompt.before.location, "车站");
  assert.equal(f.record(first).appliedVersion, second.version + 1);
  const saved = f.record(second);
  assert.equal(saved.appliedVersion, second.version + 2);
  assert.equal(saved.latest.lastMessageId, second.messageId);
  assert.deepEqual(saved.latest.state.goals[0]?.lastStep, { source: "user", step: "intent", sequence: second.sequence - 1 });
  assert.equal(saved.events.filter(e => e.type === "scene_state_updated").length, 2);
  assert.deepEqual(f.versions, [second.version + 1, second.version + 2]);
  assert.deepEqual(f.settled, [f.windowId]);
  assert.deepEqual(f.idle, [true]);
});

test("不同角色最多两条真实流，同一角色的后续任务排到其他已等待角色之后，排队时可取消", async t => {
  const f = setup(t, 4);
  const calls: string[] = [];
  const gates = [deferred<void>(), deferred<void>()];
  const service = f.create({
    async *stream(request) {
      const index = calls.push(JSON.parse(request.messages[0]!.content).sources.U1) - 1;
      await gates[index]?.promise;
      yield* response();
    },
  });
  const add = (index: number, line: string) => {
    const job = f.enqueue(line, index);
    service.schedule(job.roleId);
    return job;
  };
  add(0, "甲一");
  add(1, "乙一");
  await until(() => calls.length === 2);
  add(0, "甲二");
  const third = add(2, "丙一");
  const cancelled = add(3, "丁一");
  assert.ok(service.isBusy(third.roleId));
  assert.equal(service.forRole(third.roleId)?.mode, "deferred");
  assert.equal(f.resources.inflightRoleIds(f.resourceId).length, 2);
  service.cancelRole(cancelled.roleId);
  assert.equal(service.isBusy(cancelled.roleId), false);
  assert.equal(f.record(cancelled).status, "stale");
  gates[0]!.resolve();
  await until(() => calls.length === 4);
  assert.deepEqual(calls, ["甲一", "乙一", "丙一", "甲二"]);
  gates[1]!.resolve();
  await until(() => f.actors.every(a => !service.isBusy(a.roleId)));
  assert.equal(f.record(third).status, "empty");
  assert.deepEqual(f.versions, []);
  assert.equal(f.usage.length, 4);
  assert.deepEqual(f.settled.sort(), f.actors.map(a => a.windowId).sort());
  assert.deepEqual(f.idle, [true, true, true, true]);
});

function slowStream() {
  const requests: ModelRequest[] = [];
  const release = deferred<void>();
  const drained = deferred<void>();
  const model: ModelPort = {
    async *stream(request) {
      requests.push(request);
      if (requests.length === 1) {
        try {
          yield { type: "usage", inputTokens: 11 };
          await release.promise;
          yield { type: "usage", outputTokens: 7 };
          yield* response(arrival);
        } finally {
          drained.resolve();
        }
      } else yield* response();
    },
  };
  return { requests, model, release: () => release.resolve(), drained: drained.promise };
}

for (const stop of [false, true]) {
  test(`后台${stop ? "停用" : "超时"}后真实流保留占用，迟到用量仅结算一次`, async t => {
    const f = setup(t);
    const slow = slowStream();
    const service = f.create(slow.model, { timeoutMs: stop ? 4000 : 150 });
    const first = f.enqueue("第一句。");
    const second = f.enqueue("第二句。");
    service.schedule(f.roleId);
    await until(() => slow.requests.length === 1);
    if (stop) {
      f.stopped.add(f.roleId);
      service.cancelRole(f.roleId);
      assert.equal(service.forRole(f.roleId), null);
    }
    await until(() => !!slow.requests[0]?.signal?.aborted && f.record(first).status !== "running");
    assert.ok(service.isBusy(f.roleId));
    assert.equal(f.record(first).status, stop ? "stale" : "failed");
    assert.equal(f.record(first).invalid, !stop);
    assert.equal(f.record(second).status, stop ? "stale" : "pending");
    assert.deepEqual(f.resources.inflightRoleIds(f.resourceId), [f.roleId]);
    assert.deepEqual(f.claims, ["claim"]);
    assert.equal(f.usage.length, 0);
    slow.release();
    await until(() => !service.isBusy(f.roleId));
    assert.deepEqual(f.resources.inflightRoleIds(f.resourceId), []);
    assert.deepEqual(f.claims, stop ? ["claim", "release"] : ["claim", "release", "claim", "release"]);
    assert.equal(f.usage.length, stop ? 1 : 2);
    const call = f.usage[0]!;
    assert.equal(call.status, "failed");
    assert.equal(call.diagnostics?.failure, stop ? "SCENE_EXTRACTION_CANCELLED" : "SCENE_EXTRACTION_TIMEOUT");
    assert.equal(call.usage?.inputTokens, 11);
    assert.equal(call.usage?.outputTokens, 7);
    assert.equal(f.record(second).status, stop ? "stale" : "empty");
    assert.deepEqual(f.versions, []);
    assert.deepEqual(f.settled, [f.windowId]);
    assert.deepEqual(f.idle, [true]);
  });
}

test("关停保留未结算的领取，恢复按原队列顺序执行，旧流迟到不能覆盖新结果或重复计量", async t => {
  const f = setup(t);
  const slow = slowStream();
  const service = f.create(slow.model);
  const first = f.enqueue("之前的话。");
  const second = f.enqueue("之后的话。");
  service.schedule(f.roleId);
  await until(() => slow.requests.length === 1);
  await service.close();
  assert.equal(service.isBusy(f.roleId), false);
  assert.equal(f.record(first).status, "running");
  assert.equal(f.record(second).status, "pending");
  assert.deepEqual(f.claims, ["claim", "release"]);
  assert.deepEqual(f.settled, []);
  assert.equal(f.usage[0]?.usage?.inputTokens, 11);
  assert.equal(f.usage[0]?.usage?.outputTokens, undefined);
  const replay = new ScriptedChatModel([response(), response()]);
  const next = f.create(replay);
  next.recoverRole(f.roleId);
  next.recoverRole(f.roleId);
  await until(() => !next.isBusy(f.roleId));
  assert.deepEqual(replay.requests.map(r => JSON.parse(r.messages[0]!.content).sources.U1), ["之前的话。", "之后的话。"]);
  assert.equal(f.record(first).attempt, 2);
  assert.equal(f.record(second).attempt, 1);
  assert.equal(f.record(first).status, "empty");
  slow.release();
  await slow.drained;
  assert.deepEqual(f.usage.map(u => u.status), ["failed", "succeeded", "succeeded"]);
  assert.equal(new Set(f.usage.map(u => u.sourceCallId)).size, 3);
  assert.deepEqual(f.settled, [f.windowId]);
  assert.equal(f.record(first).latest.version, second.version);
});

test("恢复遇到凭据变化、维护、角色移出范围或改为同步模式时均不转发原对话", async t => {
  const f = setup(t);
  const model = new ScriptedChatModel([]);
  const service = f.create(model);
  const original = f.enqueue("只发往原凭据。");
  f.secrets.set(f.resourceId, "offline-secret", new Date().toISOString());
  assert.notEqual(service.forRole(f.roleId)?.bindingKey, original.bindingKey);
  service.recoverRole(f.roleId);
  await until(() => !service.isBusy(f.roleId));
  assert.equal(f.record(original).status, "stale");
  const unavailable = f.enqueue("维护期间失效。");
  f.resources.beginMaintenance(f.resourceId);
  service.recoverRole(f.roleId);
  await until(() => !service.isBusy(f.roleId));
  assert.equal(f.record(unavailable).status, "stale");
  f.resources.endMaintenance(f.resourceId);
  for (const options of [{ roleIds: [] }, { mode: "assisted" as const }, { mode: "shadow" as const }]) {
    const job = f.enqueue("不再启用后台模型。");
    f.create(model, options).recoverRole(f.roleId);
    assert.equal(f.record(job).status, "stale");
  }
  assert.deepEqual(model.requests, []);
  assert.deepEqual(f.claims, []);
  assert.deepEqual(f.usage, []);
  assert.deepEqual(f.settled, Array(5).fill(f.windowId));
});

test("提交事件失败会回滚同事务的补写，队首任务单独失败，后继仍能完成", async t => {
  const f = setup(t);
  const model = new ScriptedChatModel([response(arrival), () => {
    service.schedule(f.roleId);
    return response();
  }]);
  const service = f.create(model);
  const first = f.enqueue("先到车站。");
  const second = f.enqueue("继续。");
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => db.exec(
    "CREATE TRIGGER reject_update BEFORE INSERT ON execution_stream_events " +
    "WHEN NEW.event_type = 'scene_state_updated' BEGIN SELECT RAISE(ABORT, 'blocked'); END;"));
  service.schedule(f.roleId);
  await until(() => !service.isBusy(f.roleId));
  assert.equal(f.record(first).status, "failed");
  const saved = f.record(second);
  assert.equal(saved.status, "empty");
  assert.equal(saved.latest.version, second.version);
  assert.notEqual(saved.latest.state.timeAndScene.location, "车站");
  assert.equal(saved.events.filter(e => e.type === "scene_state_updated").length, 0);
  assert.deepEqual(f.versions, []);
  assert.deepEqual(f.settled, [f.windowId]);
  assert.deepEqual(f.boundaries, [second.executionId]);
  assert.deepEqual(f.usage.map(call => call.status), ["succeeded", "succeeded"]);
});

test("仅末轮首次变为无效会按原版本通知刷新，重复无效、有效空和过期均不推送", async t => {
  const f = setup(t);
  const model = new ScriptedChatModel([response("{}"), response("{}"), response()]);
  const service = f.create(model);
  const run = async (job: SceneExtractionJob) => {
    service.schedule(job.roleId);
    await until(() => !service.isBusy(job.roleId));
    return f.record(job);
  };
  const first = await run(f.enqueue("本轮格式错误。"));
  assert.equal(first.status, "failed");
  assert.equal(first.invalid, true);
  assert.equal(first.latest.version, first.version);
  assert.equal(first.appliedVersion, null);
  assert.deepEqual(first.events.filter(event => event.type === "scene_state_updated").map(event => event.payload), [{
    executionId: first.executionId, replyMessageId: first.messageId, windowId: f.windowId,
    version: first.version, updatedKeys: [], createdAt: first.updatedAt,
  }]);
  const alreadyInvalid = await run(f.enqueue("已有标记。", 0, "嗯。", true));
  assert.equal(alreadyInvalid.status, "failed");
  assert.equal((await run(f.enqueue("本轮没有变化。"))).status, "empty");
  const expired = f.enqueue("不再转发。");
  f.stopped.add(f.roleId);
  const last = await run(expired);
  assert.equal(last.status, "stale");
  assert.equal(last.events.filter(event => event.type === "scene_state_updated").length, 1);
  assert.deepEqual(f.versions, [first.version]);
  assert.equal(model.requests.length, 3);
});

test("取材异常单独终结本轮，后续任务从原文正常领取", async t => {
  const f = setup(t);
  const model = new ScriptedChatModel([response()]);
  const service = f.create(model);
  const first = f.enqueue("无法读取。");
  const second = f.enqueue("可以读取。");
  t.mock.method(SceneExtractionStore.prototype, "sources", () => { throw new Error("READ_FAILED"); }, { times: 1 });
  service.schedule(f.roleId);
  await until(() => !service.isBusy(f.roleId));
  assert.equal(f.record(first).status, "failed");
  assert.equal(f.record(second).status, "empty");
  assert.equal(model.requests.length, 1);
  assert.equal(JSON.parse(model.requests[0]!.messages[0]!.content).sources.U1, "可以读取。");
  assert.deepEqual(f.settled, [f.windowId]);
});

test("同一任务已被重新领取时，旧调用只能结算自身用量", async t => {
  const f = setup(t);
  const slow = slowStream();
  const service = f.create(slow.model);
  const job = f.enqueue("迟到的结果。");
  service.schedule(f.roleId);
  await until(() => slow.requests.length === 1);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    const queue = new SceneExtractionStore(db, f.roleId);
    const now = new Date().toISOString();
    queue.recover(now);
    assert.equal(queue.claim(now)?.attempt, 2);
  });
  slow.release();
  await until(() => !service.isBusy(f.roleId));
  const saved = f.record(job);
  assert.equal(saved.status, "running");
  assert.equal(saved.attempt, 2);
  assert.equal(saved.latest.version, job.version);
  assert.deepEqual(f.claims, ["claim", "release"]);
  assert.deepEqual(f.usage.map(u => u.status), ["succeeded"]);
  assert.deepEqual(f.settled, []);
  assert.deepEqual(f.versions, []);
});
