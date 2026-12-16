import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelRequest } from "../../src/domain/model.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

test("直聊窗口压缩后按用户原话找回跳时和补叙，不把摘要、角色猜测或追问变成新现场", async t => {
  const requests: ModelRequest[] = [];
  const responses = ["好。", "我猜有人替你拆了闹钟。", "窗户开了。", "你修了花盆。", "行。"];
  let summaries = 0;
  const f = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("输出纯文本中文滚动摘要")) {
        summaries++;
        yield { type: "text_delta", text: "昨天闲谈过。" };
      } else {
        requests.push(request);
        yield { type: "text_delta", text: responses[requests.length - 1]! };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  }, { windowCycle: { baseMessages: 2, triggerNewMessages: 4 } });
  t.after(() => f.close());
  const c = f.app.conversation;
  for (const content of [
    "我们刚把旧钟拆开。", "【三天后】我昨晚亲手补好了花盆。", "把窗子开一点。", "那几天我修过什么？", "两天后，咱们再来这里吧。",
  ]) {
    c.submitMessage(f.roleId, f.windowId, { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await c.waitForIdle(f.roleId);
    await c.waitForWindowCompactions(f.roleId);
  }
  assert.ok(summaries > 0);
  assert.equal(requests.length, responses.length);
  assert.match(requests[1]!.turnContext!, /已切到另一日.*经历时段/su);
  const check = requests[3]!;
  assert.ok(!check.messages.some(m => m.content.includes("花盆")));
  assert.match(check.turnContext!, /我昨晚亲手补好了花盆/u);
  assert.match(check.turnContext!, /经历时段.*第3条/u);
  assert.doesNotMatch(check.turnContext!, /拆了闹钟|已切到另一日|nd-continuity/u);
  assert.doesNotMatch(requests[4]!.turnContext!, /已切到另一日|经历时段/u);
});

test("两次实际发送都在午夜前，次日才解除输入等待不能制造跨日经历", async t => {
  let instant = "2026-11-02T23:59:58+08:00";
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({ async *stream(request) {
    requests.push(request);
    yield { type: "text_delta", text: "好。" };
    yield { type: "completed", stopReason: "stop" };
  } }, { now: () => new Date(instant) });
  t.after(() => f.close());
  const c = f.app.conversation;
  const send = (content: string) => c.submitMessage(f.roleId, f.windowId, {
    content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
  });
  const input = (typing: boolean) => c.updateInputState({ roleId: f.roleId, windowId: f.windowId, clientId: "test", typing });
  send("稍等。");
  await c.waitForQuiescent(f.roleId);
  input(true);
  send("那几天你做了什么？");
  instant = "2026-11-03T00:00:04+08:00";
  input(false);
  await c.waitForQuiescent(f.roleId);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1]!.turnContext!, /发送日期有间隔|跳过的时段|已切到另一日/u);
});
