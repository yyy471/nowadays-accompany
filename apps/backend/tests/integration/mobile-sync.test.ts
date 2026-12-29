import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { AppError } from "../../src/domain/errors.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ProactiveShareStore } from "../../src/storage/conversation/proactive-share-store.js";
import { TaskReplyRequests } from "../../src/storage/conversation/task-reply-requests.js";
import { createFixture, type Fixture, type ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

const summary = "/mobile/v1/sync?scopeVersion=1";

function proactive(f: Fixture, text: string, kind: "autonomy_share" | "task_circuit_breaker" = "autonomy_share",
  channel: "phone" | "scene" = "phone") {
  return f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const { db } = business;
    const { roleId, windowId } = f;
    const { executionId } = business.createExecution({ roleId, triggerType: "autonomous" });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    const candidates = new ProactiveShareStore(db, roleId);
    const candidateId = randomUUID();
    candidates.insert({ roleId, executionId, candidateId, sourceEvidenceIds: [], preferredChannel: "scene",
      content: "私有候选摘要", topicKey: candidateId, conversationRevision: 0, status: "pending", createdAt: new Date().toISOString() });
    const message = new ConversationStore(db, roleId).appendProactiveMessage({
      channel, source: kind, content: text, executionId, windowId,
    });
    candidates.resolve(candidateId, "delivered", "DELIVERED", new Date().toISOString(), message.messageId);
    return { ...message, executionId, candidateId };
  });
}

function awaitDesktopAnswer(f: Fixture, anchor: ReturnType<typeof proactive>) {
  const { roleId, windowId } = f;
  return f.app.roleAccess.withStore(roleId, ({ business }) => {
    const { taskId } = business.createTask({ roleId, origin: "autonomous", goal: "内部任务目标",
      initiatorExecutionId: anchor.executionId });
    business.linkExecutionTask({ roleId, taskId, executionId: anchor.executionId, relation: "initiates" });
    business.pauseTask({ roleId, taskId, endReason: "私有暂停原因", waitReason: "AWAITING_USER_INPUT" });
    return new TaskReplyRequests(business.db, roleId).register({ taskId, windowId, messageId: anchor.messageId }).request;
  });
}

test("已授权多角色可同名，移除单个授权不波及仍存的会话，旧版本与旧聊天都不能继续操作", async t => {
  const h = await loopbackHost();
  t.after(() => h.close());
  const { app, roleId } = h.f;
  const b = createLegacyRole(app, { displayName: "阿澄", definition: { text: "同名角色" }, state: {} });
  await h.open();
  assert.throws(() => h.mobile.issue([roleId, roleId], false, true));
  const phone = testPhone(h, h.mobile.issue([roleId, b.roleId], false, true).uri);
  const device = await phone.approve();
  const read = (route: string) => phone.signed(device, "GET", route);
  const before = (await read("/mobile/v1/session")).data;
  assert.equal(before.chats.length, 2);
  assert.notEqual(before.chats[0].chatId, before.chats[1].chatId);
  assert.notEqual(before.chats[0].title, before.chats[1].title);
  assert.equal(h.mobile.status().device?.roleGrants[1]?.title, before.chats[1].title);
  assert.equal((await read(summary)).data.chats.length, 2);
  const original = h.access.select;
  h.access.select = id => {
    if (id === roleId) throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "角色维护");
    return original(id);
  };
  assert.equal((await read(summary)).data.chats[0].unavailable, true);
  assert.deepEqual((await read("/mobile/v1/session")).data.chats, before.chats);
  assert.equal((await read("/mobile/v1/chats/" + before.chats[0].chatId + "/messages?scopeVersion=1")).status, 409);
  assert.equal((await read("/mobile/v1/chats/" + before.chats[1].chatId + "/messages?scopeVersion=1")).status, 200);
  h.access.select = original;
  h.mobile.removeRole(device, roleId);
  assert.equal((await read(summary)).data.error.code, "MOBILE_SCOPE_CHANGED");
  const after = (await read("/mobile/v1/session")).data;
  assert.equal(after.scopeVersion, 2);
  assert.deepEqual(after.chats, [before.chats[1]]);
  assert.equal((await read("/mobile/v1/chats/" + before.chats[0].chatId + "/messages?scopeVersion=2")).status, 403);
  assert.equal((await read("/mobile/v1/chats/" + before.chats[1].chatId + "/messages?scopeVersion=2")).status, 200);
  proactive(h.f, "撤销阶段的消息");
  assert.throws(() => h.mobile.addRole(randomUUID(), roleId, true));
  assert.throws(() => h.mobile.addRole(device, b.roleId, true));
  h.mobile.addRole(device, roleId, false);
  const expanded = (await read("/mobile/v1/session")).data;
  assert.equal(expanded.scopeVersion, 3);
  assert.deepEqual(expanded.chats[0], after.chats[0]);
  assert.notEqual(expanded.chats[1].chatId, before.chats[0].chatId);
  const path = "/mobile/v1/chats/" + expanded.chats[1].chatId + "/messages?scopeVersion=3";
  assert.deepEqual((await read(path)).data.messages, []);
  proactive(h.f, "新授权可读");
  assert.equal((await read(path)).data.messages[0].text, "新授权可读");
  h.mobile.removeRole(device, roleId);
  const state = h.mobile.addRole(device, roleId, true);
  assert.deepEqual(state.device?.roleGrants.map(item => item.includeHistory), [false, true]);
  const final = (await read("/mobile/v1/session")).data;
  assert.equal((await read("/mobile/v1/chats/" + final.chats[1].chatId + "/messages?scopeVersion=5")).data.messages.length, 2);
});

test("主动短信与桌面已读均唤醒手机，WSS 不含身份、正文和摘要", { timeout: 10_000 }, async t => {
  const { f, host, phone, id } = await pairedChat(t);
  const path = "/mobile/v1/events?scopeVersion=1&mode=background";
  const socket = host.wss(path, await phone.auth(id, "GET", path));
  const changed = async () => {
    const [payload, binary] = await once(socket, "message");
    assert.equal(binary, false);
    assert.equal(payload.toString(), "changed");
  };
  await changed();
  const received = changed();
  const message = proactive(f, "只有同步后才可以看到的消息");
  f.app.services.feedEvents.emit("activity", f.roleId);
  await received;
  const before = (await phone.signed(id, "GET", summary)).data;
  assert.equal(before.chats[0].unread, 1);
  const read = changed();
  host.mobile.desktopRead(f.roleId, f.windowId, { through: message.sequence, initialize: true });
  await read;
  const after = (await phone.signed(id, "GET", summary)).data;
  assert.equal(after.chats[0].unread, 0);
  assert.notEqual(after.stamp, before.stamp);
});

test("主动来信只认已投递的主窗短信。双端已读按修订共享，不替其他渠道标记已读", async t => {
  const { f, host, phone, id, route, get } = await pairedChat(t);
  const post = async (messageId: string, revision: number, cursor?: string) =>
    phone.signed(id, "POST", route.replace(/messages$/, "read"),
      { messageId, revision, scopeVersion: 1, cursor: cursor ?? (await get()).data.cursor });
  const visible = () => f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    const rows = db.prepare("SELECT message_id,sequence,content FROM messages WHERE window_id=? AND sender='assistant' ORDER BY sequence")
      .raw().all(f.windowId) as [string, number, string][];
    return { ids: rows.map(r => r[0]), digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex") };
  });
  const desktop = (through?: number, initialize = false) => host.mobile.desktopRead(f.roleId, f.windowId,
    through === undefined ? undefined : { through, initialize, cursor: host.mobile.desktopRead(f.roleId, f.windowId).cursor, seen: visible() });
  const a = proactive(f, "下雨啦，记得带伞。");
  const other = proactive(f, "只在电脑看的提醒", "task_circuit_breaker");
  const b = proactive(f, "晚安。");
  const batch = (await phone.signed(id, "GET", summary)).data.chats[0];
  assert.equal(batch.unread, 2);
  assert.equal(batch.last.text, "晚安。");
  assert.equal(batch.last.invite, "share");
  assert.equal(desktop(0, true).unread, 3);
  assert.equal(desktop(1000, true).unread, 3);
  assert.doesNotMatch(JSON.stringify((await get()).data), /其他渠道|只在电脑|私有候选摘要/);
  assert.equal((await post(other.messageId, 1)).status, 409);
  const stale = desktop().cursor;
  const seen = visible();
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET content='较早的消息已修改' WHERE message_id=?").run(a.messageId));
  assert.equal((await post(b.messageId, 1, batch.cursor)).status, 409);
  assert.throws(() => host.mobile.desktopRead(f.roleId, f.windowId, { through: b.sequence, cursor: stale, seen }));
  assert.throws(() => host.mobile.desktopRead(f.roleId, f.windowId, { through: b.sequence, cursor: desktop().cursor, seen }));
  assert.equal(desktop().unread, 3);
  assert.equal((await get()).data.unread, 2);
  const unread = (await phone.signed(id, "GET", summary)).data;
  assert.equal((await post(b.messageId, 1)).data.unread, 0);
  const read = (await phone.signed(id, "GET", "/mobile/v1/changes?scopeVersion=1&since=" + unread.stamp)).data;
  assert.equal(read.chats[0].cursor, unread.chats[0].cursor);
  assert.equal(read.chats[0].unread, 0);
  assert.notEqual(read.stamp, unread.stamp);
  assert.equal((await post(a.messageId, 2)).data.unread, 0);
  assert.equal(desktop().unread, 1);
  assert.equal(desktop(b.sequence).unread, 0);
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET content='改过了' WHERE message_id=?").run(b.messageId));
  assert.equal((await get()).data.unread, 1);
  assert.equal((await post(b.messageId, 1)).status, 409);
  assert.equal(desktop(b.sequence).unread, 0);
  assert.equal((await get()).data.unread, 0);
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE proactive_share_candidates SET status='cancelled' WHERE delivered_message_id=?").run(b.messageId));
  assert.equal((await get()).data.messages.length, 1);
});

test("问答卡片仅标记可见主动短信，手机引用不接回桌面任务，关闭等待后原文游标刷新", async t => {
  const { f, phone, id, chat, route, get, waitFor } = await pairedChat(t);
  const sync = async () => (await phone.signed(id, "GET", summary)).data.chats[0];
  const since = async (cursor: string) =>
    (await phone.signed(id, "GET", route + "?scopeVersion=1&cursor=" + cursor)).data;
  const anchor = proactive(f, "周末要不要去看海？");
  const hidden = proactive(f, "现场私密问题", "autonomy_share", "scene");
  const other = awaitDesktopAnswer(f, hidden);
  const shared = (await get()).data;
  assert.equal(shared.messages.length, 1);
  assert.equal(shared.messages[0].invite, "share");
  assert.deepEqual((await sync()).last, shared.messages[0]);

  const pending = awaitDesktopAnswer(f, anchor);
  const question = await since(shared.cursor);
  assert.equal(question.mode, "replace");
  const replyTo = { messageId: anchor.messageId, revision: shared.messages[0].revision };
  assert.deepEqual(question.messages, [{ ...replyTo, chatId: chat.chatId, sender: "role", memberId: chat.members[0].memberId,
    senderName: chat.members[0].name, text: anchor.content, createdAt: anchor.createdAt, invite: "question" }]);
  const summaryRow = await sync();
  assert.deepEqual(summaryRow.last, question.messages[0]);
  assert.equal(summaryRow.cursor, question.cursor);
  const privateFields = new RegExp([f.roleId, f.windowId, anchor.executionId, anchor.candidateId, pending.taskId,
    pending.requestId, hidden.messageId, other.taskId, other.requestId, "内部任务目标", "私有暂停原因", "现场私密问题", "私有候选摘要"].join("|"));
  assert.doesNotMatch(JSON.stringify([summaryRow, question]), privateFields);

  const body = { scopeVersion: 1, submissionId: randomUUID(), text: "可以呀", replyTo };
  const sent = await phone.signed(id, "POST", route, body);
  assert.equal(sent.status, 200);
  await waitFor(3);
  assert.deepEqual(await phone.signed(id, "POST", route, body), sent);
  const replied = (await get()).data;
  assert.deepEqual(replied.messages[1].replyTo, replyTo);
  assert.equal(replied.messages[0].invite, "question");
  assert.equal(replied.messages[1].invite, undefined);
  assert.equal(replied.messages[2].invite, undefined);
  const answering = (await phone.signed(id, "GET", summary)).data;
  assert.equal(answering.chats[0].last.invite, undefined);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.tools.length, 0);
  assert.match(JSON.stringify(requests[0]!.messages), /引用短信.*周末要不要去看海.*本条短信.*可以呀/);
  assert.doesNotMatch(JSON.stringify(requests[0]!.messages), privateFields);
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const waits = new TaskReplyRequests(business.db, f.roleId);
    assert.deepEqual(waits.findByMessage(anchor.messageId), pending);
    assert.equal(business.getTask(f.roleId, pending.taskId).status, "paused");
    assert.deepEqual(business.db.prepare("SELECT relation FROM execution_tasks WHERE task_id=?")
      .pluck().all(pending.taskId), ["initiates"]);
    assert.equal(waits.closePendingForTask(pending.taskId), 1);
  });
  const refresh = (await phone.signed(id, "GET", "/mobile/v1/changes?scopeVersion=1&since=" + answering.stamp)).data;
  assert.notEqual(refresh.stamp, answering.stamp);
  const updated = refresh.chats[0];
  assert.deepEqual(updated.last, answering.chats[0].last);
  assert.notEqual(updated.cursor, replied.cursor);
  const closed = await since(replied.cursor);
  assert.equal(closed.mode, "replace");
  assert.equal(closed.cursor, updated.cursor);
  assert.deepEqual(closed.messages, [{ ...question.messages[0], invite: "share" }, ...replied.messages.slice(1)]);
});

test("主动来信不能以改渠道冒充授权短信，长空白开头的预览不影响同步", async t => {
  const { f, phone, id, get } = await pairedChat(t);
  const a = proactive(f, "不能冒充");
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare(`UPDATE execution_stream_events SET payload_json=json_set(payload_json,'$.channel','scene')
      WHERE json_extract(payload_json,'$.replyMessageId')=?`).run(a.messageId));
  assert.deepEqual((await get()).data.messages, []);
  const b = proactive(f, "能看到这里");
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET content=? WHERE message_id=?").run("　".repeat(300) + "晚安", b.messageId));
  assert.equal((await phone.signed(id, "GET", summary)).data.chats[0].last.text, "晚安");
});

test("摘要与补收只传新增消息，编辑和撤回会使旧游标失效，重建主机与数据库可查原回执", async t => {
  const { host, f, phone, id, route, send, waitFor, get } = await pairedChat(t, createFixture([answer("收到。")]));
  const previous = (await get()).data;
  const key = randomUUID();
  const original = await send("测试重启", key);
  await waitFor(2);
  const incremental = async (cursor: string) =>
    (await phone.signed(id, "GET", route + "?scopeVersion=1&cursor=" + cursor)).data;
  const fresh = await incremental(previous.cursor);
  assert.equal(fresh.mode, "append");
  assert.equal(fresh.messages.length, 2);
  assert.equal((await incremental(fresh.cursor)).messages.length, 0);
  const lookup = (uuid: string) => phone.signed(id, "GET", route.replace(/messages$/, "submissions/" + uuid) + "?scopeVersion=1");
  assert.deepEqual((await lookup(randomUUID())).data, { found: false });
  await host.reopenDatabase();
  assert.deepEqual((await lookup(key)).data, { found: true, receipt: original.data });
  assert.deepEqual(await send("测试重启", key), original);
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET deleted_at='now' WHERE message_id=?").run(original.data.messageId));
  const after = await incremental(fresh.cursor);
  assert.equal(after.mode, "replace");
  assert.equal(after.messages.length, 0);
  assert.deepEqual((await lookup(key)).data, { found: false });
});

test("跨页仍能证明回复所属，连续隐藏行不影响历史分页", async t => {
  const { f, phone, id, route, send, waitFor, get } = await pairedChat(t);
  await send("跨页原话");
  const [user, assistant] = await waitFor(2);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => db.transaction(() => {
    const insert = db.prepare(`INSERT INTO messages (message_id,window_id,sender,content,source_platform,status,sequence,
      submission_id,channel,created_at,updated_at) VALUES (?,?,'user',?,?,'received',?,?,'phone',?,?)`);
    const now = new Date().toISOString();
    for (let i = 0; i < 250; i++) {
      const hidden = i >= 59;
      insert.run(randomUUID(), f.windowId, hidden ? "其他私信" : "公开" + i, hidden ? "qq" : "nowadays",
        i + 3, randomUUID(), now, now);
    }
  })());
  const latest = (await get()).data;
  assert.equal(latest.messages.length, 60);
  assert.equal(latest.messages[0].messageId, assistant!.messageId);
  assert.equal(latest.messages[0].replyTo.messageId, user!.messageId);
  assert.equal(latest.hasMore, true);
  const earlier = (await phone.signed(id, "GET", route + "?scopeVersion=1&before=" + assistant!.messageId)).data;
  assert.equal(earlier.mode, "older");
  assert.equal(earlier.hasMore, false);
  assert.deepEqual(earlier.messages, [user]);
  assert.doesNotMatch(JSON.stringify(latest), /其他私信/);
});

test("唯一单聊原位修改授权检查版本，保留原边界，历史范围变化后隔离旧消息与会话", async t => {
  const { f, host, phone, id, chat, get } = await pairedChat(t, undefined, { history: true });
  const change = { roleId: f.roleId, deviceId: id, expectedScopeVersion: 1, includeHistory: true, allowImages: true };
  proactive(f, "调整之前");
  const result = host.mobile.updateRole(change);
  assert.equal(result.device?.scopeVersion, 2);
  assert.equal(result.device?.roleGrants[0]?.canImage, true);
  assert.equal((await get()).data.error.code, "MOBILE_SCOPE_CHANGED");
  assert.equal((await get(2)).data.messages.length, 1);
  assert.throws(() => host.mobile.updateRole({ ...change, includeHistory: false }), { code: "MOBILE_SCOPE_CHANGED" });
  const select = host.access.select;
  host.access.select = () => { throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "维护中"); };
  assert.throws(() => host.mobile.updateRole({ ...change, expectedScopeVersion: 2, includeHistory: false }));
  host.access.select = select;
  assert.deepEqual(host.mobile.status().device?.roleGrants, result.device?.roleGrants);
  assert.equal(host.mobile.updateRole({ ...change, expectedScopeVersion: 2 }).device?.scopeVersion, 2);
  const saved = host.mobile.updateRole({ ...change, expectedScopeVersion: 2, includeHistory: false });
  assert.equal(saved.device?.scopeVersion, 3);
  assert.equal((await get(3)).status, 403);
  const session = (await phone.signed(id, "GET", "/mobile/v1/session")).data;
  assert.notEqual(session.chats[0].chatId, chat.chatId);
  proactive(f, "调整之后");
  const page = await phone.signed(id, "GET", "/mobile/v1/chats/" + session.chats[0].chatId + "/messages?scopeVersion=3");
  assert.equal(page.data.messages.length, 1);
  assert.match(JSON.stringify(page.data.messages), /调整之后/);
});

test("不能通过修改图片权限把只读绑定改成可发消息", async t => {
  const { f, host, id } = await pairedChat(t, undefined, { messages: false });
  assert.equal(host.mobile.contactPresence(f.roleId, f.windowId), undefined);
  assert.throws(() => host.mobile.updateRole({ roleId: f.roleId, deviceId: id, expectedScopeVersion: 1,
    includeHistory: true, allowImages: true }), { code: "MOBILE_ROLE_UNAVAILABLE" });
  assert.equal(host.mobile.status().device?.scopeVersion, 1);
});
