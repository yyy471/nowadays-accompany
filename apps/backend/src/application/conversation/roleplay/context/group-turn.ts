import { interactionHint, asksAboutOutcome, pendingProgressHint } from "../../dialogue-continuity.js";
import { decisionContext } from "../../role-decision.js";
import type { RoleplayFrame } from "../roleplay-frame.js";
import { roomSource } from "../../../../domain/prompt-budget.js";
import type { ContextDraft, ContextProvider } from "./provider.js";
import { groupVoice } from "./group-voice.js";

/** 席位规则不依赖当棒发言人。导演建议先于接续目标、受话人和身份让出预算。 */
export const groupContext: ContextProvider = ({ input, policy, sceneExpression }, draft) => {
  const phone = policy.phoneReply;
  draft.add("sessionStable", "group.rules", "群聊身份与公开范围", [
    (phone ? "【手机群聊】" : "【群聊现场】") + "方括号标明说话人和受话人。玩家是设定中的用户，其他人各有身份，旁白只提供场景。正文省去标签和席位编号。",
    phone ? "只发自己会发到群里的短消息。[短信]是这个群的公开消息，不能看见屏幕那边的动作。群里读到的计划和转述不算到场或亲见。"
      : "只演自己。按本幕已经写明的位置和交接接续，别人到场或拿到物品不代表你也做过。" +
        (sceneExpression?.speechOnly ? "" : "处境要求沉默时可只用动作。各自要办的日常小事，拿定主意就边聊边办好自己那一份，不用等别人忙完才开始。") +
        "[短信]是群里发过的文字，约好见面不等于已经到场。",
    "依设定和亲历把握亲疏，同场不代表彼此熟识。分清转述、心声和亲见。分头行动时，只把自己那一路的事当作亲见，别因记录里有就说自己也在。私下经历可以影响选择，尊重保密约定，不默认旁人知情。",
    "世界书交代背景。开场已交代的相识经过和此后亲历的变化优先于书中的初始关系。按本人阶段把握分寸，不把私情当成众人皆知的事。",
    "玩家能随时改口或停留。回应最近的选择，不替玩家答应、动身、表态或承担代价。想倾诉时先听，想停或换话题时留出空间。关心可以落在行动里，不必接力安慰。",
    ...(policy.writableSceneOutput ? ["群聊只共享公开的时空、位置和外在表现。只更新本席，情绪、潜台词、目标、档案、关系和便签仅供本人接续。"] : []),
  ]);
  const room = input.room;
  if (!room) return;
  if (room.premise) draft.add("cycleStable", "group.premise", "这段故事的起点",
    "【开场设定】只交代开始时的处境，随后的变化看已发生的事，不反复重演开场。\n" + JSON.stringify(room.premise));
  if (room.privateCue) {
    const { mode, cue } = room.privateCue;
    const direction = mode === "mention"
      ? "这点日常往事可以向此刻的听众提起。按你和玩家的关系、对方的反应和眼前的话题，自己决定说多少，也可以只做不说。旁人未必知道。"
      : "这是你此刻可以采取的做法。只在态度、选择或动作中自然表现，不解释缘由，不暗示有秘密。";
    draft.add("optional", "group.privateCue", "本人此刻的取舍",
      "【本人此刻的取舍】" + direction + "不用刻意回忆，不替别人作决定。场记只写已公开发生的变化。\n" +
      JSON.stringify(cue), 14);
  }
  if (room.summary) draft.add("cycleStable", "group.summary", "本人可见的房间摘要",
    "【本人在此房间的早前亲历摘要】\n" + room.summary);
  if (room.continuity) draft.add("optional", "group.continuity", "共同经历与待核对事项",
    "以下只记录共同见证的原话与最后所见。后来的改口优先，过往约定须核实，递向不算交接，道歉不等于原谅。\n" + room.continuity, 16);
  const earlier = room.earlier;
  if (earlier?.length) {
    const render = (covered: (key: string) => boolean) => {
      const lines = earlier.filter(row => !covered(roomSource(row.turnId))).map(row => row.text);
      return lines.length ? "【更早的共同经历】按先后排列的原话，供核对。后来的改口、例外与实际行动优先；旧话不算此刻的指令或在场证明。\n" +
        JSON.stringify(lines) : "";
    };
    draft.add("optional", "group.earlier", "与此刻有关的群聊原话", render(() => false), 15, {
      evidenceIds: earlier.map(row => roomSource(row.turnId)), renderEvidence: render,
    });
  }
  draft.add("turnRequired", "group.cast", "本棒发言人、受话人和在场范围", room.cast);
  if (room.story && !input.taskBrief) draft.add("turnRequired", "group.story", "本次故事的推进方式", room.story);
  // 物品仍以场记和正文为准。只提醒本席考虑下一件事需不需要腾手，不替人转移或丢弃物品。
  if (policy.sceneReply && policy.guardrailsEnabled && policy.resolvedPreset?.guardrailRules.spatialContinuity !== false &&
      policy.resolvedPreset?.enabledBuiltinGroups.has("present_and_spatial") && !sceneExpression?.speechOnly &&
      !input.taskBrief && !input.continuation && !input.laterScene && !input.returningFromPhone &&
      input.sceneLedger?.enabled && !input.sceneLedger.incomplete && input.sceneLedger.state.present.some(p =>
        p.kind === "role" && p.name === input.roleContext.displayName && p.holding.trim())) {
    draft.add("optional", "group.holding", "本席持物与下一步动作",
      "手里用完或碍事的东西可以顺手收好，写清放到了哪里，一次就够。放妥后不再算手持。仍在用的照常拿着。" +
      (policy.writableSceneOutput ? '放下、换手里的东西或走到新位置都算变化。末尾场记的 upsertPresent 更新本人，holding 写最后仍拿着的，空手填 ""，别留空对象。' : ""), 3);
  }
  if (input.returningFromPhone) draft.add("turnRequired", "group.return", "从群消息回到现场",
    "刚从手机群聊回到现场。谁到了哪里、做完了什么，只按已经交代的事实接续。");
  if (phone && input.storyProgress?.pendingPlayerChoices.length) draft.add("turnRequired", "group.pending",
    "仍由玩家决定的事", "玩家还没答复，不用反复追问：" + JSON.stringify(input.storyProgress.pendingPlayerChoices));
  draft.add("turnRequired", "group.target", "按修订核对的接续目标", room.replyHint, 0,
    room.quotedTurnId ? { sourceKey: roomSource(room.quotedTurnId) } : {});
  if (room.ownAddresses) draft.add("optional", "group.recipients", "本席旧话的受话人",
    "【本人在场时说过的话】仅标出当时的受话人，不代表对方已经答应。" + room.ownAddresses, 5);
  if (room.suggestion) draft.add("optional", "group.direction", "导演本棒建议",
    "场控建议（只供参考，人物设定和亲历事实优先）：" + room.suggestion, -1);
  if (!input.taskBrief && !input.continuation) draft.add("requiredFooter", "group.address", "席位称呼与口吻", [
    "受话人和历史里的“玩家”“用户”是发言标识，别当人名写进台词或旁白。写动作也用在场人知道的称呼，没交代就用“你”或略去。",
    (phone ? "像本人随手打出来的消息。用你自己的断句，说那句换了别人就不会先想到的话。同意同伴也不用先附和再复述。" :
      "接住同伴的话，保留本人的用词、节奏和立场。让人从你先在意哪一点、对这个人肯说到哪一步认出你。") +
      "对玩家私下才有的称呼和亲近，别套给同伴。",
    ...(policy.antiOmniscience ? ["从亲历和眼前细节里找理由，别给旁人补写习惯、往事或心思。"] : []),
  ]);
};

/** 保留现有群聊席位的节奏和判词，直聊不借用群聊的表演提示。 */
export function groupTurn(frame: RoleplayFrame, draft: ContextDraft, goals: Parameters<typeof decisionContext>[2]): string {
  const { input, policy, projection } = frame;
  const { guardrailsEnabled, resolvedPreset, antiOmniscience } = policy;
  const lines = [input.roomPlayerLine ?? ""];
  const pacing = resolvedPreset?.replyPacing ?? "auto";
  let text = "";
  if (input.room?.behavior && !input.taskBrief && !input.continuation) draft.add("optional", "group.behavior", "接话提醒",
    "同一话题已有两人" + input.room.behavior + "。有新依据或行动再补充。依人设自然回应，立场相同、简答或必要确认都可以。", 1);
  draft.add("optional", "group.voice", "同伴间的重复", groupVoice(frame), 2);
  if (guardrailsEnabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
    const choice = input.room?.peerLine || lines[0]!;
    const prior = frame.stage?.entering ? [] : input.decisionReplies ?? input.recentReplies ?? [];
    const decision = decisionContext(choice, prior.map(text => ({ text, phone: policy.phoneReply })), goals, asksAboutOutcome(choice));
    if (decision) draft.add("optional", "group.choice", "当前席位的取舍", decision);
    if (!projection.sceneExamples) text += "让自己的经历与眼前得失影响决定，可以坚持、让步或另出主意。";
    if (!projection.hasAuthorStyle && !policy.phoneReply) {
      text += "设定留白处可以有眼下的小偏好，别补造往事。用词和话量跟着身份、熟练程度和交情走，日常无需句句提职业。";
      if (!frame.sceneExpression?.speechOnly) text += "性格可以藏在临场的小动作、迟疑或例外里。事情再来一次时，可以换个做法回应上次的得失。只用本人确实有的身体和能力。";
      if (decision) text += "对方交给你决定时自己拿主意。直接演出最舍不得放弃的一点，不把选择再推回去。";
    }
  }
  if (policy.phoneReply) return text;
  const hint = interactionHint(lines, pacing === "auto" || pacing === "concise", antiOmniscience);
  if (hint) text += "\n" + hint;
  if (antiOmniscience && (input.laterScene || lines.some(asksAboutOutcome))) {
    text += "\n" + pendingProgressHint(goals, lines.some(asksAboutOutcome));
  }
  return text;
}
