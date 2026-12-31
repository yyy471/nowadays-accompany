import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { SceneLedgerPatch } from "../../src/domain/scene-ledger.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const scene = (line: string, patch: SceneLedgerPatch = {}) =>
  line + "[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]";

function conversation(t: TestContext, replies: string[]) {
  let time = Date.parse("2031-04-26T07:50:00Z");
  const options = { now: () => new Date(time), timeZone: "Asia/Shanghai",
    disableMemoryRuntime: true, disablePresetAssistant: true };
  const f = createFixture(replies.map(text => [
    { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
  ]), options);
  const { roleId, windowId } = f;
  let app = f.app;
  t.after(async () => { if (app !== f.app) await app.close(); await f.close(); });
  app.roleAccess.withStore(roleId, ({ business }) =>
    new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
  const ledger = () => app.conversation.getWindowSceneState(roleId, windowId);
  const latest = () => app.services.messages.list(roleId, windowId, null, 10).items.at(-1)!;
  async function send(content: string, channel: "scene" | "phone" = "scene", published?: string) {
    time += 60_000;
    const requests = (f.model as ScriptedChatModel).requests;
    const previous = requests.length;
    app.conversation.submitMessage(roleId, windowId, { content, channel, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    assert.equal(requests.length, previous + 1);
    const reply = latest();
    assert.equal(reply.sender, "assistant");
    assert.equal(reply.status, "completed");
    assert.equal(reply.channel, channel);
    assert.equal(reply.content, published ?? replies[previous]!.split("[[nd:scene]]")[0]);
    return requests.at(-1)!.turnContext ?? "";
  }
  return { send, ledger, tomorrow() { time += 86_400_000; },
    deleteReply() { app.conversation.softDeleteLatestMessage(roleId, windowId, latest().messageId); },
    correct(mood: string) {
      time += 15_000;
      const { state, version } = ledger();
      state.present.find(p => p.kind === "role")!.mood = mood;
      app.conversation.updateWindowSceneState(roleId, windowId, { state, expectedVersion: version });
    },
    async restart() {
      await app.close();
      app = createBackendApp(f.app.config, { ...options, modelPortFactory: () => f.model });
    },
  };
}

test("玩家先平静下来，角色仍介意的事经过发布和重启能带到短信，双方不共享态度", async t => {
  const { send, ledger, restart } = conversation(t, [
    scene("“你把试印版也寄出去了？”", {
      upsertPresent: [
        { kind: "role", name: "阿澄", mood: "笑意凝住", subtext: "在意样张未经同意就外寄", position: "装订机旁" },
        { kind: "protagonist", name: "用户", mood: "眼眶发红" },
      ], relationshipAndTone: { tone: "彼此有些拘谨" },
    }),
    scene("“那我的那份呢？”"), "我自己去取。", scene("“给我一卷绳吧。”"),
  ]);
  await send("*我眼眶发红。* 油墨全蹭花了。");
  assert.equal(ledger().state.present[1]?.mood, "眼眶发红");
  const before = await send("我没事了。");
  assert.match(before, /笑意凝住.*在意样张未经同意就外寄/u);
  assert.doesNotMatch(before, /眼眶发红/u);
  const saved = ledger();
  assert.equal(saved.state.present[0]?.subtext, "在意样张未经同意就外寄");
  assert.equal(saved.state.present[1]?.mood, "");
  assert.equal(saved.state.relationshipAndTone.tone, "彼此有些拘谨");
  await restart();
  const sms = await send("我不生气了。", "phone");
  assert.match(sms, /笑意凝住.*在意样张未经同意就外寄/u);
  assert.doesNotMatch(sms, /装订机旁|眼眶发红/u);
  assert.equal(ledger().version, saved.version);
  const later = await send("要纸袋吗？");
  assert.match(later, /笑意凝住/u);
  assert.doesNotMatch(later, /在意样张未经同意就外寄|彼此有些拘谨/u);
});

test("事实说清后双方仍可有各自的情绪，只有本人明确放下才立即撤下自己的旧状态", async t => {
  const { send, ledger } = conversation(t, [
    scene("“你看，倒着读就对了。”", { upsertPresent: [
      { kind: "role", name: "阿澄", mood: "心有芥蒂", subtext: "不愿再替人看摊" },
      { kind: "protagonist", name: "用户", mood: "眉头紧锁" },
    ] }),
    scene("“误会解开了。”"), scene("（我把秤砣归位）「我不生气了。」"),
    scene("“少了二两。”"),
  ]);
  await send("*我眉头紧锁。* 秤杆上这排刻度怎么读？");
  await send("原来这杆秤本来就是反刻的。");
  assert.deepEqual(ledger().state.present.map(p => p.mood), ["心有芥蒂", "眉头紧锁"]);
  const prompt = await send("耽误你半天，对不起。");
  assert.match(prompt, /心有芥蒂.*不愿再替人看摊.*眉头紧锁/u);
  assert.deepEqual(ledger().state.present.map(p => p.mood), ["", "眉头紧锁"]);
  assert.equal(ledger().state.present[0]?.subtext, "");
  assert.doesNotMatch(await send("再称一遍？"), /心有芥蒂|不愿再替人看摊|眉头紧锁/u);
});

test("现场新神情在本人释怀后仍能生效，短信的亲口表态重启后也约束回场投影", async t => {
  const { send, ledger, restart } = conversation(t, [
    scene("“那场是我跑的。”", { upsertPresent: [{ kind: "role", name: "阿澄", mood: "懊恼", subtext: "怕被取消资格" }] }),
    scene("“我原谅你了。”", { upsertPresent: [{ kind: "role", name: "阿澄", mood: "鼻尖发酸" }] }),
    "我现在不介意了。", scene("“还来得及。”"),
  ]);
  await send("成绩单上只写了替补。");
  await send("认错人了，我向你道歉。");
  const prior = ledger();
  assert.equal(prior.state.present[0]?.mood, "鼻尖发酸");
  assert.equal(prior.state.present[0]?.subtext, "");
  assert.match(await send("名单更新了。", "phone"), /鼻尖发酸/u);
  assert.equal(ledger().version, prior.version);
  await restart();
  assert.doesNotMatch(await send("要报名下一场吗？"), /懊恼|鼻尖发酸|怕被取消资格/u);
});

test("跨日先收短信，保留短暂余韵，回到现场不复活昨日潜台词或对方神态", async t => {
  const { send, tomorrow, ledger } = conversation(t, [
    scene("“那段河道我不想再走了。”", {
      upsertPresent: [
        { kind: "role", name: "阿澄", mood: "心有余悸", subtext: "想独自换条航线", position: "抛锚处" },
        { kind: "protagonist", name: "用户", mood: "眼眶发红" },
      ], relationshipAndTone: { tone: "相对无言" },
    }),
    "我挑条浅些的。", scene("“把地图给我。”"), scene("“这条吧。”"),
  ]);
  await send("*我眼眶发红。* 又搁浅了。");
  const prior = ledger();
  tomorrow();
  const sms = await send("水位下去了。", "phone");
  assert.match(sms, /心有余悸/u);
  assert.doesNotMatch(sms, /想独自换条航线|眼眶发红|抛锚处|相对无言/u);
  assert.equal(ledger().version, prior.version);
  const arrival = await send("找到新渡口了吗？");
  assert.match(arrival, /心有余悸/u);
  assert.doesNotMatch(arrival, /想独自换条航线|眼眶发红|相对无言/u);
  assert.doesNotMatch(await send("选哪条支流？"), /心有余悸|想独自换条航线/u);
});

test("同批夜班的两句来信以最后发送日判断隔夜，只有派发变晚时仍延续原神态", async t => {
  for (const crossed of [true, false]) {
    let now = Date.parse("2034-08-29T15:52:00Z");
    const detail = crossed ? "嫌卷尺缠手" : "担心扳手生锈";
    const scripts = [scene("“给我看看。”", { upsertPresent: [
      { kind: "role", name: "阿澄", mood: "有些着急", subtext: detail },
    ] }), scene("“我放在这儿。”")];
    const f = createFixture(scripts.map(text => [
      { type: "text_delta", text }, { type: "completed", stopReason: "stop" },
    ]), { now: () => new Date(now), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
    t.after(() => f.close());
    const { app, roleId, windowId } = f;
    app.roleAccess.withStore(roleId, ({ business }) =>
      new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
    const send = (content: string) => app.conversation.submitMessage(roleId, windowId,
      { content, channel: "scene", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    send(crossed ? "那把卷尺回不去了。" : "这把扳手上全是水。");
    await app.conversation.waitForIdle(roleId);
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.present[0]?.subtext, detail);
    now += 300_000;
    send(crossed ? "我去拿钳子。" : "给你一块布。");
    now += crossed ? 240_000 : 60_000;
    send(crossed ? "工具柜空了。" : "就放在台子上。");
    now += 300_000;
    await app.conversation.waitForIdle(roleId);
    const requests = (f.model as ScriptedChatModel).requests;
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.turnContext!.includes(detail), !crossed);
  }
});

test("带保留的原谅和去掉引号的转述不替本人表态，普通短信也能让短时提示自然退场", async t => {
  const { send } = conversation(t, [
    scene("“不是每个零件都能补。”", { upsertPresent: [
      { kind: "role", name: "阿澄", mood: "有点别扭", subtext: "还舍不得那台相机" },
    ] }),
    "我原谅你了，但我仍然介意。", "店主说：“我不生气了。”", "要小的。", "黑色的。", "嗯。", "两节。", scene("“装反了。”"),
  ]);
  await send("取景框摔坏了。");
  await send("是我手滑。", "phone");
  assert.match(await send("他呢？", "phone", "店主说：我不生气了。"), /还舍不得那台相机/u);
  const ordinary = await send("镜头盖要哪种？", "phone");
  assert.match(ordinary, /有点别扭/u);
  assert.doesNotMatch(ordinary, /还舍不得那台相机/u);
  await send("银色还是黑色？", "phone");
  await send("那我去拿。", "phone");
  assert.doesNotMatch(await send("电池要几节？", "phone"), /有点别扭|还舍不得那台相机/u);
  assert.doesNotMatch(await send("现在能用了吗？"), /有点别扭|还舍不得那台相机/u);
});

test("删除刚发布的释怀短信后，不能拿已经撤回的答复覆盖角色自己的旧态度", async t => {
  const { send, deleteReply, restart } = conversation(t, [
    scene("“名单上还有别人。”", { upsertPresent: [{ kind: "role", name: "阿澄", mood: "有些委屈", subtext: "觉得分组欠公平" }] }),
    "我不再生气了。", scene("“我还是想换组。”"),
  ]);
  await send("你分在第七组。");
  await send("我会重排的。", "phone");
  deleteReply();
  await restart();
  assert.match(await send("可以先排练吗？"), /有些委屈.*觉得分组欠公平/u);
});

test("短信里的释怀只影响早于它的字段，后来的手动更正和新的态度仍然可见", async t => {
  const { send, correct } = conversation(t, [
    scene("“我也想去。”", { upsertPresent: [{ kind: "role", name: "阿澄", mood: "沮丧", subtext: "觉得被排挤" }] }),
    "我已经释怀了。", "等我五分钟。", scene("“走吧。”"),
  ]);
  await send("这批只剩了一张票。");
  await send("跟团的名额超了。", "phone");
  correct("期待加场");
  const sms = await send("还有晚场。", "phone");
  assert.match(sms, /期待加场/u);
  assert.doesNotMatch(sms, /沮丧|觉得被排挤/u);
  assert.match(await send("出发？"), /情绪：期待加场/u);
});
