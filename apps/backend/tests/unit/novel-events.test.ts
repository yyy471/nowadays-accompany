import test from "node:test";
import assert from "node:assert/strict";
import { checkNovelFacts, checkVisible, prepareScene, settleTraces } from "../../src/application/story/event-scene.js";
import { turnPrompt } from "../../src/domain/story-continuity.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { parsePatch } from "../../src/domain/story-writing.js";
import { demoProject } from "../fixtures/story-fixture.js";
import {
  decideEvents, evidenceAt, explicitMinutes, finishTimeline, hiddenTerms, initialTimeline, originalEvent, reviewEvents, timeLabel,
  type EventScene, type Original, type Ruling, type Timeline,
} from "../../src/domain/novel-events.js";

const scene: EventScene = { action: "翻开记录", place: "南码头站台", people: ["阿梨"], history: "", situation: "南码头站台有守夜人", background: "natural" };
function event(id: string, minute: number | null, requires: string[] = []) {
  return originalEvent.parse({ id, minute, requires, chapter: 3, kind: "event", place: "山顶灯塔", condition: "点火器就绪",
    intervention: "火星落到引线上", outcome: "纸鸢起飞", witnesses: ["阿梨", "行人"], guard: ["白纸鸢", "真名"],
    clues: [{ kind: "site", source: "南码头站台", text: "白纸鸢迎风升起。", cues: ["抬头"] },
      { kind: "witness", source: "阿梨", text: "有人放飞纸鸢。", delay: 3 },
      { kind: "witness", source: "不在场者", text: "不可能的证词" }] });
}
const book: Original = { startMinute: 240, entry: { from: 1, start: 2, through: 4, role: "行人", identity: "visitor", background: "" },
  events: [event("a", 10), event("b", null, ["a"]), event("c", 240, ["b"])] };
const rule = (id: string, decision: Ruling["decision"], via: number | null = null): Ruling =>
  ({ id, decision, via, present: ["阿梨", "无关路人", "行人"] });
function apply(data: Original, state: Timeline, move: EventScene, rules: Ruling[]) {
  return decideEvents(data, reviewEvents(data, state, move), move, rules);
}
test("报时只接受真实推进，不把预约、假设、否定或私聊中的台词当跳时", () => {
  for (const text of ["“我睡三小时”", "我打算等待两天", "如果等到八点整会如何", "我不等三分钟", "我问他：能不能等到早上八点？"]) {
    assert.equal(explicitMinutes(text, 240, 0), null, text);
  }
  assert.equal(explicitMinutes("躲在没有窗的值班室，按计划一直睡到北都时间八点十分。", 240, 0), 250);
  assert.equal(explicitMinutes("快进到明天下午一点半", 1260, 0), 990);
  assert.equal(explicitMinutes("等到凌晨一点", 1430, 0), 70);
  assert.equal(explicitMinutes("再等半小时", null, 60), 30);
  assert.equal(explicitMinutes("我等了两个钟头，然后出门", null, 0), 120);
  assert.equal(explicitMinutes("休息了一个半小时", null, 0), 90);
  assert.equal(explicitMinutes("等半个时辰", null, 0), 60);
  assert.equal(explicitMinutes("一直等到八点整", null, 0), null);
  assert.equal(explicitMinutes("【场景：三天后】（我走进剧院）", null, 0), 4320);
  assert.equal(explicitMinutes("（三天后我来到门口。）“在吗？”", null, 0), 4320);
  assert.equal(explicitMinutes("三天后，我如约来到门口。", null, 0), 4320);
  assert.equal(explicitMinutes("三天后我来到门口可以吗？", null, 0), null);
  assert.equal(explicitMinutes("（三天后我要不要去？）", null, 0), null);
  assert.equal(explicitMinutes("“三天后到吧。”", null, 0), null);
  assert.equal(explicitMinutes("（周末来到剧院）", null, 0), null);
});

test("开头无钟点时以明确报时对齐，7:59 不提前，跨过 8:00 才能揭示", () => {
  const item = { ...event("change", null), condition: "群岛时间八点整，岛上鸣笛。", cues: ["八点"] };
  const source = { ...book, startMinute: null, events: [item] };
  const tell = (action: string, t: Timeline) => apply(source, t, { ...scene, action }, [rule(item.id, "learn", 0)]);
  const first = tell("群岛时间清晨五点三十五分，我抬头。", initialTimeline());
  assert.equal(first.timeline.origin, 335);
  assert.equal(first.limit, 145);
  const before = tell("我等到七点五十九分。", first.timeline);
  assert.equal(timeLabel(before), "7时59分");
  assert.deepEqual(before.timeline.resolved, {});
  const onTime = tell("我等到八点整。", before.timeline);
  assert.equal(onTime.timeline.elapsed, 145);
  assert.deepEqual(onTime.disclosures.map(d => d.by), [["阿梨"]]);
  assert.deepEqual(onTime.forbidden, ["真名"]);
  assert.deepEqual(tell("再等一分钟。", onTime.timeline).disclosures, []);
});

test("睡过多个节点，必要前提按因果结算。追问只能通过合格渠道，不会重演现场", () => {
  const before = initialTimeline();
  const move = { ...scene, jump: 250 };
  const late = apply(book, before, move, [rule("b", "occur")]);
  assert.deepEqual(before, initialTimeline());
  assert.deepEqual(Object.values(late.timeline.resolved).map(x => x.at), [10, 240, 240]);
  assert.equal(late.timeline.resolved.b!.approximate, true);
  assert.deepEqual(late.timeline.resolved.c!.witnesses, ["阿梨"]);
  assert.equal(late.disclosures.length, 0);
  const missed = apply(book, late.timeline, scene, [rule("c", "learn", 0), rule("b", "learn", 2)]);
  assert.deepEqual(missed.disclosures, []);
  const witnessed = apply(book, missed.timeline, scene, [rule("c", "recount", 0)]);
  assert.equal(witnessed.disclosures[0]?.from, "事后查证");
  assert.equal(witnessed.disclosures[0]?.text, "白纸鸢迎风升起。");
  assert.equal(apply(book, witnessed.timeline, scene, [rule("c", "recount", 0)]).disclosures.length, 0);
  assert.equal(apply(book, late.timeline, { ...scene, action: "翻开记录", situation: "", place: "另一个港口" },
    [rule("c", "recount", 0)]).disclosures.length, 0);
});

test("跨过大量定时变化时，较早的独立警报和未满足条件都要核对；无关章节不因先后被结算", () => {
  const data = { ...book, events: [event("early", null), event("pending", null),
    { ...event("elsewhere", null), chapter: 2 }, ...Array.from({ length: 14 }, (_, n) => event("time" + n, n + 1))] };
  const move = { ...scene, jump: 100 };
  const review = reviewEvents(data, initialTimeline(), move);
  assert.deepEqual([...review.crossed.keys()], ["early", "pending"]);
  assert.equal(review.candidates.length, 16);
  assert.deepEqual(review.candidates.slice(0, 3).map(t => t.id), ["early", "pending", "time0"]);
  const result = decideEvents(data, review, move, [rule("early", "occur"), rule("pending", "wait")]);
  assert.equal(Object.keys(result.timeline.resolved).length, 15);
  assert.equal(result.timeline.resolved.early!.approximate, true);
  assert.equal(result.timeline.resolved.early!.at, 1);
  assert.equal(result.timeline.resolved.pending, undefined);
  assert.equal(result.timeline.resolved.elsewhere, undefined);
  assert.deepEqual(result.disclosures, []);
});

test("主动破坏前提不会拉回原作，干预窗口拦在第一处；暂停世界保持余量", () => {
  const averted = apply(book, initialTimeline(), { ...scene, jump: 250 }, [rule("a", "avert"), rule("c", "occur")]);
  assert.deepEqual(Object.values(averted.timeline.resolved).map(x => x.status), ["averted", "averted", "averted"]);
  const choice = apply(book, initialTimeline(), { ...scene, jump: 300 }, [rule("a", "choice")]);
  assert.equal(choice.timeline.blocked, "a");
  assert.equal(choice.timeline.elapsed, 10);
  assert.equal(choice.jump, 10);
  assert.deepEqual(choice.timeline.resolved, {});
  const paused = apply(book, initialTimeline(), { ...scene, jump: 400, background: "pause" }, []);
  assert.deepEqual(paused.timeline.resolved, {});
  const resumed = apply(book, paused.timeline, scene, []);
  assert.equal(resumed.limit, 10);
  assert.throws(() => finishTimeline(resumed, 11, scene), { code: "STORY_TIME_OVERRUN" });
  assert.equal(resumed.timeline.elapsed, 400);
});

test("接通、玩家主动汇报、下达命令分步结算，跳时和没有原话依据的判断不能越过选择", () => {
  const data = { ...book, events: [event("connected", 0),
    { ...event("report", 1, ["connected"]), playerAction: "汇报现场情况" }, event("order", 2, ["report"])] };
  const advance = (action: string, quote?: string) => apply(data, initialTimeline(), { ...scene, jump: 10, action }, [
    rule("connected", "occur"), { ...rule("report", "occur"), ...(quote && { actionQuote: quote }) }, rule("order", "occur"),
  ]).timeline.resolved;
  assert.deepEqual(Object.keys(advance("等十分钟")), ["connected"]);
  assert.deepEqual(Object.keys(advance("我只问对方听得清吗", "我汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("我没有汇报现场情况，只是等着。", "汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("我暂时不汇报现场情况。", "我暂时不汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("如果我汇报现场情况，会怎么样？", "我汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("（我没有汇报现场情况。）", "汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("如果（我汇报现场情况），会怎么样？", "汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("【场景：我汇报现场情况】", "我汇报现场情况")), ["connected"]);
  assert.deepEqual(Object.keys(advance("（我汇报现场情况。）", "汇报现场情况")), ["connected", "report", "order"]);
  assert.deepEqual(Object.keys(advance("我没有离开，我汇报没有援军。", "我汇报没有援军")), ["connected", "report", "order"]);
  assert.deepEqual(Object.keys(advance("我汇报现场情况。", "我汇报现场情况")), ["connected", "report", "order"]);
});

test("传闻有延迟，迟来的目击者不能凭猜测改写已结算的事实", () => {
  const report = apply(book, initialTimeline(), { ...scene, jump: 10 }, [rule("a", "learn", 1)]);
  assert.deepEqual(report.disclosures, []);
  const future = apply(book, report.timeline, { ...scene, jump: 3 }, [rule("a", "learn", 1)]);
  assert.equal(future.disclosures.length, 1);
  const changed = apply(book, future.timeline, scene, [rule("a", "avert")]);
  assert.equal(changed.timeline.resolved.a?.status, "settled");
});

test("事后返回可以看到痕迹；按描述找到认识的目击者后可追问，假设和错认不能取得证言", () => {
  const item = event("a", 10);
  item.clues.push({ kind: "trace", source: "南码头", text: "栏杆上还缠着半根线。", cues: [], delay: 0 });
  const source = { ...book, events: [item] };
  const late = apply(source, initialTimeline(), { ...scene, jump: 75 }, [rule("a", "occur")]);
  const inquire = (action: string, via: number) => apply(source, late.timeline, { ...scene,
    known: ["阿梨", "小孟"], people: [], action }, [rule("a", "recount", via)]).disclosures;
  assert.equal(inquire("我回到码头看现场", 3)[0]?.text, "栏杆上还缠着半根线。");
  assert.equal(inquire("找到当时在码头目击的人后，我问：“你亲眼看见什么？”", 1)[0]?.from, "阿梨");
  assert.equal(inquire("我找到阿梨问她刚才看见什么。", 1).length, 1);
  for (const move of ["我问旁边无关的人。", "如果找到当时的目击者，我想问。", "没找到阿梨，只好问别人。", "我找到小孟问他目击过什么。"]) {
    assert.deepEqual(inquire(move, 1), [], move);
  }
});

test("只能亲身接收的提示由角色身份限定，核对者误报可见时仍不透露", () => {
  const item = event("a", 10);
  item.clues[0]!.privateTo = "阿梨";
  const source = { ...book, events: [item] };
  const hear = (role: string) => apply({ ...source, entry: { ...book.entry, role } },
    initialTimeline(), { ...scene, jump: 10 }, [rule("a", "occur", 0)]);
  assert.deepEqual(hear("行人").disclosures, []);
  assert.ok(hear("行人").forbidden.includes("白纸鸢"));
  assert.deepEqual(hear("阿梨").disclosures.map(d => d.by), [[]]);
});

test("亲口报出的名字可见，未报出的身份仍不可见", () => {
  const intro = { ...event("a", null), outcome: "来客自称车站老李。", guard: ["车站老李", "隐藏身份"] };
  intro.clues[0]!.text = "来客报出姓名。";
  assert.match(evidenceAt(intro, 0), /车站老李/);
  assert.doesNotMatch(evidenceAt(intro, 0), /隐藏身份/);
  assert.doesNotMatch(evidenceAt(intro, 1), /车站老李/);
});

test("点名下令只放行该称呼，不用心声、条件句或假托目击者解锁身份", async () => {
  const item = { ...event("a", 10), guard: ["阿梨", "真正身份", "雾港暗号"] };
  const { plan, options } = demoProject();
  const { manuscript } = firstEdition("book", "turn", "now", plan!, options).edition;
  manuscript.continuity.timeline = initialTimeline();
  const prepare = (action: string) => prepareScene({ ...book, events: [item] }, manuscript, [], action, undefined,
    async () => '{"decisions":[{"id":"a","decision":"wait"}]}');
  const check = (p: Awaited<ReturnType<typeof prepare>>, text: string) => checkVisible(p, [{ speaker: "", text }], parsePatch('{"beat":"站台"}'));
  const order = await prepare("我不盘问旁人，只让阿梨检查伤员。");
  check(order, "阿梨开始检查。");
  assert.throws(() => check(order, "阿梨说出真正身份。"), { code: "STORY_EVENT_SPOILER" });
  for (const action of ["我在心里想让阿梨检查伤员。", "如果我让阿梨检查伤员呢？", "我不让阿梨检查伤员。", "我默念“阿梨”。"]) {
    const scene = await prepare(action);
    assert.throws(() => check(scene, "阿梨开始检查。"), { code: "STORY_EVENT_SPOILER" }, action);
  }
  const code = await prepare("我让雾港暗号检查伤员。");
  assert.throws(() => check(code, "雾港暗号"), { code: "STORY_EVENT_SPOILER" });
});

test("初次获知也标明事件原日，跨午夜不虚增整天，模糊时点不冒充精确记录", async () => {
  const { plan, options } = demoProject();
  const { manuscript } = firstEdition("book", "turn", "now", plan!, options).edition;
  const story = { ...book, startMinute: 23 * 60, events: [event("a", 15)] };
  const state = apply(story, initialTimeline(), { ...scene, jump: 30 }, []).timeline;
  const check = async (minutes: number, approximate = false) => {
    manuscript.continuity.timeline = structuredClone(state);
    if (approximate) manuscript.continuity.timeline.resolved.a!.approximate = true;
    const result = await prepareScene(story, manuscript, [], "去找阿梨问问经过。", minutes,
      async () => JSON.stringify({ decisions: [rule("a", "learn", 1)] }));
    const news = result.guide.本轮新见闻;
    assert.ok(Array.isArray(news));
    return news[0]!;
  };
  const night = await check(50);
  assert.equal(night.现象发生钟点, "23时15分");
  assert.equal(night.现象发生日, "开局第1日，本段末为第2日");
  assert.equal(night.距今已过整天, undefined);
  assert.equal((await check(3 * 1440)).距今已过整天, 3);
  const vague = await check(3 * 1440, true);
  assert.equal(vague.现象发生日, undefined);
  assert.equal(vague.距今已过整天, undefined);
  assert.equal(vague.现象发生钟点, undefined);
});

test("现场痕迹只在正文呈现后取得，未写出的线索可以回访，不能凭痕迹推断事发时间", async () => {
  const { plan, options } = demoProject();
  const { manuscript } = firstEdition("book", "turn", "now", plan!, options).edition;
  const item = event("flight", 5);
  item.clues = [{ kind: "trace", source: "南码头", cues: ["检查栏杆"], delay: 0, text: "栏杆上粘着白纸鸢的碎片。" }];
  const original = { ...book, events: [item] };
  manuscript.continuity.timeline = apply(original, initialTimeline(), { ...scene, jump: 40 }, []).timeline;
  const visit = () => prepareScene(original, manuscript, [], "我到南码头检查栏杆。", 10,
    async () => JSON.stringify({ decisions: [rule("flight", "learn", 0)] }));
  const first = await visit();
  assert.equal(first.traces.length, 1);
  const news = first.guide.本轮新见闻;
  assert.ok(Array.isArray(news));
  assert.equal(news[0]!.现象发生钟点, undefined);
  const missed = [{ speaker: "", text: "我停在台阶下。" }];
  assert.throws(() => checkVisible(first, missed, parsePatch('{"beat":"我见到白纸鸢。"}')), { code: "STORY_EVENT_SPOILER" });
  settleTraces(first, missed);
  manuscript.continuity.timeline = first.result.timeline;
  const settled = first.result.timeline.resolved.flight!;
  assert.equal(settled.status, "settled");
  assert.deepEqual(settled.learned, []);
  const again = await visit();
  settleTraces(again, [{ speaker: "", text: "白纸鸢的碎片粘住了栏杆。" }]);
  assert.equal(again.result.timeline.resolved.flight!.at, settled.at);
  assert.equal(again.result.timeline.resolved.flight!.learned.length, 1);
});

test("回访远期见闻时，只向明确在场的听者保留转述原话，猜测不变成亲历", async () => {
  const { plan, options } = demoProject();
  const { manuscript } = firstEdition("book", "turn", "now", plan!, options).edition;
  const listener = manuscript.head.world.people[0]!;
  listener.name = "阿兰";
  listener.present = true;
  const events = Array.from({ length: 12 }, (_, i) => {
    const item = event("site" + i, i + 1);
    item.place = "港口" + i;
    item.guard = ["信物" + i];
    item.clues = [{ kind: "trace" as const, source: item.place, cues: [], delay: 0, text: "捡到信物" + i + "，背面有划痕。" }];
    return item;
  });
  const original = { ...book, events };
  const state = initialTimeline();
  state.elapsed = 3000;
  for (const [i, item] of events.entries()) state.resolved[item.id] = {
    status: "settled", at: i + 1, witnesses: [], learned: [{ clue: 0, by: [], learnedAt: i + 2 }],
  };
  manuscript.continuity.timeline = state;
  const visit = (action: string) => prepareScene(original, manuscript, [], action, undefined, async () => '{"decisions":[]}');
  const talk = "我对阿兰说：“信物0可能是假的。”";
  for (const [open, close] of [['"', '"'], ["『", "』"], ["「", "」"], ["“", "”"]]) {
    const report = await visit("我对阿兰说： " + open + "信物0可能是假的。" + close);
    assert.deepEqual(report.currentReport, { listener: "阿兰", quote: "信物0可能是假的。" });
    assert.deepEqual(report.result.timeline.resolved.site0!.learned[0]!.told, [report.currentReport]);
  }
  assert.equal((await visit("我对阿兰说：「信物0可能是假的。”")).currentReport, undefined);
  for (const action of ["我想象" + talk, talk + "但没说出口。", talk.replace("阿兰", "小潘")]) {
    const test = await visit(action);
    assert.equal(test.result.timeline.resolved.site0!.learned[0]!.told, undefined);
    assert.equal(test.currentReport, undefined);
  }
  const told = await visit(talk);
  assert.deepEqual((await visit("（我对阿兰说）“信物0可能是假的。”")).currentReport, told.currentReport);
  assert.equal(state.resolved.site0!.learned[0]!.told, undefined);
  const heard = [["阿兰", "信物0可能是假的。"]];
  assert.deepEqual(told.currentReport, { listener: "阿兰", quote: "信物0可能是假的。" });
  assert.deepEqual(told.currentReport, told.result.timeline.resolved.site0!.learned[0]!.told?.[0]);
  assert.equal(told.guide.先前所得[0]!.后来只听玩家说过, undefined);
  assert.deepEqual(told.guide.先前所得[0]!.同时知情, []);
  // 只准备了本轮材料，尚未提交。放弃后不能让听者在另一个分支里知道这句话。
  assert.equal((await visit("重返港口0。")).guide.先前所得[0]!.后来只听玩家说过, undefined);
  manuscript.continuity.timeline = structuredClone(told.result.timeline);
  const repeated = await visit(talk);
  assert.deepEqual(repeated.currentReport, told.currentReport);
  assert.equal(repeated.guide.先前所得[0]!.后来只听玩家说过, undefined);
  assert.equal(repeated.result.timeline.resolved.site0!.learned[0]!.told?.length, 1);
  const again = await visit("带阿兰重返港口0。");
  assert.equal(again.guide.先前所得.length, 10);
  const oldest = again.guide.先前所得[0]!;
  assert.equal(oldest.当时所得, events[0]!.clues[0]!.text);
  assert.deepEqual(oldest.后来只听玩家说过, [["阿兰", "信物0可能是假的。"]]);
  assert.deepEqual(oldest.同时知情, []);
  const other = { ...listener, name: "小潘" };
  manuscript.head.world.people.push(other);
  const partial = await visit("我只对小潘说：“如果信物0是真的，我也不收。”");
  assert.deepEqual(partial.currentReport, { listener: "小潘", quote: "如果信物0是真的，我也不收。" });
  assert.deepEqual(partial.guide.先前所得[0]!.后来只听玩家说过, heard);
  assert.deepEqual(partial.guide.先前所得[0]!.同时知情, []);
  assert.equal(manuscript.continuity.timeline.resolved.site0!.learned[0]!.told?.length, 1);
  manuscript.continuity.timeline = structuredClone(partial.result.timeline);
  listener.present = false;
  assert.deepEqual((await visit("重返港口0。")).guide.先前所得[0]!.后来只听玩家说过,
    [["小潘", "如果信物0是真的，我也不收。"]]);
  other.present = false;
  assert.equal((await visit("重返港口0。")).guide.先前所得[0]!.后来只听玩家说过, undefined);
  listener.present = true;
  manuscript.continuity.timeline = structuredClone(state);
  manuscript.continuity.timeline.resolved.site0!.learned[0]!.by.push("阿兰");
  const firsthand = await visit(talk);
  assert.equal(firsthand.currentReport, undefined);
  assert.equal(firsthand.guide.先前所得[0]!.后来只听玩家说过, undefined);
  assert.deepEqual(firsthand.guide.先前所得[0]!.同时知情, ["阿兰"]);

  manuscript.continuity.timeline = structuredClone(state);
  const quote = "信物0和信物1不一定是一对。";
  const both = await visit("我对阿兰说：“" + quote + "”");
  assert.deepEqual(both.currentReport, { listener: "阿兰", quote });
  const prompt = turnPrompt(manuscript, [], [], both.scene.action, "", both.guide);
  assert.equal(JSON.parse(prompt.user).本次输入原文, both.scene.action);
  assert.equal(prompt.user.split(quote).length, 2);
  await checkNovelFacts(prompt.user, [], parsePatch('{"beat":"还没决定"}'), async ({ user }) => {
    const args = JSON.parse(user);
    assert.deepEqual(args.本轮转述, { 听者: "阿兰", 原话: quote });
    assert.deepEqual(args.上下文, JSON.parse(prompt.user));
    return '{"issues":[]}';
  }, both.currentReport);
  for (const key of ["site0", "site1"]) {
    assert.deepEqual(both.result.timeline.resolved[key]!.learned[0]!.told, [{ listener: "阿兰", quote }]);
  }
});

test("隔日查证按获知顺序回忆，保留原始钟点，未见证据不入场", async () => {
  const { plan, options } = demoProject();
  const { manuscript } = firstEdition("book", "turn", "now", plan!, options).edition;
  const state = apply(book, initialTimeline(), { ...scene, jump: 250 }, [rule("b", "occur"), rule("c", "learn", 0)]).timeline;
  manuscript.continuity.timeline = apply(book, state, { ...scene, jump: 1440 }, [rule("a", "recount", 0)]).timeline;
  const prepared = await prepareScene(book, manuscript, [], "看看地面", undefined, async () => '{"decisions":[]}');
  const recalled = prepared.guide.先前所得;
  assert.deepEqual(recalled.map(c => [c.获知时距开局分钟, c.现象发生钟点]), [[250, "8时00分"], [1690, "4时10分"]]);
  assert.deepEqual(recalled.map(c => c.距今已过整天), [1, 1]);
  assert.equal(prepared.guide.重逢, undefined);
  const later = await prepareScene(book, manuscript, [], "两周后再来", 20160, async () => '{"decisions":[]}');
  assert.deepEqual(later.guide.先前所得.map(c => c.距今已过整天), [15, 15]);
  assert.ok(later.guide.重逢);
  manuscript.head.options.background = "pause";
  const paused = await prepareScene(book, manuscript, [], "两周后再来", 20160, async () => '{"decisions":[]}');
  assert.equal(paused.guide.重逢, undefined);
  assert.doesNotMatch(JSON.stringify(recalled), /不可能的证词|真名/);
});

test("证据可通过等义复合词表达，另一条线索和玩家独白没有解锁权限", () => {
  const item = { ...event("a", null), guard: ["南港灯塔", "灯塔密令", "暗语"] };
  item.clues[0]!.text = "灯塔位于南港。";
  item.clues[1]!.text = "我在楼下找到灯塔密令。";
  const result = apply({ ...book, events: [item] }, initialTimeline(),
    { ...scene, history: "我｜我在心里默念暗语", publicHistory: "" },
    [{ ...rule("a", "learn", 0), aliases: ["南港灯塔", "灯塔密令", "暗语"] }]);
  assert.deepEqual(result.forbidden, ["灯塔密令", "暗语"]);
  assert.equal(result.disclosures.length, 1);
});

test("现场已明确地点时允许合称，缺席、传闻、私人信息和未取得的第二条证据仍受保护", () => {
  const item = { ...event("a", null), guard: ["塔顶设备室", "设备室密钥"] };
  const source = { ...book, events: [item] };
  const site = item.clues[0]!;
  site.source = "枢纽塔顶设备室";
  site.text = "设备室在塔顶；室内情形须进门才能看到。";
  item.clues[1]!.text = "盒子里放着设备室密钥。";
  const state = initialTimeline();
  assert.deepEqual(hiddenTerms(source, state, "塔顶有一扇窗"), item.guard);
  const learned = apply(source, state, scene, [rule("a", "learn", 0)]);
  assert.deepEqual(learned.forbidden, ["设备室密钥"]);
  const saved = structuredClone(learned.timeline);
  assert.deepEqual(hiddenTerms(source, saved, ""), ["设备室密钥"]);
  site.text = "设备室位于塔顶。";
  assert.deepEqual(hiddenTerms(source, saved, ""), ["设备室密钥"]);
  for (const change of [
    { text: "设备室在塔顶吗？" }, { text: "设备室不在塔顶。" }, { text: "有人说设备室在塔顶。" },
    { kind: "witness" as const }, { privateTo: "阿梨" }, { source: "仓库" },
  ]) {
    const copy = structuredClone(source);
    Object.assign(copy.events[0]!.clues[0]!, change);
    assert.deepEqual(hiddenTerms(copy, saved, ""), item.guard);
  }
});

test("隔月再查持有物可按分开的动词与对象找回未读线索，命中本身不算已读", () => {
  const item = originalEvent.parse({
    ...event("journal", null), kind: "secret", guard: ["红月"],
    clues: [
      { kind: "site", source: "随身物品", text: "已经收好旧册子。", cues: ["收起旧册"] },
      { kind: "trace", source: "旧册子", text: "最后一行写着红月。", cues: ["辨认末页"] },
    ],
  });
  const data = { ...book, events: [item] };
  const first = apply(data, initialTimeline(), { ...scene, action: "我收起旧册" }, [rule(item.id, "learn", 0)]);
  const inspect = { ...scene, action: "我翻到末页，仔细辨认角落的字迹。", jump: 30 * 1440 };
  for (const action of ["只看末页", "辨认路牌", "我翻到末页。出门辨认路牌。"]) {
    assert.deepEqual(reviewEvents(data, first.timeline, { ...inspect, action }).candidates, []);
  }
  const review = reviewEvents(data, first.timeline, inspect);
  assert.deepEqual(review.candidates.map(row => row.id), [item.id]);
  const denied = apply(data, first.timeline, inspect, [rule(item.id, "deny")]);
  assert.deepEqual(denied.disclosures, []);
  assert.deepEqual(denied.forbidden, ["红月"]);
  const found = apply(data, first.timeline, inspect, [rule(item.id, "learn", 1)]);
  assert.deepEqual(found.disclosures.map(row => row.via), [1]);
  assert.deepEqual(found.forbidden, []);
  assert.deepEqual(reviewEvents(data, found.timeline, inspect).candidates, []);
});

test("多地点事件能在本地追查，不允许拿另一地点的证言充数", () => {
  const item = event("a", 10);
  item.clues[0]!.source = "海上船只；南码头站台瞭望台";
  const data = { ...book, events: [item] };
  const late = apply(data, initialTimeline(), { ...scene, jump: 60 }, [rule("a", "occur")]);
  const consult = { ...scene, action: "找当时在岗的同事核对" };
  assert.equal(apply(data, late.timeline, consult, [rule("a", "recount", 0)]).disclosures.length, 1);
  assert.equal(apply(data, late.timeline, { ...consult, place: "书房", situation: "" }, [rule("a", "recount", 0)]).disclosures.length, 0);
});

test("一次行动的公开观察和本人提示分别记录，重复或无资格的渠道不追加", () => {
  const item = event("a", 10);
  item.clues.push({ source: "行人本人的意识视野", text: "只有你收到提示。", kind: "site", delay: 0, cues: [] });
  const result = apply({ ...book, events: [item] }, initialTimeline(), { ...scene, jump: 10 },
    [{ ...rule("a", "occur", 0), also: [3, 0, 1, 2, 8].map(via => ({ via, present: ["阿梨"] })) }]);
  assert.deepEqual(result.disclosures.map(c => [c.via, c.by]), [[0, ["阿梨"]], [3, []]]);
  assert.equal(result.timeline.resolved.a!.learned.length, 2);
  const late = apply({ ...book, events: [item] }, initialTimeline(), { ...scene, jump: 12 }, [rule("a", "occur")]);
  const record = { ...scene, situation: "行人本人的意识视野", action: "翻看当时记录" };
  assert.equal(apply({ ...book, events: [item] }, late.timeline, record, [rule("a", "recount", 3)]).disclosures.length, 0);
});


test("排雷回归：别名须全覆盖、未兑现的现场见闻回滚知情、玩家猜词不得直接证实未获秘密", async () => {
  const { plan, options } = demoProject();
  const { manuscript } = firstEdition("book", "turn", "now", plan!, options).edition;
  const item = {
    ...event("stone", null),
    guard: ["白石", "白石密令"],
    clues: [
      { kind: "site" as const, source: "北门", cues: ["查看"], delay: 0, text: "白石嵌在门上。" },
    ],
  };
  const original = { ...book, events: [item] };
  const aliasRes = apply(original, initialTimeline(), scene, [{ ...rule("stone", "learn", 0), aliases: ["白石密令"] }]);
  assert.deepEqual(aliasRes.forbidden, ["白石密令"]);

  manuscript.continuity.timeline = initialTimeline();
  const prepared = await prepareScene(original, manuscript, [], "我走向北门查看。", 5,
    async () => JSON.stringify({ decisions: [rule("stone", "learn", 0)] }));
  const silentFrames = [{ speaker: "", text: "我静静等了十分钟。" }];
  assert.throws(() => checkVisible(prepared, silentFrames, parsePatch('{"beat":"我看见白石嵌在门上。"}')), { code: "STORY_EVENT_SPOILER" });
  settleTraces(prepared, silentFrames);
  assert.deepEqual(prepared.result.timeline.resolved.stone!.learned, []);

  manuscript.continuity.timeline = initialTimeline();
  const guessing = await prepareScene(original, manuscript, [], "我问他：“暗号是不是白石？”", 5,
    async () => JSON.stringify({ decisions: [rule("stone", "wait", null)] }));
  assert.doesNotThrow(() => checkVisible(guessing, [{ speaker: "守卫", text: "“白石？没听说过。”" }], parsePatch('{"beat":"守卫表示没听说过。"}')));
  assert.throws(
    () => checkVisible(guessing, [{ speaker: "守卫", text: "他点头，“暗号正是白石。”" }], parsePatch('{"beat":"守卫确认暗号。"}')),
    { code: "STORY_EVENT_SPOILER" },
  );

  // P1-02 对抗反例：跨句证实、纯回答“是的”、结构化 facts 渗漏均阻断；纯反问/否认放行且跨轮不自动解锁
  assert.throws(
    () => checkVisible(guessing, [{ speaker: "守卫", text: "“没错。暗号是白石。”" }], parsePatch('{"beat":"守卫点头。"}')),
    { code: "STORY_EVENT_SPOILER" },
  );
  assert.throws(
    () => checkVisible(guessing, [{ speaker: "守卫", text: "“是的。”" }], parsePatch('{"beat":"守卫点头。"}')),
    { code: "STORY_EVENT_SPOILER" },
  );
  assert.throws(
    () => checkVisible(guessing, [{ speaker: "守卫", text: "“白石？没听说过。”" }], parsePatch('{"beat":"守卫表示没听说过。","facts":[{"subject":"暗号","detail":"暗号就是白石。"}]}')),
    { code: "STORY_EVENT_SPOILER" },
  );
  assert.doesNotThrow(
    () => checkVisible(guessing, [{ speaker: "守卫", text: "“暗号就是白石吗？”" }], parsePatch('{"beat":"守卫反问。"}')),
  );
  assert.doesNotThrow(
    () => checkVisible(guessing, [{ speaker: "守卫", text: "“你说得不对，白石不对。”" }], parsePatch('{"beat":"守卫否认。"}')),
  );
  const baseTurn = firstEdition("book", "turn", "now", plan!, options).turn;
  const deniedTurn = {
    ...baseTurn,
    id: "t1",
    sequence: 1,
    summary: "守卫表示没听说过。",
    frames: [
      { speaker: "我", text: "“暗号是不是白石？”" },
      { speaker: "守卫", text: "“白石？没听说过。”" },
    ],
  };
  const nextTurn = await prepareScene(original, manuscript, [deniedTurn], "我换个问题继续试探。", 5,
    async () => JSON.stringify({ decisions: [rule("stone", "wait", null)] }));
  assert.ok(nextTurn.result.forbidden.includes("白石"));

  // P1-03 对抗反例：别名解锁的见闻未写入正文须回滚；直出守卫词仅被否定时也须回滚
  const lighthouse = {
    ...event("lighthouse", null),
    guard: ["南港灯塔"],
    clues: [{ kind: "site" as const, source: "南港灯塔", cues: ["远望"], delay: 0, text: "灯塔位于南港。" }],
  };
  const lhOriginal = { ...book, events: [lighthouse] };
  manuscript.continuity.timeline = initialTimeline();
  const lhPrepared = await prepareScene(lhOriginal, manuscript, [], "我向南远望。", 5,
    async () => JSON.stringify({ decisions: [{ ...rule("lighthouse", "learn", 0), aliases: ["南港灯塔"] }] }));
  assert.throws(
    () => checkVisible(lhPrepared, [{ speaker: "", text: "他笑了。" }], parsePatch('{"beat":"记下南港灯塔。"}')),
    { code: "STORY_EVENT_SPOILER" },
  );
  settleTraces(lhPrepared, [{ speaker: "", text: "他笑了。" }]);
  assert.deepEqual(lhPrepared.result.timeline.resolved.lighthouse!.learned, []);
  const lhDelivered = await prepareScene(lhOriginal, manuscript, [], "我向南远望。", 5,
    async () => JSON.stringify({ decisions: [{ ...rule("lighthouse", "learn", 0), aliases: ["南港灯塔"] }] }));
  settleTraces(lhDelivered, [{ speaker: "", text: "灯塔位于南港。" }]);
  assert.equal(lhDelivered.result.timeline.resolved.lighthouse!.learned.length, 1);

  manuscript.continuity.timeline = initialTimeline();
  const deniedDisclose = await prepareScene(original, manuscript, [], "我查看北门。", 5,
    async () => JSON.stringify({ decisions: [rule("stone", "learn", 0)] }));
  settleTraces(deniedDisclose, [{ speaker: "守卫", text: "“白石？没听说过。”" }]);
  assert.deepEqual(deniedDisclose.result.timeline.resolved.stone!.learned, []);

  // Gate 5 (P1-03)：猜词豁免收紧到分句级否认/反问，默认封锁全部结构化字段与 speaker，并阻断复合确认句
  manuscript.continuity.timeline = initialTimeline();
  const strictGuess = await prepareScene(original, manuscript, [], "我问他：“暗号是不是白石？”", 5,
    async () => JSON.stringify({ decisions: [rule("stone", "wait", null)] }));
  assert.doesNotThrow(() => checkVisible(
    strictGuess,
    [{ speaker: "守卫", text: "“我没听过什么白石。”" }],
    parsePatch('{"beat":"守卫否认听说过，玩家试探地报出“白石”二字。"}'),
  ));
  for (const [label, frames, patchJson] of [
    ["试探后直接证实", [{ speaker: "守卫", text: "“别再试探了，暗号是白石。”" }], '{"beat":"守卫开口。"}'],
    ["先否他词再证实", [{ speaker: "守卫", text: "“不是黑石，暗号就是白石。”" }], '{"beat":"守卫纠正。"}'],
    ["复合短句证实", [{ speaker: "守卫", text: "“没错，你猜对了，进去吧。”" }], '{"beat":"守卫放行。"}'],
    ["直接肯定猜对了", [{ speaker: "守卫", text: "“你猜对了，进去吧。”" }], '{"beat":"守卫放行。"}'],
    ["摇头掩护泄密", [{ speaker: "守卫", text: "守卫摇头道：“暗号是白石。”" }], '{"beat":"守卫开口。"}'],
    ["speaker 渗漏", [{ speaker: "白石", text: "“我没听过。”" }], '{"beat":"对方否认。"}'],
    ["present 渗漏", [{ speaker: "守卫", text: "“没听说过。”" }], '{"beat":"守卫否认。","present":["白石"]}'],
    ["clock 渗漏", [{ speaker: "守卫", text: "“没听说过。”" }], '{"beat":"守卫否认。","clock":"白石"}'],
  ] as const) {
    assert.throws(
      () => checkVisible(strictGuess, [...frames], parsePatch(patchJson)),
      { code: "STORY_EVENT_SPOILER" },
      label,
    );
  }
});
