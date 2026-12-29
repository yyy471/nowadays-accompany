import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ConversationOutputDelivery } from "../../src/application/conversation/conversation-output-delivery.js";
import { settleSceneExtraction } from "../../src/application/conversation/deferred-scene-extraction.js";
import { sceneReplyKey, sceneSourceKey } from "../../src/application/conversation/roleplay/scene-source.js";
import { resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { pendingSceneSignals, profileKey } from "../../src/domain/scene-field-overlay.js";
import { windowSceneStateSchema, type SceneLedgerPatch } from "../../src/domain/scene-ledger.js";
import type { ModelPort, ModelRequest } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LatestMessageOperations } from "../../src/storage/conversation/latest-message-operations.js";
import { SceneExtractionStore, type SceneExtractionJob } from "../../src/storage/conversation/scene-extraction-store.js";
import { SceneFieldStore } from "../../src/storage/conversation/scene-field-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, deferred } from "../fixtures/conversation-fixture.js";

const initial = () => windowSceneStateSchema.parse({
  timeAndScene: { location: "咖啡馆", subLocation: "窗边", backgroundCategory: "indoor", weather: "小雨" },
  present: [{ kind: "role", name: "阿澄", position: "长椅上", holding: "旧手袋" }],
  goals: [{ title: "归还书本", progress: "等朋友" }], relationshipAndTone: { tone: "熟络" },
  userLocked: { windowRules: ["不能替我决定"] },
});

test("真实前台连续三轮快速追问，提取阻塞期间咖啡馆和还书目标不退出提示，仅提示手持物待核对",
  { timeout: 15_000 }, async t => {
    const fixture = createFixture([]);
    const { roleId, windowId } = fixture;
    const resourceId = fixture.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
    fixture.app.roleAccess.withStore(roleId, ({ business }) =>
      new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
    fixture.app.conversation.updateWindowSceneState(roleId, windowId, { state: initial(), expectedVersion: 0 });
    await fixture.app.close();
    const started = deferred<void>(), release = deferred<void>();
    const calls: ModelRequest[] = [];
    const actor: ModelPort = { async *stream(request) {
      calls.push(request);
      yield { type: "text_delta", text: calls.length === 1 ? "*她伸手翻找包里的东西。*" : "“嗯。”" };
      yield { type: "completed", stopReason: "stop" };
    } };
    const extractor: ModelPort = { async *stream() {
      started.resolve();
      await release.promise;
      yield { type: "text_delta", text: '{"changes":[],"goals":[]}' };
      yield { type: "completed", stopReason: "stop" };
    } };
    const app = createBackendApp(fixture.app.config, {
      disableMemoryRuntime: true, disablePresetAssistant: true,
      sceneExtraction: { mode: "deferred", roleIds: [roleId], resourceId, modelName: "offline-scene", timeoutMs: 20_000 },
      modelPortFactory: binding => binding.capability === "scene_extraction" ? extractor : actor,
    });
    t.after(async () => { release.resolve(); await app.close(); await fixture.close(); });
    const send = async (content: string) => {
      app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForIdle(roleId, 4000);
    };
    await send("还在等朋友么？");
    await started.promise;
    for (const question of ["那本书你带了吗？", "能给我看看吗？", "找到了没有？"]) {
      await send(question);
      const prompt = calls.at(-1)!.turnContext!;
      for (const fact of ["咖啡馆", "归还书本", "等朋友", "熟络", "阿澄", "不能替我决定", "手持物尚待核对"]) {
        assert.ok(prompt.includes(fact), fact);
      }
      assert.doesNotMatch(prompt, /旧手袋|地点尚待核对|新目标或进展尚待核对/u);
    }
    assert.equal(calls.length, 4);
    const inspect = () => app.roleAccess.withStore(roleId, ({ business }) =>
      new SceneFieldStore(business.db, roleId).pending(windowId));
    assert.ok(inspect().length >= 2);
    release.resolve();
    await app.conversation.waitForQuiescent(roleId, 5000);
    assert.deepEqual(inspect(), []);
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.present[0]?.holding, "旧手袋");
  });

const now = "2026-12-17T08:00:00.000Z";
const arrival = "*她走进咖啡馆。小青穿着蓝色外套。*";
const patch: SceneLedgerPatch = {
  timeAndScene: { location: "咖啡馆", subLocation: "吧台" },
  characterProfiles: [{ name: "小青", clothing: "蓝色外套" }],
};

/** 用正式输出代际和消息事务制造两份独立领取。结算顺序由用例控制，不靠计时器撞时序。 */
function setup(t: TestContext) {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  return app.roleAccess.withStore(roleId, ({ business }) => {
    const { db } = business;
    const presets = new RoleDialoguePresetStore(db, roleId);
    presets.saveConfig({ legacySceneLedgerEnabled: true }, null);
    const preset = resolveEffectiveRolePreset(presets.getConfig());
    const { dialogueMode } = preset;
    const store = new ConversationStore(db, roleId);
    const ledger = new SceneLedgerStore(db, roleId);
    const fields = new SceneFieldStore(db, roleId);
    const queue = new SceneExtractionStore(db, roleId);
    const current = () => ledger.getWindowState(windowId, dialogueMode);
    ledger.saveWindowState({ windowId, now, state: initial(), userEdit: true });
    const deliver = (content = arrival, resetScene = false, user = "我来找你。") => {
      business.submitMessage(roleId, windowId, { content: user, sourcePlatform: "nowadays", submissionId: randomUUID() });
      const { execution, messages } = store.beginExecution({ windowId })!;
      const { executionId } = execution;
      const output = new ConversationOutputDelivery(store, {
        executionId, windowId, channel: "scene", dialogueMode, roleName: "阿澄", resume: false, now: () => new Date(now),
      });
      output.finish(content, {});
      const outputEpoch = output.outputEpoch!;
      const { replyMessage } = store.commitConversation({
        executionId, content, outputEpoch, statePatch: {}, countsAsConversationRound: false,
        onBeforeComplete({ replyMessage: { messageId, sequence }, now }) {
          const saved = ledger.commitTurnSceneState({
            windowId, dialogueMode, messageId, sequence, patches: [], capturedBlocks: [], invalidScenePatch: false, now,
            ...(resetScene && { laterSceneFromVersion: current().version }),
            allowedBuiltinGroups: preset.enabledBuiltinGroups,
            enabledSectionKeys: new Set([...preset.enabledBuiltinGroups].map(key => "builtin:" + key)),
          });
          const job = { windowId, dialogueMode, messageId, sequence, executionId, version: saved.version,
            stageEntryId: saved.stageEntryId, definitionRevision: store.getRoleContext().definitionRevision,
            presetVersion: preset.version, sourceKey: sceneSourceKey(execution, messages), replyKey: sceneReplyKey(content, outputEpoch),
            bindingKey: "a".repeat(32), resetScene, protectPlace: false, now };
          assert.ok(queue.enqueue(job));
          fields.register(job, pendingSceneSignals(saved.state, preset.enabledBuiltinGroups, content, [user], false), now);
        },
      });
      const claimed = queue.claim(now, true)!;
      assert.equal(claimed.messageId, replyMessage.messageId);
      return claimed;
    };
    const commit = (job: SceneExtractionJob, change: SceneLedgerPatch) =>
      settleSceneExtraction(db, job, { patch: change, rejected: [] }, now)!.settled;
    const edit = (values: Partial<ReturnType<typeof initial>>) => {
      const { state, version } = current();
      return ledger.saveWindowState({ windowId, now, state: { ...state, ...values }, expectedVersion: version, userEdit: true });
    };
    return { db, app, roleId, windowId, store, ledger, business, fields, queue, presets, current, deliver, commit, edit };
  });
}

test("手改车站后旧地点冲突，独立人物档案仍按原出处合入，V60 等式和快照回放保持正确", t => {
  const f = setup(t);
  const job = f.deliver();
  const before = f.fields.rows(job.messageId).find(r => r.key === "place")!;
  const edited = f.edit({ timeAndScene: { ...f.current().state.timeAndScene, location: "车站", subLocation: "候车室" } });
  const anchor = f.fields.anchors(f.windowId).find(a => a.key === "place")!;
  assert.ok(anchor.manualRevision > before.baseManualRevision);
  assert.equal(f.fields.rows(job.messageId).find(r => r.key === "place")!.status, "conflict");
  const result = f.commit(job, patch);
  assert.equal(result.status, "applied");
  assert.ok(result.fields!.conflicts.includes("place"));
  assert.ok(result.fields!.applied.includes(profileKey("小青")));
  assert.equal(result.fields!.resultingVersion, edited.version + 1);
  assert.deepEqual(f.current().state.timeAndScene, edited.state.timeAndScene);
  assert.equal(f.current().state.characterProfiles[0]?.clothing, "蓝色外套");
  const saved = f.queue.get(job.messageId)!;
  assert.equal(saved.expectedVersion, edited.version);
  assert.equal(saved.appliedVersion, saved.expectedVersion + 1);
  assert.equal(f.ledger.getMessageSnapshot(job.messageId)!.snapshot.timeAndScene.subLocation, "窗边");
  assert.deepEqual(f.fields.anchors(f.windowId).find(a => a.key === "place"), anchor);
  assert.equal(settleSceneExtraction(f.db, job, { patch, rejected: [] }, now), null);
  assert.deepEqual(f.db.pragma("foreign_key_check"), []);
});

test("同窗消息二先完成，消息一独有档案可合入，地点与第二轮快照、来源不能被倒写", t => {
  const f = setup(t);
  const first = f.deliver(), second = f.deliver("*她走进车站。*");
  const newer = f.commit(second, { timeAndScene: { location: "车站" } });
  assert.equal(newer.status, "applied");
  const older = f.commit(first, patch);
  assert.equal(older.status, "applied");
  assert.ok(older.fields!.conflicts.includes("place"));
  assert.deepEqual(older.fields!.applied, [profileKey("小青")]);
  const latest = f.current();
  assert.equal(latest.version, second.version + 2);
  assert.equal(latest.lastMessageId, second.messageId);
  assert.equal(latest.state.timeAndScene.location, "车站");
  assert.equal(latest.state.characterProfiles[0]!.name, "小青");
  assert.deepEqual(f.ledger.getMessageSnapshot(second.messageId)?.snapshot, latest.state);
  assert.equal(f.fields.anchors(f.windowId).find(a => a.key === "place")?.sourceMessageId, second.messageId);
  assert.equal(f.fields.anchors(f.windowId).find(a => a.key === profileKey("小青"))?.sourceMessageId, first.messageId);
  assert.equal(f.queue.get(first.messageId)?.expectedVersion, f.queue.get(second.messageId)?.appliedVersion);
});

test("后轮原样确认同一地点也能挡住旧地点，未变值不伪造账本更新", t => {
  const f = setup(t);
  const first = f.deliver("*她走进车站。*"), second = f.deliver();
  assert.equal(f.commit(second, { timeAndScene: { location: "咖啡馆" } }).status, "empty");
  const old = f.commit(first, { timeAndScene: { location: "车站" } });
  assert.ok(old.fields?.conflicts.includes("place"));
  assert.equal(f.current().version, second.version);
  assert.equal(f.current().state.timeAndScene.location, "咖啡馆");
});

test("个人换场的隐含写入只依赖本人站位，手改另一人不阻断地点，重复结算不再写入", t => {
  const f = setup(t);
  const { present } = initial();
  f.edit({ present: [...present, { ...present[0]!, name: "访客", kind: "protagonist", position: "柜台旁" }] });
  const job = f.deliver("*她走进书房。*");
  const edited = f.edit({ present: f.current().state.present.map(p => p.kind === "protagonist" ? { ...p, position: "门外" } : p) });
  const move = { timeAndScene: { location: "书房" } };
  assert.equal(f.commit(job, move).status, "applied");
  const deps = f.fields.dependencies(job.messageId).filter(e => e.key === "place").map(e => e.dependency);
  assert.ok(deps.includes("position:role"));
  assert.ok(!deps.includes("position:protagonist"));
  const saved = f.current();
  assert.equal(saved.version, edited.version + 1);
  assert.equal(saved.state.timeAndScene.location, "书房");
  assert.deepEqual(saved.state.present.map(p => p.position), ["", "门外"]);
  assert.deepEqual(f.ledger.getMessageSnapshot(job.messageId)?.snapshot.present.map(p => p.position), ["", "柜台旁"]);
  assert.equal(settleSceneExtraction(f.db, job, { patch: move, rejected: [] }, now), null);
  assert.deepEqual(f.current(), saved);
});

test("异步抵达晚于本人站位手改或用户锁修改时，站位和关联地点不能倒写", t => {
  const f = setup(t);
  const job = f.deliver("*她走进书房。*");
  const move = { timeAndScene: { location: "书房" } };
  const edited = f.edit({ present: [{ ...f.current().state.present[0]!, position: "柜台后" }] });
  const rejected = f.commit(job, move);
  assert.equal(rejected.status, "stale");
  assert.ok(rejected.fields?.conflicts.includes("place"));
  assert.deepEqual(f.current(), edited);
  const next = f.deliver("*她走进书房。*");
  const locked = f.edit({ userLocked: { windowRules: ["不许换场"], protagonistAppearance: "戴帽" } });
  assert.equal(f.commit(next, move).status, "stale");
  assert.deepEqual(f.current(), locked);
});

test("后轮原样确认手持物也推进来源，前轮只能合入独立档案", t => {
  const f = setup(t);
  const first = f.deliver("*她拿起书本。小青穿着蓝色外套。*"), second = f.deliver("*她拿着旧手袋。*");
  const person = { name: "阿澄", kind: "role" } as const;
  assert.equal(f.commit(second, { upsertPresent: [{ ...person, holding: "旧手袋" }] }).status, "empty");
  const old = f.commit(first, { upsertPresent: [{ ...person, holding: "书本" }], characterProfiles: patch.characterProfiles });
  assert.ok(old.fields?.conflicts.includes("holding:role"));
  assert.deepEqual(old.fields?.applied, [profileKey("小青")]);
  assert.equal(f.current().state.present[0]!.holding, "旧手袋");
  assert.equal(f.fields.anchors(f.windowId).find(a => a.key === "holding:role")?.sourceMessageId, second.messageId);
});

test("仅预测到站位变化时，手改站位不阻断同一地点的子地点补充", t => {
  const f = setup(t);
  const job = f.deliver("*她走进咖啡馆的吧台区。*");
  const edited = f.edit({ present: [{ ...f.current().state.present[0]!, position: "椅子上" }] });
  assert.equal(f.fields.rows(job.messageId).find(row => row.key === "position:role")?.status, "conflict");
  const result = f.commit(job, { timeAndScene: { subLocation: "吧台区" } });
  assert.deepEqual(result.fields?.applied, ["place"]);
  assert.equal(f.current().state.timeAndScene.subLocation, "吧台区");
  assert.deepEqual(f.current().state.present, edited.state.present);
});

test("站位和相对位置必须一起提交，全部冲突时不推进账本、不发送更新", t => {
  const f = setup(t);
  const job = f.deliver("*她走近我，站到我对面。*");
  assert.ok(f.fields.dependencies(job.messageId).some(d => d.key === "spatial" && d.dependency === "position:role"));
  const edited = f.edit({ spatialRelations: "隔门交谈" });
  const result = f.commit(job, { spatialRelations: "面对面", upsertPresent: [{ kind: "role", name: "阿澄", position: "对面" }] });
  assert.deepEqual(result.fields?.conflicts.sort(), ["position:role", "spatial"]);
  assert.deepEqual(f.current(), edited);
  assert.equal(f.store.listStreamEventsAfter(f.windowId, 0).filter(e => e.type === "scene_state_updated").length, 0);
});

test("跨日只失效旧时段、动作和站位，仍可合入持久档案", t => {
  const f = setup(t);
  const dayOne = f.deliver("*她走近我，天色暗了。小青穿着蓝色外套。*");
  const dayTwo = f.deliver("“早。”", true, "第二天早上。");
  assert.equal(f.fields.rows(dayOne.messageId).find(r => r.key === "time")?.status, "invalidated");
  assert.equal(f.fields.rows(dayOne.messageId).find(r => r.key === "position:role")?.status, "invalidated");
  const result = f.commit(dayOne, { timeAndScene: { weather: "旧天气" }, characterProfiles: patch.characterProfiles,
    upsertPresent: [{ kind: "role", name: "阿澄", action: "抬手", position: "对面" }] });
  assert.equal(result.status, "applied");
  const latest = f.current();
  assert.equal(latest.lastMessageId, dayTwo.messageId);
  assert.equal(latest.state.timeAndScene.weather, "");
  assert.equal(latest.state.present[0]!.position, "");
  assert.equal(latest.state.present[0]!.action, "");
  assert.equal(latest.state.characterProfiles[0]!.name, "小青");
  assert.equal(latest.state.goals[0]!.title, "归还书本");
});

for (const kind of ["预设", "阶段", "角色定义", "输出代际", "用户原文", "回复正文", "撤回"] as const) {
  test(kind + "变化拒绝迟到的整笔补写并终结待核对状态", t => {
    const f = setup(t);
    const job = f.deliver();
    switch (kind) {
      case "预设": f.presets.saveConfig({ guardrailsEnabled: false }, null); break;
      case "阶段": f.ledger.setWindowStage({ windowId: f.windowId, dialogueMode: "chat", currentStageId: "new", now }); break;
      case "角色定义": f.business.updateDefinition({ roleId: f.roleId, definitionText: "新设定" }); break;
      case "输出代际": f.db.prepare(`INSERT INTO execution_outputs(execution_id,output_epoch,role_id,window_id,message_id,channel,state,
        parser_version,created_at,updated_at) VALUES (?,2,?,?,?,'scene','completed',1,?,?)`)
        .run(job.executionId, f.roleId, f.windowId, job.messageId, now, now); break;
      case "用户原文": f.db.prepare("UPDATE messages SET content='改口' WHERE processed_by_execution_id=?").run(job.executionId); break;
      case "回复正文": f.db.prepare("UPDATE messages SET content='另一稿' WHERE message_id=?").run(job.messageId); break;
      case "撤回": f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, job.messageId); break;
    }
    if (["预设", "阶段", "角色定义", "撤回"].includes(kind)) assert.deepEqual(f.fields.pending(f.windowId), []);
    const before = f.current();
    assert.equal(f.commit(job, patch).status, "stale");
    assert.deepEqual(f.current(), before);
    assert.ok(f.fields.rows(job.messageId).every(row => row.status === "invalidated"));
    assert.deepEqual(f.fields.pending(f.windowId), []);
  });
}

test("无原话的目标完成事件不落账，不影响同一补丁内有依据的档案", t => {
  const f = setup(t);
  const job = f.deliver();
  const result = f.commit(job, { characterProfiles: patch.characterProfiles, upsertGoals: [
    { title: "归还书本", status: "completed", progress: "我已归还书本。", basis: "我已归还书本。", step: "done" },
  ] });
  assert.deepEqual(result.fields!.applied, [profileKey("小青")]);
  assert.deepEqual(f.current().state.goals, initial().goals);
});

for (const applied of [false, true]) {
  test("DL-204 重生成失败恢复原回复和" + (applied ? "已补写快照，不重派" : "仍在途的字段，允许原领取结算"), t => {
    const f = setup(t);
    const job = f.deliver();
    if (applied) f.commit(job, patch);
    const original = f.current();
    const operations = new LatestMessageOperations(f.db, f.roleId);
    operations.prepareRegenerateLatestRound({ windowId: f.windowId, messageId: job.messageId, now,
      onMutated: () => f.ledger.rollbackToLatestActiveMessage(f.windowId, job.dialogueMode, now) });
    assert.equal(f.current().lastMessageId, null);
    assert.deepEqual(f.fields.pending(f.windowId), []);
    assert.ok(operations.markRegenerationStarted(f.windowId, job.executionId, now));
    operations.finalizeRegeneration(f.windowId, job.executionId, false, now);
    assert.equal(f.current().lastMessageId, original.lastMessageId);
    assert.deepEqual(f.current().state, original.state);
    if (applied) {
      assert.deepEqual(f.fields.pending(f.windowId), []);
      assert.equal(f.queue.claim(now), null);
    } else {
      assert.deepEqual(f.fields.pending(f.windowId).map(p => p.messageId), [job.messageId]);
      assert.equal(f.commit(job, patch).status, "applied");
      assert.equal(f.current().state.characterProfiles[0]?.name, "小青");
    }
  });
}

test("撤回已补写的末轮时从上一条有效快照恢复字段来源和用户锁定区", t => {
  const f = setup(t);
  const first = f.deliver();
  f.commit(first, patch);
  const second = f.deliver("*她走进车站。*");
  f.commit(second, { timeAndScene: { location: "车站" } });
  f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, second.messageId);
  assert.equal(f.current().lastMessageId, first.messageId);
  assert.equal(f.current().state.timeAndScene.location, "咖啡馆");
  assert.deepEqual(f.current().state.userLocked, initial().userLocked);
  assert.equal(f.fields.anchors(f.windowId).find(a => a.key === "place")?.sourceMessageId, first.messageId);
});

test("延迟着装提取支持连续两轮合法更新且始终保留前台 baseOutfitId", t => {
  const f = setup(t);
  f.edit({
    roleAttire: {
      baseOutfitId: "outfit-coat", state: "intact", effectiveClothing: "", occlusionNote: "", hairAndBodyDelta: "",
    },
  });
  const first = f.deliver("*她换上深蓝针织衫。*");
  const res1 = f.commit(first, { roleAttire: { state: "modified", effectiveClothing: "深蓝针织衫" } });
  assert.equal(res1.status, "applied");
  assert.equal(f.current().state.roleAttire?.baseOutfitId, "outfit-coat");
  assert.equal(f.current().state.roleAttire?.state, "modified");
  assert.equal(f.current().state.roleAttire?.effectiveClothing, "深蓝针织衫");
  const second = f.deliver("*她又换上干爽灰毛衣。*");
  const res2 = f.commit(second, { roleAttire: { state: "modified", effectiveClothing: "干爽灰毛衣" } });
  assert.equal(res2.status, "applied");
  assert.equal(f.current().state.roleAttire?.baseOutfitId, "outfit-coat");
  assert.equal(f.current().state.roleAttire?.state, "modified");
  assert.equal(f.current().state.roleAttire?.effectiveClothing, "干爽灰毛衣");
});

test("外置失败落为持久不确定，后继空轮不能复活旧物，迟到失败不压过手改", t => {
  const f = setup(t);
  const previous = f.deliver("*她拿起手袋。*");
  const next = f.deliver("“嗯。”");
  assert.equal(settleSceneExtraction(f.db, previous, "failed", now)?.settled.status, "failed");
  assert.equal(settleSceneExtraction(f.db, next, { patch: null, rejected: [] }, now)?.settled.status, "empty");
  const projection = () => f.ledger.projectCurrent(f.windowId, f.current());
  assert.equal(projection().state.present[0]?.holding, "");
  assert.equal(f.fields.anchors(f.windowId, ["holding:role"])[0]?.status, "uncertain");
  const late = f.deliver("*她拿起手袋。*");
  f.edit({ present: [{ ...initial().present[0]!, holding: "新手袋" }] });
  settleSceneExtraction(f.db, late, "failed", now);
  assert.equal(projection().state.present[0]?.holding, "新手袋");
  assert.equal(f.fields.anchors(f.windowId, ["holding:role"])[0]?.status, "confirmed");
});

test("旧库仅有 invalidScenePatch 的快照保守投影，后续空轮继承，手改只解除对应字段", t => {
  const f = setup(t);
  const old = f.deliver("“嗯。”");
  settleSceneExtraction(f.db, old, { patch: null, rejected: [] }, now);
  f.db.prepare("UPDATE message_scene_snapshots SET change_flags_json = ? WHERE message_id = ?")
    .run(JSON.stringify({ invalidScenePatch: true }), old.messageId);
  const view = () => f.ledger.projectCurrent(f.windowId, f.current()).state.present[0]!;
  assert.equal(view().holding, "");
  assert.equal(view().position, "");
  f.edit({ present: [{ ...initial().present[0]!, holding: "手改物品" }] });
  assert.equal(view().holding, "手改物品");
  const next = f.deliver("“嗯。”");
  settleSceneExtraction(f.db, next, { patch: null, rejected: [] }, now);
  assert.equal(view().holding, "手改物品");
  assert.equal(view().position, "");
  const snap = f.ledger.getMessageSnapshot(next.messageId)!;
  assert.equal(f.ledger.projectSnapshot(snap).present[0]!.position, "");
});
