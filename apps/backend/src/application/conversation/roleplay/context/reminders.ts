import { filterPresetItemsByChannel, RECENCY_REMINDER_LIMIT, renderDialoguePresetText } from "../../../../domain/dialogue-preset.js";
import { asksAboutOutcome, pendingProgressHint, possibleRevision } from "../../dialogue-continuity.js";
import { decisionEvidence } from "../../role-decision.js";
import { sceneVoiceFromText } from "../card-runtime.js";
import { sceneBlock } from "./scene-output.js";
import { groupTurn } from "./group-turn.js";
import { groupVoiceSamples } from "./group-voice.js";
import type { ContextProvider } from "./provider.js";
import { writingDirection, writingGuide } from "../../../../domain/writing-style.js";

export const reminders: ContextProvider = (frame, draft) => {
  const { input, policy, projection, authoredVoice, userMessages, macroContext } = frame;
  const { antiOmniscience, roleplay, guardrailsEnabled, resolvedPreset, phoneReply, sceneReply, writableSceneOutput,
    hasSpriteOrVoiceTag, inlinePerf, directCharacterReply, groupChat, sceneFeatureActive, channelScope } = policy;
  const inStyle = !!resolvedPreset?.writing && directCharacterReply && roleplay && !!frame.stage;
  let requiredFooter: string;
  const examples = !!projection.sceneExamples;
  const goals = sceneFeatureActive && (resolvedPreset?.enabledBuiltinGroups.has("goals") ?? true)
    ? input.sceneLedger?.state.goals ?? [] : [];
  const activeGoals = goals.filter(g => g.status === "active");
  const asking = userMessages.some(asksAboutOutcome);
  const isFirstTurn = !input.previousUserAt && !(input.recentReplies?.length);
  const hasBoundaryOrRevision = Boolean(
    input.laterScene || input.recentBoundary || input.previousProposal || asking || userMessages.some(possibleRevision),
  );
  const hasTools = frame.risk.hasActualToolCalls || frame.risk.hasToolReceipts;
  const hasMemoryCheck = frame.risk.hasRetrievedEvidence;
  const hasForensicRisk = frame.risk.profile === "forensic" || frame.risk.profile === "restricted";
  const knownFactsReminder = antiOmniscience && !examples
    ? inStyle
      ? "认清原话里的我是谁。转述只算听说，允许去做也可能还没做。"
      : (isFirstTurn || hasForensicRisk || phoneReply || groupChat)
        ? "可以即兴写现在。按说话人的视角分清谁做的、谁亲眼见到、谁只提议过。你可以偏心或让步，事实归属仍和原话一致。没看到的结果、别人的私下交流，留着问本人。"
        : "可自然即兴，但事实归属须与原话一致。"
    : "";
  if (phoneReply) {
    requiredFooter = `【本轮提醒】仅用纯口语短消息直接回应，勿带动作描写、旁白或演出标记。${knownFactsReminder}`;
  } else {
    const footerParts = [
      "【本轮提醒】紧扣眼前情境回应，不代用户发言或描写内心",
    ];
    if (!writableSceneOutput && !examples) {
      if (hasMemoryCheck && hasTools) {
        footerParts.push("需引用记忆先查证，勿虚构工具调用与结果");
      } else if (hasMemoryCheck) {
        footerParts.push("需引用记忆先查证");
      } else if (hasTools) {
        footerParts.push("勿虚构工具调用与结果");
      }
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
      // 现场长对话里，演员容易照着末尾的缩写漏掉闭标签，整份场记就不会生效。
      footerParts.push(`末行完整写成 ${sceneBlock()}，花括号内填本轮允许的增量` +
        (groupChat && resolvedPreset?.enabledBuiltinGroups.has("present_and_spatial")
          ? '，本人移动或拿放物品时填 upsertPresent 数组，带本人 name 和 "kind":"role"' : "") +
        "，确无变化才留空对象");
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
  if (roleplay && directCharacterReply) {
    if (guardrailsEnabled && (hasBoundaryOrRevision || frame.gap || isFirstTurn)) {
      requiredFooter += "尊重当事人当前的意愿和限制，沉默不代表同意。";
    }
    if (guardrailsEnabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
      const recent = frame.stage?.entering || input.continuity ? [] : input.decisionReplies ?? input.recentReplies ?? [];
      const evidence = decisionEvidence(userMessages.join(" "), recent
        .map(text => ({ text, phone: phoneReply })), goals, asking);
      if (evidence) draft.add("optional", "history.stance", "本人近期原话和目标记录", evidence);
      if (!frame.stage && !examples && (hasBoundaryOrRevision || activeGoals.length > 0 || isFirstTurn)) {
        requiredFooter += "先想自己在意的事，按自己的脾性拿主意，让偏好和代价落在具体言行里。";
      }
      if (!inStyle && !frame.stage?.entering && (activeGoals.length > 0 || input.laterScene || asking || input.previousProposal || frame.gap)) {
        requiredFooter += "如果先前的打算在此刻仍要紧，接着往下走；条件变了可以改主意。";
      }
      if (!authoredVoice && (hasBoundaryOrRevision || isFirstTurn)) {
        requiredFooter += "留白处可以有眼下的小偏好，勿补造往事。措辞与话量符合身份和交情。";
      }
    }
    if (antiOmniscience && (input.laterScene || asking) &&
        (!input.interval || (asking && goals.some(g => g.status === "active")))) {
      requiredFooter += "\n" + pendingProgressHint(goals, asking, true);
    }
  }
  if (roleplay && antiOmniscience && sceneReply && !examples) {
    if (!frame.sceneExpression?.speechOnly) {
      requiredFooter += resolvedPreset?.interiority === "allow_inline" ? "内心描写只限自己。" : "旁白限于人物在场能感知的外界。";
    }
    if (!inStyle && isFirstTurn) requiredFooter += "照角色的方式表达，不在正文解说性格标签。";
  }
  if (roleplay && groupChat) requiredFooter += groupTurn(frame, draft, goals);
  const reminder = filterPresetItemsByChannel(resolvedPreset?.recencyItems ?? [], channelScope)
    .map((item) => renderDialoguePresetText(item.text, input.roleContext.displayName, macroContext).trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, RECENCY_REMINDER_LIMIT);
  if (reminder) requiredFooter = `【临场提醒】\n${reminder}\n${requiredFooter}`;
  // 日常现场的文风示例之后仍能听见普通卡作者写的口吻。故事与无文风的普通卡沿用原卡正文。
  const everyday = frame.writingMode === "scene";
  const useTextVoice = everyday && roleplay && directCharacterReply && !policy.adminSeat &&
    frame.card.activeStageId === null && resolvedPreset?.writing;
  const sceneVoice = useTextVoice ? sceneVoiceFromText(projection) : frame.voice.stageVoice;
  const samples = frame.voice.voiceSamples;
  const sampleGuide = "角色原声语感（仅参考称呼、用词与断句口吻，严禁复用其中具体情节或当成已发生经历）｜";
  let speaker = "";
  if (roleplay && resolvedPreset?.writing) {
    const mode = frame.writingMode;
    if (inStyle && phoneReply) requiredFooter += "对方只要一句，就在答到的地方收住。";
    if (mode !== "short" && directCharacterReply && !groupChat && !input.storyContinue && userMessages.length) {
      speaker = [
        sceneVoice && "当前交情与说话习惯｜" + sceneVoice,
        samples && (everyday ? "角色原声语感（只借用词与节奏，不作经历）｜" : sampleGuide) + samples,
        (everyday
          ? "从" + input.roleContext.displayName + "的见闻接下去。玩家台词里的「我」是玩家，「你」看这句话对谁说。"
          : "本轮只演" + input.roleContext.displayName + "。接下来是对方的发言，原话里的「我」是对方，「你」指你扮演的人物。") +
          "分清谁在做、谁在提议、谁还没答应。",
        mode === "story"
          ? "这一轮从本人的见闻往前写。原委不明，写本人如何试探、核对或先把眼前的事办了。只写能确认的结果，别用想象中的前情、内幕或旁人反应替自己解围。"
          : !frame.guidedScene && "示例中的情节和角色卡里的假设都没在这里发生过。对方的行动只算已经明示的部分。",
      ].filter(Boolean).join("\n");
    } else if (groupChat) {
      // 普通群聊短信不携带示例原句。手机群通过 readonlyCognition 另做公开称谓过滤。
      const samples = mode === "short" ? undefined : groupVoiceSamples(frame);
      if (samples) speaker = "角色原声语感（只参考用词和断句，不照搬示例中的称呼、关系或情节）｜" + samples;
    } else if (samples) {
      speaker = sampleGuide + samples;
    }
    const playerContext = [input.room?.peerLine, input.roomPlayerLine, ...userMessages].filter(Boolean).join("\n");
    const recentContext = frame.stage?.entering ? "" : (input.recentReplies ?? []).slice(-2).join("\n");
    // 空输入续写时，上一轮自己的修辞也只能参与排序，不能独立激活技法。
    const context = groupChat && !playerContext ? recentContext : { primary: playerContext, secondary: recentContext };
    const guide = writingGuide(resolvedPreset.writing, mode, context, {
      includeSceneExample: frame.allowWritingExample,
      includeSceneHint: groupChat,
      includeTechniqueSample: frame.allowWritingExample,
    });
    if (guide) {
      const { card, extra } = resolvedPreset.writing;
      const rhythm = writingDirection(card, mode).guide || card.core;
      const compact = ["文风｜" + (rhythm || card.name).split(/(?<=[。！？\n])/u)[0]!.slice(0, 36), extra].filter(Boolean).join("\n");
      // 先让出完整示例的预算，仍装不下时再收短写法。两步都保留本角色的额外要求。
      let full = guide;
      if (frame.allowWritingExample) {
        const brief = writingGuide(resolvedPreset.writing, mode, context, {
          includeSceneExample: false,
          includeSceneHint: groupChat,
          includeTechniqueSample: false,
        })!;
        if (brief.length < full.length) {
          draft.reductions.push({ layer: "requiredFooter", blockId: "dialogue.writing", pressure: "L1", variant: "brief", full, compact: brief });
          full = brief;
        }
      }
      if (compact.length < full.length) draft.reductions.push({ layer: "requiredFooter", blockId: "dialogue.writing", pressure: "L2", variant: "compact", full, compact });
      draft.add("requiredFooter", "dialogue.writing", "本轮文风和写法", guide, 0, { reductionPolicy: "bounded" });
    }
  }
  draft.add("requiredFooter", "dialogue.reminders", "当前输出约束与临场提醒", requiredFooter);
  if (!speaker && roleplay && directCharacterReply && sceneReply && !groupChat) {
    speaker = [sceneVoice, samples && "原声只取用词与节奏，不作经历｜" + samples].filter(Boolean).join("\n");
  }
  if (speaker) {
    // 刻意放在通用文风示例之后重申人物说话分寸与原声语感（紧邻用户发言，避免通用示例压过角色声纹）；极小窗口才降级。
    draft.add("requiredFooter", "dialogue.speaker", "本轮双方的说话位置", speaker, 0, { reductionPolicy: "bounded" });
    const core = [
      sceneVoice ? "当前交情与说话习惯｜" + sceneVoice :
        frame.voice.voiceSamples && "原声只取口吻｜" + frame.voice.voiceSamples.split("／")[0],
      (everyday ? "跟随" : "只演") + input.roleContext.displayName + "，沿用当前称呼与口吻，不替对方行动。提议不等于做过。",
    ].filter(Boolean).join("\n");
    if (!groupChat && core.length < speaker.length) draft.reductions.push({
      layer: "requiredFooter", blockId: "dialogue.speaker", pressure: "L3", variant: "core",
      full: speaker, compact: core, minimumContent: core,
    });
  }
};
