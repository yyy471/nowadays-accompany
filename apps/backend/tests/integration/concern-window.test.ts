import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { concernTopics } from "../../src/domain/concern-signal.js";
import { ConcernSignalStore } from "../../src/storage/memory/concern-signal-store.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const start = "2029-03-06T14:00:00.000Z";
function setup(t: TestContext) {
  const timeZone = "Asia/Shanghai";
  const roleId = randomUUID();
  const store = new RoleStore(":memory:", { timeZone });
  const { db } = store;
  t.after(() => db.close());
  const { window: { windowId } } = store.createRoleRecord({ roleId, displayName: "试验",
    definitionText: "离线", definitionPayload: {}, initialState: {} });
  const signals = new ConcernSignalStore(db, roleId, timeZone);
  function submit(content: string, at = start, win = windowId) {
    const { message: { messageId } } = store.submitMessage(roleId, win,
      { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    const { executionId } = store.createExecution({ roleId, windowId: win,
      triggerType: "user_message", triggerMessageId: messageId });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    db.prepare("UPDATE messages SET processed_by_execution_id=?,created_at=? WHERE message_id=?").run(executionId, at, messageId);
    registerMessageEvidence(db, { roleId, messageIds: [messageId], executionId, timeZone, now: at });
    return messageId;
  }
  return { store, roleId, windowId, signals, submit };
}

test("原定日超出解析范围时单改钟点不冒充今天，明确另定日期才恢复", t => {
  const { signals, submit } = setup(t);
  const now = "2036-08-13T00:50:00.000Z";
  signals.capture(submit("我明晚有个面试。", now), now);
  signals.capture(submit("更正一下，九月初的面试挪到傍晚六点。", now), now);
  assert.equal(signals.next(now), undefined);
  signals.capture(submit("原先下个月的面试改到后天上午十一点了。", now), now);
  assert.equal(signals.next(now)?.eventAt, "2036-08-15T03:00:00.000Z");
});

test("同一安排只改钟点时沿用明说的日期，重新定日以最后一次为准", t => {
  const { signals, submit } = setup(t);
  signals.capture(submit("我后天的手术改到上午十点半。明早要复诊，改到下午三点一刻。明晚比赛改到后天晚上七点。"), start);
  assert.deepEqual(signals.upcoming(start).map(s => [s.topicKey, s.eventAt]), [
    ["复诊", "2029-03-07T07:15:00.000Z"], ["手术", "2029-03-08T02:30:00.000Z"], ["比赛", "2029-03-08T11:00:00.000Z"],
  ]);
});

test("预约、近况和未说清的钟点各有窗口，最早到期后仍能找到下一件事", t => {
  const { signals, submit, windowId } = setup(t);
  const id = submit("明天上午十点一刻复诊，后天五点要比赛。今天我有点头痛");
  signals.capture(id, start);
  const items = signals.upcoming(start, windowId);
  assert.deepEqual(items.map(s => s.topicKey), ["头疼", "复诊", "比赛"]);
  const [symptom, check, match] = items;
  assert.ok(symptom && check && match);
  assert.equal(signals.next(symptom.eligibleAt, windowId)?.signalId, symptom.signalId);
  assert.equal(check.eventAt, "2029-03-07T02:15:00.000Z");
  assert.equal(match.eventAt, null);
  assert.equal(signals.valid(match.signalId, 1, "2029-03-08T01:30:00.000Z"), undefined);
  assert.equal(signals.valid(check.signalId, 1, check.eligibleAt)?.sourceMessageId, id);
  assert.equal(signals.valid(check.signalId, 1, check.expiresAt), undefined);
  signals.expire(symptom.expiresAt);
  assert.equal(signals.next(symptom.expiresAt, windowId)?.topicKey, "比赛");
  signals.revokeMessage(id);
  signals.capture(id, start);
  assert.equal(signals.next(start), undefined);
});

test("迟到的原件和撤回不能跨窗口修改更新的话题，同一毫秒按窗口消息顺序处理", t => {
  const { signals, submit, store, roleId, windowId } = setup(t);
  const side = store.createWindow({ roleId, kind: "custom", source: "custom" }).windowId;
  const late = submit("考试取消了");
  const early = submit("明晚有手术");
  signals.capture(submit("我后天13:40考试，手术延期了"), start);
  signals.capture(late, start);
  signals.capture(early, start);
  const exam = signals.next(start, windowId);
  assert.ok(exam);
  assert.equal(exam.eventAt, "2029-03-08T05:40:00.000Z");
  signals.mark(exam.signalId, "evaluated");
  signals.capture(submit("别再问考试了", start, side), start);
  assert.ok(signals.valid(exam.signalId, 1, exam.eligibleAt));
  signals.capture(submit("考试推迟到后天晚上八点半"), start);
  assert.equal(signals.valid(exam.signalId, 1, exam.eligibleAt), undefined);
  assert.deepEqual(signals.upcoming(start).map(s => [s.topicKey, s.eventAt]), [["考试", "2029-03-08T12:30:00.000Z"]]);
});

test("只结算本人当下点名的事，转述、疑问、局部否定与紧接着的改口各自独立", t => {
  const { signals, submit } = setup(t);
  signals.capture(submit("我今天胃疼。明早要面试，改到了后天下午四点。发烧的事别提了"), start);
  signals.capture(submit("你的面试已经结束了吧。别问我路线了。她说“我今天发烧”"), start);
  assert.deepEqual(signals.upcoming(start).map(s => [s.topicKey, s.eventAt]),
    [["胃疼", null], ["面试", "2029-03-08T08:00:00.000Z"]]);
  assert.deepEqual(concernTopics("胃疼还没好，但我已经退烧了。今天答辩，先不要再问了").map(s => [s.topicKey, s.closed]),
    [["胃疼", false], ["发烧", true], ["答辩", true]]);
  signals.capture(submit("面试不用担心了，我的胃疼还没好"), start);
  assert.deepEqual(signals.upcoming(start).map(s => s.topicKey), ["胃疼"]);
});

test("换到下一周的安排保留新时间，紧随另一件事的拒绝不影响它", t => {
  const { signals, submit } = setup(t);
  signals.capture(submit("我今晚要出差，挪到了下周日下午三点一刻。明天还有比赛，这个先不聊了。我的感冒还没好"), start);
  signals.capture(submit("你要出差吗？别问我预算了。听说他已经退烧了"), start);
  assert.deepEqual(signals.upcoming(start).map(s => [s.topicKey, s.eventAt]),
    [["感冒", null], ["出差", "2029-03-18T07:15:00.000Z"]]);
  signals.capture(submit("我感冒好了，不过今天头还疼。现在确定不去出差了"), start);
  assert.deepEqual(signals.upcoming(start).map(s => s.topicKey), ["头疼"]);
});

test("投递复核保留待考虑、已考虑和已交付项，原件撤销与到期立即生效", t => {
  const { signals, submit, windowId, store, roleId } = setup(t);
  const alt = store.createWindow({ roleId, kind: "custom", source: "branch" }).windowId;
  signals.capture(submit("今天我又有点不舒服", start, alt), start);
  const id = submit("后天上午九点半答辩晚上六点要出差");
  signals.capture(id, start);
  const cold = submit("我又感冒了");
  signals.capture(cold, start);
  const [symptom, oral, trip] = signals.liveConcerns(start, windowId);
  assert.ok(symptom && oral && trip);
  assert.deepEqual([oral.eventAt, trip.eventAt], ["2029-03-08T01:30:00.000Z", "2029-03-08T10:00:00.000Z"]);
  signals.mark(symptom.signalId, "delivered");
  signals.mark(oral.signalId, "evaluated");
  assert.deepEqual(signals.liveConcerns(symptom.eligibleAt, windowId).map(s => s.status), ["delivered", "evaluated", "provisional"]);
  assert.deepEqual(signals.upcoming(start, windowId).map(s => s.topicKey), ["出差"]);
  assert.equal(signals.valid(symptom.signalId, symptom.revision, symptom.eligibleAt), undefined);
  signals.revokeMessage(id);
  assert.equal(signals.liveConcerns(start, windowId).length, 1);
  assert.equal(signals.liveConcerns(symptom.expiresAt, windowId).length, 0);
  assert.equal(signals.liveConcerns(start, alt).length, 1);
});

test("改期复核区分否定、更正和未知日期，不把日历日期套在今天", t => {
  const { signals, submit, windowId } = setup(t);
  signals.capture(submit("明天下午两点半比赛。后天早上去复诊"), start);
  const original = signals.liveConcerns(start, windowId);
  assert.equal(original.length, 2);
  signals.capture(submit("比赛并没有推迟到下周三，复诊也不会改成明天早上"), start);
  assert.deepEqual(signals.liveConcerns(start, windowId), original);
  signals.capture(submit("比赛改到了7月2号晚上，复诊调整到下个月的下午五点半"), start);
  assert.deepEqual(signals.liveConcerns(start, windowId), []);
  signals.capture(submit("我考前要休息，明晚八点考试"), start);
  assert.equal(signals.next(start)?.topicKey, "考试");
  signals.capture(submit("更正一下，明晚考试的不是我"), start);
  assert.equal(signals.next(start), undefined);
});

test("归属复核分清旁人消息、本人的请求、停止与恢复", () => {
  const items = concernTopics("我妹这两天发烧了，明早我陪女儿去复诊。我的胃痛好了但今天我还在头痛你能关心一下吗？");
  assert.deepEqual(items.map(s => [s.topicKey, s.closed, s.stopped]), [["胃疼", true, undefined], ["头疼", false, undefined]]);
  assert.deepEqual(concernTopics("我下周五有面试。先别提这件事了。比赛取消了。不要再提醒我手术的事")
    .map(s => [s.topicKey, s.closed, s.stopped]), [["面试", true, true], ["比赛", true, undefined], ["手术", true, true]]);
  assert.equal(concernTopics("暂时不用追问了")[0]?.stopped, true);
});

test("陪同方向与叫停期限分别按原话认定", t => {
  const { signals, submit } = setup(t);
  signals.capture(submit("明早我爸送我去复诊。我后天要陪我爸做手术"), start);
  assert.deepEqual(signals.upcoming(start).map(s => s.topicKey), ["复诊"]);
  const [item] = concernTopics("下周一有比赛，今天别主动提醒了");
  assert.equal(item?.stopped, true);
  assert.equal(item?.clause, "今天别主动提醒了");
  signals.capture(submit("明早九点面试下午两点半要考试"), start);
  assert.equal(signals.upcoming(start).find(s => s.topicKey === "考试")?.eventAt, "2029-03-07T06:30:00.000Z");
});
