import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import {
  asksAboutGap, dialogueTimeScope, isLaterScene, mentionsInterval, startsWithSceneDate,
} from "../../src/application/conversation/roleplay/time-scope.js";

const line = (sequence: number, content: string, sender: "user" | "assistant" = "user"): ConversationMessageView => ({
  sequence, content, sender, messageId: "m" + sequence, windowId: "w", channel: "scene",
  createdAt: "2026-12-01T00:00:00Z", status: sender === "user" ? "received" : "completed",
});
const sameDay = { dateChanged: false };
const nextDay = { dateChanged: true };
const jump = line(3, "转眼过去了三个月。屋里还是这几把椅子。");
const reply = line(4, "一年后。那三个月我们天天在一起。", "assistant");
const question = line(5, "那几个月我们一起做过什么？");
const prior = { kind: "scene", beforeSequence: 2, resumedSequence: 3, current: false, asksAboutGap: true };

test("完整动作块可省略日期后的停顿，不能把约定、疑问或引用转成已发生的场面", () => {
  const arrived = "*第二天我空手走进了小院。* “还在等吗？”";
  assert.ok(startsWithSceneDate(arrived));
  assert.ok(isLaterScene(arrived));
  assert.ok(isLaterScene("（隔天她又回到了前厅。）"));
  assert.equal(isLaterScene(arrived, "假如是这样："), false);
  for (const line of ["第二天我空手走进了小院。", "*第二天我空手走进了小院。", "“第二天我回来了。”",
    "【次日我打算出门】", "*隔天我们再约吧。*", "*次日他回来了吗？*", "（隔天我出门了】"]) {
    assert.equal(isLaterScene(line), false, line);
  }
});

test("已过去的时间和独立场记可以起新场，日期开头的约定、条件、提问和引语保留原现场", () => {
  for (const content of [
    "第二晚，还是这段河堤，只剩我们俩。", "（三天后）我推开琴房门。", "（次日清晨）要不要吃早饭？",
    "三天后，我按约好的时间来找你。", "第二天一早", "又过了一周。", "*转眼间，过了两天*",
    "两天以后。我又回来了。", "三个月过去了，这期间你做了什么？", "又过了两周，我们还见过吗？",
    "【半年后】门还开着吗？", "*第二天早上*你还好吗？", "隔天，我们已经在门口碰上了。",
    "三天后，我按约来到门口。", "两周后，我又回到了这里。", "第三天。窗外下着雨。",
    "三个月后，我推开门。", "又过去了三个月。", "时间跳到两周后。", "转眼间，三个月过去了。",
  ]) assert.equal(isLaterScene(content), true, content);
  for (const content of [
    "第二天，我应该穿什么？", "第二天，打算去哪里？", "三天后，我们再见吧。", "第二天，你还来吗？",
    "转眼过去了两周吗？", "两周后，请你提醒我带票。", "两天后，记得把登记册带来。", "两个月后，我想再来一次。",
    "两天后，还是老地方见。", "三天后，我来接你。", "三天后，我们约在这里见面。", "隔天，我们再去。",
    "三天后，如果还下雨，就别来了。", "两周后，要是有空，一起吃饭。", "两天后，你有没有空",
    "两周后，我们是不是还在这里？", "两天过去了？", "我还记得三天后我们就分开了。",
    "你当时说过「三天后，我回来了」。", "“三天后。”这句旁白是什么意思？", "（三天后）这句台词需要改。",
    "三天后，我会按约来找你。", "次日，假如你没来。", "转眼过去了两周，这句旁白写得真好。",
    "三天后，我也许已经回来了。", "两天后，拿着票来找我。", "过了三天，你会回来吗？",
    "过了三个月。这句旁白要怎样标点？", "次日，我还记得当时的样子。", "隔天，我们约好在这里见。",
  ]) assert.equal(isLaterScene(content), false, content);
});

test("分句末尾征求意见时区分尚在约见和确已抵达，前句的引述或条件跨消息生效", () => {
  for (const text of [
    "三天后，我们又能一起吃饭了，记得来呀。", "第二天，我们在门口碰面，行吗？",
    "三天后，我们约好了在南站碰头。", "三天后，我在车站等着你，别迟到。",
  ]) assert.equal(isLaterScene(text), false, text);
  for (const text of [
    "三天后，我站在车站门口。你这几天去哪了？", "第二天，我们在门口碰面了，要不要进去？",
    "两周后，我推开门，进去坐坐吗？",
  ]) assert.equal(isLaterScene(text), true, text);
  for (const prefix of ["这是书里的台词：", "假设一下，"]) {
    const batch = [line(2, prefix), line(3, "【第二天】我回到了学校。")];
    assert.equal(dialogueTimeScope([], batch, sameDay), undefined);
    assert.equal(dialogueTimeScope([...batch, reply], [question], sameDay), undefined);
    assert.equal(asksAboutGap(prefix + "\n那几天我们做过什么？"), false);
  }
});

test("空白期查问保留开放问法、数量和负面反问，陈述、提议、引述和转回别的话题不命中", () => {
  for (const text of [
    "这期间我们做了什么", "那几天，我们一共见过几次？", "那他是不是也没来过？", "是不是也没见过",
    "我说的是中间那三个月。你记得我们去过哪里吗？", "那你是说，这两天他根本没来过，对吧？",
    "这段时间发生过什么事？", "这期间我搬了家。你知道这期间我们一块儿去了哪儿吗？",
    "这期间我们落下一把伞。你还记得那把伞吗？", "咱没出门过，对吧？", "中间我们做过什么？",
    "上次见面以后，我们一起走过几次？",
  ]) assert.equal(asksAboutGap(text), true, text);
  for (const text of [
    "这期间我搬了家。", "我们那几天没见过面。", "这期间我们什么都没做。", "他问我“这期间你做了什么？”",
    "这几天你打算做什么？", "如果那几天没见过又怎么了？", "那先不说中间的事。头一回见面我带了什么？",
    "那几天我们去了图书馆。今天你想吃什么？", "那几天我回了家，你今天打算做什么？", "今天好吗？",
    "那几天我回了家，你现在在哪里？", "这期间我们没什么进展。", "那几天你想做什么？",
    "这几天你会来吗？", "我们都知道那几天发生了什么。", "他问那几天都发生了什么。",
  ]) assert.equal(asksAboutGap(text), false, text);
});

test("同批取最后一次明确跳时的序号，之前的问句不带入新场，同一自然日也可跳时", () => {
  const batch = [line(1, "次日。这期间你做了什么？"), line(2, "下次再谈。"), jump];
  assert.deepEqual(dialogueTimeScope([], batch, sameDay), { ...prior, current: true, asksAboutGap: false });
  assert.deepEqual(dialogueTimeScope([], [...batch, line(4, "那几个月我们去过哪里？")], nextDay),
    { ...prior, current: true });
  assert.deepEqual(dialogueTimeScope([], [line(1, "两天以后。那几天你在做什么？")], nextDay),
    { ...prior, current: true, beforeSequence: 0, resumedSequence: 1 });
});

test("实际跨日只给出当前批次日期边界，短信及应用时钟不能清理旧现场", () => {
  const plan = line(5, "三天后，我们再见吧。");
  const clock = { kind: "clock", beforeSequence: 4, resumedSequence: 5, current: true, asksAboutGap: false };
  assert.deepEqual(dialogueTimeScope([jump, reply], [plan], nextDay), clock);
  assert.equal(dialogueTimeScope([jump, reply], [plan], sameDay), undefined);
  assert.equal(dialogueTimeScope([jump, reply], [{ ...question, channel: "phone" }], sameDay), undefined);
  assert.deepEqual(dialogueTimeScope([], [{ ...jump, channel: "phone" }], nextDay),
    { ...clock, beforeSequence: 2, resumedSequence: 3 });
  assert.equal(dialogueTimeScope([], [], nextDay), undefined);
});

test("跨日追问使用本地日历并回看连续的用户发送，剧情时钟和角色单方面跨午夜不补出间隔", () => {
  const yesterday = "2026-12-01T15:59:00Z";
  const today = "2026-12-01T16:01:00Z";
  const clock = { ...sameDay, localDate: (iso: string) => {
    if (iso === yesterday) return "2026-12-01";
    if (iso === today) return "2026-12-02";
  } };
  const first = { ...line(1, "先到这里。"), createdAt: yesterday };
  const answer = { ...line(2, "好。", "assistant"), createdAt: today };
  const back = { ...line(3, "我回来了。离开的这几天，你去过吗？"), createdAt: today };
  const recent = [first, answer, back, reply];
  const expected = { ...prior, kind: "clock" };
  assert.deepEqual(dialogueTimeScope(recent, [question], clock), expected);
  assert.deepEqual(dialogueTimeScope([...recent, { ...question, createdAt: today }, line(6, "想一想。", "assistant")],
    [line(7, "是不是也没去过？")], clock), expected);
  assert.deepEqual(dialogueTimeScope([first, answer, { ...jump, createdAt: today }, reply], [question], clock), prior);
  assert.equal(dialogueTimeScope(recent, [question], sameDay), undefined);
  assert.equal(dialogueTimeScope([first, answer, { ...back, createdAt: yesterday }, reply], [question], clock), undefined);
  assert.equal(dialogueTimeScope([first, answer, { ...back, createdAt: "invalid" }, reply], [question], clock), undefined);
  assert.equal(dialogueTimeScope([first, { ...answer, channel: "phone" }, back, reply], [question], clock), undefined);
});

test("识别日期和时段只用于定位，不能从计划推断换场，也不能从时段叙述推断在查问", () => {
  const future = "两天后，我们再来吧。";
  const report = "这两天我见过你。";
  assert.ok(startsWithSceneDate(future));
  assert.equal(startsWithSceneDate("我想起了两天后要做的事。"), false);
  assert.equal(isLaterScene(future), false);
  assert.ok(mentionsInterval(report));
  assert.equal(mentionsInterval(future), false);
  assert.equal(asksAboutGap(report), false);
});

test("只为后续一两轮的追问恢复最近用户明示的界线，角色杜撰的时间与经历都不输出", () => {
  const recent = [line(1, "我们以前一起去过车站。"), line(2, "记得。", "assistant"), jump, reply];
  assert.deepEqual(dialogueTimeScope(recent, [question], sameDay), prior);
  assert.deepEqual(dialogueTimeScope(recent, [line(5, "我说的是那几个月。"), line(6, "我们做了什么？")], sameDay), prior);
  recent.push(question, line(6, "你没去过。", "assistant"));
  assert.deepEqual(dialogueTimeScope(recent, [line(7, "那我们是不是也没见过？")], sameDay), prior);
  assert.equal(dialogueTimeScope(recent, [line(7, "我们那几个月去过一次海边。")], sameDay), undefined);
  assert.equal(dialogueTimeScope(recent, [line(7, "头一回见面我带了什么？")], sameDay), undefined);
  recent.push(line(7, "还记得吗？"), line(8, "不记得。", "assistant"));
  assert.equal(dialogueTimeScope(recent, [line(9, question.content)], sameDay), undefined);
  assert.equal(dialogueTimeScope([{ ...jump, content: "三个月后再见吧。" }, reply], [question], sameDay), undefined);
});

test("恢复只沿同窗、同渠道的连续原文，引用、附件、删除、撤回、中断及更正均阻断", () => {
  const references = [{ referenceId: "r", ordinal: 0, messageId: "m1", targetKind: "message" as const,
    attachmentId: null, fileName: null, kind: null, locator: null, excerpt: null }];
  const attachments = [{ attachmentId: "a", ordinal: 0, fileName: "photo.png", kind: "image" as const,
    mediaType: "image/png", byteSize: 4, width: 1, height: 1 }];
  for (const change of [
    { windowId: "other" }, { channel: "phone" as const }, { status: "interrupted" }, { status: "deleted" },
    { references }, { attachments }, { sequence: 2 }, { content: " " },
  ]) {
    assert.equal(dialogueTimeScope([jump, { ...reply, ...change }], [question], sameDay), undefined);
    assert.equal(dialogueTimeScope([{ ...jump, ...change }, reply], [question], sameDay), undefined);
  }
  assert.equal(dialogueTimeScope([jump], [question], sameDay), undefined);
  assert.equal(dialogueTimeScope([jump, reply, line(5, "更正一下，时间没过去。"), line(6, "好。", "assistant")],
    [line(7, question.content)], sameDay), undefined);
  for (const change of [{ references }, { attachments }, { windowId: "other" }, { channel: "phone" as const }, { sequence: 7 }]) {
    assert.equal(dialogueTimeScope([jump, reply], [{ ...question, ...change }], sameDay), undefined);
    assert.equal(dialogueTimeScope([], [line(2, "稍等。"), { ...jump, ...change }], sameDay), undefined);
  }
});
