import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import { replayDialogueFacts } from "../../src/domain/dialogue-facts.js";
import { dialogueFactState, hasFactUpdate, renderDialogueFacts } from "../../src/application/conversation/roleplay/fact-state.js";
import { createEmptyWindowSceneState, formatSceneStateForPrompt } from "../../src/domain/scene-ledger.js";

const line = (sequence: number, content: string, sender: "user" | "assistant" = "user",
  channel: "scene" | "phone" = "scene"): ConversationMessageView => ({
  sequence, content, sender, channel, windowId: "w", messageId: "raw-" + sequence,
  createdAt: "2026-12-16T05:00:00Z", status: sender === "user" ? "received" : "completed",
});
const review = { progress: true, stageEntry: false, previousProposal: false, gap: true };
const pending = (at: number) => [line(at, "昨天到底说定了什么？")];
const replay = (...rows: ConversationMessageView[]) => replayDialogueFacts("w", rows, true);
const fact = (content: string) => replay(line(1, content)).records[0]!;

test("表态、当场行动、下游结果按出处分别保存，无证据不能从已知的一项推进另一项", () => {
  const state = replay(
    line(1, "我只负责送样，不管验收。", "user", "phone"),
    line(2, "这就算你送完了。", "assistant"),
    line(3, "我正在打包。"),
    line(4, "我把样品交给门卫了。"),
    line(5, "我已经核实过验收通过。"),
  );
  assert.deepEqual(state.records.map(r => [r.commitment, r.action, r.result]), [
    ["limited", "unknown", "unknown"], ["unknown", "unknown", "unknown"], ["unknown", "started", "unknown"],
    ["unknown", "observed", "unknown"], ["unknown", "unknown", "confirmed"],
  ]);
  assert.deepEqual(state.records[0]!.source, { quote: "我只负责送样，不管验收。", messageId: "raw-1",
    sequence: 1, channel: "phone", speaker: "user", form: "input" });
  assert.deepEqual(state.gap, { after: 5, action: "unknown", result: "unknown" });
  assert.equal(fact("我刚核实过，名单里没有他。").result, "negative");
  assert.equal(replayDialogueFacts("w", [line(1, "我同意。")], false).gap, null);
});

test("部分应允、拒绝和后来撤回分开记录，早期立场不作为最终定论", () => {
  const rows = [
    line(1, "你能替我去登记吗？", "assistant"), line(2, "好。", "user", "phone"),
    line(3, "我改主意了，取消这次安排。", "user", "phone"),
  ];
  const state = replay(...rows);
  assert.equal(state.records[0]?.statement, "proposal");
  assert.equal(state.records[0]?.responseSequence, 2);
  assert.equal(state.records[1]?.commitment, "accepted");
  assert.equal(state.records[1]?.proposalSequence, 1);
  assert.equal(state.records[1]?.recheckAt, 3);
  assert.equal(state.records[2]?.commitment, "withdrawn");
  assert.equal(fact("我不去了。").commitment, "declined");
  assert.equal(fact("要等公司批下来，我才能去。").commitment, "conditional");
  assert.equal(fact("我答应明天去取，只取，不贴。").commitment, "limited");
  assert.equal(fact("我只同意你看一眼。").commitment, "unknown");
  assert.equal(replay(line(1, "你能去吗？还是我去？", "assistant"), rows[1]!).records[1]?.proposalSequence, undefined);
  const view = dialogueFactState(rows, pending(4), review)!;
  assert.match(renderDialogueFacts(view)!, /旧表态，须核对第3条.*撤回/u);
});

test("前一阶段台词与异渠道应答不单列为现在的承诺，保留对方完整的当时条件", () => {
  const rows = [line(1, "临时需要人帮忙。"), line(2, "你可以周末早上来吗？", "assistant"),
    line(3, "好。", "user", "phone"), line(4, "之后我还有事。", "user", "phone")];
  for (const stageEntry of [false, true]) {
    const reply = stageEntry ? pending(5) : [line(5, "后来呢？", "user", "phone")];
    const state = dialogueFactState(rows, reply, { ...review, stageEntry })!;
    assert.deepEqual(state.records.map(r => r.source.sequence), [1, 4]);
    assert.doesNotMatch(renderDialogueFacts(state)!, /早上来|发言者应允/u);
  }
});

test("引用、否定、待核实或带条件的发言不能提升为肯定的承诺或已证实的结果", () => {
  const ask = line(1, "你来负责接送吗？", "assistant");
  for (const text of [
    "我来不了。", "好，抱歉我去不了。", "我确认一下他有没有签收。", "我确认不了订单。",
    "小陶在群里写道：\n我来负责摄影。", "小陶：我答应。", "据说我已经完成了。", "我答应过吗？",
    "我听说门卫已经收到了。", "如果我已经完成了呢？", "I agree if you come.", "I haven't agreed.",
    "老李说，我已经完成了。", "我刚收到他发来的消息，快递已经完成派送。", "我答应的前提是先看样品。",
    "我愿意才怪。", "我答应也得先看时间。", "我把包放下了。已经完成交接。", "我刚到，别人已经完成了。",
    "我刚差点就签了。", "我刚听小林说是他亲眼确认的。", "我答应帮忙的话得先请假。", "我愿意去，得先看排班。",
    "我正要开始打包。", "I have almost finished.",
  ]) {
    const r = replay(ask, line(2, text)).records[1]!;
    assert.notEqual(r.commitment, "accepted", text);
    assert.equal(r.proposalSequence, undefined, text);
    assert.equal(r.result, "unknown", text);
    assert.equal(r.action, "unknown", text);
  }
});

test("能力、经历问句不产生约定，事后更正即使语气委婉也要复核此前应允", () => {
  for (const question of ["你能看见吗？", "你去过公园吗？", "天气好不好？", "Can you see me?"]) {
    const pair = replay(line(1, question, "assistant"), line(2, "可以。")).records;
    assert.equal(pair[1]?.commitment, "unknown");
    assert.equal(pair[0]?.responseSequence, undefined);
  }
  const changed = replay(line(1, "我答应去登记。"), line(2, "知道了。", "assistant"),
    line(3, "更正一下，我临时有事去不了。"));
  assert.equal(changed.records[0]?.recheckAt, 3);
  assert.equal(changed.records[2]?.statement, "revision");
  assert.equal(replay(line(1, "*我把书放下。小陈接过书签了名。*", "assistant")).records[0]?.action, "unknown");
});

test("传闻、转达的答复和亲眼所见分别保留，前两者不成为本人见证或自己的行动", () => {
  const state = replay(line(1, "我听队友说，名单上好像有我们。"),
    line(2, "办公室回信说，只收到了表格。", "user", "phone"),
    line(3, "负责人当着我们的面贴出了名单。"), line(4, "假设对方回信说，明天能参加。"));
  assert.deepEqual(state.records.map(r => [r.statement, r.action, r.result]), [
    ["hearsay", "unknown", "unknown"], ["relayed", "unknown", "unknown"],
    ["statement", "observed", "unknown"], ["hypothesis", "unknown", "unknown"],
  ]);
  assert.match(renderDialogueFacts(state)!, /传闻，内容未证实.*转达的答复.*现场动作.*设想或表演/u);
  assert.equal(fact("如果回信说已经完成了呢？").result, "unknown");
});

test("按渠道隐藏修订后，依赖它的应答和提议不留下孤立编号", () => {
  const rows = [line(1, "你能帮我拿花吗？"), line(2, "好。", "assistant"),
    line(3, "明天下午。", "user", "phone"), line(4, "我不去了。", "assistant", "phone")];
  const visible = dialogueFactState(rows, pending(5), review)!;
  assert.deepEqual(visible.records.map(r => r.source.sequence), [3]);
  assert.doesNotMatch(renderDialogueFacts(visible)!, /答复见|发言者应允/u);
});

test("角色自己说做完了只证明说过这句话，当场动作与短信发言不混用", () => {
  const said = replay(line(1, "“我刚刚已经完成了。”", "assistant")).records[0]!;
  assert.equal(said.source.form, "speech");
  assert.equal(said.result, "unknown");
  assert.equal(replay(line(1, "我已经完成了。", "user", "phone")).records[0]?.result, "unknown");
  const rows = [line(1, "现在开始。"), line(2, "*我把灯按亮了。*", "assistant")];
  assert.equal(replay(...rows).records[1]?.action, "observed");
  const phone = dialogueFactState(rows, [line(3, "后来呢？", "user", "phone")], review)!;
  assert.doesNotMatch(renderDialogueFacts(phone)!, /灯按亮/u);
  const revised = replay(line(1, "你能来值班吗？"), line(2, "我答应值班。", "assistant"),
    line(3, "周日六点。"), line(4, "*我摇摇头。*“我不去了，另找人。”", "assistant"));
  assert.ok(!revised.records.some(r => r.commitment === "accepted"));
});

test("短答与问题整体保留。预算不足、引用、缺号和长条件不会让半句话进入事实块", () => {
  const rows = [line(1, "早安。"), line(2, "你来负责值班吗？", "assistant"), line(3, "好。"),
    ...Array.from({ length: 9 }, (_, i) => line(i + 4, "天晴了。", i % 2 === 0 ? "assistant" : "user"))];
  const state = dialogueFactState(rows, pending(13), review)!;
  assert.equal(state.records[0]?.source.sequence, 2);
  assert.equal(state.records[1]?.proposalSequence, 2);
  assert.match(renderDialogueFacts(state)!, /负责值班.*回应第2条/u);
  assert.equal(dialogueFactState(rows, pending(14), review), undefined);
  const long = Array.from({ length: 4 }, (_, i) => line(i + 1, "好".repeat(225) + "但现在不行。"));
  assert.equal(renderDialogueFacts(dialogueFactState(long, pending(5), review)!), undefined);
  for (const middle of [{ ...line(3, "好。"), status: "interrupted" }, line(3, "行".repeat(281)),
    { ...line(3, "好。"), windowId: "other" }, line(2, "好。")]) {
    const s = dialogueFactState([...rows.slice(0, 2), middle, line(4, "回家了。")], pending(5), review)!;
    assert.ok(s.records.every(r => r.source.sequence >= 4));
  }
});

test("跨日未被接话的旧经历只在话题相关或明确追问时进入提示", () => {
  const rows = [line(1, "我已经核实过装订后的页码。")];
  assert.equal(dialogueFactState(rows, [line(2, "帮我选一件礼物。")], review), undefined);
  assert.equal(dialogueFactState(rows, [line(2, "请问装订要多少钱？")], review), undefined);
  assert.equal(dialogueFactState(rows, [line(2, "午饭要不要吃面？")], review), undefined);
  assert.equal(dialogueFactState(rows, [line(2, "午饭吃什么？", "user", "phone")], review), undefined);
  assert.ok(dialogueFactState(rows, [line(2, "有结果了吗？")], review));
  assert.ok(dialogueFactState(rows, [line(2, "装订后的页码对得上吗？")], review));
});

test("普通问句或一段意向不足以重复注入，出现确切来源、变更、行动或限定再提升", () => {
  const talk = [line(1, "窗外是什么？"), line(2, "我想去看看。", "assistant")];
  assert.equal(hasFactUpdate(replay(...talk)), false);
  for (const content of ["可能会下雨。", "也许再淡一点更好。", "我好像有点饿了。", "你听说过越剧吗？"]) {
    for (const speaker of ["user", "assistant"] as const) {
      assert.equal(hasFactUpdate(replay(line(1, content, speaker))), false, content);
    }
  }
  assert.equal(hasFactUpdate(replay(line(1, "你能替我去吗？", "assistant"))), false);
  assert.equal(hasFactUpdate(replay(line(1, "你能替我去吗？", "assistant"), line(2, "好。"))), true);
  for (const extra of ["我只能问一下。", "撤回刚才的话。", "听说他回来了。", "窗口回信说批准了。", "我正在打包。"]) {
    assert.ok(hasFactUpdate(replay(...talk, line(3, extra))), extra);
  }
});

test("直聊目标中应允之后的履行情况仍未知，其他使用方保持既有投影", () => {
  const scene = createEmptyWindowSceneState("chat");
  scene.goals.push({ title: "归还", progress: "同意明天归还", status: "active",
    lastStep: { sequence: 4, source: "user", step: "accepted" } });
  assert.match(formatSceneStateForPrompt(scene, { directDialogue: true }), /已应允，是否履行未知/u);
  assert.match(formatSceneStateForPrompt(scene), /已应允，未履行/u);
});

test("中英文的意愿、所属、问话和未行动不能因为体貌或助动词升级为现场履行", () => {
  for (const quote of ["我已经想好去爬山了。", "我已经决定去看展了。", "我已经确认了自己出发的意愿。",
    "I have decided to sign.", "I have yet to choose a route.", "I have a question.", "I just need a minute.",
    "I have mixed feelings.", "I have unopened letters.", "I have unfinished business.",
    "我已经有了一个想法。", "我已经在脑海里想象了这一幕。", "我已经在梦里来过这里三次了。"]) {
    const record = fact(quote);
    assert.equal(record.action, "unknown", quote);
    assert.equal(record.result, "unknown", quote);
    assert.equal(hasFactUpdate(replay(line(1, quote))), false, quote);
  }
  assert.equal(fact("我已经决定出发。").statement, "intention");
  assert.equal(fact("I have signed the map.").action, "observed");
  assert.equal(fact("I just checked the parcel.").action, "observed");
  assert.equal(fact("I have unlocked the gate.").action, "observed");
  assert.equal(fact("我已经把决定书放在桌上了。").action, "observed");
  assert.equal(fact("我已经确认了收件地址。").result, "confirmed");
});
