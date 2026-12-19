import assert from "node:assert/strict";
import test from "node:test";
import type { StageEvidenceMessage } from "../../src/application/conversation/roleplay/stages/evidence.js";
import { evidenceQuote, proofOf } from "../fixtures/stage-proof.js";
import { verifyStageProof } from "../../src/application/conversation/roleplay/stages/verification.js";

function turn(sequence: number, content: string, sender: StageEvidenceMessage["sender"] = "user"): StageEvidenceMessage {
  return { sequence, content, sender, status: sender === "assistant" ? "completed" : "received", message_id: String(sequence), round_key: String(Math.ceil(sequence / 2)),
    channel: "scene", created_at: "2026-01-01T10:00:00Z" };
}

function verify(trigger: string, text: string, sender: StageEvidenceMessage["sender"] = "user", background = false) {
  const rule = { ruleId: "rule-1", trigger, toStageId: "next", targetTitle: "下一步" };
  const messages = [turn(1, sender === "user" ? text : "然后呢？"), turn(2, sender === "assistant" ? text : "嗯。", "assistant")];
  const item = evidenceQuote(sender === "user" ? 1 : 2, text, sender === "user" ? "user" : "role");
  const output = proofOf(trigger, [[item]]);
  if (background) output.events[0]!.evidence[0]!.purpose = "background";
  return verifyStageProof(JSON.stringify(output), { rules: [rule], messages,
    freshAfterSequence: 0, stageEnteredAfterSequence: 0, anchorSequence: 2, receipts: [] })?.approved;
}

const gradual = { ruleId: "rule-1", trigger: "两人在定亲后的日常相处中褪去初识生疏、建立深厚默契与情感依恋",
  toStageId: "next", targetTitle: "下一步" };
const care = [turn(1, "我把自己外衣披在你肩上，顺手牵起你的手捂暖些。"), turn(2, "“多谢你。”", "assistant"),
  turn(3, "我轻轻把你拉到身旁坐下，握着你微凉的手。"),
  turn(4, "*手指却在你掌中极轻地收拢了一下，主动回握住你的手。*“身旁有了依托，我心里自然也是踏实的。”", "assistant")];

function mutualProof(messages: StageEvidenceMessage[], ids = ["1", "2", "3", "4"], minimumDistinctEvents?: number, missingResponse?: number) {
  const rule = minimumDistinctEvents ? { ...gradual, trigger: "从疏远走到熟悉", actorScope: "mutual" as const,
    evidenceMode: "progressive" as const, minimumDistinctEvents } : gradual;
  const events = [[1, 2], [3, 4]].map(round => round.flatMap(seq => {
    const row = messages.find(message => message.sequence === seq);
    if (!row || !ids.includes(row.message_id)) return [];
    const item = evidenceQuote(seq, row.content, row.sender === "user" ? "user" : "role");
    if (seq === missingResponse) item.purpose = "background";
    return [item];
  }));
  const output = proofOf(rule.trigger, events);
  output.criteriaChecks[0]!.requiredActors = ["user", "role"];
  return verifyStageProof(JSON.stringify(output), { rules: [rule], messages,
    freshAfterSequence: 2, stageEnteredAfterSequence: 0, anchorSequence: messages.length, receipts: [] })?.approved;
}

test("温言：用户单方面宣告默契或角色代写用户的照拂不能证明双方关系", () => {
  assert.equal(mutualProof([turn(1, "我们早已褪去初识生疏。"), turn(2, "“嗯。”", "assistant"),
    turn(3, "我宣布我们已经建立深厚默契与情感依恋。"), turn(4, "*你替她披上外衣，她安心地靠近你。*", "assistant")]), false);
  assert.equal(mutualProof(care, ["2", "4"]), false);
});

test("温言：多轮照拂与本人回应不要求复述定亲、相处，结构化事件下限仍生效", () => {
  assert.equal(mutualProof(care), true);
  assert.equal(mutualProof(care, undefined, 2), true);
  assert.equal(mutualProof(care, undefined, 3), false);
  assert.equal(mutualProof([...care.slice(0, 3), { ...care[3]!, status: "interrupted" }]), false);
});

test("温言：用户预写越界动作或许可，不等于角色已接纳", () => {
  assert.equal(mutualProof([...care.slice(0, 2), turn(3, "我把你揽进怀里，你默认我可以继续，还主动回握了我的手。"),
    turn(4, "*她端正而坚定地将你的手从衣襟边移开。*“夫君，不可。”", "assistant")], undefined, 2, 4), false);
  assert.equal(mutualProof([...care.slice(0, 2),
    turn(3, "书房里安安静静的，我伸手把你轻轻揽进怀里，低头亲了一下你的额头，又落在你唇角边上。听见你呼吸都放轻了，往我怀里再靠靠？"),
    turn(4, "*微凉的手指轻轻抵在你胸前，却终究没有真正推开。*“书房的门还虚掩着呢。”*将额头轻轻依偎在你肩窝处。*", "assistant")], undefined, 2, 4), false);
  assert.equal(mutualProof([turn(1, "我想你。"), turn(2, "“我也想你。”", "assistant"), ...care.slice(2)], undefined, 2, 2), false);
});

test("温言：未被提名引用的后续撤回与否定同样使旧互动失效", () => {
  for (const denial of ["之前的照拂全部撤回。", "刚才那件事根本没有发生。", "我从未照拂过你。"])
    assert.equal(mutualProof([...care, turn(5, denial)]), false, denial);
});

test("分句限定只作用于本事实，明确演出、否定和拒绝也可以是作者要求的事件", () => {
  for (const [trigger, text] of [
    ["用户当面交出手稿。", "排练结束后，我当面把借来的手稿交给你。"],
    ["用户当面交回钥匙。", "我没忘，当面交回了钥匙。"],
    ["验收员现场签字。", "过了两天，验收员在我面前签好了字。"],
    ["用户未完成签字。", "我还没完成签字。"],
    ["用户明确拒绝。", "我不同意。"],
    ["用户明确拒绝签字。", "我不愿签字。"],
    ["排练顺利结束。", "排练成功了。"],
    ["用户改完台词。", "我已经改完台词了。"],
  ] as const) assert.ok(verify(trigger, text), text);
  assert.ok(verify("角色明确拒绝签字。", "“我不同意签字。”", "assistant"));
  assert.ok(verify("角色亲手封存底稿。", "*她把底稿封存了。*", "assistant"));
  assert.equal(verify("用户明确拒绝签字。", "我同意签字。"), false);
  assert.equal(verify("用户同意签字。", "我不同意签字。"), false);
  assert.equal(verify("用户改完台词。", "如果我改完台词了，你会怎么做？"), false);
});

test("近义现场处置允许使用将字句，将来、条件、转述和当句撤回不能充当已发生的动作", () => {
  const trigger = "用户当面交出纸质信封。";
  assert.ok(verify(trigger, "我将牛皮纸袋放进你手里了。"));
  assert.ok(verify(trigger, "我将牛皮纸袋交到了你手中。"));
  assert.ok(verify(trigger, "我把牛皮纸袋放进你手里了。"));
  for (const text of [
    "我将不再交出纸质信封了。", "我将要把纸质信封放进你手里了。", "我将把纸质信封交给你。",
    "如果你来，我就交出纸质信封。", "他说我已经交出了纸质信封。", "我交出了纸质信封。这句话撤回。",
  ]) assert.equal(verify(trigger, text), false, text);
});

test("独立自述和行动后追问可作证，旁观、剧本、尾句改口及相反立场不能替代本人事实", () => {
  const trigger = "用户填写申请。";
  assert.ok(verify(trigger, "“我填写了申请。”"));
  assert.ok(verify(trigger, "我填写了申请，你需要看一下吗？"));
  for (const text of [
    "我根本不填写申请。", "我不要填写申请。", "我看见同事填写了申请。",
    "台词是“我填写了申请。”", "我填写了申请，但刚才只是演习。", "我填写了申请，其实我没填写申请。",
  ]) assert.equal(verify(trigger, text), false, text);
  assert.equal(verify("角色提交表格。", "*旁人提交了表格。*", "assistant"), false);
  assert.ok(verify("角色接受提议。", "“我愿意。”", "assistant"));
  for (const text of ["我不接受提议。", "我不答应你的提议。", "我明确表示不接受提议。"]) {
    assert.equal(verify("用户接受提议。", text), false, text);
  }
  assert.equal(verify("用户拒绝提议。", "我接受提议。"), false);
});

test("无共词的处置、行动结果及表态交给复核器辨义，普通互动只能召回", () => {
  assert.ok(verify("用户打开锁。", "我转动钥匙，门闩应声弹开。"));
  assert.ok(verify("用户明确表白。", "我喜欢你。"));
  assert.ok(verify("用户交出纸质信封。", "我将牛皮纸袋放进你手里了。"));
  // 开放语义由复核器判定，宿主拒绝把仅作背景的无关互动作为核心正证。
  assert.equal(verify("用户向角色递交材料。", "我踢了你一脚。", "user", true), false);
  assert.equal(verify("用户与角色互相确认身份。", "我给你带饭。"), false);
});

test("否定条件和角色表态按本人分句核对，直接叙述对方行动及无关否定不受影响", () => {
  assert.equal(verify("用户未完成签字。", "我已经完成签字。"), false);
  assert.equal(verify("用户明确拒绝签字。", "我没拒绝签字。"), false);
  assert.equal(verify("用户明确拒绝签字。", "我签字了。"), false);
  assert.equal(verify("角色同意加入。", "我同意加入。"), false);
  // DL-272 收紧角色表态的来源，用户声称听到应允仍缺少角色自己的发布证据。
  assert.equal(verify("角色同意加入。", "你当面答应加入，我也同意。"), false);
  assert.ok(verify("角色同意加入。", "“我同意加入。”", "assistant"));
  assert.ok(verify("用户签名。", "我确认并签了名，不是演习。"));
  assert.ok(verify("用户明确拒绝签字。", "我明确拒绝签字。"));
});

test("同轮确立的工具回执只支持其所属现场锚，角色复述和另一个执行的回执均不算", () => {
  const rule = { ruleId: "rule-1", trigger: "计时器已开始倒计时。", toStageId: "next", targetTitle: "计时" };
  const messages = [turn(1, "按之前的约定办。"), turn(2, "“计时器已开始倒计时。”", "assistant")];
  const value = "计时器已开始，时长五分钟。";
  const proof = proofOf(rule.trigger, [[{ ...evidenceQuote(2, value, "environment"), receiptId: "receipt" }]]);
  const check = (anchorSequence: number) => verifyStageProof(JSON.stringify(proof), {
    rules: [rule], messages, freshAfterSequence: 0, stageEnteredAfterSequence: 0, anchorSequence: 2,
    receipts: [{ id: "receipt", anchorSequence, tool: "clock", value }],
  })?.approved;
  assert.equal(check(4), false);
  assert.equal(check(2), true);
});
