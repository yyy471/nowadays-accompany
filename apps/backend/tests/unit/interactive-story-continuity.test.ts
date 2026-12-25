import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { demoProject } from "../fixtures/story-fixture.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { seeksPastInput } from "../../src/domain/story-tracks.js";
import { activeLore, aidPrompt, evolve, groundStoryNotes, restoreBefore, turnPrompt } from "../../src/domain/story-continuity.js";
import { authorFrame, parsePatch, parsePlan, previewPlan, StageDecoder } from "../../src/domain/story-writing.js";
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
