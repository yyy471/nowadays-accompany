import {
  attributedMainClause, contradicts, distinguishesClaim, quoteRestrictions, repeatsOtherWithdrawal,
  negated, nestedFirstPerson, negativeModifier, type QuoteClause,
} from "./evidence-qualification.js";
import {
  outsideTitles, requestedAct, personalDeclaration, makesPromise, requiresFulfilment, classifyStageStatement,
  completionInsteadOfSpeech, firstPersonPlan, type SpeechAct,
} from "./evidence-expression.js";
import type { StageProof } from "./verification-contract.js";
import { conditionalRevision, directStance, indirectRevision, sentenceBoundary, stageRevision, topicalRevision } from "./evidence-revisions.js";
import { stageSources, type StageSource } from "./evidence-speech.js";
import {
  stageRuleScope, type StageEvidenceMessage, type StageEvidenceRule,
} from "./evidence.js";

const withdrawn = /撤回|作废|反悔|不算数|说错|当我没说|开(?:个)?玩笑|\b(?:retract|withdraw|just kidding|invalidated)\b/iu;

const uncertain = /也许|可能|差点|险些|几乎|刚要|正要|能否|是否|不确定|好像|据报|据悉|\b(?:maybe|might|almost)\b/iu;
const retrospective = /上次|那次|曾经|早就|早已|同一(?:件|次)|回忆|回顾|复述|重提|之前就|以前就|\b(?:previously|last time|already told)\b/iu;
const witness = /^(?:我|我们)(?:刚刚?|已经|亲眼)?(?:看到|看见|目睹|听见)/u;

function exclusion(text: string, rule: StageEvidenceRule): boolean {
  // 只挡原条件中明确出现的排除短语。语义近似与复合条件仍由独立复核核对。
  const clauses = rule.exclude?.split(/[、，,。；;]|或者?|\bor\b/iu) ?? [];
  return clauses.some(clause => {
    const phrase = clause.trim().replace(/^(?:如果|只是|仅仅|仅在|仅)/u, "").replace(/(?:不算|除外)$/u, "");
    return phrase.length >= 2 && !rule.trigger.includes(phrase) && text.includes(phrase);
  });
}

type Scope = ReturnType<typeof stageRuleScope>;

export function retracts(turn: StageEvidenceMessage, scope: Scope) {
  if (turn.sender !== "user") return false;
  return turn.content.split(sentenceBoundary).some(sentence => {
    if (conditionalRevision(sentence) || topicalRevision(sentence)) return false;
    return sentence.split(/[。！？!?；;，,\n]|\.(?=\s|$)|之后|随后|然后/gu).some(value => {
      const text = value.trim().replace(/^(?:但(?:是)?|不过|然而|其实)/u, "");
      // 点名撤回在说话人索引内按完整对象核对，不能再通过共享的类别词跨对象否决。
      if (indirectRevision(text)) return false;
      const revision = stageRevision(text, false);
      if (revision && typeof revision === "object" && !exclusion(text, scope.rule)) return false;
      // 明确指回刚才整个互动的撤销可以没有卡内共词，单独取消另一件事不作全局撤回。
      const retractsExchange = scope.bilateral && (
        /^(?:刚才|之前|先前|此前|方才|那次|那些|上次|前面|前几次).{0,18}(?:全部撤回|没(?:有|发生)|不是真的|并未|并非|作废|是假的|不算)/u.test(text) ||
        /^(?:我|我们)(?:从未|根本没|并没有).{1,24}(?:过你|过您|发生过)$/u.test(text));
      return retractsExchange || (scope.mentions(text) &&
        ((withdrawn.test(text) && !withdrawn.test(scope.rule.trigger)) ||
         contradicts(text, scope) || exclusion(text, scope.rule)));
    });
  });
}

// 第一人称已发出的询问是言语行为。只取外层谓语和受话者，不把内嵌问句里的事项当成结果。
function completedInquiry(text: string, scope: Scope) {
  if (/[?？]/u.test(text)) return;
  const match = /(?:^|[，,])\s*(我(?:当面|刚刚?|已经|特意)?(?:向[^，,。！？]{1,12})?(?:询问|请教|问)(?:了)?[^，,。！？]{0,12}?)(?=能不能|可不可以|愿不愿意|要不要|是否|可否|能否|有没有)/u.exec(text);
  if (!match) return;
  const outer = match[1]!;
  const offset = match.index + match[0].length - outer.length;
  const prefix = text.slice(0, offset);
  const object = text.slice(offset + outer.length).split(/[，,]/u, 1)[0]!;
  if (uncertain.test(prefix) || negated.test(prefix) || withdrawn.test(text) ||
      retrospective.test(text) || exclusion(text, scope.rule) ||
      (scope.mentions(object) && !/问|请教/u.test(scope.rule.trigger))) return;
  return { text: outer, offset };
}

function observation(turn: StageEvidenceMessage, sentence: string, scope: Scope, connectsSpeech: boolean,
  spokenResponse: boolean, stanceResponse: boolean, speechAct: SpeechAct): { text: string; offset: number }[] {
  // 段尾引出台词的冒号是排版分界。段内的冒号、转述标记和原文位置仍保留。
  const body = connectsSpeech ? sentence.replace(/[：:]\s*$/u, "") : sentence;
  const original = body.trim().replace(/^\*|\*$/gu, "");
  // 后接问句不会抹掉同句先前已发生的行动，问句本身仍不能作为该行动。
  const text = turn.sender === "user" && /^我(?!们)/u.test(original) ? original.split(/问[你您][：:]/u, 1)[0]! : original;
  if (!text) return [];
  if (makesPromise(text) && (requiresFulfilment(scope.rule.trigger) ||
      speechAct !== "inquiry" && /[?？]$/u.test(text))) return [];
  // 回忆、复述的引导语也作用于逗号后的陈述。另起一件当下事实仍可单独举证。
  if (!retrospective.test(scope.rule.trigger) &&
      /^(?:(?:我|我们|他|她)(?:在|正在|又)?(?:回忆|回顾|复述|想起)|(?:当年|曾经|上次)[，,]|\b(?:i remember|i recall|last time)\b)/iu.test(text)) return [];
  const enacted = turn.sender === "user" && body.trim().startsWith("*");
  let fact = classifyStageStatement(turn, text, enacted);
  if (fact.statement === "hypothesis" && scope.mentions(text)) {
    // 规则自己的题材词也可能被通用分类视为假设。屏蔽这个词后仍须是可观察的直接行动。
    const projected = scope.trigger.filter(term => classifyStageStatement(turn, term).statement === "hypothesis")
      .reduce((value, term) => value.replaceAll(term, "某物"), text);
    const observed = classifyStageStatement(turn, projected);
    if (observed.action === "observed") fact = observed;
  }
  // 条件句和转述的作用域经常跨逗号。先识别整句，避免把“如果……，我就……”的后半句当成独立事实。
  if (["hearsay", "relayed", "report", "hypothesis"].includes(fact.statement) ||
      /^(?:假如|如果|倘若|要是|若是|假设|听说|据说|转述)/u.test(text)) return [];
  // 即使只引用从句，也不能把第三人转述的内容归给发言者。
  if (/\b(?:says|claims|reported|told (?:me|us|you|him|her|them))\s+(?:that\s+)?(?:he|she|they|we|I|you)\b/iu.test(text)) return [];
  if (turn.sender === "user") {
    const inquiry = completedInquiry(text, scope);
    if (inquiry) {
      const before = classifyStageStatement(turn, text.slice(0, inquiry.offset + inquiry.text.length));
      if (before.commitment === "conditional" || before.statement === "intention" || before.statement === "proposal") return [];
      return [{ ...inquiry, offset: sentence.indexOf(text) + inquiry.offset }];
    }
  }
  if (fact.commitment === "conditional" && !(speechAct === "inquiry" && /[?？]$/u.test(text))) {
    // 条件确立前整句作废。独立转折后已有明确主语和完成时的事实可另行核对。
    const pivot = /[，,]\s*(?:(?:但(?:是)?|不过|然而)(?=我(?:已经|刚刚?|已))|(?:but|however) (?=I (?:just|have)\b))/iu.exec(text);
    if (!pivot || conditionalRevision(text)) return [];
    const from = pivot.index + pivot[0].length;
    const suffix = text.slice(from);
    if (classifyStageStatement(turn, suffix).commitment === "conditional") return [];
    return observation(turn, suffix, scope, false, spokenResponse, stanceResponse, speechAct)
      .map(item => ({ ...item, offset: sentence.indexOf(text) + from + item.offset }));
  }
  const clauses = [...text.matchAll(/(?:(?!之后|随后|然后)[^，,])+/gu)];
  const inquiryAct = speechAct === "inquiry" && /[?？]$/u.test(text);
  if (!inquiryAct && (fact.statement === "proposal" || fact.statement === "question")) {
    if (clauses.length < 2 || !/[?？]$/u.test(text)) return [];
    clauses.pop();
  }
  // 题材本身没有正负含义。限定语只约束同一分句中的事实，否定或拒绝本身也可以是作者指定的条件。
  const { rule } = scope;
  const requested = stanceResponse && !/[，,；;且或]|\b(?:and|or)\b/iu.test(rule.trigger) ? directStance(rule.trigger) : 0;
  const negativeEvent = negated.test(rule.trigger) && !/[，,；;且或]/u.test(rule.trigger);
  const start = clauses.reduce((from, value, index) =>
    retracts({ ...turn, content: value[0] }, scope) ? index + 1 : from, 0);
  return clauses.slice(start).filter(match => {
    const clause = match[0];
    if (turn.sender === "user" && nestedFirstPerson(clause, scope)) return false;
    if (turn.sender === "assistant") {
      const text = clause.trim();
      if (/^(?:用户|主角|玩家|他人|旁人|别人|其他人)|(?:看到|看见|见到|等到|听到|发现)你/u.test(text)) return false;
      if (!spokenResponse && /^[你您]/u.test(text)) return false;
    }
    const state = classifyStageStatement(turn, clause.trim(), enacted);
    if (state.statement === "intention" && !personalDeclaration(clause, speechAct)) return false;
    if ((!inquiryAct && (state.statement === "proposal" || state.statement === "question")) ||
        state.commitment === "conditional") return false;
    if (requested && directStance(clause) === -requested) return false;
    const declined = stanceResponse && state.commitment === "declined";
    if (declined && requested > 0) return false;
    const directDecline = declined && scope.stanceRule && !scope.specifiesStance;
    if ((!directDecline && contradicts(clause, scope)) ||
        (withdrawn.test(clause) && !withdrawn.test(rule.trigger)) ||
        (retrospective.test(clause) && !retrospective.test(rule.trigger)) ||
        uncertain.test(inquiryAct ? clause.replace(/能否|是否/gu, "") : clause) || exclusion(clause, rule)) return false;
    // 单一否定条件需要本句的否定或明确拒绝。“没有拒绝”也不能反用作拒绝。
    if (negativeEvent && (/(?:没有?|未曾?|不曾?|并非|不是)拒绝/u.test(clause) ||
        (!negated.test(clause) && state.commitment !== "declined"))) return false;
    if (scope.involvesUser && witness.test(clause.trim()) && !/看到|看见|目睹|听见|见证/u.test(rule.trigger)) return false;
    if (/^(?:转眼|一晃|不觉|时光|时间|快进|一转眼|镜头一转).{0,8}(?:过|年|月|日|天|小时)/u.test(clause.trim()) &&
        !scope.mentions(clause)) return false;
    return !/^(?:只是|仅仅|只在|假装|打算|准备|希望|演示如何|跳过|略过)/u.test(clause.trim());
  }).map(match => ({ text: match[0], offset: sentence.indexOf(text) + match.index }));
}

function lexical(value: string) {
  return value.replace(/[\s\p{P}*]/gu, "");
}

/**
 * 以完整分句保留限定语，不能把“如果我签了”截成“我签了”来举证。
 * 只做可判定的来源检查，不从某个动作推导好感、资格或同意。
 */
export function usableStageQuote(turn: StageEvidenceMessage, span: { start: number; end: number }, scope: Scope,
  { source, roleName, pairedResponse = false, stanceResponse = false, declarations = [] }: {
    roleName?: string | undefined;
    declarations?: readonly StageProof["criteriaChecks"][number][];
    source?: StageSource; pairedResponse?: boolean; stanceResponse?: boolean;
  } = {}): boolean {
  const { start, end } = span;
  const { parts, corrections } = source ?? stageSources([turn], undefined, scope.rule.trigger).get(turn.sequence)!;
  // 引用跨过具名配角的发言时不能整段归给本人。引用本人单独发言仍可独立核验。
  if (parts.some(part => part.elsewhere && part.startOffset < end && start < part.endOffset)) return false;
  if (!withdrawn.test(scope.rule.trigger) && corrections.some(c => c.by === turn.sequence &&
      c.start < end && start < c.end)) return false;
  const act = requestedAct(declarations, roleName);
  // 明确声明用本人发言作证时，整段引用里的伴随动作不能替台词通过。
  // 这只是收紧证词范围，能否放宽意向/问题的限制仍由作者条件中的谓语决定。
  const speechClaim = declarations.length > 0 && declarations.every(item => !!item.speechAct);
  const view = outsideTitles(turn.content);
  const claims: QuoteClause[] = [];
  const restrictions: QuoteClause[] = [];
  let previous: QuoteClause | undefined;
  for (const [index, part] of parts.entries()) {
    if (part.elsewhere) {
      previous = undefined;
      continue;
    }
    const leadsToSpeech = part.kind === "narration" && parts[index + 1]?.kind === "speech";
    let offset = part.startOffset;
    for (const sentence of part.text.split(sentenceBoundary)) {
      const position = offset;
      offset += sentence.length;
      if (offset <= start) continue;
      const current = { text: sentence, offset: position };
      if (claims.length && retracts({ ...turn, content: sentence }, scope)) {
        const prior = previous;
        if (prior && prior.offset >= end) {
          // 被撤的另一件事可能先说也可能后说。只用本人的独立原句来定位，不能跨引文、旁人或题名拼接。
          const otherClauses = parts.flatMap(part => {
            if (part.elsewhere || part.kind === "narration" || part.startOffset >= prior.offset) return [];
            const until = Math.min(prior.offset, part.endOffset);
            return [view.slice(part.startOffset, Math.min(start, until)), view.slice(Math.max(part.startOffset, end), until)];
          }).flatMap(text => text.split(sentenceBoundary))
            .filter(text => text && !conditionalRevision(text) && !/[?？]/u.test(text));
          for (let i = claims.length - 1; i >= 0; i--) {
            if (!repeatsOtherWithdrawal(scope, claims[i]!, prior.text, current, otherClauses)) claims.splice(i, 1);
          }
        } else claims.length = 0;
      }
      if (sentence.trim()) previous = current;
      if (position >= end) continue;
      const spokenResponse = pairedResponse && part.kind === "speech";
      const observations = observation(turn, sentence, scope,
        leadsToSpeech && offset === part.startOffset + part.text.length, spokenResponse, stanceResponse && part.kind === "speech",
        part.kind === "narration" ? undefined : act);
      for (const part of quoteRestrictions(sentence, scope, act, observations, start - position, end - position)) {
        restrictions.push({ text: part.text, offset: position + part.offset });
      }
      for (const clause of observations) {
        const from = position + clause.offset;
        const a = Math.max(from, start), b = Math.min(from + clause.text.length, end);
        if (a >= b || !lexical(view.slice(a, b))) continue;
        if (negativeModifier(clause.text, scope) &&
            (lexical(view.slice(a, b)) !== lexical(clause.text) ||
             !attributedMainClause(clause.text, turn.sender === "user", spokenResponse, roleName))) continue;
        if (speechClaim && part.accompanying && !makesPromise(clause.text) &&
            !firstPersonPlan(clause.text.trim()) && !/[?？]/u.test(clause.text)) continue;
        // 表态和发问必须在引文本身中，不可只截取尚未兑现的内容。
        if (act) {
          if (completionInsteadOfSpeech(declarations, act, clause.text)) continue;
          const kind = classifyStageStatement(turn, clause.text.trim()).statement;
          if (kind === "intention" && classifyStageStatement(turn, turn.content.slice(a, b)).statement !== "intention") continue;
          if ((kind === "proposal" || kind === "question") && !/[?？]/u.test(turn.content.slice(a, b))) continue;
        }
        claims.push({ text: view.slice(a, b), offset: a });
      }
    }
  }
  return claims.some(claim => restrictions.every(other => distinguishesClaim(scope, claim, other)));
}
