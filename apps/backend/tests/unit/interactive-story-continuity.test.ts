import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { demoProject } from "../fixtures/story-fixture.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { activeLore, evolve, turnPrompt } from "../../src/domain/story-continuity.js";
import { parsePatch, previewPlan, StageDecoder } from "../../src/domain/story-writing.js";
import type { StoryTurn } from "../../src/domain/story.js";

function start() {
  const draft = demoProject();
  return firstEdition(randomUUID(), randomUUID(), new Date().toISOString(), draft.plan!, draft.options);
}

const record = (data: Record<string, unknown> = {}) => parsePatch(JSON.stringify({ beat: "同车", ...data }));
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
    state = evolve(state, record({ intent, focus }), [], text, 2);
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
