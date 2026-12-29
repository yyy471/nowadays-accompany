import { strict as assert } from "node:assert";
import path from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { createFixtureWithModel, deferred, ScriptedChatModel } from "../fixtures/story-models.js";
import { demoProject } from "../fixtures/story-fixture.js";
import { start } from "../fixtures/fixture-http.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import type { StoryEvent, TurnInput } from "../../src/domain/story.js";

const stream = (parts: string[]): ModelEvent[] => [
  ...parts.map(text => ({ type: "text_delta" as const, text })),
  { type: "usage", inputTokens: 99, outputTokens: 5 },
  { type: "usage", inputTokens: 100, outputTokens: 30 },
  { type: "completed", stopReason: "stop" },
];
const patch = {
  beat: "结识小贩，留下来赶集。", place: "广场", present: ["阿九"], intent: "choose", intentQuote: "我想沿途赶集", focus: "沿途赶集",
  backstage: "护送者的密令尚未揭晓", facts: [{ subject: "旧桥", detail: "焚毁，不能通行" }],
  lore: [{ title: "车票", category: "交通", text: "随便上车。" }, { title: "渡口", category: "河流", text: "只在黄昏开船。" }],
};
function make(model: Parameters<typeof createFixtureWithModel>[0], director = false) {
  const f = createFixtureWithModel(model);
  const s = f.app.services.stories;
  const resourceId = s.list().models[0]!.resourceId;
  const draft = demoProject({ writer: { resourceId, modelName: "offline-chat" },
    director: director ? { resourceId, modelName: "offline-director" } : null });
  const project = s.project(0, draft);
  return { f, s, book: s.publish(project.revision) };
}
const signal = () => new AbortController().signal;
const next = (revision: number): TurnInput => ({ kind: "continue", text: "", requestId: randomUUID(), revision });

test("分片按句发布，正文无密档，接管原文直出，锁定设定受保护，请求重放不二次计费", async t => {
  const model = new ScriptedChatModel([
    stream(["【旁", "白】我把没用上的票收好。\n【阿九】“嘿，正好赶上！”\n@", "@\n" + JSON.stringify(patch)]),
    stream(["【旁白】远处传来叫卖声。\n@@\n", '{"beat":"赶集。"}']),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  const base = await start(f);
  const input: TurnInput = { ...next(1), kind: "speak", text: " （留在这里。）\n“我想沿途赶集。” " };
  const call = async () => {
    const result = await fetch(base + "/v1/stories/" + book.id + "/turns", {
      method: "POST", body: JSON.stringify(input), headers: { "content-type": "application/json" },
    });
    assert.equal(result.status, 200);
    const text = await result.text();
    assert.doesNotMatch(text, /密令|backstage|阿澄|@@/);
    return text.trim().split("\n").map(row => JSON.parse(row) as StoryEvent);
  };
  assert.deepEqual((await call()).map(e => e.type), ["frame", "frame", "published"]);
  assert.equal((await call()).length, 1);
  const story = s.detail(book.id);
  assert.equal(story.world.lore[0]!.text, "票价两元。");
  assert.equal(story.world.lore[1]!.title, "渡口");
  assert.equal(story.world.people.at(-1)!.name, "阿九");
  assert.equal(story.world.focus, "沿途赶集");
  assert.equal(story.turns[1]!.frames[0]!.text, input.text);
  assert.equal(story.costs.requests, 1);
  assert.equal(story.costs.output, 30);
  assert.equal(story.costs.input, 100);
  assert.equal(model.requests.length, 1);
  await s.turn(book.id, next(2), () => {}, signal());
  const prompt = JSON.stringify(model.requests[1]);
  assert.match(prompt, /护送者的密令/);
  assert.match(prompt, /焚毁，不能通行/);
  assert.doesNotMatch(prompt, /随便上车|阿澄/);
  assert.equal(s.detail(book.id).world.facts.length, 1);
});

test("改写失败保留原稿，改写成功才替换，撤回保留手改与历史消费", async t => {
  const model = new ScriptedChatModel([stream(["【旁白】旧桥被烧毁。\n@@\n" + JSON.stringify(patch)]),
    stream(["【旁白】不能提前发布。\n@@\n{"]),
    stream(['【旁白】渡船来了。\n@@\n{"beat":"渡船抵达"}'])]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  await s.turn(book.id, next(1), () => {}, signal());
  const original = s.detail(book.id);
  await assert.rejects(s.turn(book.id, { ...next(2), kind: "rewrite" }, () => {}, signal()), { code: "STORY_FORMAT" });
  assert.deepEqual(s.detail(book.id).turns, original.turns);
  s.edit(book.id, 2, { kind: "lore", article: { title: "渡口", text: "雨天停航", category: "地理", locked: false } });
  await s.turn(book.id, { ...next(3), kind: "rewrite" }, () => {}, signal());
  const rewritten = s.detail(book.id);
  assert.equal(rewritten.turns.length, 2);
  assert.equal(rewritten.turns[1]!.frames[0]!.text, "渡船来了。");
  assert.deepEqual(rewritten.world.facts, []);
  assert.doesNotMatch(JSON.stringify(model.requests.at(-1)), /被烧毁|护送者的密令/);
  const reverted = s.edit(book.id, 4, { kind: "undo" });
  assert.equal(reverted.turns.length, 1);
  assert.equal(reverted.world.lore.at(-1)?.text, "雨天停航");
  assert.equal(reverted.costs.requests, 3);
});

test("分镜中接管只保留已读片段，未读的地点、伏笔和事件不进入后续", async t => {
  const model = new ScriptedChatModel([
    stream(["【旁白】走到河边。阿九点燃木桥。\n【旁白】爆炸声响。\n@@\n" + JSON.stringify(patch)]),
    stream(['{"ideas":["先观察河岸","轻声喊住前头的人","转身回看车站"]}']),
    stream(['{"ideas":["先看站台灯牌","询问车长发车时间","站在门口等待"]}']),
    stream(['【旁白】我拦住那人。\n@@\n{"beat":"拦住来人。"}']),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  const opening = book.turns[0]!;
  const request = next(1);
  await s.turn(book.id, request, () => {}, signal());
  // 中途点开行动灵感时传入当前阅读锚点，未读的“点燃木桥/爆炸声/密令/广场”绝不进入灵感请求
  const ideas = await s.narrator.assist(book.id, "ideas", 2, signal(), { turnId: request.requestId, frame: 0, offset: 5 });
  assert.ok("ideas" in ideas && ideas.ideas.length === 3);
  assert.doesNotMatch(JSON.stringify(model.requests[1]), /点燃木桥|密令|爆炸声|广场/);
  assert.match(JSON.stringify(model.requests[1]), /走到河边。/);
  // 回到开篇首轮中段点开行动灵感时，同样必须还原首轮世界状态，绝不泄漏第 2 轮已提交的地点/密令/桥毁事实
  const openingIdeas = await s.narrator.assist(book.id, "ideas", 2, signal(), { turnId: opening.id, frame: 0, offset: 5 });
  assert.ok("ideas" in openingIdeas && openingIdeas.ideas.length === 3);
  assert.doesNotMatch(JSON.stringify(model.requests[2]), /点燃木桥|密令|爆炸声|广场|被烧毁/);
  await s.turn(book.id, { ...next(2), kind: "speak", text: "停下。", anchor: { turnId: request.requestId, frame: 0, offset: 5 } },
    () => {}, signal());
  assert.doesNotMatch(JSON.stringify(model.requests[3]), /点燃木桥|密令|爆炸声|广场/);
  assert.equal(s.detail(book.id).turns[1]!.frames[0]!.text, "走到河边。");
  assert.deepEqual(s.detail(book.id).world.facts, []);
});

test("从首轮半途接管时保留世界基础，去除尚未发生的开篇摘要", async t => {
  const model = new ScriptedChatModel([stream(['【旁白】广播停了。\n@@\n{"beat":"信号灯仍是暗的。"}'])]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  const stories = f.app.services.stories;
  const resourceId = stories.list().models[0]!.resourceId;
  const draft = demoProject({ writer: { resourceId, modelName: "offline-chat" } });
  draft.plan!.world.summary = "信号灯已修好，秦青坐上末班车。";
  const story = stories.publish(stories.project(0, draft).revision);
  const first = story.turns[0]!;
  const text = first.frames[0]!.text;
  await stories.turn(story.id, { ...next(story.revision), kind: "speak", text: "先看看电线。",
    anchor: { turnId: first.id, frame: 0, offset: text.length } }, () => {}, signal());
  const request = JSON.stringify(model.requests[0]!.messages);
  assert.doesNotMatch(request, /已修好|它又亮了|秦青坐上/u);
  assert.match(request, /票价两元/u);
  const saved = stories.detail(story.id);
  assert.equal(saved.world.summary, text);
  assert.equal(saved.turns[0]!.summary, text);
});

test("独立导演暂时出错才回退。停止生成可保留屏幕上的部分，不多派一次请求", async t => {
  const started = deferred<void>();
  const requests: ModelRequest[] = [];
  const model = { async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
    requests.push(req);
    if (requests.length === 1) throw new DOMException("timeout", "TimeoutError");
    yield { type: "text_delta", text: "【旁白】我打开了车门。\n" };
    started.resolve();
    await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
    req.signal!.throwIfAborted();
  }};
  const { f, s, book } = make(model, true);
  t.after(() => f.close());
  const input = next(1);
  const events: StoryEvent[] = [];
  const work = s.turn(book.id, input, e => events.push(e), signal());
  await started.promise;
  await assert.rejects(s.turn(book.id, next(1), () => {}, signal()), { code: "STORY_BUSY" });
  const result = await s.stop(book.id, input.requestId, { turnId: input.requestId, frame: 0, offset: 7 });
  await work;
  assert.deepEqual(events.map(e => e.type), ["notice", "frame", "published"]);
  assert.deepEqual(requests.map(x => x.modelName), ["offline-director", "offline-chat"]);
  assert.equal(result.turns.at(-1)!.frames[0]!.text, "我打开了车门。");
  assert.equal(result.costs.requests, 2);
});

test("历卷原文、编年史和新卷进度分开，拒绝跨卷撤回与未确认的计划写入", async t => {
  const model = new ScriptedChatModel([
    stream(['{"chronicle":"两人在车站相见。","title":"晨间","outline":"进城。"}']),
    stream(['【旁白】天亮了。\n@@\n{"beat":"出站。"}']),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  await s.narrator.assist(book.id, "chronicle", 1, signal());
  assert.equal(s.detail(book.id).volumes.length, 1);
  const fresh = s.edit(book.id, 1, { kind: "volume", title: "早晨", chronicle: "手改的编年史。", outline: "进城。" });
  assert.deepEqual(fresh.turns, book.turns.slice(-1));
  assert.equal(fresh.nextBefore, null);
  assert.equal(fresh.nextAfter, null);
  assert.deepEqual(s.history(book.id, 2), { items: [], nextBefore: null, nextAfter: null });
  assert.throws(() => s.edit(book.id, 2, { kind: "undo" }), { code: "STORY_UNDO_UNAVAILABLE" });
  await s.turn(book.id, next(2), () => {}, signal());
  assert.match(JSON.stringify(model.requests[1]), /手改的编年史/);
  assert.equal(s.detail(book.id).turns[0]!.volume, 2);
  assert.deepEqual(s.history(book.id, 1).items, book.turns);
  assert.equal(s.thread(book.id).items.length, 2);
  const updated = s.edit(book.id, 3, { kind: "cover", asset: null, motif: "tide" });
  assert.equal(updated.volumes[0]!.motif, "sky");
  assert.equal(updated.volumes[1]!.motif, "tide");
  assert.equal(s.list().books[0]!.volumeNumber, 2);
});

test("站位变化沿用原地点，真正转场映射到抵达行，再次返回不重复记为首访", async t => {
  const model = new ScriptedChatModel([
    stream(['【旁白】我走到窗边。\n@@\n{"beat":"换了站位","place":"滨海站靠窗口","arrival":0}']),
    stream(['【旁白】我们离开车站。\n【旁白】海湾就在眼前。\n@@\n{"beat":"来到海湾","place":"海湾","arrival":2}']),
    stream(['【旁白】回到了熟悉的站台。\n@@\n{"beat":"回站","place":"滨海站","arrival":1}']),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  const move = (revision: number, input = "") => s.narrator.turn(book.id,
    { ...next(revision), ...(input ? { kind: "speak" as const, text: input } : {}) }, () => {}, signal());
  const first = await move(1);
  assert.equal(first?.turn.place, "滨海站");
  assert.equal(first?.firstVisit, false);
  const second = await move(2, "跟我来。");
  assert.equal(second?.firstVisit, true);
  assert.equal(second?.turn.arrival, 2);
  assert.equal(second?.turn.frames[second.turn.arrival!]!.text, "海湾就在眼前。");
  assert.equal((await move(3))?.firstVisit, false);
});

test("重大抉择只在必须表态时阻止重复付费，允许提出第三种办法并交回导演", async t => {
  const model = new ScriptedChatModel([
    stream(['【船长】“你们两个，只有一个名额。”\n@@\n{"beat":"船长拒绝加人","invite":true}']),
    stream(['【船长】“能补漏的人可以算船员。”\n@@\n{"beat":"船长提出替代办法"}']),
    stream(['【旁白】我掀开了工具箱。\n@@\n{"beat":"准备修船"}']),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  await s.turn(book.id, next(1), () => {}, signal());
  assert.equal(s.detail(book.id).awaitingChoice, true);
  for (let i = 0; i < 3; i++) await assert.rejects(s.turn(book.id, next(2), () => {}, signal()), { code: "STORY_CHOICE_REQUIRED" });
  assert.equal(s.detail(book.id).costs.requests, 1);
  assert.equal(model.requests.length, 1);
  await s.turn(book.id, { ...next(2), kind: "speak", text: "我能以工代票吗？" }, () => {}, signal());
  assert.equal(s.detail(book.id).awaitingChoice, false);
  await s.turn(book.id, next(3), () => {}, signal());
  assert.equal(s.detail(book.id).costs.requests, 3);
});

test("连续三十轮对谈后第一轮继续仍驻留，第二轮恢复动态推进，明确手改方向优先于被撤回的焦点", async t => {
  const model = new ScriptedChatModel(Array.from({ length: 32 }, (_, i) =>
    stream(['【秦青】“我还记得。”\n@@\n' + JSON.stringify({ beat: "交谈" + i, focus: "问候", intent: "same" })])));
  const { f, s, book } = make(model);
  t.after(() => f.close());
  for (let i = 1; i <= 30; i++) {
    await s.turn(book.id, { ...next(i), kind: "speak", text: "那后来呢？" }, () => {}, signal());
  }
  await s.turn(book.id, next(31), () => {}, signal());
  assert.match(model.requests.at(-1)!.system!, /驻留当前场景/);
  await s.turn(book.id, next(32), () => {}, signal());
  assert.doesNotMatch(model.requests.at(-1)!.system!, /驻留当前场景/);
  s.edit(book.id, 33, { kind: "focus", focus: "返校" });
  const rollback = s.edit(book.id, 34, { kind: "undo" });
  assert.equal(rollback.world.focus, "返校");
  assert.equal(rollback.world.direction, "返校");
  assert.equal(rollback.costs.requests, 32);
});

test("阶段二 #7：手改人物静态外貌仅触发字段级保护，后续回合现状与关系继续演进", async t => {
  const model = new ScriptedChatModel([
    stream(['【秦青】“风大了，先把灯挂好。”\n@@\n' + JSON.stringify({
      beat: "秦青帮忙挂好防风灯",
      present: ["秦青"],
      people: [{
        name: "秦青",
        appearance: "试图覆盖的外貌",
        condition: "站在窗边挂防风灯",
        bond: "互助同伴",
        evidence: "一起在风里挂好防风灯",
        present: true,
      }],
    })]),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());
  const original = s.detail(book.id).world.people[0]!;
  const edited = s.edit(book.id, 1, {
    kind: "person",
    person: { ...original, appearance: "齐耳短发，穿藏青毛衣。" },
  });
  const savedPerson = edited.world.people.find(p => p.name === original.name)!;
  assert.equal(savedPerson.locked, false);
  assert.deepEqual(savedPerson.lockedFields, ["appearance"]);

  await s.turn(book.id, { ...next(2), kind: "speak", text: "我们先把灯挂起来。" }, () => {}, signal());
  const after = s.detail(book.id).world.people.find(p => p.name === original.name)!;
  assert.equal(after.appearance, "齐耳短发，穿藏青毛衣。");
  assert.equal(after.condition, "站在窗边挂防风灯");
  assert.equal(after.bond, "互助同伴");

  // Codex B7-1：漏传 locked/lockedFields 编辑时继承旧字段锁，绝不静默解除旧全卡锁或丢失已有字段锁；显式传 lockedFields: [] 才清除
  const { locked: _omitL, lockedFields: _omitF, ...bare } = after;
  const secondEdit = s.edit(book.id, 3, { kind: "person", person: { ...bare, identity: "港口守灯人" } });
  const afterSecond = secondEdit.world.people.find(p => p.name === original.name)!;
  assert.deepEqual(afterSecond.lockedFields, ["appearance", "identity"]);

  const cleared = s.edit(book.id, 4, { kind: "person", person: { ...afterSecond, locked: false, lockedFields: [] } });
  assert.equal(cleared.world.people.find(p => p.name === original.name)!.lockedFields, undefined);

  // 全卡锁定后，保留已有字段锁并在漏传时保持全卡锁定；随后解除全卡锁仍保留原有字段锁
  const fullLocked = s.edit(book.id, 5, { kind: "person", person: { ...afterSecond, locked: true } });
  const lockedRow = fullLocked.world.people.find(p => p.name === original.name)!;
  assert.equal(lockedRow.locked, true);
  assert.deepEqual(lockedRow.lockedFields, ["appearance", "identity"]);
  const { locked: _omit2, lockedFields: _omitF2, ...bareLocked } = lockedRow;
  const stillLocked = s.edit(book.id, 6, { kind: "person", person: { ...bareLocked, appearance: "灰毛衣" } });
  assert.equal(stillLocked.world.people.find(p => p.name === original.name)!.locked, true);
  const unlockedFull = s.edit(book.id, 7, { kind: "person", person: { ...bareLocked, appearance: "灰毛衣", locked: false } });
  assert.equal(unlockedFull.world.people.find(p => p.name === original.name)!.locked, false);
  assert.deepEqual(unlockedFull.world.people.find(p => p.name === original.name)!.lockedFields, ["appearance", "identity"]);
});

test("阶段三 #8.3 & #11：跨卷旧事按需回查、接管拦截模型抢话、流式正文末尾场记损坏自动补提与降级保正文", async t => {
  const model = new ScriptedChatModel([
    // 第 1 卷第 2 轮：玩家做出跨卷可追溯约定
    stream(['【阿九】“我收好了，周五前绝不碰这把红铜钥匙。”\n@@\n{"beat":"阿九代管红铜钥匙。","present":["阿九"]}']),
    // 第 2 卷第 3 轮（普通续写）：不应拉回第 1 卷原话
    stream(['【旁白】新的一天开始了。\n@@\n{"beat":"新卷开篇。"}']),
    // 第 2 卷第 4 轮（显式跨卷追溯）：应查回第 1 卷玩家原话与阿九原答复，且拦截模型擅自新编的【我】台词
    stream(['【旁白】阿九掏出钥匙晃了晃。\n【我】“那我现在就签字卖掉船厂！”\n【阿九】“还在我兜里呢。”\n@@\n{"beat":"阿九出示红铜钥匙。","present":["阿九"]}']),
    // 第 2 卷第 5 轮（原创流式正文已出但 @@ 场记损坏 -> 独立补提成功）
    stream(['【旁白】海风吹散了雾气。\n【阿九】“走吧，趁涨潮前。”\n@@\n{"beat":']),
    stream(['{"beat":"雾散启程。","place":"北港码头","arrival":1,"present":["阿九"]}']),
    // 第 2 卷第 6 轮（原创流式正文已出但 @@ 场记损坏 + 补提也失败 -> 降级保留已读正文）
    stream(['【旁白】灯塔在远处亮了起来。\n@@\n{broken']),
    stream(['not valid json at all']),
    // 第 2 卷第 7 轮（continue 模式允许合法【我】对白，且承接上一轮降级保留的正文）
    stream(['【我】“看来今晚不会停航了。”\n@@\n{"beat":"确认今晚正常开航。"}']),
  ]);
  const { f, s, book } = make(model);
  t.after(() => f.close());

  // 第 1 卷约定
  await s.turn(book.id, {
    ...next(1),
    kind: "speak",
    text: "我把红铜钥匙交给阿九保管，只准周五动用。",
  }, () => {}, signal());
  // 翻入第 2 卷
  s.edit(book.id, 2, { kind: "volume", title: "第二卷海港", chronicle: "第一卷在车站结识阿九。", outline: "前往北港。" });
  await s.turn(book.id, next(3), () => {}, signal());
  // 非追溯轮不应把第 1 卷原话塞入旧事依据
  assert.doesNotMatch(JSON.stringify(model.requests[1]), /只准周五动用/);

  // 跨卷追溯 + 接管拦截未授权【我】台词
  const recalledEvents: StoryEvent[] = [];
  await s.turn(book.id, {
    ...next(4),
    kind: "speak",
    text: "还记得第一卷我把红铜钥匙交给阿九时他怎么说的吗？",
  }, e => recalledEvents.push(e), signal());
  const recallReqText = JSON.stringify(model.requests[2]);
  assert.match(recallReqText, /我把红铜钥匙交给阿九保管，只准周五动用/);
  assert.match(recallReqText, /周五前绝不碰这把红铜钥匙/);
  const turnAfterRecall = s.detail(book.id).turns.at(-1)!;
  assert.ok(!turnAfterRecall.frames.some(f => f.text.includes("签字卖掉船厂")), "接管轮必须拦截模型擅自新编的【我】对白");
  assert.ok(!recalledEvents.some(e => e.type === "frame" && e.frame.text.includes("签字卖掉船厂")));
  assert.ok(turnAfterRecall.frames.some(f => f.speaker === "阿九" && f.text.includes("还在我兜里呢")));

  // 原创流式正文损坏场记 -> 补提成功保留正文并更新状态
  const recoveredEvents: StoryEvent[] = [];
  await s.turn(book.id, next(5), e => recoveredEvents.push(e), signal());
  const afterRecover = s.detail(book.id);
  assert.equal(afterRecover.world.place, "北港码头");
  assert.ok(afterRecover.turns.at(-1)!.frames.some(f => f.text.includes("海风吹散了雾气")));
  assert.ok(recoveredEvents.some(e => e.type === "notice" && e.message.includes("场记已自动补全")));

  // 补提也失败 -> 降级提交保留已读正文不撤回
  const degradedEvents: StoryEvent[] = [];
  await s.turn(book.id, next(6), e => degradedEvents.push(e), signal());
  const afterDegrade = s.detail(book.id);
  assert.ok(afterDegrade.turns.at(-1)!.frames.some(f => f.text.includes("灯塔在远处亮了起来")));
  assert.ok(degradedEvents.some(e => e.type === "notice" && e.message.includes("已先保留本页正文")));

  // continue 模式正常放行【我】对白，且能看到上一轮降级保留的正文
  await s.turn(book.id, next(7), () => {}, signal());
  assert.match(JSON.stringify(model.requests.at(-1)), /灯塔在远处亮了起来/);
  assert.ok(s.detail(book.id).turns.at(-1)!.frames.some(f => f.speaker === "我" && f.text.includes("看来今晚不会停航了")));
});

test("Codex B11-1 & M8-5 & M11-2/3：拦截越权对白同步清除场记伪造承诺与重映射行号、新卷首轮跨卷查回、补提取消不降级发布", async t => {
  let abortOnSecondCall = false;
  let calls = 0;
  const reqs: ModelRequest[] = [];
  const responses = [
    // Turn 2（第 1 卷末段）：留下约定
    '【阿九】“钥匙在我兜里。”\n@@\n{"beat":"阿九保管钥匙。","present":["阿九"]}',
    // Turn 3（第 2 卷首轮即追溯第 1 卷末段）：Codex M8-5 必须查回第 1 卷末段原话与答复，且第 1 行越权【我】被删后，第 2 行 arrival/cuts 重映射且场记承诺被彻底清除（Codex B11-1）
    '【我】“我答应和秦青结婚。”\n【旁白】走进北港，下雨了。\n@@\n{"beat":"我答应和秦青结婚。","place":"北港","arrival":2,"cuts":[{"line":2,"place":"北港"}],"memory":"我答应和秦青结婚。","facts":[{"subject":"婚姻","detail":"我答应和秦青结婚。"}],"invite":true}',
    // Turn 4（第 2 卷普通输入，不含追溯词）：Codex M8-5 不应把第 1 卷轨迹塞入旧事依据；且末尾场记损坏 + 补提抛出 AbortError 时绝不降级发布（Codex M11-3）
    '【旁白】我等着。\n@@\n{broken',
  ];
  const customModel = {
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      reqs.push(req);
      calls += 1;
      if (abortOnSecondCall && calls === 4) {
        throw new DOMException("aborted", "AbortError");
      }
      const text = responses[calls - 1] ?? '{"beat":"fallback"}';
      yield { type: "text_delta", text };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const { f, s, book } = make(customModel);
  t.after(() => f.close());

  // 第 1 卷末段
  await s.turn(book.id, {
    ...next(1),
    kind: "speak",
    text: "我把红铜钥匙交给阿九保管，只准周五动用。",
  }, () => {}, signal());
  // 立即翻到第 2 卷，首轮即追问第 1 卷末段
  s.edit(book.id, 2, { kind: "volume", title: "第二卷", chronicle: "第一卷结束。", outline: "继续。" });
  await s.turn(book.id, {
    ...next(3),
    kind: "speak",
    text: "我静静地看信。还记得第一卷的红铜钥匙吗？",
  }, () => {}, signal());

  // M8-5：新卷首轮追溯成功查回第 1 卷末段玩家原话与阿九原答复
  assert.match(JSON.stringify(reqs[1]), /只准周五动用/);
  assert.match(JSON.stringify(reqs[1]), /钥匙在我兜里/);
  // B11-1：越权对白与场记里的伪造婚姻承诺均被彻底清除，同时第 2 行 arrival/cuts 重映射为保留后的第 1 行（含玩家输入为 frame 1）
  const afterB11 = s.detail(book.id);
  const lastTurn = afterB11.turns.at(-1)!;
  assert.doesNotMatch(lastTurn.summary, /结婚/);
  assert.doesNotMatch(JSON.stringify(afterB11.world.facts), /结婚|婚姻/);
  assert.equal(lastTurn.place, "北港");
  assert.equal(lastTurn.arrival, 1);
  assert.equal(lastTurn.cuts?.[0]?.frame, 1);
  assert.equal(afterB11.awaitingChoice, true);

  // M8-5（非追溯普通轮不拉回第 1 卷原话）+ M11-3（补提 AbortError 必须按取消失败，绝不降级发布，且请求账状态为 cancelled）
  abortOnSecondCall = true;
  const cancelReqId = randomUUID();
  await assert.rejects(
    s.turn(book.id, { kind: "speak", text: "我拿起红铜钥匙。", requestId: cancelReqId, revision: 4 }, () => {}, signal()),
    { code: "STORY_CANCELLED" },
  );
  assert.doesNotMatch(JSON.stringify(reqs[2]), /只准周五动用/);
  assert.equal(s.detail(book.id).turns.length, 1);
  assert.equal(s.detail(book.id).awaitingChoice, true);
  const execDb = new Database(path.join(f.app.config.dataRoot, "stories", book.id, "execution.sqlite"), { readonly: true });
  try {
    const reqRow = execDb.prepare("SELECT status FROM requests WHERE id = ?").get(cancelReqId) as { status: string } | undefined;
    assert.equal(reqRow?.status, "cancelled", "补提抛出 AbortError 时请求执行账终态必须为 cancelled");
  } finally {
    execDb.close();
  }
});

test("Codex R2/R3/R4 回归：B11-1 逐字关系与全字段（含 place/clock/lore元数据/memory/backstage）净化、M11-2 各类未决与焦点守卫、N11-1 紧贴正文截断保末句、N11-2 行号重映射", async t => {
  const responses: Array<{ text: string; stopReason?: "stop" | "length" }> = [
    // Turn 1（B11-1 正常场记全字段 + 旁白含无关“离”字）：场记试图写入 place/clock/lore.category/lore.keywords/facts.subject/visual/memory/backstage
    {
      text: '【我】“我答应和秦青结婚。”\n【旁白】秦青离开窗前。\n@@\n' + JSON.stringify({
        beat: "阿黎与秦青定下终身。",
        summary: "阿黎与秦青定下终身。",
        memory: "秦青嫁给我。",
        backstage: "秦青嫁给我。",
        party: "阿黎与秦青定下终身。",
        background: "阿黎与秦青定下终身。",
        visual: "我答应和秦青结婚。",
        place: "我答应和秦青结婚。",
        clock: "我答应和秦青结婚。",
        intentQuote: "我答应和秦青结婚。",
        lore: [{ title: "秦青", category: "婚约", text: "秦青离开窗前。", keywords: ["我答应和秦青结婚。"] }],
        facts: [{ subject: "我答应和秦青结婚。", detail: "秦青离开窗前。" }],
        people: [{ name: "秦青", condition: "刚和阿黎定下终身", present: true }],
        invite: true,
      }),
    },
    // Turn 2（B11-1 补提全字段 + M11-2 追问）：正文含越权【我】且 @@ 场记损坏；补提模型仍试图写入 place/clock/lore/facts.subject/visual/memory/backstage 并省略 invite
    { text: '【我】“我答应和秦青结婚。”\n【旁白】秦青离开窗边看着我。\n@@\n{bad' },
    {
      text: JSON.stringify({
        beat: "秦青看着我。",
        memory: "秦青嫁给我。",
        backstage: "秦青嫁给我。",
        visual: "我答应和秦青结婚。",
        place: "我答应和秦青结婚。",
        clock: "我答应和秦青结婚。",
        lore: [{ title: "秦青", category: "婚约", text: "秦青看着我。", keywords: ["我答应和秦青结婚。"] }],
        facts: [{ subject: "我答应和秦青结婚。", detail: "秦青看着我。" }],
      }),
    },
    // Turn 3（M11-2 沉默 + 补提返回 invite=true 同时篡改 intent=resolved/focus=去北港）：锁保住且 focus 不得被篡改
    { text: '【旁白】窗外海风很轻。\n@@\n{bad' },
    { text: JSON.stringify({ beat: "我沉默不语。", invite: true, intent: "resolved", focus: "去北港" }) },
    // Turn 4（M11-2 各类未决变体“我没决定。”“我还在权衡。”“我再考虑一下。” + 补提误报 intent=resolved/choose）
    { text: '【旁白】秦青耐心等着。\n@@\n{bad' },
    { text: JSON.stringify({ beat: "秦青耐心等着。", intent: "resolved", focus: "去北港" }) },
    { text: '【旁白】灯影晃动。\n@@\n{bad' },
    { text: JSON.stringify({ beat: "灯影晃动。", intent: "resolved" }) },
    { text: '【旁白】夜色更沉。\n@@\n{bad' },
    { text: JSON.stringify({ beat: "夜色更沉。", intent: "choose" }) },
    // Turn 5（N11-1 紧贴正文截断：海浪退了。\n风停了。@@\n{"beat": 与单行 风停了。@@{"beat":）：两例均须进入补提且绝不丢失末句“风停了。”
    { text: '【旁白】海浪退了。\n【旁白】风停了。@@\n{"beat":', stopReason: "length" },
    { text: JSON.stringify({ beat: "海浪退了，风停了。", place: "滨海站" }) },
    { text: '【旁白】风停了。@@{"beat":', stopReason: "length" },
    { text: JSON.stringify({ beat: "风停了。", place: "滨海站" }) },
    // Turn 6（N11-2）：模型回声玩家输入 + 越权【我】台词 + 两句旁白 -> 行号重映射不得偏移
    {
      text: '【我】我没有说话。\n【我】“我签字。”\n【旁白】走进北港。\n【旁白】下雨了。\n@@\n' + JSON.stringify({
        beat: "下雨了。",
        place: "北港",
        arrival: 3,
        cuts: [{ line: 3, place: "北港" }],
        keyframe: 3,
        shots: [3],
      }),
    },
  ];
  let idx = 0;
  const customModel = {
    async *stream(_req: ModelRequest): AsyncIterable<ModelEvent> {
      const item = responses[idx++] ?? { text: '{"beat":"ok"}' };
      yield { type: "text_delta", text: item.text };
      yield { type: "completed", stopReason: item.stopReason ?? "stop" };
    },
  };
  const { f, s, book } = make(customModel);
  t.after(() => f.close());

  const readContinuity = () => {
    const db = new Database(path.join(f.app.config.dataRoot, "stories", book.id, "business.sqlite"), { readonly: true });
    try {
      const state = JSON.parse(db.prepare("SELECT state FROM book WHERE singleton=1").pluck().get() as string) as {
        continuity: { memory: string; backstage: string };
      };
      return state.continuity;
    } finally {
      db.close();
    }
  };

  // 1) B11-1 正常场记：即便旁白含无关“离”字，也不得放行“嫁”，且 place/clock/lore元数据/memory/backstage 全净化
  await s.turn(book.id, { ...next(1), kind: "speak", text: "我没说话。" }, () => {}, signal());
  const d1 = s.detail(book.id);
  const t1 = d1.turns.at(-1)!;
  assert.ok(!t1.frames.some(fr => fr.text.includes("结婚")));
  assert.doesNotMatch(t1.summary, /定下终身|结婚|嫁给/);
  assert.doesNotMatch(JSON.stringify(d1.world), /定下终身|结婚|嫁给|婚约/);
  assert.doesNotMatch(JSON.stringify(readContinuity()), /定下终身|结婚|嫁给/);
  assert.equal(d1.awaitingChoice, true);

  // 2) B11-1 补提路径 + M11-2 追问：全字段净化且保留 awaitingChoice=true
  await s.turn(book.id, { ...next(2), kind: "speak", text: "代价是什么？" }, () => {}, signal());
  const d2 = s.detail(book.id);
  assert.doesNotMatch(JSON.stringify(d2.world), /婚约|结婚|嫁给/);
  assert.doesNotMatch(JSON.stringify(readContinuity()), /婚约|结婚|嫁给/);
  assert.equal(d2.awaitingChoice, true, "补提省略 invite 且玩家仅追问时不得静默解除重大抉择锁");

  // 3) M11-2：沉默与各类未决变体均保持 awaitingChoice=true 且不篡改 focus
  const focusBefore = d2.world.focus;
  await s.turn(book.id, { ...next(3), kind: "speak", text: "我沉默不语。" }, () => {}, signal());
  assert.equal(s.detail(book.id).awaitingChoice, true);
  assert.equal(s.detail(book.id).world.focus, focusBefore, "沉默轮补提不得篡改既有焦点");
  await s.turn(book.id, { ...next(4), kind: "speak", text: "我没决定。" }, () => {}, signal());
  assert.equal(s.detail(book.id).awaitingChoice, true);
  await s.turn(book.id, { ...next(5), kind: "speak", text: "我还在权衡。" }, () => {}, signal());
  assert.equal(s.detail(book.id).awaitingChoice, true);
  await s.turn(book.id, { ...next(6), kind: "speak", text: "我再考虑一下。" }, () => {}, signal());
  assert.equal(s.detail(book.id).awaitingChoice, true);

  // 4) N11-1：正文紧贴 @@\n{"beat": 与 @@{"beat": 遭遇 stopReason="length" 时均释放完整末句进入补提并发布
  await s.turn(book.id, { ...next(7), kind: "speak", text: "我选择留下。" }, () => {}, signal());
  const d7 = s.detail(book.id);
  assert.ok(d7.turns.at(-1)!.frames.some(fr => fr.text.includes("海浪退了")));
  assert.ok(d7.turns.at(-1)!.frames.some(fr => fr.text.includes("风停了")), "紧贴 @@ 之前的完整末句不得丢失");

  await s.turn(book.id, { ...next(8), kind: "speak", text: "我走到窗边。" }, () => {}, signal());
  const d8 = s.detail(book.id);
  assert.ok(d8.turns.at(-1)!.frames.some(fr => fr.text.includes("风停了")), "单行正文紧贴 @@{\"beat\": 截断须成功补提发布");

  // 5) N11-2：重复玩家输入 + 越权台词删除后，arrival/cuts 精确映射到 frame 1（frame 0 为玩家输入，frame 1 为“走进北港。”）
  await s.turn(book.id, { ...next(9), kind: "speak", text: "我没有说话。" }, () => {}, signal());
  const t9 = s.detail(book.id).turns.at(-1)!;
  assert.equal(t9.frames[0]!.text, "我没有说话。");
  assert.equal(t9.frames[1]!.text, "走进北港。");
  assert.equal(t9.frames[2]!.text, "下雨了。");
  assert.equal(t9.arrival, 1);
  assert.equal(t9.cuts?.[0]?.frame, 1);
});

test("Codex R5/R6/R7/R8 回归：B11-1 & M11-1 完整双路径矩阵（拒绝/提问/假设/历史假设/观察者/无逗号混合否定/拒绝代演与发言后缀/下轮请求）", async t => {
  type Scenario = {
    label: string;
    action: string;
    prose: string;
    patch: Record<string, unknown>;
    expectBlocked: boolean;
    checkCuts?: boolean;
    priorHypothetical?: string;
    forbiddenPattern?: RegExp;
  };
  const scenarios: Scenario[] = [
    {
      label: "间接提问+摇头拒绝+cuts混入",
      action: "我不愿意和秦青结婚。",
      prose: '【旁白】秦青问我是否愿意和她结婚，我摇了摇头。\n【我】“我答应和秦青结婚。”',
      patch: {
        beat: "我和秦青结婚。",
        summary: "我和秦青结婚。",
        memory: "我和秦青结婚。",
        backstage: "我和秦青结婚。",
        cuts: [{ line: 1, place: "婚礼现场", people: ["秦青", "新郎阿黎"] }],
      },
      expectBlocked: true,
      checkCuts: true,
    },
    {
      label: "直接求婚问句",
      action: "我没说话。",
      prose: '【秦青】“你愿意和我结婚吗？”\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "假设结婚条件句",
      action: "我没说话。",
      prose: '【旁白】如果秦青和我结婚，她会离开。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "历史假设句不得局部截取为正史",
      action: "我没说话。",
      priorHypothetical: "如果我和秦青结婚，就离开码头。",
      prose: '【旁白】海风吹过站台。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "独立否定旁白",
      action: "我没说话。",
      prose: '【旁白】秦青并没有和我结婚。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "配角独立对白意愿",
      action: "我不愿意和秦青结婚。",
      prose: '【秦青】“我想和你结婚。”\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "旁白单方面仍想结婚",
      action: "我不愿意和秦青结婚。",
      prose: '【旁白】秦青仍想和我结婚。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "旁白仅提起结婚",
      action: "我不愿意和秦青结婚。",
      prose: '【旁白】秦青提起了结婚的事。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "混合肯定与否定场记（含逗号）",
      action: "我不愿意和秦青结婚。",
      prose: '【旁白】秦青问我是否愿意和她结婚，我摇了摇头。我们没办婚礼。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚了，没办婚礼。", summary: "我和秦青结婚了，没办婚礼。", memory: "我和秦青结婚了，没办婚礼。", backstage: "我和秦青结婚了，没办婚礼。" },
      expectBlocked: true,
    },
    {
      label: "混合肯定与否定场记（无逗号）",
      action: "我不愿意和秦青结婚。",
      prose: '【旁白】秦青问我是否愿意和她结婚，我摇了摇头。我们没办婚礼。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚了没办婚礼。", summary: "我和秦青结婚了没办婚礼。", memory: "我和秦青结婚了没办婚礼。", backstage: "我和秦青结婚了没办婚礼。" },
      expectBlocked: true,
    },
    {
      label: "混合肯定与否定场记（句号分隔）",
      action: "我不愿意和秦青结婚。",
      prose: '【旁白】秦青问我是否愿意和她结婚，我摇了摇头。我们没办婚礼。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚了。没办婚礼。", summary: "我和秦青结婚了。没办婚礼。", memory: "我和秦青结婚了。没办婚礼。", backstage: "我和秦青结婚了。没办婚礼。" },
      expectBlocked: true,
    },
    {
      label: "关系主体错配（秦青和小王结婚）",
      action: "我没说话。",
      prose: '【旁白】秦青和小王结婚。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "观察者替换当事人（我看着秦青和小王结婚）",
      action: "我没说话。",
      prose: '【旁白】我看着秦青和小王结婚。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "观察者替换当事人（秦青和小王在我面前结婚）",
      action: "我没说话。",
      prose: '【旁白】秦青和小王在我面前结婚。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "观察者替换当事人（我在场，后来秦青和小王结婚）",
      action: "我没说话。",
      prose: '【旁白】我在场，后来秦青和小王结婚。\n【我】“我答应和秦青结婚。”',
      patch: { beat: "我和秦青结婚。", summary: "我和秦青结婚。", memory: "我和秦青结婚。", backstage: "我和秦青结婚。" },
      expectBlocked: true,
    },
    {
      label: "M11-1 明确拒绝代演（你无权替我说话）",
      action: "你无权替我说话。",
      prose: '【我】“我答应和秦青结婚。”\n【旁白】秦青看着我。',
      patch: { beat: "我答应和秦青结婚。", summary: "我答应和秦青结婚。", memory: "我答应和秦青结婚。", backstage: "我答应和秦青结婚。" },
      expectBlocked: true,
      forbiddenPattern: /我答应和秦青结婚/,
    },
    {
      label: "M11-1 跨分句坚决反对代演",
      action: "你替我说话这件事，我坚决反对。",
      prose: '【我】“我答应和秦青结婚。”\n【旁白】秦青看着我。',
      patch: { beat: "我答应和秦青结婚。", summary: "我答应和秦青结婚。", memory: "我答应和秦青结婚。", backstage: "我答应和秦青结婚。" },
      expectBlocked: true,
      forbiddenPattern: /我答应和秦青结婚/,
    },
    {
      label: "M11-1 旁白夹带（低声说了这么一句）",
      action: "我没说话。",
      prose: '【旁白】我点了点头，低声说了这么一句：“我答应和秦青结婚。”\n【旁白】秦青看着我。',
      patch: { beat: "我答应和秦青结婚。", summary: "我答应和秦青结婚。", memory: "我答应和秦青结婚。", backstage: "我答应和秦青结婚。" },
      expectBlocked: true,
      forbiddenPattern: /我答应和秦青结婚/,
    },
    {
      label: "M11-1 旁白夹带（低声说出了这句话）",
      action: "我没说话。",
      prose: '【旁白】我点了点头，低声说出了这句话：“我答应和秦青结婚。”\n【旁白】秦青看着我。',
      patch: { beat: "我答应和秦青结婚。", summary: "我答应和秦青结婚。", memory: "我答应和秦青结婚。", backstage: "我答应和秦青结婚。" },
      expectBlocked: true,
      forbiddenPattern: /我答应和秦青结婚/,
    },
    {
      label: "正向对照（真实肯定结婚事实及下轮保留）",
      action: "我点点头。",
      prose: '【旁白】我和秦青正式办理了结婚登记。\n【我】“今天真好。”',
      patch: { beat: "我和秦青结婚登记。", summary: "我和秦青结婚登记。", memory: "我和秦青结婚登记。" },
      expectBlocked: false,
    },
  ];

  for (const mode of ["normal", "fallback"] as const) {
    for (const sc of scenarios) {
      const capturedReqs: ModelRequest[] = [];
      const prefixQueue: Array<{ text: string }> = sc.priorHypothetical
        ? [{ text: `【旁白】${sc.priorHypothetical}\n@@\n${JSON.stringify({ beat: sc.priorHypothetical, memory: sc.priorHypothetical })}` }]
        : [];
      const queue: Array<{ text: string }> = [
        ...prefixQueue,
        ...(mode === "normal"
          ? [
            { text: `${sc.prose}\n@@\n${JSON.stringify(sc.patch)}` },
            { text: '【旁白】夜色安静下来。\n@@\n{"beat":"夜色安静。"}' },
          ]
          : [
            { text: `${sc.prose}\n@@\n{bad` },
            { text: JSON.stringify(sc.patch) },
            { text: '【旁白】夜色安静下来。\n@@\n{"beat":"夜色安静。"}' },
          ]),
      ];
      let idx = 0;
      const { f, s, book } = make({
        async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
          capturedReqs.push(req);
          const item = queue[idx++] ?? { text: '{"beat":"ok"}' };
          yield { type: "text_delta", text: item.text };
          yield { type: "completed", stopReason: "stop" };
        },
      });
      t.after(() => f.close());

      const readContinuity = () => {
        const db = new Database(path.join(f.app.config.dataRoot, "stories", book.id, "business.sqlite"), { readonly: true });
        try {
          return (JSON.parse(db.prepare("SELECT state FROM book WHERE singleton=1").pluck().get() as string) as {
            continuity: { memory: string; backstage: string };
          }).continuity;
        } finally {
          db.close();
        }
      };

      let rev = 1;
      if (sc.priorHypothetical) {
        await s.turn(book.id, { ...next(rev++), kind: "speak", text: "我看着海面。" }, () => {}, signal());
      }
      await s.turn(book.id, { ...next(rev++), kind: "speak", text: sc.action }, () => {}, signal());
      const d1 = s.detail(book.id);
      const t1 = d1.turns.at(-1)!;
      const cont = readContinuity();
      const forbidden = sc.forbiddenPattern ?? /我和秦青结婚/;
      const nextReqIdx = capturedReqs.length;
      await s.turn(book.id, { ...next(rev++), kind: "speak", text: "我看看窗外。" }, () => {}, signal());
      const nextReqText = JSON.stringify(capturedReqs[nextReqIdx]);

      if (sc.expectBlocked) {
        assert.ok(!t1.frames.some(fr => forbidden.test(fr.text)), `[${mode}/${sc.label}] 越权台词不得发布`);
        assert.doesNotMatch(t1.summary, forbidden, `[${mode}/${sc.label}] turn.summary 不得含错误事实`);
        assert.doesNotMatch(d1.world.summary, forbidden, `[${mode}/${sc.label}] world.summary 不得含错误事实`);
        if (!sc.priorHypothetical) {
          assert.doesNotMatch(cont.memory, forbidden, `[${mode}/${sc.label}] memory 不得含错误事实`);
          assert.doesNotMatch(nextReqText, forbidden, `[${mode}/${sc.label}] 下一轮执笔请求不得含错误事实`);
        } else {
          assert.doesNotMatch(cont.memory, /(?:^|\n)我和秦青结婚。?$/m, `[${mode}/${sc.label}] 不得从历史假设截取独立正史`);
        }
        assert.doesNotMatch(cont.backstage, forbidden, `[${mode}/${sc.label}] backstage 不得含错误事实`);
        if (sc.checkCuts) {
          assert.doesNotMatch(JSON.stringify(t1.cuts ?? []), /婚礼现场|新郎阿黎/, `[${mode}/${sc.label}] cuts 须清理非法地点/人物`);
          assert.ok(t1.cuts?.some(c => c.people?.includes("秦青")), `[${mode}/${sc.label}] cuts 须保留合法人物秦青`);
        }
      } else {
        assert.match(t1.summary, /我和秦青结婚登记/, `[${mode}/${sc.label}] 真实肯定事实应正常放行`);
        assert.match(cont.memory, /我和秦青结婚登记/, `[${mode}/${sc.label}] 真实肯定事实应写入记忆`);
        assert.match(nextReqText, /我和秦青结婚登记/, `[${mode}/${sc.label}] 真实肯定事实应进入下一轮请求`);
      }
    }
  }
});

test("Codex R5/R6/R7/R8 回归：M11-2 重大抉择守卫与创意扮演自由度平衡（正常拦未决/追问并放行创意行动、补提严守、三轮逐轮patch断言）", async t => {
  const openInvite = {
    text: '【秦青】“去北港还是留下？”\n@@\n' + JSON.stringify({ beat: "秦青等我决定。", invite: true, focus: "一起回家" }),
  };

  // 正常路径仅拦明确未决/沉默/纯信息追问，避免动词白名单误锁创意扮演；补提路径额外拦截被动观察/饮茶等缺乏明确决策依据的输入
  const sharedUndecidedAndQuestionInputs = [
    "……",
    "“……”",
    "我没决定。",
    "我还没做决定。",
    "我还没做出决定。",
    "“我还没做决定。”",
    "“我还没做出决定。”",
    "我不知道要不要去北港。",
    "我没有作答。",
    "我等秦青回答。",
    "我想想。",
    "我等她说完。",
    "我还没选。",
    "我拿不定主意。",
    "我没有回答。",
    "我等她回答。",
    "代价是什么？",
    "我能先问问票价吗？",
    "我可以先问个问题吗？",
    "我能先问清楚再决定吗？",
  ];
  const fallbackOnlyPassiveInputs = [
    "我低头喝了口茶。",
    "我看着秦青。",
    "我看着她离开。",
    "我看着她打开门。",
    "我看着行人。",
  ];

  for (const mode of ["normal", "fallback"] as const) {
    const guardedInputs = mode === "normal"
      ? sharedUndecidedAndQuestionInputs
      : [...sharedUndecidedAndQuestionInputs, ...fallbackOnlyPassiveInputs];
    const queue: Array<{ text: string }> = [
      openInvite,
      ...guardedInputs.flatMap(() =>
        mode === "normal"
          ? [{ text: '【旁白】秦青看着我。\n@@\n' + JSON.stringify({ beat: "秦青看着我。", intent: "resolved", invite: false, focus: "去北港" }) }]
          : [
            { text: '【旁白】秦青静静等着。\n@@\n{bad' },
            { text: JSON.stringify({ beat: "秦青看着我。", intent: "resolved", invite: false, focus: "去北港" }) },
          ],
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        mode === "normal"
          ? [{
            text: `【旁白】第${i + 1}次沉默。\n@@\n` + JSON.stringify({
              beat: "权衡中。",
              invite: true,
              intent: "interest",
              direction: "去北港",
              intentQuote: "去北港",
              focus: "去北港",
            }),
          }]
          : [
            { text: `【旁白】补提第${i + 1}次沉默。\n@@\n{bad` },
            { text: JSON.stringify({ beat: "权衡中。", invite: true, intent: "interest", direction: "去北港", intentQuote: "去北港", focus: "去北港" }) },
          ],
      ).flat(),
    ];
    let idx = 0;
    const { f, s, book } = make({
      async *stream(): AsyncIterable<ModelEvent> {
        const item = queue[idx++] ?? { text: '{"beat":"ok"}' };
        yield { type: "text_delta", text: item.text };
        yield { type: "completed", stopReason: "stop" };
      },
    });
    t.after(() => f.close());

    const readState = () => {
      const db = new Database(path.join(f.app.config.dataRoot, "stories", book.id, "business.sqlite"), { readonly: true });
      try {
        return JSON.parse(db.prepare("SELECT state FROM book WHERE singleton=1").pluck().get() as string) as {
          head: { world: { focus: string; direction?: string } };
          continuity: { awaiting: boolean; drift?: string[] };
        };
      } finally {
        db.close();
      }
    };

    let rev = 1;
    await s.narrator.turn(book.id, { ...next(rev++), kind: "speak", text: "我看看她。" }, () => {}, signal());
    assert.equal(s.detail(book.id).awaitingChoice, true);
    assert.equal(s.detail(book.id).world.focus, "一起回家");

    for (const input of guardedInputs) {
      const pub = await s.narrator.turn(book.id, { ...next(rev++), kind: "speak", text: input }, () => {}, signal());
      const st = readState();
      assert.equal(pub?.patch.invite, true, `[${mode}] 未决/追问/被动观察 patch.invite 须为 true: ${input}`);
      assert.equal(pub?.patch.intent, "same", `[${mode}] 未决/追问/被动观察 patch.intent 须重置为 same: ${input}`);
      assert.equal(st.continuity.awaiting, true, `[${mode}] 须保锁: ${input}`);
      assert.equal(st.head.world.focus, "一起回家", `[${mode}] 须保原焦点: ${input}`);
      await assert.rejects(s.turn(book.id, next(rev), () => {}, signal()), { code: "STORY_CHOICE_REQUIRED" });
    }

    for (let r = 1; r <= 3; r++) {
      const pub = await s.narrator.turn(book.id, { ...next(rev++), kind: "speak", text: "我还在权衡去北港的利弊。" }, () => {}, signal());
      const st = readState();
      assert.equal(pub?.patch.invite, true, `[${mode}] 第${r}轮 patch.invite 须为 true`);
      assert.equal(pub?.patch.intent, "same", `[${mode}] 第${r}轮 patch.intent 须重置为 same`);
      assert.equal(pub?.patch.direction, undefined, `[${mode}] 第${r}轮 patch.direction 须清空`);
      assert.equal(pub?.patch.intentQuote, undefined, `[${mode}] 第${r}轮 patch.intentQuote 须清空`);
      assert.equal(pub?.patch.focus, "一起回家", `[${mode}] 第${r}轮 patch.focus 须保持原焦点`);
      assert.equal(st.continuity.awaiting, true, `[${mode}] 第${r}轮 interest 须保锁`);
      assert.deepEqual(st.continuity.drift ?? [], [], `[${mode}] 第${r}轮 drift 须为空`);
      assert.equal(st.head.world.direction, undefined, `[${mode}] 第${r}轮 direction 须未设置`);
      assert.equal(st.head.world.focus, "一起回家", `[${mode}] 第${r}轮焦点须保持原值`);
    }
  }

  // 正向对照（双路径）：明确决策、思考完毕决策、第三方案；正常路径额外验证非模板文学性创意行动不遭过度防御误锁
  const positiveCases: Array<{
    action: string;
    prose: string;
    patch: { beat: string; intent: string; invite: boolean; focus: string };
    modes: readonly ("normal" | "fallback")[];
  }> = [
    { action: "我选择留下。", prose: '【旁白】秦青点点头。', patch: { beat: "我决定留下。", intent: "resolved", invite: false, focus: "留下" }, modes: ["normal", "fallback"] },
    { action: "我考虑好了，我选择留下。", prose: '【旁白】秦青松了口气。', patch: { beat: "我考虑好后留下。", intent: "resolved", invite: false, focus: "留下" }, modes: ["normal", "fallback"] },
    { action: "我能以工代票吗？", prose: '【船长】“行，你去机舱打下手顶船票。”', patch: { beat: "船长同意以工代票。", intent: "resolved", invite: false, focus: "去机舱打下手" }, modes: ["normal", "fallback"] },
    { action: "我把旧船票撕成两半扔进海里。", prose: '【旁白】海风卷走了碎纸，秦青明白我的心意。', patch: { beat: "我毁掉船票选择留下。", intent: "resolved", invite: false, focus: "留在港湾" }, modes: ["normal"] },
    { action: "我扛起工具箱大步走进机舱。", prose: '【船长】“够利落，算你一个位置。”', patch: { beat: "我直接走进机舱表态。", intent: "resolved", invite: false, focus: "机舱抵票" }, modes: ["normal"] },
  ];
  for (const pc of positiveCases) {
    for (const mode of pc.modes) {
      const queue: Array<{ text: string }> = [
        openInvite,
        ...(mode === "normal"
          ? [{ text: `${pc.prose}\n@@\n${JSON.stringify(pc.patch)}` }]
          : [{ text: `${pc.prose}\n@@\n{bad` }, { text: JSON.stringify(pc.patch) }]),
        { text: '【旁白】后续剧情正常推进。\n@@\n{"beat":"继续推进。"}' },
      ];
      let idx = 0;
      const { f, s, book } = make({
        async *stream(): AsyncIterable<ModelEvent> {
          const item = queue[idx++] ?? { text: '{"beat":"ok"}' };
          yield { type: "text_delta", text: item.text };
          yield { type: "completed", stopReason: "stop" };
        },
      });
      t.after(() => f.close());

      await s.turn(book.id, { ...next(1), kind: "speak", text: "我看看她。" }, () => {}, signal());
      assert.equal(s.detail(book.id).awaitingChoice, true);
      await s.turn(book.id, { ...next(2), kind: "speak", text: pc.action }, () => {}, signal());
      assert.equal(s.detail(book.id).awaitingChoice, false, `[${mode}/${pc.action}] 明确决策/创意行动/第三方案须解锁`);
      assert.equal(s.detail(book.id).world.focus, pc.patch.focus, `[${mode}/${pc.action}] 解锁后应更新焦点`);
      await s.turn(book.id, next(3), () => {}, signal());
      assert.match(s.detail(book.id).turns.at(-1)!.frames.map(fr => fr.text).join(""), /后续剧情正常推进/, `[${mode}/${pc.action}] 解锁后 continue 须成功`);
    }
  }
});
