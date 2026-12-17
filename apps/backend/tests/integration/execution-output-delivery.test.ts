import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixtureWithModel, deferred, withStorage } from "../fixtures/conversation-fixture.js";

for (const channel of ["scene", "phone"] as const) {
  test(`DL-270 ${channel} 未发布的半句被新消息打断，历史、记忆、场景和快照都不出现草稿`, { timeout: 15_000 }, async t => {
    const started = deferred<void>(), release = deferred<void>();
    let calls = 0;
    const f = createFixtureWithModel({
      async *stream(): AsyncIterable<ModelEvent> {
        if (++calls === 1) {
          yield { type: "text_delta", text: "尚未发表的半句" };
          started.resolve();
          await release.promise;
          yield { type: "text_delta", text: "迟到的后缀。" };
        } else yield { type: "text_delta", text: "新回复。" };
        yield { type: "completed", stopReason: "stop" };
      },
    });
    t.after(async () => { release.resolve(); await f.close(); });
    const submit = (content: string) => f.app.conversation.submitMessage(f.roleId, f.windowId,
      { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    const snapshot = () => f.app.services.messages.list(f.roleId, f.windowId, 0, 20);
    submit("第一条");
    await started.promise;
    assert.equal(snapshot().activeReply, null);
    assert.equal(snapshot().items.some(m => m.sender === "assistant"), false);
    submit("改个话题");
    release.resolve();
    await f.app.conversation.waitForIdle(f.roleId);
    assert.deepEqual(snapshot().items.filter(m => m.sender === "assistant").map(m => m.content), ["新回复。"]);
    withStorage(f, ({ business: { db } }) => {
      const id = db.prepare("SELECT execution_id FROM executions WHERE status='superseded'").pluck().get() as string;
      assert.ok(id);
      for (const table of ["messages", "execution_drafts", "published_output_units", "evidence_records",
        "scene_extraction_jobs", "stage_verification_candidates"]) {
        assert.equal(db.prepare(`SELECT count(*) FROM ${table} WHERE execution_id=?`).pluck().get(id), 0, table);
      }
      assert.deepEqual(db.prepare("SELECT state, message_id, published_text FROM execution_outputs WHERE execution_id=?").get(id),
        { state: "discarded", message_id: null, published_text: "" });
      assert.doesNotMatch(JSON.stringify(db.prepare("SELECT payload_json FROM execution_stream_events").all()), /尚未发表|迟到的后缀/);
    });
  });
}

test("DL-270 断流只结算已发布台词和地点，隐藏补丁、阶段提名与第二句不进入场景或记忆", { timeout: 15_000 }, async t => {
  const started = deferred<void>(), release = deferred<void>();
  const speech = "我答应你，明天会来。";
  const f = createFixtureWithModel({
    async *stream(): AsyncIterable<ModelEvent> {
      yield { type: "text_delta", text: "[[nd:place=车站;category=indoor]]“" + speech + "”" };
      yield { type: "text_delta", text: "[[nd:place=公园;category=outdoor]]第二句未完成" };
      yield { type: "text_delta", text: '[[nd:scene]]{"timeAndScene":{"location":"公园"},"stageProposal":{"to":"open","evidence":"已经赴约。"}}[[/nd:scene]]' };
      started.resolve();
      await release.promise;
      yield { type: "completed", stopReason: "length", incomplete: true };
    },
  });
  t.after(async () => { release.resolve(); await f.close(); });
  const { app, roleId, windowId } = f;
  app.services.roles.updateDefinition(roleId, {
    definition: { text: "车站角色", payload: { stageCardSet: {
      spec: "nowadays.stage-card-bundle/v1", name: "车站角色", defaultStageId: "waiting",
      stages: [
        { stageId: "waiting", title: "等待", order: 1, profile: "站在车站。",
          transitions: [{ toStageId: "open", trigger: "双方已在公园见面。" }] },
        { stageId: "open", title: "见面", order: 2, profile: "已经赴约。" },
      ],
    } } },
  });
  app.conversation.setWindowStage(roleId, windowId, { stageId: "waiting" });
  app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  const ledger = () => app.conversation.getWindowSceneState(roleId, windowId);
  const original = ledger();
  app.conversation.submitMessage(roleId, windowId, { content: "明天能来吗？", submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await started.promise;
  const active = app.services.messages.list(roleId, windowId, 0, 20).activeReply!;
  assert.equal(active.text, "“" + speech + "”");
  assert.equal(active.segments?.[0]?.background?.location, "车站");
  release.resolve();
  await app.conversation.waitForIdle(roleId);
  const page = app.services.messages.list(roleId, windowId, 0, 20);
  assert.deepEqual(page.items.filter(m => m.sender === "assistant").map(m => [m.messageId, m.status, m.content]),
    [[active.messageId, "interrupted", active.text]]);
  assert.deepEqual(page.segments, active.segments);
  assert.deepEqual(ledger(), original);
  withStorage(f, ({ business: { db } }) => {
    const store = new ConversationStore(db, roleId);
    const output = store.outputs.readLatestOutput(active.executionId)!;
    assert.equal(output.state, "interrupted");
    assert.equal(output.publishedOrdinal, 1);
    assert.equal(output.units[0]?.performance?.background?.location, "车站");
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(active.messageId) as string;
    assert.deepEqual(JSON.parse(new MemoryStore(db).evidenceContent(evidenceId)),
      [{ sourceEvidenceIds: [evidenceId], kind: "utterance", text: speech, status: "interrupted" }]);
    for (const table of ["execution_drafts", "scene_extraction_jobs", "stage_verification_candidates"]) {
      assert.equal(db.prepare("SELECT count(*) FROM " + table + " WHERE execution_id=?").pluck().get(active.executionId), 0);
    }
    assert.doesNotMatch(JSON.stringify(store.listStreamEventsAfter(windowId, 0)), /第二句未完成|公园|已经赴约/);
    assert.equal(db.prepare("SELECT task_decision_json FROM executions WHERE execution_id=?").pluck().get(active.executionId), null);
  });
});
