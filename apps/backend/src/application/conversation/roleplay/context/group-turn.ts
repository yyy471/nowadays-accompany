import { voiceDirection, interactionHint, asksAboutOutcome, pendingProgressHint } from "../../dialogue-continuity.js";
import { decisionContext } from "../../role-decision.js";
import type { RoleplayFrame } from "../roleplay-frame.js";
import { roomSource } from "../../../../domain/prompt-budget.js";
import type { ContextDraft, ContextProvider } from "./provider.js";

/** 席位规则不依赖当棒发言人。导演建议先于接续目标、受话人和身份让出预算。 */
export const groupContext: ContextProvider = ({ input, policy }, draft) => {
  draft.add("sessionStable", "group.rules", "群聊身份与公开范围", [
    "【群聊现场】方括号标明说话人和受话人。玩家是设定中的用户，其他人各有身份，旁白只提供场景。正文省去标签和席位编号。",
    "只演自己，给同伴留下决定和行动的空间。被问到时回应自己的意思，处境要求沉默时可只用动作。",
    "依设定和亲历把握亲疏，同场不代表彼此熟识。分清转述、心声和亲见。私下经历可以影响选择，勿擅自公开私聊内容或默认旁人知情。",
    ...(policy.writableSceneOutput ? ["群聊只共享公开的时空、位置和外在表现。只更新本席，情绪、潜台词、目标、档案、关系和便签仅供本人接续。"] : []),
  ]);
  const room = input.room;
  if (!room) return;
  if (room.summary) draft.add("cycleStable", "group.summary", "本人可见的房间摘要",
    "【本人在此房间的早前亲历摘要】\n" + room.summary);
  draft.add("turnRequired", "group.cast", "本棒发言人、受话人和在场范围", room.cast.filter(Boolean));
  draft.add("turnRequired", "group.target", "按修订核对的接续目标", room.replyHint, 0,
    room.quotedTurnId ? { sourceKey: roomSource(room.quotedTurnId) } : {});
  if (room.ownAddresses) draft.add("optional", "group.recipients", "本席旧话的受话人",
    "【本人在场时说过的话】仅标出当时的受话人，不代表对方已经答应。" + room.ownAddresses, 5);
  if (room.suggestion) draft.add("optional", "group.direction", "导演本棒建议",
    "场控建议（只供参考，人物设定和亲历事实优先）：" + room.suggestion, -1);
  if (!input.taskBrief && !input.continuation) draft.add("requiredFooter", "group.address", "席位称呼与口吻", [
    "方括号里的“玩家”“用户”是发言标识，别当人名写进台词或旁白。用在场人知道的称呼，没交代就用“你”或略去。",
    "接住同伴的话，保留本人的用词、节奏和立场。让人从这次言行听出区别，别复述设定标签。",
    ...(policy.antiOmniscience ? ["从亲历和眼前细节里找理由，别给旁人补写习惯、往事或心思。"] : []),
  ]);
};

/** 保留现有群聊席位的节奏和判词，直聊不借用群聊的表演提示。 */
export function groupTurn(frame: RoleplayFrame, draft: ContextDraft, goals: Parameters<typeof decisionContext>[2]): string {
  const { input, policy, projection, card } = frame;
  const { guardrailsEnabled, resolvedPreset, antiOmniscience } = policy;
  const lines = [input.roomPlayerLine ?? ""];
  const pacing = resolvedPreset?.replyPacing ?? "auto";
  let text = "";
  if (guardrailsEnabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
    const choice = input.room?.peerLine || lines[0]!;
    const prior = frame.stage?.entering ? [] : input.decisionReplies ?? input.recentReplies ?? [];
    const decision = decisionContext(choice, prior.map(text => ({ text, phone: false })), goals, asksAboutOutcome(choice));
    if (decision) draft.add("optional", "group.choice", "当前席位的取舍", decision);
    if (!projection.sceneExamples) text += "让自己的经历与眼前得失影响决定，可以坚持、让步或另出主意。";
    if (!projection.hasAuthorStyle) {
      text += "设定留白处可以有眼下的小偏好，别补造往事。用词和话量跟着身份、熟练程度和交情走，日常无需句句提职业。";
      text += "性格可以藏在临场的小动作、迟疑或例外里。事情再来一次时，可以换个做法回应上次的得失。只用本人确实有的身体和能力。";
      if (decision) text += "对方交给你决定时自己拿主意。直接演出最舍不得放弃的一点，不把选择再推回去。";
    }
  }
  if (!resolvedPreset?.writing && card.activeStageId !== null && !projection.sceneExamples) {
    text += voiceDirection(projection.style ?? "", false, pacing === "auto");
  }
  const hint = interactionHint(lines, pacing === "auto" || pacing === "concise", antiOmniscience);
  if (hint) text += "\n" + hint;
  if (antiOmniscience && (input.laterScene || lines.some(asksAboutOutcome))) {
    text += "\n" + pendingProgressHint(goals, lines.some(asksAboutOutcome));
  }
  return text;
}
