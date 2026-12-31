import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { familiarExchange } from "../../src/application/conversation/roleplay/familiar-exchange.js";
import { selectCycleHistory } from "../../src/application/conversation/window-context-cycle.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { ModelPort, ModelRequest } from "../../src/domain/model.js";
import { createFixtureWithModel, withStorage } from "../fixtures/conversation-fixture.js";

test("现场再经过同一处，能回看角色两次不同的做法，保留未做的打算和玩家的原文", async t => {
  const lines = [
    ["西街的装裱铺开窗了。", "我一着急，浆糊刷厚了，纸边全翘起来了。"],
    ["（西街的装裱铺亮着灯）", "我改成先润一遍纸边，这张平了。下回想试金笺。"],
    ["咱们去买点水果。", "梨便宜。"],
    ["菜场收摊了。", "走吧。"],
    ["（沿西街走过装裱铺）", "嗯。"],
    ["河边风好大。", "把帽子按住。"],
  ] as const;
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(request) {
      const summary = request.system.startsWith("输出纯文本中文滚动摘要");
      if (!summary) requests.push(request);
      yield { type: "text_delta", text: summary ? "#1 用户说西街的装裱铺开窗了。" : lines[requests.length - 1]![1] };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  let clock = Date.parse("2034-05-07T03:00:00Z");
  const fixture = createFixtureWithModel(model, {
    now: () => new Date(clock), windowCycle: { baseMessages: 4, triggerNewMessages: 4 },
  });
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  for (const [i, [content]] of lines.entries()) {
    clock += i === 4 ? 86_400_000 : 60_000;
    if (i === 4) withStorage(fixture, ({ business: { db } }) => {
      const createdAt = new Date(clock).toISOString();
      const { state, messages } = selectCycleHistory(db, roleId, windowId, new Set(), createdAt);
      assert.equal(state.coveredUntilSequence, 4);
      const audience = directAudience(roleId, windowId, "scene");
      const pending = { channel: "scene" as const, windowId, createdAt, sequence: 9, sourcePlatform: "nowadays", messageId: randomUUID() };
      const read = (text: string, recent = messages) =>
        familiarExchange(db, audience, state, recent, [{ ...pending, content: text }]);
      const quote = read("【场景：西街的装裱铺】")!;
      assert.equal(quote.messageIds.length, 4);
      assert.equal(quote.render(id => id === quote.messageIds[1]), "");
      for (const other of ["西街好热闹。", "（心想西街的装裱铺）", "听说西街的装裱铺搬了。", "别再提西街的装裱铺。"]) {
        assert.equal(read(other), undefined);
      }
      assert.equal(read(content, messages.map((m, index) => index ? m : { ...m, content: "我收回刚才的话。" })), undefined);
      db.exec("SAVEPOINT revoke");
      db.prepare("UPDATE experience_references SET status='revoked' WHERE source_id=?").run(quote.messageIds[3]!);
      assert.equal(read(content), undefined);
      db.exec("ROLLBACK TO revoke; RELEASE revoke");
    });
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId, 15_000);
    await app.conversation.waitForWindowCompactions(roleId);
  }
  assert.equal(requests.length, lines.length);
  const again = requests[4]!;
  assert.doesNotMatch(JSON.stringify(again.messages), /纸边|金笺/u);
  const wire = JSON.stringify([again.system, again.turnContext]);
  for (const line of [lines[0][1], ...lines[1]]) assert.equal(wire.split(line).length - 1, 1);
  assert.ok(wire.indexOf(lines[0][1]) < wire.indexOf(lines[1][1]));
  assert.doesNotMatch(JSON.stringify(requests[5]), /纸边|金笺/u);
});
