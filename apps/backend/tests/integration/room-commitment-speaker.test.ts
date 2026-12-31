import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { answer } from "../fixtures/paired-chat.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

test("批准回流的同伴应允保留群内发言归属，不泄露身份或给另一席新增权限", async t => {
  const promise = "我答应把新鲜的榛子带到义卖会。";
  const f = createRoomFixture(new ScriptedChatModel([answer(promise)]));
  const { app, roleId, secondId, windowId } = f;
  const { rooms } = app.services;
  const { roomId } = rooms.create("周日集市", [roleId, secondId], null, "isolated", { channel: "phone" });
  app.roleAccess.withStore(roleId, ({ business }) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const host = await loopbackHost(f);
  t.after(() => host.close());
  assert.ok((await host.open()).running);
  const phone = testPhone(host, host.mobile.issue([roleId, secondId], false, true,
    [{ roomId, canSend: true, canContinue: true, canNominate: true }]).uri);
  const deviceId = await phone.approve();
  const grants = host.store.load().device!.binding.grants;
  const group = grants.find(g => g.kind === "group")!;
  const admin = grants.find(g => g.kind === "direct" && g.peer.roleId === roleId)!;
  const other = grants.find(g => g.kind === "direct" && g.peer.roleId === secondId)!;
  const scope = { deviceId, chatId: admin.chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0 };
  host.mobile.manageCognition("update-cognition", { ...scope, enabled: true, sources: ["mobileRoom"] });
  const sent = await phone.signed(deviceId, "POST", "/mobile/v1/chats/" + group.chatId + "/messages", {
    scopeVersion: 2, roomVersion: 0, submissionId: randomUUID(), text: "@晓枫 摊位上摆些什么？",
    mentions: [group.seats.find(s => s.roleId === secondId)!.memberId],
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const room = rooms.mobileStore(roomId);
  for (let i = 0; i < 240 && (room.latest()?.kind !== "role" || rooms.isRunning(secondId)); i++) await delay(20);
  const reply = room.latest()!;
  assert.equal(reply.speakerRoleId, secondId);
  assert.equal(reply.content, promise);
  const approve = { ...scope, expectedPolicyVersion: 1, expectedScopeVersion: 2,
    roomChatId: group.chatId, turnId: reply.turnId, revision: reply.revision };
  const view = () => app.roleAccess.withStore(roleId, ({ business }) =>
    host.mobile.cognition.prepare(business.db, roleId, windowId, "futureSms", admin.chatId));
  assert.equal(view()?.text, "");
  assert.throws(() => host.mobile.manageCognition("approve-room-memory", { ...approve, chatId: other.chatId }),
    { code: "MOBILE_COGNITION_ADMIN_ONLY" });
  host.mobile.manageCognition("approve-room-memory", approve);
  const result = view()!;
  assert.ok(result.text.includes(JSON.stringify(["群里另一位成员", "commitment", "confirmed", promise])));
  assert.equal(result.items[0]?.speaker, "role");
  assert.ok(!Object.hasOwn(result.items[0]!, "otherMember"));
  for (const marker of [roleId, secondId, "晓枫"]) assert.ok(!result.text.includes(marker));
});
