import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { MobileMessage } from "../../src/domain/mobile.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, type Fixture, type ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

function insert(f: Fixture, rows: string[], start: number, platform = "nowadays") {
  const now = new Date().toISOString();
  return f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => db.transaction(() => {
    const write = db.prepare(`INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,
      submission_id,channel,created_at,updated_at) VALUES (?,?,'user',?,?,'received',?,?,'phone',?,?)`);
    return rows.map((text, i) => {
      const id = randomUUID();
      write.run(id, f.windowId, text, platform, start + i, randomUUID(), now, now);
      return id;
    });
  })());
}

function replace(f: Fixture, messageId: string, text: string) {
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) =>
    db.prepare("UPDATE messages SET content=? WHERE message_id=?").run(text, messageId));
}

test("单聊搜索按可见历史分页，定位保留前后文，同毫秒稳定排序，查找不会回显授权前和其他平台内容", async t => {
  const f = createFixture([]);
  const [old] = insert(f, ["早期隐私 ABC"], 1);
  const { phone, id, chat, route } = await pairedChat(t, f);
  const hidden = insert(f, ["不应显示 AbC"], 2, "qq");
  const rows = Array.from({ length: 73 }, (_, n) => "第" + n + "条 ａＢＣ");
  rows[72] = "🌳".repeat(200) + "ABC 尾行";
  const ids = insert(f, rows, 3);
  const find = async (body: object = {}) => phone.signed(id, "POST", "/mobile/v1/search",
    { scopeVersion: 1, query: "aBc", ...body });
  const around = (messageId: string, revision = 1) =>
    phone.signed(id, "POST", route.replace(/messages$/, "locate"), { scopeVersion: 1, messageId, revision });
  const first = await find();
  assert.equal(first.status, 200, JSON.stringify(first.data.error));
  assert.equal(first.data.results.length, 30);
  assert.match(first.data.results[0].text, /^…🌳+ABC 尾行$/u);
  const cursor = first.data.nextCursor;
  assert.ok(cursor);
  assert.equal((await find({ cursor, query: "其他" })).data.error.code, "MOBILE_HISTORY_CHANGED");
  assert.equal((await find({ chatId: chat.chatId, cursor })).status, 409);
  const second = await find({ cursor });
  const third = await find({ cursor: second.data.nextCursor });
  assert.equal(third.data.results.length, 13);
  assert.equal(third.data.nextCursor, undefined);
  const all: MobileMessage[] = [...first.data.results, ...second.data.results, ...third.data.results];
  assert.deepEqual(all.map(m => m.messageId), [...ids].reverse());
  assert.doesNotMatch(JSON.stringify(all), /不应显示|隐私|submission|roleId|windowId/);
  assert.equal((await find({ query: " " })).status, 400);
  assert.equal((await find({ query: "长".repeat(81) })).status, 400);
  assert.equal((await find({ chatId: randomUUID() })).status, 403);
  assert.equal((await find({ scopeVersion: 2 })).status, 409);
  assert.deepEqual((await find({ query: ".*" })).data.results, []);
  assert.equal((await around(old!)).status, 409);
  assert.equal((await around(hidden[0]!)).status, 409);
  const context = (await around(ids[32]!)).data;
  assert.equal(context.messages.length, 41);
  assert.equal(context.hasMore, true);
  assert.equal(context.hasNewer, true);
  assert.equal(context.messages[20].text, rows[32]);
  assert.equal((await around(ids[72]!)).data.messages.at(-1).text, rows[72]);
  replace(f, hidden[0]!, "隐藏的变化不会影响查找结果");
  assert.deepEqual(await find({ cursor }), second);
  replace(f, ids[32]!, "改动后");
  assert.equal((await find({ cursor })).data.error.code, "MOBILE_HISTORY_CHANGED");
  assert.equal((await around(ids[32]!)).data.error.code, "MOBILE_REFERENCE_CHANGED");
  assert.equal((await around(ids[32]!, 2)).data.messages[20].text, "改动后");
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
});

test("引用必须属于原会话及当前版本，回执与重放绑定被引版本，旧原文不随新消息重新出现", async t => {
  const f = createFixture([answer("山间的雪。"), answer("嗯，昨夜落的。")]);
  const [old] = insert(f, ["授权前的私信"], 1);
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const store = new ConversationStore(business.db, f.roleId);
    const { executionId } = store.beginExecution({ windowId: f.windowId })!.execution;
    store.commitConversation({ executionId, content: "旧回信", statePatch: {} });
  });
  const { phone, id, route, send, waitFor, get } = await pairedChat(t, f);
  await send("窗外是什么");
  const [, reply] = await waitFor(2);
  assert.equal(reply?.text, "山间的雪。");
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
  const { messageId, revision } = reply!;
  const submissionId = randomUUID();
  const payload = { text: "什么时候下的？", submissionId, scopeVersion: 1, replyTo: { messageId, revision } };
  const post = (body: object) => phone.signed(id, "POST", route, body);
  const locate = () => phone.signed(id, "POST", route.replace(/messages$/, "locate"), { scopeVersion: 1, messageId, revision });
  assert.equal((await locate()).data.unread, 1);
  assert.equal((await get()).data.unread, 1);
  for (const ref of [{ messageId, revision: revision + 1 }, { messageId: old, revision: 1 }])
    assert.equal((await post({ ...payload, replyTo: ref })).data.error.code, "MOBILE_REFERENCE_CHANGED");
  assert.equal((await post({ ...payload, replyTo: { ...payload.replyTo, text: "伪造摘录" } })).status, 400);
  const receipt = await post(payload);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.data.error));
  const page = await waitFor(4);
  assert.deepEqual(page[2]!.replyTo, payload.replyTo);
  assert.deepEqual(await post(payload), receipt);
  assert.equal((await post({ ...payload, replyTo: undefined })).data.error.code, "MOBILE_SUBMISSION_CONFLICT");
  const requests = (f.model as ScriptedChatModel).requests;
  assert.match(JSON.stringify(requests[1]), /引用短信.*山间的雪。.*本条短信.*什么时候下的/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /授权前的私信|伪造摘录/);
  replace(f, messageId, "已编辑");
  assert.equal((await locate()).status, 409);
  assert.equal((await get()).data.messages[2].replyTo, undefined);
  assert.deepEqual(await post(payload), receipt);
  assert.equal((await post({ ...payload, submissionId: randomUUID() })).status, 409);
  assert.equal(requests.length, 2);
});

test("原文页优先保留目标，超过单条上限时终止，不把过长的正文转发到手机", async t => {
  const { f, route, phone, id } = await pairedChat(t);
  const huge = "长".repeat(270_000);
  const ids = insert(f, [huge, "目标", huge], 1);
  const around = (messageId: string) => phone.signed(id, "POST", route.replace(/messages$/, "locate"),
    { messageId, revision: 1, scopeVersion: 1 });
  const page = (await around(ids[1]!)).data;
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].text, "目标");
  assert.equal(page.hasMore && page.hasNewer, true);
  assert.equal((await around(ids[2]!)).data.error.code, "MOBILE_MESSAGE_TOO_LONG");
});
