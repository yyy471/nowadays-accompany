import assert from "node:assert/strict";
import test from "node:test";
import type { StageEvidenceMessage } from "../../src/application/conversation/roleplay/stages/evidence.js";
import { supportsStageTransition } from "../../src/application/conversation/roleplay/stages/verification.js";

function turn(sequence: number, content: string, sender: StageEvidenceMessage["sender"] = "user"): StageEvidenceMessage {
  return { sequence, content, sender, message_id: String(sequence), round_key: String(Math.ceil(sequence / 2)),
    channel: "scene", created_at: "2026-01-01T10:00:00Z" };
}

function verify(trigger: string, text: string, sender: StageEvidenceMessage["sender"] = "user") {
  const rule = { ruleId: "rule-1", trigger, toStageId: "next", targetTitle: "下一步" };
  const messages = [turn(1, sender === "user" ? text : "然后呢？"), turn(2, sender === "assistant" ? text : "嗯。", "assistant")];
  return supportsStageTransition({
    rule, rules: [rule], messages, evidenceMessageIds: [sender === "user" ? "1" : "2"],
    freshAfterSequence: 0, stageEnteredAfterSequence: 0, anchorSequence: 2, receipts: [],
  });
}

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
  assert.equal(verify("用户向角色递交材料。", "我踢了你一脚。"), false);
  assert.equal(verify("用户与角色互相确认身份。", "我给你带饭。"), false);
});

test("否定条件和角色表态按本人分句核对，直接叙述对方行动及无关否定不受影响", () => {
  assert.equal(verify("用户未完成签字。", "我已经完成签字。"), false);
  assert.equal(verify("用户明确拒绝签字。", "我没拒绝签字。"), false);
  assert.equal(verify("用户明确拒绝签字。", "我签字了。"), false);
  assert.equal(verify("角色同意加入。", "我同意加入。"), false);
  assert.ok(verify("角色同意加入。", "你当面答应加入，我也同意。"));
  assert.ok(verify("用户签名。", "我确认并签了名，不是演习。"));
  assert.ok(verify("用户明确拒绝签字。", "我明确拒绝签字。"));
});

test("同轮确立的工具回执只支持其所属现场锚，角色复述和另一个执行的回执均不算", () => {
  const rule = { ruleId: "rule-1", trigger: "计时器已开始倒计时。", toStageId: "next", targetTitle: "计时" };
  const messages = [turn(1, "按之前的约定办。"), turn(2, "“计时器已开始倒计时。”", "assistant")];
  const check = (anchorSequence: number) => supportsStageTransition({
    rule, rules: [rule], messages, freshAfterSequence: 0, stageEnteredAfterSequence: 0, anchorSequence: 2,
    evidenceMessageIds: ["2"], receipts: [{ anchorSequence, tool: "clock", value: "计时器已开始，时长五分钟。" }],
  });
  assert.equal(check(4), false);
  assert.equal(check(2), true);
});
