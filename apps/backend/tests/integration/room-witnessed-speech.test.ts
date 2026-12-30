import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { continuityContext } from "../../src/application/conversation/room-continuity.js";
import { roomOwnSpeech } from "../../src/domain/room-interaction.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

async function until(check: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("未等到群聊发布 " + check);
}

test("寄存柜里的旧租约，现场发声、见证和后来回看只认本人表态", async t => {
  const action = "她收起了标有约定期限的凭条。";
  const spoken = "续租？我得问问合伙人的意思。";
  const publish = deferred<void>();
  const f = createRoomFixture({ async *stream() {
    for (const text of ["[阿澄 对 玩家] [[nd:voice=低声]]", action, "\n", "「续租？"])
      yield { type: "text_delta", text };
    await publish.promise;
    yield { type: "text_delta", text: "我得问问合伙人的意思。」" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(async () => { publish.resolve(); await f.close(); });
  const { rooms } = f.app.services;
  const id = rooms.create("寄存柜", [f.roleId]).roomId;
  const store = rooms.mobileStore(id);
  rooms.submit(id, randomUUID(), "明年还续吗？");
  await until(() => store.latest()?.kind === "role" && !!store.latest()?.segments.length);
  const partial = store.latest()!;
  assert.equal(partial.status, "generating");
  assert.equal(partial.content.trim(), action);
  assert.equal(partial.segments[0]?.kind, "narration");
  assert.equal(store.published(partial)[0]?.voiceEmotion, undefined);
  publish.resolve();
  await until(() => store.latest()?.status === "completed");
  const committed = store.latest()!;
  assert.equal(committed.content, action + "\n「" + spoken + "」");
  assert.deepEqual(committed.segments[0], partial.segments[0]);
  assert.equal(roomOwnSpeech(committed), spoken);
  assert.equal(rooms.speechTurn(id, committed.turnId, 1)?.segments[1]?.voice, "低声");
  const visible = store.personalHistory(f.roleId, committed.seq + 1);
  assert.deepEqual(visible.facts.map(e => [e.kind, e.operation, committed.content.slice(...e.span)]),
    [["object", "observed", action]]);
  assert.equal(continuityContext(store, { ...committed, seq: 4 }, 2, 3), "");
  rooms.end(id, randomUUID());
  rooms.presence(id, randomUUID(), f.secondId, true);
  assert.equal(store.earlierSharedLines(4, [f.roleId]).at(-1)?.historicalAgreement, undefined);
  assert.equal(store.publicHistory(f.roleId, [f.roleId], 4).history.at(-1)?.historicalAgreement, undefined);
  assert.deepEqual(store.personalHistory(f.secondId, 4).facts, []);
  assert.deepEqual(store.publicHistory(f.roleId, [f.roleId, f.secondId], 4).history, []);
});

for (const sample of [
  { name: "长跑补给点整段离队", chunks: ["离开了队伍。『最后一瓶我留着。』"], action: "离开了队伍。" },
  { name: "音乐厅逐片走出大厅", chunks: ["我走出", "了大厅。", "“外头停着一辆货车。”"], action: "我走出了大厅。" },
  { name: "排练室只说出台词", chunks: ["「我离开了人群。」"] },
  { name: "旧广场无引号的口头回顾", chunks: ["我离开了现场。"] },
]) test(sample.name + "按实际离场动作决定后续听众", async t => {
  const f = createRoomFixture({ async *stream() {
    yield { type: "text_delta", text: "[[nd:voice=平和]]" };
    for (const text of sample.chunks) yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const { rooms } = f.app.services;
  const id = rooms.create(sample.name, [f.roleId, f.secondId]).roomId;
  const store = rooms.mobileStore(id);
  rooms.submit(id, randomUUID(), "阿澄，你呢？");
  await until(() => store.latest()?.kind === "role" && store.latest()?.status !== "generating");
  const turn = store.latest()!;
  const visible = sample.action ?? sample.chunks.join("");
  assert.equal(turn.status, sample.action ? "interrupted" : "completed");
  assert.equal(turn.content, visible);
  assert.deepEqual(store.published(turn).map(u => [u.kind, u.sourceText, u.voiceEmotion]),
    [[sample.action ? "narration" : "speech", visible, sample.action ? undefined : "平和"]]);
  const audience = rooms.view(id).audiences.scene.listenerIds;
  assert.equal(audience.includes(f.roleId), !sample.action);
  assert.ok(audience.includes(f.secondId));
  const witness = store.personalHistory(f.secondId, turn.seq + 1).history.at(-1)!;
  assert.equal(witness.content, sample.action ? "（" + visible + "）" : visible);
});
