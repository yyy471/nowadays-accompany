import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { mobileConcernCheck } from "../../src/application/conversation/mobile-contact-projection.js";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ConcernSignalStore } from "../../src/storage/memory/concern-signal-store.js";
import { directSources } from "../../src/storage/role/mobile-history.js";
import { createDaytimeFixture, createFixture } from "../fixtures/conversation-fixture.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { OfflineLive, offlineVoiceSettings } from "../fixtures/mobile-live.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

test("独处收尾失败，手机仍能读到正式送达的主窗短信，失去原件或凭证则隐藏", async t => {
  let now = Date.parse("2032-09-14T10:24:00Z");
  const content = "缝纫机的脚踏板修好了，试跑时连线都没跳。";
  const f = createFixture([
    [{ type: "tool_call", callId: randomUUID(), name: "autonomy_share", arguments: { content } },
      { type: "completed", stopReason: "tool_calls" }],
    () => { throw new Error("OFFLINE_EPILOGUE_FAILED"); },
  ], { now: () => new Date(now), timeZone: "UTC" });
  const { app, roleId, windowId } = f;
  const { host, get } = await pairedChat(t, f);
  const grant = host.store.load().device!.binding.grants[0]!;
  assert.ok(grant.kind === "direct");
  app.services.autonomy.scheduleWake(roleId, {
    wakeAt: new Date(now + 180_000).toISOString(), intent: "检查老裁缝铺修理台上的机器",
  });
  now += 181_000;
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  const id = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const row = db.prepare(`SELECT c.delivered_message_id id, e.status FROM proactive_share_candidates c
      JOIN executions e USING(execution_id) WHERE c.status='delivered' AND c.delivery_channel='phone'`).get() as
      { id: string; status: string };
    assert.equal(row.status, "failed");
    return row.id;
  });
  assert.equal(app.services.messages.get(roleId, windowId, id).message.content, content);
  const page = (await get()).data;
  assert.equal(page.unread, 1);
  assert.deepEqual(page.messages.map((m: { messageId: string; text: string; invite: string }) =>
    [m.messageId, m.text, m.invite]), [[id, content, "share"]]);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const visible = () => directSources(db, grant).some(s => s.messageId === id && s.origin?.kind === "proactive");
    assert.equal(visible(), true);
    assert.deepEqual(directSources(db, { ...grant, fromOrdinal: Number.MAX_SAFE_INTEGER }), []);
    for (const mutation of [
      "UPDATE messages SET status='interrupted' WHERE message_id=?",
      "UPDATE messages SET deleted_at=updated_at WHERE message_id=?",
      "UPDATE proactive_share_candidates SET status='cancelled' WHERE delivered_message_id=?",
      "UPDATE proactive_share_candidates SET delivery_channel='scene' WHERE delivered_message_id=?",
      "UPDATE experience_references SET status='revoked' WHERE source_id=?",
      "DELETE FROM execution_stream_events WHERE event_type='message_completed' AND json_extract(payload_json,'$.replyMessageId')=?",
    ]) {
      db.exec("SAVEPOINT mutate");
      try {
        assert.equal(db.prepare(mutation).run(id).changes, 1);
        assert.equal(visible(), false, mutation);
      } finally { db.exec("ROLLBACK TO mutate; RELEASE mutate"); }
    }
  });
});

test("按条校验分享，同批未投递内容不能借用回执，原依据撤销后衍生短信同步消失", async t => {
  const f = createDaytimeFixture([]);
  const { app, roleId, windowId } = f;
  const { get } = await pairedChat(t, f);
  const executionId = app.roleAccess.withStore(roleId, ({ business }) =>
    business.createExecution({ roleId, triggerType: "autonomous" }).executionId);
  const first = app.services.autonomy.shareMessage(roleId, { executionId, content: "北坡的风筝挂到榆树上了。" });
  assert.equal(first.status, "delivered");
  const evidence = app.roleAccess.withStore(roleId, ({ business: { db } }) => db.prepare(
    "SELECT evidence_id FROM experience_references WHERE source_id=?").pluck().get(first.messageId) as string);
  const second = app.services.autonomy.shareMessage(roleId, { executionId, sourceEvidenceIds: [evidence],
    content: "管理员借了根长杆，线绕在第二个树杈上。" });
  assert.equal(second.status, "delivered");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    new ConversationStore(db, roleId).appendProactiveMessage({ source: "autonomy_share", executionId, windowId,
      channel: "phone", content: "只有完成事件，没提交候选。" });
    db.prepare("UPDATE executions SET status='failed' WHERE execution_id=?").run(executionId);
  });
  const page = (await get()).data;
  assert.deepEqual(page.messages.map((m: { messageId: string }) => m.messageId), [first.messageId, second.messageId]);
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    db.prepare("UPDATE experience_references SET status='revoked' WHERE evidence_id=?").run(evidence));
  assert.deepEqual((await get()).data.messages, []);
});

test("同一通电话两次改口，牵挂只参考最后选留的本人说法，桌面仍按原话顺序回看", async t => {
  const f = createFixture([]);
  const { app, roleId, windowId } = f;
  const engine = new OfflineLive();
  engine.automatic = false;
  const h = await loopbackHost(f, Date.now, engine);
  t.after(() => h.close());
  h.mobile.calls!.settings.configure(offlineVoiceSettings);
  assert.ok((await h.open()).running);
  const phone = testPhone(h, h.mobile.issue([roleId], false, true, [], { allowCalls: true }).uri);
  const deviceId = await phone.approve();
  const chatId = h.store.load().device!.binding.grants[0]!.chatId;
  const uses = ["desktopRp", "concernTracking"];
  const command = cognitionActions["update-cognition"].parse({ deviceId, chatId, expectedScopeVersion: 1,
    expectedPolicyVersion: 0, enabled: true, sources: ["selectedCalls"], destinations: uses, categories: ["experience"] });
  const approve = () => h.mobile.manageCognition("update-cognition", command);
  assert.throws(approve, { code: "MOBILE_COGNITION_ADMIN_ONLY", status: 403 });
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(h.mobile.cognition.prepare(db, roleId, windowId, "concernTracking"), undefined);
    db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId);
  });
  approve();
  const callId = randomUUID();
  const post = (suffix: string, data: object) =>
    phone.signed(deviceId, "POST", "/mobile/v1/calls" + suffix, { scopeVersion: 2, ...data });
  assert.equal((await post("", { callId, chatId, offer: "offline", remember: true, captions: true,
    consentLimitSeconds: 60 })).status, 200);
  const lines = ["我在车上退烧了。", "我到站又发烧了。", "我这会儿胃疼。", "我的胃疼好了。",
    "我现在又胃疼了。", "我这会儿已经退烧了。"];
  // 故意让转写回调乱序。末两条分别属于角色和未选留原话。
  for (const index of [3, 0, 1, 4, 2, 5]) engine.events.at(-1)!({ type: "transcript", eventId: randomUUID(),
    speaker: index === 4 ? "role" : "user", delta: lines[index]!, startMs: index * 2000, endMs: index * 2000 + 500 });
  const ended = (await post("/" + callId + "/end", { chatId })).data;
  const segmentIds = ended.segments.slice(0, -1).map((s: { id: string }) => s.id);
  const saved = await post("/" + callId + "/memory", { segmentIds, selectionVersion: 1, uses });
  assert.equal(saved.data.memory, "saved");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const auth = h.mobile.cognition;
    const desktop = auth.prepare(db, roleId, windowId, "desktopRp")!;
    const tracking = auth.prepare(db, roleId, windowId, "concernTracking")!;
    assert.deepEqual(desktop.items.map(item => item.summary), lines.slice(0, -1));
    assert.doesNotMatch(JSON.stringify([tracking.items, tracking.text, desktop.items, desktop.text]), /observedAt|registered|segmentId/);
    assert.deepEqual(tracking.concernReplies(-Infinity, Date.now()), lines.slice(0, 4).reverse());
    const check = mobileConcernCheck(db, roleId, windowId, "xiacheng", Date.now(), auth);
    assert.equal(check("发烧"), false);
    assert.equal(check("胃疼"), true);
    assert.equal(check("胃疼", new Date(Date.now() + 1).toISOString()), false);
    h.mobile.calls!.forget(callId);
    assert.deepEqual(auth.prepare(db, roleId, windowId, "concernTracking")?.items, []);
  });
});

test("通话期间的桌面近况只由之后的选留原话回应，迟到、超前和超用量转写不冒充新答复", async t => {
  const start = Date.now();
  let now = start;
  const f = createFixture([answer("先坐稳，我听着。")], { now: () => new Date(now), timeZone: "UTC" });
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const engine = new OfflineLive();
  engine.automatic = false;
  engine.usage = 7;
  const h = await loopbackHost(f, () => now, engine);
  t.after(() => h.close());
  h.mobile.calls!.settings.configure(offlineVoiceSettings);
  assert.ok((await h.open()).running);
  const phone = testPhone(h, h.mobile.issue([roleId], false, true, [], { allowCalls: true }).uri);
  const deviceId = await phone.approve();
  const chatId = h.store.load().device!.binding.grants[0]!.chatId;
  const uses = ["concernTracking", "desktopRp"];
  h.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId, chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0, enabled: true,
    sources: ["selectedCalls"], destinations: uses, categories: ["experience"],
  }));
  const callId = randomUUID();
  const post = (suffix: string, data: object) =>
    phone.signed(deviceId, "POST", "/mobile/v1/calls" + suffix, { scopeVersion: 2, ...data });
  assert.equal((await post("", { callId, chatId, offer: "offline", remember: true, captions: true,
    consentLimitSeconds: 60 })).status, 200);
  const speak = (startMs: number, delta: string, speaker: "user" | "role" = "user") =>
    engine.events[0]!({ type: "transcript", speaker, delta, eventId: randomUUID(), startMs, endMs: startMs + 300 });
  now = start + 2500;
  speak(1100, "船开了。", "role");
  app.conversation.submitMessage(roleId, windowId, { content: "我在渡轮上有点不舒服。",
    channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
  await app.conversation.waitForQuiescent(roleId);
  const signal = app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    new ConcernSignalStore(db, roleId).next(new Date(now).toISOString(), windowId));
  assert.equal(signal?.topicKey, "身体不适");
  now = start + 3500;
  speak(300, "我的复诊结束了。");
  speak(6200, "我的比赛结束了。");
  now = start + 5000;
  speak(3800, "我已经舒服");
  speak(4300, "多了。");
  now = start + 8600;
  speak(7900, "我的出差取消了。");
  const ended = (await post("/" + callId + "/end", { chatId })).data;
  const segmentIds = ended.segments.map((s: { id: string }) => s.id);
  assert.equal(segmentIds.length, 5);
  const select = (fields: object) => post("/" + callId + "/memory", { segmentIds, uses, ...fields });
  assert.equal((await select({ spokenAt: now })).status, 400);
  assert.equal((await select({})).data.memory, "saved");
  await h.restart();
  const saved = h.mobile.calls!.notes().notes[0]!.segments;
  assert.deepEqual(saved, ended.segments);
  for (const line of saved) assert.deepEqual(Object.keys(line).sort(), ["id", "speaker", "text"]);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const auth = h.mobile.cognition;
    const tracking = auth.prepare(db, roleId, windowId, "concernTracking")!;
    const desktop = auth.prepare(db, roleId, windowId, "desktopRp")!;
    assert.deepEqual(tracking.concernReplies(Date.parse(signal.observedAt), now), ["我已经舒服多了。"]);
    assert.deepEqual(tracking.concernReplies(start + 3800, now), []);
    assert.equal(mobileConcernCheck(db, roleId, windowId, "xiacheng", now, auth)(signal.topicKey, signal.observedAt), true);
    assert.deepEqual(tracking.items.map(i => i.itemId).reverse(), desktop.items.map(i => i.itemId));
    assert.doesNotMatch(JSON.stringify([tracking.items, tracking.text, desktop.items, desktop.text]), /spokenAt|observedAt|startMs|endMs/);
  });
});

test("末段超过计量时，同通改口仍优先，但不能借用前一段的时间回应通话中的新近况", async t => {
  const start = Date.now();
  let now = start;
  const f = createFixture([]);
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const engine = new OfflineLive();
  engine.automatic = false;
  engine.usage = 5;
  const h = await loopbackHost(f, () => now, engine);
  t.after(() => h.close());
  h.mobile.calls!.settings.configure(offlineVoiceSettings);
  assert.ok((await h.open()).running);
  const phone = testPhone(h, h.mobile.issue([roleId], false, true, [], { allowCalls: true }).uri);
  const deviceId = await phone.approve();
  const chatId = h.store.load().device!.binding.grants[0]!.chatId;
  const uses = ["concernTracking"];
  h.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId, chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0, enabled: true,
    sources: ["selectedCalls"], destinations: uses, categories: ["experience"],
  }));
  const callId = randomUUID();
  const post = (suffix: string, data: object) =>
    phone.signed(deviceId, "POST", "/mobile/v1/calls" + suffix, { scopeVersion: 2, ...data });
  assert.equal((await post("", { callId, chatId, offer: "offline", remember: true, captions: false,
    consentLimitSeconds: 60 })).status, 200);
  const first = "赭石颜料补好了。", last = "赭石颜料又用完了。";
  const speak = (startMs: number, delta: string, speaker: "user" | "role") =>
    engine.events[0]!({ type: "transcript", speaker, delta, eventId: randomUUID(), startMs, endMs: startMs + 350 });
  now = start + 3100;
  speak(1500, first, "user");
  speak(2400, "我去洗画笔。", "role");
  now = start + 7200;
  speak(6500, last, "user");
  const ended = (await post("/" + callId + "/end", { chatId })).data;
  const segmentIds = ended.segments.map((s: { id: string }) => s.id);
  assert.equal((await post("/" + callId + "/memory", { segmentIds, uses })).data.memory, "saved");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const auth = h.mobile.cognition;
    const tracking = auth.prepare(db, roleId, windowId, "concernTracking")!;
    const check = mobileConcernCheck(db, roleId, windowId, "xiacheng", now, auth);
    assert.deepEqual(tracking.concernReplies(start - 1, now), [last, first]);
    assert.equal(check("赭石颜料", new Date(start - 1).toISOString()), false);
    assert.deepEqual(tracking.concernReplies(start + 500, now), [first]);
    assert.equal(check("赭石颜料", new Date(start + 500).toISOString()), true);
    assert.deepEqual(tracking.concernReplies(start + 1500, now), []);
    const visible = JSON.stringify([tracking.items, tracking.text]);
    assert.doesNotMatch(visible, /spokenAt|observedAt|callRef/);
    assert.ok(!visible.includes(callId));
  });
});
