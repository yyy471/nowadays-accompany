import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, deferred, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

for (const relativeDate of [false, true]) {
  test("直聊执行在复核后冻结卡与时钟，工具续轮仍只用该卡 " + (relativeDate ? "剧情日期" : "普通召回"),
    { timeout: 10_000 }, async t => {
      const stage = deferred<void>(), images = deferred<void>(), imageStarted = deferred<void>();
      const f = createFixture([
        [{ type: "tool_call", callId: "state", name: "state_update", arguments: { patch: { mood: "安心" } } },
          { type: "completed", stopReason: "tool_calls" }],
        [{ type: "text_delta", text: "我到了。" }, { type: "completed", stopReason: "stop" }],
      ]);
      t.after(async () => { stage.resolve(); images.resolve(); await f.close(); });
      const { app, roleId, windowId } = f;
      const model = f.model as ScriptedChatModel;
      app.services.roles.updateDefinition(roleId, { definition: { text: "车站角色", payload: { stageCardSet: {
        spec: "nowadays.stage-card-bundle/v1", name: "车站角色", defaultStageId: "waiting",
        stages: [
          { stageId: "waiting", title: "等待", order: 1, profile: "红伞下的候车人。",
            transitions: [{ toStageId: "arrived", trigger: "抵达终点。" }] },
          { stageId: "arrived", title: "抵达", order: 2, profile: "蓝伞下的接站人。" },
        ],
      } } } });
      app.conversation.setWindowStage(roleId, windowId, { stageId: "waiting" });
      withStorage(f, ({ business }) =>
        new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
      const verifier = app.conversation.stageVerifier;
      t.mock.method(verifier, "awaitWindowVerification", () => stage.promise);
      const begin = t.mock.method(verifier, "beginReply");
      const end = t.mock.method(verifier, "endReply");
      const search = t.mock.method(app.services.memory, "searchHybrid");
      t.mock.method(app.services.attachments, "turnImagesForMessages", async () => {
        imageStarted.resolve();
        await images.promise;
        return new Map();
      });
      app.conversation.submitMessage(roleId, windowId, { content: relativeDate ? "昨天去过哪里？" : "还记得车站吗？",
        submissionId: randomUUID(), sourcePlatform: "nowadays" });
      await imageStarted.promise;
      await tick();
      assert.equal(search.mock.callCount(), relativeDate ? 0 : 1);
      assert.equal(begin.mock.callCount(), 0);
      assert.equal(model.requests.length, 0);
      // 模拟复核事务在解除等待前推进阶段，同时把设备时钟换成剧情时钟。
      withStorage(f, ({ business: { db } }) => {
        const ledger = new SceneLedgerStore(db, roleId);
        const { state } = ledger.setWindowStage({ windowId, dialogueMode: "chat", currentStageId: "arrived",
          now: new Date().toISOString() });
        state.timeAndScene.clockMode = "story";
        ledger.saveWindowState({ windowId, state, now: new Date().toISOString() });
      });
      stage.resolve();
      await tick();
      assert.equal(begin.mock.callCount(), 1);
      assert.equal(search.mock.callCount(), 1);
      assert.equal(search.mock.calls[0]!.arguments[1].dateFrom, undefined);
      assert.equal(model.requests.length, 0);
      // 故障注入模拟迟到落库，不能把已冻结的卡换回去。
      withStorage(f, ({ business: { db } }) => new SceneLedgerStore(db, roleId).setWindowStage({
        windowId, dialogueMode: "chat", currentStageId: "waiting", now: new Date().toISOString(),
      }));
      images.resolve();
      await app.conversation.waitForIdle(roleId);
      assert.equal(model.requests.length, 2);
      for (const request of model.requests) {
        assert.match(request.system, /蓝伞下的接站人/);
        assert.doesNotMatch(request.system, /红伞下的候车人/);
      }
      assert.equal(begin.mock.callCount(), 1);
      assert.equal(end.mock.callCount(), 1);
      assert.equal(search.mock.callCount(), 1);
      withStorage(f, ({ business: { db } }) => {
        assert.equal(db.prepare("SELECT count(*) FROM model_calls").pluck().get(), 2);
        assert.equal(db.prepare("SELECT count(*) FROM retrieval_queries").pluck().get(), 1);
      });
    });
}
