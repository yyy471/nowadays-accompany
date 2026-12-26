import { strict as assert } from "node:assert";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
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
  s.edit(book.id, 1, { kind: "volume", title: "早晨", chronicle: "手改的编年史。", outline: "进城。" });
  assert.throws(() => s.edit(book.id, 2, { kind: "undo" }), { code: "STORY_UNDO_UNAVAILABLE" });
  await s.turn(book.id, next(2), () => {}, signal());
  assert.match(JSON.stringify(model.requests[1]), /手改的编年史/);
  assert.equal(s.detail(book.id).turns[0]!.volume, 2);
  assert.deepEqual(s.history(book.id, 1), book.turns);
  assert.equal(s.thread(book.id).length, 2);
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
