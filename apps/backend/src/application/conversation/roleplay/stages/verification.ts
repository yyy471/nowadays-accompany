import { classifyDialogueFact, shortYes } from "../../../../domain/dialogue-fact-classifier.js";
import { QUOTE_PAIRS } from "../../../../domain/dialogue-markup.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import {
  progressiveInteraction, stageRuleScope, type StageEvidenceMessage, type StageEvidenceRule,
} from "./evidence.js";

interface StageVerificationProof {
  rule: StageEvidenceRule;
  rules: readonly StageEvidenceRule[];
  messages: readonly StageEvidenceMessage[];
  evidenceMessageIds: readonly string[];
  freshAfterSequence: number;
  stageEnteredAfterSequence: number;
  anchorSequence: number;
  receipts: readonly { anchorSequence: number; tool: string; value: string }[];
}

const withdrawn = /撤回|作废|反悔|不算数|说错|当我没说|开(?:个)?玩笑|\b(?:retract|withdraw|just kidding|invalidated)\b/iu;
const negated = /(?:并非|不是|没(?!关系|问题)|未(?!来)|不曾|并不|拒绝|不愿|不肯|不会|不同意|不接受|不答应|不要|不能)|\b(?:not|never|didn't|haven't|hasn't|refuse[ds]?)\b/iu;
const uncertain = /也许|可能|差点|险些|几乎|刚要|正要|能否|是否|不确定|好像|据报|据悉|\b(?:maybe|might|almost)\b/iu;
const retrospective = /上次|那次|曾经|早就|同一(?:件|次)|回忆|回顾|复述|重提|之前就|以前就|\b(?:previously|last time|already told)\b/iu;
const answer = /^(?:这次|这一回|现在)?(?:我|我们)?(?:刚刚|已经|终于|也)?(?:办好|做完|完成|通过|结束|同意|答应|接受|拒绝)(?:了|啦)?[。！!]?$/u;
const bareCorrection = /^(?:刚才|刚刚|上句|上一句|前面|那件事|这件事|我)?(?:[这那]句话?|的话|的事)?(?:都|是|只是|只是在)?(?:撤回|作废|说错了|当我没说|开(?:个)?玩笑|假的|误会|演示|排练|演习)[。！!]?$/u;
const witness = /^(?:我|我们)(?:刚刚?|已经|亲眼)?(?:看到|看见|目睹|听见)/u;

function status(turn: StageEvidenceMessage, quote: string) {
  // 仅为判型消歧已经完成的“将”字处置句。原文、引用编号和模型材料保持原样。
  if (/^我将(?!要|会|来|在|于|再)[^不没未，,。！？!?\n]{2,}了[。！!]?$/.test(quote)) {
    quote = quote.replace(/^我将/u, "我把");
  }
  return classifyDialogueFact({
    quote, speaker: turn.sender, channel: turn.channel, form: turn.sender === "user" ? "input" : "speech",
  }, false);
}

function exclusion(text: string, rule: StageEvidenceRule): boolean {
  // 只挡原条件中明确出现的排除短语。语义近似与复合条件仍由独立复核核对。
  const clauses = rule.exclude?.split(/[、，,。；;]|或者?|\bor\b/iu) ?? [];
  return clauses.some(clause => {
    const phrase = clause.trim().replace(/^(?:如果|只是|仅仅|仅在|仅)/u, "").replace(/(?:不算|除外)$/u, "");
    return phrase.length >= 2 && !rule.trigger.includes(phrase) && text.includes(phrase);
  });
}

type Scope = ReturnType<typeof stageRuleScope>;

function contradicts(text: string, scope: Scope) {
  return !negated.test(scope.rule.trigger) &&
    (negated.test(text) || scope.trigger.some(term => text.includes("不" + term)));
}

function retracts(turn: StageEvidenceMessage, scope: Scope) {
  if (turn.sender !== "user") return false;
  return turn.content.split(/[。！？!?；;，,\n]/u).some(value => {
    const text = value.trim().replace(/^(?:但(?:是)?|不过|然而|其实)/u, "");
    return bareCorrection.test(text) || (scope.mentions(text) &&
      ((withdrawn.test(text) && !withdrawn.test(scope.rule.trigger)) ||
       contradicts(text, scope) || exclusion(text, scope.rule)));
  });
}

function observation(turn: StageEvidenceMessage, sentence: string, scope: Scope): string[] {
  const original = sentence.trim().replace(/^\*|\*$/gu, "");
  const text = scope.bilateral && turn.sender === "user" && /^我(?!们)/u.test(original)
    ? original.split(/问[你您][：:]/u, 1)[0]! : original;
  if (!text) return [];
  let fact = status(turn, text);
  if (fact.statement === "hypothesis" && scope.mentions(text)) {
    // 规则自己的题材词也可能被通用分类视为假设。屏蔽这个词后仍须是可观察的直接行动。
    const projected = scope.trigger.filter(term => status(turn, term).statement === "hypothesis")
      .reduce((value, term) => value.replaceAll(term, "某物"), text);
    const observed = status(turn, projected);
    if (observed.action === "observed") fact = observed;
  }
  // 条件句和转述的作用域经常跨逗号。先识别整句，避免把“如果……，我就……”的后半句当成独立事实。
  if (["hearsay", "relayed", "report", "hypothesis"].includes(fact.statement) ||
      fact.commitment === "conditional" || /^(?:假如|如果|倘若|要是|若是|假设|听说|据说|转述)/u.test(text)) return [];
  const clauses = text.split(/[，,]/u);
  if (fact.statement === "proposal" || fact.statement === "question") {
    if (clauses.length < 2 || !/[?？]$/u.test(text)) return [];
    clauses.pop();
  }
  // 题材本身没有正负含义。限定语只约束同一分句中的事实，否定或拒绝本身也可以是作者指定的条件。
  const { rule } = scope;
  const negativeEvent = negated.test(rule.trigger) && !/[，,；;且或]/u.test(rule.trigger);
  const start = clauses.reduce((from, content, index) => retracts({ ...turn, content }, scope) ? index + 1 : from, 0);
  return clauses.slice(start).filter(clause => {
    const state = status(turn, clause.trim());
    if (state.statement === "intention" || state.statement === "proposal" ||
        state.statement === "question" || state.commitment === "conditional") return false;
    if (contradicts(clause, scope) ||
        (withdrawn.test(clause) && !withdrawn.test(rule.trigger)) ||
        (retrospective.test(clause) && !retrospective.test(rule.trigger)) ||
        uncertain.test(clause) || exclusion(clause, rule)) return false;
    // 单一否定条件需要本句的否定或明确拒绝。“没有拒绝”也不能反用作拒绝。
    if (negativeEvent && (/(?:没有?|未曾?|不曾?|并非|不是)拒绝/u.test(clause) ||
        (!negated.test(clause) && state.commitment !== "declined"))) return false;
    if (scope.requiresResponse && scope.roleOnly && turn.sender === "user" &&
        /^我/u.test(clause.trim()) && !witness.test(clause.trim()) && !scope.interaction(clause)) return false;
    if (scope.involvesUser && witness.test(clause.trim()) && !/看到|看见|目睹|听见|见证/u.test(rule.trigger)) return false;
    return !/^(?:只是|仅仅|只在|假装|打算|准备|希望|演示如何|跳过|略过)/u.test(clause.trim());
  });
}

function selfStatement(content: string) {
  const text = content.trim();
  const delimiter = text[0] ?? "";
  const closing = delimiter === '"' ? delimiter : QUOTE_PAIRS[delimiter];
  return closing && text[1] === "我" && text.indexOf(closing, 1) === text.length - 1
    ? text.slice(1, -1) : text;
}

function directText(turn: StageEvidenceMessage, scope: Scope): string {
  if ((scope.inPerson && turn.channel !== "scene") || (turn.sender === "assistant" &&
      ((!scope.roleOnly && !scope.bilateral) || (turn.status !== undefined && turn.status !== "completed")))) return "";
  if (scope.rule.actorScope === "role" && turn.sender !== "assistant") return "";
  // 角色只能证明规则指定的本人表现。第三方叙述、用户的动作和被引述者的话不能借角色的序号入账。
  const parts = turn.sender === "assistant"
    ? segmentMessage(turn.content, /[“「『"]/u.test(turn.content) ? "story" : "chat")
      .filter(p => !p.otherSpeaker && (p.kind === "narration" || scope.requiresResponse || scope.bilateral || scope.gradual) &&
        !/^(?:你|用户|玩家|主角|对方|您|他人|旁人|别人|其他人)|(?:看到|看见|见到|等到|听到|发现)你/u.test(p.text))
      .map(p => p.text)
    : [selfStatement(turn.content)];
  const active: string[] = [];
  for (const sentence of parts.flatMap(part => part.split(/(?<=[。！？!?；;\n])/u))) {
    if (retracts({ ...turn, content: sentence }, scope)) active.length = 0;
    active.push(...observation(turn, sentence, scope));
  }
  return active.join("\n");
}

function takesPosition(turn: StageEvidenceMessage, scope: Scope) {
  const stance = status(turn, turn.content).commitment;
  if (negated.test(scope.rule.trigger)) return stance === "declined";
  return stance === "accepted" || shortYes.test(turn.content.split(/[，,\n]/u)[0]!);
}

const relationshipClaim = /我们|咱们|彼此|双方|两人|你我|关系|心意相通|默契|依恋|亲密|相爱|已经是|宣[布称]|同意|允许|许可|默认|答应|你愿意/u;
const reciprocal = /回握|回抱|回牵|依偎|(?:靠[在向近]|挨着|牵住|握住|任由).{0,8}(?:你|您|对方)|主动.{0,8}(?:伸|递|拉|牵|靠|挽)|接过|收下|放下.{0,6}戒备|褪去.{0,8}防备|安心|踏实|欢喜|信任|放心|有了依托|我愿意|我.{0,5}(?:帮|替|陪着?|给|为|照顾)你/u;
const presumedConsent = /(?:你|她|对方).{0,5}(?:默认|同意|允许|许可|答应|主动|愿意|回吻).{0,5}(?:我|了)|深吻|亲吻|吻上|亲了|解开.{0,6}(?:衣|领)|探进.{0,6}衣/u;
const correction = /(?:刚才|之前|先前|此前|方才|那次|那些|上次|前面|前几次).{0,18}(?:没(?:有|发生)|不是真的|并未|并非|作废|只是演|是假的|撤回|不算)|(?:撤回|否认).{0,12}(?:刚才|之前|先前|那次|那些|上次|前面|照拂|互动)|(?:从未|根本没|并没有).{0,10}(?:发生|照顾|照拂|牵|握|同意|答应)/u;

function supportsBilateral(input: StageVerificationProof, scope: Scope, observations: StageEvidenceMessage[], start: number) {
  const reset = input.messages.reduce((floor, turn) => turn.sequence > floor &&
    (turn.sender === "user" || turn.status === undefined || turn.status === "completed") &&
    (retracts(turn, scope) || correction.test(turn.content)) ? turn.sequence : floor, input.stageEnteredAfterSequence);
  const exchanges = new Map<string, string>();
  let freshResponse = false;
  for (const turn of observations) {
    if (turn.sequence <= reset || scope.differentBranch(turn.content)) continue;
    const clauses = turn.content.split(/[，,。！？；\n]/u).map(text => text.trim());
    if (turn.sender === "user") {
      if (scope.gradual && presumedConsent.test(turn.content)) continue;
      const action = clauses.find(text => !/^(?:你|他|她|别人|旁人)|[“「『"]|(?:说|以为|假装|希望|要求)你|我(?:看见|看到|听见|听到)/u.test(text) &&
        (scope.gradual ? !relationshipClaim.test(text) && progressiveInteraction(text) : scope.mentions(text)));
      if (action) exchanges.set(turn.round_key, action.replace(/[\s*]/gu, ""));
    } else if (exchanges.has(turn.round_key) && turn.sequence > start &&
        clauses.some(text => !/^(?:你|您|用户|对方|别|请勿)|不可|不许|休想/u.test(text) &&
          (scope.gradual ? reciprocal.test(text) : scope.mentions(text) || takesPosition({ ...turn, content: text }, scope)))) {
      freshResponse = true;
    }
  }
  return freshResponse && new Set(exchanges.values()).size >= (scope.rule.minimumDistinctEvents ?? (scope.gradual ? 2 : 1));
}

/** 复核器保留语义判断。宿主只认本批交付、来源和所选出边相符的事实。 */
export function supportsStageTransition(input: StageVerificationProof): boolean {
  const { rule, rules, messages, evidenceMessageIds, freshAfterSequence, stageEnteredAfterSequence, anchorSequence } = input;
  const scope = stageRuleScope(rule, rules);
  const start = Math.max(freshAfterSequence, stageEnteredAfterSequence);
  const cited = messages.filter(m => evidenceMessageIds.includes(m.message_id));
  if (!cited.length || cited.some(m => m.sequence > anchorSequence)) return false;
  const fresh = cited.filter(m => m.sequence > start);
  const anchors = new Set(fresh.filter(m => m.sender === "assistant" && m.channel === "scene").map(m => m.sequence));
  const receipts = input.receipts.filter(r => anchors.has(r.anchorSequence) && scope.mentions(r.tool + " " + r.value));
  const observations = cited.flatMap(turn => {
    const content = directText(turn, scope);
    return content ? [{ ...turn, content }] : [];
  });
  if (scope.bilateral) return supportsBilateral(input, scope, observations, start);
  if (rule.minimumDistinctEvents || rule.evidenceMode === "progressive") {
    const events = observations.filter(turn => turn.sequence > stageEnteredAfterSequence &&
      (scope.mentions(turn.content) || (scope.gradual && scope.interaction(turn.content))));
    if (new Set(events.map(turn => turn.round_key)).size < (rule.minimumDistinctEvents ?? 2)) return false;
  }
  const current = observations.filter(turn => turn.sequence > start);
  const currentText = [...current.map(m => m.content), ...receipts.map(r => r.tool + " " + r.value)].join("\n");
  if (!currentText || scope.differentBranch(currentText)) return false;
  const recent = new Set(messages.filter(m => m.sender === "assistant" &&
    m.sequence > stageEnteredAfterSequence && m.sequence <= start).slice(-2).map(m => m.round_key));
  const earlier = observations.filter(m => recent.has(m.round_key) && scope.mentions(m.content));
  // 召回只决定送审范围。普通的双人互动不能单独证明某件事，含蓄邀请还需要当轮对方表态。
  const support = current.filter(m => {
    if (earlier.length && answer.test(m.content)) return true;
    if (scope.cumulative && scope.interactive && scope.interaction(m.content)) return true;
    if (scope.requiresResponse && scope.roleOnly && m.sender === "user" && scope.interaction(m.content)) {
      return messages.some(reply => reply.round_key === m.round_key && reply.sender === "assistant" &&
        reply.sequence > m.sequence && reply.sequence <= anchorSequence &&
        takesPosition({ ...reply, content: directText(reply, scope) }, scope));
    }
    if (scope.mentions(m.content) || scope.mentions(m.content.replace(/(?<=\p{Script=Han})了(?=\p{Script=Han})/gu, ""))) return true;
    if (scope.requiresResponse) return (m.sender === "assistant") === scope.roleOnly &&
      takesPosition(m, scope) && (/^我?(?:愿意|拒绝|同意|答应|接受|不愿意|不同意)[。！!]?$/u.test(m.content) ||
        scope.trigger.every(term => /^(?:明确|直接|答应|拒绝|接受|同意)$/u.test(term)));
    // 无共词时仅把明确的当面处置、本人直接表态或行动及结果交给复核器辨义。
    if (rules.length !== 1 || m.sender !== "user" || scope.roleOnly) return false;
    if (scope.onsite(m) && /把|将/u.test(m.content)) return true;
    if ((scope.interactive && !scope.involvesUser || /明确|直接|表示/u.test(rule.trigger)) &&
        /^我[^，,。！？了\n]{1,10}你[。！!]?$/u.test(m.content)) return true;
    return !scope.interactive && scope.involvesUser && m.channel === "scene" &&
      (status(m, m.content).action === "observed" || /^我[^。！？\n]+\n[^。！？\n]+[。！!]?$/u.test(m.content));
  });
  if (!support.length && !receipts.length) return false;
  const latest = Math.max(...support.map(m => m.sequence), ...receipts.map(r => r.anchorSequence));
  return !messages.some(turn => turn.sequence > latest && retracts(turn, scope));
}
