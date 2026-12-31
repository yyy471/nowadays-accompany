import assert from "node:assert/strict";
import test from "node:test";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { ConversationPromptBuilder } from "../../src/application/conversation/conversation-prompt-builder.js";
import type { RoleplayPromptInput } from "../../src/application/conversation/roleplay/prompt-input.js";
import { buildManualDialoguePreset, createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";

const now = () => new Date("2038-11-28T04:26:00Z");
const builder = new ConversationPromptBuilder({ now, timeZone: "Asia/Shanghai", maxToolRounds: 2, autoRecallLimit: 1,
  memory: { async searchHybrid() { throw new Error("UNEXPECTED_RECALL"); } } });
const preset = buildManualDialoguePreset({ name: "巡演", description: "", items: [
  { id: "log", kind: "prompt", enabled: true, channelScope: "all", title: "档期", text: "节目单{{date}}（{{weekday}}）" },
  { id: "cue", kind: "recency", enabled: true, channelScope: "all", title: "报幕", text: "{{char}}记时「{{time}}」" },
] });

function wire(time: string, input: Partial<RoleplayPromptInput>, enabled = true, story = false) {
  const config = createDefaultRoleDialoguePresetConfig("", { explicitSceneLedgerEnabled: enabled, dialogueMode: input.dialogueMode ?? "chat" });
  config.presetSnapshot = preset;
  config.presetId = preset.id;
  const state = createEmptyWindowSceneState(story ? "story" : "chat");
  state.timeAndScene.storyTime = time;
  const previousUserAt = input.previousUserAt ?? "2038-11-27T15:51:00Z";
  const history = { messageId: "h", windowId: "w", sequence: 1, channel: "scene" as const, sender: "user" as const,
    status: "received", createdAt: previousUserAt, content: "旧票根上写的是 1998-06-01。" };
  const pending = [{ messageId: "p", windowId: "w", sequence: 2, channel: input.replyChannel ?? "scene",
    createdAt: now().toISOString(), content: "还差一场。" }];
  const prompt = builder.buildSystemPrompt({
    roleContext: { displayName: "永安", builtinKey: null, isBuiltin: false, bioText: "", definitionText: "",
      definitionPayload: { stageCardSet: { spec: STAGE_CARD_BUNDLE_SPEC, name: "永安", defaultStageId: "a", greetings: [],
        stages: [{ stageId: "a", title: "开演", order: 1, profile: "司鼓看表「{{time}}」，记录{{today}}。", examples: [], transitions: [] }] } },
      state: {}, stateVersion: 1 },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [], pendingMessages: pending, previousUserAt,
    taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null, replyChannel: "scene",
    dialoguePreset: resolveEffectiveRolePreset(config), sceneLedger: { enabled, state }, ...input,
  });
  const protocol = "openai-chat", baseUrl = "https://offline.invalid/v1";
  const request = selectAgentContext({ protocol, baseUrl, prompt, resuming: false, evidenceQuery: "", maxInputChars: 60000,
    maxOutputChars: 200, request: { system: "", modelName: "offline", messages: builder.buildMessages([history], pending), tools: [] } });
  return serializeModelRequest(protocol, baseUrl, request);
}

test("故事模式与账本时钟分别生效，关掉时空分组也不会改用设备日期或读出隐藏场记", () => {
  const mixed = wire("周五夜里22:32", { dialogueMode: "story" });
  assert.match(mixed, /司鼓看表「夜里22:32」，记录周五/u);
  assert.match(mixed, /永安记时「夜里22:32」/u);
  assert.match(mixed, /节目单周五（周五）/u);
  const hidden = wire("第四天清晨", { dialogueMode: "chat" }, false, true);
  assert.doesNotMatch(hidden, /第四天|清晨/u);
  for (const body of [mixed, hidden]) {
    assert.match(body, /旧票根上写的是 1998-06-01/u);
    assert.doesNotMatch(body, /2038-11-|12:26|消息发送日|本轮当地日期|\{\{(?:date|time|weekday|today)\}\}/iu);
  }
});

test("当轮场记覆盖旧表，明示跳时保留换场，同幕的实时窗口沿用已知时段", () => {
  const immediate = wire("午后", { playerTime: "凌晨02:31", previousUserAt: "2038-11-28T04:12:00Z" });
  assert.match(immediate, /永安记时「凌晨02:31」/u);
  assert.doesNotMatch(immediate, /午后|2038-11-|12:26/u);
  const jump = wire("傍晚", { laterScene: true, playerTime: "次日清晨" });
  assert.match(jump, /已切到另一日/u);
  assert.match(jump, /永安记时「清晨」/u);
  assert.doesNotMatch(jump, /2038-11-|12:26/u);
  const continued = wire("深夜", { previousUserAt: "2038-11-28T03:15:00Z" });
  assert.match(continued, /永安记时「深夜」/u);
  assert.doesNotMatch(continued, /2038-11-|12:26/u);
});

test("日常跨日和私聊短信使用当地时钟，群聊消息沿用房间时间", () => {
  const real = wire("早上", {});
  const phone = wire("夜里", { replyChannel: "phone", playerTime: "黄昏" }, true, true);
  for (const body of [real, phone]) {
    assert.match(body, /消息发送日 2038-11-27/u);
    assert.match(body, /节目单2038-11-28/u);
    assert.match(body, /永安记时「12:26」/u);
  }
  assert.match(real, /上次见面记录/u);
  assert.match(phone, /上一幕时间：黄昏/u);
  const room = wire("23:51", { replyChannel: "phone", groupChat: true, room: { cast: ["司鼓"], replyHint: "" } });
  assert.doesNotMatch(room, /2038-11-|12:26|23:51/u);
});
