import { sharedWith } from "../../domain/experience-visibility.js";
import { specificTopicAnchors } from "../../domain/character-thread.js";
import { directPlayerClauses } from "../../domain/direct-player-clauses.js";
import { scanPlayerInput } from "../../domain/player-input.js";
import type { FactSource, RoomTurn } from "../../domain/room-turn.js";
import { factText, invalidatesPlan, isArrangement, type PersonalKnowledgeFrame, type PrivateJudgement, type PublicDisclosureFrame } from "../../domain/room-knowledge.js";

/** 个人原件只能决定有限的行为选项。提示不携带依据编号、对象、原因、时间或缺席者。 */
export function judgePrivately(personal: PersonalKnowledgeFrame, disclosed: PublicDisclosureFrame): PrivateJudgement[] {
  const choices = new Set<PrivateJudgement>();
  const visible = new Set(disclosed.facts.map(f => f.eventId));
  if (disclosed.history.some(t => t.historicalAgreement)) choices.add("verify_before_acting");
  for (const fact of personal.facts) {
    if (fact.kind === "report" || fact.operation === "uncertain") choices.add("verify_before_acting");
    if (invalidatesPlan(fact.operation)) {
      choices.add(fact.operation === "declined" && fact.actorId !== personal.roleId ? "do_not_reoffer" : "do_not_reaffirm");
      choices.add("verify_before_acting");
    }
    if (visible.has(fact.eventId)) continue;
    if (fact.kind === "boundary") {
      choices.add("keep_distance");
      choices.add("defer_private_followup");
    }
    choices.add("avoid_assuming_shared");
    choices.add("no_public_explanation");
  }
  return [...choices];
}

const actions: Record<PrivateJudgement, string> = {
  do_not_reaffirm: "不要重新肯定先前的安排，也不要直接照办。",
  do_not_reoffer: "不要向同一人再次提出先前的要求。",
  verify_before_acting: "行动前先核实当下条件，可以自然询问。",
  avoid_assuming_shared: "从眼前听到的话接起，不预设别人知道前情。",
  keep_distance: "保持合适的距离。",
  defer_private_followup: "这次只回应眼前的话题。",
  no_public_explanation: "不额外解释自己的动机。",
};
export function judgementInstruction(choices: readonly PrivateJudgement[]) {
  return choices.map(choice => actions[choice]).join("");
}

const timeMention = /[零一二两三四五六七八九十\d]+(?:点(?:半)?|[:：]\d{2})/gu;

/** 当事人又当众提出一件事，只准接眼下这次邀请。历史取消仍有效，拒绝和私密信息另行复核。 */
function currentOffer(personal: PersonalKnowledgeFrame, disclosed: PublicDisclosureFrame) {
  const turn = disclosed.history.at(-1);
  if (!turn || turn.kind !== "user" || turn.status !== "completed" ||
      turn.turnId !== personal.history.at(-1)?.turnId ||
      turn.addressedTo?.length && !turn.addressedTo.includes(personal.roleId)) return;
  const proposals = disclosed.facts.filter(f => f.seq === turn.seq && f.kind === "arrangement");
  const offer = proposals[0];
  if (proposals.length !== 1 || !offer || offer.operation !== "proposed" || offer.modality !== "direct" ||
      offer.actorId !== "player" || offer.sources[0]?.turnId !== turn.turnId) return;
  const text = factText(offer, turn);
  const times = text.match(timeMention);
  if (times?.length !== 1) return;
  // 用整棒核实归属。引文被切成数句后，单看邀约的后半句会把转述当成本人的新邀请。
  const spoken = scanPlayerInput(turn.content).filter(part => part.kind === "speech");
  const line = directPlayerClauses(turn.content).clauses.find(c =>
    c.includes(times[0]!) && text.includes(c) && spoken.some(part => part.text.includes(c)));
  if (!line) return;
  const subject = line.replace(timeMention, " ").normalize("NFKC").toLowerCase();
  return { actor: offer.actorId, seq: offer.seq, time: times[0], subject, terms: specificTopicAnchors(subject),
    personal: turn.addressedTo?.length === 1 };
}

/** 仅供宿主在发布边界核对明确保护的原文。任何匹配内容都不能写入错误、模型提示或日志。 */
export function privateOutputGuard(personal: PersonalKnowledgeFrame, disclosed: PublicDisclosureFrame,
    resolve: (ref: FactSource) => RoomTurn | undefined) {
  const tokens = new Set<string>();
  const originals = new Map(personal.history.map(t => [t.turnId, t]));
  const withdrawn = new Set<string>();
  const offer = currentOffer(personal, disclosed);
  const earlierOnly = new Set<string>();
  const otherInvitations: string[] = [];
  let blockedByOther = false;
  const refused = new Set<string>();
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, "");
  const byId = new Map(personal.facts.map(f => [f.eventId, f]));
  for (const fact of personal.facts) {
    if (fact.kind !== "boundary" && !invalidatesPlan(fact.operation)) continue;
    for (const ref of fact.sources) {
      const turn = originals.get(ref.turnId) ?? resolve(ref);
      if (turn) originals.set(ref.turnId, turn);
    }
    if (!invalidatesPlan(fact.operation)) continue;
    const original = byId.get(fact.factKey);
    const origin = original?.sources[0] ?? fact.sources.at(-1);
    const source = origin && originals.get(origin.turnId);
    if (!source) continue;
    const text = factText(original ?? fact, source);
    if (fact.operation === "declined" && original?.actorId === personal.roleId && original.operation === "proposed") {
      const repeat = normalize(text.replace(/^[^，,]{1,10}[，,]/u, ""));
      if (repeat.length >= 4) refused.add(repeat);
    }
    for (const time of text.match(timeMention) ?? []) {
      withdrawn.add(time);
      if (offer?.time !== time) continue;
      const reopened = fact.actorId === offer.actor && fact.operation === "cancelled";
      // 本人曾经拒绝玩家，不会替本人决定这次也得拒绝。第三人的拒绝和原有披露限制仍然有效。
      const ownDecline = fact.actorId === personal.roleId && fact.operation === "declined" &&
        original?.actorId === offer.actor && original.operation === "proposed";
      // 只在玩家明确另邀本人的情况下区分别人的拒绝。仍须在发表时确认回应指向新的事项。
      const differentRecipient = offer.personal && fact.operation === "declined" &&
        fact.actorId !== personal.roleId && fact.actorId !== offer.actor &&
        original?.actorId === offer.actor && original.operation === "proposed";
      if (fact.seq < offer.seq && (reopened || ownDecline || differentRecipient)) {
        if (differentRecipient) otherInvitations.push(text.normalize("NFKC").toLowerCase());
        // 新旧邀约可能同在一个钟点、用同一个动词。回复中重现只属于旧行程的内容时不能放行。
        for (const term of specificTopicAnchors(text.replace(timeMention, " "))) {
          if (!offer.subject.includes(term)) earlierOnly.add(term);
        }
      } else blockedByOther = true;
    }
  }
  for (const t of originals.values()) {
    if (sharedWith(t.witnesses, disclosed.audience) && t.audienceSnapshot?.playerWitnessed !== false) continue;
    for (const m of t.content.matchAll(/(?:暗号|口令|密码|秘密|私印|代号)(?:是|为|叫|[:：\s])*([^，。！？,;；\s”」]{2,80})|[a-zA-Z0-9_-]{12,}/gu))
      tokens.add(m[1] ?? m[0]);
  }
  const known = disclosed.history.map(t => normalize(t.content));
  const protectedTokens = [...tokens].map(normalize).filter(token => token.length >= 2 && !known.some(text => text.includes(token)));
  return (content: string) => {
    const rendered = normalize(content);
    if (protectedTokens.some(token => rendered.includes(token)) || [...refused].some(invite => rendered.includes(invite))) return false;
    for (const clause of content.split(/(?<=[。？！!?；;\n])/u)) {
      if (/[？?]|先确认|再确认|核实|听说|原本|之前|以前|原来|当时|曾经|本来|不再|不按|取消|不去|不走|不出发|别等|待定|没说好|不算/u.test(clause)) continue;
      if (withdrawn.size && /照旧|按原计划|按老规矩|照原计划/u.test(clause)) return false;
      if (!isArrangement(clause)) continue;
      for (const time of clause.match(timeMention) ?? []) {
        if (!withdrawn.has(time)) continue;
        if (blockedByOther || offer?.time !== time) return false;
        const reply = clause.replace(timeMention, " ").normalize("NFKC").toLowerCase();
        const shared = [...offer.terms.filter(t => reply.includes(t)),
          ...specificTopicAnchors(reply).filter(t => offer.subject.includes(t))];
        if (!shared.length || otherInvitations.some(old => !shared.some(t => !old.includes(t) && !isArrangement(time + t))))
          return false;
        if ([...earlierOnly].some(t => reply.includes(t))) return false;
      }
    }
    return true;
  };
}
