import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import { prepareDialogueExperience } from "../../src/application/conversation/roleplay/experience.js";
import { RoleplayRuntimeFactory } from "../../src/application/conversation/roleplay/roleplay-runtime.js";
import type { RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";

const m = (sequence: number, content: string, sender: "user" | "assistant" = "user"): ConversationMessageView => ({
  windowId: "w", messageId: "message-" + sequence, sender, sequence, content, channel: "scene",
  status: sender === "user" ? "received" : "completed", createdAt: "2026-11-02T03:00:00Z",
});
const before = [m(1, "我把工具借给你了。"), m(2, "我明天会带去的。", "assistant")];
const setting = { direct: true, checkFacts: true, stageEntry: false, dateChanged: false, coveredUntil: 0, channel: "scene" as const };
const prepare = (recent: ConversationMessageView[], pending: ConversationMessageView[],
  options: Partial<Parameters<typeof prepareDialogueExperience>[0]> = {}) =>
  prepareDialogueExperience({ ...setting, recent, pending, earlierExchange: () => undefined,
    readHistory: () => recent, ...options });

test("同一窗口只取一次历史，遇到跳时仅提取此后用户真正补充的原话，后续问句不改变现场", () => {
  const query = [m(5, "那几天我们是怎么过去的？")];
  const resumed = m(3, "一周后。我回来了。这期间我们一起去了一次山顶。");
  const past = [...before, resumed, m(4, "山顶还有彩虹，我们在那儿过了两夜。", "assistant")];
  const first = prepare(before, [resumed]);
  assert.equal(first.laterScene, true);
  let reads = 0;
  const { context, laterScene, checkProgress } = prepare([], query, {
    coveredUntil: 4, readHistory: () => { reads++; return past; },
  });
  assert.equal(reads, 1);
  assert.ok(!laterScene && checkProgress);
  assert.deepEqual(context.interval?.time, {
    kind: "scene", beforeSequence: 2, resumedSequence: 3, current: false, asksAboutGap: true,
  });
  assert.deepEqual(context.interval?.accounts, [{ sequence: 3, kind: "account", quote: resumed.content }]);
  assert.doesNotMatch(JSON.stringify(context.interval), /工具|彩虹|两夜/);
  // 同序原文被修改，之前的激活结果不能成为下一轮的新证据。
  past[2] = m(3, "一周后。我回来了。");
  assert.deepEqual(prepare(past, query).context.interval?.accounts, []);
  past[2] = m(3, "咱们下周再去吧。");
  assert.equal(prepare(past, query).context.interval, undefined);
});

test("时间界线前的事情、带答案的问句、假设和角色自己的叙述均不能填补中间的空白", () => {
  const current = [
    m(3, "昨天我已经把工具送回去了。"), m(4, "又过了两天。"), m(5, "假设那期间我们去了海边。"),
    m(6, "这两天你是不是也没出过门？"),
  ];
  const interval = prepare(before, current).context.interval!;
  assert.equal(interval.time.resumedSequence, 4);
  assert.deepEqual(interval.accounts, []);
  assert.equal(interval.partial, false);
  const long = [m(3, "一周后。昨天我出过门。"), m(4, "更正一下。" + "原话".repeat(181))];
  const limited = prepare(before, long).context.interval!;
  assert.deepEqual(limited.accounts, []);
  assert.ok(limited.partial);
});

test("正式转达、传闻与亲历分开，回信后另有追问时保留原句的归属", () => {
  for (const [content, expected] of [
    ["听说申请通过了。", "hearsay"], ["办公室回信说已经收件了。你见到原件了吗？", "relayed"],
  ] as const) {
    const ctx = prepare(before, [m(3, "两天过去了。"), m(4, content)]).context;
    assert.deepEqual(ctx.accountSources, [expected]);
    assert.deepEqual(ctx.interval?.accounts, [{ sequence: 4, kind: expected, quote: content }]);
  }
  for (const text of ["你听说过吗？", "假设有人回信说通过了。", "现在我当面把原件交给你。"]) {
    assert.equal(prepare(before, [m(3, text)]).context.accountSources, undefined);
  }
});

test("没有核对任务的直聊不额外查库，关闭取证不影响当前真实跳时", () => {
  const noRead = () => assert.fail("UNEXPECTED_HISTORY_LOOKUP");
  const plain = prepare(before, [m(3, "窗外好亮。")], { readHistory: noRead });
  assert.equal(plain.context.interval, undefined);
  const pending = [m(3, "两天后。听说雨停了。这两天你去过哪里？")];
  const disabled = prepare(before, pending, { checkFacts: false, readHistory: noRead, earlierExchange: noRead });
  assert.equal(disabled.laterScene, true);
  assert.equal(disabled.context.interval, undefined);
  assert.equal(disabled.context.accountSources, undefined);
  assert.equal(prepare(before, pending, { checkFacts: false, direct: false, readHistory: noRead }).laterScene, false);
});

test("回复自身是否收到和回复内容中的否定、未来及条件分别核对，跨消息的假设或更正仍然有效", () => {
  const reports = (...lines: string[]) => prepare(before, lines.map((s, i) => m(i + 3, s))).context.accountSources;
  for (const text of [
    "老师回信说不参加。", "对方来信说要是下雪就改期。", "组委会回信说明天开始办理。", "我收到回信说可以了。你怎么看？",
  ]) assert.deepEqual(reports(text), ["relayed"], text);
  for (const lines of [
    ["他们还没回信说同意。"], ["明天他会回信说同意。"], ["他们回信说可以的话，我再交。"],
    ["现场回复说能去吗"], ["传闻有人回信说同意。"], ["以下是台词：", "对方回信说能来。"],
    ["对方回信说能来。", "更正，还没有收到任何消息。"], ["对方回信说能来。", "上一句只是台词。"],
  ]) assert.ok(!reports(...lines)?.includes("relayed"), lines.join(" / "));
});

test("本批输入真的跨日才将跨日后的补叙单列，已经讲过的事情不穿过午夜", () => {
  const one = { ...m(3, "我昨晚补了窗户。"), createdAt: "2026-11-02T23:59:30+08:00" };
  const two = { ...m(4, "那几天你做什么了？"), createdAt: "2026-11-03T00:00:10+08:00" };
  const { context, laterScene } = prepare(before, [one, two], { localDate: iso => iso.substring(0, 10) });
  assert.equal(laterScene, false);
  assert.equal(context.interval?.time.resumedSequence, 4);
  assert.equal(context.interval.time.kind, "clock");
  assert.deepEqual(context.interval.accounts, []);
});

test("时段核对只在直接回复所需的动态层，旧约可并存，普通卡不要求额外生成场记", () => {
  const pending = [m(3, "第二天。那几天进展如何？")];
  const { context, laterScene } = prepare(before, pending);
  const runtime = new RoleplayRuntimeFactory({ now: () => new Date(before[0]!.createdAt), timeZone: "Asia/Shanghai", maxToolRounds: 4 });
  const input: RoleplayPromptInput = {
    ...context, laterScene, pendingMessages: pending, agreement: "旧约核对",
    roleContext: { displayName: "云", builtinKey: null, isBuiltin: false, bioText: "", definitionText: "木偶师",
      definitionPayload: {}, state: {}, stateVersion: 1 },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [], taskBrief: null, continuation: null,
    autonomy: null, outfitBrief: null, segmentHalt: null, replyChannel: "scene",
  };
  const prompt = runtime.create(input);
  // 原测试用“暂时未知”锁定整个间隔。仅保护未交代的部分，避免否定已经成立的本人经历。
  assert.match(prompt.requiredFooter!, /经历时段.*第2条.*第3条.*未交代.*不肯定也不否定/su);
  assert.doesNotMatch(JSON.stringify([prompt.stablePrefix, prompt.sessionStable, prompt.cycleStable]), /经历时段/u);
  assert.match(JSON.stringify(prompt.optional), /旧约核对/u);
  assert.doesNotMatch(JSON.stringify(prompt), /nd-continuity/u);
  const config = createDefaultRoleDialoguePresetConfig();
  config.guardrailRules.antiOmniscience = false;
  for (const change of [
    { groupChat: true }, { autonomy: { intent: "日记", resumed: false } },
    { dialoguePreset: resolveEffectiveRolePreset(config) },
  ]) {
    assert.doesNotMatch(JSON.stringify(runtime.create({ ...input, ...change })), /经历时段|旧约核对/u);
  }
});
