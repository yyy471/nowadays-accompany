import { requiresIndependentEvidence, sharesDetail, shortYes } from "../../../../domain/dialogue-fact-classifier.js";
import { recallTopics } from "../../../../domain/memory-query-tokens.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import { performedSpeech, scanPlayerInput } from "../../../../domain/player-input.js";
import { introducesExample } from "../time-scope.js";
import { agreementSchema, extractedPatch, type Agreement, type SceneExtractionInput, type SceneExtractionResult } from "./contract.js";
import { turnSources } from "./prompt.js";

const indirect = /转述|听说|原话|台词|排练|演练|假如|假设|要是|如果|心想|默念|心里|梦里|想象|说过|没说出口|玩笑|说反话|[他她]说[，：:]|据说|先别当真|不算答应/u;
const refusal = /不行|不可以|不成|不答应|不愿|不同意|没答应|没同意|不能答应|办不到|做不到|反悔|算了|再说|等等|考虑|看情况|未必|不一定|不确定|不想|[？?]|(?:但是|不过|可是|除非|前提是|还得|得先)/u;
const change = /取消|撤销|撤回|作废|不用再|不算数|改成|改为|改一下|改到|重新约/u;
const terms = /约定|说定|说好|规矩|约好|约法|从今|以后|今后|往后|每次|只(?:供|能|限|在|给|许|用)|仅(?:在|供|限)|不许|不要再|别再|别把|先问|不得|别.{1,12}(?:给|出去|外传)/u;
const consent = /^(?:好[的呀啊吧]?|行[呀啊吧]?|可以|没问题|没意见|说定了|说好了|就这么定了?|一言为定|我(?:同意|答应你?|保证|承诺)|同意|答应你|听你的|按你说的)(?=[，,。！!、\s]|$)/u;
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
  return { keys: leaf.length ? leaf : words, requireAll: !/重新约/u.test(quote) };
}

/** 只重建有本轮双方直接发言作证的条件。旧关系原文不发给辅助模型，也不接受模型改写。 */
export function agreementText(input: SceneExtractionInput, sources: ReadonlyMap<string, string>, candidate: Agreement) {
  if (!input.preset.enabledBuiltinGroups.has("relationship_and_tone")) return;
  const { source, quote, reply } = candidate;
  const user = sources.get(source);
  const role = sources.get("R1");
  if (!user || !role || source !== "U" + input.userLines.length || !user.includes(quote) || !role.includes(reply)) return;
  // 同批前一条用户消息若声明了转述、排练、台词、假设或引文前提，不能单独摘取末条消息升级为正式约定。
  const priorUserLines = input.userLines.slice(0, -1);
  if (priorUserLines.some(line => introducesExample(line) || indirect.test(line) || /剧本|假装|开玩笑/u.test(line))) return;
  const spans = scanPlayerInput(user);
  const direct = spans.some(p => p.marked) ? performedSpeech(user) : spans;
  const speech = direct?.filter(p => p.kind === "speech");
  const spoken = segmentMessage(role, "chat", [], input.roleName).filter(p => p.kind === "speech");
  if (speech?.length !== 1 || speech[0]!.text !== quote || spoken.length !== 1 ||
      spoken[0]!.otherSpeaker || spoken[0]!.text !== reply) return;
  if (indirect.test(user + role) || refusal.test(role) || requiresIndependentEvidence(quote + reply) ||
      /摇头|敷衍|嘲讽|拒绝|撤回承诺|言不由衷/u.test(role) ||
      (/[？?]/u.test(quote) && !/(?:好吗|好不好|行吗|可以吗|怎么样|成吗)[？?]$/u.test(quote)) ||
      /[“”「」『』"]|还记得|有没有|你说过|是不是|没约|不同意|不答应|为何|为什么|什么时候|怎么办|谁说|未确认|不想/u.test(quote) ||
      (!terms.test(quote) && !change.test(quote)) || !(shortYes.test(reply) || consent.test(reply))) return;
  // 不能把另一件事的“好”挪来用，也不能只截掉应答后半句里的反悔。
  const detail = reply.replace(consent, "").replace(/^[，,、\s]+|[。！!\s]+$/gu, "");
  if (detail && !shortYes.test(reply) && !consent.test(detail) && !sharesDetail(quote, detail)) return;
  if (/[。！!？?]./u.test(quote) || /[。！!？?]./u.test(reply) || /[，,](?:但|可我|只是|只不过|要等|得看|我还要)/u.test(reply)) return;
  const old = input.scene.relationshipAndTone.relationshipDynamics;
  const lines = old ? old.split("\n") : [];
  const record = "双方说定（用户提议「" + quote + "」，角色应允「" + reply + "」）";
  if (lines.includes(record)) return;
  if (change.test(quote)) {
    // 仅替换能按核心事项唯一定位的完整一条约定。仅共享日期/时间/泛化词或无法唯一确定对象时直接拒绝覆盖。
    const { keys, requireAll } = agreementTargetKeys(quote);
    if (!keys.length) return;
    const hits = lines.filter(line =>
      /说定|说好|约定|约好|商定/u.test(line) &&
      (requireAll ? keys.every(t => line.includes(t)) : keys.some(t => line.includes(t))));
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
