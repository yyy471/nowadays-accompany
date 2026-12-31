import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { prepareDialogueExperience } from "../../src/application/conversation/roleplay/experience.js";
import type { RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import type { CycleMessage } from "../../src/application/conversation/window-context-cycle.js";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import type { ClaimedMessage } from "../../src/domain/conversation.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { messageSource } from "../../src/domain/prompt-budget.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { createFixtureWithModel, seedEvent } from "../fixtures/conversation-fixture.js";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";

const now = () => new Date("2026-11-10T03:45:00Z");
const baseUrl = "https://offline.invalid/v1";
const wire = (request: ModelRequest) => serializeModelRequest("openai-chat", baseUrl, request);

test("换题时不因问法相同重提旧话，问回去能查到本人问句、改口和偏好", async t => {
  const old = "我可以把老唱片带到舞会试听吗？";
  const change = "我说错了，老唱片留在家里，先不带出门。";
  const dinner = "午饭可以吃酸汤鱼吗？";
  const replies = ["只带一张就好。", "嗯。", "给我多留点汤。", "在听。", "", "我再看了一遍。"];
  const requests: ModelRequest[] = [];
  let anchor = "";
  const f = createFixtureWithModel({ async *stream(request) {
    requests.push(request);
    const text = replies[requests.length - 1]!;
    if (text === "") {
      yield { type: "tool_call", callId: "pick", name: "history_lookup", arguments: { scope: "user_quote", id: anchor } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } }, { now, autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const sourceEvidenceIds = [1, 2, 3].map(day => seedEvent(f, {
    content: "第" + day + "回，我一直很喜欢老唱片。", title: "黄昏舞会", summary: "试听曲目。",
    channel: "phone", occurredAt: "2026-11-0" + day + "T03:01:00.000Z",
  }).evidenceId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const preferences = new LearnedPreferenceService(db, roleId);
    for (const canonicalKey of ["收藏:唱片", "选择:唱片"]) {
      const row = preferences.propose({ subjectId: "player", canonicalKey, description: "偏爱老唱片",
        confidence: 0.9, sourceEvidenceIds }, now().toISOString());
      assert.equal(row?.status, "active");
    }
  });
  for (const content of [old, change, dinner, "还记得老唱片吗？", "把老唱片带到舞会是谁先提的？"]) {
    const { message } = app.conversation.submitMessage(roleId, windowId, {
      content, channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    anchor ||= message.messageId;
    await app.conversation.waitForIdle(roleId);
  }
  assert.equal(requests.length, replies.length);
  const meal = requests[2]!;
  assert.doesNotMatch(meal.turnContext!, /老唱片|原话出处|相处偏好/u);
  for (const request of requests.slice(2)) {
    const body = wire(request);
    assert.equal(body.split(old).length - 1, 1);
    assert.equal(body.split(change).length - 1, 1);
    assert.ok(request.messages.some(m => m.source?.messageId === anchor && m.role === "user" &&
      m.source.messageChannel === "phone" && m.content.endsWith(old)));
    if (request !== meal) assert.equal(body.split("偏爱老唱片").length - 1, 1);
  }
  const checked = requests.at(-1)!;
  assert.ok(checked.messages.some(m => m.role === "assistant" && m.content.endsWith(replies[0]!)));
  assert.match(checked.turnContext!, /用户当时的短信问句/u);
  const receipt = JSON.parse(checked.messages.find(m => m.role === "tool" && m.toolCallId === "pick")!.content);
  assert.equal(receipt.result.entry.id, anchor);
  assert.equal(receipt.result.entry.alreadyAvailable, true);
  assert.equal(receipt.result.recall.messages[0].sender, "user");
});

function selectReply(recent: CycleMessage[], pending: ClaimedMessage[],
    hints: Pick<RoleplayPromptInput, "recallBriefs" | "learnedPreferences">, limited = false) {
  const channel = pending[0]!.channel ?? "scene";
  const { context } = prepareDialogueExperience({ recent, pending, direct: true, checkFacts: true, channel,
    stageEntry: false, coveredUntil: 0, dateChanged: false, readHistory: () => recent, earlierExchange: () => undefined });
  const builder = createPromptBuilder({ now, timeZone: "Asia/Shanghai" });
  const prompt = builder.runtime.create({
    roleContext: { displayName: "彭", builtinKey: null, isBuiltin: false, bioText: "", definitionText: "你负责在车站报时。",
      definitionPayload: {}, state: {}, stateVersion: 1 },
    pendingMessages: pending, replyChannel: channel, dialogueMode: "chat", ...context, ...hints,
    recallWarning: null, skillBriefs: [], warnings: [], tools: [], taskBrief: null, continuation: null, autonomy: null,
    outfitBrief: null, segmentHalt: null,
  });
  const maxInputChars = [prompt.required, prompt.sessionStable, prompt.turnRequired, prompt.requiredFooter]
    .reduce((n, part) => n + (part?.length ?? 0), 1800);
  return selectAgentContext({ protocol: "openai-chat", baseUrl, resuming: false,
    evidenceQuery: pending[0]!.content, prompt, ...(limited && { maxInputChars, maxOutputChars: 250 }),
    request: { modelName: "offline", system: "", messages: builder.buildMessages(recent, pending), tools: [] } });
}

test("两条同题问句只装入一轮时，另一条的可见记忆仍能入选并记账", () => {
  const earlier = "我可以在柜台盖彩色印章吗？";
  const latest = "我能不能拿走模型印章？";
  const message = (sequence: number, content: string, sender: CycleMessage["sender"] = "user"): CycleMessage => ({
    sequence, content, sender, interactionKey: sequence < 19 ? "early" : "late",
    createdAt: now().toISOString(), messageId: "kept-" + sequence, windowId: "hall", channel: "phone",
    status: sender === "user" ? "received" : "completed", sourcePlatform: "nowadays",
  });
  // 首轮是一批连发消息，整组和回查摘要都放不下。后轮只有一问一答。
  const recent = [message(1, earlier),
    ...Array.from({ length: 16 }, (_, i) => message(i + 2, "还得多排一会儿。".repeat(18))),
    message(18, "转角边是售票处。", "assistant"), message(19, latest), message(20, "放在原处就好。", "assistant")];
  const pending = [message(21, "你还记得那枚印章吗？")];
  const recall = { type: "event" as const, id: "stamp" };
  const result = selectReply(recent, pending, {
    recallBriefs: [{ ...recall, title: "展台", snippet: earlier, evidenceIds: [messageSource(recent[0]!.messageId)],
      origin: { label: "用户·手机消息", speaker: "user" } }],
  }, true);
  assert.ok(result.budgetUsed + 250 <= result.budgetLimit);
  assert.ok(!result.messages.some(m => m.source?.messageId === recent[0]!.messageId));
  assert.deepEqual(result.memoryReads, [recall]);
  assert.equal(wire(result).split(earlier).length - 1, 1);
  assert.equal(wire(result).split(latest).length - 1, 1);
  assert.ok(result.turnContext?.includes(earlier));
  assert.ok(!result.turnContext?.includes(latest));
});

test("现场混写的台词与动作在短信回问时仍可区分，同样的偏好分属双方", () => {
  const said = "“抽签筒我只借一天，先别送走。”";
  const original = "*我悄悄攥住竹签。*" + said;
  const recent: CycleMessage[] = [
    { sequence: 1, messageId: "borrow", windowId: "draw", channel: "scene", sender: "user", status: "received",
      content: original, createdAt: now().toISOString() },
    { sequence: 2, messageId: "reply", windowId: "draw", channel: "scene", sender: "assistant", status: "completed",
      content: "“我去拿签纸。”", createdAt: now().toISOString() },
  ];
  const pending = [{ sequence: 3, messageId: "ask", windowId: "draw", channel: "phone" as const,
    content: "上次抽签筒是谁说先别送走的？", createdAt: now().toISOString() }];
  const result = selectReply(recent, pending, {
    learnedPreferences: ['用户 · "喜欢木制抽签筒"', '自己 · "喜欢木制抽签筒"'],
    recallBriefs: [],
  });
  assert.ok(result.messages.some(m => m.role === "user" && m.source?.messageChannel === "scene" && m.content.endsWith(original)));
  assert.match(result.turnContext!, /用户现场输入.*抽签筒我只借一天，先别送走/u);
  assert.doesNotMatch(result.turnContext!, /攥住竹签/u);
  assert.match(result.turnContext!, /用户 · "喜欢木制抽签筒".*自己 · "喜欢木制抽签筒"/su);
});

test("事实索引只摘取了现场台词时，不能顶替同时有动作的记忆原件", () => {
  const original = "*我把嫩芽放进瓦盆。*“小苗我只负责浇水，别让我换土。”";
  const message = (sequence: number, content: string, sender: CycleMessage["sender"] = "user"): CycleMessage => ({
    sequence, content, sender, interactionKey: "nursery", createdAt: now().toISOString(),
    messageId: "plant-" + sequence, windowId: "orchard", channel: "scene",
    status: sender === "user" ? "received" : "completed", sourcePlatform: "nowadays",
  });
  const recent = [...Array.from({ length: 16 }, (_, i) => message(i + 1, "我数过了，花园的西南角。".repeat(24))),
    message(17, original), message(18, "知道了。", "assistant")];
  const recall = { type: "event" as const, id: "seed" };
  const result = selectReply(recent, [message(19, "小苗我答应了什么？")], {
    recallBriefs: [{ ...recall, title: "幼苗", snippet: original, evidenceIds: [messageSource("plant-17")],
      origin: { label: "用户·现场", speaker: "user" } }],
  }, true);
  assert.ok(!result.messages.some(m => m.source?.messageId === "plant-17"));
  assert.match(result.turnContext!, /事实状态.*有限定.*别让我换土/su);
  assert.ok(result.turnContext!.includes(original));
  assert.deepEqual(result.memoryReads, [recall]);
});
