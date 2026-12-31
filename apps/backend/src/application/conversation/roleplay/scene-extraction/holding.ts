import { scenePossession } from "../../../../domain/scene-ledger.js";

interface HoldingObservation {
  roleName: string | undefined;
  value: string;
  quote: string;
  sentence: string;
  previous: string;
  earlier: string;
  tail: string;
  implicitActor: boolean;
}

// 同一来源后文又有交付、脱手或放回时，当前引文不能证明轮末持有。不会反向推定交给了谁。
const lost = /[交递][给到]|[放搁][下回到在]|[立靠]在|丢下|松开|还给|交还|(?:脱|离)手|(?:离开|滑出|掉出).{0,4}手/u;
// “拿走另一件东西”不否定当前持物。只在同一物、明确回指或原物被拿走时停用。
function takenAway(value: string, tail: string): boolean {
  return tail.split("\n").some((clause, index) => {
    const take = /[抽拿收夺抢取]走/u.exec(clause);
    return !!take && (index === 0 && /被|从.*手/u.test(clause.slice(0, take.index)) ||
      clause.includes(value) || /[它这那]|手[中里上]/u.test(clause) || take.index === 0);
  });
}
const englishLoss = /\b(?:hand(?:s|ed)?\s+(?:it|them)\s+(?:over|to)|let(?:s)? go|(?:put|puts|set|sets|lay|lays|laid)\b.{1,28}\bdown|return(?:s|ed)?|drop(?:s|ped)?|gave|give[sn]?)\b/iu;
const adverb = /^(?:现在|目前|眼下|此刻|还|仍然?|一直|依然|依旧|正|就|都|已经?|紧紧|牢牢|稳稳|轻轻|又|刚刚?|顺手|伸手|小心|随手|地|\s)*/u;
const hand = /^(?:的)?(?:(?:左|右|双|两只?)?手(?:心?[中里上]|心)?|掌[中上]|指间)/u;
const take = /^(?:紧?握(?:住|着|紧|起)?|拿(?:着|起|住|回)?|抓(?:住|着|起|紧)|捧(?:着|住|起)?|持(?:有|着)?|[拎抱提攥捏夹托](?:着|住|起|紧)|接[过住回])/u;
const nounPrefix = /^(?:[我你您他她]的)?(?:[这那]?[一两几半]\p{Script=Han}{0,2}|[这那]\p{Script=Han}{0,2})?$/u;
const atHand = /^(?:握|拿|攥|捏|抓|捧|托)?在(.{1,48}?)(?:的)?(?:左|右|双|两只)?(?:手心?[中里上]|手心|掌[中上]|指间)(?:呢|了)?$/u;
const trim = (s: string) => s.replace(adverb, "");

/** 第三人刚出现时不能仅凭下句的“她”认领物品。只接受同段内有明确归属的指代。 */
function roleReference(name: string | undefined, earlier: string): boolean {
  if (!name) return false;
  const last = earlier.split(/[。！？.!?；;，,\n]+/u)
    .map(s => s.trim().replace(/^\*+|\*+$/gu, "").trim()).filter(Boolean).at(-1);
  return !last || last.startsWith(name) || /^(?:[我他她](?!们)|I\b|she\b|he\b)/iu.test(last);
}

function englishHolder(claim: HoldingObservation, line: string): boolean {
  if (!/\b(?:hands?|palm|hold|holds|holding|grip|grips|gripping)\b/iu.test(claim.quote)) return false;
  const name = claim.roleName?.toLowerCase();
  const sentence = line.toLowerCase().replaceAll("’", "'");
  const cut = sentence.lastIndexOf(".") + 1;
  const text = sentence.slice(cut).trim();
  const value = claim.value.toLowerCase();
  const where = text.indexOf(value);
  if (where < 0 || claim.previous.trim()) return false;
  const pronoun = roleReference(name, claim.earlier.toLowerCase() + sentence.slice(0, cut));
  const head = text.slice(0, where).trim(), end = text.slice(where + value.length).trim();
  // 只认当前持有，不从过去叙述、所有格或“手里曾有”推到现在。
  const locative = /^(?:is (?:still |now )?|remains |rests )in (.+?) (?:left |right )?(?:hands?|palm)$/u.exec(end);
  if (locative && /^(?:the|this|that|a|an|my|her|his|your|)$/u.test(head)) {
    const owner = locative[1];
    return owner === "my" || (!!name && owner === name + "'s") || (pronoun && (owner === "his" || owner === "her"));
  }
  const actor = /^(.+?)(?: (?:am|is)|'m|'s)? (?:still |now )?(?:hold|holds|holding|grip|grips|gripping)(?: (?:a|an|the|my|your|this|that|her|his))?$/u.exec(head)?.[1];
  if (!actor) return false;
  if (end && !/^while (?:you|i|we) .+$/u.test(end)) {
    const owner = /^in (my|his|her) (?:left |right )?hands?$/u.exec(end)?.[1];
    if (!owner || (owner === "my") !== (actor === "i")) return false;
  }
  return actor === "i" || actor === name || (pronoun && (actor === "he" || actor === "she"));
}

function chineseHolder(claim: HoldingObservation, line: string, at: number): boolean {
  const { roleName, value, quote, earlier, implicitActor } = claim;
  const head = trim(line.slice(0, at));
  const end = trim(line.slice(at + value.length));
  const principal = roleName && head.startsWith(roleName) ? roleName : /^(?:我|她|他)(?!们)/u.exec(head)?.[0];
  const own = (actor: string) => actor === "我" || actor === roleName ||
    (roleReference(roleName, earlier + claim.previous) && (actor === "他" || actor === "她"));

  // 宾语前置时，持有人由“在…手中”的宾语给出。介词前的物品所有者不能替代实际持有人。
  const state = atHand.exec(end);
  if (state) {
    if (!quote.includes(state[0])) return false;
    if (principal && own(principal) && /^(?:把|将)$/u.test(trim(head.slice(principal.length)))) {
      return state[1] === "自己" || state[1] === principal;
    }
    return nounPrefix.test(head) && own(state[1]!);
  }
  if (!scenePossession.test(quote)) return false;
  const after = roleName && end.startsWith(roleName) ? roleName : /^[我她他]/u.exec(end)?.[0];
  if (after && own(after) && nounPrefix.test(head)) {
    return /^(?:握|拿|捧|攥|抓|托|提|拎|捏)着[呢的]?$/u.test(trim(end.slice(after.length)));
  }
  if (!implicitActor || (principal ? !own(principal) : !roleReference(roleName, earlier + claim.previous))) return false;
  const action = trim(head.slice(principal?.length ?? 0));
  // “将…拿起”后置动作与“把手里…的物品展开”都能证明持有。看见、指给或要求他人取物不能作证。
  const disposal = /^(?:[抬伸举]起?[^把将你您他她]{0,8}手)?[把将](.{0,20})$/u.exec(action);
  if (disposal) {
    const modifier = disposal[1]!;
    const active = take.exec(end)?.[0];
    if (active && quote.includes(value + active) && (nounPrefix.test(modifier) ||
        /^[^我你他她您手]{1,10}[上中里边旁]的$/u.test(modifier))) return true;
    if (/^(?:[左右双]?手[中里]|掌中)(?:[^我你他她您手]{0,10}的)?$/u.test(modifier) &&
        /^(?:抖开|展开|摊开|翻开|转过|举起|抬起|握紧|攥紧|收紧)/u.test(end)) return true;
  }
  const palm = hand.exec(action);
  const verb = trim(action.slice(palm?.[0].length ?? 0));
  const predicate = take.exec(verb)?.[0] ?? (palm && /^[有是]/u.test(verb) ? verb[0] : undefined);
  if (!predicate || !nounPrefix.test(verb.slice(predicate.length))) return false;
  return !/^(?:的|被|交|递|放|搁|给|丢|扔|掉|滑|落|拿走|送出|松开|在.{1,22}手)/u.test(end);
}

/** 这里只核对来源本人在轮末的持物，不将目击、亲属或受让人混为说话人。 */
export function heldBySource(claim: HoldingObservation) {
  if (lost.test(claim.tail) || takenAway(claim.value, claim.tail) || englishLoss.test(claim.tail)) return false;
  const line = claim.sentence.trim().replace(/[。.!！\s*]+$/u, "");
  const at = line.indexOf(claim.value);
  if (at < 0 || line.indexOf(claim.value, at + 1) >= 0) return false;
  return /^[\p{Script=Latin}\s.'’-]+$/u.test(line)
    ? englishHolder(claim, line) : chineseHolder(claim, line, at);
}
