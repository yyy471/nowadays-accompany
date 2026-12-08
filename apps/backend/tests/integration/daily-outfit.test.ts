import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { createEmptyWindowSceneState, roleAttireSchema } from "../../src/domain/scene-ledger.js";
import { DailyOutfitCoordinator, parseDailyOutfitSelection } from "../../src/application/conversation/daily-outfit-coordinator.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import {
  createFixture,
  ScriptedChatModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function submit(fixture: Fixture, content: string): void {
  fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
  });
}

function toolCall(
  callId: string,
  name: string,
  args: Record<string, unknown>,
): ModelEvent[] {
  return [
    { type: "tool_call", callId, name, arguments: args },
    { type: "completed", stopReason: "tool_calls" },
  ];
}

function reply(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

async function importOutfit(
  fixture: Fixture,
  name: string,
  description?: string,
): Promise<string> {
  return (await fixture.app.services.appearance.importOutfit(fixture.roleId, {
    name,
    ...(description === undefined ? {} : { description }),
    home: { fileName: "home.png", data: PNG_1X1 },
  })).outfitId;
}

test("cold start picks daily clothes before replying and preserves the story's outfit", { timeout: 60_000 }, async () => {
  const clock = { now: new Date("2026-11-08T01:00:00.000Z") };
  const fixture = createFixture([], { now: () => clock.now });
  let restarted: ReturnType<typeof createBackendApp> | undefined;
  try {
    const raincoat = await importOutfit(fixture, "雨衣", "黄色防水外套");
    const sweater = await importOutfit(fixture, "毛衣", "蓝色针织");
    const coat = await importOutfit(fixture, "大衣");
    await importOutfit(fixture, "睡衣");
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: raincoat, outfitReviewedOn: "2026-11-07" },
    });
    fixture.app.services.roles.updateDefinition(fixture.roleId, {
      definition: {
        text: "未来身份：密信接收人",
        payload: {
          userCallName: "石榴",
          stageCardSet: {
            spec: "nowadays.stage-card-bundle/v1",
            name: "阿澄",
            defaultStageId: "before",
            stages: [
              { stageId: "before", title: "初来", order: 1, profile: "旧设定：访客" },
              { stageId: "current", title: "看店", order: 2, profile: "独自看店，等{{user}}来帮忙。" },
              { stageId: "future", title: "密信接收人", order: 3, profile: "未来身份：密信接收人" },
            ],
          },
        },
      },
    });
    withStorage(fixture, storage => {
      new SceneLedgerStore(storage.business.db, fixture.roleId).saveWindowState({
        windowId: fixture.windowId,
        now: clock.now.toISOString(),
        state: {
          ...createEmptyWindowSceneState("story"),
          roleAttire: roleAttireSchema.parse({ baseOutfitId: raincoat }),
        },
      });
    });
    fixture.app.conversation.setWindowStage(fixture.roleId, fixture.windowId, { stageId: "current" });
    await fixture.app.close();

    const model = new ScriptedChatModel([
      (request) => {
        assert.equal(request.maxOutputTokens, 256);
        assert.deepEqual(request.tools, []);
        assert.match(JSON.stringify(request.messages), /毛衣/);
        return reply(JSON.stringify({ outfitId: sweater }));
      },
      (request) => {
        assert.match(request.turnContext ?? "", /当前在身着装】雨衣/);
        assert.doesNotMatch(`${request.system}\n${request.turnContext ?? ""}`, /毛衣|大衣|睡衣/);
        return toolCall("wardrobe", "wardrobe_list", {});
      },
      (request) => {
        const text = JSON.stringify(request.messages);
        assert.match(text, /雨衣/);
        assert.match(text, /毛衣/);
        assert.ok(text.includes(coat));
        assert.match(text, /睡衣/);
        assert.match(text, /\\"sprites\\":\[/);
        return reply("“我们接着走吧。”");
      },
    ]);
    restarted = createBackendApp(fixture.app.config, {
      disableMemoryRuntime: true, now: () => clock.now, modelPortFactory: () => model,
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    restarted.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "继续刚才的剧情，衣柜里还有哪些衣服？", submissionId: randomUUID(), sourcePlatform: "nowadays",
    });
    for (let attempt = 0; model.requests.length < 3 && attempt < 200; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await restarted.conversation.waitForIdle(fixture.roleId);
    const outfitPrompt = JSON.stringify(model.requests[0]?.messages);
    assert.match(outfitPrompt, /独自看店，等石榴来帮忙/u);
    assert.doesNotMatch(outfitPrompt, /访客|密信接收人/u);
    const state = restarted.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, sweater);
    assert.equal(state.outfitReviewedOn, "2026-11-08");
    const list = restarted.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    assert.equal(list.segments[0]?.outfitId, raincoat);
    assert.equal(model.requests.length, 3);
    const calls = restarted.roleAccess.withStore(fixture.roleId, storage =>
      storage.business.db.prepare("SELECT execution_id, purpose, status FROM model_calls WHERE purpose = 'autonomous'").all());
    assert.deepEqual(calls, [{ execution_id: null, purpose: "autonomous", status: "succeeded" }]);
  } finally {
    await restarted?.close();
    await fixture.close();
  }
});

test("morning checks after a clock jump claim one call and respect the lease", async () => {
  const clock = { now: new Date("2026-11-08T22:30:00.000Z") };
  const fixture = createFixture([], { now: () => clock.now });
  let daily: DailyOutfitCoordinator | undefined;
  try {
    const next = await importOutfit(fixture, "晨间外套");
    const prior = await importOutfit(fixture, "昨天的外套");
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: prior, outfitReviewedOn: "2026-11-08" } });
    const model = new ScriptedChatModel([reply(JSON.stringify({ outfitId: next }))]);
    let admitted = false;
    let releases = 0;
    daily = new DailyOutfitCoordinator({
      access: fixture.app.roleAccess,
      bindings: new ModelBindingResolver(fixture.app.appStore, fixture.app.roleAccess),
      model: () => model,
      claim: () => ({ admitted, release: () => { releases += 1; } }),
      candidates: () => [fixture.roleId],
      canStart: () => true, isChatRunning: () => false, timeZone: "Asia/Shanghai", now: () => clock.now,
      changed: () => undefined, idle: () => undefined, onModelCallFinished: () => undefined,
    });
    daily.checkMorning();
    assert.equal(daily.isBusy(fixture.roleId), false);
    clock.now = new Date("2026-11-08T23:20:00.000Z");
    daily.checkMorning();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(model.requests.length, 0, "维护期租约拒绝时不消费模型调用");
    admitted = true;
    daily.checkMorning();
    daily.checkMorning();
    await new Promise<void>(resolve => setImmediate(resolve));
    daily.checkMorning();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(model.requests.length, 1);
    assert.equal(releases, 1);
    assert.equal(fixture.app.services.roles.getState(fixture.roleId).state.outfitId, next);
  } finally {
    await daily?.close();
    await fixture.close();
  }
});

test("选衣请求被取消后，同日恢复仍可重新完成选衣并去重", async () => {
  const clock = { now: new Date("2026-11-08T23:20:00.000Z") };
  const fixture = createFixture([], { now: () => clock.now });
  let daily: DailyOutfitCoordinator | undefined;
  try {
    const prior = await importOutfit(fixture, "昨天的外套");
    const next = await importOutfit(fixture, "今天的毛衣");
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: prior, outfitReviewedOn: "2026-11-08" },
    });
    let startedResolve: (() => void) | undefined;
    const firstStarted = new Promise<void>(resolve => { startedResolve = resolve; });
    let callCount = 0;
    let releases = 0;
    const model = {
      async *stream(request: { signal?: AbortSignal }) {
        callCount += 1;
        if (callCount === 1) {
          startedResolve?.();
          await new Promise<void>((_resolve, reject) => {
            request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
          return;
        }
        yield { type: "text_delta" as const, text: JSON.stringify({ outfitId: next }) };
        yield { type: "completed" as const, stopReason: "stop" as const };
      },
    };
    daily = new DailyOutfitCoordinator({
      access: fixture.app.roleAccess,
      bindings: new ModelBindingResolver(fixture.app.appStore, fixture.app.roleAccess),
      model: () => model,
      claim: () => ({ admitted: true, release: () => { releases += 1; } }),
      candidates: () => [fixture.roleId],
      canStart: () => true, isChatRunning: () => false, timeZone: "Asia/Shanghai", now: () => clock.now,
      changed: () => undefined, idle: () => undefined, onModelCallFinished: () => undefined,
    });
    daily.request(fixture.roleId);
    await firstStarted;
    await daily.cancel(fixture.roleId);
    assert.equal(releases, 1);
    assert.equal(callCount, 1);
    assert.equal(fixture.app.services.roles.getState(fixture.roleId).state.outfitReviewedOn, "2026-11-08");

    daily.request(fixture.roleId);
    daily.checkMorning();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(callCount, 2);
    assert.equal(releases, 2);
    const state = fixture.app.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, next);
    assert.equal(state.outfitReviewedOn, "2026-11-09");

    daily.request(fixture.roleId);
    daily.checkMorning();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(callCount, 2);
  } finally {
    await daily?.close();
    await fixture.close();
  }
});

test("parseDailyOutfitSelection 兼容代码块、附带说明及唯一服饰名回落", () => {
  const outfits = [
    { outfitId: "id-1", name: "毛衣" },
    { outfitId: "id-2", name: "常服" },
    { outfitId: "id-3", name: "常服" },
  ];
  assert.equal(parseDailyOutfitSelection('{"outfitId":"id-1"}', outfits), "id-1");
  assert.equal(parseDailyOutfitSelection('```json\n{"outfitId":"id-2"}\n```', outfits), "id-2");
  assert.equal(parseDailyOutfitSelection('我今天穿这身：\n{"outfitId":"毛衣"}\n好吗？', outfits), "id-1");
  assert.equal(parseDailyOutfitSelection('{"outfitId":"常服"}', outfits), undefined);
  assert.equal(parseDailyOutfitSelection("随便说说", outfits), undefined);
});

test("state_update rejects foreign or missing outfits and lets the model retry", { timeout: 60_000 }, async () => {
  const clock = { now: new Date("2026-11-08T01:00:00.000Z") };
  let validId = "";
  let foreignId = "";
  const fixture = createFixture(
    [
      () =>
        toolCall("wire-outfit-foreign", "state_update", {
          patch: { outfitId: foreignId },
        }),
      (request) => {
        assert.match(
          JSON.stringify(request.messages),
          /OUTFIT_NOT_FOUND/,
          "模型应收到可修正的工具结果",
        );
        return toolCall("wire-outfit-retry", "state_update", {
          patch: { outfitId: validId },
        });
      },
      reply("已经换好衣服。"),
    ],
    { now: () => clock.now },
  );
  try {
    validId = await importOutfit(fixture, "黑白长裙");
    const other = fixture.app.services.roles.createRole({
      displayName: "另一个角色",
      definition: { text: "测试角色" },
      state: {},
    });
    foreignId = (await fixture.app.services.appearance.importOutfit(other.roleId, {
      name: "别人的裙子",
      home: { fileName: "home.png", data: PNG_1X1 },
    })).outfitId;

    submit(fixture, "换衣服。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const state = fixture.app.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, validId);
    assert.equal(state.outfitReviewedOn, "2026-11-08");
  } finally {
    await fixture.close();
  }
});

test("an empty wardrobe adds no outfit context", { timeout: 60_000 }, async () => {
  const clock = { now: new Date("2026-11-08T01:00:00.000Z") };
  const fixture = createFixture(
    [
      (request) => {
        assert.doesNotMatch(`${request.system}\n${request.turnContext ?? ""}`, /今日穿搭/);
        return reply("普通回复。");
      },
    ],
    { now: () => clock.now },
  );
  try {
    submit(fixture, "你好。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const state = fixture.app.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, undefined);
    assert.equal(state.outfitReviewedOn, undefined);
  } finally {
    await fixture.close();
  }
});

test("outfit date follows the round start across local midnight", { timeout: 60_000 }, async () => {
  const clock = { now: new Date("2026-11-08T15:59:58.000Z") };
  let outfitId = "";
  const fixture = createFixture(
    [
      (request) => {
        // B-08：Layer 4 注入本地可读时间（2026-11-08T15:59:58Z -> 上海 2026-11-08 周日 23:59），不暴露 UTC ISO。
        assert.match(request.turnContext ?? "", /当前时间：2026-11-08 周日 23:59/);
        // 模拟模型决策期间跨过本地零点，登记仍使用本轮开始日期。
        clock.now = new Date("2026-11-08T16:00:02.000Z");
        return toolCall("wire-outfit-midnight", "state_update", {
          patch: { outfitId },
        });
      },
      reply("跨零点前决定好了。"),
      (request) => {
        const turn = request.turnContext ?? "";
        assert.match(turn, /当前在身着装】黑白长裙/);
        return reply("早上好。");
      },
    ],
    { now: () => clock.now },
  );
  try {
    outfitId = await importOutfit(fixture, "黑白长裙");
    submit(fixture, "还没睡吗？");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const state = fixture.app.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, outfitId);
    assert.equal(state.outfitReviewedOn, "2026-11-08");

    submit(fixture, "早上好。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const after = fixture.app.services.roles.getState(fixture.roleId).state;
    assert.equal(after.outfitReviewedOn, "2026-11-08");
  } finally {
    await fixture.close();
  }
});

test("outfit state and wardrobe are readable after restart without model calls", { timeout: 60_000 }, async () => {
  const clock = { now: new Date("2026-11-08T01:00:00.000Z") };
  let outfitId = "";
  const fixture = createFixture(
    [
      () =>
        toolCall("wire-outfit-restart", "state_update", {
          patch: { outfitId },
        }),
      reply("穿好了。"),
    ],
    { now: () => clock.now },
  );
  let restarted: ReturnType<typeof createBackendApp> | undefined;
  try {
    outfitId = await importOutfit(fixture, "黑白长裙", "外出");
    submit(fixture, "换衣服。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    await fixture.app.close();
    const model = new ScriptedChatModel([]);
    restarted = createBackendApp(fixture.app.config, {
      disableMemoryRuntime: true,
      now: () => clock.now,
      modelPortFactory: () => model,
    });
    const state = restarted.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, outfitId);
    assert.equal(state.outfitReviewedOn, "2026-11-08");
    const wardrobe = restarted.services.appearance.list(fixture.roleId);
    assert.equal(wardrobe.items[0]?.outfitId, outfitId);
    assert.equal(model.requests.length, 0, "读取状态与衣柜不调用模型");
  } finally {
    await restarted?.close();
    await fixture.close();
  }
});

test("submitting the current outfit again registers today's decision", { timeout: 60_000 }, async () => {
  const clock = { now: new Date("2026-11-08T01:00:00.000Z") };
  let outfitId = "";
  const fixture = createFixture(
    [
      (request) => {
        const turn = request.turnContext ?? "";
        assert.match(turn, /当前在身着装】黑白长裙/);
        return toolCall("wire-outfit-continue", "state_update", {
          patch: { outfitId },
        });
      },
      reply("今天就继续穿这一套。"),
    ],
    { now: () => clock.now },
  );
  try {
    outfitId = await importOutfit(fixture, "黑白长裙");
    const current = fixture.app.services.roles.getState(fixture.roleId);
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { ...current.state, outfitId, outfitReviewedOn: "2026-11-07" },
      expectedVersion: current.stateVersion,
    });
    submit(fixture, "今天穿什么？");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const state = fixture.app.services.roles.getState(fixture.roleId).state;
    assert.equal(state.outfitId, outfitId);
    assert.equal(state.outfitReviewedOn, "2026-11-08");
  } finally {
    await fixture.close();
  }
});
