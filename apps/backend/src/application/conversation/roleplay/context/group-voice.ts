import { segmentMessage } from "../../../../domain/message-segments.js";
import type { RoleplayFrame } from "../roleplay-frame.js";

/** 示例里的私称也可能在句中或句尾。只筛近端口吻范例，不修改作者原卡或本人的认知。 */
export function groupVoiceSamples({ projection }: Pick<RoleplayFrame, "projection">) {
  if (!projection.voiceSamples) return "";
  const restrictions = [projection.coreText, projection.clockCore, projection.stageVoice].join("\n")
    .split(/[。；\n]/u).filter(line => /私下|私信|独处|两人|无人|单独/u.test(line) && /称|叫|唤|喊|昵称/u.test(line));
  return projection.voiceSamples.split("／").filter(text => {
    const parts = text.split(/[「」，,：:！!？?。…、；;\n]/u).map(s => s.trim()).filter(s => s && s.length <= 10);
    return !restrictions.some(line => parts.some(part => line.includes(part)));
  }).join("／");
}

function expression(text: string, phone: boolean) {
  const sample = text.slice(0, 1600).trim();
  if (phone) return { speech: sample, action: "" };
  const parts = segmentMessage(sample, /[“「『"]/u.test(sample) ? "story" : "chat").filter(p => !p.otherSpeaker);
  return {
    speech: parts.filter(p => p.kind === "speech").map(p => p.text).join("\n").replace(/^[“「『"]\s*/u, ""),
    action: parts.filter(p => p.kind === "narration").map(p => p.text).join("\n"),
  };
}

/** 只比较已发表的同渠道正文。短答可能自然相同，较长的起句或连续两个分句相同才提醒。 */
function sameOpening(lines: string[]): boolean {
  const starts = lines.map(text => text.normalize("NFKC").trim().split(/[,。!?;…\n]/u, 2).map(s => s.trim()));
  const shared = (a = "", b = "", size: number) => a.length >= size && a.slice(0, size) === b.slice(0, size);
  return starts.some(([first, next], i) => starts.slice(0, i).some(([a, b]) =>
    shared(first, a, 5) || (shared(first, a, 2) && shared(next, b, 2))));
}

/** 作者口吻由阶段和渠道投影提供。这里只做可裁剪的防复读提醒，不分类性格、不回贴别人原话。 */
export function groupVoice({ input, policy, sceneExpression, stage }: RoleplayFrame): string {
  if (!policy.guardrailsEnabled || policy.resolvedPreset?.guardrailRules.antiRepetition === false) return "";
  const peers = input.room?.recentPeerReplies?.slice(-2);
  if (!peers?.length) return "";
  const own = !stage?.entering && !input.laterScene && !input.returningFromPhone && input.recentReplies?.at(-1);
  if (peers.length === 1 && !own) return "";
  const parts = [...peers, ...(own ? [own] : [])].map(line => expression(line, policy.phoneReply));
  if (sameOpening(parts.map(p => p.speech)))
    return "前几句的开头很像。按本人的语序接下去，同意也不用照着复述。";
  if (!policy.phoneReply && !sceneExpression?.speechOnly && sameOpening(parts.map(p => p.action)))
    return "刚才几个人的动作起笔相似。沿用已有站位，接着写自己这一步带来的变化。";
  return "";
}
