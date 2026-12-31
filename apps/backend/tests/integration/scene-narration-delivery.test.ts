import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelRequest } from "../../src/domain/model.js";
import { createFixtureWithModel, deferred, setFaceToFace } from "../fixtures/conversation-fixture.js";

test("面对面只做动作时照常演出，故事续写能接到动手前后的原文", { timeout: 15_000 }, async t => {
  const opening = "*她把断口两边的齿孔扣上接片器的定位针。*\n“好险，只用剪掉一格。”";
  const hold = "*我按住松开的片盘。*";
  const cut = "她压下刀臂。";
  const scrap = "剪下来的一格胶片粘在她的小指上。";
  const light = "*我把台灯扳向她的手。*";
  const still = "她举起小指，胶片里有个扎辫子的小孩在挥手。";
  const movement = "小指弯了弯，孩子的手也跟着动了一下。";
  const replies = [opening, `*${cut}*\n*${scrap}*`, still, movement];
  const requests: ModelRequest[] = [];
  const started = deferred<void>(), release = deferred<void>();
  const fixture = createFixtureWithModel({
    async *stream(request) {
      const index = requests.length;
      requests.push(request);
      const text = replies[index]!;
      if (index === 1) {
        // 第二个动作的星号还没闭合，首段已经可以独立阅读。
        const split = text.indexOf(scrap) + 3;
        yield { type: "text_delta", text: text.slice(0, split) };
        started.resolve();
        await release.promise;
        yield { type: "text_delta", text: text.slice(split) };
      } else yield { type: "text_delta", text };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date("2030-06-18T09:00:00Z") });
  t.after(async () => { release.resolve(); await fixture.close(); });
  const { app, roleId, windowId } = fixture;
  const send = (content: string) => app.conversation.submitMessage(roleId, windowId,
    { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
  const page = () => app.services.messages.list(roleId, windowId, null, 20);
  setFaceToFace(fixture);
  send("*我递过片盘。*“断在片头了，还能接吗？”");
  await app.conversation.waitForIdle(roleId);
  send(hold);
  await started.promise;
  const live = page().activeReply;
  assert.ok(live?.segments?.[0]);
  assert.deepEqual(live.segments.map(s => [s.kind, s.text]), [["narration", cut]]);
  release.resolve();
  await app.conversation.waitForIdle(roleId);

  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story", storyAutoContinue: true });
  send(light);
  await app.conversation.waitForIdle(roleId);
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);

  const saved = page();
  const delivered = saved.items.filter(m => m.sender === "assistant" && m.status === "completed");
  assert.deepEqual(delivered.map(m => m.content), replies);
  const silent = saved.segments.filter(s => s.messageId !== delivered[0]!.messageId);
  assert.equal(silent[0]?.segmentId, live.segments[0].segmentId);
  assert.deepEqual(silent.map(s => [s.kind, s.text]), [cut, scrap, still, movement].map(text => ["narration", text]));
  const history = requests.at(-1)!.messages.filter(m => m.source?.messageId);
  assert.deepEqual(history.slice(-5).map(m => [m.role, m.content]), [
    ["assistant", opening], ["user", hold], ["assistant", replies[1]], ["user", light], ["assistant", still],
  ]);
});
