import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { demoProject } from "../fixtures/story-fixture.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { seeksPastInput } from "../../src/domain/story-tracks.js";
import { activeLore, aidPrompt, evolve, groundStoryNotes, mergeContinuityNotes, restoreBefore, turnPrompt } from "../../src/domain/story-continuity.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { derivedBalanceQuantities } from "../../src/domain/summary-evidence.js";
import { estimateTextTokens } from "../../src/application/conversation/context-budget.js";
import { StoryModels, resolveStoryReasoningEffort } from "../../src/application/story/model-runner.js";
import { parseExtractedStyleWithQuality } from "../../src/application/story/style-extraction.js";
import { openingPrompt } from "../../src/domain/story-blueprint.js";
import { enrichWorld, reviewPrompt } from "../../src/domain/story-review.js";
import { excerptInterruptedFrames } from "../../src/domain/story-progress.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";
import { authorFrame, isUnauthorizedProtagonistLine, parsePatch, parsePlan, previewPlan, StageDecoder } from "../../src/domain/story-writing.js";
import type { StoryTurn } from "../../src/domain/story.js";

function start() {
  const draft = demoProject();
  return firstEdition(randomUUID(), randomUUID(), new Date().toISOString(), draft.plan!, draft.options);
}

const record = (data: Record<string, unknown> = {}) => parsePatch(JSON.stringify({ beat: "同车", ...data }));

test("同轮场记不能循环作证，现状回到有出处的正文，旧约不被坏摘要覆盖", () => {
  const { manuscript } = start().edition;
  const prior = "以后每逢雨天都走北边。";
  manuscript.continuity.memory = prior;
  const action = "我猜她可能又加了价。";
  const frames = [{ speaker: "我", text: action }, { speaker: "车长", text: "我没改价，报价仍是五十元。" }];
  const wrong = "车长已改价，新报价六十元。";
  const patch = record({ beat: wrong, summary: wrong, memory: wrong, backstage: wrong,
    facts: [{ subject: "票务", detail: "车长已改价。" }, { subject: "路费", detail: "报价50元。" }],
    people: [{ name: "车长", evidence: wrong, condition: "已经改价", present: true }] });
  const checked = groundStoryNotes(manuscript.head.world, [], frames, patch);
  const updated = evolve(manuscript, checked, frames, action, 2);
  assert.equal(checked.beat, "车长：我没改价，报价仍是五十元。");
  assert.equal(updated.head.world.summary, checked.beat);
  assert.equal(updated.continuity.memory, prior);
  assert.deepEqual(checked.facts, [{ subject: "路费", detail: "报价50元。" }]);
  assert.deepEqual(checked.people, [{ name: "车长", present: true }]);
  assert.equal(patch.beat, wrong);
  const valid = record({ beat: "车长说报价50元。", memory: "报价仍是五十块钱。", summary: "旅客在询价。" });
  assert.deepEqual(groundStoryNotes(manuscript.head.world, [], frames, valid), valid);
});

test("提问、仅有禁止和先否认后亲自执行不能一律判为错误", () => {
  const { manuscript } = start().edition;
  const check = (text: string, beat: string) => {
    const patch = record({ beat });
    assert.deepEqual(groundStoryNotes(manuscript.head.world, [], [{ speaker: "", text }], patch), patch);
  };
  check("还没有确认。", "他问是否已经确认？");
  check("别松手！", "车夫已经松手。");
  check("刚才还未登船。后来两人先后登船。", "两人已登船。");
  check("背包重1,250千克。", "背包重一千二百五十公斤。");
});

test("追溯时才翻玩家旧输入，查对不唤起无关授权，不扩大导演或配角知情", () => {
  const { manuscript } = start().edition;
  const secret = "我默记那支竹笛上刻的三个字，没告诉任何人。";
  const plan = "我提议把月租交给房东，先别付。";
  const latest = evolve(manuscript, record(), [{ speaker: "我", text: plan }], plan, 5);
  const snapshot = structuredClone(latest);
  const ask = (s: string) => JSON.parse(turnPrompt(latest, [], [], s, "", undefined,
    seeksPastInput(s) ? [{ seq: 2, action: secret }, { seq: 3, action: "我卖掉了耳环。" }] : []).user);
  assert.deepEqual(ask("我回想当初竹笛上刻了什么。").旧事依据.当时玩家输入, [["第2段", secret]]);
  assert.equal(ask("我举起竹笛。").旧事依据, undefined);
  assert.equal(ask("周末来到码头。").本幕时间, "周末");
  assert.equal(ask("“周末去码头吗？”").本幕时间, undefined);
  assert.equal(ask("回想上回收到什么消息。").旧事依据, undefined);
  assert.equal(ask("我想起了从未说过的事。").旧事依据, undefined);
  assert.ok(!aidPrompt(latest, [], [], "director", "回忆竹笛").user.includes(secret));
  assert.deepEqual(latest, snapshot);
});

test("接管与答复一同留在原文，按段去重，预算裁掉的整句仍能查对，编辑删掉的不能补回", () => {
  const { edition, turn } = start();
  const action = "我提议明日把两张船票交给阿杏，先听她的意思。";
  const frames = [{ speaker: "我", text: action }, { speaker: "阿杏", text: "别给我，我还没答应。" }];
  const earlier = evolve(edition.manuscript, record(), frames, action, 2, 80);
  const latest = evolve(earlier, record(), frames, action, 3, 300);
  const current = { ...turn, sequence: 3, frames, action };
  const ask = (recent: StoryTurn[]) => JSON.parse(turnPrompt(latest, recent, [], "核对船票的交接。", "").user);
  const visible = ask([current]);
  assert.match(visible.最近原文, /第3段末，距开局300分钟.*玩家接管原文：我提议.*\n阿杏：别给我/);
  assert.deepEqual(visible.旧事依据.当时玩家输入, [["第2段末，距开局80分钟", action]]);
  const crowded = ask([{ ...current, frames: [...frames, { speaker: "", text: "远处的水声".repeat(2700) }] }]);
  assert.ok(!crowded.最近原文.includes(action));
  assert.deepEqual(crowded.旧事依据.当时玩家输入.at(-1), ["第3段末，距开局300分钟", action]);
  const edited = { ...current, frames: [{ speaker: "我", text: "我提议" }] };
  const cut = JSON.parse(turnPrompt(earlier, [{ ...edited, sequence: 2 }], [], "核对船票的交接。", "").user);
  assert.ok(!JSON.stringify(cut).includes(action));
  const director = JSON.parse(aidPrompt(latest, [current], [], "director").user);
  assert.ok(!director.旧事依据 && !director.最近原文.includes("距开局300分钟"));
});

test("旧事只给执笔查对，随原稿回退，不能从残句恢复接管或伪造最终授权", () => {
  const { manuscript } = start().edition;
  const action = "我只是提议用两枚金币周转，暂不授权从蓝布袋付钱。";
  const prompt = (m: typeof manuscript) => JSON.parse(turnPrompt(m, [], [], "核对蓝布袋那笔账。", "").user);
  assert.equal(prompt(manuscript).旧事依据, undefined);
  const first = evolve(manuscript, record({ party: "昨天借来一只布袋" }), [{ speaker: "我", text: action }], action, 2, 300);
  const next = evolve(first, record({ memory: "明日问账" }), [], "", 3, 7300);
  const refs = prompt(next).旧事依据;
  assert.deepEqual(refs.当时玩家输入, [["第2段末，距开局300分钟", action]]);
  assert.match(refs.队伍记录写于, /300分钟/);
  assert.match(refs.旧约记录写于, /7300分钟/);
  assert.ok(!aidPrompt(next, [], [], "director").user.includes(action));
  const clear = evolve(next, record({ party: "蓝布袋已归还", memory: "已问过账" }), [], "", 4);
  assert.equal(prompt(clear).旧事依据.队伍记录写于, undefined);
  assert.equal(prompt(clear).旧事依据.旧约记录写于, undefined);
  assert.ok(!JSON.stringify(restoreBefore(next, manuscript)).includes(action));
  const cut = evolve(manuscript, record(), [{ speaker: "我", text: "我只是提议" }], action, 2);
  assert.ok(!JSON.stringify(prompt(cut)).includes(action));
});

test("旧事越过原文字数上限时仍配对保留回应，完全离开近期区后用同段场记", () => {
  const { edition, turn } = start();
  const action = "我提议交给小邱一串车钥匙，请他代为保管。";
  const reply = "我不接，你放回去。";
  const frames = [{ speaker: "我", text: action }, { speaker: "小邱", text: reply }];
  const book = evolve(edition.manuscript, record(), frames, action, 2);
  const old = { ...turn, id: randomUUID(), sequence: 2, frames, action, people: ["小邱"], summary: "小邱拒绝代管车钥匙。" };
  const ask = (after: number) => {
    const turns = [old, ...Array.from({ length: after }, (_, i) => ({ ...turn, id: randomUUID(),
      sequence: i + 3, summary: "日常整理。", frames: [{ speaker: "", text: "街上的行人来来往往。".repeat(100) }] }))];
    return JSON.parse(turnPrompt(book, turns.slice(-18), turns.slice(0, -1), "当时我把车钥匙交给小邱保管了吗？", "").user);
  };
  for (const n of [9, 14, 17, 18, 26]) {
    const prompt = ask(n);
    assert.ok(prompt.最近原文.length <= 13000);
    assert.equal(JSON.stringify(prompt).split(action).length, 2);
    const evidence = JSON.stringify([prompt.最近原文, prompt.有关旧事]);
    assert.ok(evidence.includes(n < 18 ? reply : old.summary));
    if (n < 18) assert.ok(!evidence.includes(old.summary));
  }
});

test("明确追问早期细节只读最相关的一段，原话已编辑或回应放不下时保留摘要", () => {
  const { edition, turn } = start();
  const action = "我把纸风车摆到桌上。";
  const old = { ...turn, id: randomUUID(), sequence: 3, action, summary: "他笑着说了一句。", frames: [
    { speaker: "我", text: action }, { speaker: "江师傅", text: "这轮子一转，连风都得坐下来歇一歇。" },
  ] };
  const turns = [old, ...Array.from({ length: 20 }, (_, i) => ({ ...turn, id: randomUUID(),
    sequence: i + 4, action: "我问江师傅今天的活。", summary: "继续清点。" }))];
  const earlier = turns.map(t => ({ seq: t.sequence, action: t.action }));
  const calls: string[] = [];
  const ask = () => JSON.parse(turnPrompt(edition.manuscript, [], turns, "还记得上回的纸风车吗？江师傅怎么说的？",
    "", undefined, earlier, id => { calls.push(id); return turns.find(t => t.id === id) ?? null; }).user);
  const test = ask();
  assert.deepEqual(calls, [old.id]);
  assert.ok(JSON.stringify(test.有关旧事).length <= 1500);
  assert.ok(JSON.stringify(test.有关旧事).includes(old.frames[1]!.text));
  old.frames[1]!.text = "不能把我截成半句。".repeat(200);
  assert.ok(JSON.stringify(ask().有关旧事).includes(old.summary));
  old.frames[1]!.text = "被替换的旧回答";
  old.frames[0]!.text = "不同问题";
  assert.ok(!JSON.stringify(ask()).includes("被替换的旧回答"));
});

test("先私下回想再开口时按实际问话查证，明确说出的主题和纯独白仍可查原件", () => {
  const { edition, turn } = start();
  const action = "我把银书签送还给老余。";
  const old = { ...turn, sequence: 2, action, summary: "当场归还。", frames: [
    { speaker: "我", text: action }, { speaker: "老余", text: "这银书签我就收下了。" },
  ] };
  const ask = (s: string) => JSON.parse(turnPrompt(edition.manuscript, [], [old], s, "", undefined,
    [{ seq: 2, action }], () => old).user);
  const hidden = ask("我忽然想到那枚银书签，冲老余笑笑。“还记得那回吗？”");
  assert.equal(hidden.本次输入原文, "冲老余笑笑。“还记得那回吗？”");
  assert.ok(!JSON.stringify(hidden).includes("银书签"));
  assert.ok(JSON.stringify(ask("我想起那枚银书签，问他：“上回银书签交给谁了？”")).includes("收下了"));
  const inner = "我在心里想起那枚银书签，到底是怎么处理的？";
  assert.equal(ask(inner).本次输入原文, inner);
  assert.ok(JSON.stringify(ask(inner)).includes("收下了"));
});

test("旧计量超出近期正文时仅允许逐句沿用，新约定可以独立保存", () => {
  const { manuscript } = start().edition;
  const old = "柜台已收了两百元订金。";
  const fresh = "改为本人凭号码牌领取。";
  const update = (text: string) => groundStoryNotes(manuscript.head.world, [], [{ speaker: "店员", text: fresh }],
    record({ memory: text }), old).memory;
  assert.equal(update(old + fresh), old + fresh);
  assert.equal(update("店员退回两百元订金。" + fresh), fresh);
  assert.equal(update("柜台收了八百元。" + fresh), fresh);
  assert.equal(update("如果先交八百元。" + fresh), undefined);
  assert.equal(update("店员说：“得交八百元。" + fresh + "”"), undefined);
});

test("同额不能证明已退款或是另一人经手，旧约和队伍快照不被错误收支覆盖", () => {
  const { manuscript } = start().edition;
  const world = manuscript.head.world;
  const frames = [{ speaker: "摊主", text: "我已经收下了三十元。" },
    { speaker: "阿宁", text: "我付给印务所三十元，阿峰付给茶馆十二元。" }];
  const prior = "一同出门，车票由阿宁保管。";
  const bad = "阿峰已经退还三十元。";
  const check = (value: string) => groundStoryNotes({ ...world, party: prior }, [], frames,
    record({ memory: value, party: value, facts: [{ subject: "账目", detail: value }] }));
  assert.equal(check(bad).memory, undefined);
  assert.equal(check(bad).party, undefined);
  assert.deepEqual(check(bad).facts, []);
  assert.equal(check("阿峰付给茶馆三十元。").memory, undefined);
  assert.equal(check("阿宁付给印务所30元。").memory, "阿宁付给印务所30元。");
  assert.equal(check("摊主收下三十元。").memory, "摊主收下三十元。");
  assert.equal(check("是否已退款三十元？").memory, "是否已退款三十元？");
  assert.equal(check(bad + "车票另行保管。").memory, "车票另行保管。");
});

test("查旧账的原话有上限，近来的改口优先，不相关时不重复注入", () => {
  let { manuscript } = start().edition;
  for (let i = 1; i <= 30; i++) {
    const action = "蓝布袋交给渡船人的第" + i + "笔账，" + "只核对原账".repeat(40);
    manuscript = evolve(manuscript, record(), [{ speaker: "我", text: action }], action, i + 1);
  }
  assert.equal(manuscript.continuity.tracks?.length, 24);
  const prompt = (ask: string) => JSON.parse(turnPrompt(manuscript, [], [], ask, "").user).旧事依据;
  const rows = prompt("蓝布袋的账如何？").当时玩家输入 as string[][];
  assert.ok(rows.length > 0 && rows.length <= 4);
  assert.ok(rows.map(r => r[1]).join("").length <= 720);
  assert.match(rows.at(-1)![1]!, /第30笔账/);
  assert.equal(prompt("沙漠可能下雪吗？"), undefined);
});

test("省略、空串和空白不抹掉旧约、暗线、队伍和背景，明确结局可以更新", () => {
  const { edition } = start();
  const saved = evolve(edition.manuscript, record({
    party: "北行队两人", background: "渡口封锁", backstage: "船长另有雇主", memory: "约定初二再见",
  }), [], "", 2);
  const kept = evolve(saved, record({ party: "", background: "  ", backstage: null, memory: "" }), [], "", 3);
  assert.equal(kept.head.world.party, "北行队两人");
  assert.equal(kept.head.world.background, "渡口封锁");
  assert.equal(kept.continuity.backstage, "船长另有雇主");
  assert.equal(kept.continuity.memory, "约定初二再见");
  const resolved = evolve(kept, record({
    party: "已经散队", background: "渡口开放", backstage: "雇主身份已揭露", memory: "初二如约相见",
  }), [], "", 4);
  assert.equal(resolved.head.world.party, "已经散队");
  assert.equal(resolved.head.world.background, "渡口开放");
  assert.equal(resolved.continuity.backstage, "雇主身份已揭露");
  assert.equal(resolved.continuity.memory, "初二如约相见");
});

test("在场名单单列，队伍旧记不覆盖回到场内的人，同行的资源不会因离场清空", () => {
  const { edition } = start();
  const absent = evolve(edition.manuscript, record({
    present: [], party: "渡口两人，船票三张（阿杏去取水）", people: [{ name: "阿杏", condition: "外出取水" }],
  }), [], "", 2);
  const back = evolve(absent, record({
    present: ["阿杏"], people: [{ name: "阿杏", condition: "端茶回来" }],
  }), [], "", 3);
  const prompt = turnPrompt(back, [], [], "", "");
  assert.deepEqual(JSON.parse(turnPrompt(absent, [], [], "", "").user).当前在场配角, []);
  assert.deepEqual(JSON.parse(prompt.user).当前在场配角, ["阿杏"]);
  assert.ok(JSON.parse(prompt.user).现在.party.includes("船票三张"));
  assert.match(prompt.system, /移除旧行踪/);
});

test("正文中明确在场但沉默的新人可以继续行动，不因提及未到场者、内部名单或主角自称立档", () => {
  const state = start().edition.manuscript;
  const input = "我接过小贺递来的伞，问起阿梁。";
  const next = evolve(state, record({ present: ["我", "小贺", "未公开的人", "小贺"] }),
    [{ speaker: "我", text: input }], input, 2);
  const people = next.head.world.people.filter(person => person.present);
  assert.deepEqual(people.map(p => p.name), ["小贺"]);
  assert.equal(people[0]!.evidence, "");
  assert.equal(people[0]!.bond, "");
  const visible = JSON.parse(turnPrompt(next, [], [], "我向他道谢。", "").user);
  assert.deepEqual(visible.当前在场配角, ["小贺"]);
  assert.ok(!JSON.stringify(visible).includes("未公开的人"));
  const after = evolve(next, record({ present: [], people: [{ name: "小贺", condition: "回家了" }] }), [], "", 3);
  assert.equal(after.head.world.people.find(p => p.name === "小贺")?.present, false);
});

test("没有成立的关系升级不得把新依据留给下一轮，也不能覆盖已经核实的旧依据", () => {
  const state = start().edition.manuscript;
  const change = record({ people: [{ name: "小贺", bond: "恋人", evidence: "曾经问路" }] });
  const find = (m: typeof state) => m.head.world.people.find(p => p.name === "小贺")!;
  const first = evolve(state, change, [], "", 2);
  assert.equal(find(first).evidence, "");
  const retry = evolve(first, change, [], "我问他几点了。", 3);
  assert.equal(find(retry).bond, "初识");
  const known = evolve(retry, record({ people: [{ name: "小贺", bond: "工友", evidence: "一起在厂里值夜班" }] }),
    [], "我们一块儿上工。", 4);
  const rejected = evolve(known, change, [], "", 5);
  assert.equal(find(rejected).bond, "工友");
  assert.equal(find(rejected).evidence, "一起在厂里值夜班");
  const visible = turnPrompt(rejected, [], [], "我请小贺来帮个忙。", "").user;
  assert.ok(visible.includes("一起在厂里值夜班") && !visible.includes("曾经问路"));
});

test("续写和导演可区分接管原文与代演，截断后不恢复未保留的输入", () => {
  const { edition, turn } = start();
  const input = "我不再接上次的活。";
  const first = { speaker: "我", text: input };
  const previous = { ...turn, action: input, frames: [first, { ...first, text: "我欠他一次维修。" }] };
  const prompt = turnPrompt(edition.manuscript, [previous], [], "", "");
  assert.equal(JSON.parse(prompt.user).最近原文, "玩家接管原文：" + input + "\n我：我欠他一次维修。");
  assert.match(prompt.system, /不替玩家重新许诺/);
  const shortened = { ...previous, frames: [{ ...first, text: "我不" }] };
  const after = turnPrompt(edition.manuscript, [shortened], [], "", "");
  assert.equal(JSON.parse(after.user).最近原文, "我：我不");
  assert.ok(!after.user.includes(input));
});

test("点击继续不会替玩家接受重大代价，控拍与执笔都以最新完整接管为准", () => {
  const { edition, turn } = start();
  const input = (action: string) => ({ ...turn, action, frames: [{ speaker: "我", text: action }] });
  const latest = input("我只想回家，不会卖掉这间铺子。");
  const later = { ...input("我愿意。"), action: "" };
  const history = [input("我想再留几天。"), latest, later];
  const { manuscript } = edition;
  const writer = turnPrompt(manuscript, history, [], "", "");
  const director = aidPrompt(manuscript, history, [], "director");
  for (const prompt of [writer, director]) {
    assert.equal(JSON.parse(prompt.user).最近一次玩家接管原话, latest.action);
    assert.match(prompt.system, /手段/);
  }
  assert.match(JSON.parse(writer.user).本轮控制权, /决定之前.*invite=true/);
  const recalled = (turns: StoryTurn[], action = "") => JSON.parse(turnPrompt(manuscript, turns, [], action, "").user).最近一次玩家接管原话;
  assert.equal(recalled(history, "我改主意了。"), undefined);
  assert.equal(recalled([...history, { ...input("新的要求"), frames: [] }]), undefined);
  assert.equal(recalled([input("如果".repeat(700) + "我才会同意。")]), undefined);
});

test("模型的主角动作和混合叙述沿用旁白，独立引语才标我，配角和原文不变", () => {
  const draft = demoProject();
  const protagonist = "南枝，成年信使。";
  const action = { speaker: "我", text: "我抬起左腕看了一眼。" };
  const sound = { speaker: "南枝", text: "风掀起封条，“啪”地拍在玻璃上。" };
  const mixed = { speaker: "我", text: "“只剩两分钟。”我在心里默算。" };
  const direct = { speaker: "南枝", text: "“信呢？”" };
  const other = { speaker: "南", text: "明天给你。" };
  const opening = [action, sound, mixed, direct, other];
  const plan = parsePlan(JSON.stringify({ ...draft.plan, protagonist, opening }), draft);
  assert.deepEqual(plan.opening.map(line => line.text), opening.map(line => line.text));
  assert.deepEqual(plan.opening.map(line => line.speaker), ["", "", "", "我", "南"]);
  assert.equal(authorFrame(sound, protagonist, [{ name: "南枝" }]), sound);
  assert.equal(authorFrame(other, protagonist, []), other);
  assert.equal(authorFrame({ ...direct, text: "「好。」" }, protagonist, []).speaker, "我");
  assert.equal(action.speaker, "我");
});

test("模型分镜的重复转义换行在中文段落间还原，不改原稿、代码字面量和路径", () => {
  const draft = demoProject();
  const sentence = "她把杯子放下。\\n\\n雨停了。";
  const path = "走到 C:\\new\\note.txt。写下“\\n”的含义。";
  const corrected = "她把杯子放下。\n\n雨停了。";
  const input = { ...draft.plan, opening: [{ speaker: "", text: sentence }, path, sentence] };
  const parsed = parsePlan(JSON.stringify(input), draft);
  assert.deepEqual(parsed.opening.map(v => v.text), [corrected, path, corrected]);
  assert.deepEqual(input.opening[0], { speaker: "", text: sentence });
  const texts: string[] = [];
  const stream = new StageDecoder(f => texts.push(f.text));
  stream.push("【旁白】" + sentence + "\n【旁白】" + path + "\n【旁白】起风了。\\r");
  stream.push("\\n“走吧。”\n@@\n" + JSON.stringify({ beat: "启程" }));
  stream.finish();
  assert.deepEqual(texts, [corrected, path, "起风了。\n“走吧。”"]);
});

test("长卷 240 轮与十二卷续篇保留永久历史、旧约、跨卷旧识和新事实，原文窗口有界", () => {
  const { turn, edition } = start();
  let state = edition.manuscript;
  const history: StoryTurn[] = [turn];
  state = evolve(state, record({
    facts: [{ subject: "秦青", detail: "失去双手，不能徒手持剑" }],
    people: [{ name: "乌秋", identity: "摆渡女", evidence: "收走唯一的回程票" }],
    backstage: "钟表匠的委托", memory: "要替她送信", party: "舟车社，缺一张票",
  }), [], "", 2);
  for (let i = 3; i < 243; i++) {
    const frames = [{ text: "当时的风景".repeat(122) + i, speaker: "" }];
    state = evolve(state, record({ present: [], summary: "河谷" + i }), frames, "", i);
    history.push({ ...turn, id: randomUUID(), sequence: i, summary: "渡口旧事" + i, frames });
  }
  for (let i = 1; i <= 12; i++) {
    state.head.volumes.at(-1)!.chronicle = "第" + i + "卷确立的契约";
    state.head.volumes.push({ number: i + 1, title: "海湾", outline: "", chronicle: "", cover: null });
    state = evolve(state, record({ summary: "第" + i + "天", place: "海湾" + i }), [], "", i + 242);
  }
  const input = turnPrompt(state, history.slice(-18), history, "打听乌秋的渡船", "").user;
  for (const expected of ["失去双手", "替她送信", "唯一的回程票", "票价两元", "第1卷确立的契约",
    "第12卷确立的契约", "钟表匠的委托", "舟车社", "第12天", "海湾12", "风景242"]) assert.ok(input.includes(expected), expected);
  assert.ok(input.length < 22000);
  assert.ok(!input.includes("坏掉的信号灯"));
});

test("手动驻留、交还与方向改变互不代替，主角代演不计为兴趣证据", () => {
  let state = start().edition.manuscript;
  const act = (intent: string, text: string, focus = "学开船") => {
    state = evolve(state, record({ intent, focus, intentQuote: text }), [], text, 2);
  };
  const prompt = () => turnPrompt(state, [], [], "", "").system;
  act("interest", "看看船");
  act("same", "问候");
  assert.match(prompt(), /驻留当前场景/);
  act("interest", "");
  assert.doesNotMatch(prompt(), /驻留当前场景/);
  act("interest", "摇桨");
  assert.equal(state.head.world.focus, "一起回家");
  act("interest", "去考证");
  assert.equal(state.head.world.focus, "学开船");
  act("choose", "现在去旅行", "环游");
  assert.equal(state.head.world.focus, "环游");
  act("resolved", "", "归途");
  assert.equal(state.head.world.focus, "归途");
});

test("相处规则征询中的引文不能夺走长期方向，独立陈述与随后提问分开取证", () => {
  const source = start().edition.manuscript;
  source.head.world.direction = "留在船厂学艺";
  const quote = "来访先敲门";
  const patch = record({ intent: "choose", direction: "先敲门", intentQuote: quote,
    memory: "秦青答应以后来访先敲门。", focus: "开门" });
  const next = evolve(source, patch, [], "“能不能说好来访先敲门？”我问。", 2);
  assert.equal(next.head.world.direction, "留在船厂学艺");
  assert.equal(next.continuity.memory, patch.memory);
  const decision = "我要离开船厂";
  const last = evolve(next, record({ intent: "choose", direction: "出海", intentQuote: decision }),
    [], "“来访先敲门？”我顿了顿。“我要离开船厂。你去吗？”", 3);
  assert.equal(last.head.world.direction, "出海");
});

test("锁定项总在，普通条目限制递归深度，在场人物不因对话次数速通恋爱", () => {
  const state = start().edition.manuscript;
  const terms = Array.from({ length: 80 }, (_, i) => ({ title: "站点" + i + "号", text: "去站点" + (i + 1) + "号", locked: false, category: "地理" }));
  const subset = activeLore([...terms, ...state.head.world.lore], "我要去站点55号", 520);
  assert.ok(subset.some(item => item.locked));
  assert.ok(subset.some(item => item.title === "站点57号"));
  assert.ok(!subset.some(item => item.title === "站点58号"));
  const after = evolve(state, record({ people: [{ name: "秦青", bond: "恋人", evidence: "打招呼" }] }), [], "", 3);
  assert.equal(after.head.world.people[0]!.bond, "同路人");
});

test("企划预览兼容分片、引号与空字段，场记混入正文时拒绝发布", () => {
  const events: unknown[] = [];
  const push = previewPlan(value => events.push(value));
  const json = JSON.stringify({ title: '远行的"铃"', premise: "吹风", memory: "密档", lore: [{ title: "其他" }] });
  for (const char of json) push(char);
  assert.deepEqual(events, [{ title: '远行的"铃"' }, { title: '远行的"铃"', premise: "吹风" }]);
  const parser = new StageDecoder(() => assert.fail("不应发布"));
  assert.throws(() => parser.push('【旁白】{"backstage":"密档"}\n'), { code: "STORY_LINE_INVALID" });
});

test("角色拒绝同行也不抹去玩家选定的长线，行动焦点随已完成的小事更新", () => {
  const state = start().edition.manuscript;
  const chosen = evolve(state, record({ intent: "choose", direction: "准备参加比赛", intentQuote: "我想自己报名参加比赛", focus: "借球鞋" }), [],
    "不去集训了，我想自己报名参加比赛。", 2);
  const next = evolve(chosen, record({ intent: "resolved", focus: "找个能练习的地方" }), [], "", 3);
  assert.equal(next.head.world.direction, "准备参加比赛");
  assert.equal(next.head.world.focus, "找个能练习的地方");
  const guess = evolve(next, record({ intent: "choose", direction: "去旅行" }), [], "", 4);
  assert.equal(guess.head.world.direction, "准备参加比赛");
  // 续写出来的主角决定即使被场记标为选择，也不能当成玩家本人的意愿。
  const drawn = evolve(next, record({ intent: "choose", direction: "另谋出路", intentQuote: "我决定离开", focus: "出发" }),
    [{ speaker: "我", text: "我决定离开" }], "那你会怎么做？", 4);
  assert.equal(drawn.head.world.direction, "准备参加比赛");
  assert.equal(drawn.head.world.focus, next.head.world.focus);
  assert.match(turnPrompt(next, [], [], "还有呢？", "").user, /主角由玩家亲自扮演/);
  assert.match(turnPrompt(next, [], [], "", "").user, /准备参加比赛/);
});

test("补充姿态不使绘影失效，视觉状态确实变化时才截断复用", () => {
  const state = start().edition.manuscript;
  const note = evolve(state, record({ people: [{ name: "秦青", appearance: "穿着大衣，抱臂倚门" }] }), [], "", 2);
  assert.equal(note.head.validFrom, 1);
  const changed = evolve(note, record({ visualChange: true, visual: "换成运动装" }), [], "", 3);
  assert.equal(changed.head.validFrom, 3);
});

test("方括号、换行标签、连续旁白和全角场记分隔符允许分片传入，始终隔离场记", () => {
  const events: unknown[] = [];
  const decoder = new StageDecoder(frame => events.push(frame));
  for (const c of '**【旁白】**风停了。\r\n路上空无一人。\n[秦青]\n“轮到你。”\n＠＠\n{"beat":"等候","backstage":"秘密"}') decoder.push(c);
  assert.equal(decoder.finish().backstage, "秘密");
  assert.deepEqual(events, [{ speaker: "", text: "风停了。" }, { speaker: "", text: "路上空无一人。" }, { speaker: "秦青", text: "“轮到你。”" }]);
  for (const raw of ["【场记】这是内部计划", "后台：别公开", '{"beat":"计划"}']) {
    const parser = new StageDecoder(() => {});
    assert.throws(() => parser.push("【旁白】风停了。\n" + raw + "\n"), /非正文内容|格式无法识别/);
    assert.equal(parser.frames.length, 1);
  }
});

test("企划模型可省略可选值，文本开场和未知插画意象可以阅读，缺少核心结构仍拒绝", () => {
  const draft = demoProject();
  const input = { ...draft.plan!, motif: "无关图形", opening: [
    "冬日暖阳。", { speaker: null, text: "钟响了。" }, { speaker: "旁白", text: "门开了。" },
  ] };
  const plan = parsePlan(JSON.stringify(input), draft);
  assert.equal(plan.motif, "eclipse");
  assert.deepEqual(plan.opening.map(f => f.speaker), ["", "", ""]);
  assert.equal(plan.opening[0]!.text, "冬日暖阳。");
  assert.throws(() => parsePlan(JSON.stringify({ ...input, opening: [] }), draft), /开篇分镜/);
  assert.throws(() => parsePlan(JSON.stringify({ ...input, protagonist: null }), draft), /主角/);
  const record = parsePatch('{"beat":"冬至","people":[{"name":"小齐","present":"false"}],"major":"false"}');
  assert.equal(record.people[0]!.present, false);
  assert.equal(record.major, false);
});

test("分隔符紧贴末句且两个符号不同批到达，场记绝不发给读者", () => {
  for (const joiner of ["", "\n", "\r\n"]) {
    const events: unknown[] = [];
    const decoder = new StageDecoder(frame => events.push(frame));
    decoder.push("【秦青】“别回头。”@");
    decoder.push("@" + joiner + '{"beat":"出门","backstage":"埋伏"}');
    assert.equal(decoder.finish().beat, "出门");
    assert.deepEqual(events, [{ speaker: "秦青", text: "“别回头。”" }]);
  }
});

test("人物仅变动现状时保留旧外貌、身份和关系依据，遗漏或空字段不能抹掉旧档案", () => {
  const state = start().edition.manuscript;
  const person = { name: "老岑", identity: "茶摊老板", appearance: "花白头发", nature: "惜字如金",
    condition: "收了摊", bond: "临时搭档", evidence: "一同寻找走失的小狗", present: true };
  const first = evolve(state, record({ people: [person] }), [], "他也来帮忙。", 2);
  const partial = record({ people: [{ name: "老岑", condition: "捡到一只铃铛", nature: "" }] });
  assert.equal(Object.hasOwn(partial.people[0]!, "identity"), false);
  const second = evolve(first, partial, [], "", 3);
  assert.deepEqual(second.head.world.people.at(-1), { ...person, condition: "捡到一只铃铛", locked: false });
  const third = evolve(second, record({ present: [], people: [{ name: "老岑", present: false }] }), [], "", 4);
  assert.equal(third.head.world.people.at(-1)!.present, false);
  assert.equal(third.head.world.people.at(-1)!.evidence, person.evidence);
});

test("临时发言标签不与已登记离场者重复建档，在场新人物可凭对白补档", () => {
  const state = start().edition.manuscript;
  const next = evolve(state, record({ present: ["方竹"], people: [{ name: "船长", identity: "渡船负责人", present: false }] }),
    [{ speaker: "远处的人", text: "可以走了。" }, { speaker: "方竹", text: "我知道。" }], "", 2);
  assert.equal(next.head.world.people.some(p => p.name === "远处的人"), false);
  assert.equal(next.head.world.people.find(p => p.name === "船长")?.present, false);
  assert.equal(next.head.world.people.find(p => p.name === "方竹")?.present, true);
});

test("未命中正文保留规则和人物索引，玩家提及重新展开，相关旧事与同卷摘要去重", () => {
  const { edition, turn } = start();
  const state = edition.manuscript;
  const world = state.head.world;
  const locked = world.lore[0]!;
  locked.locked = true;
  world.lore.push({ title: "山脚茶社", category: "小镇", locked: false, keywords: ["茉莉"],
    text: "茶社可以赊账。赊账时必须带上票据。" });
  world.people.push({ ...world.people[0]!, name: "芦苇", locked: false, present: false, identity: "岸边的邮递员。父母住在镇外。" });
  world.facts.push({ subject: "红杉桥", detail: "桥已拆除" });
  const next = (action: string) => JSON.parse(turnPrompt(state, [], [{ ...turn, place: world.place, people: ["芦苇"], summary: "取信的日子" }], action, "").user);
  const off = next("问好");
  assert.ok(off.世界书.some((a: { title: string }) => a.title === locked.title));
  assert.deepEqual(off.其他世界规则摘要.at(-1), ["山脚茶社", "茶社可以赊账。"]);
  assert.equal(off.其他人物索引.at(-1)[0], "芦苇");
  assert.doesNotMatch(JSON.stringify(off), /赊账时必须带上票据|父母住在镇外/);
  const on = next("请芦苇喝茉莉花茶");
  assert.match(JSON.stringify(on), /赊账时必须带上票据/);
  assert.match(JSON.stringify(on), /父母住在镇外/);
  assert.match(JSON.stringify(on), /桥已拆除/);
  assert.equal(on.其他人物索引.some(([name]: string[]) => name === "芦苇"), false);
  assert.equal(on.有关旧事.length, 1);
  assert.equal(on.同卷较早事件.length, 0);
});

test("再次出场不拿速记缩写小传，新知按句补入，换装和身体变化仍更新", () => {
  const state = start().edition.manuscript;
  const name = "顾溪";
  const profile = { name, identity: "顾家的长女。小时候常替邻里捎信。", appearance: "齐耳短发，常穿蓝衬衫。",
    nature: "怕误约。想远行，又放心不下家中小弟。", condition: "核对路线", present: false };
  const known = evolve(state, record({ people: [profile] }), [], "", 2);
  const arrived = evolve(known, record({ present: [name], people: [{ name, identity: "信差", appearance: "蓝衬衣",
    nature: "守时", condition: "推门进来", bond: "愿意搭把手", evidence: "一起抬过箱子" }] }), [], "", 3);
  const person = arrived.head.world.people.at(-1)!;
  assert.equal(person.identity, profile.identity);
  assert.equal(person.nature, profile.nature);
  assert.equal(person.appearance, profile.appearance);
  assert.equal(person.condition, "推门进来");
  assert.equal(person.present, true);
  assert.equal(person.bond, "愿意搭把手");
  const details = record({ people: [{ name, identity: "顾家的长女。祖母曾跑过远洋。", nature: "怕误约。",
    appearance: "耳后有一颗痣。", learned: true }] });
  const grown = evolve(evolve(arrived, details, [], "", 4), details, [], "", 5);
  const now = grown.head.world.people.at(-1)!;
  assert.equal(now.identity, profile.identity + "\n祖母曾跑过远洋。");
  assert.equal(now.nature, profile.nature);
  assert.equal(now.appearance, profile.appearance + "\n耳后有一颗痣。");
  assert.ok(!Object.hasOwn(now, "learned"));
  const dressed = evolve(grown, record({ people: [{ name, appearance: "短发，换上斗篷" }], visualChange: true }), [], "", 6);
  assert.equal(dressed.head.world.people.at(-1)!.appearance, "短发，换上斗篷");
  const injured = evolve(dressed, record({ people: [{ name, appearance: "短发，斗篷，失去左手" }],
    facts: [{ subject: name, detail: "失去左手" }] }), [], "", 7);
  assert.equal(injured.head.world.people.at(-1)!.appearance, "短发，斗篷，失去左手");
  injured.head.world.people.at(-1)!.locked = true;
  const secured = evolve(injured, record({ people: [{ name, learned: true, identity: "伪造经历", appearance: "完好" }],
    visualChange: true, present: [] }), [], "", 8);
  assert.deepEqual(secured.head.world.people.at(-1), { ...injured.head.world.people.at(-1), present: false });
});

test("同名规则扩展不丢制度和检索词，重复回包不增加条目，满额保留旧文", () => {
  const state = start().edition.manuscript;
  const prior = { title: "寄件收费", category: "经营", text: "一律先付款。凭单领取。损坏可申请退款。", keywords: ["退费"], locked: false,
    citation: { sourceId: randomUUID(), offset: 0, length: 7 } };
  state.head.world.lore.push(prior, { ...prior, title: "旧章", text: "旧".repeat(8000) });
  const extra = record({ lore: [
    { title: "寄件收费", category: "其他", text: "一律先付款。跨区另付运费。", keywords: ["运费", "退费"] },
    { title: "旧章", text: "某地例外" }, { title: "车票", text: "免费" },
  ] });
  const first = evolve(state, extra, [], "", 2);
  const replay = evolve(first, extra, [], "", 3);
  assert.deepEqual(replay.head.world.lore, first.head.world.lore);
  assert.deepEqual(first.head.world.lore.at(-2), { ...prior, citation: null, text: prior.text + "\n跨区另付运费。", keywords: ["退费", "运费"] });
  assert.equal(first.head.world.lore.at(-1)!.text.length, 8000);
  assert.equal(first.head.world.lore[0]!.text, "票价两元。");
  assert.equal(replay.continuity.updateLog!.length, 1);
  const changed = evolve(first, record({ lore: [{ title: "寄件收费", text: "申请退款。\n\n逾期有额外条件。" }] }), [], "", 4);
  assert.match(changed.head.world.lore.at(-2)!.text, /。\n申请退款。\n\n逾期有额外条件。$/u);
});


test("排雷回归：余额心算允许合法更新，否定词不被硬截断或劫持方向，导演与执笔对齐且解码器兼容特殊符号", () => {
  const { edition, turn } = start();
  const baseWorld = { ...edition.manuscript.head.world, party: "阿宁有100元，持铜钥匙。" };
  const spent = groundStoryNotes(baseWorld, [], [{ speaker: "", text: "阿宁花了30元。" }],
    record({ party: "阿宁余70元，持铜钥匙。" }));
  assert.equal(spent.party, "阿宁余70元，持铜钥匙。");
  const tentative = groundStoryNotes(baseWorld, [], [{ speaker: "", text: "阿宁打算花30元。" }],
    record({ party: "阿宁余70元，持铜钥匙。" }));
  assert.equal(tentative.party, undefined);

  const rejectedDir = evolve(edition.manuscript,
    record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我绝不去钟楼。", 2);
  assert.notEqual(rejectedDir.head.world.direction, "去钟楼");

  const longNeg = { ...turn, sequence: 2, frames: [
    { speaker: "阿梨", text: "不同意。" + "详细说明。".repeat(2900) },
  ] };
  const rec = JSON.parse(turnPrompt(edition.manuscript, [longNeg], [], "继续", "").user);
  assert.ok(!rec.最近原文.startsWith("同意。"));

  const dirPrompt = aidPrompt(edition.manuscript, [], [], "director",
    "我忽然想到那枚银书签，冲老余笑笑。“还记得那回吗？”", { 本轮新见闻: "无额外线索", 时间: "最多10分钟" });
  const dirUser = JSON.parse(dirPrompt.user);
  assert.equal(dirUser.输入, "冲老余笑笑。“还记得那回吗？”");
  assert.ok(!dirPrompt.user.includes("银书签"));
  assert.deepEqual(dirUser.本轮现场裁决边界, { 本轮新见闻: "无额外线索", 时间: "最多10分钟" });

  const frames: Array<{ speaker: string; text: string }> = [];
  const decoder = new StageDecoder(f => frames.push(f));
  decoder.push('【旁白】他输入 {Enter}，顺手写下 @@ 。\n12:40 钟声响起。\n@@\n{"beat":"继续前行","shots":["bad"]}');
  const parsed = decoder.finish();
  assert.equal(parsed.beat, "继续前行");
  assert.deepEqual(parsed.shots, []);
  assert.deepEqual(frames, [
    { speaker: "", text: "他输入 {Enter}，顺手写下 @@ 。" },
    { speaker: "", text: "12:40 钟声响起。" },
  ]);
});

test("排雷对抗回归：余额仅放行同主体确定终值、方向不误杀特别/告别且拦截条件句、StageDecoder 不丢正文不泄JSON、预算取交集", async () => {
  const { plan, options } = demoProject();
  const { edition } = firstEdition("book", "turn", "now", plan!, options);
  const world = { ...edition.manuscript.head.world, party: "阿宁有100元。" };

  // P1-01：多笔交易只放行终值 50，拒绝中间值 70
  const twoSpend = [{ speaker: "", text: "阿宁花了30元。又花了20元。" }];
  assert.equal(groundStoryNotes(world, [], twoSpend, record({ party: "阿宁余70元。" })).party, undefined);
  assert.equal(groundStoryNotes(world, [], twoSpend, record({ party: "阿宁余50元。" })).party, "阿宁余50元。");

  // P1-01：他人花钱不影响阿宁
  assert.equal(groundStoryNotes(world, [], [{ speaker: "", text: "小李花了30元。" }], record({ party: "阿宁余70元。" })).party, undefined);

  // P1-01：阿宁退给小李属于支出（70），不是收入（130）
  const refundOut = [{ speaker: "", text: "阿宁退给小李30元。" }];
  assert.equal(groundStoryNotes(world, [], refundOut, record({ party: "阿宁余130元。" })).party, undefined);
  assert.equal(groundStoryNotes(world, [], refundOut, record({ party: "阿宁余70元。" })).party, "阿宁余70元。");

  // P1-01：句中“余额70元”/“报价100元”不能被当成第二笔支出，只推导正确终值
  const withRestated = [{ speaker: "", text: "阿宁付了30元，余额70元。又收到10元。" }];
  assert.deepEqual([...derivedBalanceQuantities("阿宁有100元。", withRestated[0]!.text)], ["80元"]);
  assert.equal(groundStoryNotes(world, [], withRestated, record({ party: "阿宁余80元。" })).party, "阿宁余80元。");
  const withQuotePrice = [{ speaker: "", text: "阿宁付了30元，报价100元。又收到10元。" }];
  const world200 = { ...world, party: "阿宁有200元。" };
  assert.equal(groundStoryNotes(world200, [], withQuotePrice, record({ party: "阿宁余80元。" })).party, undefined);
  assert.equal(groundStoryNotes(world200, [], withQuotePrice, record({ party: "阿宁余180元。" })).party, "阿宁余180元。");

  // P1-01：旧快照同币种多人各持100元时存在歧义，保守不推导
  const multiHolder = { ...world, party: "阿宁有100元，小李有100元。" };
  assert.equal(groundStoryNotes(multiHolder, [], [{ speaker: "", text: "阿宁花了30元。" }], record({ party: "阿宁余70元，小李有100元。" })).party, undefined);

  // P2-03：特别/告别不被“别”误杀；逗号前的“如果”仍拦截条件方向
  const specialDir = evolve(edition.manuscript,
    record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我特别想去钟楼。", 2);
  assert.equal(specialDir.head.world.direction, "去钟楼");
  const farewellDir = evolve(edition.manuscript,
    record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我告别她后去钟楼。", 2);
  assert.equal(farewellDir.head.world.direction, "去钟楼");
  const condDir = evolve(edition.manuscript,
    record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "如果天晴，我就去钟楼。", 2);
  assert.notEqual(condDir.head.world.direction, "去钟楼");

  // P1-06：行尾 @@ 后接正文不吞第二段；同行双 @@ 正确切分；多行 JSON 片段绝不发布给读者
  const framesA: Array<{ speaker: string; text: string }> = [];
  const decA = new StageDecoder(f => framesA.push(f));
  for (const ch of '【旁白】她写下 @@\n【旁白】她关了灯。\n@@\n{"beat":"她关了灯。"}') decA.push(ch);
  assert.equal(decA.finish().beat, "她关了灯。");
  assert.deepEqual(framesA, [{ speaker: "", text: "她写下 @@" }, { speaker: "", text: "她关了灯。" }]);

  const framesB: Array<{ speaker: string; text: string }> = [];
  const decB = new StageDecoder(f => framesB.push(f));
  for (const ch of '【旁白】她写下 @@ 。@@{"beat":"她关了灯。"}') decB.push(ch);
  assert.equal(decB.finish().beat, "她关了灯。");
  assert.deepEqual(framesB, [{ speaker: "", text: "她写下 @@ 。" }]);

  const framesC: Array<{ speaker: string; text: string }> = [];
  const decC = new StageDecoder(f => framesC.push(f));
  for (const ch of '【旁白】她写下 @@ 。@@{"summary":"尚未公开的资料",\n"beat":"她关了灯。"}') decC.push(ch);
  const patchC = decC.finish();
  assert.equal(patchC.beat, "她关了灯。");
  assert.deepEqual(framesC, [{ speaker: "", text: "她写下 @@ 。" }]);

  // P1-07：故事模型容量预算对 maxInputTokens 与 contextWindowTokens - maxOutput 取交集，且未配 maxOutput 时自动封顶输出预留
  let seenMaxOutput = 0;
  const calls = { start() {}, settle() {} } as never;
  const claim = () => ({ admitted: true, release() {} });
  const runner = (writerConfig: { contextWindowTokens?: number; maxInputTokens?: number; maxOutput?: number }) =>
    new StoryModels(calls, claim, () => ({
      ...writerConfig,
      protocol: "openai-chat",
      adapter: {
        async *stream(req) {
          seenMaxOutput = req.maxOutputTokens ?? 0;
          yield { type: "text_delta", text: "ok" };
          yield { type: "completed", stopReason: "stop" };
        },
      },
    }), () => new Date());
  const baseTask = {
    owner: "p", volume: 1, purpose: "write" as const,
    model: { resourceId: "r", modelName: "gpt-4o" },
    system: "规则",
    signal: new AbortController().signal,
  };
  await assert.rejects(
    () => runner({ contextWindowTokens: 8192, maxInputTokens: 8192, maxOutput: 4096 })
      .text({ ...baseTask, user: "字".repeat(3600) }),
    { code: "STORY_CONTEXT_FULL" },
  );
  await assert.rejects(
    () => runner({ contextWindowTokens: 8192, maxOutput: 8192 })
      .text({ ...baseTask, user: "简短输入" }),
    { code: "STORY_CONTEXT_FULL" },
  );
  const ok = await runner({ contextWindowTokens: 8192 }).text({ ...baseTask, user: "简短输入" });
  assert.equal(ok, "ok");
  assert.ok(seenMaxOutput > 0 && seenMaxOutput <= 4096);
});

test("第二阶段 P0/P1 回归：故事思考剥离、严控方向写入、最后一轮工具预算、文风主次信号、keyframe容错与8K自适应预算", async () => {
  const { plan, options } = demoProject();
  const { edition, turn } = firstEdition("book", "turn", "now", plan!, options);

  // P0-2：未答应/没同意/从没答应/延后条件均不得改写长期方向
  for (const inputText of [
    "我没有答应去钟楼。",
    "我没同意去钟楼。",
    "我从没答应去钟楼。",
    "等雨停了再去钟楼。",
  ]) {
    const next = evolve(
      edition.manuscript,
      record({ intent: "choose", direction: "现在前往钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
      [], inputText, 2,
    );
    assert.notEqual(next.head.world.direction, "现在前往钟楼", inputText);
  }

  // P1-8：可选 keyframe 容错不导致已写正文整体失败
  assert.equal(parsePatch('{"beat":"继续","keyframe":"错误"}').keyframe, 0);

  // P1-4：独立故事文风手法使用主次信号，上轮旧正文不再单独触发无关手法
  const chronicleStyle = builtinWritingStyles.find(s => s.name === "世界纪事") ?? builtinWritingStyles[0]!;
  const styledBook = {
    ...edition.manuscript,
    head: { ...edition.manuscript.head, options: { ...edition.manuscript.head.options, writing: { card: chronicleStyle, extra: "" } } },
  };
  const prevTurn = { ...turn, frames: [{ speaker: "", text: "远处陆续传来了来信和通报。" }] };
  const prompt = turnPrompt(styledBook, [prevTurn], [], "今天只想聊早餐。", "");
  assert.doesNotMatch(String(prompt.payload.文风 ?? ""), /消息辗转传到各处/u);

  // P0-1b & P1-2：故事流式输出自动剥离思考块，且空 tools 末轮仍核算完整工具回执历史预算
  const calls = { start() {}, settle() {} } as never;
  const claim = () => ({ admitted: true, release() {} });
  const streamedChunks: string[] = [];
  const models = new StoryModels(calls, claim, () => ({
    contextWindowTokens: 8192, maxOutput: 2048, protocol: "openai-chat",
    adapter: {
      async *stream() {
        yield { type: "text_delta", text: "<think>内部草稿" };
        yield { type: "text_delta", text: "</think>【旁白】门开了。" };
        yield { type: "completed", stopReason: "stop" };
      },
    },
  }), () => new Date());
  const clean = await models.text({
    owner: "p", volume: 1, purpose: "write", model: { resourceId: "r", modelName: "gpt-4o" },
    system: "规则", user: "继续", signal: new AbortController().signal,
    onText: c => streamedChunks.push(c),
  });
  assert.equal(clean, "【旁白】门开了。");
  assert.equal(streamedChunks.join(""), "【旁白】门开了。");

  const tightModels = new StoryModels(calls, claim, () => ({
    maxInputTokens: 1000, maxOutput: 256, protocol: "openai-chat",
    adapter: {
      async *stream() {
        yield { type: "text_delta", text: "不应到达" };
        yield { type: "completed", stopReason: "stop" };
      },
    },
  }), () => new Date());
  await assert.rejects(() => tightModels.step(
    { owner: "p", volume: 0, purpose: "discuss", model: { resourceId: "r", modelName: "gpt-4o" },
      system: "规则", user: "简短提问", signal: new AbortController().signal },
    [
      { role: "user", content: "简短提问" },
      { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "read", arguments: {} }] },
      { role: "tool", toolCallId: "c1", toolName: "read", content: "资料".repeat(1500) },
    ],
    [],
  ), { code: "STORY_CONTEXT_FULL" });

  // P1-13：8K 模型自适应预算裁剪次要索引/远期正文，同时保住玩家原话与锁定事实
  const heavyLore = Array.from({ length: 12 }, (_, i) => ({
    title: "条目" + i, category: "设定", text: "这是一段详细的背景规则说明。".repeat(25), locked: i === 0,
  }));
  const heavyBook = {
    ...styledBook,
    head: {
      ...styledBook.head,
      world: {
        ...styledBook.head.world,
        lore: heavyLore,
        facts: [{ subject: "铁律", detail: "北桥已永久坍塌。" }],
      },
    },
  };
  const longTurns = Array.from({ length: 6 }, (_, i) => ({
    ...turn, id: "t" + i, sequence: i + 1,
    frames: [{ speaker: "", text: `第${i + 1}段较长的过往叙述内容。`.repeat(30) }],
  }));
  const budget8k = {
    maxInputTokens: 6000,
    estimateTokens: (text: string) => estimateTextTokens(text, "openai-chat", "gpt-4o"),
  };
  const fitted = turnPrompt(heavyBook, longTurns, [], "我要检查北桥的断口。", "", undefined, [], undefined, budget8k);
  assert.ok(budget8k.estimateTokens(fitted.system + "\n" + fitted.user) <= 6000);
  assert.equal(fitted.payload.本次输入原文, "我要检查北桥的断口。");
  assert.ok(fitted.user.includes("北桥已永久坍塌"));
  assert.ok(fitted.user.includes("条目0"));
});

test("把关回归：P0-02 方向防绕过、P1-01 零编年史裁剪、P1-02 持有人与口语块余额核验", () => {
  const { plan, options } = demoProject();
  const { edition, turn } = firstEdition("book", "turn", "now", plan!, options);

  // Gate 2 (P0-02)：未答应、跨逗号延后条件、他人转述（含整句作 intentQuote）、后置否定均不得改写 direction，也不得借空 focus 绕过；玩家本人“我说：…”不受误杀
  const emptyFocusBook = {
    ...edition.manuscript,
    head: { ...edition.manuscript.head, world: { ...edition.manuscript.head.world, focus: "", direction: "" } },
  };
  for (const [inputText, quoteText] of [
    ["我未答应去钟楼。", "去钟楼"],
    ["我未同意去钟楼。", "去钟楼"],
    ["等雨停了，再去钟楼。", "去钟楼"],
    ["阿宁说：“去钟楼。”", "去钟楼"],
    ["阿宁说：“去钟楼。”", "阿宁说：“去钟楼。”"],
    ["去钟楼这件事我不同意。", "去钟楼"],
    ["去钟楼就算了。", "去钟楼"],
  ] as const) {
    const next = evolve(
      emptyFocusBook,
      record({ intent: "choose", direction: "前往钟楼", intentQuote: quoteText, focus: "去钟楼" }),
      [], inputText, 2,
    );
    assert.notEqual(next.head.world.direction, "前往钟楼", inputText + "|" + quoteText);
    assert.notEqual(next.head.world.focus, "去钟楼", inputText + "|" + quoteText);
  }
  const ownSpeech = evolve(
    emptyFocusBook,
    record({ intent: "choose", direction: "前往钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我说：“去钟楼。”", 2,
  );
  assert.equal(ownSpeech.head.world.direction, "前往钟楼");

  // Gate 3 (P1-01)：9 卷历卷编年史（head.volumes）在 8K 预算下 chronicleLimit=0 必须彻底清空旧卷（消除 slice(-0) 全量回流），aidPrompt 同样生效
  const oldVolumes = Array.from({ length: 9 }, (_, i) => ({
    number: i + 1,
    title: `第${i + 1}卷`,
    outline: "",
    chronicle: `第${i + 1}卷详细旧史回溯记录。`.repeat(45),
    cover: null,
  }));
  const multiVolBook = {
    ...edition.manuscript,
    head: {
      ...edition.manuscript.head,
      volumes: [...oldVolumes, ...edition.manuscript.head.volumes.map(v => ({ ...v, number: 10 }))],
      world: { ...edition.manuscript.head.world, outline: "长卷大纲说明。".repeat(80) },
    },
  };
  const recentTurns = Array.from({ length: 6 }, (_, i) => ({
    ...turn, id: "v" + i, sequence: i + 1,
    frames: [{ speaker: "", text: `近期分镜第${i + 1}段内容。`.repeat(28) }],
  }));
  const budget8k = {
    maxInputTokens: 6080,
    estimateTokens: (text: string) => estimateTextTokens(text, "openai-chat", "gpt-4o"),
  };
  const fittedTurn = turnPrompt(multiVolBook, recentTurns, [], "继续赶路。", "", undefined, [], undefined, budget8k);
  assert.ok(budget8k.estimateTokens(fittedTurn.system + "\n" + fittedTurn.user) <= 6080);
  const fittedChronicles = (fittedTurn.payload.历卷编年史 as unknown[] | undefined) ?? [];
  assert.ok(fittedChronicles.length < 9);

  const fittedAid = aidPrompt(multiVolBook, recentTurns, [], "director", "继续赶路。", undefined, budget8k);
  assert.ok(budget8k.estimateTokens(fittedAid.system + "\n" + fittedAid.user) <= 6080);

  // Gate 4 (P1-02)：推导余额绑定持有人与余额陈述，拒绝换持有人/虚构交易/无持有人归属他人/要是条件句，支持安全的口语“块”余额
  const baseWorld = { ...edition.manuscript.head.world, party: "阿宁有100元。" };
  const payFrames = [{ speaker: "", text: "阿宁付了30元。" }];
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "阿宁还剩70元。" })).party, "阿宁还剩70元。");
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "阿宁还剩七十块。" })).party, "阿宁还剩七十块。");
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "秦青剩70元。" })).party, undefined);
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "秦青收到了70元。" })).party, undefined);
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "秦青收到了七十块。" })).party, undefined);
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "阿宁又付了70元。" })).party, undefined);
  assert.equal(groundStoryNotes(baseWorld, [], payFrames, record({ party: "阿宁还剩九十块。" })).party, undefined);
  const unownedWorld = { ...edition.manuscript.head.world, party: "余额100元。" };
  assert.equal(groundStoryNotes(unownedWorld, [], payFrames, record({ party: "余额70元。" })).party, "余额70元。");
  assert.equal(groundStoryNotes(unownedWorld, [], payFrames, record({ party: "秦青剩70元。" })).party, undefined);
  // 非金额量词“块石头”不得被误判为货币收支，不能推导出 70 元余额
  assert.equal(
    groundStoryNotes(baseWorld, [], [{ speaker: "", text: "阿宁付给小孩三十块石头。" }], record({ party: "阿宁还剩70元。" })).party,
    undefined,
  );
  // 条件句（含“如果”“要是”）不得被误当实付扣款
  for (const condText of ["如果阿宁付了30元，那就不划算了。", "要是阿宁付了30元，就够了。"]) {
    assert.equal(groundStoryNotes(baseWorld, [], [{ speaker: "", text: condText }], record({ party: "阿宁还剩70元。" })).party, undefined, condText);
  }
});

test("P2 回归：故事稳定系统块缓存、任务分组推理强度、长卷分层编年史、开篇/审读统一预算与文风质量分级", async () => {
  const draft = demoProject();
  const { edition, turn } = firstEdition("book", "turn", "now", draft.plan!, draft.options);
  const book = edition.manuscript;

  // P2-1：turnPrompt 拆分稳定规则块（ephemeral 缓存）与动态轮次块，相邻不同输入保持首块逐字节稳定
  const p1 = turnPrompt(book, [turn], [], "我先坐下喝口茶。", "");
  const p2 = turnPrompt(book, [turn], [], "", "");
  assert.ok(p1.systemBlocks.length >= 2);
  assert.equal(p1.systemBlocks[0]!.cacheControl, "ephemeral");
  assert.equal(p1.systemBlocks[0]!.text, p2.systemBlocks[0]!.text);

  // P2-1 & P2-2：StoryModels 透传 systemBlocks/promptCaching，并按任务分组解析推理强度（无选择时不指定档位）
  assert.equal(resolveStoryReasoningEffort("write", { writeReasoningEffort: "low", analysisReasoningEffort: "high" }), "low");
  assert.equal(resolveStoryReasoningEffort("world", { writeReasoningEffort: "low", analysisReasoningEffort: "high" }), "high");
  assert.equal(resolveStoryReasoningEffort("fact-check", { analysisReasoningEffort: "medium" }), "medium");
  assert.equal(resolveStoryReasoningEffort("director", { writeReasoningEffort: "off", analysisReasoningEffort: "high" }), "high");
  assert.equal(resolveStoryReasoningEffort("director"), undefined);
  assert.equal(resolveStoryReasoningEffort("director", { analysisReasoningEffort: "high" }, "director"), undefined);
  assert.equal(resolveStoryReasoningEffort("visual-plan", { analysisReasoningEffort: "high" }, "visualDirector"), undefined);
  assert.equal(resolveStoryReasoningEffort("write"), undefined);
  const grouped = { writeReasoningEffort: "high", analysisReasoningEffort: "off",
    directorReasoningEffort: "low", visualReasoningEffort: "max" } as const;
  for (const purpose of ["plan", "ideas", "visual-plan", "chronicle", "event", "director", "fact-check"] as const) {
    assert.equal(resolveStoryReasoningEffort(purpose, grouped), "off");
  }
  assert.equal(resolveStoryReasoningEffort("director", grouped, "director"), "low");
  assert.equal(resolveStoryReasoningEffort("visual-plan", grouped, "visualDirector"), "max");
  assert.equal(resolveStoryReasoningEffort("plan", { analysisReasoningEffort: "default" }), undefined);

  let capturedReq: { promptCaching?: boolean | undefined; systemBlocks?: readonly unknown[] | undefined; sampling?: { reasoningEffort?: string | undefined } | undefined } | undefined;
  const calls = { start() {}, settle() {} } as never;
  const claim = () => ({ admitted: true, release() {} });
  const runner = new StoryModels(calls, claim, () => ({
    protocol: "anthropic-messages",
    adapter: {
      async *stream(req) {
        capturedReq = req;
        yield { type: "text_delta", text: "ok" };
        yield { type: "completed", stopReason: "stop" };
      },
    },
  }), () => new Date());
  await runner.text({
    owner: "p", volume: 1, purpose: "write",
    model: { resourceId: "r", modelName: "claude-sonnet-4-5" },
    system: p1.system, systemBlocks: p1.systemBlocks, reasoningEffort: "medium",
    user: "继续", signal: new AbortController().signal,
  });
  assert.equal(capturedReq?.promptCaching, true);
  assert.equal(capturedReq?.systemBlocks?.length, p1.systemBlocks.length);
  assert.equal(capturedReq?.sampling?.reasoningEffort, "medium");

  // P2-3：超长卷编年史按前/中/后分层覆盖，不再只截到前段而漏掉结局
  const longHeaders = Array.from({ length: 40 }, (_, i) => ({
    id: "h" + i, volume: 1, sequence: i + 1, clock: "夜", place: "滨海站", focus: "核对渡轮", people: ["阿宁"], created: "2026-12-25T09:00:00Z",
    summary: `第${i + 1}幕经历：` + "众人沿海岸线核对渡轮班次与潮汐表，记录下每一处的细节。".repeat(16),
  }));
  const budget8k = {
    maxInputTokens: 6080,
    estimateTokens: (text: string) => estimateTextTokens(text, "openai-chat", "gpt-4o"),
  };
  const chron = aidPrompt(book, [turn], longHeaders, "chronicle", "", undefined, budget8k);
  assert.ok(budget8k.estimateTokens(chron.system + "\n" + chron.user) <= 6080, "40 幕编年史必须严格压进 6080 Token 预算");
  const keptChron = (chron.payload.本卷经历 as string[]) ?? [];
  assert.ok(keptChron.some(s => s.startsWith("第1幕经历：")), "应保留卷首");
  assert.ok(keptChron.some(s => s.startsWith("第40幕经历：")), "应保留卷尾");
  assert.ok(keptChron.some(s => /第(?:1[5-9]|2[0-6])幕经历：/.test(s)), "应包含中段采样");

  // P2-3：openingPrompt 与 reviewPrompt 接入统一故事预算，完整保留锁定条目并压进 8K 预算（含 50 条世界书 / 30 人物）
  const heavyLore = Array.from({ length: 50 }, (_, i) => ({
    title: "规则" + i, category: "制度", text: `第${i}条锁定核验正文：`.concat("这是一条非常详尽的长篇背景规则。".repeat(25)), locked: i === 0,
  }));
  const heavyPeople = Array.from({ length: 30 }, (_, i) => ({
    name: "人物" + i, identity: `人物${i}完整身份：`.concat("详细的身世背景。".repeat(20)), appearance: "外貌。".repeat(15),
    nature: "性格。".repeat(15), condition: "近况。", bond: "牵绊。", evidence: "关键关系证据", present: i === 0, locked: i === 0,
  }));
  const seed = {
    title: draft.plan!.title, genre: draft.plan!.genre, premise: draft.plan!.premise,
    motif: draft.plan!.motif, protagonist: draft.plan!.protagonist,
    volume: draft.plan!.volume, outline: draft.plan!.outline, scope: "serial" as const,
    initialFacts: [{ subject: "铁律", detail: "北桥已塌。" }], topics: [], cast: [],
  };
  const composeTight8k = {
    maxInputTokens: 4880,
    estimateTokens: (text: string) => estimateTextTokens(text, "openai-chat", "gpt-4o"),
  };
  const openTight = openingPrompt(draft, seed, heavyPeople, heavyLore, composeTight8k);
  assert.ok(composeTight8k.estimateTokens(openTight.system + "\n" + openTight.user) <= 4880);
  assert.ok(openTight.user.includes("关键关系证据"), "开篇必须完整保留锁定人物的全部字段");
  assert.ok(openTight.user.includes("第0条锁定核验正文"), "开篇必须完整保留锁定世界书全文");
  assert.ok(openTight.user.includes("北桥已塌"));
  const revTight = reviewPrompt(
    { title: seed.title, genre: seed.genre, premise: seed.premise, motif: seed.motif, protagonist: seed.protagonist },
    { ...book.head.world, lore: heavyLore, people: heavyPeople },
    "长篇构想。".repeat(400),
    "核对规则0",
    false,
    budget8k,
  );
  assert.ok(budget8k.estimateTokens(revTight.system + "\n" + revTight.user) <= 6080);
  assert.ok(revTight.user.includes("第0条锁定核验正文"), "审读必须完整保留锁定世界书全文");
  assert.ok(revTight.user.includes("关键关系证据"), "审读必须完整保留锁定人物全文");

  // 多项锁定（各锁定 2 项开篇 / 各锁定 4 项审读）在 4880 Token 预留预算内严格达标且绝不截断锁定项与 facts
  const multiLockedLore = heavyLore.map((a, i) => ({ ...a, locked: i < 4 }));
  const multiLockedPeople = heavyPeople.map((p, i) => ({ ...p, locked: i < 4 }));
  const openTwoLocked = openingPrompt(
    draft, seed,
    heavyPeople.map((p, i) => ({ ...p, locked: i < 2 })),
    heavyLore.map((a, i) => ({ ...a, locked: i < 2 })),
    composeTight8k,
  );
  assert.ok(composeTight8k.estimateTokens(openTwoLocked.system + "\n" + openTwoLocked.user) <= 4880, "各锁定 2 项时开篇须严格压进 4880 预留预算");
  assert.ok(openTwoLocked.user.includes("第0条锁定核验正文") && openTwoLocked.user.includes("第1条锁定核验正文"));
  assert.ok(openTwoLocked.user.includes("人物0完整身份") && openTwoLocked.user.includes("人物1完整身份"));
  const revFourLocked = reviewPrompt(
    { title: seed.title, genre: seed.genre, premise: seed.premise, motif: seed.motif, protagonist: seed.protagonist },
    { ...book.head.world, facts: [{ subject: "铁律", detail: "北桥已塌。" }], lore: multiLockedLore, people: multiLockedPeople },
    "长篇构想。".repeat(400),
    "核对四项锁定设定",
    false,
    composeTight8k,
  );
  assert.ok(composeTight8k.estimateTokens(revFourLocked.system + "\n" + revFourLocked.user) <= 4880, "各锁定 4 项时审读须严格压进 4880 预留预算");
  for (let i = 0; i < 4; i++) {
    assert.ok(revFourLocked.user.includes(`第${i}条锁定核验正文`), `审读应保留锁定世界书 ${i}`);
    assert.ok(revFourLocked.user.includes(`人物${i}完整身份`), `审读应保留锁定人物 ${i}`);
  }
  assert.ok(revFourLocked.user.includes("北桥已塌"));

  // P2-5：四镜以上中断时，首镜的明确拒绝/否定表态不得被 frames.slice(-3)、伪立场词“别处”、二句拒绝或超长单句宾语丢弃
  const fourFrameExcerpt = excerptInterruptedFrames([
    { text: "我不同意这笔交易，绝不交出钥匙。" },
    { text: "他望向别处。" },
    { text: "屋里静了一瞬，灯火微微摇晃。" },
    { text: "他点头。" },
  ]);
  assert.ok(fourFrameExcerpt.includes("我不同意这笔交易"), "四镜中断必须保留首镜拒绝立场，不被“别处”误覆盖");
  assert.ok(fourFrameExcerpt.includes("他点头。"), "四镜中断应保留末镜动作");

  const secondSentenceRefusal = excerptInterruptedFrames([
    { text: "窗外下着细雨，走廊尽头的旧油灯微微晃动，空气里浮着潮湿木头的气味。".repeat(3) + "我拒绝交出钥匙。" + "随后风吹过窗棂。".repeat(25) },
    { text: "屋里静了。" },
    { text: "他点头。" },
  ]);
  assert.ok(secondSentenceRefusal.includes("我拒绝交出钥匙"), "超长分镜第二句的明确拒绝不得丢失");
  assert.ok(secondSentenceRefusal.length <= 280);

  const ultraLongObjectRefusal = excerptInterruptedFrames([
    { text: "我拒绝交出" + "那把从北塔钟楼底层旧木箱里翻出来的铜钥匙与附带的泛黄封缄信件".repeat(10) + "。屋里静了下来。" },
    { text: "他点头。" },
  ]);
  assert.ok(ultraLongObjectRefusal.includes("我拒绝交出"), "超长无逗号拒绝宾语分镜不得退回仅剩尾句");
  assert.ok(ultraLongObjectRefusal.includes("他点头。"));
  assert.ok(ultraLongObjectRefusal.length <= 280);

  // P2-6：文风卡提取质量分级提示（旧版 dialogue/narrative 作用域兼容 + 稀疏/示例被剥离告警）
  const legacyGoodStyle = JSON.stringify({
    name: "港城白描", core: "克制取景，留白推进", dialogue: "短句往来，各怀心事",
    short: "三两句点题", shortExample: "行，我先去码头等你。",
    scene: "动作与台词互证", sceneExample: "*他拎起旧提灯。*\n\n“风大了，别走海堤。”",
    narrative: "因果自然落地", storyExample: "暮色压低时，渡口铁链发出沉闷轻响。",
    avoid: "避免空泛议论",
    techniques: Array.from({ length: 6 }, (_, i) => ({
      when: `情境${i}`, scope: i % 2 === 0 ? "dialogue" : "narrative", cues: [`词${i}`], how: `写法${i}`, sample: `例句${i}`,
    })),
  });
  assert.equal(parseExtractedStyleWithQuality(legacyGoodStyle, "无关样本内容。").quality.grade, "good");

  const rawStyle = JSON.stringify({
    name: "海港白描", core: "克制取景，留白推进", dialogue: "短句往来，各怀心事",
    short: "三两句点题", shortExample: "行，我先去码头等你。",
    scene: "动作与台词互证", sceneExample: "*他拎起旧提灯。*\n\n“风大了，别走海堤。”",
    narrative: "因果自然落地", storyExample: "傍晚潮水退去，石阶上只剩半截断绳。",
    avoid: "避免空泛议论",
    techniques: [
      { when: "面对面交谈", scope: "scene", cues: ["坐下"], how: "借手里动作收住尾音", sample: "他放下茶杯。" },
    ],
  });
  const assessed = parseExtractedStyleWithQuality(rawStyle, "傍晚潮水退去，石阶上只剩半截断绳。");
  assert.equal(assessed.quality.grade, "minimal");
  assert.ok(assessed.quality.strippedExamples.includes("storyExample"));
  assert.ok(assessed.quality.warnings.some(w => w.includes("可用手法偏少")));
  assert.ok(assessed.quality.warnings.some(w => w.includes("缺少故事叙述方向")));
});

test("阶段二 #7：故事人物字段级保护允许动态演进，兼容旧全卡锁定，且漏标 learned 时仅追加正文确证新知", () => {
  const { edition } = start();
  const base = structuredClone(edition.manuscript);
  const npc = base.head.world.people[0]!;
  // 1. 仅保护外貌字段（appearance），不设全卡 locked=true：现状、关系、共同经历应继续演进，外貌保持原值
  npc.appearance = "银灰短发，左耳戴铜环。";
  npc.identity = "港口修船工。";
  npc.nature = "寡言少语。";
  npc.locked = false;
  npc.lockedFields = ["appearance"];
  const frames = [
    { speaker: npc.name, text: "“我以前在北塔灯塔当过值班员，修信号灯最顺手。”" },
    { speaker: "", text: `${npc.name}递来备用雨衣，替我挡住码头上的斜风。` },
  ];
  const evolved = evolve(base, record({
    people: [{
      name: npc.name,
      appearance: "黑长发，穿红大衣。",
      // 故意不标 learned=true：测试正文确证追加 vs 无据臆造拦截
      identity: "港口修船工。曾在北塔灯塔当过值班员，擅长修信号灯。",
      nature: "其实是流亡多年的北方王室继承人。",
      condition: "在码头递出备用雨衣",
      bond: "并肩搭档",
      evidence: "在码头风里替我挡风并借出雨衣",
      present: true,
    }],
  }), frames, "我接过雨衣向他道谢。", 2);
  const after = evolved.head.world.people.find(p => p.name === npc.name)!;
  assert.equal(after.appearance, "银灰短发，左耳戴铜环。", "已保护的 appearance 不应被覆盖");
  assert.equal(after.condition, "在码头递出备用雨衣", "未保护的 condition 应正常演进");
  assert.equal(after.bond, "并肩搭档", "未保护的 bond 应正常演进");
  assert.equal(after.evidence, "在码头风里替我挡风并借出雨衣");
  assert.match(after.identity, /北塔灯塔当过值班员.*信号灯/u, "本轮正文直接支撑的新身份应追加，不因漏标 learned 静默丢失");
  assert.equal(after.nature, "寡言少语。", "脱离本轮正文的臆造背景应被拦截");

  // 2. 撤回（restoreBefore）保留手改字段，同时恢复动态字段到上一版
  const rolledBack = restoreBefore(evolved, base);
  const restored = rolledBack.head.world.people.find(p => p.name === npc.name)!;
  assert.equal(restored.appearance, "银灰短发，左耳戴铜环。");
  assert.deepEqual(restored.lockedFields, ["appearance"]);
  assert.equal(restored.condition, npc.condition);

  // 3. 旧版全卡 locked=true（无 lockedFields）继续整卡保护，绝不静默解锁
  const legacyLocked = structuredClone(edition.manuscript);
  const legacyNpc = legacyLocked.head.world.people[0]!;
  legacyNpc.locked = true;
  delete legacyNpc.lockedFields;
  const legacyCondition = legacyNpc.condition;
  const legacyAfter = evolve(legacyLocked, record({
    people: [{ name: legacyNpc.name, condition: "已被改写", bond: "挚友", evidence: "一起出海", present: true }],
  }), frames, "我向他点头。", 2);
  assert.equal(legacyAfter.head.world.people.find(p => p.name === legacyNpc.name)!.condition, legacyCondition);

  // 4. Codex B7-2/B7-3/B7-4 对抗回归：模型不得自行加锁、撤回不复活已清锁且不保留撤回轮新增动态、否定/他人/混杂臆造均拦截
  const draft = demoProject();
  const planWithInjectedLock = parsePlan(JSON.stringify({
    ...draft.plan,
    world: {
      ...draft.plan!.world,
      people: draft.plan!.world.people.map(p => ({ ...p, locked: true, lockedFields: ["condition"] })),
    },
  }), draft);
  assert.equal(planWithInjectedLock.world.people[0]!.locked, false);
  assert.equal(planWithInjectedLock.world.people[0]!.lockedFields, undefined);

  // 审读补充（enrichWorld）不得改写受字段保护的 identity
  const lockedIdentityWorld = structuredClone(base.head.world);
  lockedIdentityWorld.people[0]!.locked = false;
  lockedIdentityWorld.people[0]!.lockedFields = ["identity"];
  assert.throws(() => enrichWorld(lockedIdentityWorld, {
    lore: [],
    people: [{ name: npc.name, identity: "原为王室继承人。", nature: "", appearance: "" }],
  }), { code: "STORY_REVIEW_CONFLICT" });

  // 撤回：旧全卡锁 -> 当前解除并仅锁外貌 -> 撤回保持当前选择；已清保护不复活；新登场角色不保留撤回轮动态 bond
  const prevFullLocked = structuredClone(base);
  prevFullLocked.head.world.people[0]!.locked = true;
  delete prevFullLocked.head.world.people[0]!.lockedFields;
  const currPartial = structuredClone(evolved);
  currPartial.head.world.people[0]!.locked = false;
  currPartial.head.world.people[0]!.lockedFields = ["appearance"];
  currPartial.head.world.people.push({
    name: "新客", identity: "", appearance: "黑风衣", nature: "", condition: "刚下船",
    bond: "已结盟", evidence: "本轮结盟", present: true, locked: false, lockedFields: ["appearance"],
  });
  const undonePartial = restoreBefore(currPartial, prevFullLocked);
  assert.equal(undonePartial.head.world.people[0]!.locked, false);
  assert.deepEqual(undonePartial.head.world.people[0]!.lockedFields, ["appearance"]);
  const undoneNewcomer = undonePartial.head.world.people.find(p => p.name === "新客")!;
  assert.equal(undoneNewcomer.appearance, "黑风衣");
  assert.equal(undoneNewcomer.bond, "", "新登场角色撤回时不得把撤回轮产生的动态关系带回前像");

  const currCleared = structuredClone(evolved);
  currCleared.head.world.people[0]!.locked = false;
  delete currCleared.head.world.people[0]!.lockedFields;
  const undoneCleared = restoreBefore(currCleared, base);
  assert.equal(undoneCleared.head.world.people[0]!.lockedFields, undefined, "用户已清除的字段保护不得在撤回后复活");

  // Codex B7-3：全卡锁人物在本轮离场后撤回，应恢复前像的在场状态 present=true
  const fullLockedPresent = structuredClone(base);
  fullLockedPresent.head.world.people[0]!.locked = true;
  fullLockedPresent.head.world.people[0]!.present = true;
  const fullLockedLeft = evolve(fullLockedPresent, record({ present: [] }), [], "他离开了。", 2);
  assert.equal(fullLockedLeft.head.world.people[0]!.present, false);
  const fullLockedUndone = restoreBefore(fullLockedLeft, fullLockedPresent);
  assert.equal(fullLockedUndone.head.world.people[0]!.present, true);

  // Codex B7-4：否定句（含普通“没”）、亲属主语（含旁白命名亲属）、认识他人、他人呼语自述、短词/职业偷渡，及 learned:true 撞上原文否定或空字段首次写入，均须拦截
  for (const [advFrames, badIdentity, explicitLearned] of [
    [[{ speaker: npc.name, text: "“我从没当过灯塔值班员。”" }], "曾当过灯塔值班员。", false],
    [[{ speaker: npc.name, text: "“我没当过灯塔值班员。”" }], "曾当过灯塔值班员。", false],
    [[{ speaker: npc.name, text: "“我哥哥曾当过灯塔值班员。”" }], "曾当过灯塔值班员。", false],
    [[{ speaker: "", text: `${npc.name}的哥哥曾当过灯塔值班员。` }], "曾当过灯塔值班员。", false],
    [[{ speaker: npc.name, text: "“我认识一位灯塔值班员。”" }], "曾当过灯塔值班员。", false],
    [[{ speaker: npc.name, text: "“我曾采访过灯塔值班员。”" }], "曾当过灯塔值班员。", false],
    [[{ speaker: npc.name, text: "“我哥哥曾当过灯塔值班员。”" }], "曾当过灯塔值班员。", true],
    [[{ speaker: npc.name, text: "“我认识一位灯塔值班员。”" }], "曾当过灯塔值班员。", true],
    [[{ speaker: npc.name, text: "“我曾采访过灯塔值班员。”" }], "曾当过灯塔值班员。", true],
    [[{ speaker: npc.name, text: "“我曾采访过医生。”" }], "曾当过医生。", true],
    [[{ speaker: npc.name, text: "“我曾采访过医生。”" }], "曾做过医生。", true],
    [[{ speaker: npc.name, text: "“我曾采访过医生。”" }], "曾担任过医生。", true],
    [[{ speaker: npc.name, text: "“我曾采访过医生。”" }], "曾干过医生。", true],
    [[{ speaker: npc.name, text: "“我曾采访过医生。”" }], "曾当过医生。", false],
    [[{ speaker: "阿南", text: "“我曾当过灯塔值班员。”" }], "曾当过灯塔值班员。", false],
    [[{ speaker: "阿南", text: `“${npc.name}，我曾当过灯塔值班员。”` }], "曾当过灯塔值班员。", false],
    [[{ speaker: npc.name, text: "“灯塔值班员正在休息。”" }], "灯塔值班员，北方王室唯一秘密继承人。", false],
    [[{ speaker: npc.name, text: "“我曾当过灯塔值班员。”" }], "灯塔值班员兼杀手。", false],
    [[{ speaker: npc.name, text: "“我曾当过灯塔值班员。”" }], "灯塔主管，值班员兼杀手。", false],
    [[{ speaker: npc.name, text: "“我曾当过灯塔值班员。”" }], "灯塔值班员，是王。", false],
    [[{ speaker: npc.name, text: "“我从没当过灯塔值班员。”" }], "曾当过灯塔值班员。", true],
    [[{ speaker: npc.name, text: "“我不是王。”" }], "曾经是王。", true],
  ] as const) {
    const attempt = evolve(base, record({
      people: [{ name: npc.name, identity: badIdentity, present: true, ...(explicitLearned ? { learned: true } : {}) }],
    }), [...advFrames], "我听着。", 2);
    assert.equal(attempt.head.world.people.find(p => p.name === npc.name)!.identity, "港口修船工。", `${badIdentity} (learned=${explicitLearned})`);
  }
  // 原身份为空时，正文明确否定的身份也不得首次写入
  const blankIdBase = structuredClone(base);
  blankIdBase.head.world.people[0]!.identity = "";
  const blankAttempt = evolve(blankIdBase, record({
    people: [{ name: npc.name, identity: "曾当过灯塔值班员。", present: true }],
  }), [{ speaker: npc.name, text: "“我没当过灯塔值班员。”" }], "我听着。", 2);
  assert.equal(blankAttempt.head.world.people.find(p => p.name === npc.name)!.identity, "");
});

test("阶段三 #8 & #11：增量记忆/密档防遗忘、长世界书结构化摘录、接管拦截【我】、犹豫过滤与稳定前缀缓存布局", () => {
  const { edition, turn } = start();
  const base = structuredClone(edition.manuscript);

  // #8.1：增量合并保留无关未结旧约与暗线，不因只共享单个人名而误覆写，显式兑现/揭露时精准替换
  const m1 = mergeContinuityNotes(
    "与秦青约定初二在北渡口交接账本。\n欠老岑二十元船钱未还。",
    "小邱答应明天带钥匙来。",
  );
  assert.match(m1, /北渡口交接账本/);
  assert.match(m1, /欠老岑二十元船钱未还/);
  assert.match(m1, /小邱答应明天带钥匙来/);

  // 只共享人物名（秦青）的新记事不得冲掉长条旧约
  const m2 = mergeContinuityNotes(m1, "秦青已修好路灯。");
  assert.match(m2, /北渡口交接账本/);
  assert.match(m2, /秦青已修好路灯/);

  // 明确了结同一旧约时替换该条目，同时保留其他未结条目
  const m3 = mergeContinuityNotes(m2, "秦青已交接账本。");
  assert.doesNotMatch(m3, /初二在北渡口交接账本/);
  assert.match(m3, /欠老岑二十元船钱未还/);
  assert.match(m3, /秦青已交接账本/);

  // 超 3000 字容量上限时优先保新条目并裁剪最旧条目
  const hugeOld = Array.from(
    { length: 70 },
    (_, i) => `旧约编号${i + 1}：第${i + 1}号北渡口交接与核验条款，约定在港务局签字留档并由见证人复核全部细节与押金退还方式。`,
  ).join("\n");
  const capped = mergeContinuityNotes(hugeOld, "最新生效的新约定。", 3000);
  assert.ok(capped.length <= 3000);
  assert.match(capped, /最新生效的新约定/);
  assert.doesNotMatch(capped, /旧约编号1：/);

  // #8.2：7200 字未锁定长世界书在 6500 预算下不被静默丢弃，按当前情境摘录首段与命中段，且不重复进摘要、不改原件、仍扩展二跳邻接
  const longText = [
    "海港海关总则：所有进出港货船须先核验通行证。",
    ...Array.from({ length: 62 }, (_, i) => `常规细则第${i + 1}条：普通货箱按吨位登记排号，无特殊情况按顺序放行。常规补充说明。`.repeat(3)),
    "夜航禁令特例：凡携带蓝印封条的信使，须凭红铜牌在北塔暗门验核后放行，关联条款见北塔暗门规程。",
  ].join("\n");
  assert.ok(longText.length > 6500 && longText.length <= 8000);
  const longArticle = { title: "海港海关总则", category: "制度", text: longText, locked: false, keywords: ["蓝印封条", "海关"] };
  const neighborArticle = { title: "北塔暗门规程", category: "地理", text: "北塔暗门仅在退潮后开放半小时。", locked: false };
  const picked = activeLore([longArticle, neighborArticle], "查询海港海关总则关于蓝印封条和红铜牌的规定", 6500, "查蓝印封条");
  const pickedLong = picked.find(a => a.title === "海港海关总则");
  assert.ok(pickedLong, "7200字命中长世界书不得静默隐身");
  assert.match(pickedLong.text, /核验通行证/);
  assert.match(pickedLong.text, /蓝印封条.*红铜牌/);
  assert.equal(longArticle.text, longText, "摘录不得原地修改原件");
  assert.ok(picked.some(a => a.title === "北塔暗门规程"), "命中长世界书仍须触发邻接条目发现");

  const bookWithLongLore = structuredClone(base);
  bookWithLongLore.head.world.lore.push(longArticle, neighborArticle);
  const longPrompt = JSON.parse(turnPrompt(bookWithLongLore, [], [], "我问蓝印封条的海关规矩。", "").user);
  assert.ok(longPrompt.世界书.some((a: { title: string }) => a.title === "海港海关总则"));
  assert.ok(!longPrompt.其他世界规则摘要.some(([title]: [string]) => title === "海港海关总则"));

  // #11.1：接管拦截未授权【我】对白，明确要求代演/继续模式/旁白均放行；犹豫句不劫持长期方向
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我答应你。”" }, "我看看桌上的信。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点点头。" }, "我看看桌上的信。"), false);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我答应你。”" }, ""), false);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我答应你。”" }, "你替我说两句客套话。"), false);

  const hesitant = evolve(base, record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我还没想好要不要去钟楼。", 2);
  assert.notEqual(hesitant.head.world.direction, "去钟楼");
  const casual = evolve(base, record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我只是随便说说去钟楼。", 2);
  assert.notEqual(casual.head.world.direction, "去钟楼");

  // #11.3：稳定设定前置缓存断点，最近原文自然分节，跨轮稳定块字节一致且 Anthropic 断点落于稳定块末尾
  const bookWithChron = structuredClone(base);
  bookWithChron.head.volumes[0]!.chronicle = "第一卷在滨海站结识秦青。";
  bookWithChron.head.options.style = "日常慢节奏，避免突然危机。";
  const t1 = { ...turn, sequence: 1, frames: [{ speaker: "", text: "第一段旁白。" }, { speaker: "秦青", text: "“早啊。”" }] };
  const t2 = { ...turn, id: randomUUID(), sequence: 2, frames: [{ speaker: "", text: "第二段旁白。" }] };
  const p1 = turnPrompt(bookWithChron, [t1], [], "我挥挥手。", "");
  const p2 = turnPrompt(bookWithChron, [t1, t2], [], "我接过茶杯。", "");
  assert.equal(p1.messages.length, 2);
  assert.equal(p1.messages[0]!.content, p2.messages[0]!.content, "同卷连续两轮稳定设定块必须字节一致以命中前缀缓存");
  assert.equal(p1.messages[0]!.source?.currentUserRequest, undefined);
  assert.equal(p1.messages[1]!.source?.currentUserRequest, true);
  assert.match(p1.messages[0]!.content, /票价两元/);
  assert.doesNotMatch(p1.messages[1]!.content, /票价两元/);
  assert.match(p1.messages[1]!.content, /\n\n【最近原文】\n旁白：第一段旁白。\n秦青：“早啊。”$/);

  const serializedAnthropic = JSON.parse(serializeModelRequest("anthropic-messages", "https://api.anthropic.com", {
    modelName: "claude-sonnet-4-5",
    resourceId: "r1",
    system: p1.system,
    systemBlocks: p1.systemBlocks,
    promptCaching: true,
    messages: p1.messages,
    tools: [],
  }));
  assert.equal(serializedAnthropic.system[0].cache_control?.type, "ephemeral");
  // 合并后的单条 user 消息内，稳定块（index 0）带 ephemeral 断点，动态块（index 1）紧随其后无断点污染
  const userBlocks = serializedAnthropic.messages[0].content as Array<{ text?: string; cache_control?: { type: string } }>;
  assert.equal(userBlocks.length, 2);
  assert.equal(userBlocks[0]!.cache_control?.type, "ephemeral");
  assert.equal(userBlocks[1]!.cache_control, undefined);

  // Codex M8-1：非了结新记事绝不因主题/词面重叠覆盖旧约；明确债务清偿须核对债权方向，排除问句/否定/未来计划及单字不同客体
  assert.match(mergeContinuityNotes("我答应明天还钱。", "我答应明天买菜。"), /还钱[\s\S]*买菜/);
  assert.match(mergeContinuityNotes("秦青答应明天在钟楼交还账本。", "秦青在钟楼买了咖啡。"), /交还账本[\s\S]*买了咖啡/);
  assert.match(mergeContinuityNotes("周五在码头和小王交接账本。", "周五在码头和小李交接钥匙。"), /小王交接账本[\s\S]*小李交接钥匙/);
  assert.match(mergeContinuityNotes("小王明天交还账本。", "小李已交还账本。"), /小王明天交还账本[\s\S]*小李已交还账本/);
  assert.match(mergeContinuityNotes("小王明天交还账本。", "小王已交还钥匙。"), /小王明天交还账本[\s\S]*小王已交还钥匙/);
  assert.match(mergeContinuityNotes("小王明天交还书。", "小王已交还伞。"), /小王明天交还书[\s\S]*小王已交还伞/);
  assert.match(mergeContinuityNotes("我欠秦青两百元。", "小李已还清船钱。"), /我欠秦青两百元[\s\S]*小李已还清船钱/);
  assert.match(mergeContinuityNotes("我欠秦青两百元。", "秦青已还清船钱。"), /我欠秦青两百元[\s\S]*秦青已还清船钱/);
  assert.match(mergeContinuityNotes("小王欠小李两百元。", "小王已还清小陈欠款。"), /小王欠小李两百元[\s\S]*小王已还清小陈欠款/);
  assert.match(mergeContinuityNotes("小王欠小李两百元。", "小李已还清小王欠款。"), /小王欠小李两百元[\s\S]*小李已还清小王欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我没有还清欠款。"), /明天要还钱[\s\S]*我没有还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我不曾还清欠款。"), /明天要还钱[\s\S]*我不曾还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "明天再还清欠款。"), /明天要还钱[\s\S]*明天再还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我下月还清欠款。"), /明天要还钱[\s\S]*我下月还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我能还清欠款吗？"), /明天要还钱[\s\S]*我能还清欠款吗/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我会还清欠款。"), /明天要还钱[\s\S]*我会还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我答应还清欠款。"), /明天要还钱[\s\S]*我答应还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我想彻底还清欠款。"), /明天要还钱[\s\S]*我想彻底还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我要彻底还清欠款。"), /明天要还钱[\s\S]*我要彻底还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我必须全部还清欠款。"), /明天要还钱[\s\S]*我必须全部还清欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我会在月底之前彻底还清欠款。"), /明天要还钱[\s\S]*我会在月底之前彻底还清欠款/);
  assert.match(mergeContinuityNotes("小王欠小李两百元。", "小李终于还清小王欠款。"), /小王欠小李两百元[\s\S]*小李终于还清小王欠款/);
  assert.match(mergeContinuityNotes("小王欠小李两百元。", "小李向小王还清了欠款。"), /小王欠小李两百元[\s\S]*小李向小王还清了欠款/);
  assert.match(mergeContinuityNotes("小王欠小李两百元。", "小李还清了欠小王的两百元。"), /小王欠小李两百元[\s\S]*小李还清了欠小王的两百元/);
  assert.match(mergeContinuityNotes("我欠秦青两百元。", "秦青终于还清欠款。"), /我欠秦青两百元[\s\S]*秦青终于还清欠款/);
  assert.match(mergeContinuityNotes("我欠秦青两百元。", "秦青在码头已还清欠款。"), /我欠秦青两百元[\s\S]*秦青在码头已还清欠款/);
  assert.match(mergeContinuityNotes("小王欠小李两百元。", "小王确认小李已还清欠款。"), /小王欠小李两百元[\s\S]*小王确认小李已还清欠款/);
  assert.match(mergeContinuityNotes("我欠秦青两百元。", "我看着秦青还清了欠款。"), /我欠秦青两百元[\s\S]*我看着秦青还清了欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我差点还清了欠款。"), /明天要还钱[\s\S]*我差点还清了欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我差一点就还清了欠款。"), /明天要还钱[\s\S]*我差一点就还清了欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我并非已经还清了欠款。"), /明天要还钱[\s\S]*我并非已经还清了欠款/);
  assert.match(mergeContinuityNotes("明天要还钱。", "我以为我已经还清了欠款，其实还差一百元。"), /明天要还钱[\s\S]*其实还差一百元/);
  assert.equal(mergeContinuityNotes("我欠秦青两百元。", "我已还清欠秦青的钱。"), "我已还清欠秦青的钱。");
  assert.equal(mergeContinuityNotes("秦青欠小王两百元。", "秦青向小王还清了欠款。"), "秦青向小王还清了欠款。");
  assert.equal(mergeContinuityNotes("小王欠小李两百元。", "小王向小李还清了欠款。"), "小王向小李还清了欠款。");
  assert.match(mergeContinuityNotes("小王明天在码头交还账本。", "小王在码头已交还钥匙。"), /小王明天在码头交还账本[\s\S]*小王在码头已交还钥匙/);
  const partialDebt = mergeContinuityNotes("我欠小王两百元。小李欠船钱。", "小李已还清船钱。");
  assert.match(partialDebt, /我欠小王两百元/);
  assert.doesNotMatch(partialDebt, /小李欠船钱/);
  assert.match(partialDebt, /小李已还清船钱/);
  assert.match(mergeContinuityNotes("明天要还钱。", "如果还清欠款就出发。"), /明天要还钱[\s\S]*如果还清欠款就出发/);
  assert.match(mergeContinuityNotes("明天交还账本。", "账本已装箱。"), /明天交还账本[\s\S]*账本已装箱/);
  const debtCleared = mergeContinuityNotes("我答应明天还钱。", "已还清欠款。");
  assert.equal(debtCleared, "已还清欠款。");

  // Codex M8-2：新增无关记忆保留原 memoryAt；两轮与三轮重复抄录已标注旧约及分钟级相对时间均不产生无锚点副本
  const withRel = evolve(base, record({ memory: "明天去医院复查。" }), [], "", 2, 1);
  assert.deepEqual(withRel.continuity.memoryAt, { seq: 2, at: 1 });
  const withUnrelated = evolve(withRel, record({ memory: "小雨。" }), [], "", 42, 1441);
  assert.match(withUnrelated.continuity.memory, /明天去医院复查/);
  assert.match(withUnrelated.continuity.memory, /小雨/);
  assert.deepEqual(withUnrelated.continuity.memoryAt, { seq: 2, at: 1 });
  const withSecondRel = evolve(withRel, record({ memory: "今天码头停航。" }), [], "", 42, 1441);
  assert.match(withSecondRel.continuity.memory, /\[第2段末，距开局1分钟记\] 明天去医院复查。/);
  assert.match(withSecondRel.continuity.memory, /今天码头停航。/);
  assert.deepEqual(withSecondRel.continuity.memoryAt, { seq: 42, at: 1441 });
  const withThirdRel = evolve(withSecondRel, record({ memory: "明天去医院复查。今天码头停航。明天出发。" }), [], "", 60, 2881);
  assert.equal(withThirdRel.continuity.memory.split("明天去医院复查。").length - 1, 1, "三轮重复抄录不得产生无锚点重复副本");
  assert.match(withThirdRel.continuity.memory, /\[第2段末，距开局1分钟记\] 明天去医院复查。/);
  assert.match(withThirdRel.continuity.memory, /\[第42段末，距开局1441分钟记\] 今天码头停航。/);
  assert.match(withThirdRel.continuity.memory, /明天出发。/);
  const withRepeatedRel = evolve(withRel, record({ memory: "明天去医院复查。今天码头停航。" }), [], "", 42, 1441);
  assert.match(withRepeatedRel.continuity.memory, /\[第2段末，距开局1分钟记\] 明天去医院复查。/);
  assert.match(withRepeatedRel.continuity.memory, /今天码头停航。/);
  const withMinuteRel = evolve(base, record({ memory: "三十分钟后去医院复查。" }), [], "", 2, 1);
  assert.deepEqual(withMinuteRel.continuity.memoryAt, { seq: 2, at: 1 });
  const withMinuteSecond = evolve(withMinuteRel, record({ memory: "今天码头停航。" }), [], "", 42, 1441);
  assert.match(withMinuteSecond.continuity.memory, /\[第2段末，距开局1分钟记\] 三十分钟后去医院复查。/);

  // Codex M8-3：无换行长句合并保完整语义不半句截断，800 参与者线性索引 < 100ms，早退路径严格遵守容量上限
  const stanceLong = mergeContinuityNotes("戊。", "甲。".repeat(999) + "同意。并非如此。");
  assert.ok(stanceLong.length <= 3000);
  assert.match(stanceLong, /并非如此。$/);
  const tPerfStart = performance.now();
  const perfMerged = mergeContinuityNotes("北港账本。".repeat(500), "北岸已完成。".repeat(500), 3000);
  assert.ok(perfMerged.length <= 3000);
  const manyActorsIncoming = Array.from({ length: 800 }, (_, i) => "小" + String.fromCharCode(0x4e10 + i)).join("、") + "已完成。";
  assert.ok(mergeContinuityNotes("明天交还账本。", manyActorsIncoming, 3000).length <= 3000);
  assert.ok(performance.now() - tPerfStart < 150, "800 参与者与 500x500 合并不得退化为二次复杂度");
  const exactCap = mergeContinuityNotes("甲乙丙丁\n".repeat(600).trim(), "新的条目", 3000);
  assert.ok(exactCap.length <= 3000, `合并长度不得超过 3000，实际 ${exactCap.length}`);
  assert.match(exactCap, /新的条目/);
  assert.ok(mergeContinuityNotes("", "我不同意" + "甲".repeat(100), 10).length <= 10, "极小容量下单条裁剪也不得越界");
  assert.ok(mergeContinuityNotes("甲乙丙丁", "甲乙丙丁", 2).length <= 2, "相等早退路径也须遵守容量上限");
  assert.ok(mergeContinuityNotes("甲乙丙丁", undefined, 2).length <= 2, "空增量早退路径也须遵守容量上限");
  const tDupStart = performance.now();
  assert.ok(mergeContinuityNotes("甲。".repeat(1500), "乙。", 3000).length <= 3000);
  assert.ok(mergeContinuityNotes("小王欠钱。".repeat(500), "小李结清钱。".repeat(500), 3000).length <= 3000);
  assert.ok(performance.now() - tDupStart < 100, "重复条目与跨主体债务去重分桶不得退化为二次复杂度");

  // Codex M8-4：单段/多段高转义长条均保留命中规则；双/三长条目+关联条目在 800 预算下均保留全部直接命中
  const tailRuleArticle = {
    title: "总则", category: "制度", locked: false, keywords: ["蓝印封条"],
    text: "文".repeat(7000) + "蓝印封条：不能入港。",
  };
  for (const loreBudget of [6500, 800]) {
    const res = activeLore([tailRuleArticle], "蓝印封条", loreBudget, "蓝印封条");
    assert.equal(res.length, 1);
    assert.match(res[0]!.text, /蓝印封条：不能入港。/, `budget=${loreBudget} 须保留末尾命中规则`);
    assert.ok(JSON.stringify(res).length <= loreBudget);
  }
  const twinA = {
    title: "规章甲", category: "制度", locked: false, keywords: ["口令", "夜间", "通行", "暗号"],
    citation: { sourceId: randomUUID(), offset: 120, length: 12 },
    text: "附则" + "甲".repeat(6200) + "口令必须双人核验。",
  };
  const twinB = {
    title: "规章乙", category: "制度", locked: false, keywords: ["口令", "夜间", "通行", "暗号"],
    citation: { sourceId: randomUUID(), offset: 220, length: 12 },
    text: "乙".repeat(6800) + "口令每日子时更换。",
  };
  const twinC = {
    title: "规章丙", category: "制度", locked: false, keywords: ["口令", "夜间", "通行", "暗号"],
    citation: { sourceId: randomUUID(), offset: 320, length: 12 },
    text: "附则" + "丙".repeat(6400) + "口令不得外借。",
  };
  const twinNeighbor = { title: "附则", category: "制度", locked: false, text: "细".repeat(220) };
  for (const twinBudget of [6500, 800]) {
    const triplePicked = activeLore([twinA, twinB, twinC, twinNeighbor], "口令", twinBudget, "口令");
    assert.ok(triplePicked.some(a => a.title === "规章甲" && /双人核验/.test(a.text)), `budget=${twinBudget} 须保留带 citation 规章甲命中`);
    assert.ok(triplePicked.some(a => a.title === "规章乙" && /子时更换/.test(a.text)), `budget=${twinBudget} 须保留带 citation 规章乙命中`);
    assert.ok(triplePicked.some(a => a.title === "规章丙" && /不得外借/.test(a.text)), `budget=${twinBudget} 须保留带 citation 规章丙命中`);
    assert.ok(JSON.stringify(triplePicked).length <= twinBudget);
  }
  const twinNoCitation = [...[twinA, twinB, twinC].map(({ citation: _c, ...rest }) => rest), twinNeighbor];
  const twinNullCitation = [...[twinA, twinB, twinC].map(a => ({ ...a, citation: null })), twinNeighbor] as unknown as typeof twinNoCitation;
  const pickedNoCit = activeLore(twinNoCitation, "口令", 800, "口令");
  const pickedNullCit = activeLore(twinNullCitation, "口令", 800, "口令");
  const pickedUuidCit = activeLore([twinA, twinB, twinC, twinNeighbor], "口令", 800, "口令");
  assert.deepEqual(pickedNullCit, pickedNoCit, "citation: null 与无引用字段在预算裁剪下须完全等价");
  assert.deepEqual(pickedUuidCit, pickedNoCit, "有效 UUID citation 剥离后与无引用字段须完全等价");
  const escapedLore = { title: "转义", category: "制度", locked: false, keywords: ["蓝印封条"], text: "\\".repeat(560) + "蓝印封条生效。" };
  const escapedRes = activeLore([escapedLore], "蓝印封条", 800, "蓝印封条");
  assert.ok(JSON.stringify(escapedRes).length <= 800);
  assert.match(escapedRes[0]!.text, /蓝印封条生效。/, "高转义长条收缩时不得丢弃末尾命中规则");
  const multiParaEscaped = { title: "规章甲", category: "制度", locked: false, keywords: ["口令"], text: "\\".repeat(150) + "。\n" + "\\".repeat(650) + "口令不得外借。" };
  const multiParaRes = activeLore([multiParaEscaped], "口令", 800, "口令");
  assert.ok(JSON.stringify(multiParaRes).length <= 800);
  assert.match(multiParaRes[0]!.text, /口令不得外借。/, "多段高转义长条不得丢弃命中段");

  // Codex M8-5：旧存档缺少 volume 的第 1 卷轨迹在第 2 卷非追溯轮与普通时间/动作状语下均不得跨卷注入
  const legacyVol2 = structuredClone(base);
  legacyVol2.head.volumes.push({ number: 2, title: "第二卷", outline: "新卷。", chronicle: "", cover: "" });
  legacyVol2.continuity.tracks = [{ seq: 2, action: "我把红铜钥匙交给阿九保管，只准周五动用。" }];
  const vol2Turn = { ...turn, volume: 2, sequence: 5 };
  for (const ordinaryAction of [
    "我拿起红铜钥匙。",
    "我在出发之前拿起红铜钥匙。",
    "我在出发以前拿起红铜钥匙。",
    "我看过红铜钥匙后，把它放回桌上。",
    "我核对红铜钥匙上的编号。",
  ]) {
    const vol2Prompt = turnPrompt(legacyVol2, [vol2Turn], [], ordinaryAction, "");
    assert.doesNotMatch(vol2Prompt.user, /只准周五动用/, `普通动作不得误触发跨卷召回: ${ordinaryAction}`);
  }

  // Codex M11-1：闭环全角/单引号、各类否定授权变体、同分句心理反应后发言与台词内心理词、主角名直述以及“我在考虑”
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "不要替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我没有让你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我没有授权你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我不希望你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我未同意你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我不想让你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我不需要你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我拒绝你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我反对你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我不接受你替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我什么时候同意你替我说话了？"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "你无权替我说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "你替我说话这件事，我坚决反对。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "你凭什么替我说话？"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我什么时候让你替我说话了？"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "谁让你替我说话了？"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我对她说：“帮我回家取钥匙。”"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "我", text: "“我愿意。”" }, "我对秦青说：‘替我说两句。’"), true);
  assert.equal(isUnauthorizedProtagonistLine(authorFrame({ speaker: "我", text: "＂我愿意。＂" }, "我叫阿黎，修钟表。", []), "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine(authorFrame({ speaker: "阿黎", text: "“我同意。”" }, "我叫阿黎，修钟表。", []), "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine(
    authorFrame({ speaker: "我", text: "我愿意。" }, "我叫阿黎。", []),
    "我没说话。",
    { rawSpeaker: "我", protagonist: "我叫阿黎。", cast: [] },
  ), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我说：“我愿意。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我心里一紧。我说：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我心里一紧，我说：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我心里一紧便说：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我心里一紧，低声说：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，说：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，低声说了一句：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，低声说了句：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，低声说了一句话：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，低声说了这么一句：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，低声说出了这句话：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，终于开口了：“我答应和秦青结婚。”" }, "我没说话。"), true);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我心里默念了一句：“冷静。”" }, "我没说话。"), false);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我看着秦青，轻声说道：“我愿意。”" }, "我没说话。", { protagonist: "我叫阿黎。", cast: [{ name: "秦青" }] }), true);
  // 逗号后显式切换至配角主语（含逗号引语）的台词必须放行
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我看着秦青，秦青轻声说道：“我愿意。”" }, "我没说话。", { protagonist: "我叫阿黎。", cast: [{ name: "秦青" }] }), false);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，他笑道：“走吧。”" }, "我没说话。", { protagonist: "我叫阿黎。", cast: [{ name: "秦青" }] }), false);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我点了点头，她说，“走吧。”" }, "我没说话。", { protagonist: "我叫阿黎。", cast: [{ name: "秦青" }] }), false);
  assert.equal(isUnauthorizedProtagonistLine({ speaker: "", text: "我说：“我心里只有秦青。”" }, "我没说话。"), true);
  assert.equal(
    isUnauthorizedProtagonistLine(
      { speaker: "", text: "阿黎说：“我答应和秦青结婚。”" },
      "我没说话。",
      { protagonist: "我叫阿黎，修钟表。", cast: [{ name: "秦青" }] },
    ),
    true,
  );
  const considering = evolve(base, record({ intent: "choose", direction: "去钟楼", intentQuote: "去钟楼", focus: "去钟楼" }),
    [], "我在考虑去钟楼。", 2);
  assert.notEqual(considering.head.world.direction, "去钟楼");

  // Codex M11-2：partial 降级提交保留既有重大抉择 awaiting 状态
  const awaitingBase = structuredClone(base);
  awaitingBase.continuity.awaiting = true;
  const partialNext = evolve(awaitingBase, record({ beat: "下雨了。", invite: false }), [], "我等着。", 2, undefined, { partial: true });
  assert.equal(partialNext.continuity.awaiting, true);
});

test("Codex M11-4：StoryModels.step 在末轮 tools=[] 但历史含大参数 toolCalls 时仍严格拦截超限", async () => {
  let invoked = false;
  const fakeCalls = { start: () => {}, settle: () => {} } as unknown as ConstructorParameters<typeof StoryModels>[0];
  const models = new StoryModels(
    fakeCalls,
    () => ({ admitted: true, release: () => {} }),
    () => ({
      maxInputChars: 1000,
      adapter: {
        async *stream() {
          invoked = true;
          yield { type: "text_delta" as const, text: "ok" };
          yield { type: "completed" as const, stopReason: "stop" as const };
        },
      },
    }),
    () => new Date(),
  );
  await assert.rejects(
    models.step(
      {
        owner: "project", volume: 0, purpose: "discuss",
        model: { resourceId: "r1", modelName: "m1" },
        system: "sys", user: "hi", signal: new AbortController().signal,
      },
      [
        { role: "user", content: "开始" },
        { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "lookup", arguments: { query: "字".repeat(2000) } }] },
        { role: "tool", toolCallId: "c1", toolName: "lookup", content: "ok" },
      ],
      [],
    ),
    { code: "STORY_CONTEXT_FULL" },
  );
  assert.equal(invoked, false);
});
