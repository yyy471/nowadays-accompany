import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelRequest } from "../../src/domain/model.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

test("两人分工装订，配角离开后群消息不能恢复其站位，次日本人仍记得自己的打算", async t => {
  const scene = (text: string, patch: object) => text + "[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]";
  const replies = [
    scene("送纸员在推车边等。阿澄一页页点着样书。“第六页重了。”", {
      upsertPresent: [
        { name: "阿澄", position: "裁纸台", holding: "样书", action: "逐页核数", actionOngoing: true },
        { name: "送纸员", kind: "npc", position: "推车边" },
      ],
      characterProfiles: [{ name: "送纸员", status: "present" }],
      appendNotes: ["想给妹妹留一本榆钱集"],
    }),
    scene("送纸员推车走了。晓枫握住线轴。“我先穿线，等你找齐。”", {
      upsertPresent: [{ name: "晓枫", position: "针线筐边", holding: "线轴" }],
      removePresentNames: ["送纸员"],
    }),
    scene("封皮用灰的吧。", { upsertPresent: [{ name: "送纸员", kind: "npc", position: "门外" }] }),
    "“剩下的我再点一遍。”",
  ];
  const wire: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(request) {
    if (request.system.includes("你是群聊导演")) yield { type: "text_delta", text: '{"yieldToPlayer":true}' };
    else {
      wire.push(request);
      yield { type: "text_delta", text: replies[wire.length - 1]! };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { roles, rooms } = f.app.services;
  const preset = roles.listDialoguePresets().find(p => p.isBuiltin && p.name === "沉浸故事")!;
  const daily = builtinWritingStyles.find(card => card.id === "daily")!;
  const natural = builtinWritingStyles.find(card => card.id === "natural")!;
  for (const [id, card] of [[f.roleId, daily], [f.secondId, natural]] as const) {
    roles.saveRoleDialoguePreset(id, { presetId: preset.id, applyTemplateDefaults: true, writing: { card, extra: "" } });
  }
  const direction = roles.getRoleDialoguePreset(f.roleId).presetSnapshot!.items.find(item => item.kind === "prompt")!.text;
  const { roomId } = rooms.create("手工装订", [f.roleId, f.secondId]);
  const view = () => rooms.view(roomId);
  const completed = (index: number) => t.waitFor(() => {
    const turn = view().turns[index];
    assert.equal(turn?.status, "completed");
    return turn!;
  }, { timeout: 5000 });
  rooms.submit(roomId, randomUUID(), "【场景：周三中午，装订室】阿澄，页码对吗？", "scene");
  const first = await completed(1);
  assert.equal(first.speakerRoleId, f.roleId);
  assert.ok(first.afterLedger?.positions.some(p => p.kind === "npc" && p.position === "推车边"));
  rooms.nominate(roomId, randomUUID(), f.secondId, first.turnId, first.revision);
  rooms.presented(roomId, first.turnId, first.revision, first.segments.at(-1)!.segmentId);
  const second = await completed(2);
  assert.equal(second.speakerRoleId, f.secondId);
  const shared = view().ledger!;
  assert.deepEqual(shared.positions.map(p => [p.name, p.holding]), [
    ["role:" + f.roleId, "样书"], ["role:" + f.secondId, "线轴"],
  ]);
  const prompt = (index: number) => [wire[index]!.system, wire[index]!.turnContext].join("\n");
  assert.ok(prompt(0).includes(direction) && prompt(0).includes(daily.core));
  assert.ok(prompt(1).includes(natural.core));
  assert.match(prompt(1), /逐页核数/u);
  rooms.submit(roomId, randomUUID(), "@晓枫 封皮选哪个颜色？", "phone");
  const phone = await completed(4);
  assert.equal(phone.speakerRoleId, f.secondId);
  assert.equal(phone.content, "封皮用灰的吧。");
  assert.deepEqual(view().ledger, shared);
  assert.ok(!prompt(2).includes(direction));
  rooms.submit(roomId, randomUUID(), "【场景：次日上午，装订室】阿澄，补印的送来了吗？", "scene");
  const morning = await completed(6);
  assert.equal(morning.speakerRoleId, f.roleId);
  assert.equal(morning.before?.ledger?.timeAndScene.storyTime, "次日上午");
  assert.ok(!morning.afterLedger?.positions.some(p => p.kind === "npc"));
  assert.match(prompt(3), /榆钱集/u);
  assert.match(prompt(3), /送纸员（离场）/u);
  assert.doesNotMatch(JSON.stringify([wire[1], wire[2], view()]), /榆钱集/u);
});
