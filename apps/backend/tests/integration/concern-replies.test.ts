import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { mobileContactProjection } from "../../src/application/conversation/mobile-contact-projection.js";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import { concernTopics } from "../../src/domain/concern-signal.js";
import { ConcernSignalStore } from "../../src/storage/memory/concern-signal-store.js";
import { createFixture } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

test("问对方的意愿不叫停，礼貌拒绝止于原话题，否定变更仍保有日程", () => {
  const outcomes = (text: string) => concernTopics(text).map(item => [item.topicKey, item.closed]);
  assert.deepEqual(outcomes("你也不想再聊下去了么？我今晚出差。"), [["出差", false]]);
  assert.deepEqual(outcomes("别再问我答辩进度行吗？明早的复诊并没有推迟。"), [["答辩", true], ["复诊", false]]);
  assert.deepEqual(outcomes("我这两天发烧，别再打听了，先别追问。后天还得去面试。"),
    [["发烧", true], ["面试", false]]);
  assert.deepEqual(outcomes("今晚的比赛被取消了。"), [["比赛", true]]);
});

test("手机端曾报平安不能核销后来重新发生的事，玩家新答复仍可生效", async t => {
  const f = createFixture(["下午见。", "嗯。", "听见了。", "好呀。"].map(answer));
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business }) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const { host, id, phone, route, chat } = await pairedChat(t, f);
  const authority = host.mobile.cognition;
  host.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId: id, chatId: chat.chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0,
    enabled: true, sources: ["mobileSms"], destinations: ["concernTracking"], categories: ["experience"],
  }));
  const sms = async (text: string) => {
    const reply = await phone.signed(id, "POST", route, { scopeVersion: 2, submissionId: randomUUID(), text });
    assert.equal(reply.status, 200);
    await app.conversation.waitForQuiescent(roleId);
  };
  await sms("我的感冒好了。");
  app.conversation.submitMessage(roleId, windowId, { content: "我又感冒了。", channel: "scene",
    sourcePlatform: "nowadays", submissionId: randomUUID() });
  await app.conversation.waitForQuiescent(roleId);
  const signal = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const projected = authority.prepare(db, roleId, windowId, "concernTracking")!;
    assert.ok(projected.items.some(item => item.summary.includes("感冒好了")));
    assert.ok(!JSON.stringify(projected.items).includes("observedAt"));
    assert.equal(authority.prepare(db, roleId, windowId, "desktopRp"), undefined);
    return new ConcernSignalStore(db, roleId).next(new Date().toISOString(), windowId);
  });
  assert.equal(signal?.topicKey, "感冒");
  const answered = () => app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    mobileContactProjection(db, roleId, windowId, "xiacheng", Date.now(), false, signal.topicKey,
      authority, undefined, signal.observedAt).answered);
  assert.equal(answered(), false);
  await sms("我感冒已经三天了，别的事都解决了。");
  assert.equal(answered(), false);
  await sms("我的感冒这回真的好了。");
  assert.equal(answered(), true);
});

test("同一来信后半句的叫停先于去重，另一件正在准备的事不被结清", async t => {
  const now = new Date("2033-04-18T06:10:00Z");
  const f = createFixture([answer("等你准备好了再出门。")], {
    now: () => now, timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false },
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const { message } = app.conversation.submitMessage(roleId, windowId, {
    content: "我今天又胃痛了，先别再问胃痛了。我已经在准备明早的比赛了。",
    channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  await app.conversation.waitForQuiescent(roleId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const store = new ConcernSignalStore(db, roleId, "Asia/Shanghai");
    const sole = store.next(now.toISOString(), windowId);
    assert.equal(sole?.topicKey, "比赛");
    store.capture(message.messageId, now.toISOString());
    const rows = db.prepare("SELECT topic_key FROM concern_signals WHERE status='provisional'").pluck().all();
    assert.deepEqual(rows, ["比赛"]);
    assert.equal(store.next(now.toISOString(), windowId)?.signalId, sole.signalId);
  });
});
