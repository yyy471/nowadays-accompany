import { voiceDirection, interactionHint, asksAboutOutcome, pendingProgressHint } from "../../dialogue-continuity.js";
import { decisionContext } from "../../role-decision.js";
import type { RoleplayFrame } from "../roleplay-frame.js";
import type { ContextDraft } from "./provider.js";

/** 保留现有群聊席位的节奏和判词，直聊不借用群聊的表演提示。 */
export function groupTurn(frame: RoleplayFrame, draft: ContextDraft, goals: Parameters<typeof decisionContext>[2]): string {
  const { input, policy, projection, card } = frame;
  const { guardrailsEnabled, resolvedPreset, antiOmniscience } = policy;
  const lines = [input.roomPlayerLine ?? ""];
  const pacing = resolvedPreset?.replyPacing ?? "auto";
  let text = "";
  if (guardrailsEnabled && (resolvedPreset?.guardrailRules.emotionalDrive ?? true)) {
    const decision = decisionContext(lines[0]!, (input.decisionReplies ?? input.recentReplies ?? [])
      .map(text => ({ text, phone: false })), goals, lines.some(asksAboutOutcome));
    if (decision) draft.add("optional", "group.choice", "当前席位的取舍", decision);
    text += "先接住眼前的事。让自己在意的事、已有经历和眼前的得失影响决定，可以坚持、让步或另出主意。";
    if (!projection.hasAuthorStyle) {
      text += "设定留白处可以有眼下的小偏好，别补造往事。用词和话量跟着身份、熟练程度和交情走，日常无需句句提职业。";
      text += "性格可以藏在临场的小动作、迟疑或例外里。事情再来一次时，可以换个做法回应上次的得失。只用本人确实有的身体和能力。";
      if (decision) text += "对方交给你决定时自己拿主意。直接演出最舍不得放弃的一点，不把选择再推回去。";
    }
  }
  if (card.activeStageId !== null) text += voiceDirection(projection.style ?? "", false, pacing === "auto");
  if (pacing === "auto" && !projection.hasAuthorStyle) {
    text += "留给旁人接话的空隙。先说本人最关心的一个条件或决定，除非对方要求展开，别独自把整场谈完。";
  }
  const hint = interactionHint(lines, pacing === "auto" || pacing === "concise", antiOmniscience);
  if (hint) text += "\n" + hint;
  if (antiOmniscience && (input.laterScene || lines.some(asksAboutOutcome))) {
    text += "\n" + pendingProgressHint(goals, lines.some(asksAboutOutcome));
  }
  return text;
}
