import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { storeMobileInput } from "../../src/storage/role/mobile-history.js";
import { createFixture, type ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

const fail = () => { throw new ModelRequestFailedError("内部失败详情", { httpStatus: 400 }); };

function replies({ phone, id, route }: Awaited<ReturnType<typeof pairedChat>>) {
  return {
    async summary(scopeVersion = 1) {
      const result = await phone.signed(id, "GET", "/mobile/v1/sync?scopeVersion=" + scopeVersion);
      assert.equal(result.status, 200, JSON.stringify(result.data.error));
      return result.data.chats[0];
    },
    retry: (data: unknown) => phone.signed(id, "POST", route.replace(/messages$/, "retry-reply"), data),
  };
}

test("手机仅重试本轮失败，双击、再次失败后重放、完成后重放均不重复发信或执行", async t => {
  const chat = await pairedChat(t, createFixture([fail, fail, answer("补答。")]));
  const { summary, retry } = replies(chat);
  const { f, send, get } = chat;
  const idle = () => f.app.conversation.waitForIdle(f.roleId);
  const submissionId = randomUUID();
  const sent = await send("等你回复", submissionId);
  await idle();
  const first = await summary();
  const messageId = sent.data.messageId;
  const args = { scopeVersion: 1, messageId, revision: first.last.revision, retryToken: first.reply.retryToken };
  assert.match(args.retryToken, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(first.reply, { state: "failed", canRetry: true, messageId, retryToken: args.retryToken });
  assert.doesNotMatch(JSON.stringify(first), /内部失败详情|executionId|taskId|roleId/);
  assert.equal((await retry({ ...args, taskId: randomUUID() })).status, 400);
  assert.equal((await retry({ ...args, revision: 2 })).status, 409);
  assert.equal((await retry({ ...args, scopeVersion: 2 })).data.error.code, "MOBILE_SCOPE_CHANGED");
  const pair = await Promise.all([retry(args), retry(args)]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
  await idle();
  const second = await summary();
  assert.equal(second.cursor, first.cursor);
  assert.notEqual(second.reply.retryToken, args.retryToken);
  assert.equal((await retry(args)).data.error.code, "MOBILE_REPLY_CHANGED");
  const next = { ...args, retryToken: second.reply.retryToken };
  assert.deepEqual((await retry(next)).data, { ok: true });
  await idle();
  assert.equal((await summary()).reply, undefined);
  assert.equal((await retry(next)).status, 409);
  assert.deepEqual(await send("等你回复", submissionId), sent);
  assert.deepEqual((await get()).data.messages.map((m: { text: string }) => m.text), ["等你回复", "补答。"]);
  const model = f.model as ScriptedChatModel;
  assert.equal(model.requests.length, 3);
  for (const request of model.requests) {
    assert.deepEqual(request.tools, []);
    assert.deepEqual(request.messages.map(m => m.content), ["等你回复"]);
  }
});

test("电脑输入延后手机重试时，待领取的原文在桌面仍受写保护", async t => {
  const chat = await pairedChat(t, createFixture([fail, answer("收到。")], { typingMs: 30_000 }));
  const { summary, retry } = replies(chat);
  const { app, roleId, windowId } = chat.f;
  const conversation = app.conversation;
  await chat.send("只答这条原文");
  await conversation.waitForIdle(roleId);
  const { last, reply } = await summary();
  const failed = (await chat.phone.signed(chat.id, "GET", "/mobile/v1/sync?scopeVersion=1")).data;
  const input = (typing: boolean) => conversation.updateInputState({ roleId, windowId, clientId: "desktop", typing });
  input(true);
  try {
    const { messageId, revision } = last;
    assert.equal((await retry({ messageId, revision, scopeVersion: 1, retryToken: reply.retryToken })).status, 200);
    const queued = (await chat.phone.signed(chat.id, "GET", "/mobile/v1/changes?scopeVersion=1&since=" + failed.stamp)).data;
    assert.notEqual(queued.stamp, failed.stamp);
    assert.equal(queued.chats[0].cursor, failed.chats[0].cursor);
    assert.equal(queued.chats[0].reply.state, "queued");
    const blocked = { code: "LATEST_MESSAGE_ROUND_IN_PROGRESS" };
    assert.throws(() => conversation.editLatestUserMessage(roleId, windowId, messageId, "电脑改过的内容"), blocked);
    assert.throws(() => conversation.softDeleteLatestMessage(roleId, windowId, messageId), blocked);
  } finally { input(false); }
  await conversation.waitForIdle(roleId);
  const model = chat.f.model as ScriptedChatModel;
  assert.equal(model.requests.length, 2);
  assert.deepEqual(model.requests[1]!.messages.map(m => m.content), ["只答这条原文"]);
});

test("本机末条短信从排队到领取再到重启中断，已派发的原件只有手动重试才重新执行", async t => {
  const chat = await pairedChat(t);
  const { f, host } = chat;
  const { summary, retry } = replies(chat);
  const binding = host.store.load().device!.binding;
  const grant = binding.grants[0]!;
  assert.ok(grant.kind === "direct");
  const { app, roleId, windowId } = f;
  const messageId = app.roleAccess.withStore(roleId, ({ business }) => business.db.transaction(() =>
    storeMobileInput(business, grant, { ...binding, chatId: grant.chatId, text: "还在吗", submissionId: randomUUID() },
      () => true).source.messageId)());
  assert.deepEqual((await summary()).reply, { messageId, state: "queued", canRetry: false });
  app.roleAccess.withStore(roleId, ({ business }) => {
    const store = new ConversationStore(business.db, roleId);
    const { executionId } = store.beginExecution({ windowId })!.execution;
    store.startModelCall({ executionId, resourceId: business.listRoleBindings(roleId)[0]!.resourceId,
      modelName: "offline-chat", protocol: "openai-chat" });
  });
  assert.deepEqual((await summary()).reply, { messageId, state: "running", canRetry: false });
  app.conversation.recoverOnStartup();
  await app.conversation.waitForIdle(roleId);
  const { reply, last } = await summary();
  assert.deepEqual(reply, { messageId, state: "interrupted", canRetry: true, retryToken: reply.retryToken });
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
  assert.equal((await retry({ messageId, scopeVersion: 1, revision: last.revision, retryToken: reply.retryToken })).status, 200);
  await app.conversation.waitForIdle(roleId);
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
  assert.equal((await summary()).reply, undefined);
});

test("旧消息、电脑发信、其他设备和改过的原文均不能借手机恢复，停用模型时只展示失败", async t => {
  const chat = await pairedChat(t, createFixture([fail, fail, fail]));
  const { f, send } = chat;
  const { summary, retry } = replies(chat);
  const { roleId, windowId, app } = f;
  await send("原件");
  await app.conversation.waitForIdle(roleId);
  const { last, reply } = await summary();
  const first = { messageId: last.messageId, revision: last.revision, scopeVersion: 1, retryToken: reply.retryToken };
  app.conversation.submitMessage(roleId, windowId, {
    content: "电脑发信", channel: "phone", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  await app.conversation.waitForIdle(roleId);
  const desktop = await summary();
  assert.equal(desktop.last.text, "电脑发信");
  assert.equal(desktop.reply, undefined);
  assert.equal((await retry(first)).status, 409);
  assert.equal((await retry({ ...first, messageId: desktop.last.messageId })).status, 409);
  await send("本机再发");
  await app.conversation.waitForIdle(roleId);
  const latest = await summary();
  const args = { ...first, messageId: latest.last.messageId, retryToken: latest.reply.retryToken };
  app.services.resources.replaceBindings(roleId, []);
  assert.deepEqual((await summary()).reply, { messageId: args.messageId, state: "failed", canRetry: false });
  assert.equal((await retry(args)).data.error.code, "MOBILE_MODEL_UNAVAILABLE");
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    db.prepare("UPDATE messages SET content='编辑后' WHERE message_id=?").run(args.messageId));
  assert.equal((await summary()).reply, undefined);
  assert.equal((await retry({ ...args, revision: 2 })).data.error.code, "MOBILE_REPLY_CHANGED");
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    db.prepare("UPDATE mobile_submissions SET device_id=? WHERE message_id=?").run(randomUUID(), args.messageId));
  assert.deepEqual((await summary()).last, desktop.last);
  assert.equal((await retry(args)).status, 409);
  assert.equal((f.model as ScriptedChatModel).requests.length, 3);
});

test("图片授权撤销或引用失效后，失败短信不能再按旧内容重试", async t => {
  const chat = await pairedChat(t, createFixture([answer("第一条回复"), fail]), { allowImages: true });
  const { f, host, id, phone, route, send } = chat;
  const { summary, retry } = replies(chat);
  await send("第一条");
  await f.app.conversation.waitForIdle(f.roleId);
  const { last: target } = await summary();
  const image = await sharp({ create: { width: 120, height: 80, channels: 3, background: "orange" } }).jpeg().toBuffer();
  const sent = await phone.signed(id, "POST", route.replace(/messages$/, "images"), {
    scopeVersion: 1, submissionId: randomUUID(), dataBase64: image.toString("base64"),
    replyTo: { messageId: target.messageId, revision: target.revision },
  });
  assert.equal(sent.status, 200);
  await f.app.conversation.waitForIdle(f.roleId);
  const { reply, last } = await summary();
  assert.equal(reply.canRetry, true);
  const args = { messageId: last.messageId, revision: last.revision, retryToken: reply.retryToken };
  const change = { deviceId: id, roleId: f.roleId, includeHistory: false };
  host.mobile.updateRole({ ...change, expectedScopeVersion: 1, allowImages: false });
  assert.equal((await summary(2)).reply.canRetry, false);
  assert.equal((await retry({ ...args, scopeVersion: 2 })).status, 409);
  host.mobile.updateRole({ ...change, expectedScopeVersion: 2, allowImages: true });
  const restored = (await summary(3)).reply;
  assert.equal(restored.canRetry, true);
  assert.notEqual(restored.retryToken, args.retryToken);
  assert.equal((await retry({ ...args, scopeVersion: 3 })).status, 409);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) =>
    db.prepare("UPDATE messages SET deleted_at='now' WHERE message_id=?").run(target.messageId));
  assert.equal((await summary(3)).reply.canRetry, false);
  assert.equal((await retry({ ...args, scopeVersion: 3, retryToken: restored.retryToken })).status, 409);
  assert.equal((f.model as ScriptedChatModel).requests.length, 2);
});
