import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { groundMessageClaim } from "../../src/application/memory/memory-claim-evidence.js";
import { contactStopped } from "../../src/domain/share-contact.js";
import { publicPlayerText } from "../../src/domain/player-input.js";
import { playerBoundary } from "../../src/domain/scene-agreement.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { scheduleCreateSource } from "../../src/storage/conversation/autonomy-schedule-store.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

const call = (name: string, args: Record<string, string>): ModelEvent[] => [
  { type: "tool_call", name, arguments: args, callId: randomUUID() },
  { type: "completed", stopReason: "tool_calls" },
];

test("现场动作后的婉拒在独处分享时仍生效，后来的明确邀请能恢复联系", async t => {
  let time = Date.parse("2034-09-18T02:05:00Z");
  const answer: ModelEvent[] = [{ type: "text_delta", text: "“成。”" }, { type: "completed", stopReason: "stop" }];
  const notes = ["展柜的门轴修好了。", "失物处找到一把儿童花伞。"];
  const f = createFixture(notes.flatMap((content, i) => [answer,
    call("autonomy_share", { content, topicKey: i ? "失物处" : "展柜" }), answer]),
    { now: () => new Date(time), autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  for (const content of ["（我按亮了录音笔。）“今天先别联系我。”", "（我收起记录本。）“现在可以给我发消息了。”"]) {
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForQuiescent(roleId);
    const next = time + 42 * 60_000;
    app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(next).toISOString(), intent: "看看馆里的新鲜事" });
    time = next;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
  }
  const received = app.services.messages.list(roleId, windowId, 0, 20).items.map(m => m.content);
  assert.ok(!received.includes(notes[0]!));
  assert.equal(received.filter(m => m === notes[1]).length, 1);
  withStorage(f, ({ business: { db } }) => assert.deepEqual(db.prepare(
    "SELECT status,resolved_reason FROM proactive_share_candidates ORDER BY rowid").all(),
    [{ status: "cancelled", resolved_reason: "USER_STOPPED" }, { status: "delivered", resolved_reason: "DELIVERED" }]));
});

test("心声和念出的台词都不能恢复联系或创建委托，另说出的有效委托仍可办理", () => {
  const createdAt = "2034-01-18T04:00:00Z";
  const privateLine = { content: "（心声：晚饭前提醒我拿快递。可以联系我。）", createdAt };
  const performance = { content: "（我照着单子念）“可以联系我。提醒我拿快递。”", createdAt };
  for (const line of [privateLine, performance]) {
    assert.equal(scheduleCreateSource([line], "拿快递"), null);
    assert.ok(contactStopped([line, { content: "今天别给我发消息。", createdAt }], "有只箱子到了。", createdAt, "UTC"));
  }
  const yes = { content: "（我推开门）“提醒我把药箱带回去。”" };
  assert.equal(scheduleCreateSource([yes], "药箱带回去"), yes);
});

test("犹豫的原话仍能回忆，明确承担与否定式保证保留承诺性质和条件", () => {
  const kind = (body: string, text = body) => groundMessageClaim({ kind: "commitment", evidenceId: "from", text },
    { body, sender: "assistant", publishedReply: true }, [{ fromChar: 0, toChar: Array.from(body).length }], "许榕");
  for (const line of ["我再权衡两天。", "“我得先看看排班。”", "“嗯。”", "要我负责带队吗？"]) {
    const claim = kind(line);
    assert.equal(claim.kind, "shared_detail");
    assert.equal(claim.text, line);
  }
  const contingent = kind("要是桥通了，我保证替你领号。", "我保证替你领号");
  assert.equal(contingent.kind, "commitment");
  assert.ok(contingent.quoteContext?.includes("要是桥通了"));
  assert.equal(kind("“我答应不公开底价。”").kind, "commitment");
});

test("输入器的独立场记不遮住免打扰和重新邀请，附带条件的场记不能授意", () => {
  const createdAt = "2035-06-17T18:05:00Z";
  const line = (place: string, words: string) => ({ createdAt, content: publicPlayerText([
    { kind: "scene", text: place }, { kind: "speech", text: words },
  ]) });
  const hold = line("手工坊后院", "今晚别打扰我。");
  const ask = line("要是看完剧本", "现在可以联系我。");
  const resume = line("城南小巴", "可以发短信了。");
  const stopped = (...lines: typeof hold[]) => contactStopped(lines, "新窑开了。", createdAt, "UTC");
  assert.ok(stopped(hold));
  assert.ok(stopped(ask, hold));
  assert.ok(!stopped(resume, hold));
});

test("前置动作省略主语时仍听见当事人拒绝，念旁白和试戏都不能替本人解除限制", () => {
  const createdAt = "2032-05-17T19:04:00Z";
  const stopped = (...lines: string[]) => contactStopped(lines.map(content => ({ content, createdAt })),
    "教室的镜框装上了。", createdAt, "UTC");
  const pause = "（拧上墨水瓶的盖子。）“今晚先别给我发短信。”";
  assert.ok(stopped(pause));
  assert.ok(stopped("（照着纸条念）“现在可以给我发消息了。”", pause));
  assert.ok(!stopped("【场景：排练台词】“别联系我。”"));
  assert.ok(!stopped("“照常给我发消息。”", pause));
  assert.equal(playerBoundary({ userLines: ["（盖住签名册）“不要公开笔名。”"], roleName: "阿奎",
    reply: "“嗯？”", previous: "" }), "用户单方边界「不要公开笔名。」");
});

test("本人说话的语气和亲友转述不混用，解除限制与撤销许可都要求本人表态", () => {
  const createdAt = "2035-08-11T17:51:00Z";
  const hold = { content: "（我低声说）“今天不要再联系我。”", createdAt };
  const stopped = (content: string) => contactStopped([{ content, createdAt }, hold], "明早有热气球。", createdAt, "UTC");
  assert.ok(stopped("（我同事说）“照常联系我吧。”"));
  assert.ok(stopped("*我邻居大声说*“尽管发消息。”"));
  assert.equal(stopped("（我笑着说）“现在可以发消息了。”"), false);
  const old = "双方约好可以公布试飞路线。";
  const withdraw = (line: string) => playerBoundary({ roleName: "秦安", previous: old, userLines: [line], reply: "“风有点大。”" });
  assert.equal(withdraw("（我姐姐说）“我撤回同意。”"), undefined);
  assert.equal(withdraw("（我平静地回答）“我撤回同意。”"), "用户撤回同意「我撤回同意。」");
});
