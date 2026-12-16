import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import { extractWorldbookCluesFromScene } from "../../src/domain/scene-ledger.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const arrival = { field: "location", value: "车站", source: "R1", quote: "她走进车站" };
const goal = (step: string, source: string, quote: string, title = "整理相册") => ({ step, source, quote, title });
const candidate = (goals: ReturnType<typeof goal>[], changes: unknown[] = []) => reply(JSON.stringify({ goals, changes }));

async function setup(t: TestContext, answers: string[], outputs: ModelEvent[][], staged = false) {
  let time = Date.parse("2026-12-16T09:00:00+08:00");
  const now = () => new Date(time);
  const fixture = createFixture([], { now });
  const { roleId, windowId } = fixture;
  const resourceId = fixture.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
  if (staged) {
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
  const primary = new ScriptedChatModel(answers.map(reply));
  const auxiliary = new ScriptedChatModel(outputs);
  const checks: string[] = [];
  const actor: ModelPort = {
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        checks.push(String(request.messages[0]?.content));
        yield* reply('{"approved":false}');
      } else yield* primary.stream(request);
    },
  };
  const open = () => createBackendApp(fixture.app.config, {
    now, timeZone: "Asia/Shanghai", disableMemoryRuntime: true, disablePresetAssistant: true,
    sceneExtraction: { mode: "assisted", resourceId, modelName: "offline-extractor", roleIds: [roleId] },
    modelPortFactory: binding => binding.capability === "scene_extraction" ? auxiliary : actor,
  });
  let app = open();
  t.after(async () => { await app.close(); await fixture.close(); });
  const ledger = () => app.conversation.getWindowSceneState(roleId, windowId);
  const messages = () => app.services.messages.list(roleId, windowId, null, 40).items;
  const send = async (content: string) => {
    time += 60_000;
    const submitted = app.conversation.submitMessage(roleId, windowId,
      { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForQuiescent(roleId, 5000);
    const message = messages().at(-1)!;
    assert.equal(message.status, "completed");
    assert.equal(message.sender, "assistant");
    return { user: submitted.message.sequence, self: message.sequence };
  };
  const restart = async () => { await app.close(); app = open(); };
  return {
    get app() { return app; }, roleId, windowId, checks, ledger, messages, send, restart,
    advanceDays: (days: number) => { time += days * 86_400_000; },
    primary: primary.requests, auxiliary: auxiliary.requests,
  };
}

const context = (request: ModelRequest) => request.system + "\n" + request.turnContext;

test("同题意向、提议、应允与行动按本轮真实序号入库，跨天和重启都不补写履约", { timeout: 20_000 }, async t => {
  const f = await setup(t, [
    "“想好了吗？”", "“让我想想。”", "“我答应整理相册。”", "“我完成了整理相册。”",
    "*她开始整理相册。*", "*她完成了整理相册。*",
  ], [
    candidate([goal("intent", "U1", "我打算整理相册。")]),
    candidate([goal("proposal", "U1", "请你整理相册。")]),
    candidate([goal("accepted", "R1", "我答应整理相册。")]),
    candidate([goal("done", "R1", "我完成了整理相册。")]),
    candidate([goal("started", "R1", "她开始整理相册。")]),
    candidate([goal("done", "R1", "她完成了整理相册。")]),
  ]);
  const check = (step: string, source: "user" | "self", sequence: number, progress: string) => {
    assert.deepEqual(f.ledger().state.goals, [{
      title: "整理相册", progress, status: step === "done" ? "completed" : "active",
      lastStep: { step, source, sequence },
    }]);
  };
  // 关闭可选提示不会关掉宿主的事实核验。
  f.app.services.roles.saveRoleDialoguePreset(f.roleId, { guardrailsEnabled: false });
  check("intent", "user", (await f.send("我打算整理相册。")).user, "我打算整理相册。");
  check("proposal", "user", (await f.send("请你整理相册。")).user, "请你整理相册。");
  assert.match(context(f.primary[1]!), /整理相册（仅为打算/u);
  const accepted = await f.send("想好了吗？");
  assert.match(context(f.primary[2]!), /整理相册（仅为提议/u);
  check("accepted", "self", accepted.self, "我答应整理相册。");
  await f.restart();
  f.app.services.roles.saveRoleDialoguePreset(f.roleId, { guardrailsEnabled: true });
  f.advanceDays(3);
  await f.send("三天后，整理相册的进展怎么样了？");
  const resumed = context(f.primary[3]!);
  assert.match(resumed, /整理相册（已应允，是否履行未知/u);
  assert.doesNotMatch(resumed, /整理相册（进行中|已应允，未履行/u);
  assert.equal(f.ledger().lastScenePatchInvalid, true);
  check("accepted", "self", accepted.self, "我答应整理相册。");
  check("started", "self", (await f.send("先做一点吧。")).self, "她开始整理相册。");
  const done = await f.send("剩下的呢？");
  assert.match(context(f.primary[5]!), /整理相册（开始行动/u);
  await f.restart();
  check("done", "self", done.self, "她完成了整理相册。");
});

test("拒绝与撤销保留原话但不再提示正在履行，同轮错误候选不妨碍可靠的地点", { timeout: 15_000 }, async t => {
  const f = await setup(t, [
    "“让我想想。”", "“我拒绝整理相册。”", "“好。”", "*她走进车站。*", "“先坐会儿。”",
  ], [
    candidate([goal("proposal", "U1", "请你整理相册。")]),
    candidate([goal("declined", "R1", "我拒绝整理相册。")]),
    candidate([goal("intent", "U1", "我打算归还画册。", "归还画册")]),
    candidate([goal("changed", "U1", "我决定取消归还画册。", "归还画册"),
      goal("done", "R1", "她完成了整理相册。")], [arrival]),
    candidate([]),
  ]);
  await f.send("请你整理相册。");
  const refused = await f.send("你怎么想？");
  await f.send("我打算归还画册。");
  const cancelled = await f.send("我决定取消归还画册。");
  const record = f.ledger();
  assert.equal(record.lastScenePatchInvalid, false);
  assert.equal(record.state.timeAndScene.location, "车站");
  assert.deepEqual(record.state.goals.map(g => g.lastStep), [
    { step: "declined", source: "self", sequence: refused.self },
    { step: "changed", source: "user", sequence: cancelled.user },
  ]);
  assert.deepEqual(extractWorldbookCluesFromScene(record.state), ["车站"]);
  await f.send("整理相册和归还画册的进展怎么样了？");
  const prompt = context(f.primary[4]!);
  assert.match(prompt, /整理相册（拒绝.*归还画册（变更/u);
  assert.match(prompt, /不要沿用已经失效的约定/u);
  assert.doesNotMatch(prompt, /相册（进行中|画册（进行中|进行中目标/u);
  assert.deepEqual(f.ledger().state.goals, record.state.goals);
});

test("重答从前一条有效快照重新核验，删除替代回复后恢复原提议", { timeout: 15_000 }, async t => {
  const f = await setup(t, ["“稍等。”", "“我答应整理相册。”", "“我拒绝整理相册。”"], [
    candidate([goal("proposal", "U1", "请你整理相册。")]),
    candidate([goal("accepted", "R1", "我答应整理相册。")]),
    candidate([goal("declined", "R1", "我拒绝整理相册。")]),
  ]);
  await f.send("请你整理相册。");
  const initial = f.ledger().state.goals;
  assert.equal(initial[0]?.lastStep?.step, "proposal");
  const old = await f.send("你的回答呢？");
  assert.equal(f.ledger().state.goals[0]?.lastStep?.step, "accepted");
  f.app.conversation.regenerateLatestReply(f.roleId, f.windowId, f.messages().at(-1)!.messageId);
  await f.app.conversation.waitForQuiescent(f.roleId, 5000);
  const replacement = f.messages().at(-1)!;
  assert.ok(replacement.sequence > old.self);
  assert.match(context(f.primary[2]!), /整理相册（仅为提议/u);
  assert.deepEqual(f.ledger().state.goals[0]?.lastStep, {
    step: "declined", source: "self", sequence: replacement.sequence,
  });
  f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, replacement.messageId);
  await f.restart();
  assert.deepEqual(f.ledger().state.goals, initial);
});

test("角色的意向不能借目标变化单独触发要求用户履行的阶段复核", { timeout: 10_000 }, async t => {
  const f = await setup(t, ["“我打算递出纸质信封。”"], [
    candidate([goal("intent", "R1", "我打算递出纸质信封。", "递出纸质信封")]),
  ], true);
  await f.send("最近忙什么？");
  assert.equal(f.ledger().state.goals[0]?.lastStep?.step, "intent");
  assert.equal(f.checks.length, 0);
  assert.equal(f.ledger().state.progression?.currentStageId, "closed");
});

test("阶段复核只看真实发言和启用的手工目标，停用后快照及变化摘要都不再转发", { timeout: 15_000 }, async t => {
  const f = await setup(t, ["“我打算整理相册。”", "*她走进车站。*“我打算归还画册。”"], [
    candidate([goal("intent", "R1", "我打算整理相册。")]),
    candidate([goal("intent", "R1", "我打算归还画册。", "归还画册")], [arrival]),
  ], true);
  const initial = f.ledger();
  initial.state.goals.push({ title: "手工蓝签", progress: "只供手工参考", status: "active" });
  f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, {
    state: initial.state, expectedVersion: initial.version,
  });
  await f.send("我在柜台当面递出纸质信封。");
  const saved = f.ledger().state.goals;
  assert.equal(saved[1]?.lastStep?.step, "intent");
  assert.equal(f.checks.length, 1);
  assert.match(f.checks[0]!, /#\d+ 角色：.*我打算整理相册/u);
  assert.match(f.checks[0]!, /【目标账本】手工蓝签/u);
  assert.doesNotMatch(f.checks[0]!, /整理相册（仅为|整理相册\(active\)/u);
  // 模拟旧内联模型在自由文本摘要里复述目标，禁用组后不能从旧快照再次投递。
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const store = new SceneLedgerStore(business.db, f.roleId);
    const previous = store.getMessageSnapshot(f.messages().at(-1)!.messageId)!;
    store.saveMessageSnapshot({
      ...previous, now: previous.createdAt,
      changeFlags: { ...previous.changeFlags, summary: "手工蓝签仍待处理" },
    });
  });
  const { builtinGroups } = f.app.services.roles.getRoleDialoguePreset(f.roleId);
  f.app.services.roles.saveRoleDialoguePreset(f.roleId, {
    builtinGroups: { ...builtinGroups, goals: { ...builtinGroups.goals, enabled: false } },
  });
  await f.send("我又在柜台当面递出纸质信封。");
  assert.equal(f.checks.length, 2);
  assert.doesNotMatch(f.checks[1]!, /手工蓝签|只供手工参考|【目标账本】|目标=|整理相册\(active\)/u);
  assert.doesNotMatch(context(f.primary[1]!), /手工蓝签|只供手工参考|【目标账本】/u);
  assert.doesNotMatch(context(f.auxiliary[1]!) + f.auxiliary[1]!.messages[0]!.content, /手工蓝签|goals/u);
  assert.equal(f.ledger().state.timeAndScene.location, "车站");
  assert.deepEqual(f.ledger().state.goals, saved);
  assert.equal(f.ledger().state.progression?.currentStageId, "closed");
});
