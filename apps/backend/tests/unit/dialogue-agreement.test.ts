import assert from "node:assert/strict";
import test from "node:test";
import { agreementHint, recentPlayerEvidence } from "../../src/application/conversation/dialogue-continuity.js";
import type { ConversationMessageView } from "../../src/domain/conversation.js";

function message(sequence: number, sender: ConversationMessageView["sender"], content: string,
  properties: Partial<ConversationMessageView> = {}): ConversationMessageView {
  return {
    messageId: String(sequence), sequence, windowId: "main", createdAt: "2026-12-16T06:00:00Z",
    status: sender === "user" ? "received" : "completed", sender, content, ...properties,
  };
}

const proposal = message(1, "assistant", "*他把申请表放到一边。*“周五你替我去登记入场，好不好？”");
const reply = message(2, "user", "行，但我只能登记，布展不行。", { channel: "phone" });
const query = ["我当时答应了什么？"];

test("跨时追问只核对连续的用户原话，不拿角色的报价证明用户接受", () => {
  const query = "昨天说定了什么？";
  const offer = message(3, "assistant", "你还差我两块钱。");
  const history = [proposal, reply, offer];
  assert.match(recentPlayerEvidence(history, query), /只能登记，布展不行/u);
  assert.doesNotMatch(recentPlayerEvidence(history, query), /两块钱|好不好/u);
  assert.equal(recentPlayerEvidence(history, "今天天气真好。"), "");
  assert.equal(recentPlayerEvidence([proposal, { ...reply, sequence: 4 }], query), "");
  assert.equal(recentPlayerEvidence([reply, { ...offer, status: "interrupted" }], query), "");
  assert.equal(recentPlayerEvidence([{ ...reply, content: "明天".repeat(200) }], query), "");
});

test("换话题不催答，再次商量同一时段时才对照原话和回应", () => {
  const history = [
    proposal, message(2, "user", "我去给阳台上的花浇水。", { channel: "phone" }),
    message(3, "assistant", "再等等，土还是湿的。"), message(4, "user", "水壶放哪儿？"),
    message(5, "assistant", "放地上。"),
  ];
  assert.equal(agreementHint(history, []), "");
  assert.equal(agreementHint(history, ["今晚吃什么？"]), "");
  assert.equal(agreementHint(history, ["周五会下雨。"]), "");
  assert.equal(agreementHint(history, ["答应我，以后早点睡。"]), "");
  assert.equal(agreementHint(history, ["下周的事情，最后谈妥了吗？"]), "");
  assert.match(agreementHint(history, ["我说过我负责登记吗？"]), /周五你替我/u);
  const cue = agreementHint(history, ["周五下午我有空，", "要不要跟我去试试新店？"]);
  assert.ok(cue.startsWith("【约定核对】"));
  assert.ok(cue.length <= 260);
  assert.match(cue, /角色本人.*现场.*周五你替我.*用户.*短信.*我去给阳台.*换话题.*无需催问/u);
  assert.doesNotMatch(cue, /申请表|水壶/u);
});

test("有条件的应允和明确拒绝都按当事人原话提供，不替人判断同意与否", () => {
  const cue = agreementHint([proposal, reply], query);
  assert.match(cue, /我只能登记，布展不行。/u);
  assert.doesNotMatch(cue, /尚未同意|已经答应/u);
  assert.match(agreementHint([proposal, message(2, "user", "不行，我有别的安排。")], query), /不行，我有别的安排。/u);
  const reversed = agreementHint([
    message(1, "user", "能不能替我订车票？", { channel: "phone" }),
    message(2, "assistant", "*他低头翻着日历。*“行，只订去程。”"),
  ], ["你答应的车票是哪一趟？"]);
  assert.match(reversed, /用户.*短信.*车票.*角色本人.*现场.*只订去程/u);
  assert.doesNotMatch(reversed, /低头/u);
});

test("追问某一件旧事时优先匹配主题，不把最近另一次请求混进来", () => {
  const history = [
    proposal, reply, message(3, "assistant", "你能不能帮我找一下家里的钥匙？"),
    message(4, "user", "晚点再找。"),
  ];
  const cue = agreementHint(history, ["周五登记入场，我当时答应什么了？"]);
  assert.match(cue, /只.*登记/u);
  assert.doesNotMatch(cue, /钥匙|晚点/u);
  assert.equal(agreementHint(history, query), "");
});

test("用户描述角色需求不等于答应帮忙，角色随后改口时保留实际答复和新要求", () => {
  const cue = agreementHint([
    message(1, "user", "你想找人替你去车站搬东西。你打算怎么跟我开口？"),
    message(2, "assistant", "“要是有空，能不能帮我去车站？明天有两箱书要搬。”*他挠挠头。*“" +
      "先看看时间吧。".repeat(24) + "不过你不用特意绕路。”"),
    message(3, "user", "我得先问公司能否请假。", { channel: "phone" }),
    message(4, "assistant", "那就不用了，我自己搬。"),
    message(5, "user", "外面下雨了。"),
    message(6, "assistant", "嗯。"),
  ], ["昨晚咱们谈成了什么？"]);
  assert.match(cue, /用户.*得先问公司.*角色本人.*不用了，我自己搬/u);
  assert.doesNotMatch(cue, /替你去车站/u);
});

test("后续引用、更正和连发的补充条件不能被旧的肯定答复遮住", () => {
  const agreed = [proposal, message(2, "user", "好。")];
  const history = [...agreed, message(3, "assistant", "那我等你。")];
  const change = message(4, "user", "我改主意了，周五登记自己去吧。");
  const linked = message(4, "user", "那件事取消。", { references: [{
    targetKind: "message", referenceId: "reply", ordinal: 1, messageId: "2",
    fileName: null, attachmentId: null, kind: null, locator: null, excerpt: null,
  }] });
  assert.match(agreementHint([...history, change], query), /好。.*改主意.*改口优先/u);
  assert.match(agreementHint([...history, linked], query), /好。.*那件事取消/u);
  assert.match(agreementHint([...agreed, message(3, "user", "但不要替我安排往返。")], query), /好。.*但不要/u);
  assert.equal(agreementHint([...history, message(4, "user", "我不去了。")], query), "");
  assert.equal(agreementHint([...history, message(4, "user", "我改主意了。")], query), "");
});

test("不把旁白、他人转述或跨中断、删除、窗口的相邻消息当作双方问答", () => {
  for (const content of ["*你替我登记吗？*“我回来了。”", "路人：“你替我登记吧。”", "他问：“你替我登记吗？”"]) {
    assert.equal(agreementHint([message(1, "assistant", content), reply], query), "");
  }
  assert.equal(agreementHint([message(1, "assistant", "路人：“你替我登记吗？”", {channel:"phone"}), reply], query), "");
  for (const status of ["interrupted", "generating", "failed"]) {
    assert.equal(agreementHint([{ ...proposal, status }, reply], query), "");
    assert.equal(agreementHint([proposal, reply, message(3, "assistant", "等下。", { status })], query), "");
  }
  assert.equal(agreementHint([proposal, { ...reply, sequence: 3 }], query), "");
  assert.equal(agreementHint([proposal, { ...reply, windowId: "other" }], query), "");
});

test("过长的回应或含有其他限制的长篇不能截短为已同意", () => {
  assert.equal(agreementHint([proposal, message(2, "user", "好，" + "等我想想。".repeat(50) + "我办不到。")], query), "");
  const long = message(1, "assistant", "“周五你来登记吧。”*他提笔。*“" + "已经开门。".repeat(40) + "不用来了。”");
  assert.equal(agreementHint([long, reply], query), "");
});
