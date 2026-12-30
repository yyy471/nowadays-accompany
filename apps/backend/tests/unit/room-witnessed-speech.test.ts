import assert from "node:assert/strict";
import test from "node:test";
import { RoomSegmentStream, roomSegment } from "../../src/application/conversation/room-publication.js";
import { segmentMessage } from "../../src/domain/message-segments.js";
import { departedZone } from "../../src/domain/room-audience.js";
import { continuityFacts } from "../../src/domain/room-continuity.js";
import { extractRoomFacts, factText, publicTurn } from "../../src/domain/room-knowledge.js";
import { validPublicationUnit } from "../../src/domain/room-observation.js";
import type { RoomPublishedSegment, RoomTurn } from "../../src/domain/room-turn.js";

function actor(): RoomTurn {
  return { turnId: "t", revision: 2, seq: 4, name: "淮音", kind: "role", speakerRoleId: "a", trigger: "director",
    content: "", segments: [], status: "generating", assetId: null, witnesses: ["a", "b"],
    deliveryPending: false, sealed: false, createdAt: "2026-12-17T01:00:00Z" };
}

function start() {
  const live: RoomPublishedSegment[] = [];
  const stream = new RoomSegmentStream("r", actor(), [{ offset: 0, voice: "低沉" }], {}, s => s,
    { async publish(s) { live.push(s); return "accepted"; } });
  return { stream, live };
}

async function publish(chunks: string[]) {
  const { stream, live } = start();
  for (const chunk of chunks) stream.append(chunk);
  await stream.drain();
  const { text, tail } = stream.finish(chunks.join(""), false);
  const units = [...live, ...tail];
  let prefix = "";
  for (const [i, unit] of units.entries()) {
    assert.ok(validPublicationUnit(actor(), unit, i, prefix.length, "r"));
    prefix += unit.sourceText;
  }
  assert.equal(prefix, text);
  const turn: RoomTurn = { ...actor(), status: "completed", content: text, segments: units.map(roomSegment) };
  return { turn, units };
}

test("装船前连写两个动作再说话，逐字和整段的原文、配音与事实一致", async () => {
  const text = "淮音放下约定书。望了眼岸上的灯。\n「船我还没挑好。」*捋了捋衣角。*『我再等等。』";
  const { turn, units } = await publish(Array.from(text));
  assert.deepEqual(units, (await publish([text])).units);
  assert.deepEqual(units.filter(u => u.voiceEmotion).map(u => u.text), ["船我还没挑好。", "我再等等。"]);
  assert.deepEqual(extractRoomFacts(turn).map(f => [f.operation, factText(f, turn)]), [["observed", "淮音放下约定书。"]]);
  assert.equal(publicTurn(turn, ["a"], 3).historicalAgreement, undefined);
});

test("无引号的短答立即可听，后面另起一行的确认仍是其本人的话", async () => {
  const { stream, live } = start();
  stream.append("有空呀。");
  await stream.drain();
  assert.deepEqual(live.map(u => [u.kind, u.text, u.voiceEmotion]), [["speech", "有空呀。", "低沉"]]);
  const tail = "\n那就定在下周日午后。";
  stream.append(tail);
  await stream.drain();
  const result = stream.finish("有空呀。" + tail, false);
  const turn: RoomTurn = { ...actor(), content: result.text, status: "completed", segments: [...live, ...result.tail].map(roomSegment) };
  assert.deepEqual(extractRoomFacts(turn).map(f => [f.operation, factText(f, turn)]), [["agreed", tail.trim()]]);
  assert.equal(publicTurn(turn, ["a"], 3).historicalAgreement, true);
});

test("接棒人的书面引文和配角对白不构成本人的约定，能接下真正的分工", async () => {
  const { turn, units } = await publish(["账簿上写着“交给我，约好了。”", "\n掌事：「不见不散。」\n", "“我负责清点。”"]);
  assert.deepEqual(units.filter(u => u.voiceEmotion).map(u => u.text), ["我负责清点。"]);
  assert.deepEqual(continuityFacts(turn).map(f => [f.state, f.excerpt]), [["responsibility", "我负责清点。"]]);
  assert.equal(publicTurn(turn, ["a"], 2).historicalAgreement, undefined);
});

test("回看旧录音按台词范围复核，不改动原始发布记录", () => {
  const intro = "她收起了交给我的约定单。", line = "先搁着吧。";
  const turn: RoomTurn = { ...actor(), content: intro + "“" + line + "”", status: "completed", segments: [
    { kind: "speech", text: intro, startOffset: 0, endOffset: intro.length, segmentId: "t/2/0", voice: "低沉" },
    { kind: "speech", text: line, startOffset: intro.length + 1, endOffset: intro.length + 1 + line.length, segmentId: "t/2/1" },
  ] };
  const saved = structuredClone(turn);
  assert.deepEqual(extractRoomFacts(turn).map(f => f.operation), ["observed"]);
  assert.ok(!continuityFacts(turn).some(f => f.domain === "plan"));
  assert.equal(publicTurn(turn, ["a"], 4).historicalAgreement, undefined);
  assert.deepEqual(turn, saved);
});

test("对白标记前的交接和明确否定都不签成旧约", async () => {
  const { turn, units } = await publish(["我把约定的那页放进档案袋。", "\n对", "白：我没有说好要接这个班。"]);
  assert.deepEqual(units.map(u => [u.kind, u.voiceEmotion]), [["narration", undefined], ["speech", "低沉"]]);
  assert.deepEqual(extractRoomFacts(turn).map(f => f.operation), ["observed"]);
  assert.equal(publicTurn(turn, ["a"], 9).historicalAgreement, undefined);
});

test("同一句后半截犹豫，或一句答复后停手改口，均保留原话与已发生的动作", async () => {
  const first = await publish(["「就定在春分，慢着，我还没想好。」"]);
  assert.deepEqual(extractRoomFacts(first.turn), []);
  const second = await publish(["“我答应。”", "（放下手里的纸鹤。）", "“不，我还没决定。”"]);
  assert.deepEqual(extractRoomFacts(second.turn).map(f => [f.operation, factText(f, second.turn)]),
    [["observed", "放下手里的纸鹤。"]]);
  assert.deepEqual(second.units.filter(u => u.voiceEmotion).map(u => u.text), ["我答应。", "不，我还没决定。"]);
});

test("否定反悔仍是确认，确认的来源指向实际台词", async () => {
  const { turn } = await publish(["淮音望向檐下。台词：说定了，绝不反悔。"]);
  const [plan] = continuityFacts(turn);
  assert.equal(plan?.domain, "plan");
  assert.equal(turn.segments[plan.ref.ordinal]?.text, "说定了，绝不反悔。");
  assert.equal(publicTurn(turn, ["a"], 8).historicalAgreement, true);
});

test("省略主语的独行短句等到开引号再定归属，分片与整段不改变目的地", async () => {
  const text = "独自去了北厢。\n“床铺还在。”";
  const { turn, units } = await publish(Array.from(text));
  assert.deepEqual(units, (await publish([text])).units);
  assert.equal(units[0]?.voiceEmotion, undefined);
  assert.deepEqual(departedZone(turn), { ordinal: 0, name: "北厢" });
});

test("告示上的物件变动不作证，分段跨过引文时仍保留本人放置的实物", () => {
  const content = "告示上印着「我把钱包放在门外。又拿起了地图。」\n小沐把印有“晴”字样的信封放在茶几上。";
  const role = { ...actor(), name: "小沐" };
  const segments = segmentMessage(content, "story", [content.indexOf("把钱包")], role.name)
    .map(s => ({ ...s, segmentId: "u" + s.ordinal }));
  const turn: RoomTurn = { ...role, content, status: "completed", segments };
  assert.deepEqual(continuityFacts(turn).map(f => [f.key, f.state, f.excerpt]),
    [["信封", "placed", "小沐把印有“晴”字样的信封放在茶几上。"]]);
  assert.deepEqual(extractRoomFacts(turn), []);
});

test("纸上引语后仍能拾起自己的物件，陌生人的动作不能继承", async () => {
  const { turn } = await publish(["“拿走钥匙。”这行字下有个指印。", "\n*我拿起扇子。小柳把药箱放在廊下。*"]);
  assert.deepEqual(continuityFacts(turn).map(f => [f.key, f.state]), [["扇子", "held"]]);
  assert.deepEqual(extractRoomFacts(turn).map(f => factText(f, turn)), ["我拿起扇子。"]);
});
