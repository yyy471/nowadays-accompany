import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { dialogueFactHistory } from "../../src/application/conversation/conversation-history.js";
import { readCompactablePrefix, selectCycleHistory, tryCommitWindowSummary } from "../../src/application/conversation/window-context-cycle.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LatestMessageOperations } from "../../src/storage/conversation/latest-message-operations.js";
import { MessageAttachmentStore } from "../../src/storage/conversation/message-attachments.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import type { SubmitMessageInput } from "../../src/storage/role/role-store.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

function setup(t: TestContext) {
  const fixture = createFixture([]);
  const { app, roleId, windowId } = fixture;
  const storage = RoleStorage.openExisting(rolePaths(app.config.dataRoot, roleId));
  t.after(async () => { storage.close(); await fixture.close(); });
  const { business } = storage;
  const { db } = business;
  const store = new ConversationStore(db, roleId, "Asia/Shanghai");
  const submit = (content: string, options: Partial<SubmitMessageInput> = {}) =>
    business.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID(), ...options }).message;
  function claim(target = windowId) {
    const begun = store.beginExecution({ windowId: target });
    assert.ok(begun);
    const { executionId } = begun.execution;
    return {
      executionId, pending: begun.messages,
      history: () => dialogueFactHistory(db, roleId, target, executionId, begun.messages),
      commit: (content: string) => store.commitConversation({ executionId, content, statePatch: {}, countsAsConversationRound: false }).replyMessage,
    };
  }
  function turn(content: string, reply: string, options?: Partial<SubmitMessageInput>) {
    const user = submit(content, options);
    return [user, claim().commit(reply)] as const;
  }
  return { app, business, db, roleId, windowId, submit, claim, turn };
}

test("压缩原文只重取本角色完整的已覆盖区间，拒绝多报、跨角色及缺口", t => {
  const { db, roleId, windowId, turn } = setup(t);
  const now = new Date().toISOString();
  const cycle = () => selectCycleHistory(db, roleId, windowId, new Set(), now, { baseMessages: 2, triggerNewMessages: 2 });
  cycle();
  const first = turn("周六值班。", "记下了。");
  turn("改到周一。", "好。");
  const plan = cycle().compaction!;
  const commit = { roleId, windowId, now, expectedSummaryVersion: plan.previousSummaryVersion, summaryText: "旧版记录",
    coveredUntilSequence: plan.targetCoveredUntilSequence, proposedLeftSequence: plan.proposedLeftSequence,
    latestCommittedSequence: plan.latestCommittedSequence };
  assert.equal(tryCommitWindowSummary(db, { ...commit, coveredUntilSequence: 3 }).committed, false);
  assert.equal(tryCommitWindowSummary(db, { ...commit, roleId: randomUUID() }).committed, false);
  assert.equal(tryCommitWindowSummary(db, commit).committed, true);
  const input = { windowId, roleId, previousSummary: commit.summaryText, previousCoveredUntilSequence: 2,
    evictedMessages: [], targetCoveredUntilSequence: 4, signal: new AbortController().signal };
  assert.deepEqual(readCompactablePrefix(db, input).map(m => m.messageId), first.map(m => m.messageId));
  assert.deepEqual(readCompactablePrefix(db, { ...input, roleId: randomUUID() }), []);
  assert.deepEqual(readCompactablePrefix(db, { ...input, previousSummary: "已过期" }), []);
  db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(now, first[0].messageId);
  assert.deepEqual(readCompactablePrefix(db, input), []);
});

test("跨压缩按当前同窗原文重建，保留渠道、时序与出处，不引入摘要、其他窗口和本轮来句", t => {
  const { app, business, db, roleId, windowId, submit, claim, turn } = setup(t);
  const other = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" });
  business.submitMessage(roleId, other.windowId, {
    submissionId: randomUUID(), content: "另窗短信", sourcePlatform: "nowadays", channel: "phone",
  });
  claim(other.windowId).commit("另窗答复");
  const now = new Date().toISOString();
  const cycle = () => selectCycleHistory(db, roleId, windowId, new Set(), now, { baseMessages: 2, triggerNewMessages: 2 });
  cycle();
  const original = [
    ...turn("周五做什么？", "要一起去排练吗？"),
    ...turn("我只帮忙登记。", "好。", { channel: "phone" }),
    ...turn("改主意了，我去不了。", "知道了。"),
  ];
  const plan = cycle().compaction;
  assert.ok(plan);
  assert.ok(tryCommitWindowSummary(db, {
    roleId, windowId, now, expectedSummaryVersion: plan.previousSummaryVersion,
    summaryText: "错误摘要称已去排练。", coveredUntilSequence: plan.targetCoveredUntilSequence,
    proposedLeftSequence: plan.proposedLeftSequence, latestCommittedSequence: plan.latestCommittedSequence,
  }).committed);
  assert.equal(cycle().messages.length, 2);
  submit("后来呢？", { channel: "phone" });
  submit("我答应过什么？", { channel: "phone" });
  const current = claim();
  assert.equal(current.pending.length, 2);
  assert.deepEqual(current.history(), original.map(({ messageId, sequence, sender, channel, content, status, createdAt }) =>
    ({ messageId, windowId, sequence, sender, channel, content, status, createdAt })));
  assert.deepEqual(dialogueFactHistory(db, roleId, other.windowId, current.executionId, current.pending), []);
  assert.deepEqual(dialogueFactHistory(db, roleId, windowId, current.executionId,
    current.pending.map(m => ({ ...m, channel: "scene" }))), []);
});

test("编辑保留原消息编号但以新正文为准，软删除及重新生成在旧回复处截断", t => {
  const { db, roleId, windowId, turn, claim, submit } = setup(t);
  const operations = new LatestMessageOperations(db, roleId);
  const [user] = turn("去南门。", "好。");
  operations.editLatestUserMessage({ messageId: user.messageId, content: "去北门。" });
  submit("确认一下。");
  const next = claim();
  assert.equal(next.history()[0]?.messageId, user.messageId);
  assert.equal(next.history()[0]?.content, "去北门。");
  const old = next.commit("原答复");
  operations.softDeleteLatestMessage({ messageId: old.messageId });
  submit("再问一次。");
  const retry = claim();
  assert.deepEqual(retry.history(), []);
  const answer = retry.commit("第一次回答");
  const regeneration = operations.prepareRegenerateLatestRound({ messageId: answer.messageId });
  const replacement = claim();
  assert.ok(operations.markRegenerationStarted(windowId, regeneration.previousExecutionId));
  const fresh = replacement.commit("重新回答");
  operations.finalizeRegeneration(windowId, regeneration.previousExecutionId, true);
  submit("后来呢？");
  assert.deepEqual(claim().history().map(m => m.messageId), [fresh.messageId]);
});

test("最多取三十二条；不可用的历史记录截断更早原话，不跨断口拼接", t => {
  const { db, windowId, turn, submit, claim } = setup(t);
  for (let i = 0; i < 17; i++) turn("问题" + i, "回答" + i);
  submit("后来呢？");
  const current = claim();
  const all = current.history();
  assert.equal(all.length, 32);
  assert.equal(all[0]?.sequence, 3);
  for (const status of ["interrupted", "generating", "regenerating", "regenerate_discarded"]) {
    db.prepare("UPDATE messages SET status=? WHERE window_id=? AND sequence=32").run(status, windowId);
    assert.deepEqual(current.history(), all.slice(-2), status);
  }
  db.prepare("UPDATE messages SET status='completed', content=? WHERE window_id=? AND sequence=32").run("文".repeat(4001), windowId);
  assert.deepEqual(current.history(), all.slice(-2));
  db.prepare("UPDATE messages SET processed_by_execution_id=NULL WHERE window_id=? AND sequence=33").run(windowId);
  assert.deepEqual(current.history(), all.slice(-1));
  db.prepare("UPDATE messages SET is_opening=1 WHERE window_id=? AND sequence=34").run(windowId);
  assert.deepEqual(current.history(), []);
});

test("附件、引用及待答边界保持完整，拒绝跨执行、混合来源及不连续的输入", t => {
  const { db, roleId, windowId, turn, submit, claim } = setup(t);
  const [first] = turn("收到了吗？", "还没。");
  const attachmentId = randomUUID();
  new MessageAttachmentStore(db, roleId).insertStaged({
    roleId, attachmentId, kind: "document", fileName: "票据.txt", relativePath: "receipt.txt",
    byteSize: 1, mediaType: "text/plain", sha256: "1".repeat(64), width: null, height: null, createdAt: new Date().toISOString(),
  });
  submit("看附件。", { attachmentIds: [attachmentId] });
  const attachment = claim();
  assert.deepEqual(attachment.history(), []);
  const attached = attachment.commit("我看到了。");
  submit("确认一下。");
  const latest = claim();
  assert.deepEqual(latest.history().map(m => m.messageId), [attached.messageId]);
  latest.commit("好。");
  submit("这条作废。", { references: [{ targetKind: "message", messageId: first.messageId }] });
  const quoted = claim();
  assert.deepEqual(quoted.history(), []);
  const reply = quoted.commit("知道了。");
  submit("哪条？");
  submit("有回音吗？");
  const current = claim();
  assert.deepEqual(current.history().map(m => m.messageId), [reply.messageId]);
  const [a, b] = current.pending;
  assert.ok(a && b);
  for (const invalid of [[], [a, { ...b, sequence: b.sequence + 1 }], [a, { ...b, channel: "phone" as const }],
    [a, { ...b, windowId: "other" }], [a, { ...b, messageId: first.messageId }]]) {
    assert.deepEqual(dialogueFactHistory(db, roleId, windowId, current.executionId, invalid), []);
  }
  assert.deepEqual(dialogueFactHistory(db, roleId, windowId, quoted.executionId, current.pending), []);
  db.prepare("UPDATE messages SET source_platform='external' WHERE message_id=?").run(b.messageId);
  assert.deepEqual(current.history(), []);
});
