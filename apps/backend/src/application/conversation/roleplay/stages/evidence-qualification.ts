import { outsideTitles, type SpeechAct } from "./evidence-expression.js";
import { conditionalRevision, directStance, namesObject, stageRevision } from "./evidence-revisions.js";
import type { stageRuleScope } from "./evidence.js";

type Scope = ReturnType<typeof stageRuleScope>;
export const negated = /(?:并非|不是|没(?!关系|问题)|未(?!来)|不曾|并不|不再|拒绝|不愿|不肯|不会|不同意|不接受|不答应|不要|不能)|\b(?:not|never|no longer|cannot|(?:ca|wo|do|does|did|have|has|had|is|are|was|were|could|would|should)n['’]t|refuse[ds]?|decline[ds]?)\b/iu;

// 局部否定只在完整引文中消歧。修饰语若本身涉及待证条件，不从其余文字推定已履行。
// 保留原文和偏移。此处只判断否定的范围，不判断主句的动作是否达标。
export function negativeModifier(text: string, scope: Scope): boolean {
  if (!negated.test(text) || negated.test(scope.rule.trigger)) return false;
  const clause = text.trim();
  if (/但|却|否则|反而|并且|其实|\b(?:and|or|but|if|without|unless)\b/iu.test(clause)) return false;
  // 介词宾语中“未…的…”修饰后面的名词。外层须另有已发生的动作或肯定表态。
  const zh = /[把将给向替为帮对往从在到了]\p{Script=Han}{0,5}?((?:未|没|不愿|不肯|不会|不能)\p{Script=Han}{1,16}?的)(?=\p{Script=Han})/u.exec(clause);
  if (zh) {
    const end = zh.index + zh[0].length;
    const prefix = clause.slice(0, end - zh[1]!.length), suffix = clause.slice(end);
    const outer = prefix + "某" + suffix;
    if (negated.test(outer) || /[不无别]/u.test(outer.split("了")[0]!)) return false;
    if (!outer.includes("了") && directStance(prefix) !== 1) return false;
    return !scope.mentions(zh[1]!);
  }
  // 英文关系从句应跟在独立主句与名词之后。无关系词时只接受介词引出的宾语限定。
  const en = /\s((?:(?:who|which|that)(?:\s+(?:the|a|an|our|my|your)\s+[\p{L}’-]+)?|we|they|you|I)\s+(?:(?:has|have|had|did|does|do|is|was|are|were)(?:\s+(?:not|never)|n't)|never|refused|declined)\b.*)$/iu.exec(clause);
  if (!en || scope.mentions(en[1]!)) return false;
  const main = clause.slice(0, en.index);
  if (!/^(?:who|which|that)\b/iu.test(en[1]!) && !/\b(?:in|on|at|for|by|to|from|with|of)\s+\w+/iu.test(main)) return false;
  return !negated.test(main) && !/\b(?:no|neither|nor)\b/iu.test(main) &&
    main.split(/\s+/u).length >= 3 && (scope.mentions(main) || directStance(main) === 1);
}

export function contradicts(text: string, scope: Scope) {
  return !negated.test(scope.rule.trigger) &&
    ((negated.test(text) && !negativeModifier(text, scope)) || scope.trigger.some(term => text.includes("不" + term)));
}

/** 仅对明确归属的外层主句放宽定语。不把定语中的第一人称当作主句的行为人。 */
export function attributedMainClause(text: string, user: boolean, response: boolean, roleName?: string): boolean {
  const clause = text.trim();
  if (/^(?:我(?!的)|I\b|we\b)/iu.test(clause)) return true;
  if (user) return false;
  if (roleName && clause.startsWith(roleName) || /^(?:[他她](?!的)|he\b|she\b)/iu.test(clause)) return true;
  // 回应可以直接评价用户先前的实际行动，无需每次都带第一人称。
  return response && /^(?:[这那你您给为替]|this\b|that\b|the\b|you\b)/iu.test(clause);
}

// “我……过的某人”或名词后嵌套的 I 只说明修饰关系。不能仅凭其中的
// 第一人称把后面的独立行动归给用户。定语本身就是待证行为时交由原流程。
export function nestedFirstPerson(text: string, scope: Scope): boolean {
  if (scope.rule.actorScope !== "user") return false;
  const head = /^(?:我(?:(?!了)\p{Script=Han}){1,12}过的|(?:the|an?|this|that|my|your)\s+(?:[\p{L}’-]+\s+){1,3}I\s+(?:(?:have|had|just)\s+)?[\p{L}’-]+\s+)/iu.exec(text.trim());
  return !!head && !scope.mentions(head[0]) && scope.mentions(text.trim().slice(head[0].length));
}

export interface QuoteClause {
  offset: number;
  text: string;
}

// 同一句里先做甲再否认乙，或先否认乙再做甲，不能拿“交给”“答应”这类共有词互相作证。
// 仅比较作者条件里的词和完整编号。若对象相同，仅承认明确的过去未做、此刻已做。
export function distinguishesClaim(scope: Scope, claim: QuoteClause, restriction: QuoteClause): boolean {
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
  const yes = normalize(claim.text), no = normalize(restriction.text);
  const numbers = (s: string) => new Set(s.match(/\d+(?:[.-]\d+)*/gu));
  const yesIds = numbers(yes), noIds = numbers(no);
  let extra = false, shared = 0;
  for (const id of numbers(normalize(scope.rule.trigger))) {
    if (noIds.has(id) && !yesIds.has(id)) return false;
    if (yesIds.has(id) && !noIds.has(id)) extra = true;
  }
  for (const word of scope.trigger) {
    if (/^\d+$/u.test(word)) continue;
    const positive = namesObject(yes, word), denied = namesObject(no, word);
    if (denied && !positive) return false;
    if (positive && !denied) extra = true;
    if (positive && denied) shared++;
  }
  if (extra) return true;
  if (claim.offset <= restriction.offset || shared < 2 || conditionalRevision(no) || !negated.test(no)) return false;
  return /刚才|之前|先前|当时|原先|起初|此前|\b(?:had(?:n['’]t| not)|earlier|previously|before)\b/iu.test(no) &&
    /^(?:现在我(?:们)?(?:已经|已)|我(?:们)?现在(?:已经|已)|now (?:i|we) (?:have|just)\b)/iu.test(yes.trim());
}

// 用户明确收回另一件事后，紧接着原样重申“不再做该事”。仅在同一发言里能分别
// 定位两件事且否认对象逐字一致时沿用撤回范围。省略对象、改口或扩展范围均不适用。
export function repeatsOtherWithdrawal(scope: Scope, claim: QuoteClause, previous: string, denial: QuoteClause,
  otherClauses: readonly string[]): boolean {
  const bare = (text: string) => text.trim().replace(/[。.!！]$/u, "").trim();
  const negative = /^(?:我(?:们)?(?:不会|不再|不)(.+?)了?|(?:i|we)\s+(?:will not|won['’]t|no longer)\s+(.+))$/iu.exec(bare(denial.text));
  if (!negative) return false;
  const revision = stageRevision(bare(previous), false);
  if (!revision || typeof revision === "string" || revision.plan || revision.correction) return false;
  const object = revision.object;
  const predicate = negative[1] ?? negative[2]!;
  if (object.toLowerCase() !== predicate.toLowerCase() || !otherClauses.some(text => namesObject(text, object)) ||
      namesObject(claim.text, object) || namesObject(scope.rule.trigger, object)) return false;
  return scope.mentions(claim.text) && distinguishesClaim(scope, claim, denial);
}

// 限定只记本分句，不能连同前面的事实一起抹掉。未被引文选中的部分不拿来补足正证。
export function quoteRestrictions(sentence: string, scope: Scope, speechAct: SpeechAct,
  observations: readonly QuoteClause[], start: number, end: number): QuoteClause[] {
  const text = outsideTitles(sentence);
  // 双方互动中，提问本身可能就是邀请或请求，不能一律当作对另一位行动的限制。
  const question = scope.rule.actorScope !== "mutual" && /[?？]\s*$/u.test(text);
  if (!observations.length && !speechAct && (conditionalRevision(text) || question) &&
      scope.mentions(text)) return [{ text, offset: 0 }];
  const result: QuoteClause[] = [];
  for (const part of sentence.matchAll(/[^，,]+/gu)) {
    const until = part.index + part[0].length;
    if (until <= start || end <= part.index) continue;
    // 已被判为询问、拒绝等可观察言行的本句，不能再拿其内嵌问题等作反证。
    if (observations.some(o => o.offset < until && o.offset + o.text.length > part.index)) continue;
    const clause = outsideTitles(part[0]);
    if (contradicts(clause, scope) && scope.mentions(clause)) result.push({ text: clause, offset: part.index });
  }
  return result;
}
