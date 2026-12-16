import { formatSceneStateForPrompt, isSceneLedgerEmpty } from "../../../../domain/scene-ledger.js";
import { localDateTimeLabelFromIso } from "../../../../storage/memory/evidence.js";
import { isUserSelfCorrection } from "../../conversation-history.js";
import {
  keepsReturningToTopic, phoneRelationshipHint, recentExpressionHint, recentRhythmHint, startsLaterScene,
} from "../../dialogue-continuity.js";
import { formatWindowRollingSummary } from "../../window-context-cycle.js";
import type { ContextProvider } from "./provider.js";

export const rollingSummary: ContextProvider = ({ input }, draft) => {
  draft.add("cycleStable", "history.summary", "本窗口滚动摘要", formatWindowRollingSummary(input.windowContextState ?? null));
};

export const continuity: ContextProvider = ({ input, policy, projection }, draft) => {
  const { phoneReply, resolvedPreset, groupChat } = policy;
  const { hasAuthorStyle } = projection;
  const turnRequiredLines: string[] = [];
  if ((resolvedPreset?.guardrailRules.antiRepetition ?? true)) {
    const hint = recentExpressionHint(input.recentReplies ?? [], phoneReply);
    if (hint) turnRequiredLines.push(hint);
    if (input.repeatedTopic || (groupChat && input.roomPlayerLine && keepsReturningToTopic(input.recentReplies ?? [], [input.roomPlayerLine]))) {
      turnRequiredLines.push("最近自己反复提过同一件事。对方若换了话题，就让旧事暂时搁着，别每轮都绕回去催答。对方重新提起、到了约定时间或影响眼前选择时，再接上。");
    }
    if ((resolvedPreset?.replyPacing ?? "auto") === "auto" &&
        (phoneReply ? !projection.phoneVoiceHint : !hasAuthorStyle && (input.dialogueMode !== "story" || groupChat))) {
      const rhythm = recentRhythmHint(input.recentReplies ?? [], phoneReply);
      if (rhythm) turnRequiredLines.push(rhythm);
    }
  }
  draft.add("turnRequired", "history.expression", "近期表达及话题重复", turnRequiredLines);
  if (phoneReply && input.sceneLedger?.enabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
    const hint = phoneRelationshipHint(input.sceneLedger.state, resolvedPreset?.enabledBuiltinGroups, input.roleContext.displayName);
    if (hint) draft.add("turnRequired", "scene.phone", "手机可见的关系和情绪", hint);
  }
};

export const stateAndClock: ContextProvider = ({ input, policy, localClock, settings }, draft) => {
  const { sceneClockIsStory, roleplay, directCharacterReply, phoneReply } = policy;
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
  if (sceneClockIsStory) {
    turnRequiredLines.push("当前窗口采用剧情推进时钟：以账本中的剧情时间与地点为准。");
  } else {
    turnRequiredLines.push(`当前时间：${localClock.label}`);
    if (roleplay && directCharacterReply && input.previousUserAt && Number.isFinite(Date.parse(input.previousUserAt))) {
      const previous = localDateTimeLabelFromIso(input.previousUserAt, settings.timeZone);
      if (previous.localDate !== localClock.localDate) {
        turnRequiredLines.push(`用户上一次发言的实际发送时间为 ${previous.label}。区分发送时间与讲述的事发时间，按已知间隔接续。`);
      } else if (phoneReply && !startsLaterScene(input.pendingMessages) && input.sceneLedger?.state.timeAndScene.clockMode !== "story") {
        turnRequiredLines.push(`上一条用户发言也在今天（${previous.localTime}）。按原话区分回忆和刚才的事，转为短信不会自行跨天。`);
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
    turnRequiredLines.push("最近一幕以对话中的原话和实际动作接续。没有交代的经过与结果留空，不把提议当成应允。");
  }
  const formattedScene =
    resolvedPreset !== null
      ? formatSceneStateForPrompt(scene, {
          directDialogue: policy.directCharacterReply,
          enabledBuiltinGroups: resolvedPreset.enabledBuiltinGroups,
          customItems: resolvedPreset.customSceneItems,
          captureItems: resolvedPreset.tagCaptureItems,
        })
      : formatSceneStateForPrompt(scene, { directDialogue: policy.directCharacterReply });
  // 空账本的判断专用于可写字段。用户锁定规则即使是唯一可见内容也必须保留。
  if (formattedScene.length > 0) {
    turnRequiredLines.push(
      input.sceneLedger?.incomplete ? "【当前仍可确认的现场】" : "【当前场景账本（最新一份，仅此一份）】",
      formattedScene,
    );
  }
  if (writableSceneOutput && (isSceneLedgerEmpty(scene) || !formattedScene)) {
    turnRequiredLines.push("【当前场景账本】尚未初始化。请在正文结束后输出本轮已启用字段的初始场景状态。");
  }
  draft.add("turnRequired", "scene.state", "当前启用的场景账本快照", turnRequiredLines);
};

export const stageReference: ContextProvider = ({ card, input, locked, canProposeStage, macroContext, localClock, projection }, draft) => {
  if (input.stageJustChanged) {
    draft.add("turnRequired", "stage.entry", "已核实变化后的首次承接",
      "上一轮之后，当前设定已经生效。之前的言行属于当时。现在直接行使或遵守当前权限，不重复旧考验。权限改变不会自动移动物品或替人完成交接。位置、持有者、已做的事仍从最后一幕接起，有必要就在此刻亲手做。");
    if (input.stageSources?.length) {
      draft.add("optional", "stage.sources", "本次生效所据的现场来句",
        "变化发生时的现场来句，仅回看缘由，并非其中的每句话都已证实。保留当时表态，未交代的后续从此刻接起。" +
        JSON.stringify(input.stageSources));
    }
    if (projection.entryScope) {
      draft.add("optional", "stage.scope", "新阶段首轮重申当前权限或短设定",
        "此刻谁有权决定、自己能做什么，以这段当前设定为准。\n" + projection.entryScope);
    }
  }
  if (locked) {
    draft.add("turnRequired", "stage.locked", "阶段已锁定",
      "沿用当前阶段的身份、能力和边界。此刻可以有新的感受和决定，尚未生效的阶段变化不作为既成事实。");
  } else if (canProposeStage) {
    draft.add("turnRequired", "stage.rules", "仅核对当前阶段可达条件", card.transition.reference({
      displayName: input.roleContext.displayName, userName: macroContext.userName,
      localDate: localClock.localDate, weekday: localClock.weekday, localTime: localClock.localTime,
    }));
  }
};

export const currentInput: ContextProvider = ({ input }, draft) => {
  const turnRequiredLines: string[] = [];
  if (input.pendingMessages.length > 1) {
    turnRequiredLines.push(
      `本轮共同处理的用户消息数：${input.pendingMessages.length}（已按时间顺序附在对话历史中，需一并回应）。`,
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
  const { phoneReply, sceneReply, hasOutfitTag, inlinePerf } = policy;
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
  if (hasOutfitTag) {
    turnRequiredLines.push("换衣状态以【当前在身着装】为准，仅在剧情真正更换衣柜套装时使用 [[nd:outfit=...]]。");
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
