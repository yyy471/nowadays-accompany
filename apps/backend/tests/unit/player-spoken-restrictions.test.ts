import assert from "node:assert/strict";
import test from "node:test";
import { reviewShare } from "../../src/domain/proactive-share.js";
import { agreementText, playerBoundary } from "../../src/domain/scene-agreement.js";

const evidence = (text: string, previous = "") => ({
  userLines: [text], previous, roleName: "青禾", reply: "好。",
});
const review = (...messages: string[]) => reviewShare({
  candidateId: "draft", executionId: "turn", roleId: "actor", preferredChannel: "phone", status: "pending",
  conversationRevision: 3, sourceEvidenceIds: [], createdAt: "2026-08-08T11:19:00Z", topicKey: "晚霞", content: "江面上好大一片晚霞。",
}, {
  now: "2026-08-08T11:20:00Z", timeZone: "Asia/Shanghai", revision: 3, pendingUser: false, edited: false, typing: false,
  recent: messages.map(content => ({ sender: "user", content })),
});

test("场记后直说撤回，保留无关约定，未加引号的答复不能增授新权限", () => {
  const schedule = "双方说定（用户提议「周末在南门碰面。」，角色应允「好。」）";
  const permission = "双方说定（用户提议「我允许你分享画稿。」，角色应允「好。」）";
  assert.equal(playerBoundary(evidence("【场景：午后，版画室】我撤回同意。", permission + "\n" + schedule)),
    schedule + "\n用户撤回同意「我撤回同意。」");
  const quote = "以后你可以公开我的画稿。";
  assert.equal(agreementText(evidence("【场景：展厅】" + quote), { source: "U1", quote, reply: "好。" }), undefined);
});

test("独立问句不吞掉后面的传播限制和免打扰，也不能借此解除免打扰", () => {
  assert.equal(playerBoundary(evidence("录完了吗？ 别再转发给别人。")), "用户单方边界「别再转发给别人。」");
  const stopped = { status: "cancelled", reason: "USER_STOPPED" };
  assert.deepEqual(review("还在线吗？今晚别主动联系我。"), stopped);
  assert.deepEqual(review("【场景：自习室】今天别给我发短信。"), stopped);
  assert.deepEqual(review("你回家了吗？可以联系我。", "今晚不要联系我。"), stopped);
});

test("问句本身、代述、条件和他人要求不成为玩家限制", () => {
  for (const text of ["今天别给我发消息？", "她说：“下班了吗？今晚别给我发消息。”",
    "如果赶不上车怎么办？今晚别给我发消息。", "【场景：台词排练】散场了吗？今晚别给我发消息。",
    "我姐姐让我别再发给别人。"]) {
    assert.equal(playerBoundary(evidence(text)), undefined, text);
    assert.equal(review(text), undefined, text);
  }
});
