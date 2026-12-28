import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { MobileChat, MobileMessage } from "../../src/domain/mobile.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import { ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { answer } from "../fixtures/paired-chat.js";

const allow = (roomId: string, enabled = true) => ({
  roomId, canSend: enabled, canNominate: enabled, canContinue: enabled,
});

async function pairedGroups(t: TestContext, direct = true, readOnly = false) {
  const model = new ScriptedChatModel(Array.from({ length: 10 }, () => answer("听见了。")));
  const f = createRoomFixture(model);
  const { rooms } = f.app.services;
  const host = await loopbackHost(f);
  t.after(() => host.close());
  const ids = [f.roleId, f.secondId];
  const create = () => rooms.create("同名群", ids, null, "isolated", { channel: "phone", premise: "现场秘密不外发" }).roomId;
  const a = create(), b = create();
  assert.ok((await host.open()).running);
  const issue = host.mobile.issue(direct ? [f.roleId] : [], false, direct, [allow(a, !readOnly), allow(b, false)]);
  const phone = testPhone(host, issue.uri);
  const id = await phone.approve();
  const get = (path: string) => phone.signed(id, "GET", "/mobile/v1/" + path);
  const session = (await get("session")).data;
  const groups: MobileChat[] = session.chats.filter((c: MobileChat) => c.kind === "group");
  const [first, second] = [groups[0]!, groups[1]!];
  const path = (c: MobileChat) => "chats/" + c.chatId + "/";
  const page = (c = first, version = 1) => get(path(c) + "messages?scopeVersion=" + version);
  const post = (body: object, op = "messages", c = first) =>
    phone.signed(id, "POST", "/mobile/v1/" + path(c) + op, { scopeVersion: 1, ...body });
  async function until(count: number) {
    for (let i = 0; i < 50; i++) {
      const response = await page();
      assert.equal(response.status, 200, JSON.stringify(response.data.error));
      if (response.data.messages.length >= count) return response.data;
      if (response.data.room.status === "interrupted") throw new Error("MOBILE_ACTOR_INTERRUPTED");
      await delay(50);
    }
    throw new Error("MOBILE_GROUP_TIMEOUT");
  }
  return { f, rooms, host, phone, model, id, a, b, get, post, page, path, first, second, session, until };
}

test("全局搜索与定位只读取授权的群聊正文，不替用户确认已读或继续接话", async t => {
  const { phone, id, first, second, post, page, model, until, session, host, a } = await pairedGroups(t);
  const search = async (query: string, chatId?: string, scopeVersion = 1) =>
    phone.signed(id, "POST", "/mobile/v1/search", { scopeVersion, query, chatId });
  assert.equal((await post({ submissionId: randomUUID(), roomVersion: 0, text: "一起去看海好吗" })).status, 200);
  const before = await until(2);
  assert.deepEqual((await search("现场秘密")).data.results, []);
  assert.deepEqual((await search("看海", second.chatId)).data.results, []);
  assert.deepEqual((await search("看海", session.chats[0].chatId)).data.results, []);
  assert.deepEqual((await search("看海")).data.results, [before.messages[0]]);
  assert.deepEqual((await search("听见", first.chatId)).data.results, [before.messages[1]]);
  const { messageId, revision } = before.messages[1];
  assert.equal((await post({ messageId, revision }, "locate", second)).status, 409);
  const around = await post({ messageId, revision }, "locate");
  assert.deepEqual(around.data.messages, before.messages);
  assert.equal(around.data.room, undefined);
  assert.equal(around.data.unread, 1);
  assert.deepEqual((await page()).data, before);
  assert.equal(model.requests.length, 1);
  host.mobile.removeRoom(id, a);
  assert.equal((await search("看海")).data.error.code, "MOBILE_SCOPE_CHANGED");
  assert.equal((await search("看海", first.chatId, 2)).status, 403);
  assert.deepEqual((await search("看海", undefined, 2)).data.results, []);
});

test("单聊与两个同成员群独立，群引用和提及限定在同群，重试和重新打开电脑不增加调用", async t => {
  const { f, host, model, id, a, b, get, post, page, path, first, second, session, until } = await pairedGroups(t);
  assert.equal(session.chats.length, 3);
  assert.notEqual(first.title, second.title);
  assert.notEqual(first.members[0]?.memberId, second.members[0]?.memberId);
  assert.equal((await get("sync?scopeVersion=1")).data.chats.length, 3);
  assert.deepEqual((await get(path(first) + "members?scopeVersion=1")).data.members, first.members);
  const direct = session.chats[0];
  const body = { text: "@阿澄 还醒着吗", mentions: [first.members[0]!.memberId], submissionId: randomUUID(), roomVersion: 0 };
  assert.equal((await post({ ...body, mentions: [second.members[0]!.memberId] })).status, 403);
  assert.equal((await post(body, "messages", second)).status, 403);
  assert.equal((await post({ ...body, text: "未提及任何人" })).status, 400);
  const accepted = await post(body);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const firstPage = await until(2);
  assert.deepEqual(await post(body), accepted);
  assert.equal((await post({ ...body, text: "改内容" })).data.error.code, "MOBILE_SUBMISSION_CONFLICT");
  const [sent, reply] = firstPage.messages as [MobileMessage, MobileMessage];
  assert.equal(sent.messageId, accepted.data.messageId);
  assert.equal(reply.senderName, "阿澄");
  assert.equal(reply.text, "听见了。");
  assert.equal(firstPage.unread, 1);
  assert.equal(firstPage.room.status, "awaiting");
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0]!.tools?.length ?? 0, 0);
  assert.doesNotMatch(JSON.stringify(model.requests[0]), /现场秘密不外发|PRIVATE_TEST/);
  assert.doesNotMatch(JSON.stringify(firstPage), new RegExp([f.roleId, f.secondId, a, b, "mobileWitnesses", "beforeLedger"].join("|")));
  assert.deepEqual((await page(second)).data.messages, []);
  assert.deepEqual((await page(direct)).data.messages, []);
  const lookup = path(first) + "submissions/" + body.submissionId + "?scopeVersion=1";
  assert.deepEqual((await get(lookup)).data.receipt, accepted.data);
  assert.equal((await get(lookup.replace(first.chatId, second.chatId))).data.found, false);
  const ref = { messageId: reply.messageId, revision: reply.revision };
  const again = { roomVersion: firstPage.room.version, submissionId: randomUUID(), text: "好呀", replyTo: ref };
  assert.equal((await post({ ...again, replyTo: { ...ref, revision: 9 } })).status, 409);
  const later = await post(again);
  assert.equal(later.status, 200, JSON.stringify(later.data));
  const secondPage = await until(4);
  assert.deepEqual(secondPage.messages[2].replyTo, ref);
  assert.equal(model.requests.length, 2);
  await host.reopenDatabase();
  assert.deepEqual((await get(lookup)).data.receipt, accepted.data);
  assert.deepEqual(await post(again), later);
  assert.equal(model.requests.length, 2);
  const partial = host.mobile.removeRole(id, f.roleId);
  assert.equal(partial.device!.roomGrants.length, 2);
  assert.equal((await page()).status, 409);
  assert.equal((await page(first, 2)).data.messages.length, 4);
  host.mobile.removeRoom(id, a);
  assert.equal((await page(first, 3)).status, 403);
  assert.equal((await page(second, 3)).status, 200);
  const added = host.mobile.addRoom(id, allow(a), true);
  assert.equal(added.device?.roomGrants.length, 2);
  const next = (await get("session")).data.chats[1];
  assert.notEqual(first.chatId, next.chatId);
  assert.deepEqual((await page(next, 4)).data.messages, []);
});

test("群提及只标记本群公开且未读的对我发言，不猜测正文或暴露受话人名单", async t => {
  const { rooms, f, a, b, first, second, get, page, post, model } = await pairedGroups(t, false, true);
  const insert = (room: string, target: string, channel: "phone" | "scene" = "phone") => {
    const row: RoomTurn = { turnId: randomUUID(), revision: 1, seq: 0, createdAt: new Date().toISOString(),
      channel, kind: "role", speakerRoleId: f.roleId, name: "阿澄", content: target === "player" ? "你要一起去吗" : "@我 只是正文",
      status: "completed", trigger: "director", segments: [], assetId: null, deliveryPending: false,
      sealed: true, addressedTo: [target], witnesses: [f.roleId, f.secondId] };
    rooms.mobileStore(room).insert(row);
    return row;
  };
  const directed = insert(a, "player");
  insert(a, f.secondId);
  insert(b, f.secondId);
  insert(b, "player", "scene");
  insert(b, f.secondId);
  const summaries = async () => (await get("sync?scopeVersion=1")).data.chats;
  const before = await summaries();
  const left = before.find((s: MobileChat) => s.chatId === first.chatId);
  const right = before.find((s: MobileChat) => s.chatId === second.chatId);
  assert.equal(left.unread, 2);
  assert.equal(right.unread, 2);
  assert.equal(left.mentioned, true);
  assert.equal(Boolean(right.mentioned), false);
  const history = (await page()).data;
  assert.equal(history.mentioned, true);
  assert.equal(Boolean((await page(second)).data.mentioned), false);
  assert.doesNotMatch(JSON.stringify([before, history]), /"addressedTo"|"player"/);
  const read = { messageId: directed.turnId, revision: directed.revision, cursor: history.cursor };
  assert.deepEqual((await post(read, "read")).data, { ok: true, unread: 1 });
  const after = (await summaries()).find((s: MobileChat) => s.chatId === first.chatId);
  assert.equal(after.cursor, history.cursor);
  assert.equal(after.unread, 1);
  assert.equal(Boolean(after.mentioned), false);
  assert.equal(Boolean((await page()).data.mentioned), false);
  assert.equal(model.requests.length, 0);
});

test("群内已读、查回执、翻看和重连不自动接话，明确的末段交棒只推进一次", async t => {
  const { model, host, post, page, get, until, rooms, a } = await pairedGroups(t, false);
  const sent = await post({ submissionId: randomUUID(), roomVersion: 0, text: "大家晚上好" });
  assert.equal(sent.status, 200);
  const data = await until(2);
  const { presentation, version } = data.room;
  assert.ok(presentation);
  const read = { messageId: presentation.messageId, revision: presentation.revision, cursor: data.cursor };
  const desktopUnread = () => {
    const item = rooms.summaries().find(r => r.roomId === a)!;
    return "summary" in item && item.summary.unread;
  };
  assert.equal(desktopUnread(), true);
  assert.deepEqual((await post(read, "read")).data, { ok: true, unread: 0 });
  assert.equal(desktopUnread(), false);
  assert.equal((await page()).data.room.status, "awaiting");
  await page();
  await host.restart();
  await get("session");
  await page();
  assert.equal(model.requests.length, 1);
  assert.equal((await post({ ...presentation, roomVersion: version, segmentId: "别的末段" }, "present")).status, 409);
  const ack = { ...presentation, roomVersion: version };
  const result = await post(ack, "present");
  assert.equal(result.data.advanced, true, JSON.stringify(result.data));
  assert.equal((await post(ack, "present")).data.advanced, false);
  rooms.presented(a, presentation.messageId, presentation.revision, presentation.segmentId);
  await delay(180);
  assert.ok(model.requests.length <= 2);
  assert.equal((await post({ roomVersion: version, expected: data.room.expected, submissionId: randomUUID() }, "continue")).status, 409);
});

test("点名和自由接话不代发文字，不能把另一群当作本群的点名对象或引用来源", async t => {
  const { first, second, rooms, a, b, model, id, get, host, post, page, until } = await pairedGroups(t, false);
  const start = { submissionId: randomUUID(), roomVersion: 0, expected: null, memberId: first.members[1]!.memberId };
  assert.equal((await post({ ...start, memberId: second.members[1]!.memberId }, "nominate")).status, 403);
  assert.equal((await post({ ...start, text: "草稿不应被发出" }, "nominate")).status, 400);
  const result = await post(start, "nominate");
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.deepEqual(result.data, { operation: "nominate", status: "accepted", submissionId: start.submissionId, chatId: first.chatId });
  const data = await until(1);
  assert.deepEqual(await post(start, "nominate"), result);
  assert.equal(data.messages[0].senderName, "晓枫");
  assert.equal(model.requests.length, 1);
  assert.equal((await post({ ...start, submissionId: randomUUID() }, "nominate")).status, 409);
  const { messageId, revision, segmentId } = data.room.presentation;
  rooms.presented(a, messageId, revision, segmentId);
  await delay(140);
  const updated = (await page()).data;
  assert.equal(updated.unread, updated.messages.length - 1);
  assert.ok(updated.messages.every((m: MobileMessage) => m.sender === "role"));
  host.mobile.removeRoom(id, b);
  host.mobile.addRoom(id, allow(b), false);
  const secondGroup = (await get("session")).data.chats[1];
  const invalid = await post({ submissionId: randomUUID(), scopeVersion: 3, roomVersion: 0,
    text: "不能跨群引用", replyTo: { messageId, revision } }, "messages", secondGroup);
  assert.equal(invalid.data.error.code, "MOBILE_REFERENCE_CHANGED");
  const advance = { submissionId: randomUUID(), scopeVersion: 3, roomVersion: 0, expected: null };
  const receipt = await post(advance, "continue", secondGroup);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data.operation, "continue");
  assert.deepEqual(await post(advance, "continue", secondGroup), receipt);
  await delay(180);
  assert.equal(rooms.mobileStore(b).recent().length, 1);
  assert.equal(rooms.mobileStore(b).recent()[0]!.kind, "role");
});

test("只允许点名时可以依次指定两人，不需要自由推进或发送文字的权限", async t => {
  const { id, a, host, get, post, page, rooms, model } = await pairedGroups(t, false);
  host.mobile.removeRoom(id, a);
  host.mobile.addRoom(id, { ...allow(a, false), canNominate: true }, false);
  const chat = (await get("session")).data.chats[1] as MobileChat;
  const command = (member: number, roomVersion: number, expected: unknown) =>
    post({ submissionId: randomUUID(), scopeVersion: 3, roomVersion, expected, memberId: chat.members[member]!.memberId }, "nominate", chat);
  const wait = async (count: number) => {
    for (let i = 0; i < 40; i++) {
      const data = (await page(chat, 3)).data;
      if (data.messages.length === count) return data;
      await delay(40);
    }
    throw new Error("MOBILE_NOMINATION_TIMEOUT");
  };
  assert.equal((await command(0, 0, null)).status, 200);
  const first = await wait(1);
  assert.equal(first.room.status, "idle");
  const expected = first.room.expected;
  assert.equal((await post({ submissionId: randomUUID(), scopeVersion: 3, roomVersion: first.room.version,
    expected }, "continue", chat)).status, 403);
  assert.equal((await command(1, first.room.version, expected)).status, 200);
  const second = await wait(2);
  assert.deepEqual(second.messages.map((m: MobileMessage) => m.senderName), ["阿澄", "晓枫"]);
  assert.equal(model.requests.length, 2);
  assert.equal(rooms.mobileStore(a).recent().some(m => m.kind === "user"), false);
});

test("配对或使用期间桌面变更手机席位，原审批及旧群版本不能扩大授权范围", async t => {
  const f = createRoomFixture();
  const host = await loopbackHost(f);
  t.after(() => host.close());
  const rooms = f.app.services.rooms;
  const { roomId } = rooms.create("一起看雨", [f.roleId, f.secondId]);
  await host.open();
  const phone = testPhone(host, host.mobile.issue([], false, false, [allow(roomId)]).uri);
  const request = await phone.pair();
  rooms.presence(roomId, randomUUID(), f.secondId, false, "phone");
  assert.throws(() => host.mobile.decide(request.data.requestId, true), { code: "MOBILE_ROOM_CHANGED" });
  host.mobile.cancel();
  const fresh = testPhone(host, host.mobile.issue([], false, false, [allow(roomId)]).uri);
  const device = await fresh.approve();
  const before = (await fresh.signed(device, "GET", "/mobile/v1/session")).data;
  assert.equal(before.chats[0].members.length, 1);
  rooms.presence(roomId, randomUUID(), f.secondId, true, "phone");
  const stale = await fresh.signed(device, "GET", "/mobile/v1/sync?scopeVersion=1");
  assert.equal(stale.data.error.code, "MOBILE_SCOPE_CHANGED");
  const after = (await fresh.signed(device, "GET", "/mobile/v1/session")).data;
  assert.equal(after.scopeVersion, 2);
  assert.equal(after.chats[0].members.length, 2);
  assert.equal(after.chats[0].members[0].memberId, before.chats[0].members[0].memberId);
});

test("现场生成中预点名手机成员，当前说话人、旧绑定状态和未提交的文字均不外发", async t => {
  const { f, rooms, a, page, get, host, first } = await pairedGroups(t, false);
  const store = rooms.mobileStore(a);
  const turn: RoomTurn = { channel: "scene", content: "只给现场看的生成流", seq: 0, turnId: randomUUID(),
    revision: 1, createdAt: new Date().toISOString(), kind: "role", speakerRoleId: f.roleId, status: "generating",
    trigger: "director", name: "阿澄", segments: [], assetId: null, sealed: false, deliveryPending: false,
    witnesses: [f.roleId, f.secondId] };
  store.insert(turn);
  const state = store.read();
  store.save({ ...state, channel: "scene", pendingChannel: "phone", pending: f.secondId });
  const summary = async () => (await get("sync?scopeVersion=1")).data.chats[0];
  assert.deepEqual((await summary()).room, { version: state.version, status: "busy", expected: null });
  assert.doesNotMatch(JSON.stringify((await page()).data), /只给现场看的生成流|阿澄|晓枫/);
  const old = { hostId: "old", deviceId: "old", roomId: a, chatId: first.chatId,
    scopeVersion: 1, fromSequence: 1, action: "send" as const };
  store.save({ ...state, channel: "phone" });
  store.update({ ...turn, mobile: old, mobileWitnesses: turn.witnesses, channel: "phone", status: "interrupted" });
  assert.equal((await summary()).room.status, "idle");
  const binding = host.store.load().device!.binding;
  const grant = binding.grants[0]!;
  if (grant.kind !== "group") throw new Error("MOBILE_TEST_GROUP");
  const { roomHistory } = await import("../../src/application/mobile/mobile-room-history.js");
  assert.throws(() => store.db.transaction(() => {
    store.update({ ...turn, channel: "phone", status: "completed", content: "不应读到" });
    assert.equal(roomHistory(store, binding, grant).entries.length, 1);
    throw new Error("MOBILE_TEST_ROLLBACK");
  })(), /MOBILE_TEST_ROLLBACK/);
  assert.equal(roomHistory(store, binding, grant).entries.length, 0);
});

test("纯群只读没有成员私信权限，跨渠道引用和带私密原稿的异常行不会进入手机", async t => {
  const { rooms, id, a, host, f, page, get, post, session, model } = await pairedGroups(t, false, true);
  assert.equal(session.chats.length, 2);
  assert.equal(session.chats[0].canSend, false);
  assert.equal((await post({ text: "只读禁止发送", submissionId: randomUUID(), roomVersion: 0 })).status, 403);
  const db = rooms.mobileStore(a);
  const insert = (channel: "scene" | "phone", content: string, original?: string) => {
    const turn: RoomTurn = { channel, content, seq: 0, turnId: randomUUID(), revision: 1, createdAt: new Date().toISOString(),
      kind: "user", speakerRoleId: null, status: "completed", trigger: "user", name: "我", segments: [], assetId: null,
      sealed: true, witnesses: [f.roleId, f.secondId], deliveryPending: false };
    db.insert(turn, original);
    return turn;
  };
  const scene = insert("scene", "现场不外发");
  insert("phone", "异常混合行", "原稿不外发");
  const visible = insert("phone", "公开群聊");
  db.update({ ...visible, replyToTurnId: scene.turnId, replyToRevision: 1 });
  const value = (await page()).data;
  assert.equal(value.messages.length, 1);
  assert.equal(value.messages[0].text, "公开群聊");
  assert.equal(value.messages[0].replyTo, undefined);
  assert.doesNotMatch(JSON.stringify((await get("sync?scopeVersion=1")).data), /现场不外发|异常混合行|原稿不外发/);
  assert.equal(model.requests.length, 0);
  host.mobile.addRole(id, f.roleId, false);
  assert.equal((await get("session")).data.chats.length, 3);
});

test("群聊逐项修改权限，保留其他群与成员，检查版本和历史边界", async t => {
  const { host, id, a, first, second, get, page } = await pairedGroups(t, false, true);
  const change = { ...allow(a, false), canSend: true, deviceId: id, expectedScopeVersion: 1, includeHistory: false };
  const updated = host.mobile.updateRoom(change);
  assert.equal(updated.device?.scopeVersion, 2);
  assert.equal(updated.device?.roomGrants[0]?.canSend, true);
  assert.equal(updated.device?.roomGrants[0]?.canNominate, false);
  assert.equal(updated.device?.roomGrants[0]?.canContinue, false);
  assert.equal((await page()).status, 409);
  assert.equal((await page(first, 2)).status, 200);
  assert.throws(() => host.mobile.updateRoom(change), { code: "MOBILE_SCOPE_CHANGED" });
  const saved = host.mobile.updateRoom({ ...change, expectedScopeVersion: 2, includeHistory: true });
  assert.equal(saved.device?.scopeVersion, 3);
  assert.equal((await page(first, 3)).status, 403);
  assert.equal((await page(second, 3)).status, 200);
  const chats = (await get("session")).data.chats;
  assert.notEqual(chats[0].chatId, first.chatId);
  assert.equal(chats[0].title, first.title);
  assert.deepEqual(chats[1], second);
});
