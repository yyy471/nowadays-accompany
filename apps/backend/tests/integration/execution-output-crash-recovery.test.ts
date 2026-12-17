import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ConversationOutputDelivery } from "../../src/application/conversation/conversation-output-delivery.js";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ConversationStreamCursorStore } from "../../src/storage/conversation/conversation-stream-cursor-store.js";
import { createFixture, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

// 进程内的异常会正常展开事务，不能代表断电。触发器在最后一条 UPDATE 已写入但尚未 COMMIT 时硬退出。
// 另一条路径在同步事务返回后立即退出，故意不让 Phase 1A 的唤醒微任务运行。
const worker = `
  import { writeSync } from "node:fs";
  import { rolePaths } from "./src/bootstrap/config.ts";
  import { RoleStorage } from "./src/storage/core/role-storage.ts";
  import { ConversationStore } from "./src/storage/conversation/conversation-store.ts";
  import { ConversationOutputDelivery } from "./src/application/conversation/conversation-output-delivery.ts";
  const [root, roleId, windowId, phase] = process.argv.slice(1);
  const storage = RoleStorage.openExisting(rolePaths(root, roleId), {
    notify() { writeSync(1, "UNEXPECTED_WAKE"); }
  });
  const { business } = storage;
  const { db } = business;
  business.submitMessage(roleId, windowId, {
    content: "还在吗？", submissionId: crypto.randomUUID(), sourcePlatform: "nowadays",
  });
  const store = new ConversationStore(db, roleId);
  const { execution: { executionId } } = store.beginExecution({ windowId });
  const delivery = new ConversationOutputDelivery(store, {
    executionId, windowId, channel: "scene", roleName: "阿澄", dialogueMode: "chat", resume: false, now: () => new Date(),
  });
  delivery.append("我在", {});
  function die() {
    writeSync(1, JSON.stringify({ inTransaction: db.inTransaction, executionId, node: process.versions.node }));
    process.kill(process.pid, "SIGKILL");
    process.exit(98);
  }
  if (phase === "before") {
    db.function("stop_at_commit", die);
    db.exec("CREATE TEMP TRIGGER kill_output AFTER UPDATE OF published_ordinal ON execution_outputs " +
      "WHEN NEW.published_ordinal=1 BEGIN SELECT stop_at_commit(); END");
  }
  delivery.append("车站。未说完", { sceneBackgrounds: [
    { offset: 0, background: { location: "车站", subLocation: "南门", category: "indoor" } },
  ] });
  if (phase === "after") die();
  process.exit(99);
`;

for (const phase of ["before", "after"] as const) {
  test(`独立 Node 24 进程在发布${phase === "before" ? "提交前" : "提交后、SSE 唤醒前"}强杀，重启只恢复原子快照`,
    { timeout: 30_000 }, async t => {
      const f = createFixture([]);
      t.after(() => f.close());
      await f.app.close();
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker,
        f.app.config.dataRoot, f.roleId, f.windowId, phase], {
        cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", windowsHide: true, timeout: 20_000,
      });
      assert.ifError(child.error);
      assert.ok(child.signal === "SIGKILL" || (process.platform === "win32" && child.status === 1), child.stderr + child.stdout);
      assert.doesNotMatch(child.stdout, /UNEXPECTED_WAKE/);
      const marker = JSON.parse(child.stdout) as { inTransaction: boolean; executionId: string; node: string };
      assert.match(marker.node, /^24\./);
      assert.equal(marker.inTransaction, phase === "before");
      const count = phase === "after" ? 1 : 0;
      const initial = withStorage(f, ({ business: { db } }) => {
        const store = new ConversationStore(db, f.roleId);
        const output = store.outputs.readLatestOutput(marker.executionId)!;
        assert.equal(output.publishedOrdinal, count);
        assert.equal(output.state, "open");
        assert.equal(output.publishedText, count ? "我在车站。" : "");
        assert.equal(db.prepare("SELECT count(*) FROM message_segments").pluck().get(), count);
        assert.equal(db.prepare("SELECT count(*) FROM messages WHERE sender='assistant'").pluck().get(), count);
        assert.equal(db.prepare("SELECT count(*) FROM execution_drafts").pluck().get(), 1);
        assert.equal(db.prepare("SELECT count(*) FROM execution_stream_events WHERE event_type IN ('message_segments','message_delta')").pluck().get(), 2 * count);
        assert.equal(store.getActiveReply(f.windowId)?.text ?? "", output.publishedText);
        const cursor = new ConversationStreamCursorStore(db, f.roleId).get(f.windowId);
        if (count) {
          assert.equal(cursor?.streamEpoch, 1);
          assert.equal(cursor.highWatermark, store.latestEventId(f.windowId));
          assert.equal(cursor.retainedAfter, 0);
          assert.equal(output.units[0]?.performance?.background?.location, "车站");
          assert.equal(output.units[0]?.publicationEventId, store.latestEventId(f.windowId));
        } else {
          // 夹具直接领取执行，发布是该窗口第一笔流写入。强杀应连同首次建行一起回滚。
          assert.equal(cursor, null);
          assert.equal(store.latestEventId(f.windowId), 0);
        }
        assert.deepEqual(db.pragma("foreign_key_check"), []);
        return output;
      });
      const model = new ScriptedChatModel([]);
      for (let i = 0; i < 2; i++) {
        const app = createBackendApp(f.app.config, {
          modelPortFactory: () => model, disableMemoryRuntime: true, disablePresetAssistant: true,
        });
        try {
          // 启动恢复同步结清输出，原用户输入保留待重试，不能以整个窗口空闲作为恢复条件。
          const page = app.services.messages.list(f.roleId, f.windowId, 0, 20);
          assert.equal(page.activeReply, null);
          assert.deepEqual(page.items.filter(m => m.sender === "assistant").map(m => [m.messageId, m.status, m.content]),
            count ? [[initial.messageId, "interrupted", "我在车站。"]] : []);
          assert.deepEqual(page.segments.map(s => [s.segmentId, s.text, s.background?.location]),
            count ? [[initial.units[0]!.segmentId, "我在车站。", "车站"]] : []);
          app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
            const store = new ConversationStore(db, f.roleId);
            const output = store.outputs.readLatestOutput(marker.executionId)!;
            assert.equal(output.state, count ? "interrupted" : "discarded");
            assert.deepEqual(output.units, initial.units);
            assert.equal(db.prepare("SELECT count(*) FROM evidence_records").pluck().get(), count);
            assert.equal(db.prepare("SELECT count(*) FROM execution_drafts").pluck().get(), 0);
            assert.equal(db.prepare("SELECT count(*) FROM execution_stream_events WHERE event_type='message_interrupted'").pluck().get(), count);
            assert.equal(page.cursor, store.latestEventId(f.windowId));
            assert.deepEqual(page.streamCursor, { streamEpoch: 1, eventId: page.cursor });
            assert.doesNotMatch(JSON.stringify(store.listStreamEventsAfter(f.windowId, 0)), /未说完/);
            assert.deepEqual(db.pragma("foreign_key_check"), []);
          });
          assert.equal(model.requests.length, 0);
        } finally { await app.close(); }
      }
    });
}

for (const published of ["", "我在车站。"]) {
  test("图已到 done、业务尚未结算时重启，检查点不能补写正文和状态，发布字数 " + published.length, async t => {
    const f = createFixture([]);
    t.after(() => f.close());
    const { roleId, windowId } = f;
    const now = new Date().toISOString();
    const executionId = f.app.roleAccess.withStore(roleId, ({ business, checkpoint }) => {
      const store = new ConversationStore(business.db, roleId);
      business.submitMessage(roleId, windowId, { content: "在哪里？", submissionId: crypto.randomUUID(), sourcePlatform: "nowadays" });
      const { execution: { executionId } } = store.beginExecution({ windowId, now })!;
      const delivery = new ConversationOutputDelivery(store, {
        executionId, windowId, channel: "scene", roleName: "阿澄", dialogueMode: "chat", resume: false, now: () => new Date(now),
      });
      delivery.append(published + "草稿尾部", {});
      assert.ok(store.outputs.drafts.readDraft(executionId, 1));
      const modelCallId = store.startModelCall({ executionId, resourceId: crypto.randomUUID(), modelName: "offline", protocol: "openai-chat" });
      store.finishModelCall({ modelCallId, status: "succeeded", errorCode: null });
      const text = "检查点中的虚假回复。";
      checkpoint.saveCheckpoint(1, "done", {
        executionId, windowId, roleId, text, round: 1,
        messages: [{ role: "user", content: "在哪里？" }, { role: "assistant", content: text }],
        pendingCalls: [], rounds: [], lastRoundEchoOnly: false, statePatch: { mood: "已完成" },
        taskAction: null, taskId: null, modelCallId, wireMapping: {}, stopKind: null,
        successfulToolCalls: 0, progressNotes: 0,
        outputCheckpoint: { parserVersion: 1, outputEpoch: 1, draftRevision: 20, publishedOrdinal: published ? 0 : 9 },
      }, now);
      return executionId;
    });
    await f.app.close();
    const model = new ScriptedChatModel([]);
    const app = createBackendApp(f.app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => model });
    try {
      assert.equal(app.services.roles.getState(roleId).state.mood, "平静");
      const page = app.services.messages.list(roleId, windowId, 0, 20);
      assert.deepEqual(page.items.filter(m => m.sender === "assistant").map(m => [m.content, m.status]),
        published ? [[published, "interrupted"]] : []);
      app.roleAccess.withStore(roleId, ({ business: { db } }) => {
        const store = new ConversationStore(db, roleId);
        const output = store.outputs.readLatestOutput(executionId)!;
        assert.equal(output.state, published ? "interrupted" : "discarded");
        assert.equal(output.publishedText, published);
        assert.equal(store.outputs.drafts.readDraft(executionId, 1), null);
        assert.doesNotMatch(JSON.stringify(store.listStreamEventsAfter(windowId, 0)), /草稿尾部|虚假回复/);
        assert.equal(store.getExecution(executionId).status, "failed");
      });
      assert.equal(model.requests.length, 0);
    } finally { await app.close(); }
  });
}
