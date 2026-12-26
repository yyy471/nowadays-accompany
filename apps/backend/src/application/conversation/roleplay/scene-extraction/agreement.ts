import { requiresIndependentEvidence, sharesDetail, shortYes } from "../../../../domain/dialogue-fact-classifier.js";
import { recallTopics } from "../../../../domain/memory-query-tokens.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import { performedSpeech, scanPlayerInput } from "../../../../domain/player-input.js";
import { introducesExample } from "../time-scope.js";
import { agreementSchema, extractedPatch, type Agreement, type SceneExtractionInput, type SceneExtractionResult } from "./contract.js";
import { turnSources } from "./prompt.js";

const indirect = /转述|听说|原话|台词|排练|演练|假如|假设|要是|如果|心想|默念|心里|梦里|想象|说过|没说出口|玩笑|说反话|[他她]说[，：:]|据说|先别当真|不算答应/u;
const refusal = /不行|不可以|不成|不答应|不愿|不同意|没答应|没同意|不能答应|办不到|做不到|反悔|算了|再说|等等|考虑|看情况|未必|不一定|不确定|不想|[？?]|(?:但是|不过|可是|除非|前提是|还得|得先)/u;
const speechReversalOrCondition = /(?:但是|不过|可是|可我|只是|只不过|除非|除了|唯独|不包括|例外|不算|要等|得看|我还要|先看|未必|不一定|算了|反悔|偏要|瞒着|不答应|不同意|不愿意|不会|不能|不可|不行|不要|不告诉|不通知|不做|不管|不守|不遵守|没答应|没同意|别想)/u;
const leadingDan = /(?:^|[，,。！!；;\s])但/u;
const narrationDisqualifier = /摇头|敷衍|搪塞|嘲讽|冷笑|讥笑|讽刺|反讽|苦笑|拒绝|撤回承诺|言不由衷|心不在焉|随口应付|嘴上答应|并非真心|口是心非|另有打算|暗自|偷偷|假装|不会遵守|不遵守|并不打算|不打算|没打算|(?:违|毁|爽|背|破|弃|废)约|食言|反悔|变卦|作罢|改口|改主意|推翻|阳奉阴违|口头上|表面上|背地里|改为|改成|换成|反其道|另行打算|另作打算|假意答应|例外|偏要|瞒着/u;
const narrationBenignNegation = /不动声色|不紧不慢|不疾不徐|不由得?|不禁|不再犹豫|没多说|没再说|没有犹豫|不自觉|不急不缓|不慌不忙|毫不犹豫/gu;
// 剥离良性神态成语后，旁白中任意否定/无意/反悔标记均阻断正式约定成立（如“她决定不履行约定”）。
const narrationNegation = /(?:不|没|未|别|勿|非|无意|拒绝|否定|反悔|反感|厌恶)/u;
const narrationOtherSpeaker = /(?:路人|陌生人|旁人|别人|有人)[^，。！？\n]{0,6}(?:说|道|喊|插话|打断|反对|否认)/u;
const newScopeOrTime = /仅限|只限|只在|只有|仅在|只|仅|除了|例外|偏要|瞒着|偷偷|除非|前提|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|今[天日早晚]|明[天日早晚]|早上|早晨|上午|中午|下午|傍晚|晚上|白天|平时|家里|外面/gu;
const change = /取消|撤销|撤回|作废|不用再|不算数|改成|改为|改一下|改到|重新约/u;
const explicitCancel = /取消|撤销|撤回|作废|不算数/u;
const privacyOrProhibition = /不得|不许|不准|不要|不能|禁止|严禁|别把|别发|别传|别给|外传|转发|公开|发给|传给|只供|只能|只留|自己看|家里看|保密|私密|私下|仅限自己|仅限咱/u;
// 仅当新提议显式涉及传播/查看/公开发布/保密范围时，才视为改写隐私类旧约（排除“公开场合拍摄”“禁止摆拍”等拍摄规则）。
const privacyRewriteCue = /外传|转发|发给|传给|发出去|传出去|自己看|家里看|给谁看|谁看|保密|私密|私下|仅限自己|仅限咱|别发|别传|公开(?:发布|发出去|发给|晒|分享|展示|照片|合照)|(?:可以|允许|不再)公开(?=$|[，,。！!？?\s])/u;
const scheduleCue = /今[天日早晚]|明[天日早晚]|后天|大后天|周[一二三四五六日天末]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|下周|下个?月|月底|月初|月中|年底|年初|次日|隔天|[早清]上|早晨|清晨|上午|中午|下午|傍晚|晚上|夜间|半夜|几点|[0-9一二三四五六七八九十]+点|时间|日期|改期|改到|见面|碰面|出发|赴约|约在/u;
const redirectedRecipient = /(?:告诉|通知|发给|交给|转告|只给)(?:(?:你|您)的?(?:朋友|姐姐|妹妹|哥哥|弟弟|家人|同事|同伴|父母|老板|同学|亲戚|手下|别人|其他人|室友|邻居|熟人|老师|师父|徒弟)|(?!(?:你|您|我|咱们|我们)(?:$|一声|一下|一次|一声儿|这事|这件事|[，,。！!？?\s]))[\p{Script=Han}]{1,6})/u;
const terms = /约定|说定|说好|规矩|约好|约法|从今|以后|今后|往后|每次|只(?:供|能|限|在|给|许|用)|仅(?:在|供|限)|不许|不要再|别再|别把|先问|不得|别.{1,12}(?:给|出去|外传)/u;
const consent = /^(?:好[的呀啊吧]?|行[呀啊吧]?|可以|没问题|没意见|说定了|说好了|就这么定了?|一言为定|我(?:同意|答应你?|保证|承诺)|同意|答应你|听你的|按你说的)(?=[，,。！!、\s]|$)/u;
const fullConsent = /^(?:好[的呀啊吧]?|行[呀啊吧]?|可以|没问题|没意见|说定了|说好了|就这么定了?|一言为定|我(?:同意|答应你?|保证|承诺)|同意|答应你|听你的|按你说的)[。！!\s]*$/u;
// 阶段二 #9：允许应允后的纯确认短句（如“好。我记住了。”或动作夹断的“好。”*她点头。*“我记住了。”），
// 对每个台词段、动作段和拼接全句逐一拦截反转、例外、敷衍/搪塞、附加范围与他人插话。
const ackOnly = /^(?:我)?(?:记住了|记下了|知道了|明白了|懂了|会的|不会忘的?|绝不反悔|不反悔|一言为定|说定了|说好了|就这么定了?|就这么办|听你的|按你说的|没问题|放心吧?|拉钩|我答应你|我保证|我承诺)(?:[呀啊吧嘛呢了])*$/u;
const trailingConfirmTag = /[。！!]\s*(?:好吗|好不好|行吗|行不行|可以吗|成吗|怎么样|你说呢)[？?]$/u;
const unrelated = /^(?:以前|以后|下次|今后|往后|每次|我们|你们|可以|自己|对方|只限|只有|只在|只用|只是|取消|撤销|撤回|作废|重新|约好|约定|改成|改为|改到|改一下|办法|之前|现在|事情|规矩|不再|不用|说好|同意|答应|正式|一次|还是|不用再|不算数|安排|计划)$/u;
// 日期、时间、地点、泛化范围词不能单独作为取消或修改旧约定的唯一依据。
const genericScope = /^(?:周[一二三四五六日天末]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|今[天日早晚]|明[天日早晚]|昨[天日早晚]|早[晨上]|上午|中午|下午|傍晚|晚上|夜间|半夜|每天|每日|每周|每月|每年|周末|平时|平日|白天|夜里|一直|总是|一起|单独|私下|当众|这里|那里|这边|那边|家里|外面|出门|回来|时候|时间|地方|之前|之后|以内|以外)$/u;

function agreementTargetKeys(quote: string): { keys: string[]; requireAll: boolean } {
  const rewrite = /^(.*?)(?:改成|改为|改到|改一下)/u.exec(quote);
  const target = rewrite
    ? rewrite[1]!
    : quote.replace(/取消|撤销|撤回|作废|不用再|不算数|重新约(?:定|好)?|的?(?:约定|规矩|安排|计划)/gu, " ");
  const raw = recallTopics(target).tokens;
  const words = raw.filter(t => t.length >= 2 && !unrelated.test(t) && !genericScope.test(t));
  // recallTopics 会把整句原样加入 tokens；存在细分词时只用核心实词匹配，避免连带时间词导致误伤或失配。
  const leaf = words.filter(t => !words.some(other => other !== t && other.length < t.length && t.includes(other)));
  return { keys: leaf.length ? leaf : words, requireAll: true };
}

function isPureConfirmation(part: string): boolean {
  const cleaned = part.replace(/^[，,、\s]+|[，,、。！!\s]+$/gu, "");
  if (!cleaned) return true;
  if (speechReversalOrCondition.test(cleaned) || leadingDan.test(cleaned)) return false;
  if (shortYes.test(cleaned) || fullConsent.test(cleaned) || ackOnly.test(cleaned)) return true;
  const clauses = cleaned.split(/[，,、]+/u).map(s => s.trim()).filter(Boolean);
  return clauses.length > 1 && clauses.every(clause =>
    !speechReversalOrCondition.test(clause) && !leadingDan.test(clause) &&
    (shortYes.test(clause) || fullConsent.test(clause) || ackOnly.test(clause)));
}

function introducesUnaskedRestriction(quote: string, clause: string): boolean {
  for (const match of clause.matchAll(newScopeOrTime)) {
    if (!quote.includes(match[0])) return true;
  }
  return false;
}

function validFirstTail(quote: string, tail: string): boolean {
  const cleaned = tail.replace(/^[，,、\s]+|[，,、。！!\s]+$/gu, "");
  if (!cleaned) return true;
  if (speechReversalOrCondition.test(cleaned) || leadingDan.test(cleaned) ||
      introducesUnaskedRestriction(quote, cleaned) || redirectedRecipient.test(cleaned)) return false;
  if (isPureConfirmation(cleaned)) return true;
  const quoteHasRestriction = /不|没|未|别|勿|禁|只|仅/u.test(quote);
  // 首句尾部按分句逐一验证，严禁借前半分句共享关键词放行后半分句夹带的“仅限周末”“只告诉阿南”等附加条件或对象替换。
  const clauses = cleaned.split(/[，,、]+/u).map(s => s.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => {
    if (speechReversalOrCondition.test(clause) || leadingDan.test(clause) ||
        introducesUnaskedRestriction(quote, clause) || redirectedRecipient.test(clause)) return false;
    if (isPureConfirmation(clause)) return true;
    if (!quoteHasRestriction && /(?:不|没|未|别|勿)/u.test(clause)) return false;
    return sharesDetail(quote, clause);
  });
}

/** 只重建有本轮双方直接发言作证的条件。旧关系原文不发给辅助模型，也不接受模型改写。 */
export function agreementText(input: SceneExtractionInput, sources: ReadonlyMap<string, string>, candidate: Agreement) {
  if (!input.preset.enabledBuiltinGroups.has("relationship_and_tone")) return;
  const { source, quote, reply } = candidate;
  const user = sources.get(source);
  const role = sources.get("R1");
  if (!user || !role || source !== "U" + input.userLines.length || !user.includes(quote)) return;
  // 同批前一条用户消息若声明了转述、排练、台词、假设或引文前提，不能单独摘取末条消息升级为正式约定。
  const priorUserLines = input.userLines.slice(0, -1);
  if (priorUserLines.some(line => introducesExample(line) || indirect.test(line) || /剧本|假装|开玩笑/u.test(line))) return;
  const spans = scanPlayerInput(user);
  const direct = spans.some(p => p.marked) ? performedSpeech(user) : spans;
  const speech = direct?.filter(p => p.kind === "speech");
  const segments = segmentMessage(role, "chat", [], input.roleName);
  const spoken = segments.filter(p => p.kind === "speech");
  const narrations = segments.filter(p => p.kind !== "speech").map(p => p.text).join(" ");
  if (speech?.length !== 1 || speech[0]!.text !== quote) return;
  if (spoken.length === 0 || spoken.length > 3 || spoken.some(p => p.otherSpeaker)) return;
  const firstSpoken = spoken[0]!.text;
  const joinedSpoken = spoken.map(p => p.text).join("");
  // 单段 reply 仅允许匹配首个且本身已构成完整应允的台词段（防止“没”*她顿了一下*“问题”被截取成“没”）。
  const firstSegmentCompleteConsent = shortYes.test(firstSpoken) || consent.test(firstSpoken);
  const matchedFirstSegment = role.includes(reply) && reply === firstSpoken && firstSegmentCompleteConsent;
  const matchedJoined = reply === joinedSpoken && (spoken.length > 1 || role.includes(reply));
  if (!matchedFirstSegment && !matchedJoined) return;
  const cleanedNarration = narrations.replace(narrationBenignNegation, "");
  if (indirect.test(user + role) || refusal.test(role) ||
      speechReversalOrCondition.test(role) ||
      narrationDisqualifier.test(role) || narrationNegation.test(cleanedNarration) ||
      redirectedRecipient.test(cleanedNarration) ||
      introducesUnaskedRestriction(quote, cleanedNarration) ||
      narrationOtherSpeaker.test(narrations) ||
      requiresIndependentEvidence(quote + joinedSpoken) ||
      (/[？?]/u.test(quote) && !/(?:好吗|好不好|行吗|行不行|可以吗|怎么样|成吗|你说呢)[？?]$/u.test(quote)) ||
      /[“”「」『』"]|还记得|有没有|你说过|是不是|没约|不同意|不答应|为何|为什么|什么时候|怎么办|谁说|未确认|不想/u.test(quote) ||
      (!terms.test(quote) && !change.test(quote))) return;
  // 逐段及全句核验 R1 所有台词，防止用动作或引号隔开“除了/例外/不会”等条件反转。
  for (const seg of spoken) {
    if (refusal.test(seg.text) || speechReversalOrCondition.test(seg.text) || leadingDan.test(seg.text) || /[？?]/u.test(seg.text)) return;
  }
  if (speechReversalOrCondition.test(joinedSpoken) || leadingDan.test(joinedSpoken) || /[？?]/u.test(joinedSpoken)) return;
  const sentences = joinedSpoken.split(/[。！!？?]+/u).map(s => s.trim()).filter(Boolean);
  if (sentences.length === 0 || sentences.length > 3) return;
  const first = sentences[0]!;
  if (!(shortYes.test(first) || consent.test(first))) return;
  const firstTail = first.replace(consent, "").replace(/^[，,、\s]+|[。！!\s]+$/gu, "");
  if (firstTail && !shortYes.test(first) && !validFirstTail(quote, firstTail)) return;
  // 后续句（第 2/3 句）只允许无条件纯确认短句，不能仅靠共享关键词放行带否定或例外的子句。
  if (sentences.slice(1).some(part => !isPureConfirmation(part))) return;
  // 允许用户提议末尾附带一句确认问句（如“以后出门前先告诉我。好不好？”），仍拒绝捆绑多件无关事项的长句。
  const quoteCore = quote.replace(trailingConfirmTag, "");
  if (/[。！!？?]./u.test(quoteCore)) return;
  const old = input.scene.relationshipAndTone.relationshipDynamics;
  const lines = old ? old.split("\n") : [];
  const record = "双方说定（用户提议「" + quote + "」，角色应允「" + reply + "」）";
  if (lines.includes(record)) return;
  if (change.test(quote)) {
    // 结构性防误删：
    // 1) 旧约属于隐私/传播限制类（不得/不许/不准/只能/禁止/外传/转发等）时，仅允许被“明确取消”或“同样改写隐私/限制范围且非改期”的提议替换；
    // 2) 改期类请求（改到/改期/重新约/改时间或带日程词的改成/改为）只允许替换明确具备日程语义且非隐私限制的旧约。
    const { keys, requireAll } = agreementTargetKeys(quote);
    if (!keys.length) return;
    const isRewrite = /(?:改成|改为|改一下|改到|重新约)/u.test(quote);
    const isCancel = !isRewrite && (explicitCancel.test(quote) || (/不用再/u.test(quote) && privacyRewriteCue.test(quote)));
    const isTimeChange = /(?:改到|改期|重新约|换个?时间|改时间)/u.test(quote) ||
      (/(?:改成|改为|改一下)/u.test(quote) && scheduleCue.test(quote));
    const isPrivacyRewrite = !isTimeChange && privacyRewriteCue.test(quote);
    const hits = lines.filter(line => {
      if (!/说定|说好|约定|约好|商定/u.test(line)) return false;
      const lineIsPrivacy = privacyOrProhibition.test(line);
      if (lineIsPrivacy && !isCancel && !isPrivacyRewrite) return false;
      if (isTimeChange && (!scheduleCue.test(line) || lineIsPrivacy)) return false;
      return requireAll ? keys.every(t => line.includes(t)) : keys.some(t => line.includes(t));
    });
    if (hits.length !== 1 || /[；;]|[。！!？?].+/.test(hits[0]!) && !hits[0]!.startsWith("双方说定（用户提议「")) return;
    lines.splice(lines.indexOf(hits[0]!), 1);
  }
  const value = [...lines, record].join("\n");
  return value.length <= 800 ? value : undefined;
}

/** 保持原场记补丁白名单。只有现场重新核过的约定可以额外写入关系字段。 */
export function checkedExtraction(input: SceneExtractionInput, result: SceneExtractionResult) {
  const patch = result.patch;
  const dynamics = patch?.relationshipAndTone?.relationshipDynamics;
  if (dynamics === undefined || !patch) return extractedPatch.safeParse(patch).data;
  const agreement = agreementSchema.safeParse(result.agreement).data;
  const sources = turnSources(input);
  if (!agreement || !sources || dynamics !== agreementText(input, sources, agreement)) return;
  const { relationshipDynamics: _terms, ...rest } = patch.relationshipAndTone!;
  const verified = extractedPatch.safeParse({ ...patch, relationshipAndTone: Object.keys(rest).length ? rest : undefined });
  if (verified.success) return { ...verified.data, relationshipAndTone: { ...verified.data.relationshipAndTone, relationshipDynamics: dynamics } };
}
