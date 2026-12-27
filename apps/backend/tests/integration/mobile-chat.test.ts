import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import { createFixture, type Fixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { pairedChat, answer } from "../fixtures/paired-chat.js";

function seed(f: Fixture, content: string, platform = "nowadays", channel = "phone") {
  return f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const id = randomUUID();
    const now = new Date().toISOString();
    const execution = business.createExecution({ roleId: f.roleId, windowId: f.windowId, triggerType: "user_message" });
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(execution.executionId);
    business.db.prepare(`INSERT INTO messages (message_id, window_id, sender, content, channel, source_platform,
      status, sequence, submission_id, created_at, updated_at, processed_by_execution_id)
      VALUES (?,?,'user',?,?,?,'received',(SELECT coalesce(max(sequence),0)+1 FROM messages),?,?,?,?)`)
      .run(id, f.windowId, content, channel, platform, randomUUID(), now, now, execution.executionId);
    return id;
  });
}

test("签名短信同一提交并发与重启重放都只记一次，桌面窗口包含同一份消息与回复", async t => {
  const { f, host, chat, send, waitFor } = await pairedChat(t);
  assert.equal(chat.canSend, true);
  const id = randomUUID();
  const [a, b] = await Promise.all([send("你好，阿澄", id), send("你好，阿澄", id)]);
  assert.equal(a.status, 200);
  assert.deepEqual(a, b);
  assert.equal(a.data.submissionId, id);
  assert.equal(a.data.status, "accepted");
  const page = await waitFor(2);
  assert.deepEqual(page.map(m => m.text), ["你好，阿澄", "已收到你的消息。"]);
  assert.equal(page[0]!.messageId, a.data.messageId);
  assert.equal(page[1]!.replyTo?.messageId, a.data.messageId);
  assert.equal(page[1]!.replyTo?.revision, page[0]!.revision);
  const port = await listen(f.app.server, 0, "127.0.0.1");
  const endpoint = "http://127.0.0.1:" + port + "/v1/roles/" + f.roleId + "/windows/" + f.windowId + "/messages";
  const desktop = await fetch(endpoint + "?channel=phone&limit=60");
  assert.equal(desktop.status, 200);
  const items = (await desktop.json() as { items: { messageId: string }[] }).items;
  for (const message of page) assert.equal(items.filter(m => m.messageId === message.messageId).length, 1);
  const impersonate = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ submissionId: "mobile:v1:" + id, content: "越权", channel: "phone" }) });
  assert.equal(impersonate.status, 400);
  await host.restart();
  assert.deepEqual(await send("你好，阿澄", id), a);
  assert.equal((await send("已改文", id)).data.error.code, "MOBILE_SUBMISSION_CONFLICT");
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
});

test("对话模型停用后可查回原回执，新提交不会堵住桌面队列", async t => {
  const { f, send, waitFor } = await pairedChat(t);
  const id = randomUUID();
  const accepted = await send("正常对话", id);
  await waitFor(2);
  await f.app.conversation.waitForIdle(f.roleId);
  f.app.services.resources.replaceBindings(f.roleId, []);
  assert.deepEqual(await send("正常对话", id), accepted);
  assert.equal((await send("没有模型")).data.error.code, "MOBILE_MODEL_UNAVAILABLE");
  assert.equal(f.app.conversation.hasPendingUserMessage(f.roleId), false);
});

test("没有短信授权、过期范围、非本会话、附带工具或伪造字段都不能提交", async t => {
  const old = await pairedChat(t, createFixture([]), { messages: false });
  assert.equal((await old.get()).status, 403);
  assert.equal((await old.send("无权限")).status, 403);
  const { phone, f, id, route, get } = await pairedChat(t);
  assert.equal((await get(2)).data.error.code, "MOBILE_SCOPE_CHANGED");
  const args = { submissionId: randomUUID(), scopeVersion: 1, text: "秘密" };
  for (const change of [{ source: "qq" }, { tool: "external" }, { roleId: "other" }, { text: " " },
    { text: "x".repeat(2001) }, { replyToMessageId: randomUUID() }]) {
    assert.equal((await phone.signed(id, "POST", route, { ...args, ...change })).status, 400);
  }
  const other = "/mobile/v1/chats/" + randomUUID() + "/messages";
  assert.equal((await phone.signed(id, "POST", other, args)).status, 403);
  assert.equal((await phone.signed(id, "GET", other + "?scopeVersion=1")).status, 403);
  assert.equal((await phone.signed(id, "GET", route)).status, 400);
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
});

test("投影和模型上下文只包含已授权短信，原文编辑或删除后旧回复立即消失", async t => {
  const f = createFixture([answer("第一次回答。"), answer("第二次回答。")]);
  seed(f, "可见的桌面短信");
  seed(f, "其他平台私信", "qq");
  seed(f, "现场消息", "nowadays", "scene");
  const { get, send, waitFor } = await pairedChat(t, f, { history: true });
  assert.equal((await send("第一次提问")).status, 200);
  const first = await waitFor(3);
  assert.deepEqual(first.map(m => m.text), ["可见的桌面短信", "第一次提问", "第一次回答。"]);
  assert.equal((await send("第二次提问")).status, 200);
  await waitFor(5);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.equal(requests.length, 2);
  const context = JSON.stringify(requests[1]!.messages);
  assert.match(context, /第一次回答/);
  assert.doesNotMatch(context, /其他平台私信|现场消息/);
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET content='改过的原话' WHERE message_id=?").run(first[1]!.messageId));
  const edited = await get();
  assert.equal(edited.data.messages[1].revision, 2);
  assert.doesNotMatch(JSON.stringify(edited.data), /第一次回答|第一次提问/);
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(new Date().toISOString(), first[1]!.messageId));
  assert.doesNotMatch(JSON.stringify((await get()).data), /改过的原话|第一次回答/);
});

test("未授权历史不能因序号重排重新出现，模型也收不到，撤销后旧挑战不能再投递", async t => {
  const f = createFixture([answer("现在见。")]);
  const prior = seed(f, "授权之前");
  const { host, id, phone, route, send, waitFor } = await pairedChat(t, f);
  f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("UPDATE messages SET sequence=sequence+20 WHERE message_id=?").run(prior));
  assert.equal((await send("现在")).status, 200);
  assert.deepEqual((await waitFor(2)).map(m => m.text), ["现在", "现在见。"]);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.doesNotMatch(JSON.stringify(requests[0]!.messages), /授权之前/);
  const input = { text: "迟到的消息", scopeVersion: 1, submissionId: randomUUID() };
  const headers = await phone.auth(id, "POST", route, input);
  host.mobile.revoke(id);
  assert.equal((await host.http("POST", route, input, headers)).status, 403);
  assert.equal(requests.length, 1);
});
