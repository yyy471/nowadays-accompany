import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ConversationOutputDelivery } from "../../src/application/conversation/conversation-output-delivery.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { assertOutputRange, interruptedObservations } from "../../src/domain/execution-output.js";
import { segmentMessage } from "../../src/domain/message-segments.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ConversationStreamCursorStore } from "../../src/storage/conversation/conversation-stream-cursor-store.js";
import { bindStreamNotifications } from "../../src/storage/conversation/stream-notification.js";
import { PresentationAckStore } from "../../src/storage/conversation/presentation-ack-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";

const now = "2026-12-17T04:00:00.000Z";
function fixture(t: TestContext, channel: "scene" | "phone" = "scene") {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nd-output-"));
  const config = parseBackendConfig(["--app-root", root.path, "--port", "0"]);
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(config.dataRoot, roleId));
  t.after(() => { storage.close(); root.remove(); });
  const { business } = storage;
  const { window: { windowId } } = business.createRoleRecord({
    roleId, displayName: "旅人", definitionText: "测试", definitionPayload: {}, initialState: {},
  });
  business.submitMessage(roleId, windowId, { content: "继续", submissionId: randomUUID(), sourcePlatform: "nowadays", channel });
  const db = business.db;
  const store = new ConversationStore(db, roleId);
  const { execution: { executionId } } = store.beginExecution({ windowId })!;
  const input = { executionId, windowId, channel, now };
  let ms = Date.parse(now);
  const start = () => new ConversationOutputDelivery(store, {
    ...input, now: () => new Date(ms), dialogueMode: "chat", roleName: "旅人", resume: false,
  });
  return { db, store, roleId, windowId, executionId, start, input, tick(n: number) { ms += n; } };
}

test("UTF-16 左闭右开偏移不能截断代理对，不把码点数当作正文长度", () => {
  const text = "a🧳好";
  assertOutputRange(text, 1, 3);
  for (const [start, end] of [[0, 0], [-1, 1], [0, 2], [2, 3], [0.5, 1], [1, 5]] as const) {
    assert.throws(() => assertOutputRange(text, start, end), /OUTPUT_RANGE_INVALID/);
  }
});

test("100ms 或 512 个 UTF-16 单元刷新单行草稿，稳定单元不等待节流，节点刷新可重入", t => {
  const { start, store, executionId, db, tick } = fixture(t);
  const output = start();
  const draft = () => store.outputs.drafts.readDraft(executionId, 1)!;
  output.append("开", {});
  assert.equal(draft().revision, 1);
  tick(99);
  output.append("🧳".repeat(255) + "字", {});
  assert.equal(draft().cleanText, "开");
  output.append("字", {});
  assert.equal(draft().revision, 2);
  tick(100);
  output.append("门", {});
  assert.equal(draft().revision, 3);
  const saved = draft();
  output.append("。还有", {});
  assert.equal(store.partialText(executionId), saved.cleanText + "。");
  assert.equal(output.unpublishedTail, "还有");
  assert.equal(draft().revision, 3);
  assert.deepEqual(output.checkpoint(), { outputEpoch: 1, parserVersion: 1, publishedOrdinal: 1, draftRevision: 4 });
  assert.equal(output.checkpoint()?.draftRevision, 4);
  assert.equal(draft().cleanText, output.cleanText);
  assert.ok(output.draftBytesWritten > Buffer.byteLength(output.cleanText));
  assert.equal(db.prepare("SELECT count(*) FROM execution_drafts").pluck().get(), 1);
  assert.equal(db.prepare("SELECT count(*) FROM execution_stream_events WHERE event_type='message_delta'").pluck().get(), 1);
  output.finish(output.cleanText, {});
  store.commitConversation({ executionId, outputEpoch: 1, content: output.cleanText, statePatch: {}, now });
  assert.equal(draft(), null);
  assert.equal(store.outputs.readLatestOutput(executionId)?.state, "completed");
  assert.equal(store.outputs.saveDraft({ ...saved, revision: 99 }), "stale");
});

test("零发布删除占位保留审计与代际，旧草稿、旧发布、旧中断和同代改写均不能覆盖新代", t => {
  const { db, store, input, executionId, windowId } = fixture(t);
  const outputs = store.outputs;
  const first = outputs.beginOutput(input);
  assert.equal(first.outputEpoch, 1);
  assert.throws(() => outputs.beginOutput(input), /OUTPUT_BEGIN_CONFLICT/);
  const old = { ...first, revision: 3, cleanText: "半句", parserVersion: 1, publishedEnd: 0, updatedAt: now };
  assert.equal(outputs.saveDraft(old), "saved");
  assert.equal(outputs.saveDraft({ ...old, cleanText: "重写" }), "stale");
  assert.equal(outputs.saveDraft({ ...old, revision: 2 }), "stale");
  assert.equal(outputs.drafts.readDraft(executionId, 1)?.cleanText, "半句");
  const placeholder = store.insertAssistantMessage({ ...input, content: "", status: "generating" });
  db.prepare("UPDATE execution_outputs SET message_id=? WHERE execution_id=?").run(placeholder.messageId, executionId);
  outputs.discard({ ...first, now });
  assert.equal(outputs.readPublished(executionId, 1)?.messageId, null);
  assert.equal(outputs.readPublished(executionId, 1)?.state, "discarded");
  assert.equal(outputs.drafts.readDraft(executionId, 1), null);
  assert.equal(db.prepare("SELECT 1 FROM messages WHERE sender='assistant'").get(), undefined);
  const second = outputs.beginOutput(input);
  assert.equal(second.outputEpoch, 2);
  const text = "新一代。";
  const publish = { ...second, now, publishedText: text, segments: segmentMessage(text) };
  assert.equal(outputs.saveDraft({ ...old, revision: 9 }), "stale");
  assert.throws(() => outputs.publish({ ...publish, outputEpoch: 1 }), /OUTPUT_EPOCH_STALE/);
  assert.throws(() => store.interruptExecution({ executionId, outputEpoch: 1, status: "failed", reason: "LATE" }), /OUTPUT_EPOCH_STALE/);
  assert.throws(() => outputs.publish({ ...publish, publishedText: text + "混入半句" }), /OUTPUT_SEGMENT_INVALID/);
  const published = outputs.publish(publish);
  assert.throws(() => outputs.publish(publish), /OUTPUT_PREFIX_CONFLICT/);
  assert.throws(() => outputs.publish({ ...publish, publishedText: "改写之前的内容。" }), /OUTPUT_PREFIX_CONFLICT/);
  assert.throws(() => outputs.discard({ ...second, now }), /OUTPUT_ALREADY_PUBLISHED/);
  assert.throws(() => store.commitConversation({ executionId, outputEpoch: 2, content: "伪造", statePatch: {} }), /OUTPUT_SETTLEMENT_CONFLICT/);
  assert.equal(store.getActiveReply(windowId)?.text, text);
  assert.deepEqual(outputs.readLatestOutput(executionId)?.units, published);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("同一执行连续中断并续行，每代独立结算，保留发布时的地点与演出，断句不重切", t => {
  const { start, store, db, executionId, windowId } = fixture(t);
  const background = { location: "站台", subLocation: "东侧", category: "outdoor" as const };
  const texts = ["“我答应你，明天会来。”", "*她挥挥手*", "最后一条。"];
  for (const [index, text] of texts.entries()) {
    const output = start();
    output.append(text + "未闭合", {
      inlinePerformance: { outfitId: null, directives: [{ offset: 0, voice: "温柔" }] },
      sceneBackgrounds: [{ offset: 0, background }, { offset: text.length, background: { ...background, location: "草稿地点" } }],
    });
    const active = store.getActiveReply(windowId)!;
    assert.equal(active.text, text);
    const before = store.outputs.readLatestOutput(executionId)!;
    assert.equal(before.outputEpoch, index + 1);
    assert.deepEqual(before.units[0]?.performance?.background, background);
    assert.equal(before.units[0]?.segmentId, active.segments?.[0]?.segmentId);
    assert.equal(store.failRunningModelCalls(executionId, now), 0);
    assert.equal(store.failRunningModelCalls(executionId, now), 0);
    assert.equal(store.partialText(executionId), "");
    assert.equal(store.getMessage(active.messageId).content, text);
    assert.deepEqual(store.listMessageSegments(active.messageId), active.segments);
    assert.deepEqual(store.outputs.readPublished(executionId, index + 1)?.units, before.units);
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(active.messageId) as string;
    assert.deepEqual(JSON.parse(new MemoryStore(db).evidenceContent(evidenceId)), [{
      sourceEvidenceIds: [evidenceId], status: "interrupted", text: active.segments![0]!.text,
      kind: index === 1 ? "visible_action" : "utterance",
    }]);
  }
  store.interruptExecution({ executionId, status: "failed", partialText: "伪造的旧正文", reason: "PROCESS_INTERRUPTED", now });
  assert.deepEqual(db.prepare("SELECT content FROM messages WHERE sender='assistant' ORDER BY sequence").pluck().all(), texts);
  assert.deepEqual(db.prepare("SELECT state FROM execution_outputs ORDER BY output_epoch").pluck().all(), Array(3).fill("interrupted"));
  assert.equal(db.prepare("SELECT count(*) FROM execution_stream_events WHERE event_type='message_interrupted'").pluck().get(), 3);
  assert.equal(db.prepare("SELECT count(*) FROM execution_drafts").pluck().get(), 0);
  assert.equal(db.prepare("SELECT count(*) FROM stage_verification_candidates").pluck().get(), 0);
});

test("无输出记录才读取旧增量；零发布与终态都不回退，损坏的发布事实拒绝对账", t => {
  for (const mode of ["legacy", "empty", "corrupt"] as const) {
    const { store, input, executionId, db } = fixture(t);
    store.appendMessageDelta({ ...input, text: "旧增量" });
    if (mode !== "legacy") {
      const id = store.outputs.beginOutput(input);
      assert.equal(store.partialText(executionId), "");
      assert.equal(store.getActiveReply(input.windowId), null);
      if (mode === "corrupt") {
        db.exec("UPDATE execution_outputs SET published_ordinal=1, published_text='假', published_end=1");
        assert.throws(() => store.recoverInterruptedExecutions(now), /OUTPUT_FACTS_INCONSISTENT/);
        assert.equal(store.getExecution(id.executionId).status, "running");
        continue;
      }
    }
    store.recoverInterruptedExecutions(now);
    assert.deepEqual(db.prepare("SELECT content FROM messages WHERE sender='assistant'").pluck().all(), mode === "legacy" ? ["旧增量"] : []);
    assert.equal(store.partialText(executionId), "");
    assert.deepEqual(store.recoverInterruptedExecutions(now), []);
  }
});

test("客户端确认隔离窗口与代际，朗读与阅读可分别前进，游标保留水位不回退", t => {
  const { store, db, roleId, start, executionId, windowId } = fixture(t);
  const output = start();
  output.append("第一句。\n第二句。\n第三句。", {});
  const acks = new PresentationAckStore(db, roleId);
  const key = { windowId, clientId: "a", executionId, outputEpoch: 1 };
  const ack = { ...key, throughOrdinal: 3, lastAudioOrdinal: 1, updatedAt: now };
  assert.deepEqual(acks.recordAck(ack), ack);
  const advanced = { ...ack, lastAudioOrdinal: 2 };
  assert.deepEqual(acks.recordAck({ ...ack, throughOrdinal: 2, lastAudioOrdinal: 2 }), advanced);
  assert.deepEqual(acks.recordAck({ ...key, throughOrdinal: 1, updatedAt: now }), advanced);
  assert.throws(() => acks.recordAck({ ...ack, throughOrdinal: 4 }), /OUT_OF_RANGE/);
  assert.throws(() => acks.recordAck({ ...ack, windowId: "other" }), /OUT_OF_RANGE/);
  assert.throws(() => acks.recordAck({ ...ack, outputEpoch: 2 }), /OUT_OF_RANGE/);
  assert.equal(new PresentationAckStore(db, "other").getAck(key), null);
  assert.deepEqual(acks.listAcks(key), [advanced]);
  const cursors = new ConversationStreamCursorStore(db, roleId);
  const position = { windowId, streamEpoch: 1, highWatermark: 8, retainedAfter: 3, updatedAt: now };
  assert.equal(cursors.advance(position), true);
  assert.equal(cursors.advance({ ...position, retainedAfter: 1 }), false);
  assert.equal(cursors.advance({ ...position, highWatermark: 7 }), false);
  assert.deepEqual(cursors.get(windowId), position);
  assert.equal(store.outputs.readLatestOutput(executionId)?.publishedOrdinal, 3);
});

test("中断原话允许中英文波浪号收尾，省略号、配角与未闭合片段仍不能作为事实", () => {
  for (const text of ["好啊～", "好啊~", "好啊～”", "还没说", "我想……～", "等一下...~", "“我想……～”"]) {
    const unit = { executionId: "e", outputEpoch: 1, ordinal: 1, segmentId: "s", startOffset: 0,
      endOffset: text.length, kind: "speech" as const, publicationEventId: 1, performance: null };
    const observations = interruptedObservations({ publishedText: text, units: [unit] }, "a");
    assert.deepEqual(observations.map(item => item.text), text.startsWith("好啊") ? [text] : []);
    const performance = { outfitId: null, homeAssetId: null, spriteAssetId: null, voiceEmotion: null, otherSpeaker: "旁人" };
    assert.deepEqual(interruptedObservations({ publishedText: text, units: [{ ...unit, performance }] }, "a"), []);
  }
});

test("短信和代码只在完整交付时发布一次；未闭合的原话不能提炼承诺", t => {
  for (const channel of ["phone", "scene"] as const) {
    const { start, store, executionId, db } = fixture(t, channel);
    const output = start();
    const text = channel === "phone" ? "我明天会……" : "```ts\nconst s = '好。';\n```";
    output.append(text, {});
    assert.equal(store.partialText(executionId), "");
    output.finish(text, {});
    const published = store.outputs.readLatestOutput(executionId)!;
    assert.deepEqual(published.units.map(unit => unit.kind), [channel === "phone" ? "bubble" : "literal"]);
    assert.deepEqual(interruptedObservations(published, "e"), []);
    assert.equal(store.interruptExecution({ executionId, status: "paused", reason: "ROLE_STOP_REQUESTED", partialText: "假尾部" })
      .replyMessage?.content, text);
    assert.equal(db.prepare("SELECT 1 FROM evidence_records WHERE source_id=?").get(published.messageId), undefined);
  }
});

test("最外层事务回滚不唤醒 SSE，重新发布提交后同一窗口只唤醒一次", async t => {
  const { db, roleId, windowId, store, input } = fixture(t);
  const identity = store.outputs.beginOutput(input);
  const publishedText = "她走到站台。";
  const publish = () => store.outputs.publish({ ...identity, now, publishedText, segments: segmentMessage(publishedText) });
  const wake: unknown[] = [];
  bindStreamNotifications(db, { notify(key) {
    wake.push({ key, inTransaction: db.inTransaction, text: store.getActiveReply(windowId)?.text });
  } });
  const before = store.latestEventId(windowId);
  assert.throws(db.transaction(() => {
    publish();
    assert.ok(store.getActiveReply(windowId));
    assert.deepEqual(wake, []);
    throw new Error("ABORT_OUTER_TRANSACTION");
  }), /ABORT_OUTER_TRANSACTION/);
  await Promise.resolve();
  assert.deepEqual(wake, []);
  assert.equal(store.getActiveReply(windowId), null);
  assert.equal(store.latestEventId(windowId), before);
  assert.equal(store.outputs.readLatestOutput(identity.executionId)?.publishedOrdinal, 0);
  const units = db.transaction(publish)();
  assert.deepEqual(wake, []);
  await Promise.resolve();
  assert.deepEqual(wake, [{ key: { roleId, windowId }, inTransaction: false, text: publishedText }]);
  assert.equal(units[0]?.publicationEventId, store.latestEventId(windowId));
  assert.deepEqual(store.listStreamEventsAfter(windowId, before).map(event => event.type), ["message_delta", "message_segments"]);
});

test("跨分片的 Markdown 列表和单独旁白标记必须等待完整正文", t => {
  for (const [first, second, kind] of [["- 第一项。\n", "- 第二项。", "literal"], ["【旁白】", "她走进车站。", "narration"]] as const) {
    const { start, store, executionId } = fixture(t);
    const output = start();
    output.append(first, {});
    assert.equal(store.partialText(executionId), "");
    output.append(second, {});
    if (kind === "literal") assert.equal(store.partialText(executionId), "");
    output.finish(first + second, {});
    const published = store.outputs.readLatestOutput(executionId)!;
    assert.deepEqual(published.units.map(unit => unit.kind), [kind]);
    assert.equal(published.publishedText, first + second);
  }
});

test("书面后缀不抢发，换装断点与已发布原话在 Markdown 到达后不改写", t => {
  const { start, store, executionId } = fixture(t);
  const output = start();
  const read = () => store.outputs.readLatestOutput(executionId)!;
  for (const text of ["“好。”", "两", "个", "字，她说得很轻"]) {
    output.append(text, {});
    assert.equal(read().publishedOrdinal, 0);
  }
  output.append("。\n店员：「带上🧳", {});
  const point = output.cleanText.length;
  const performance = { inlinePerformance: { outfitId: null, directives: [{ offset: point, voice: "轻声" }] } };
  output.append("，请进。」\n", performance);
  const before = read();
  assert.deepEqual(before.units.map(u => [u.kind, u.performance?.otherSpeaker,
    before.publishedText.slice(u.startOffset, u.endOffset)]), [
    ["narration", undefined, "“好。”两个字，她说得很轻。"],
    ["speech", "店员", "带上🧳"], ["speech", "店员", "，请进。"],
  ]);
  for (const char of "| 甲 | 乙 |\n| --- | --- |\n| 好。 | 🧳 |") output.append(char, performance);
  assert.deepEqual(read().units, before.units);
  output.finish(output.cleanText, performance);
  store.commitConversation({ executionId, outputEpoch: 1, content: output.cleanText, statePatch: {}, now });
  const after = read();
  assert.deepEqual(after.units.slice(0, before.publishedOrdinal), before.units);
  assert.equal(after.units.at(-1)?.kind, "literal");
  assert.equal(after.publishedText, output.cleanText);
});

test("中断只保留已有单元，未消歧闭引号与整个格式草稿一并作废", t => {
  for (const pending of ["“好。”两", "```ts\nconst x = '未发布。';", "「尚未说完。"]) {
    const { start, store, executionId } = fixture(t);
    const output = start();
    output.append("「请坐。」\n", {});
    const before = store.outputs.readLatestOutput(executionId)!;
    output.append(pending, {});
    output.checkpoint();
    assert.equal(store.outputs.drafts.readDraft(executionId, 1)!.cleanText, output.cleanText);
    store.interruptExecution({ executionId, outputEpoch: 1, status: "superseded", reason: "NEW_MESSAGE", now });
    const interrupted = store.outputs.readLatestOutput(executionId)!;
    assert.equal(interrupted.state, "interrupted");
    assert.equal(interrupted.publishedText, "「请坐。」\n");
    assert.deepEqual(interrupted.units, before.units);
    assert.equal(store.outputs.drafts.readDraft(executionId, 1), null);
  }
});
