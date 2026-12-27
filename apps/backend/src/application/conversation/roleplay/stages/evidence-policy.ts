import { classifyDialogueFact } from "../../../../domain/dialogue-fact-classifier.js";
import type { ExperienceReference } from "../../../../domain/experience-reference.js";
import { directAudience, experiencePermission } from "../../../../domain/experience-visibility.js";
import type { RoomTurn } from "../../../../domain/room-turn.js";
import type { StageCardItem } from "../../../../domain/stage-card.js";
import type { MainStageScope, RoomStagePolicyState, StageEvidenceScope } from "../../../../domain/stage-evidence-scope.js";
import { requiresRoomAccumulation } from "../../../../domain/stage-evidence-contract.js";
import { roomNeedsReply, stageRuleScope, type StageEvidenceRule } from "./evidence.js";
import { sentenceBoundary } from "./evidence-revisions.js";
import { usableStageQuote } from "./evidence-source.js";

export interface RoomStageSource {
  turn: RoomTurn;
  ref: ExperienceReference;
}

/** 编号沿用整组原始出边的序号，不能在筛选后重排，也不能从席位的目标反推。 */
export function stageRules(scope: StageEvidenceScope, stage: StageCardItem, stages: readonly StageCardItem[]): StageEvidenceRule[] {
  if (scope.currentStageId !== stage.stageId || !scope.stageEntryId || !scope.roleId) return [];
  if (scope.target === "room" ? !scope.roomId || scope.seatRoleId !== scope.roleId : !scope.windowId) return [];
  return stage.transitions.flatMap((rule, index) => {
    const target = stages.find(s => s.stageId === rule.toStageId);
    return target ? [{ ...rule, ruleId: "rule-" + (index + 1), targetTitle: target.title, ...(target.order < stage.order ? { backEdge: true } : {}) }] : [];
  });
}

export function sameMainEntry(frozen: MainStageScope, live: MainStageScope) {
  return frozen.target === "main" && live.target === "main" && frozen.roleId === live.roleId &&
    frozen.roomId === live.roomId && frozen.windowId === live.windowId &&
    frozen.cardRevision === live.cardRevision && frozen.stageEntryId === live.stageEntryId &&
    frozen.currentStageId === live.currentStageId && frozen.ledgerVersion === live.ledgerVersion &&
    frozen.evidenceVersion === live.evidenceVersion;
}

const exclusive = /(?<!非|不)独处|单独|二人世界|只有(?:他们|她们|我们|彼此|两|二)|私下|没有(?:其他人|旁人|第三人)|无人(?:在场|旁观)|\b(?:alone|in private|just the two)\b/iu;
const publicEvent = /当众|公开场合|众人面前|非独处|(?<!没有|无)(?:旁人|第三人|其他人)在场|\bin public\b/iu;
const physical = /当面|面对面|亲手|同处|在场|到场|独处|见面|拥抱|牵手|亲吻|肢体接触|\b(?:in person|face to face)\b/iu;
const appointment = /(?:约好|约定|商定|敲定|确认|同意|答应|邀请|提出|安排|相约)[^，,。；;！？\n]{0,16}?见面(?:时间|地点|邀请|计划)?/gu;
const indirect = /转述|转告|代为|替.{1,8}(?:说|表白|传话)|据说|听说|他(?:对你)?说|她(?:对你)?说|导演(?:说|建议)|旁白|开玩笑|当我没说|不算数|撤回|反悔|作废/u;

function settingMatches(rule: StageEvidenceRule, turn: RoomTurn, id: string) {
  // 手机发来的文字不能证明当面接触；上次见面的配角也不属于这次群消息的受众。
  if (turn.channel === "phone" && physical.test(rule.trigger.replace(appointment, ""))) return false;
  const third = turn.witnesses.some(other => other !== id) || turn.before?.present.some(other => other !== id) ||
    (turn.channel !== "phone" && !!turn.before?.ledger?.positions.some(p => p.kind === "npc"));
  if (third && (exclusive.test(rule.trigger) || publicEvent.test(rule.exclude ?? ""))) return false;
  if (!third && (publicEvent.test(rule.trigger) || exclusive.test(rule.exclude ?? ""))) return false;
  return true;
}

/** 席位可跨棒取证。只认原棒次的身份与受话人，不能按今天的名单推测当时的对象。 */
export function permitsSeatEvidence(rule: StageEvidenceRule, turn: RoomTurn, id: string,
    span: { start: number; end: number }) {
  if (!settingMatches(rule, turn, id)) return false;
  const recipients = turn.addressedTo ?? [];
  if (turn.kind === "role") return turn.speakerRoleId === id &&
    (!stageRuleScope(rule, [rule]).involvesUser || !recipients.length || recipients.includes("player"));
  if (turn.kind !== "user" || turn.trigger !== "user" || turn.speakerRoleId || (recipients.length && !recipients.includes(id))) return false;
  // 模型可能只截取动作，省去同句中的实际对象。回到所引的完整句子，其他句仍可分别与不同人互动。
  let offset = 0;
  const action = turn.content.split(sentenceBoundary).filter(sentence => {
    const start = offset;
    offset += sentence.length;
    return start < span.end && offset > span.start;
  }).join("").normalize("NFKC").toLowerCase();
  const mentioned = (turn.before?.cast ?? []).filter(member => member.name &&
    action.includes(member.name.normalize("NFKC").toLowerCase()));
  if (mentioned.some(member => member.roleId !== id)) return false;
  return turn.witnesses.length === 1 || recipients.length === 1 ||
    mentioned.some(member => member.roleId === id) || !stageRuleScope(rule, [rule]).interactive;
}

function playerStatement(turn: RoomTurn, roleId: string) {
  const name = turn.before?.cast?.find(s => s.roleId === roleId)?.name;
  const quote = turn.content.trim().replace(/^[“「『"]([^”」』"]+)[”」』"]$/u, "$1");
  const addressed = quote.replace(/^[@＠]/u, "");
  if (!name || !addressed.startsWith(name)) return quote;
  const rest = addressed.slice(name.length);
  return /^[，,：:\s]/u.test(rest) ? rest.replace(/^[，,：:\s]+/u, "") : quote;
}

function participants(source: RoomStageSource, scope: MainStageScope) {
  const { turn, ref } = source;
  if (!turn.sealed || turn.status !== "completed" || turn.deleted || !turn.content.trim() ||
      ref.status !== "completed" || ref.sourceId !== turn.turnId || ref.sourceRevision !== turn.revision ||
      ref.scope.kind !== "room" || ref.scope.roomId !== scope.roomId || ref.scope.revision !== turn.revision ||
      (ref.scope.channel && ref.scope.channel !== (turn.channel ?? "scene"))) return false;
  const id = scope.roleId;
  if (!turn.witnesses.includes(id) || !turn.before?.present.includes(id) || !ref.witnessIds.includes("player") ||
      !experiencePermission(ref, directAudience(id, scope.windowId, "scene")).mayUsePrivately) return false;
  const recipients = turn.addressedTo ?? [];
  if (recipients.length !== ref.recipientIds.length || recipients.some(v => !ref.recipientIds.includes(v))) return false;
  if (turn.kind === "role") return turn.speakerRoleId === id && ref.actorId === id &&
    recipients.length === 1 && recipients[0] === "player";
  if (turn.kind !== "user" || turn.trigger !== "user" || turn.speakerRoleId !== null || ref.actorId !== "player") return false;
  // 点名决定受话人，正文还须排除谈及另一个对象、同名歧义和转述。无人点名时仅可在双人现场消歧。
  const cast = turn.before.cast ?? [];
  const self = cast.find(s => s.roleId === id);
  const text = turn.content.normalize("NFKC").toLowerCase();
  if (!self || cast.some(s => s.roleId !== id && s.name && text.includes(s.name.normalize("NFKC").toLowerCase()))) return false;
  if (recipients.length ? recipients.length !== 1 || recipients[0] !== id : turn.before.present.length !== 1) return false;
  const directed = text.replaceAll(self.name.normalize("NFKC").toLowerCase(), "你");
  if (indirect.test(text) || /(?:向|对|给|喜欢|爱上|照顾|拥抱)(?:他|她|别人|其他人|旁人)|(?:^|[,。!\s])(?:他|她|别人|有人|旁人)(?!们?的)/u.test(directed)) return false;
  // 点名后叙述第三人的行为，或向未入座的人表态，也不能以收件人代替实际对象。
  if (/(?:向|对)(?!你)[\p{L}]{1,12}(?:告白|表白|求婚|道歉|求爱)|(?:^|[,。!\s])(?!我|向|对|当面|当场|亲自|刚刚)[\p{L}]{1,10}(?:向|对)你(?:告白|表白|求婚|道歉|求爱)/u.test(directed)) return false;
  const quote = playerStatement(turn, id);
  const statement = classifyDialogueFact({ quote,
    speaker: "user", channel: turn.channel ?? "scene", form: "input" }, false);
  // “我喜欢你，愿意和我交往吗？”前半句是表态。分句、假设与排除条件仍由共用证据校验核对。
  if (statement.statement === "question" && !/^[^，,？?]+[，,]/u.test(quote)) return false;
  return !["report", "relayed", "hearsay", "hypothesis", "intention", "revision"].includes(statement.statement) &&
    statement.commitment !== "conditional";
}

/** 需要明确应允或拒绝的双向条件，只有被点名角色本人的已封存答复能证明其立场。 */
function hasRequiredReply(reply: RoomTurn, trigger: string) {
  const stance = /(?:角色|\{\{char\}\}).{0,12}?(拒绝|接受|同意|答应)/iu.exec(trigger)?.[1];
  if (!stance) return true;
  return reply.segments.some(part => {
    if (part.otherSpeaker || part.kind === "narration") return false;
    const quote = part.text.trim().replace(/^[“「『"]([^”」』"]+)[”」』"]$/u, "$1");
    const fact = classifyDialogueFact({ quote, speaker: "assistant", channel: reply.channel ?? "scene", form: "speech" }, true);
    return stance === "拒绝" ? fact.commitment === "declined" :
      fact.commitment === "accepted" || /^我接受(?:你|你的表白|你的告白)?[。！!]?$/u.test(quote);
  });
}

export interface RoomStageProof {
  frozen: MainStageScope;
  current: MainStageScope;
  policy: RoomStagePolicyState;
  sources: RoomStageSource[];
  rules: StageEvidenceRule[];
  ruleId: string;
  proposedStageId: string;
  locked: boolean;
  consumed: boolean;
  corrections: Iterable<RoomTurn>;
  verified?: boolean;
  confirmed?: boolean;
}

/** DL-269 同一判定用于送审、异步回包和人工确认。任何允许提交的结果都须在写事务内重新取得。 */
export function evaluateRoomStage(input: RoomStageProof): "stale" | "verify" | "review_required" | "accumulation_unsupported" | "apply" {
  const { frozen, current, policy, sources, rules, corrections } = input;
  if (frozen.policy === "isolated" || policy.policy === "isolated" || policy.revision !== current.policyRevision ||
      frozen.policyRevision !== policy.revision || current.policy !== policy.policy || !sameMainEntry(frozen, current) ||
      input.locked || input.consumed) return "stale";
  const rule = rules.find(r => r.ruleId === input.ruleId && r.toStageId === input.proposedStageId);
  const player = sources[0]?.turn;
  if (!rule || !player || player.kind !== "user" || sources.length > 2 ||
      !sources.every(s => participants(s, frozen))) return "stale";
  const reply = sources[1]?.turn;
  if (reply && (reply.kind !== "role" || reply.replyToTurnId !== player.turnId ||
      reply.replyToRevision !== player.revision || reply.seq <= player.seq)) return "stale";
  const paired = roomNeedsReply(rule);
  if (paired !== !!reply || (reply && !hasRequiredReply(reply, rule.trigger))) return "stale";
  if (!sources.every(s => settingMatches(rule, s.turn, frozen.roleId))) return "stale";
  const branch = stageRuleScope(rule, rules);
  for (const t of corrections) {
    if (t.seq <= player.seq || t.kind !== "user" || t.deleted || !t.witnesses.includes(frozen.roleId)) continue;
    if (/改口|改主意|更正|不喜欢|弄错|误会|说错|不愿意|收回|取消|开玩笑|只是玩笑|当我没说|不算数|撤回|反悔|作废/u.test(t.content) ||
        (branch.mentions(t.content) && /不是|没有|不曾|并非|排练|假装/u.test(t.content)) ||
        branch.differentBranch(t.content)) return "stale";
  }
  // 这里只判断送审资格。主线的引文、条件和计数由结构化复核统一校验。
  const statement = playerStatement(player, frozen.roleId);
  if (!usableStageQuote({
    message_id: player.turnId, sequence: player.seq, sender: "user", content: statement,
    channel: player.channel ?? "scene", round_key: player.turnId, created_at: player.createdAt,
  }, { start: 0, end: statement.length }, branch)) return "stale";
  if (requiresRoomAccumulation(rule)) return "accumulation_unsupported";
  if (!input.verified) return "verify";
  return input.confirmed || (frozen.policy === "allow_main_auto_apply" && policy.policy === "allow_main_auto_apply")
    ? "apply" : "review_required";
}
