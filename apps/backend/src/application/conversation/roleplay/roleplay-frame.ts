import { asksAboutOutcome, possibleRevision } from "../dialogue-continuity.js";
import { resolveSceneExpression } from "../../../domain/dialogue-preset.js";
import { sceneClockField, sceneDatePrefix } from "../../../domain/player-input.js";
import { localDateTimeLabelFromIso } from "../../../storage/memory/evidence.js";
import { projectVoice, type CardRuntime } from "./card-runtime.js";
import type { ChannelPolicyFactory } from "./channel-policy.js";
import type { RoleplayPromptInput, RuntimeSettings } from "./prompt-input.js";

export type PerformanceRiskProfile = "low" | "normal" | "forensic" | "restricted";

function assessRisk(input: RoleplayPromptInput, policy: ReturnType<ChannelPolicyFactory["create"]>, gap: boolean) {
  const lines = input.pendingMessages.map(m => m.content);
  const calls = input.taskBrief?.toolCalls ?? [];
  const signals = {
    toolsAvailable: input.tools.length > 0,
    hasActualToolCalls: !!input.hasActualToolCalls || !!calls.length,
    hasToolReceipts: !!input.hasToolReceipts || calls.some(c => ["success","failed"].includes(c.status)),
    hasUnsettledAction: !!(input.hasUnsettledAction || input.previousProposal || input.continuity?.checkingProgress ||
      lines.some(asksAboutOutcome) || (policy.sceneFeatureActive && input.sceneLedger?.state.goals.some(g => g.status === "active"))),
    hasActiveTask: !!(input.continuation || input.taskBrief?.status === "active"),
    // 自己刚写下的完整原文已经核验，不为这几句额外要求查证或改变当轮语气。
    hasRetrievedEvidence: !!(input.recallBriefs.some(b => !b.soloEntry) || input.memoryFacts?.length || input.accountSources?.length || input.facts ||
      input.speakerEvidence?.length || input.agreement || input.quoteProjection || input.roomMemories?.length ||
      input.promiseHistory?.trim() || input.privateHandoff?.trim() || input.peerContext?.trim()),
    hasRecentCorrection: !!input.recentBoundary || lines.some(possibleRevision),
    hasUncertainSceneFields: !!(input.sceneLedger?.incomplete || input.sceneLedger?.uncertainKeys?.length),
    hasWorldbookQuestion: !!input.hasWorldbookQuestion || lines.some(s => /世界书|世界观|设定|来历|传说|规矩|规则|典故|有什么(?:历史|背景)|是(?:什么|哪).{0,6}(?:地方|组织)/u.test(s)),
  };
  const { toolsAvailable: _available, ...actual } = signals;
  const profile: PerformanceRiskProfile = !policy.directCharacterReply || policy.phoneReply ? "restricted"
    : gap || Object.values(actual).some(Boolean) ? "forensic"
    : input.storyContinue || input.dialogueMode === "story" || input.stageJustChanged ||
      (!input.previousUserAt && !input.recentReplies?.length) ? "normal" : "low";
  return { ...signals, profile };
}

// 场记允许自由文本。只展开明确的分量，不向作者模板复制整段场记，也不从时段推算分钟。
function sceneMacroClock(time = "") {
  const date = sceneDatePrefix(time) || time.match(/^\d{4}-\d{2}-\d{2}(?=[T\s]|$)/u)?.[0] || "";
  const clock = time.slice(date.length).replace(/^T(?=\d)/u, "").trim();
  return {
    localDate: date || "本幕日期",
    weekday: date.match(/(?:周|星期|礼拜)[一二三四五六日天]$/u)?.[0] ?? "本幕星期",
    localTime: sceneClockField(clock) ? clock : "本幕时刻",
  };
}

/** 日期、称谓和当前卡投影在一次组装内只解析一次，所有提供方共用同一快照。 */
export function createFrame(input: RoleplayPromptInput, settings: RuntimeSettings, card: CardRuntime, channels: ChannelPolicyFactory) {
  const userMessages = input.pendingMessages.map(message => message.content);
  const localClock = localDateTimeLabelFromIso(input.nowIso ?? settings.now().toISOString(), settings.timeZone);
  const previous = input.previousUserAt && Number.isFinite(Date.parse(input.previousUserAt))
    ? localDateTimeLabelFromIso(input.previousUserAt, settings.timeZone) : null;
  // 跨日只说明中间的经过没有观测值。是否换场仍由输入与场景时钟决定。
  const sentAt = input.pendingMessages.at(-1)?.createdAt;
  const sentDate = previous && sentAt && Number.isFinite(Date.parse(sentAt))
    ? localDateTimeLabelFromIso(sentAt, settings.timeZone).localDate : undefined;
  const crossedDate = !!(previous && sentDate && previous.localDate < sentDate);
  const policy = channels.create(input, crossedDate);
  const previousClock = policy.roleplay && policy.directCharacterReply && !policy.sceneClockIsStory ? previous : null;
  const gap = !!(input.laterScene || input.interval || input.facts?.gap || (previousClock && crossedDate));
  const payloadCallName = input.roleContext.definitionPayload.userCallName;
  const userCallName = input.userCallName ?? (typeof payloadCallName === "string" ? payloadCallName : undefined);
  const clock = policy.sceneClockIsStory ? sceneMacroClock(policy.sceneTime) : {
    localDate: localClock.localDate, weekday: localClock.weekday, localTime: localClock.localTime,
  };
  const macroContext = {
    ...(userCallName === undefined ? {} : { userName: userCallName }),
    ...clock,
  };
  const projection = card.project({
    personaOnly: !policy.adminSeat && (policy.cardChannel !== "scene" || (policy.groupChat && !!policy.resolvedPreset?.writing)),
    channel: policy.cardChannel, displayName: input.roleContext.displayName, userMessages, userCallName,
    ...clock,
  });
  // 各提供方共享当前渠道的文风来源。是否有示例不等于作者是否规定了写法。
  const sceneExpression = policy.sceneReply ? resolveSceneExpression(projection.style) : undefined;
  // 现场详写和节奏提示共用同一判断。群聊默认只接一棒，显式选择丰富才带入整段。
  const pacing = policy.resolvedPreset?.replyPacing ?? "auto";
  const writingMode = policy.phoneReply || sceneExpression?.speechOnly ? "short"
    : input.dialogueMode === "story" ? "story" : "scene";
  const allowWritingExample = policy.sceneReply && !policy.adminSeat && writingMode !== "short" &&
    pacing !== "concise" && (!policy.groupChat || pacing === "rich");
  const useSceneExample = allowWritingExample && writingMode === "scene" &&
    !!policy.resolvedPreset?.writing?.card.sceneExample;
  const authoredVoice = policy.phoneReply ? !!projection.phoneVoiceHint : projection.hasAuthorStyle;
  const defaultPacing = !authoredVoice && pacing === "auto";
  const stage = card.transition.project({
    channel: policy.kind, locked: input.sceneLedger?.state.progression?.stageLocked === true,
    entering: policy.groupChat ? input.room?.stageChanged === true : input.stageJustChanged === true,
    writableSceneOutput: policy.writableSceneOutput,
    displayName: input.roleContext.displayName, userName: userCallName, ...clock,
  });
  // 一对一现场由文风负责节奏、由本轮说话位置限定行动人。短消息和续写另有边界。
  const guidedScene = !!stage && useSceneExample && policy.directCharacterReply && policy.roleplay &&
    policy.antiOmniscience && !policy.groupChat && !input.storyContinue && userMessages.length > 0;
  return {
    risk: assessRisk(input, policy, gap), voice: projectVoice(projection), guidedScene,
    input, settings, policy, card, projection, sceneExpression, writingMode: writingMode as "short" | "scene" | "story", allowWritingExample, authoredVoice, defaultPacing, userMessages, localClock, previousClock, gap, macroContext, stage,
  };
}

export type RoleplayFrame = Readonly<ReturnType<typeof createFrame>>;
