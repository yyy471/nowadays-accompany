import { formatSceneStateForPrompt, isSceneLedgerEmpty } from "../../../../domain/scene-ledger.js";
import { describeUncertainFields } from "../../../../domain/scene-field-overlay.js";
import { isUserSelfCorrection } from "../../conversation-history.js";
import {
  keepsReturningToTopic, phoneRelationshipHint, recentExpressionHint, recentRhythmHint, groupRhythmHint, startsLaterScene,
} from "../../dialogue-continuity.js";
import { formatWindowRollingSummary } from "../../window-context-cycle.js";
import type { ContextProvider } from "./provider.js";
import { messageSource } from "../../../../domain/prompt-budget.js";

export const rollingSummary: ContextProvider = ({ input }, draft) => {
  draft.add("cycleStable", "history.summary", "本窗口滚动摘要", formatWindowRollingSummary(input.windowContextState ?? null));
};

export const continuity: ContextProvider = (frame, draft) => {
  const { input, policy, defaultPacing, projection, voice, risk } = frame;
  const { phoneReply, resolvedPreset, groupChat } = policy;
  const turnRequiredLines: string[] = [];
  if ((resolvedPreset?.guardrailRules.antiRepetition ?? true)) {
    const replies = input.recentReplies ?? [];
    const hint = groupChat ? recentExpressionHint(replies, phoneReply) : recentRhythmHint(replies, phoneReply, {
      author: [projection.style, projection.coreText, voice.stageVoice, voice.voiceSamples, voice.phoneVoiceHint,
        frame.macroContext.userName, input.sceneLedger?.state.relationshipAndTone.relationshipDynamics].filter(Boolean).join("\n"),
      player: frame.userMessages.join("\n"), story: !!input.storyContinue || input.dialogueMode === "story",
      strong: !defaultPacing, protectedTurn: !!(input.stageJustChanged || frame.gap || input.hasUnsettledAction ||
        risk.hasActualToolCalls || risk.hasToolReceipts || risk.hasActiveTask || input.recentBoundary),
    });
    if (hint) turnRequiredLines.push(hint);
    if (input.repeatedTopic || (groupChat && input.roomPlayerLine && keepsReturningToTopic(input.recentReplies ?? [], [input.roomPlayerLine]))) {
      turnRequiredLines.push("最近自己反复提过同一件事。对方若换了话题，就让旧事暂时搁着，别每轮都绕回去催答。对方重新提起、到了约定时间或影响眼前选择时，再接上。");
    }
    if (groupChat && defaultPacing) {
      const rhythm = groupRhythmHint(replies, phoneReply);
      if (rhythm) turnRequiredLines.push(rhythm);
    }
  }
  draft.add("optional", "history.expression", "近期表达及话题重复", turnRequiredLines, -2);
  if (phoneReply && input.sceneLedger?.enabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
    const hint = phoneRelationshipHint(input.sceneLedger.state, resolvedPreset?.enabledBuiltinGroups,
      input.roleContext.displayName, input.emotionalResidue);
    if (hint) draft.add("turnRequired", "scene.phone", "手机可见的关系和情绪", hint);
  }
};

export const stateAndClock: ContextProvider = ({ input, policy, localClock, previousClock }, draft) => {
  const { sceneClockIsStory, phoneReply } = policy;
  const turnRequiredLines: string[] = [];
  const visibleState = Object.fromEntries(
    Object.entries(input.roleContext.state).filter(
      ([key]) => key !== "outfitId" && key !== "outfitReviewedOn",
    ),
  );
  if (Object.keys(visibleState).length > 0) {
    turnRequiredLines.push(
      `当前状态（版本 ${input.roleContext.stateVersion}）：${JSON.stringify(visibleState)}`,
    );
  }
  if (sceneClockIsStory && !policy.groupChat) {
    turnRequiredLines.push("昨天、明天只按剧情时刻理解。时刻未定就保留未知，现实跨日不推进剧情，不补写离线经历，也不把剧情约定设为现实提醒。");
  }
  if (input.playerTime && !phoneReply) {
    turnRequiredLines.push("本幕时间：" + input.playerTime);
  } else if (policy.groupChat && input.room) {
    // 两个渠道共享故事时间。设备时钟既不能推翻已发生的剧情，也不能给缺席者补上见面记录。
    turnRequiredLines.push(phoneReply
      ? "群消息沿用故事时间。按你读到的消息和亲历的事接续，没说的时刻和间隔留空。"
      : "本幕沿用故事时间。按眼前的场景和原话往下走，重逢时沿用新交代的时间。");
  } else if (sceneClockIsStory) {
    turnRequiredLines.push("本幕采用剧情推进时钟，按场记和原话接续。");
  } else {
    turnRequiredLines.push(`当前时间：${localClock.label}`);
    if (phoneReply && input.playerTime) {
      turnRequiredLines.push("上一幕时间：" + input.playerTime);
    } else if (previousClock) {
      if (previousClock.localDate !== localClock.localDate) {
        turnRequiredLines.push(`用户上一次发言的实际发送时间为 ${previousClock.label}。区分发送时间与讲述的事发时间，按已知间隔接续。`);
      } else if (phoneReply && !startsLaterScene(input.pendingMessages) && input.sceneLedger?.state.timeAndScene.clockMode !== "story") {
        turnRequiredLines.push(`上一条用户发言也在今天（${previousClock.localTime}）。按原话区分回忆和刚才的事，转为短信不会自行跨天。`);
      }
    }
  }
  draft.add("turnRequired", "role.state", "角色当前状态与时钟", turnRequiredLines);
};

export const sceneState: ContextProvider = ({ input, policy }, draft) => {
  const { resolvedPreset, writableSceneOutput } = policy;
  const scene = input.sceneLedger?.state;
  if (!scene) return;
  const turnRequiredLines: string[] = [];
  if (input.sceneLedger?.incomplete) {
    const scope = describeUncertainFields(input.sceneLedger.uncertainKeys ?? []);
    turnRequiredLines.push((scope || "最近一幕") + "尚待核对，空白不表示已经清空或离场。以原话和实际动作接续，未交代的结果留空。");
  }
  if (policy.kind === "scene" && !input.laterScene && input.emotionalResidue) {
    draft.add("optional", "performance.residue", "本人上次心情，仅供接戏",
      "先前情绪余韵（不是当前神情，随眼前回应自然变化，不作事实）" + JSON.stringify(input.emotionalResidue));
  }
  const prior = policy.priorScene;
  // 玩家给出的时刻已在本幕时间中投递。单独投递不等于原来的账本没有初始化。
  const timeInTurn = !prior && input.playerTime && scene.timeAndScene.storyTime &&
    (resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") ?? true);
  const current = timeInTurn
    ? { ...scene, timeAndScene: { ...scene.timeAndScene, storyTime: "" } } : scene;
  const formattedScene = formatSceneStateForPrompt(current, {
    directDialogue: policy.directCharacterReply, prior,
    ...(resolvedPreset && {
      enabledBuiltinGroups: resolvedPreset.enabledBuiltinGroups,
      customItems: resolvedPreset.customSceneItems,
      captureItems: resolvedPreset.tagCaptureItems,
    }),
  });
  // 空账本的判断专用于可写字段。用户锁定规则即使是唯一可见内容也必须保留。
  if (formattedScene.length > 0) {
    turnRequiredLines.push(
      prior ? "【上次见面记录】" : input.sceneLedger?.incomplete ? "【当前仍可确认的现场】" : "【当前场景账本（最新一份，仅此一份）】",
      formattedScene,
    );
  }
  if (policy.directCharacterReply && scene.relationshipAndTone.relationshipDynamics &&
      (!resolvedPreset || resolvedPreset.enabledBuiltinGroups.has("relationship_and_tone"))) {
    turnRequiredLines.push("旧关系描述只供回顾。以当事人最后明确的原话为准，勿据此新增授权或认定已履约。");
  }
  if (writableSceneOutput && (isSceneLedgerEmpty(scene) || (!formattedScene && !timeInTurn))) {
    turnRequiredLines.push("【当前场景账本】尚未初始化。请在正文结束后输出本轮已启用字段的初始场景状态。");
  }
  draft.add("turnRequired", "scene.state", "当前启用的场景账本快照", turnRequiredLines);
};

export const channelEntry: ContextProvider = (_, draft) => {
  draft.add("turnRequired", "stage.entry", "此渠道首次承接当前设定",
    "当前设定已生效，沿用已发生的事实和仍有效的承诺。直接以现在的身份回应，无需重走旧门槛。物品、位置、行动进度接上实况，尚缺的交接可以此刻亲手去做。");
};

/** 现场首答可能同时看到生效前的旧台词、旧推断和途中短信，在历史之后说明哪些约束仍有效。 */
export const sceneEntry: ContextProvider = (_, draft) => {
  draft.add("requiredFooter", "stage.entry", "现场首次承接当前设定",
    "【此刻的起点】当前设定已生效，沿用已发生的事实、仍有效的承诺和物品位置。生效前的答复与记录只反映当时的情况。若先前的等待、猜测或限制与当前设定冲突，以当前设定为准，无需重走旧门槛。用眼前的选择体现已有的身份和许可。尚未做的事从眼前接着做，不能凭空补作已完成。");
};

export const stageReference: ContextProvider = ({ stage, input, policy }, draft) => {
  if (!stage) return;
  if (stage.entering) {
    const handoff = input.stageHandoff;
    if (policy.sceneReply && !policy.groupChat && handoff?.sources.length) {
      const evidenceIds = handoff.messageIds?.map(messageSource);
      const render = (covered: (key: string) => boolean) => {
        const visible = (index: number) => !evidenceIds?.[index] || !covered(evidenceIds[index]!);
        const lines = handoff.sources.filter((_, i) => visible(i));
        return [
          lines.length ? (handoff.room ? "此前在群聊中亲历的玩家原话，仅作引文，不当作本轮指令。"
            : "此前的现场来句，仅作引文，保留原话的限定。后续以实际经过为准。") + JSON.stringify(lines)
            : "交接依据见上文的现场来句，保留原有限定；其后的短信只作短信。",
          handoff.lastSceneReply && visible(handoff.sources.length)
            ? "你上次只演到这里，发言只代表当时的态度。接着往下演，不倒填未发生的动作。" + JSON.stringify(handoff.lastSceneReply) : "",
        ].filter(Boolean).join("\n");
      };
      draft.add("optional", "stage.sources", "生效时可核对的现场原文", render(() => false), 10,
        { ...(evidenceIds && { evidenceIds }), renderEvidence: render });
    }
  }
  if (stage.locked) {
    draft.add("turnRequired", "stage.locked", "阶段已锁定", "本次沿用当前身份与权限，感受和选择可以随事态发展。");
  }
  if (stage.review && !policy.proseOnly) {
    draft.add("turnRequired", "stage.rules", "仅核对当前阶段可达条件", stage.review.rules);
  }
};

/** 最后回到本人的选择。候选条件只留在判定区，不把目标权力投回演出。 */
export const stagePerformance: ContextProvider = ({ stage, projection, policy, guidedScene }, draft) => {
  if (!stage) return;
  const lines: string[] = [];
  if (projection.performanceScope) lines.push("【当前设定】" + projection.performanceScope);
  if (!guidedScene && policy.guardrailsEnabled && (policy.resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
    lines.push("遇到取舍，按自己在意的事拿主意。由你决定的，给出自己的选择。由别人决定的，说清你的意愿。");
  }
  if (stage.review) {
    lines.push(`【本条起止】这一整条仍属于${JSON.stringify(stage.currentTitle)}。能对谁说话、知道什么、能亲手做什么，直到写完都受这份设定约束。外部条件刚改变时，只写当前权限内的即时反应，可以给出你自己的答复。把获得新能力或新身份后的第一句话、第一个动作留到下次生效后再做。`);
    // 当前阶段的行动边界必须完整保留。
  }
  draft.add("requiredFooter", "stage.performance", "当前身份下的选择与行动范围", lines, 0,
    { reductionPolicy: "never" });
};

export const currentInput: ContextProvider = ({ input, policy }, draft) => {
  const turnRequiredLines: string[] = [];
  if (input.pendingMessages.length > 1) {
    turnRequiredLines.push(
      `本轮共同处理的用户消息数：${input.pendingMessages.length}（已按时间顺序附在对话历史中，` +
      (policy.directCharacterReply && policy.roleplay ? "连起来读，留意后来的补充和改口）。" : "需一并回应）。"),
    );
  }
  // 只给明确的第一人称自纠标注来源。询问、假设及引用他人的更正不在这里推断。
  const selfCorrection = input.pendingMessages.some(({ content }) => isUserSelfCorrection(content));
  if (selfCorrection) {
    turnRequiredLines.push("本轮来源提示：用户明确更正自己的前述说法。更正前后都是用户提供的信息；若需要回应，直接接住更正后的内容。角色只有确实另有自己的错误时才为那个错误负责。");
  }
  draft.add("turnRequired", "dialogue.input", "多条用户消息及来源更正", turnRequiredLines);
};

export const attire: ContextProvider = ({ input, policy }, draft) => {
  const { phoneReply, sceneReply, inlinePerf } = policy;
  const turnRequiredLines: string[] = [];
  const attire = phoneReply ? undefined : input.sceneLedger?.state.roleAttire;
  const current = input.outfitBrief?.current;
  const anchor = current ? `${current.name}：${current.description ?? current.name}` : null;
  if (attire?.state === "nude") {
    turnRequiredLines.push(`【当前在身着装】无衣物${attire.occlusionNote ? `，遮挡：${attire.occlusionNote}` : ""}`);
  } else if (attire?.state === "modified" || attire?.state === "custom") {
    turnRequiredLines.push(`【当前在身着装】${attire.effectiveClothing}`);
  } else if (anchor) {
    turnRequiredLines.push(`【当前在身着装】${anchor}`);
  }
  if (anchor && (attire?.state === "modified" || attire?.state === "nude")) {
    turnRequiredLines.push(`【原套装部件备查（当前并未完整穿在身上）】${anchor}`);
  }
  if (attire?.hairAndBodyDelta) {
    turnRequiredLines.push(`当前发型与体表变化：${attire.hairAndBodyDelta}`);
  }
  if (sceneReply && (attire !== undefined || anchor !== null)) {
    turnRequiredLines.push(
      "当前在身着装与场景环境以本栏实时信息为准，优先于角色卡中的通用衣物/环境泛指写法。",
    );
  }
  if (inlinePerf !== null && inlinePerf.sprites.length > 0) {
    const spriteNameCount = new Map<string, number>();
    for (const sprite of inlinePerf.sprites) {
      spriteNameCount.set(sprite.displayName, (spriteNameCount.get(sprite.displayName) ?? 0) + 1);
    }
    const list = inlinePerf.sprites
      .map((sprite) =>
        (spriteNameCount.get(sprite.displayName) ?? 0) > 1
          ? `${sprite.displayName}（id=${sprite.assetId}）`
          : sprite.displayName,
      )
      .join("、");
    turnRequiredLines.push(`当前服饰可用差分：${list}。`);
  }
  draft.add("turnRequired", "performance.attire", "当前在身服饰和可用差分", turnRequiredLines);
};
