import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixture, ScriptedChatModel, type Fixture } from "../fixtures/conversation-fixture.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const reply = (text: string) => [{ type: "text_delta" as const, text }, { type: "completed" as const, stopReason: "stop" as const }];
function outfit(f: Fixture, name: string, ...sprites: string[]) {
  return f.app.services.appearance.importOutfit(f.roleId, {
    name, home: { fileName: "home.png", data: png }, sprites: sprites.map(s => ({ fileName: s + ".png", data: png })),
  });
}

async function send({ app, roleId, windowId }: Fixture, content: string, channel: "scene" | "phone" = "scene") {
  app.conversation.submitMessage(roleId, windowId, { submissionId: randomUUID(), content, channel, sourcePlatform: "nowadays" });
  await app.conversation.waitForIdle(roleId);
  const page = app.services.messages.list(roleId, windowId, 0, 100);
  const last = page.items.filter(m => m.sender === "assistant").at(-1)!;
  assert.equal(last.status, "completed");
  return page.segments.filter(s => s.messageId === last.messageId);
}

test("跨轮正式发布的表情在重启后只续两段，默认帧不被迟到补标覆盖，不调用标注模型", async t => {
  const f = createFixture(["[[nd:sprite=微笑;voice=平静]]“我在听。”", "“接着说。”", "“还有一件事。”", "“说完了。”"].map(reply));
  t.after(async () => { if (app !== f.app) await app.close(); await f.close(); });
  const { roleId, windowId } = f;
  let app = f.app;
  const coat = await outfit(f, "外套", "微笑");
  const sprite = coat.sprites[0]!.assetId;
  await app.services.appearance.renameOutfit(roleId, coat.outfitId, {
    spritePerformances: { [sprite]: { voice: "带笑", motion: "nod" } },
  });
  app.services.roles.setState(roleId, { state: { outfitId: coat.outfitId } });
  const first = await send(f, "我想说件事。");
  assert.equal(first[0]?.spriteMotion, "nod");
  app.roleAccess.withStore(roleId, ({ business }) => {
    const { outputs } = new ConversationStore(business.db, roleId);
    const json = business.db.prepare("SELECT performance_json FROM published_output_units LIMIT 1").pluck().get();
    const { scope } = JSON.parse(String(json)).performanceV1;
    assert.equal(outputs.performanceSeed(windowId, "scene", scope)?.sprite?.value, sprite);
    assert.equal(outputs.performanceSeed(randomUUID(), "scene", scope), undefined);
    assert.equal(outputs.performanceSeed(windowId, "phone", scope), undefined);
    assert.equal(outputs.performanceSeed(windowId, "scene", scope + "-reentry"), undefined);
  });
  await app.close();
  app = createBackendApp(f.app.config, { disableMemoryRuntime: true, disablePresetAssistant: true, modelPortFactory: () => f.model });
  const second = await send({ ...f, app }, "我刚读了一页。");
  const third = await send({ ...f, app }, "后来呢？");
  const fourth = await send({ ...f, app }, "我听着。");
  assert.deepEqual([...second, ...third, ...fourth].map(s => [s.spriteAssetId, s.voiceEmotion, s.spriteMotion]),
    [[sprite, "带笑", undefined], [sprite, "带笑", undefined], [null, null, undefined]]);
  const expired = fourth[0]!;
  assert.equal(expired.performancePublished, true);
  assert.equal(expired.annotatedAt, null);
  app.roleAccess.withStore(roleId, ({ business }) => {
    const store = new ConversationStore(business.db, roleId);
    const units = business.db.prepare("SELECT u.performance_json AS json, o.execution_id AS id FROM published_output_units u JOIN execution_outputs o USING(execution_id,output_epoch) ORDER BY u.rowid")
      .all() as { json: string; id: string }[];
    const seeds = units.map(row => JSON.parse(row.json).performanceV1);
    assert.deepEqual(seeds.map(s => s.sprite?.remaining), [2, 1, undefined, undefined]);
    assert.equal(seeds[1].sprite.messageId, first[0]!.messageId);
    assert.equal(seeds[1].sprite.segmentId, first[0]!.segmentId);
    assert.deepEqual(store.applySegmentAnnotations({ windowId, executionId: units.at(-1)!.id, messageId: expired.messageId,
      annotations: [{ segmentId: expired.segmentId, outfitId: coat.outfitId, spriteAssetId: sprite, voiceEmotion: "误标" }] }), []);
    assert.equal(business.db.prepare("SELECT count(*) FROM model_calls WHERE call_kind='segment_annotation'").pluck().get(), 0);
  });
  assert.equal((f.model as ScriptedChatModel).requests.length, 4);
});

test("跨批换装按唯一同名差分衔接，重名回新主页，切到短信再返回或明确换场均不续旧表情", async t => {
  const f = createFixture([
    "[[nd:sprite=微笑;voice=明快]]“稍等。”\n[[nd:outfit=雨衣]]“好了。”\n[[nd:outfit=衬衫]]“这一件呢？”",
    "[[nd:outfit=外套;sprite=微笑]]“出门吧。”", "我到了。", "“门开着。”",
    "[[nd:sprite=微笑]]“再见。”", "“这里很安静。”",
  ].map(reply));
  t.after(() => f.close());
  const coat = await outfit(f, "外套", "微笑");
  const rain = await outfit(f, "雨衣", "微笑");
  const shirt = await outfit(f, "衬衫", "微笑", "微笑");
  f.app.services.roles.setState(f.roleId, { state: { outfitId: coat.outfitId } });
  const changed = await send(f, "试试衣柜里的衣服。");
  assert.deepEqual(changed.map(s => [s.homeAssetId, s.spriteAssetId, s.voiceEmotion]), [
    [coat.home!.assetId, coat.sprites[0]!.assetId, "明快"], [rain.home!.assetId, rain.sprites[0]!.assetId, null],
    [shirt.home!.assetId, null, null],
  ]);
  await send(f, "回去吧。");
  assert.deepEqual(await send(f, "发条短信。", "phone"), []);
  assert.equal((await send(f, "门开着吗？"))[0]!.spriteAssetId, null);
  await send(f, "晚安。");
  assert.equal((await send(f, "次日，我们来到图书馆。"))[0]!.spriteAssetId, null);
  assert.equal((f.model as ScriptedChatModel).requests.length, 6);
});

test("三次已完成现场动作起手触发一次可选提示，角色原卡不改写", async t => {
  const f = createFixture(["*她侧过身。*“请进来坐。”", "*她斟了杯茶。*“有点烫。”", "*她推开窗。*“风来了。”", "“好。”"].map(reply));
  t.after(() => f.close());
  for (const line of ["你好。", "多谢。", "有点热。", "接着聊。"]) await send(f, line);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.map(r => (r.turnContext?.match(/先铺动作/gu) ?? []).length), [0, 0, 0, 1]);
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const role = new ConversationStore(business.db, f.roleId).getRoleContext();
    assert.doesNotMatch(JSON.stringify([role.definitionText, role.definitionPayload]), /先铺动作/u);
  });
});
