import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { extractDateRange } from "../../src/application/conversation/conversation-prompt-builder.js";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createFixture, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import { pairedChat } from "../fixtures/paired-chat.js";

const reply = (text: string): ModelEvent[] =>
  [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

async function episode(t: TestContext, title: string, line: string, thought: string, writing: string,
    options: { limit?: number; linked?: boolean } = {}) {
  let clock = "2037-04-05T07:43:00.000Z";
  let eventId: string;
  const opts = { now: () => new Date(clock), timeZone: "Asia/Shanghai", disableMemoryRuntime: true,
    disablePresetAssistant: true, autonomyReflection: { enabled: false }, autoRecallLimit: options.limit ?? 8 };
  const f = createFixture([reply("我还得想想。"), () => [
    { type: "tool_call", callId: randomUUID(), name: "memory_write", arguments: {
      action: "diary", mode: "create", content: writing, eventIds: options.linked === false ? [] : [eventId] } },
    { type: "completed", stopReason: "tool_calls" },
  ], reply("先到这儿。"), reply("刚收拾好。"), reply("容我挑挑。"), reply("行，先留着。")], opts);
  const { roleId, windowId } = f;
  const model = f.model as ScriptedChatModel;
  let app = f.app;
  t.after(async () => { await app.close(); await f.close(); });
  const send = async (content: string, channel: "phone" | "scene" = "phone") => {
    app.conversation.submitMessage(roleId, windowId, { sourcePlatform: "nowadays", channel,
      submissionId: randomUUID(), content });
    await app.conversation.waitForQuiescent(roleId);
    const req = model.requests.at(-1)!;
    clock = new Date(Date.parse(clock) + 110_000).toISOString();
    return [req.system, req.turnContext, ...req.messages.map(m => m.content)].join("\n");
  };
  await send(line);
  // 用实际提交的玩家原件建立已整理的经历。是否关联由独处时的日记工具决定。
  eventId = withStorage(f, ({ business: { db } }) => {
    const store = new MemoryStore(db);
    const messageId = db.prepare("SELECT message_id FROM messages WHERE content=?").pluck().get(line);
    const evidence = store.listEvidence(roleId).find(row => row.sourceId === messageId)!;
    return store.createEvent({ roleId, title, summary: thought, subjectiveExperience: "",
      occurredAtStart: evidence.occurredAt, occurredAtEnd: null, experienceDate: clock.slice(0, 10),
      tags: {}, evidenceIds: [evidence.evidenceId], currentRound: 0, now: clock }).eventId;
  });
  const wakeAt = "2037-04-05T13:29:00.000Z";
  app.services.autonomy.scheduleWake(roleId, { wakeAt, intent: "收拢今天随手记下的事" });
  clock = wakeAt;
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForQuiescent(roleId);
  const diaryId = app.services.memory.listDiaries(roleId)[0]!.diaryId;
  assert.deepEqual(app.services.memory.getDiary(roleId, diaryId).eventIds, options.linked === false ? [] : [eventId]);
  await app.close();
  clock = "2037-04-16T01:07:00.000Z";
  app = createBackendApp(f.app.config, { ...opts, modelPortFactory: () => model });
  const history = () => app.services.messages.list(roleId, windowId, 0, 50).items.map(m => m.content);
  const delivered = () => withStorage({ ...f, app }, ({ business: { db } }) => db.prepare(
    `SELECT count(*) FROM memory_recalls r JOIN executions x USING(execution_id)
      WHERE r.record_type='diary' AND r.record_id=? AND x.window_id=?`).pluck().get(diaryId, windowId));
  return { app, roleId, windowId, send, diaryId, delivered, history, fixture: { ...f, app, model } };
}

test("独处的日记由本人关联，跨日相关邀约能看到当时的迟疑，不替角色决定也不重复推送", async t => {
  const diary = "排到我时只剩靠里的那张凳子。先看一回也行，我还没答应。";
  const e = await episode(t, "篆刻社", "这次篆刻社开门了，咱们一起去吧？", "街坊邀我去篆刻社。", diary);
  assert.ok(!(await e.send("午安，你忙完了吧？")).includes(diary));
  assert.equal(e.delivered(), 0);
  const next = await e.send("篆刻社今天给了我两个名额，算你一个吗？");
  assert.ok(next.includes(diary));
  assert.ok(next.includes("不能推断对方知情"));
  assert.ok(!(await e.send("篆刻社这周末还开门。")).includes(diary));
  assert.equal(e.delivered(), 1);
  assert.ok(!e.history().some(line => line.includes(diary)));
});

test("仅同一天写过且未关联的私人想法，不用唤醒用途或日期猜出关系", async t => {
  const diary = "我喜欢听见金属撞在一起的声音。";
  const e = await episode(t, "修钟铺", "修钟铺缺个学徒。", "修钟铺在招人。", diary, { linked: false });
  const next = await e.send("修钟铺还有位子，你去吗？");
  assert.ok(next.includes("修钟铺在招人"));
  assert.ok(!next.includes(diary));
  assert.equal(e.delivered(), 0);
});

test("重写日记后不能用旧的事件关联引入无关新正文", async t => {
  const old = "台下的人都安静了。我倒宁愿说句玩笑。";
  const e = await episode(t, "朗诵会", "朗诵会能加一个人。", "有人邀我参加朗诵会。", old);
  const fresh = "妹妹攒了一只鞋盒的旧糖纸。";
  e.app.services.memory.updateDiary(e.roleId, e.diaryId, { mode: "rewrite", content: fresh });
  const next = await e.send("朗诵会有空位，你还去不去？");
  assert.ok(next.includes("有人邀我参加朗诵会"));
  assert.ok(!next.includes(fresh) && !next.includes(old));
  assert.equal(e.delivered(), 0);
});

test("新邀约不按未来的日期查旧事，名额已满仍优先保留直接命中", async t => {
  const diary = "最怕撞到门框，我再考虑考虑。";
  const e = await episode(t, "旧书捐赠", "旧书捐赠需要帮忙搬箱子。", "旧书捐赠还缺人手。", diary, { limit: 1 });
  const next = await e.send("明天旧书捐赠要装车，你来不来？");
  assert.ok(next.includes("旧书捐赠还缺人手"));
  assert.ok(!next.includes(diary));
  assert.equal(e.delivered(), 0);
});

test("决定是否参加的时间和日记发生的时间分开，次日预约仍单独过滤", async t => {
  const diary = "我对着一块黑布说了半天，竟比平时自在。";
  const e = await episode(t, "方言采样", "学校缺人做方言采样，要通知你吗？", "方言采样需要志愿者。", diary);
  const next = await e.send("明天方言采样换成露天的，你还想试吗？");
  assert.ok(next.includes(diary));
  assert.equal(e.delivered(), 1);
  const range = extractDateRange("能查查明天上午还有哪些预约吗？",
    new Date("2037-04-16T19:40:00.000Z"), "Asia/Shanghai");
  assert.deepEqual(range, { dateFrom: "2037-04-18", dateTo: "2037-04-18" });
});

test("现场不含日期时也要隔离同窗现实日记，转回现实仍可使用原件", async t => {
  const diary = "压在铁罐底下的零钱，终于有地方花了。";
  const e = await episode(t, "灯笼铺", "灯笼铺又开张了，挑一个吧。", "街角灯笼铺重新开业。", diary);
  const { state, version } = e.app.conversation.getWindowSceneState(e.roleId, e.windowId);
  e.app.conversation.updateWindowSceneState(e.roleId, e.windowId, {
    state: { ...state, contactPresence: "face_to_face",
      timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime: "南郡春社" } },
    expectedVersion: version
  });
  const current = e.app.conversation.getWindowSceneState(e.roleId, e.windowId);
  assert.equal(current.state.timeAndScene.clockMode, "story");
  const req = await e.send("灯笼铺大门敞着，进去瞧一瞧？", "scene");
  assert.ok(req.includes("灯笼铺大门敞着"));
  assert.ok(!req.includes(diary));
  assert.equal(e.delivered(), 0);
  const after = e.app.conversation.getWindowSceneState(e.roleId, e.windowId);
  e.app.conversation.updateWindowSceneState(e.roleId, e.windowId, {
    state, expectedVersion: after.version
  });
  const back = await e.send("灯笼铺的师傅还等着呢，要过去吗？");
  assert.ok(back.includes(diary));
  assert.equal(e.delivered(), 1);
});

test("同一次选择中分段翻过日记再重写，下一次模型请求不能继续照读旧段落", async t => {
  const excerpt = "我打算让师兄代我去。";
  const revised = "我想亲自走一趟。";
  let diaryId: string;
  const call = (name: string, args: Record<string, unknown>): ModelEvent[] => [
    { type: "tool_call", callId: randomUUID(), name, arguments: args },
    { type: "completed", stopReason: "tool_calls" }];
  const f = createFixture([
    () => call("memory_query", { action: "diary", diaryId, fromChar: 2 }),
    () => call("memory_write", { action: "diary", diaryId, mode: "rewrite", content: revised }),
    () => call("memory_query", { action: "diary", diaryId }),
    reply("我有个新主意。")
  ], { now: () => new Date("2039-08-19T05:15:00.000Z") });
  t.after(() => f.close());
  diaryId = f.app.services.memory.createDiary(f.roleId, { content: "🌙 " + excerpt }).diaryId;
  f.app.conversation.submitMessage(f.roleId,f.windowId,{ content:"报名表先空着？", channel:"phone",
    sourcePlatform:"nowadays", submissionId:randomUUID() });
  await f.app.conversation.waitForQuiescent(f.roleId);
  const requests = (f.model as ScriptedChatModel).requests;
  const reads = (n:number) => requests[n]!.messages.filter(m => m.role === "tool" && m.toolName === "memory_query")
    .map(m => JSON.parse(m.content));
  assert.equal(reads(1)[0].result.content, excerpt);
  assert.ok(!JSON.stringify(reads(1)).includes("diaryHash"));
  assert.ok(!JSON.stringify(requests[2]).includes(excerpt));
  assert.equal(reads(3).at(-1).result.content, revised);
});

test("工具轮间改写刚被自动召回的日记，即使时钟未走也不再投递旧想法", async t => {
  const before = "气球巡游的领队让我心烦，打算躲开。";
  const after = "我可以去，还没定走哪一段。";
  let diaryId: string;
  const f = createFixture([() => [
    { type: "tool_call", callId: randomUUID(), name: "memory_write", arguments: {
      action: "diary", mode: "rewrite", diaryId, content: after } },
    { type: "completed", stopReason: "tool_calls" },
  ], reply("我看看沿途都有些什么。")], { now: () => new Date("2038-05-13T07:19:00.000Z") });
  t.after(() => f.close());
  diaryId = f.app.services.memory.createDiary(f.roleId, { content: before }).diaryId;
  f.app.conversation.submitMessage(f.roleId, f.windowId, { content: "气球巡游调整了路线，你要看一眼吗？",
    sourcePlatform: "nowadays", channel: "phone", submissionId: randomUUID() });
  await f.app.conversation.waitForQuiescent(f.roleId);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.equal(requests.length, 2);
  assert.ok(JSON.stringify(requests[0]).includes(before));
  assert.ok(!JSON.stringify(requests[0]).includes("diaryHash"));
  assert.equal(f.app.services.memory.getDiary(f.roleId, diaryId).content, after);
  assert.ok(!JSON.stringify(requests[1]).includes(before));
});

test("普通角色在伴侣端收到同题邀约也不能取桌面私记，回到原窗仍能自己斟酌", async t => {
  const diary = "纸样摊开才发现，人多时我连剪子都拿不稳。";
  const e = await episode(t, "裁衣小组", "裁衣小组的名册在我这儿。", "街道上次在招人学裁衣。", diary);
  const { host, id, chat, send } = await pairedChat(t, e.fixture);
  e.app.conversation.setMobileCognition(host.mobile.cognition);
  assert.throws(() => host.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId: id, chatId: chat.chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0,
    enabled: true, sources: ["mobileSms"], destinations: ["desktopRp"], categories: ["preference"],
  })), { status: 403, code: "MOBILE_COGNITION_ADMIN_ONLY" });
  assert.equal((await send("裁衣小组还有空位，我喜欢那匹姜黄布。")).status, 200);
  await e.app.conversation.waitForQuiescent(e.roleId);
  const mobile = JSON.stringify(e.fixture.model.requests.at(-1));
  assert.ok(mobile.includes("姜黄布") && !mobile.includes(diary) && !mobile.includes("名册在我这儿"));
  assert.equal(e.delivered(), 0);
  const local = await e.send("裁衣小组又招生了，想去看看吗？");
  assert.ok(local.includes(diary) && !local.includes("姜黄布"));
  assert.equal(e.delivered(), 1);
});
