import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { prepareMobileImage, readMobileImage, withMobileImage } from "../../src/application/mobile/mobile-images.js";
import type { MobileReference } from "../../src/domain/mobile.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

const jpeg = (background = "orange") => sharp({ create: { width: 820, height: 480, channels: 3, background } })
  .withMetadata({ orientation: 6 }).jpeg().toBuffer();

function images({ phone, id, chat }: Awaited<ReturnType<typeof pairedChat>>) {
  const route = "/mobile/v1/chats/" + chat.chatId + "/images";
  return {
    post: (data: Buffer, patch: Record<string, unknown> = {}) => phone.signed(id, "POST", route, {
      scopeVersion: 1, submissionId: randomUUID(), text: "", dataBase64: data.toString("base64"), ...patch,
    }),
    get: ({ messageId, revision }: MobileReference, size = "full") =>
      phone.signed(id, "GET", route + "/" + messageId + "?scopeVersion=1&revision=" + revision + "&size=" + size),
  };
}

test("文字授权默认关闭上传与下载，授权范围不会因手机选择了图片而变更", async t => {
  const paired = await pairedChat(t);
  assert.equal(paired.chat.canImage, undefined);
  const api = images(paired);
  assert.equal((await api.post(await jpeg())).status, 403);
  assert.equal((await api.get({ messageId: randomUUID(), revision: 1 })).status, 403);
  assert.equal((await paired.get()).data.messages.length, 0);
  assert.equal((paired.f.model as ScriptedChatModel).requests.length, 0);
});

test("手机引用桌面无配文的照片只重用图片标记，不重复传输图像给模型", async t => {
  const f = createFixture([answer("看过啦。")]);
  const { phone, id, route, waitFor, get, chat } = await pairedChat(t, f, { allowImages: true });
  assert.equal(chat.canImage, true);
  const [image] = await f.app.services.attachments.upload(f.roleId, [{ data: await jpeg(), fileName: "花.jpg" }]);
  withStorage(f, ({ business }) => {
    const store = new ConversationStore(business.db, f.roleId);
    business.submitMessage(f.roleId, f.windowId, {
      content: "", sourcePlatform: "nowadays", channel: "phone", submissionId: randomUUID(),
      attachmentIds: [image!.attachmentId],
    });
    const { executionId } = store.beginExecution({ windowId: f.windowId })!.execution;
    store.commitConversation({ executionId, content: "好看的花", statePatch: {} });
  });
  const first = (await get()).data.messages[0];
  assert.equal(first.text, "[图片]");
  const ref = { messageId: first.messageId, revision: first.revision };
  const result = await phone.signed(id, "POST", route, {
    scopeVersion: 1, submissionId: randomUUID(), text: "看到了吗？", replyTo: ref,
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const page = await waitFor(4);
  assert.deepEqual(page[2]!.replyTo, ref);
  const [request] = (f.model as ScriptedChatModel).requests;
  assert.match(JSON.stringify(request?.messages), /引用短信.*\[图片\].*本条短信/);
  assert.deepEqual(request?.messages.flatMap(m => m.role === "user" ? m.images ?? [] : []), []);
});

test("手机并发发送同一照片及重启重放只落一份，模型仅本轮看图，桌面用户仍能查看", async t => {
  const paired = await pairedChat(t, createFixture([answer("看到了。"), answer("记得。")]), { allowImages: true });
  const { f, host, waitFor, send } = paired;
  const { roleId, windowId } = f;
  const api = images(paired);
  const raw = await jpeg();
  const submissionId = randomUUID();
  const upload = () => api.post(raw, { submissionId });
  const [a, b] = await Promise.all([upload(), upload()]);
  assert.equal(a.status, 200, JSON.stringify(a.data.error));
  assert.deepEqual(a, b);
  const [first] = await waitFor(2);
  assert.ok(first);
  assert.equal(first.text, "[图片]");
  assert.deepEqual(first.image, { width: 480, height: 820 });
  assert.equal(first.messageId, a.data.messageId);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.tools, []);
  const imagesInTurn = requests[0]!.messages.flatMap(m => m.role === "user" ? m.images ?? [] : []);
  assert.equal(imagesInTurn.length, 1);
  const attachmentId = withStorage(f, ({ business: { db }, paths, checkpoint }) => {
    const rows = db.prepare(`SELECT a.attachment_id, m.processed_by_execution_id FROM message_attachments a
      JOIN messages m ON m.message_id=a.message_id JOIN mobile_submissions s ON s.attachment_id=a.attachment_id
      WHERE a.message_id=? AND a.status='committed'`).all(first.messageId) as {
        attachment_id: string; processed_by_execution_id: string;
      }[];
    assert.equal(rows.length, 1);
    assert.deepEqual(fs.readdirSync(paths.attachmentsDir), [rows[0]!.attachment_id + ".jpg"]);
    const saved = checkpoint.loadLatestCheckpoint(rows[0]!.processed_by_execution_id);
    assert.ok(saved);
    assert.doesNotMatch(JSON.stringify(saved), /dataBase64|\/9j\//);
    return rows[0]!.attachment_id;
  });
  const service = f.app.services.attachments;
  const stored = service.read(roleId, attachmentId);
  assert.equal((await sharp(stored.data).metadata()).exif, undefined);
  assert.deepEqual(imagesInTurn, [{ mediaType: "image/jpeg", dataBase64: stored.data.toString("base64") }]);
  assert.ok(!JSON.stringify(requests[0]).includes(attachmentId));
  for (const target of [{ attachmentId }, { fileName: stored.fileName }]) {
    await assert.rejects(service.resolveViewImage(roleId, windowId, target), { code: "ATTACHMENT_NOT_FOUND" });
  }
  for (const size of ["thumb", "full"]) {
    const reply = await api.get(first, size);
    assert.equal(reply.status, 200);
    assert.deepEqual(Object.keys(reply.data).sort(), ["dataBase64", "height", "mediaType", "messageId", "revision", "width"]);
    assert.equal(reply.data.messageId, first.messageId);
    assert.equal(reply.data.revision, first.revision);
    const bytes = Buffer.from(reply.data.dataBase64, "base64");
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.format, "jpeg");
    assert.equal(meta.exif, undefined);
    assert.equal(meta.height, size === "thumb" ? 320 : 820);
    assert.ok(bytes.length <= 650 * 1024);
  }
  await host.restart();
  assert.deepEqual(await upload(), a);
  assert.equal((await api.post(await jpeg("purple"), { submissionId })).data.error.code, "MOBILE_SUBMISSION_CONFLICT");
  assert.equal(requests.length, 1);
  await send("后来呢？");
  await waitFor(4);
  assert.deepEqual(requests[1]!.messages.flatMap(m => m.role === "user" ? m.images ?? [] : []), []);
  assert.equal(withStorage(f, ({ paths }) => fs.readdirSync(paths.attachmentsDir).length), 1);
});

test("格式错误、假 JPEG、体积或像素超限及回滚都不留下文件和消息", async t => {
  const paired = await pairedChat(t, undefined, { allowImages: true });
  const { f } = paired;
  const api = images(paired);
  const data = await jpeg();
  const oversized = Buffer.from(data);
  const marker = oversized.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(marker > 0);
  oversized.writeUInt16BE(16384, marker + 5);
  oversized.writeUInt16BE(16384, marker + 7);
  for (const bad of [Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]), oversized, data.subarray(0, -5), Buffer.concat([data, data]),
    await sharp(data).png().toBuffer()]) {
    assert.equal((await api.post(bad)).status, 400);
  }
  assert.equal((await api.post(data, { dataBase64: data.toString("base64") + "\n" })).status, 400);
  assert.equal((await api.post(Buffer.alloc(620 * 1024 + 1))).status, 413);
  assert.equal((await api.post(data, { attachmentId: randomUUID() })).status, 400);
  const prepared = await prepareMobileImage(data.toString("base64"));
  const progressive = await sharp(data).jpeg({ progressive: true }).toBuffer();
  assert.equal((await prepareMobileImage(progressive.toString("base64"))).width, 820);
  withStorage(f, storage => {
    const db = storage.business.db;
    assert.throws(() => withMobileImage(storage, prepared, stage => db.transaction(() => {
      stage();
      throw new Error("ROLLBACK");
    })()), /ROLLBACK/);
    assert.deepEqual(fs.readdirSync(storage.paths.attachmentsDir), []);
    assert.equal(db.prepare("SELECT count(*) FROM message_attachments").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM messages").pluck().get(), 0);
  });
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
});

test("桌面短信只投影首张图片，图片引用不把原图及附件信息交给模型，旧版本和失效授权不能取图", async t => {
  const paired = await pairedChat(t, createFixture([answer("收到了。"), answer("新的也收到了。")]), { allowImages: true });
  const { f, waitFor, host } = paired;
  const { app, roleId, windowId } = f;
  const api = images(paired);
  const png = await sharp({ create: { width: 730, height: 360, channels: 4, background: "#196f9a" } })
    .withMetadata().png().toBuffer();
  const views = await app.services.attachments.upload(roleId, [
    { fileName: "私人文档.txt", data: Buffer.from("私人正文") },
    { fileName: "内部文件名.png", data: png }, { fileName: "另一张.jpg", data: await jpeg() },
  ]);
  app.conversation.submitMessage(roleId, windowId, {
    channel: "phone", sourcePlatform: "nowadays", content: "桌面照片", submissionId: randomUUID(),
    attachmentIds: views.map(v => v.attachmentId),
  });
  const [desktop] = await waitFor(2);
  assert.ok(desktop);
  assert.deepEqual(desktop.image, { width: 730, height: 360 });
  assert.doesNotMatch(JSON.stringify(desktop), /内部文件名|私人文档|attachmentId|sha256|dataBase64/);
  const reply = await api.get(desktop);
  assert.equal(reply.status, 200);
  const meta = await sharp(Buffer.from(reply.data.dataBase64, "base64")).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 730);
  assert.equal(meta.exif, undefined);
  const binding = host.access.load().device!.binding;
  const grant = binding.grants[0]!;
  assert.ok(grant.kind === "direct");
  const old = { ...binding, grants: [{ ...grant, canImage: false }] };
  await assert.rejects(readMobileImage(app.roleAccess, grant, desktop, "full", () => old),
    { code: "MOBILE_IMAGE_UNAVAILABLE" });
  let current = binding;
  const reading = readMobileImage(app.roleAccess, grant, desktop, "full", () => current);
  current = { ...binding, active: false };
  await assert.rejects(reading, { code: "MOBILE_ACCESS_DENIED" });

  const replyTo = { messageId: desktop.messageId, revision: desktop.revision };
  assert.equal((await api.post(await jpeg("green"), { text: "换成这张？", replyTo })).status, 200);
  const [, , mobile] = await waitFor(4);
  assert.deepEqual(mobile?.replyTo, replyTo);
  const turn = (f.model as ScriptedChatModel).requests[1]!;
  assert.deepEqual(turn.tools, []);
  const last = turn.messages.at(-1);
  assert.ok(last?.role === "user");
  assert.match(last.content, /桌面照片[\s\S]*换成这张/);
  assert.doesNotMatch(JSON.stringify(turn), /私人正文|私人文档|内部文件名|另一张|attachmentId/);
  assert.equal(turn.messages.flatMap(m => m.role === "user" ? m.images ?? [] : []).length, 1);
  assert.equal(last.images?.[0]?.mediaType, "image/jpeg");

  withStorage(f, ({ business: { db } }) => db.prepare("UPDATE messages SET content=? WHERE message_id=?")
    .run("改过的照片", desktop.messageId));
  assert.equal((await api.get(desktop)).status, 404);
  const latest = { ...replyTo, revision: desktop.revision + 1 };
  assert.equal((await api.get(latest)).status, 200);
  withStorage(f, ({ paths }) => {
    const changed = Buffer.from(png);
    changed[20] = changed[20]! ^ 1;
    fs.writeFileSync(path.join(paths.attachmentsDir, views[1]!.attachmentId + ".png"), changed);
  });
  assert.equal((await api.get(latest)).status, 404);
});

test("派发前手机图片绑定失效，模型、工具和正式回复均不产生", async t => {
  let unbind = () => {};
  const f = createFixture([answer("不应发送。")], {
    createTurnEngine(deps, checkpoints) {
      return new AgentGraphRunner({
        ...deps, async prepareModelMessages(messages, options) {
          const prepared = await deps.prepareModelMessages!(messages, options);
          unbind();
          return prepared;
        },
      }, checkpoints);
    },
  });
  const paired = await pairedChat(t, f, { allowImages: true });
  let changed = false;
  unbind = () => withStorage(f, ({ business: { db } }) => {
    changed = db.prepare("UPDATE mobile_submissions SET attachment_id=NULL").run().changes === 1;
  });
  assert.equal((await images(paired).post(await jpeg())).status, 200);
  await f.app.conversation.waitForIdle(f.roleId);
  assert.ok(changed);
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE sender='assistant'").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM model_calls").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM tool_calls").pluck().get(), 0);
  });
});

test("知道编号也不能读取授权前、异平台和现场图片，旧设备仍可读配文但不能收发图片", async t => {
  const f = createFixture([]);
  const { app, roleId, windowId } = f;
  const data = await jpeg();
  const insert = async (content: string, sourcePlatform = "nowadays", channel: "phone" | "scene" = "phone") => {
    const [image] = await app.services.attachments.upload(roleId, [{ data, fileName: "相册.jpg" }]);
    return app.roleAccess.withStore(roleId, ({ business }) => {
      const { message } = business.submitMessage(roleId, windowId, {
        sourcePlatform, channel, content, submissionId: randomUUID(), attachmentIds: [image!.attachmentId],
      });
      const revision = business.db.prepare("SELECT revision FROM mobile_message_versions WHERE message_id=?")
        .pluck().get(message.messageId) as number | undefined;
      return { messageId: message.messageId, revision: revision ?? 1 };
    });
  };
  const previous = await insert("授权前");
  const paired = await pairedChat(t, f, { allowImages: true });
  const api = images(paired);
  const other = await insert("异平台", "qq");
  const scene = await insert("现场", "nowadays", "scene");
  const visible = await insert("图片配文");
  for (const ref of [previous, other, scene]) {
    assert.equal((await api.get(ref)).status, 404);
    assert.equal((await api.get(ref, "thumb")).status, 404);
  }
  assert.equal((await api.get(visible)).status, 200);
  const saved = paired.host.access.load();
  const grant = saved.device!.binding.grants[0]!;
  assert.ok(grant.kind === "direct" && grant.canImage);
  delete grant.canImage;
  paired.host.access.save(saved);
  await paired.host.restart();
  const { data: page } = await paired.get();
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].text, "图片配文");
  assert.equal(page.messages[0].image, undefined);
  assert.equal((await api.get(visible)).status, 403);
  assert.equal((await api.post(data)).status, 403);
});
