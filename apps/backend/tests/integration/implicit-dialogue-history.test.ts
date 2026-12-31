import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { compactionSources, type CycleMessage } from "../../src/application/conversation/window-context-cycle.js";
import { supportsPlayerFact } from "../../src/domain/memory-fact.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { mergeArchivedSummary, verifyCausalUnits, WINDOW_SUMMARY_CHARS } from "../../src/domain/summary-evidence.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

test("跨日回信读到的是对方当场做的事与自己的疑问，坏摘要不能代人表态", async t => {
  let now = "2034-10-21T09:13:00Z";
  const responses = ["“往后不来校对了？”", "“我锁侧门。”", "今早先印封面。"];
  const prompts: ModelRequest[] = [];
  const action = "*我用橡皮把轮值栏里自己的名字擦干净。*";
  const bad = "#2 用户决定辞去校对。";
  const f = createFixtureWithModel({
    async *stream(req) {
      const compact = req.system.startsWith("输出纯文本中文滚动摘要");
      if (!compact) prompts.push(req);
      yield { type: "text_delta", text: compact ? bad : responses[prompts.length - 1]! };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date(now), windowCycle: { baseMessages: 2, triggerNewMessages: 2 }, autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  for (const [index, content] of [action, "“灯我关。”", "铜版纸到了么？"].entries()) {
    if (index === 2) now = "2034-10-22T01:04:00Z";
    app.conversation.submitMessage(roleId, windowId, {
      content, channel: index === 2 ? "phone" : "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForIdle(roleId);
    await app.conversation.waitForWindowCompactions(roleId);
  }
  const next = prompts[2]!;
  assert.ok(!next.messages.some(m => m.content.includes("轮值栏")));
  assert.ok(next.system.includes(action) && next.system.includes(responses[0]!));
  assert.doesNotMatch(JSON.stringify(next), /决定辞去校对/u);
  assert.deepEqual(app.services.messages.list(roleId, windowId, 0, 10).items.filter(m => m.sender === "assistant")
    .map(m => m.content), responses);
});

function source(sequence: number, sender: CycleMessage["sender"], content: string, interactionKey: string,
    channel: "scene" | "phone" = "scene"): CycleMessage {
  return { sequence, sender, content, interactionKey, channel, messageId: randomUUID(), windowId: "workshop",
    createdAt: "2035-03-31T07:06:00Z", status: sender === "user" ? "received" : "completed" };
}

test("只写了动作时保留这次交谈，不能由双方编号拼成决定或带回下一轮旁事", () => {
  const raw = compactionSources([source(6, "user", "（我把礼堂的座次表对折。）", "a"),
    source(7, "assistant", "“不肯做领唱了么？”", "a"), source(8, "user", "前排挪开两张椅子。", "b")]);
  const units = verifyCausalUnits("#6 #7 玩家已经放弃领唱。\n#8 用户请挪开前排两张椅子。", raw);
  assert.deepEqual(units.map(u => [u.grade, u.sources]), [["B", [6]], ["B", [7]], ["A", [8]]]);
});

test("不能从否认中截出动机，同一人后来明确说出的感受仍可保留", () => {
  const raw = compactionSources([source(12, "user", "我没说我讨厌轮船。", "c", "phone"),
    source(13, "assistant", "“是我听岔了。”", "c", "phone"),
    source(14, "user", "“我喜欢汽笛的声音。”", "d")]);
  const units = verifyCausalUnits("#12 用户讨厌轮船。\n#14 用户喜欢汽笛的声音。", raw);
  assert.deepEqual(units.map(u => u.grade), ["B", "B", "A"]);
  assert.ok(units[0]!.text.includes("没说") && units[1]!.text.includes("听岔"));
});

test("没有相同执行归属或序号中间有缺口，就不补相邻原话", () => {
  const raw = compactionSources([source(17, "user", "茶砖拜托捎给他。", "d"),
    source(19, "assistant", "“他要另起炉灶吗？”", "d"), source(20, "user", "上船吧。", "e")]);
  assert.deepEqual(verifyCausalUnits("#19 用户打算另起炉灶。", raw).map(u => u.sources), [[19]]);
});

test("场记、他人的台词和未经落实的动作都不能给同条发言补出本人应允", () => {
  const raw = compactionSources([
    source(21, "user", "【场景：领班答应派人巡堤。】“潮水几时退？”", "p"),
    source(22, "assistant", "“要等到二更。”", "p"),
    source(23, "user", "“他同意看管浮桥。”", "q"),
    source(24, "user", "（我擦净靴底的泥。）“我答应保管船桨。”", "r"),
    source(25, "user", "【场景：夜渡口】“要是雨停，我就同意换班。”", "s"),
  ]);
  const units = verifyCausalUnits("#21 用户答应派人巡堤。\n#23 用户同意看管浮桥。\n#24 玩家答应保管船桨。\n#25 玩家同意换班。", raw);
  assert.deepEqual(units.map(u => [u.grade, ...u.sources]), [["B", 21], ["B", 22], ["B", 23], ["A", 24], ["B", 25]]);
});

test("压缩同一话题下的两项分工，保留应允的对象和范围，不从旁人的反应补足另一项", () => {
  const raw = compactionSources([
    source(30, "user", "（我蹲下系鞋带。）“我答应代领路签。”", "h"),
    source(31, "assistant", "“连备用水壶也代领吗？”", "h"),
    source(32, "user", "我只同意看管营地到天黑。", "i", "phone"),
    source(33, "user", "我喜欢帐篷外面的松香。", "j", "phone"),
  ]);
  const units = verifyCausalUnits("#30 #31 用户答应代领备用水壶。\n#32 用户只同意看管营地到天黑。\n#33 玩家喜欢帐篷外面的松香。", raw);
  assert.deepEqual(units.map(u => [u.grade, ...u.sources]), [["B", 30], ["B", 31], ["A", 32], ["A", 33]]);
});

test("同一地名的问答不把人送上车，角色猜的去向仍可与问题一起读到", () => {
  const raw = compactionSources([
    source(36, "user", "冬天还有去南港的班车吗？", "j", "phone"),
    source(37, "assistant", "你要坐班车去南港？", "j", "phone"),
    source(38, "user", "我决定走水路。", "k", "phone"),
  ]);
  const units = verifyCausalUnits("#36 #37 用户要坐班车去南港。\n#38 用户决定走水路。", raw);
  assert.deepEqual(units.map(u => [u.grade, ...u.sources]), [["B", 36], ["B", 37], ["A", 38]]);
  assert.match(units[1]!.text, /角色·短信.*南港？/u);
});

test("试音稿里念出的话不算当事人承诺，试音后本人许下的事仍可整理", () => {
  const read = "（我照着试音稿念）“我答应保守秘密。”";
  const said = "（我摘下耳机。）“我答应留下录片尾。”";
  const raw = compactionSources([source(40, "user", read, "m"), source(41, "user", said, "n")]);
  const units = verifyCausalUnits("#40 用户答应保守秘密。\n#41 用户答应留下录片尾。", raw);
  assert.deepEqual(units.map(u => [u.grade, ...u.sources]), [["B", 40], ["A", 41]]);
  const fact = (body: string, value: string) => supportsPlayerFact(body, value, [{ fromChar: 0, toChar: Array.from(body).length }], "scene");
  assert.equal(fact(read, "答应保守秘密"), false);
  assert.equal(fact(said, "答应留下录片尾"), true);
});

test("早年的出处越过回读范围时只沿用对应旧行，不能用新转述改写，也不带回整批旁事", () => {
  const raw = compactionSources([source(117, "user", "笛子借到了。", "v"),
    source(118, "assistant", "横笛还是竖笛？", "v"), source(119, "user", "今天合奏。", "w")]);
  const early = '#5 [角色·现场] 原话 "你想转到舞蹈班？"';
  const previous = early + "\n#9 [用户·现场] 原话 \"喝过豆浆了。\"";
  const units = verifyCausalUnits("#5 用户转到了舞蹈班。\n#119 用户今天合奏。", raw, previous);
  assert.deepEqual(units.map(u => u.text), [early, "#119 用户今天合奏。"]);
});

test("QQ 来稿压缩后保留私信来源，下一次现场见面仍看得出谁问过复印的事", async t => {
  const requests: ModelRequest[] = [];
  const responses = ["“你要把底片印出来？”", "“有一卷。”", "“我来开门。”"];
  const f = createFixtureWithModel({ async *stream(req) {
    const compact = req.system.startsWith("输出纯文本中文滚动摘要");
    if (!compact) requests.push(req);
    yield { type: "text_delta", text: compact ? "#1 #2 用户要印底片。" : responses[requests.length - 1]! };
    yield { type: "completed", stopReason: "stop" };
  } }, { windowCycle: { baseMessages: 2, triggerNewMessages: 2 }, autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  for (const [i, content] of ["*我摸了摸底片的边角。*", "还有彩色胶卷吗？", "我到相馆了。"].entries()) {
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene",
      sourcePlatform: i ? "nowadays" : "qq", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    await app.conversation.waitForWindowCompactions(roleId);
  }
  assert.match(requests[2]!.system, /用户·QQ私信.*底片的边角/u);
  assert.match(requests[2]!.system, /角色·现场.*你要把底片印出来？/u);
  assert.doesNotMatch(requests[2]!.system, /用户要印底片/u);
});

test("带未遂语气的反问没有声称本人到过工地，肯定句仍可记入经历", () => {
  const prompt = "你怎么会知道工地那边修了便道？";
  const plain = "我去过工地。";
  const raw = compactionSources([source(52, "user", prompt, "b", "phone"), source(54, "user", plain, "c", "phone")]);
  const units = verifyCausalUnits("#52 用户去过工地。\n#54 用户去过工地。", raw);
  assert.deepEqual(units.map(u => [u.grade, ...u.sources]), [["B", 52], ["A", 54]]);
  for (const text of [prompt, plain]) {
    assert.equal(supportsPlayerFact(text, "去过工地", [{ fromChar: 0, toChar: text.length }], "phone"), text === plain);
  }
});

test("长窗连续遇到新问题时旧原话按整行退场，当批明确留下的来历和最新问题不截断", () => {
  const opening = "#7 [角色·短信] 原话 \"我还在学怎么认云。\"";
  let history = opening;
  const originals = new Set([opening]);
  for (let day = 1; day < 48; day++) {
    const message = source(10 + day, "user", "观测第" + day + "天，海上的云底有多高？", "sky" + day, "phone");
    const units = verifyCausalUnits("#7 开始观察天气。\n#" + message.sequence + " 用户已量完云高。",
      compactionSources([message]), history);
    assert.equal(units[0]!.text, opening);
    const latest = units[1]!.text;
    assert.ok(latest.includes(message.content));
    originals.add(latest);
    history = mergeArchivedSummary(history, units.map(u => u.text));
    assert.ok(history.length <= WINDOW_SUMMARY_CHARS && history.startsWith(opening) && history.endsWith(latest));
    assert.ok(history.split("\n").every(line => originals.has(line)));
  }
  assert.doesNotMatch(history, /观测第1天/u);
});
