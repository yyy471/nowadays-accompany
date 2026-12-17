import { filterPresetItemsByChannel, RECENCY_REMINDER_LIMIT, renderDialoguePresetText } from "../../../../domain/dialogue-preset.js";
import { asksAboutOutcome, pendingProgressHint } from "../../dialogue-continuity.js";
import { decisionEvidence } from "../../role-decision.js";
import { groupTurn } from "./group-turn.js";
import type { ContextProvider } from "./provider.js";

export const reminders: ContextProvider = (frame, draft) => {
  const { input, policy, projection, userMessages, localClock, macroContext } = frame;
  const { antiOmniscience, roleplay, guardrailsEnabled, resolvedPreset, phoneReply, sceneReply, writableSceneOutput,
    hasSpriteOrVoiceTag, inlinePerf, directCharacterReply, groupChat, sceneFeatureActive, channelScope } = policy;
  let requiredFooter: string;
  const examples = !!projection.sceneExamples;
  const knownFactsReminder = antiOmniscience && !examples
    ? "可以即兴写现在。按说话人的视角分清谁做的、谁亲眼见到、谁只提议过。你可以偏心或让步，事实归属仍和原话一致。没看到的结果、别人的私下交流，留着问本人。"
    : "";
  if (phoneReply) {
    requiredFooter = `【本轮提醒】仅用纯口语短消息直接回应，勿带动作描写、旁白或演出标记。${knownFactsReminder}`;
  } else {
    const footerParts = [
      "【本轮提醒】紧扣眼前情境回应，不代用户发言或描写内心",
    ];
    if (!writableSceneOutput && !examples) {
      footerParts.push("需引用记忆先查证，勿虚构工具调用与结果");
    }
    if (hasSpriteOrVoiceTag && inlinePerf !== null && !policy.lightweight) {
      const perfTagSample =
        inlinePerf.sprites.length > 0 && inlinePerf.voiceEmotion
          ? "[[nd:sprite=...;voice=...]]"
          : inlinePerf.sprites.length > 0
            ? "[[nd:sprite=...]]"
            : "[[nd:voice=...]]";
      footerParts.push(`台词前按需标 ${perfTagSample}`);
    }
    if (writableSceneOutput) {
      footerParts.push("正文结束后附增量 [[nd:scene]] JSON（无变化输出 {}）");
    }
    requiredFooter = `${footerParts.join("；")}。${knownFactsReminder}`;
  }

  if (roleplay && input.laterScene) {
    requiredFooter += "已切到另一日的场景。沿用经历和仍有效的约定，地点、在场者与动作按新场景重新确认。";
  }
  if (roleplay && directCharacterReply && input.recentBoundary) {
    requiredFooter += "先前的约定或拒绝，以当事人最后明确的意思和适用时段为准。沉默或含糊追问不算改口，新请求只改变它涉及的事。";
  }
  if (roleplay && directCharacterReply && antiOmniscience && input.previousProposal) {
    requiredFooter += "若上次是你在提议或分派事情，先看对方实际回应。只认对方明确接受的部分，转开话题不算答应，也无需追着要答复。";
  }
  const goals = sceneFeatureActive && (resolvedPreset?.enabledBuiltinGroups.has("goals") ?? true)
    ? input.sceneLedger?.state.goals ?? [] : [];
  if (roleplay && directCharacterReply) {
    if (guardrailsEnabled) requiredFooter += "尊重当事人当前的意愿和限制，沉默不代表同意。";
    if (!examples && (input.dialogueMode ?? "chat") === "chat" && (resolvedPreset?.replyPacing ?? "auto") === "auto" &&
        guardrailsEnabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
      requiredFooter += "按自己的说话习惯回应眼前最要紧的事，说到需要对方接话就停。";
    }
    const asking = userMessages.some(asksAboutOutcome);
    if (guardrailsEnabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
      const recent = frame.stage?.entering || input.continuity ? [] : input.decisionReplies ?? input.recentReplies ?? [];
      const evidence = decisionEvidence(userMessages.join(" "), recent
        .map(text => ({ text, phone: phoneReply })), goals, asking);
      if (evidence) draft.add("optional", "history.stance", "本人近期原话和目标记录", evidence);
      if (!frame.stage && !examples) requiredFooter += "先想自己在意的事。碰到取舍，按自己的脾性拿主意，让偏爱和代价落在具体言行里。";
      if (!frame.stage?.entering && (input.previousUserAt || input.recentReplies?.length)) {
        requiredFooter += "如果先前的打算在此刻仍要紧，接着往下走。条件变了可以改主意。";
      }
      if (phoneReply ? !projection.phoneVoiceHint : !projection.hasAuthorStyle) {
        requiredFooter += "设定留白处可以有眼下的小偏好，别补造往事。措辞和话量符合身份、能力与交情。";
      }
    }
    if (antiOmniscience && (input.laterScene || asking) &&
        (!input.interval || (asking && goals.some(g => g.status === "active")))) {
      requiredFooter += "\n" + pendingProgressHint(goals, asking, true);
    }
  }
  if (roleplay && antiOmniscience && sceneReply && !examples) {
    requiredFooter += (resolvedPreset?.interiority === "allow_inline" ? "内心描写只限自己。" : "旁白只写镜头能拍到的事。") +
      "对方的决定和行动留给对方。照角色的方式表达，不在正文解说性格标签。";
  }
  if (roleplay && groupChat) requiredFooter += groupTurn(frame, draft, goals);
  const reminder = filterPresetItemsByChannel(resolvedPreset?.recencyItems ?? [], channelScope)
    .map((item) => renderDialoguePresetText(item.text, input.roleContext.displayName, { ...macroContext, localTime: localClock.localTime }).trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, RECENCY_REMINDER_LIMIT);
  if (reminder) requiredFooter = `【临场提醒】\n${reminder}\n${requiredFooter}`;
  draft.add("requiredFooter", "dialogue.reminders", "当前输出约束与临场提醒", requiredFooter);
};
