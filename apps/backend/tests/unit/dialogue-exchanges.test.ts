import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import Database from "better-sqlite3";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import { userReplyEvidence } from "../../src/application/conversation/roleplay/continuity.js";
import { agreementHint } from "../../src/application/conversation/dialogue-continuity.js";
import { dialogueContinuity, recentDecisions, sceneHandoff, stageEntryLines } from "../../src/application/conversation/roleplay/continuity.js";
import { StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";
import { stripInlineVisibleTagsFromContinuation } from "../../src/application/conversation/agent-graph.js";
import { InlineThinkTagParser } from "../../src/domain/inline-think-tags.js";

const turn = (sequence: number, sender: "user" | "assistant", content: string,
  channel: "scene" | "phone" = "scene"): ConversationMessageView => ({
  sequence, sender, content, channel, status: sender === "user" ? "received" : "completed",
  messageId: "m" + sequence, windowId: "w", createdAt: "2026-12-16T06:00:00Z",
});
test("现场台词按发言来源核对，跨短信追问保留更正，不把表演和第三方消息当直接答复", () => {
  const scene = turn(1, "user", "*我收起相机，没有告诉她我想离开。* “合照我改主意了，先别拍。”");
  const reply = turn(2, "assistant", "*她把手机放回袋里。* “合照先不拍，听你的。”");
  const text = turn(3, "user", "群里在问合照。", "phone");
  const query = [turn(4, "user", "上次合照是谁说先别拍的？", "phone")];
  assert.deepEqual(userReplyEvidence([scene, reply, text], query), [
    { id: "m1", who: "用户现场输入", quotes: "“合照我改主意了，先别拍。”" },
  ]);
  const miss = (m: ConversationMessageView) => assert.deepEqual(userReplyEvidence([m, text], query), []);
  miss({ ...scene, sequence: 2, content: "*我听见社长喊：* “合照先不拍。”" });
  miss({ ...scene, sequence: 2, content: "*她读着别人的消息。* “他说‘合照不拍’。”" });
  miss({ ...scene, sequence: 2, content: "*我心想，合照先别拍。*" });
  miss({ ...scene, sequence: 2, status: "failed" });
  miss({ ...scene, sequence: 2, windowId: "elsewhere" });
  miss(reply);
  miss(scene);
  const ask = turn(2, "user", "我可以把合照寄给舅舅吗？", "phone");
  const next = [turn(4, "user", "*有人敲门。* “舅舅又问起了。怎么办？”")];
  assert.deepEqual(userReplyEvidence([ask, text], next), [
    { id: "m2", who: "用户当时的短信问句", quotes: ask.content },
  ]);
  assert.deepEqual(userReplyEvidence([{ ...ask, content: "妹妹问“我可以寄给舅舅吗？”" }, text], next), []);
  assert.deepEqual(userReplyEvidence([scene, reply, text], [turn(4, "user", "晚安。")]), []);
  assert.deepEqual(userReplyEvidence([scene, reply, text], [turn(5, "user", "上次合照呢？")]), []);
});

const scope = { checkingProgress: false, previousProposal: false, hasAgreement: false };
const history = [
  turn(1, "user", "我想换个演出地点。"),
  turn(2, "assistant", "*抬手。*“我想守着露天舞台。你来搬道具吗？”"),
  turn(3, "user", "好，但我只搬凳子。", "phone"),
  turn(4, "assistant", "重的归我。", "phone"),
  turn(5, "user", "刚发现时间不对，我不去了。", "phone"),
  turn(6, "assistant", "我再问问。", "phone"),
];

const current = (content: string) => [turn(7, "user", content)];
test("核对约定时分清现场、短信里的限定与撤回，角色自己的台词不能充当对方的答复", () => {
  const record = dialogueContinuity(history, current("昨天说好了什么？"), scope)!;
  assert.deepEqual(record.exchanges, [
    [1, "对方", "现场", history[0]!.content],
    [3, "对方", "短信", history[2]!.content],
    [5, "对方", "短信", history[4]!.content],
  ]);
  assert.equal(record.lastSpeaker, "assistant");
  assert.ok(record.changedChannel);
  for (const text of ["下雨了。", "我不想喝茶。", "明天我不要出门。", ""]) {
    assert.equal(dialogueContinuity(history, current(text), scope), undefined);
  }
  assert.equal(dialogueContinuity(history, [turn(9, "user", "最后答应什么？")], scope), undefined);
  assert.equal(dialogueContinuity(history, [{ ...current("最后答应什么？")[0]!, windowId: "x" }], scope), undefined);
});

test("同渠道保留口头主张及问句，跨渠道、演练和含括号条件的回答不抽出台词", () => {
  const ask = turn(3,"user","露天舞台的道具刚送来。");
  const speaker = turn(2, "assistant", "“我想守着露天舞台。你来搬道具吗？”");
  const rows = [history[0]!, speaker];
  assert.deepEqual(dialogueContinuity(rows, [ask], scope)?.exchanges.at(-1)?.[3], ["我想守着露天舞台。你来搬道具吗？"]);
  assert.equal(dialogueContinuity(rows, [{ ...ask, channel: "phone" }], scope), undefined);
  for (const text of ["（只要你去。）“去露天舞台。”", "“去露天舞台。”*她照着剧本念。*"]) {
    assert.equal(dialogueContinuity([history[0]!, {...speaker, content:text}], [ask], scope), undefined);
  }
});

test("同一位用户反复提起某个话题，不能当成本人已经表过态", () => {
  const rows = [turn(1, "user", "我在整理露天舞台的道具。"), turn(2, "assistant", "嗯。")];
  assert.equal(dialogueContinuity(rows, [turn(3, "user", "露天舞台的道具很多。")], scope), undefined);
  const changed = dialogueContinuity(rows, [turn(3, "user", "露天舞台的事我改主意了。")], scope);
  assert.equal(changed?.exchanges[0]?.[3], rows[0]!.content);
});

test("后续本人发言含转述或过长时，不以更早的片段替代，保留对方完整条件", () => {
  for (const content of ["小刘说：“我改主意了。”", "行。".repeat(280) + "但有个条件。"]) {
    const rows = [...history.slice(0,-1), turn(6, "assistant", content)];
    const record = dialogueContinuity(rows, current("后来呢？"), { ...scope, checkingProgress: true })!;
    assert.deepEqual(record.exchanges.map(q => q[0]), [1,3,5]);
    assert.equal(record.exchanges[1]![3], history[2]!.content);
  }
});

test("不越过消息断口、未完成回复、另一窗口或超长用户条件补出一份约定", () => {
  const last = history.at(-1)!;
  for (const row of [
    { ...last, sequence: 9 }, { ...last, status: "interrupted" }, { ...last, windowId: "other" },
    turn(6, "user", "可以".repeat(280) + "才怪。"),
  ]) assert.equal(dialogueContinuity([...history.slice(0,-1), row], current("昨天约定了什么？"), scope), undefined);
});

test("约定核对也不丢掉提议前的条件或把排练当作本人要求", () => {
  for (const preface of ["（只有你带生日礼物来。）", "*她照着剧本念。*", "*如果还有时间。*", "*仅限周五。*", "*她正在排练。*"]) {
    const rows = [turn(1, "assistant", preface + "“你来帮我搬道具吗？”"), turn(2, "user", "好。")];
    assert.equal(agreementHint(rows, ["昨天我答应了什么？"]), "");
  }
});

test("旧立场不能跨过缺失、中断、撤回、换窗或换渠道的消息", () => {
  const prior = history.slice(0, 2);
  const change = turn(3, "user", "我改主意了。");
  const current = turn(4, "assistant", "我再想想。");
  assert.deepEqual(recentDecisions(prior, "scene"), [prior[1]!.content]);
  assert.deepEqual(recentDecisions([...prior, change, { ...current, status: "interrupted" }], "scene"), []);
  for (const tail of [
    [current], [change, current], [{ ...change, content: "好。", windowId: "x" }, current], [history[2]!, current],
  ]) assert.deepEqual(recentDecisions([...prior, ...tail], "scene"), [current.content]);
});

test("阶段凭据存在短信更正、缺失、编辑、删除或旧版无摘要时，整组不摘录", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE stage_verification_candidates (role_id TEXT, window_id TEXT, anchor_message_id TEXT,
      card_revision INTEGER, status TEXT, evidence_message_ids_json TEXT);
      CREATE TABLE messages (message_id TEXT, window_id TEXT, sequence INTEGER, sender TEXT, channel TEXT,
        deleted_at TEXT, content TEXT, is_opening INTEGER);
      CREATE TABLE message_scene_snapshots (message_id TEXT, role_id TEXT, window_id TEXT, snapshot_json TEXT);
      INSERT INTO stage_verification_candidates VALUES ('r','w','m2',1,'applied','["m1","m2","m3"]');
      INSERT INTO message_scene_snapshots VALUES ('m2','r','w','{}');
      INSERT INTO messages VALUES ('m1','w',1,'user','scene',NULL,'第一句',0), ('m2','w',2,'assistant','scene',NULL,'回复',0);`);
    const store = new StageVerificationStore(db, "r");
    const sources = () => store.appliedSceneSources("w", "m2", 1);
    assert.deepEqual(sources(), []);
    const digest = createHash("sha256")
      .update(JSON.stringify(["m1", 1, "user", "scene", "第一句"]))
      .update(JSON.stringify(["m2", 2, "assistant", "scene", "回复"]))
      .update(JSON.stringify(["m3", 3, "user", "scene", "第三句"])).digest("hex");
    db.prepare("UPDATE message_scene_snapshots SET snapshot_json=?").run(JSON.stringify({ activationSourceHash: digest }));
    assert.deepEqual(sources(), []);
    db.exec("INSERT INTO messages VALUES ('m3','w',3,'user','phone',NULL,'第三句',0)");
    assert.deepEqual(sources(), []);
    db.exec("UPDATE messages SET channel='scene' WHERE message_id='m3'");
    assert.deepEqual(sources(), ["m1", "m3"]);
    assert.deepEqual(store.appliedSceneSources("w", "m2", 2), []);
    assert.deepEqual(new StageVerificationStore(db, "another").appliedSceneSources("w", "m2", 1), []);
    db.exec("UPDATE messages SET content='改写' WHERE message_id='m1'");
    assert.deepEqual(sources(), []);
    db.exec("UPDATE messages SET content='第一句' WHERE message_id='m1'");
    db.exec("UPDATE messages SET deleted_at='x' WHERE message_id='m3'");
    assert.deepEqual(sources(), []);
    db.exec("UPDATE messages SET deleted_at=NULL; UPDATE message_scene_snapshots SET snapshot_json='{}'");
    assert.deepEqual(sources(), []);
  } finally { db.close(); }
});

test("换卡只带入同一批可见现场来句，正文不得被裁成半个条件", () => {
  const rows = [...history, turn(7, "user", "已经是绿灯了。")];
  assert.deepEqual(stageEntryLines(rows, ["m7","m1"]), [history[0]!.content, rows.at(-1)!.content]);
  for (const id of ["m2", "m3", "已删除"]) assert.deepEqual(stageEntryLines(rows, ["m1", id]), []);
  assert.deepEqual(stageEntryLines([turn(1, "user", "重复".repeat(170))], ["m1"]), []);
});

test("首次承接只成对引用紧邻的正式现场，不能把中断或更正前的演出当作最新状态", () => {
  const pair = history.slice(0, 2);
  const next = [turn(3, "user", "接着呢？")];
  const sources = [history[0]!.content];
  assert.deepEqual(sceneHandoff(pair, next, ["m1"], "m2"), { sources, lastSceneReply: history[1]!.content, messageIds: ["m1", "m2"] });
  assert.deepEqual(sceneHandoff(history, current("后来呢？"), ["m1"], "m2"), { sources, messageIds: ["m1"] });
  assert.deepEqual(sceneHandoff(pair, current("接着呢？"), ["m1"], "m2"), { sources, messageIds: ["m1"] });
  assert.equal(sceneHandoff(pair, next, ["已删除"], "m2"), undefined);
  for (const reply of [
    { ...history[1]!, status: "interrupted" as const },
    turn(2, "assistant", "仅作参考。".repeat(100)),
    turn(2, "assistant", "我没去。", "phone"),
  ]) assert.deepEqual(sceneHandoff([history[0]!, reply], next, ["m1"], "m2"), { sources, messageIds: ["m1"] });
});

test("临时事实区在每个字符边界截开也不会送到下游，未开启时保留原文字面", () => {
  const source = '<nd-continuity>待定=尚无回音 [[nd:scene]]{}[[/nd:scene]]</nd-continuity>\r\n“我来问。”';
  for (let i = 0; i < source.length; i++) {
    const parser = new InlineThinkTagParser({ continuity: true });
    const result = parser.push(source.slice(0,i)).text + parser.push(source.slice(i)).text + parser.flush().text;
    assert.equal(result, "“我来问。”");
    const interrupted = new InlineThinkTagParser({ continuity: true });
    const partial = interrupted.push(source.slice(0,i)).text + interrupted.flush().text;
    assert.doesNotMatch(partial, /待定|尚无回音|nd:scene/u);
  }
  const normal = new InlineThinkTagParser();
  assert.equal(normal.push(source).text + normal.flush().text, source);
});

test("含属性、嵌套与跨片长尾空格的场记和普通思考标签独立过滤", () => {
  const think = '<think reason="' + "x".repeat(28) + '">甲</think>';
  const record = '<nd-continuity kind="fact">乙<nd-continuity>丙</nd-continuity>丁</nd-continuity' + " ".repeat(40) + ">";
  for (const enabled of [true, false]) {
    const parser = new InlineThinkTagParser({ enabled, continuity: true });
    const visible = [...(think + record + "正文")].map(c => parser.push(c).text).join("") + parser.flush().text;
    assert.equal(visible, (enabled ? "" : think) + "正文");
  }
});

test("Gemini 原生续轮跨块去除场记，不改变原生签名和工具。思考标签开关独立生效", () => {
  const tool = { functionCall: { name: "history_lookup", args: {} }, thoughtSignature: "signed" };
  const record = stripInlineVisibleTagsFromContinuation({
    protocol: "google-gemini", modelName: "gemini", baseUrl: "https://offline.invalid/v1", items: [
      { text: "<ND-CON" }, { text: "TINUITY>未证实 [[nd:scene]]{" }, { text: "</nd-continuity>\n答复" },
      { text: "<think>保留字面</think>" }, tool,
    ],
  }, { stripContinuityTags: true, stripThinkingTags: false, scene: {} });
  assert.deepEqual(record?.items, [{ text: "答复" }, { text: "<think>保留字面</think>" }, tool]);
});

test("continuation_protocols_remove_private_records", () => {
  for (const protocol of ["google-gemini", "anthropic-messages", "openai-responses"] as const) {
    for (const broken of [false, true]) {
      const texts = ["好<nd-cont", "inuity>秘密", broken ? "x".repeat(257) : "", "</nd-continuity>答"];
      const tool = { type: "function_call", name: "lookup", thoughtSignature: "signed" };
      const items = protocol === "google-gemini" ? texts.map(text => ({ text })) :
        protocol === "anthropic-messages" ? texts.map(text => ({ type: "text", text })) :
        texts.map(text => ({ type: "message", content: [{ type: "output_text", text }] }));
      const faults: string[] = [];
      let overflow = false;
      const result = stripInlineVisibleTagsFromContinuation({
        protocol, modelName: "offline", baseUrl: "https://offline.invalid/v1", items: [...items, tool],
      }, { stripContinuityTags: true, onFault: fault => faults.push(fault), onOverflow: () => { overflow = true; } });
      const wire = JSON.stringify(result);
      assert.doesNotMatch(wire, /秘密|nd-cont|xxx/u);
      assert.match(wire, /好/u);
      assert.equal(wire.includes("答"), true);
      assert.deepEqual(result?.items.at(-1), tool);
      assert.deepEqual(faults, []);
      assert.equal(overflow, broken);
    }
  }
});
