import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { getWindowContextState, tryCommitWindowSummary } from "../../src/application/conversation/window-context-cycle.js";
import type { MessageReferenceInput } from "../../src/domain/message-reference.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

function story(t: TestContext, replies: string[]) {
  const model = new ScriptedChatModel(replies.map((text): ModelEvent[] => [
    { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
  ]));
  const f = createFixtureWithModel(model, { now: () => new Date("2029-05-16T04:30:00Z") });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const ledger = (enabled: boolean) => withStorage(f, ({ business }) => business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", storyAutoContinue: true, sceneLedgerEnabled: enabled,
  }));
  ledger(true);
  const at = (storyTime: string) => {
    const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
    app.conversation.updateWindowSceneState(roleId, windowId, {
      state: { ...state, timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime } },
      expectedVersion: version,
    });
  };
  const send = async (content: string, channel: "scene" | "phone" = "scene", references: MessageReferenceInput[] = []) => {
    const count = model.requests.length;
    const { message } = app.conversation.submitMessage(roleId, windowId, {
      content, channel, references, submissionId: randomUUID(), sourcePlatform: "nowadays",
    });
    await app.conversation.waitForIdle(roleId);
    assert.equal(model.requests.length, count + 1);
    return message.messageId;
  };
  return { f, at, send, ledger, requests: model.requests };
}

test("剧情回拨过滤后来才有的原话和引用，保留短信、同刻对白及续写前已生效的拒绝", async t => {
  const { f, at, send, requests } = story(t, [
    "我把那张名片收起来了。", "你愿意把配方送给北岸工坊吗？", "你要打开窑门吗？",
    "釉色发紫了。你同意把样品交给巡检吗？", "先调好风量。", "炭火暗了一点。", "炉膛里还有火。",
  ]);
  const { app, roleId, windowId } = f;
  await send("修表铺周日不营业。", "phone");
  at("第3天 07:15");
  const known = await send("我称完了长石粉。");
  at("第3天 08:40");
  await send("我不同意把配方送给北岸工坊。");
  at("第3天 15:30");
  const future = await send("我打开了窑门，测温锥倒了。");
  at("第3天 08:40");
  await send("你准备从哪儿开始？", "scene", [
    { targetKind: "message", messageId: known, excerpt: "称完了长石粉" },
    { targetKind: "message", messageId: future, excerpt: "测温锥倒了" },
  ]);
  const request = requests[4]!;
  const words = request.messages.map(m => m.content).join("\n");
  for (const expected of ["修表铺周日不营业", "那张名片", "长石粉", "你要打开窑门吗", "你准备从哪儿开始", known]) {
    assert.ok(words.includes(expected), expected);
  }
  assert.ok(!words.includes(future));
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  const continuation = requests[5]!;
  assert.doesNotMatch(JSON.stringify([request, continuation]), /测温锥|釉色发紫|巡检/u);
  assert.match(continuation.turnContext ?? "", /拒绝或暂缓.*北岸工坊/u);
  assert.match(continuation.turnContext ?? "", /待玩家决定.*打开窑门/u);
  at("第3天 15:31");
  await send("现在的温度如何？");
  assert.match(JSON.stringify(requests[6]), /测温锥.*釉色发紫/u);
});

test("早晚事件已压在同一段摘要中，回拨就改用有出处的原话，之后仍沿用原摘要", async t => {
  const { f, at, send, requests } = story(t, ["我把黄旗插在路边。", "塌方封住了南坡。", "我在盘点绳索。", "我还在山脚。", "换北面走。"]);
  const { roleId, windowId } = f;
  at("2032-08-12 06:15");
  await send("西侧是营地，篷布都收齐了。");
  at("2032-08-13 05:20");
  await send("岩层有松动，落石砸坏了吊车。");
  at("2032-08-12 07:45");
  await send("装备还缺什么？");
  const summaryText = "收营后悬崖坍塌，南坡封路，须改道。";
  withStorage(f, ({ business: { db } }) => {
    const result = tryCommitWindowSummary(db, { roleId, windowId, expectedSummaryVersion: 0, summaryText,
      coveredUntilSequence: 4, proposedLeftSequence: 5, latestCommittedSequence: 6, now: "2029-05-16T04:30:00Z" });
    assert.ok(result.committed);
  });
  await send("你在哪个位置？");
  const rolledBack = JSON.stringify(requests[3]);
  assert.match(rolledBack, /篷布都收齐了/u);
  assert.match(rolledBack, /黄旗插在路边/u);
  assert.doesNotMatch(rolledBack, /吊车|塌方|悬崖坍塌|南坡/u);
  withStorage(f, ({ business: { db } }) => assert.equal(getWindowContextState(db, windowId)?.summaryText, summaryText));
  at("2032-08-13 06:00");
  await send("哪一边好走些？");
  assert.ok(JSON.stringify(requests[4]).includes(summaryText));
});

test("关闭展示后仍按冻结账本判断早晚，坐标不出现在请求里，未标时的同窗对话也能接续", async t => {
  const { at, send, ledger, requests } = story(t, [
    "我订下了洗印室。", "底片上是三只白鹭。", "木架上还有空盘。", "我先腾开桌面。", "好，我去接水。", "毛巾在这儿。",
  ]);
  at("第26天 10:20");
  await send("放大机修好了。");
  at("第26天 19:08");
  await send("显影液变黑了。");
  at("第26天 10:35");
  ledger(false);
  await send("我来铺防尘布。");
  await send("还得挪什么？");
  assert.match(JSON.stringify(requests[3]!.messages), /洗印室.*防尘布.*空盘/u);
  at("");
  await send("胶桶准备好了。");
  await send("你有毛巾吗？");
  assert.match(JSON.stringify(requests[5]!.messages), /胶桶.*去接水/u);
  assert.doesNotMatch(JSON.stringify(requests.slice(4)), /洗印室|防尘布|空盘/u);
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /第26天|三只白鹭|显影液/u);
});
