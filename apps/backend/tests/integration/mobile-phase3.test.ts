import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import { callOwner } from "../../src/storage/core/mobile-live-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ProactiveShareStore } from "../../src/storage/conversation/proactive-share-store.js";
import { TaskReplyRequests } from "../../src/storage/conversation/task-reply-requests.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { OfflineLive, offlineVoiceSettings } from "../fixtures/mobile-live.js";
import { pairedChat } from "../fixtures/paired-chat.js";

test("签名定位与分支只读取公开原件，不确认未读、不交棒、不调用模型，撤回后无旧引用", async t => {
  const model = new ScriptedChatModel([]);
  const f = createRoomFixture(model);
  const rooms = f.app.services.rooms;
  const members = [f.roleId, f.secondId];
  const roomId = rooms.create("公开群", members, null, "isolated", { channel: "phone" }).roomId;
  const host = await loopbackHost(f);
  t.after(() => host.close());
  assert.ok((await host.open()).running);
  const phone = testPhone(host, host.mobile.issue([], false, false, [
    { roomId, canSend: false, canContinue: true, canNominate: false },
  ]).uri);
  const id = await phone.approve();
  const get = async (path: string) => (await phone.signed(id, "GET", "/mobile/v1/" + path)).data;
  const session = await get("session");
  assert.equal(session.features.roomThreads, true);
  const chatId = session.chats[0].chatId, path = "chats/" + chatId + "/";
  const post = (op: string, body: object) =>
    phone.signed(id, "POST", "/mobile/v1/" + path + op, { scopeVersion: 1, ...body });
  const room = rooms.mobileStore(roomId);
  function insert(content: string, fields: Partial<RoomTurn> = {}) {
    const turn: RoomTurn = { turnId: randomUUID(), revision: 1, seq: 0, createdAt: new Date().toISOString(),
      channel: "phone", kind: "role", speakerRoleId: f.roleId, name: "阿澄", content, status: "completed",
      trigger: "director", segments: [], assetId: null, deliveryPending: false, sealed: true, witnesses: members, ...fields };
    room.insert(turn);
    return turn;
  }
  const root = insert("花园散步");
  const parent = { replyToTurnId: root.turnId, replyToRevision: 1 };
  const a = insert("好呀", { ...parent, addressedTo: ["player"], beatFunction: "support" });
  const hidden = insert("私密分支", { ...parent, witnesses: [f.roleId], addressedTo: ["player"] });
  insert("场景分支", { ...parent, channel: "scene" });
  insert("不可见的成员", { ...parent, speakerRoleId: randomUUID() });
  insert("单独可见", { replyToTurnId: hidden.turnId, replyToRevision: 1 });
  insert("换个地方吧", { ...parent, addressedTo: ["player"], inferredAudience: true, beatFunction: "counter" });
  const page = () => get(path + "messages?scopeVersion=1");
  const before = await page();
  assert.equal(before.messages.length, 4);
  assert.equal(before.unread, 4);
  const [first, agree, isolated, disagree] = before.messages;
  const rootRef = { messageId: root.turnId, revision: 1 };
  const request = { topicId: first.topicId, rootRef };
  assert.match(first.topicId, /^[\w-]{43}$/);
  assert.deepEqual(agree.threadRoot, rootRef);
  assert.equal(first.branchCount, 2);
  assert.equal(agree.replyKind, "agree");
  assert.equal(agree.mentionedMe, true);
  assert.equal(disagree.replyKind, "disagree");
  assert.equal(disagree.mentionedMe, false);
  assert.equal(isolated.replyTo, undefined);
  assert.equal(isolated.topicId, undefined);
  const state = room.read();
  const inbox = await get("notice-inbox?scopeVersion=1");
  assert.deepEqual(inbox.notices.filter((x: { kind: string }) => x.kind === "groupMention")
    .map((x: { messageId: string }) => x.messageId), [a.turnId]);
  const thread = await post("thread", request);
  assert.equal(thread.status, 200);
  assert.deepEqual(thread.data.messages, [agree, disagree]);
  const location = await post("locate", rootRef);
  assert.deepEqual(location.data.targetRef, rootRef);
  assert.equal(location.data.cursor, before.cursor);
  assert.doesNotMatch(JSON.stringify([thread.data, location.data, inbox]),
    new RegExp([hidden.turnId, "私密分支", "场景分支", "不可见的成员", "addressedTo", ...members].join("|")));
  assert.equal((await post("thread", { ...request, scopeVersion: 2 })).data.error.code, "MOBILE_SCOPE_CHANGED");
  assert.equal((await post("thread", { ...request, topicId: "wrong" })).status, 409);
  assert.deepEqual(await page(), before);
  assert.deepEqual(room.read(), state);
  const child = { replyToTurnId: a.turnId, replyToRevision: 1 };
  insert("再走一圈", child);
  insert("看看花", child);
  const nested = await post("thread",request);
  assert.equal(nested.data.root.branchCount,4);
  assert.deepEqual(nested.data.messages.slice(-2).map((m: {text:string})=>m.text),["再走一圈","看看花"]);
  room.update({ ...root, deleted: true });
  for (const response of [await post("thread", request), await post("locate", rootRef)]) {
    assert.equal(response.data.error.code, "MOBILE_REFERENCE_CHANGED");
    assert.doesNotMatch(JSON.stringify(response.data), /花园散步/);
  }
  const after = await page();
  assert.deepEqual(after.messages.map((m: {text:string})=>m.text),["好呀","单独可见","换个地方吧","再走一圈","看看花"]);
  for (const message of after.messages) for (const field of ["replyTo","threadRoot","topicId","branchCount","replyKind"])
    assert.equal(field in message,false,field);
  assert.equal(after.messages[0].replyTo, undefined);
  assert.equal(after.messages[0].threadRoot, undefined);
  assert.doesNotMatch(JSON.stringify(after.messages), /花园散步|branchCount|topicId/);
  assert.equal(model.requests.length, 0);
});

test("通知逐条区分单聊、分享与提问，签名定位精确到修订，撤回后索引同步移除", async t => {
  const { f, id, phone, send, get, route, waitFor } = await pairedChat(t);
  await send("收到吗");
  const reply = (await waitFor(2))[1]!;
  const { roleId, windowId } = f;
  const inbox = async () => (await phone.signed(id, "GET", "/mobile/v1/notice-inbox?scopeVersion=1")).data.notices;
  const direct = (await inbox())[0];
  assert.equal(direct.kind, "directReply");
  assert.equal(direct.messageId, reply.messageId);
  assert.equal(direct.revision, reply.revision);
  const anchor = f.app.roleAccess.withStore(roleId, ({ business }) => {
    const { db } = business;
    const { executionId } = business.createExecution({ roleId, triggerType: "autonomous" });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    const store = new ProactiveShareStore(db, roleId);
    const candidateId = randomUUID(), now = new Date().toISOString();
    store.insert({ roleId, executionId, candidateId, sourceEvidenceIds: [], preferredChannel: "phone", content: "未公开",
      topicKey: candidateId, conversationRevision: 0, status: "pending", createdAt: now });
    const message = new ConversationStore(db, roleId).appendProactiveMessage({
      channel: "phone", source: "autonomy_share", content: "一起去散步吗？", executionId, windowId,
    });
    store.resolve(candidateId, "delivered", "DELIVERED", now, message.messageId);
    return { executionId, messageId: message.messageId };
  });
  const notice = async () => (await inbox()).find((n: { messageId: string }) => n.messageId === anchor.messageId);
  assert.equal((await notice()).kind, "proactiveShare");
  f.app.roleAccess.withStore(roleId, ({ business }) => {
    const { taskId } = business.createTask({ roleId, origin: "autonomous", goal: "内部", initiatorExecutionId: anchor.executionId });
    business.linkExecutionTask({ roleId, taskId, executionId: anchor.executionId, relation: "initiates" });
    business.pauseTask({ roleId, taskId, endReason: "等待", waitReason: "AWAITING_USER_INPUT" });
    new TaskReplyRequests(business.db, roleId).register({ taskId, windowId, messageId: anchor.messageId });
  });
  assert.equal((await notice()).kind, "question");
  const before = (await get()).data;
  const locate = (revision: number) => phone.signed(id, "POST", route.replace(/messages$/, "locate"),
    { scopeVersion: 1, messageId: direct.messageId, revision });
  assert.equal((await locate(direct.revision)).data.cursor, before.cursor);
  assert.equal((await locate(direct.revision + 1)).status, 409);
  assert.deepEqual((await get()).data, before);
  f.app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(
    "UPDATE messages SET deleted_at=? WHERE message_id=?").run(new Date().toISOString(), direct.messageId));
  assert.equal((await locate(direct.revision)).data.error.code, "MOBILE_REFERENCE_CHANGED");
  assert.equal((await inbox()).some((n: { noticeId: string }) => n.noticeId === direct.noticeId), false);
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
});

test("挂断零补发，只有选留原件可产生短时余韵，删除、到期和撤权立即生效", async t => {
  let now = Date.now();
  const engine = new OfflineLive(), f = createFixture([]);
  const h = await loopbackHost(f, () => now, engine);
  t.after(() => h.close());
  const calls = h.mobile.calls!;
  calls.settings.configure(offlineVoiceSettings);
  assert.ok((await h.open()).running);
  const phone = testPhone(h, h.mobile.issue([f.roleId], false, true, [], { allowCalls: true }).uri);
  const id = await phone.approve();
  const binding = () => h.store.load().device!.binding;
  const chatId = binding().grants[0]!.chatId;
  const owner = callOwner(binding(), chatId, f.roleId, f.windowId);
  const path = "/mobile/v1/calls";
  const post = (suffix: string, data: object) => phone.signed(id, "POST", path + suffix, { scopeVersion: binding().scopeVersion, ...data });
  const read = async (callId: string) => (await phone.signed(id, "GET", path + "/" + callId + "?scopeVersion=" + binding().scopeVersion)).data;
  async function finish(remember: boolean) {
    const callId = randomUUID();
    const start = await post("", { callId, chatId, offer: "offline-offer", remember, captions: true, consentLimitSeconds: 60 });
    assert.equal(start.status, 200);
    const ended = (await post("/" + callId + "/end", { chatId })).data;
    assert.equal(ended.afterglow, undefined);
    assert.equal(ended.status, "ended");
    return ended;
  }
  const off = await finish(false);
  assert.equal(off.segments, undefined);
  assert.equal(calls.settings.store.noteCount, 0);
  assert.equal(engine.created, 1);
  assert.equal(calls.context(owner), "");
  const save = async (expiresAt?: number) => {
    const ended = await finish(true);
    const args = { segmentIds: [ended.segments[0].id], confirmationMode: "explicit", selectionVersion: 1,
      afterglowKind: "unfinished", expiresAt };
    const memory = (uses: string[]) => post("/" + ended.callId + "/memory", { ...args, uses });
    const denied = await memory(["desktopRp"]);
    assert.equal(denied.status, 403);
    assert.equal(denied.data.error.code, "MOBILE_COGNITION_ADMIN_ONLY");
    const kept = (await memory(["futureSms", "futureLive"])).data;
    assert.equal(kept.afterglow.kind, "unfinished");
    assert.equal(kept.afterglow.sourceKind, "confirmed");
    assert.match(kept.afterglow.sourceRevision, /^[\w-]{43}$/);
    assert.deepEqual(kept.afterglow.allowedUses, ["futureSms", "futureLive"]);
    assert.equal(kept.afterglow.expiresAt, expiresAt ?? now + 1_800_000);
    assert.match(calls.context(owner), /话还没说完/);
    assert.doesNotMatch(calls.context(owner), /好呀/);
    return kept.callId;
  };
  const first = await save(now + 3000);
  now += 3000;
  assert.equal((await read(first)).afterglow, undefined);
  assert.equal(calls.context(owner), "");
  const second = await save();
  await finish(false);
  assert.match(engine.instructions.at(-1)!, /话还没说完/);
  assert.doesNotMatch(engine.instructions.at(-1)!, /好呀/);
  assert.equal((await read(second)).afterglow, undefined);
  assert.doesNotMatch(calls.context(owner), /话还没说完/);
  calls.forget(second);
  assert.equal((await read(second)).afterglow, undefined);
  assert.equal(calls.context(owner), "");
  const third = await save();
  now += 1_800_000;
  assert.equal((await read(third)).afterglow, undefined);
  assert.doesNotMatch(calls.context(owner), /话还没说完/);
  const fourth = await save();
  h.mobile.voiceGrant(id, f.roleId, false);
  h.mobile.voiceGrant(id, f.roleId, true);
  assert.equal((await read(fourth)).afterglow, undefined);
  assert.equal(calls.context(owner), "");
  assert.equal(engine.created, 6);
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
});

for (const mode of ["遗忘","选留到期","余韵到期","撤权","未使用"] as const)
test("连接中的 B 持续核验 A 的选留来源并结算："+mode, async t => {
  let now = Date.now();
  const engine = new OfflineLive(), f = createFixture([]);
  const host = await loopbackHost(f,()=>now,engine);
  t.after(()=>host.close());
  const calls = host.mobile.calls!;
  calls.settings.configure(offlineVoiceSettings);
  assert.ok((await host.open()).running);
  const phone = testPhone(host,host.mobile.issue([f.roleId],false,true,[],{allowCalls:true}).uri);
  const device = await phone.approve(), chatId = host.store.load().device!.binding.grants[0]!.chatId;
  const post = async (op:string,data:object) => {
    const res = await phone.signed(device,"POST","/mobile/v1/calls"+op,{scopeVersion:1,...data});
    assert.equal(res.status,200);
    return res.data;
  };
  const a=randomUUID(), b=randomUUID();
  const dial = (callId:string,remember:boolean) => post("",{callId,chatId,remember,captions:false,
    contextConsent:{useSavedCalls:mode!=="未使用"},offer:"offline-offer",consentLimitSeconds:60});
  await dial(a,true);
  const ended = await post("/"+a+"/end",{chatId});
  await post("/"+a+"/memory",{segmentIds:[ended.segments[0].id],selectionVersion:1,confirmationMode:"explicit",
    uses:["futureLive"],afterglowKind:"unfinished",...(mode==="选留到期" && {expiresAt:now+2000})});
  if (mode==="余韵到期") now+=1_799_000;
  await dial(b,false);
  const beat = () => post("/"+b+"/heartbeat",{media:"connected"});
  assert.equal((await beat()).status,"connected");
  assert.equal(engine.instructions.at(-1)!.includes("话还没说完"),mode!=="未使用");
  assert.equal(engine.instructions.at(-1)!.includes("海边"),mode!=="未使用");
  calls.forget(randomUUID());
  assert.equal(engine.closes,1);
  if (mode==="撤权") host.mobile.voiceGrant(device,f.roleId,false);
  else if (mode==="遗忘" || mode==="未使用") calls.forget(a);
  else { now+=2000; await beat(); }
  if (mode==="未使用") {
    assert.equal((await beat()).status,"connected");
    await post("/"+b+"/end",{chatId});
  }
  assert.equal(engine.closes,2);
  const settled = calls.settings.store.find(b)!;
  assert.equal(settled.status,"ended");
  assert.equal(settled.usageFinal,true);
  assert.equal(settled.usageSeconds,22);
  assert.equal(calls.settings.store.current(),undefined);
  assert.equal(engine.created,2);
});

test("主角色桌面承接需同时许可情绪和选留用途，余韵不写入认知条目，原件或权限失效时阻止派发", async t => {
  let now = Date.now();
  const engine = new OfflineLive(), f = createFixture([]);
  const { roleId, windowId } = f;
  f.app.roleAccess.withStore(roleId, ({ business }) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const host = await loopbackHost(f, () => now, engine);
  t.after(() => host.close());
  const calls = host.mobile.calls!;
  calls.settings.configure(offlineVoiceSettings);
  assert.ok((await host.open()).running);
  const phone = testPhone(host, host.mobile.issue([roleId], false, true, [], { allowCalls: true }).uri);
  const deviceId = await phone.approve(), chatId = host.store.load().device!.binding.grants[0]!.chatId;
  const share = (version: number, emotion: boolean) => host.mobile.manageCognition("update-cognition",
    cognitionActions["update-cognition"].parse({ deviceId, chatId, expectedScopeVersion: version + 1,
      expectedPolicyVersion: version, enabled: true, sources: ["selectedCalls"], destinations: ["desktopRp"],
      categories: emotion ? ["experience", "emotion"] : ["experience"] }));
  const prepare = () => f.app.roleAccess.withStore(roleId, ({ business }) =>
    host.mobile.cognition.prepare(business.db, roleId, windowId, "desktopRp", chatId));
  async function save(scopeVersion: number) {
    const callId = randomUUID();
    const post = (op: string, data: object) => phone.signed(deviceId, "POST", "/mobile/v1/calls" + op, { scopeVersion, ...data });
    const started = await post("", { callId, chatId, offer: "offline-offer", remember: true, captions: false, consentLimitSeconds: 60 });
    assert.equal(started.status, 200);
    engine.events.at(-1)!({ type: "transcript", eventId: "kept", speaker: "user",
      delta: "银杏书签已经买好了。", startMs: 4000, endMs: 4700 });
    const end = await post("/" + callId + "/end", { chatId });
    const receipt = await post("/" + callId + "/memory", { segmentIds: [end.data.segments.at(-1).id],
      selectionVersion: 1, confirmationMode: "explicit", uses: ["desktopRp"], afterglowKind: "relieved" });
    assert.equal(receipt.data.memory, "saved");
    assert.equal(receipt.data.afterglow, undefined);
    assert.equal(calls.context(callOwner(host.store.load().device!.binding, chatId, roleId, windowId)), "");
    return callId;
  }
  share(0, false);
  const allowsTone = async () => (await phone.signed(deviceId, "GET", "/mobile/v1/session")).data.chats[0].rp.callAfterglow;
  assert.equal(await allowsTone(), undefined);
  await save(2);
  assert.match(prepare()!.text, /银杏书签/);
  assert.doesNotMatch(prepare()!.text, /释然/);
  share(1, true);
  assert.equal(await allowsTone(), true);
  const second = await save(3);
  const ready = prepare()!;
  assert.match(ready.text, /释然/);
  assert.doesNotMatch(ready.text, /海边|好呀/);
  assert.doesNotMatch(JSON.stringify(ready.items), /释然|afterglow|relieved/);
  now += 1_800_000;
  assert.throws(ready.check, { code: "MOBILE_COGNITION_CHANGED" });
  assert.doesNotMatch(prepare()!.text, /释然/);
  calls.forget(second);
  assert.equal(prepare()!.text, "");
  await save(3);
  const current = prepare()!;
  assert.match(current.text, /释然/);
  host.mobile.manageCognition("revoke-cognition", { deviceId, chatId, expectedScopeVersion: 3, expectedPolicyVersion: 2 });
  assert.throws(current.check, { code: "MOBILE_COGNITION_CHANGED" });
  assert.equal(prepare(), undefined);
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
});
