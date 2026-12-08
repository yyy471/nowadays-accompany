import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { createFixtureWithModel, deferred, withStorage } from "../fixtures/conversation-fixture.js";

for (const phoneConfirms of [false, true]) {
  test(`1.B 在同窗短信后重判现场流转${phoneConfirms ? "并保留现场锚" : "且识别短信撤回"}`, { timeout: 15_000 }, async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const evidenceRequests: string[] = [];
    const fixture = createFixtureWithModel({
      async *stream(request) {
        if (request.system.includes("严格复核器（Verifier）")) {
          evidenceRequests.push(String(request.messages[0]?.content));
          if (evidenceRequests.length === 1) {
            entered.resolve();
            await release.promise;
          }
          const hasWithdrawal = evidenceRequests.at(-1)?.includes("并没有当面交出");
          yield { type: "text_delta", text: JSON.stringify({ approved: !hasWithdrawal, reason: hasWithdrawal ? "短信撤回现场提名" : "现场证据满足条件" }) };
        } else {
          yield { type: "text_delta", text: '“收到了，我在这里把信封打开。”\n[[nd:scene]]{"stageProposal":{"to":"open","evidence":"用户在柜台当面递出了纸质信封"}}[[/nd:scene]]' };
        }
        yield { type: "completed", stopReason: "stop" };
      },
    });
    try {
      const { app, roleId, windowId } = fixture;
      app.services.roles.updateDefinition(roleId, {
        definition: {
          text: "书店角色",
          payload: {
            stageCardSet: {
              spec: "nowadays.stage-card-bundle/v1", name: "书店角色", defaultStageId: "closed",
              stages: [
                { stageId: "closed", title: "未开封", order: 1, profile: "站在柜台前。", transitions: [
                  { toStageId: "open", trigger: "用户已当面在柜台递出纸质信封。", exclude: "仅在短信转述或撤回。"},
                ] },
                { stageId: "open", title: "已开封", order: 2, profile: "拿着已打开的信封。" },
              ],
            },
          },
        },
      });
      app.conversation.setWindowStage(roleId, windowId, { stageId: "closed" });
      app.conversation.submitMessage(roleId, windowId, {
        content: "我在柜台当面递出纸质信封。", channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
      });
      await entered.promise;
      const sceneAnchor = app.conversation.getWindowSceneState(roleId, windowId).lastMessageId;
      assert.ok(sceneAnchor);
      const phoneExecution = withStorage(fixture, (storage) => {
        const execution = storage.business.createExecution({ roleId, windowId, triggerType: "autonomous" });
        const db = storage.business.db;
        const now = new Date().toISOString();
        db.prepare(`INSERT INTO messages
          (message_id, window_id, sender, content, source_platform, status, sequence, created_at, updated_at, processed_by_execution_id, channel)
          VALUES (?, ?, 'user', ?, 'nowadays', 'received',
                  (SELECT MAX(sequence) + 1 FROM messages WHERE window_id = ?), ?, ?, ?, 'phone')`)
          .run(randomUUID(), windowId, phoneConfirms ? "我稍晚回来取回执。" : "刚才只是演示，并没有当面交出信封。", windowId, now, now, execution.executionId);
        return execution;
      });
      const phone = app.services.autonomy.shareMessage(roleId, {
        executionId: phoneExecution.executionId, content: "收到短信。",
      });
      release.resolve();
      await app.conversation.waitForQuiescent(roleId);
      assert.equal(evidenceRequests.length, 2);
      assert.match(evidenceRequests[1]!, /#\d+ 用户："我在柜台当面递出纸质信封。"/u);
      assert.match(evidenceRequests[1]!, /#\d+ 用户\[短信\]："[^"]+"\n#\d+ 角色\[短信\]："收到短信。"/u);
      assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, phoneConfirms ? "open" : "closed");
      withStorage(fixture, (storage) => {
        const ledger = new SceneLedgerStore(storage.business.db, roleId);
        assert.equal(ledger.getMessageSnapshot(phone.messageId), null);
        assert.equal(ledger.getMessageSnapshot(sceneAnchor)?.snapshot.progression?.currentStageId, phoneConfirms ? "open" : "closed");
        if (phoneConfirms) {
          const now = new Date().toISOString();
          storage.business.db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(now, sceneAnchor);
          assert.equal(ledger.rollbackToLatestActiveMessage(windowId, "chat", now, "closed").state.progression?.currentStageId, "closed");
        }
      });
    } finally {
      release.resolve();
      await fixture.close();
    }
  });
}
