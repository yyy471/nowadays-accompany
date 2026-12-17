import { classifyDialogueFact } from "../../../../domain/dialogue-fact-classifier.js";
import type { ExperienceReference } from "../../../../domain/experience-reference.js";
import { directAudience, experiencePermission } from "../../../../domain/experience-visibility.js";
import type { RoomTurn } from "../../../../domain/room-turn.js";
import type { StageCardItem } from "../../../../domain/stage-card.js";
import type { MainStageScope, RoomStagePolicyState, StageEvidenceScope } from "../../../../domain/stage-evidence-scope.js";
import { stageRuleScope, type StageEvidenceRule } from "./evidence.js";
import { supportsStageTransition } from "./verification.js";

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
    return target ? [{ ...rule, ruleId: "rule-" + (index + 1), targetTitle: target.title }] : [];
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
const indirect = /转述|转告|代为|替.{1,8}(?:说|表白|传话)|据说|听说|他(?:对你)?说|她(?:对你)?说|导演(?:说|建议)|旁白|开玩笑|当我没说|不算数|撤回|反悔|作废/u;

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
      ref.scope.kind !== "room" || ref.scope.roomId !== scope.roomId || ref.scope.revision !== turn.revision) return false;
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
    speaker: "user", channel: "scene", form: "input" }, false);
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
    const fact = classifyDialogueFact({ quote, speaker: "assistant", channel: "scene", form: "speech" }, true);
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
export function evaluateRoomStage(input: RoomStageProof): "stale" | "verify" | "review_required" | "apply" {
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
  const paired = /双方|彼此|互相|相互|(?:角色|\{\{char\}\}).{0,12}(?:接受|同意|答应|回应|拒绝|确认|(?:向|对|给)(?:玩家|用户|\{\{user\}\}))|\b(?:both|mutual)\b/iu.test(rule.trigger);
  if (paired !== !!reply || (reply && !hasRequiredReply(reply, rule.trigger))) return "stale";
  const third = (turn: RoomTurn) => turn.witnesses.some(id => id !== frozen.roleId) ||
    turn.before!.present.some(id => id !== frozen.roleId) ||
    !!turn.before!.ledger?.positions.some(p => p.kind === "npc");
  if ((exclusive.test(rule.trigger) || publicEvent.test(rule.exclude ?? "")) && sources.some(s => third(s.turn))) return "stale";
  if ((publicEvent.test(rule.trigger) || exclusive.test(rule.exclude ?? "")) && sources.some(s => !third(s.turn))) return "stale";
  const branch = stageRuleScope(rule, rules);
  for (const t of corrections) {
    if (t.seq <= player.seq || t.kind !== "user" || t.deleted || !t.witnesses.includes(frozen.roleId)) continue;
    if (/改口|改主意|更正|不喜欢|弄错|误会|说错|不愿意|收回|取消|开玩笑|只是玩笑|当我没说|不算数|撤回|反悔|作废/u.test(t.content) ||
        (branch.mentions(t.content) && /不是|没有|不曾|并非|排练|假装/u.test(t.content)) ||
        branch.differentBranch(t.content)) return "stale";
  }
  const messages = sources.map(({turn, ref}) => ({
    message_id: ref.evidenceId, sequence: turn.seq,
    content: turn.kind === "user" ? playerStatement(turn, frozen.roleId) : turn.content,
    sender: turn.kind === "user" ? "user" as const : "assistant" as const,
    channel: "scene" as const, round_key: player.turnId, created_at: turn.createdAt,
  }));
  // 主线和直聊共用对假设、排除词、其他分支及角色代说的宿主校验。
  if (!supportsStageTransition({ rule, rules, messages, evidenceMessageIds: sources.map(s => s.ref.evidenceId),
    freshAfterSequence: player.seq - 1, stageEnteredAfterSequence: player.seq - 1,
    anchorSequence: reply?.seq ?? player.seq, receipts: [] })) return "stale";
  if (!input.verified) return "verify";
  return input.confirmed || (frozen.policy === "allow_main_auto_apply" && policy.policy === "allow_main_auto_apply")
    ? "apply" : "review_required";
}
