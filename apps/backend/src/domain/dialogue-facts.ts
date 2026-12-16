import type { ConversationMessageView } from "./conversation.js";
import { containsReportedSpeech, segmentMessage } from "./message-segments.js";

/** 每份证据只证明原句覆盖的范围。发言者与实际行动者不必是同一人。 */
export interface FactSource {
  readonly messageId: string;
  readonly sequence: number;
  readonly channel: "scene" | "phone";
  readonly speaker: "user" | "assistant";
  readonly quote: string;
  readonly form: "input" | "speech" | "performance";
}

export interface DialogueFact {
  readonly source: FactSource;
  readonly statement: "proposal" | "intention" | "limit" | "revision" | "report" | "hearsay" | "relayed" | "hypothesis" | "question" | "statement";
  readonly commitment: "unknown" | "accepted" | "limited" | "declined" | "conditional" | "withdrawn";
  readonly action: "unknown" | "started" | "observed";
  readonly result: "unknown" | "confirmed" | "negative";
  /** 仅指相邻且无歧义的提议。接受范围永远取答复中实际说出的部分。 */
  readonly proposalSequence?: number;
  /** 只连接无歧义的相邻应答，不把另一方事后的复述当回执。 */
  readonly responseSequence?: number;
  /** 同一方后来有限定或修订时，旧承诺保留为历史，不擅自判定撤销的是哪一件事。 */
  readonly recheckAt?: number;
}

export interface DialogueFactState {
  readonly windowId: string;
  readonly through: number;
  readonly records: readonly DialogueFact[];
  /** 最后一次角色发言与本轮之间没有对方的新输入。原话无法安全摘取时仍能保留这个顺序。 */
  readonly lastReply?: Pick<FactSource, "messageId" | "sequence" | "channel">;
  /** 此后的承诺、执行和结果没有观测值，不能用最后一个状态外推。 */
  readonly gap: { readonly after: number; readonly action: "unknown"; readonly result: "unknown" } | null;
}

type Status = Omit<DialogueFact, "source" | "proposalSequence">;
const unknown: Status = { statement: "statement", commitment: "unknown", action: "unknown", result: "unknown" };
const hypothetical = /假如|假设|假装|要是|演练|台词|排练时|\b(?:pretend|suppose|hypothetically)\b/iu;
const hearsay = /听说|据说|传言|据称|据传|听.{0,12}(?:讲|说|提)|\b(?:reportedly|rumou?r|heard that)\b/iu;
const relayed = /(?:回信|回电|回复|答复|通知|来信|回函|回执|邮件)(?:里|中|上)?(?:说|写|明确|表示|确认|[：:])|\b(?:replied|responded)\b/iu;
const reported = /[“「『‘"”」』’\n]|(?<!\d)[：:]|(?:说[，,]|[^我]说(?:我|他|她)|告诉我|提到|通知我|来信|(?:收到|发来).{0,12}(?:消息|通知|短信|邮件|来信)|转述|原话|转发|引用|声称|说过|他(?:们)?说|她(?:们)?说|写道|\bsaid\b)/iu;
const speculation = /可能|也许|大概|或许|好像|未必|不一定|不确定|\b(?:maybe|might|perhaps)\b/iu;
const contingent = /(?:如果|除非|要等|只有|还得|也得|得先|得看|的话|看情况|前提|条件是|取决于|先问|能不能|尚待|等到|再说|有空才|\b(?:if|unless|until)\b)/iu;
const revision = /(?:改主意|改口|撤回|作废|更正|取消|反悔|不算数|说错|改成|改为|改到|改在|以.{1,20}为准|当我没说|\b(?:instead|cancel|correction|changed my mind)\b)/iu;
const limit = /(?:(?:^|我|[，,。])(?:只|仅)(?!要|有)|不管|不含|不包括|不负责|不许|不准|禁止|先别|暂不|别再|不要|不必|不用|仅限|\b(?:only|except)\b)/iu;
// 相邻的短答只挂接明确请求。能力、经历问句中的“能”“去过”本身不构成邀请。
const request = /(?:你(?:们)?(?:能|可以|愿意|来|去)?(?:帮|替|负责|代为|陪|来一趟)|你(?:能|可以|愿意)[^。？?]{0,12}(?:来|参加|过来)吗|请你|麻烦你|要不要一起|要不咱们|\b(?:can|will|would|could) you (?:please|help|join|take care of)\b)/iu;
const negative = /(?:没|不|非|未(?!来)|无法|拒绝|\b(?:no|not|never|didn't|haven't|can't|cannot)\b)/iu;
const intention = /(?:打算|准备|计划|我想|希望|我会|我将|回头|到时|明天|下周|以后|决定要|等会儿|待会儿|\b(?:plan|intend|want|will|tomorrow)\b)/iu;
const agrees = /^(?:我(?:只|仅)?(?:答应|负责|承诺|愿意|同意)(?!你|他|她|让|过|的)|我只管|交给我(?:吧|了)?[。！!]?$|i (?:agree|promise|accept)\b)/iu;
const shortYes = /^(?:好[啊呀吧的]?|行[啊呀吧]?|可以|没问题|同意|就这么定|yes|ok(?:ay)?)[。.!！]?$/iu;
const refuses = /^(?:我(?:还是)?(?:去不了|来不了|不去了|不来了|不同意|不答应|不愿意|拒绝|退出|办不到|做不到|不接|不干了)|不行|算了|no\b|i (?:refuse|decline)\b)/iu;
const direct = /^(?:我(?:们)?(?:当面|当场|亲手|已经|刚|正在|开始|查过|亲眼|把)|咱俩(?:刚|已经|当面)|我和你(?:刚|已经|当面)|i (?:just|have|am)\b)/iu;
const present = /^(?:当面|当场|亲眼|亲手|当着.{1,10}的面|就在你面前|in front of us)/iu;

/** 只标注有足够表面证据的类型。复合句宁可保留限定和原文，也不从中截出一句肯定。 */
function classify(source: FactSource, responding: boolean): Status {
  const s = source.quote.trim();
  // 传达了明确答复和只听到传闻，二者都不等于亲历；前者仍能回答“对方怎么说”。
  if (hypothetical.test(s)) return { ...unknown, statement: "hypothesis" };
  const question = /[?？]|(?:吗|么|呢)[。！!]?$/u.test(s);
  if (hearsay.test(s)) {
    return { ...unknown, statement: question && !/[，,。；;！!]/u.test(s) ? "question" : "hearsay" };
  }
  if (relayed.test(s) && !/[?？]/u.test(s) && !contingent.test(s) && !speculation.test(s)) return { ...unknown, statement: "relayed" };
  if (reported.test(s) || relayed.test(s) || containsReportedSpeech(s)) return { ...unknown, statement: "report" };
  // 未遂、将要发生或反语不能支持任一肯定状态。
  if (/差(?:一)?点|险些|几乎|刚要|正要|还差|差不多|才怪|才有鬼|开玩笑|怎么会|\b(?:almost|nearly|about to)\b/iu.test(s)) return unknown;
  if (source.form === "performance") {
    // 只标记本人当下确实演出的动作。另一人的反应、未演出的后果不能从旁白中继承。
    if (!/^我(?:把|将|正在|开始|亲手)/u.test(s) || negative.test(s) || contingent.test(s) || speculation.test(s) || intention.test(s) ||
        /之前|昨天|曾经|早就|上次|当时|已经|你|他|她|别人|对方|[，,；;？?]|[。.!！]./u.test(s)) return unknown;
    return { ...unknown, action: /正在|开始/u.test(s) ? "started" : "observed" };
  }
  if (question) return { ...unknown, statement: request.test(s) ? "proposal" : "question" };
  if (revision.test(s) || refuses.test(s)) {
    return { ...unknown, statement: "revision", commitment: refuses.test(s) ? "declined" :
      /^我(?:撤回|取消|反悔|改主意)/u.test(s) ? "withdrawn" : "unknown" };
  }
  if (contingent.test(s)) return { ...unknown, statement: "limit", commitment: "conditional" };
  // 闲谈中的猜测不代表某件事存在履约前提。说话人含糊地收回自己的应允时仍保留限定。
  if (speculation.test(s) || /有没有|是否|一下|不清楚|不能确定|不了|还要|但愿|希望能|并非|不是说/u.test(s)) {
    return limit.test(s) || agrees.test(s) ? { ...unknown, statement: "limit" } : unknown;
  }
  const limited = limit.test(s);
  if ((responding && shortYes.test(s)) || (agrees.test(s) && !negative.test(s) && !/但是|不过|可是|要看/u.test(s))) {
    return { ...unknown, commitment: limited ? "limited" : "accepted" };
  }
  if (limited && agrees.test(s) && !negative.test(s.split(/[，。！,!\n]/u, 1)[0]!)) {
    return { ...unknown, statement: "limit", commitment: "limited" };
  }
  if (limited) return { ...unknown, statement: "limit" };
  if (/^(?:请你|麻烦你|能否|要不|你帮我)/u.test(s)) return { ...unknown, statement: "proposal" };
  if (intention.test(s)) return { ...unknown, statement: "intention" };
  // 本人台词可以表态，但不能自行证实跳过的行动。远程陈述不能替代眼前见证。
  if (source.speaker !== "user" || source.channel !== "scene") return unknown;
  if (/^[^，,。.!！；;]{0,20}当着(?:你我|咱俩|我们(?:俩)?|你和我|我和你)的面[^，,。.!！；;]+了/u.test(s) && !negative.test(s)) {
    return { ...unknown, action: "observed" };
  }
  if (!direct.test(s) && !present.test(s)) return unknown;
  if (/[。.!！；;]./u.test(s)) return unknown;
  if (negative.test(s)) {
    return /(?:我(?:刚|已经)(?:确认|查过|核实)|亲眼确认)[^。！？]{0,20}(?:没有|尚未|并未)/u.test(s)
      ? { ...unknown, result: "negative" } : unknown;
  }
  if (/^(?:我(?:刚|已经)(?:确认|核实)(?:了|过)|(?:我们?)?亲眼确认|我们?(?:已经|刚)(?:核对无误|确认无误|完成|办妥|做完))/u.test(s)) {
    return { ...unknown, result: "confirmed" };
  }
  if (/[，,]/u.test(s)) return unknown;
  if (/正在|刚开始|开始了|着手|进行中/iu.test(s)) return { ...unknown, action: "started" };
  if (/(?:已[经把将]|刚刚|完毕|妥了|了|过了|i (?:just|have)\b)/iu.test(s)) return { ...unknown, action: "observed" };
  return unknown;
}

function sourceOf(m: ConversationMessageView): FactSource | undefined {
  const { messageId, sequence, sender: speaker, content } = m;
  const channel = m.channel ?? "scene";
  const origin = { messageId, sequence, speaker, channel };
  if (speaker === "user") return { ...origin, quote: content, form: "input" };
  if (content.length > 160 || containsReportedSpeech(content)) return;
  const quote = content.trim();
  if (channel === "phone") return { ...origin, quote, form: "speech" };
  const parts = segmentMessage(content, /[“「『"]/u.test(content) ? "story" : "chat");
  if (!parts.length || parts.some(p => p.otherSpeaker)) return;
  if (parts.length === 1 && parts[0]!.kind === "narration" && quote === "*" + parts[0]!.text + "*") {
    return { ...origin, quote: parts[0]!.text, form: "performance" };
  }
  if (parts.some(p => p.kind !== "speech")) return;
  const first = parts[0]!.startOffset;
  const last = parts.at(-1)!.endOffset;
  // 多句可以保留；多段混写、括号条件及嵌套转述不可摘取其中一段认作承诺。
  if (parts.some((p, i) => i > 0 && content.slice(parts[i - 1]!.endOffset, p.startOffset).trim())) return;
  return { ...origin, quote: content.slice(first, last), form: "speech" };
}

/** 原文是唯一持久来源。重放时只按消息顺序关联一问一答，不按同名物件合并两件事。 */
export function replayDialogueFacts(windowId: string, messages: readonly ConversationMessageView[],
  gap: boolean): DialogueFactState {
  const sources: FactSource[] = [];
  const end = messages.at(-1)?.sequence ?? 0;
  let includeAssistant = true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.windowId !== windowId || m.sequence !== end - (messages.length - 1 - i) || m.references?.length ||
        m.attachments?.length || !m.content.trim() || m.status !== (m.sender === "user" ? "received" : "completed")) break;
    if (m.sender === "user" && m.content.length > 280) break;
    // 不可安全摘录的本人发言可能正是一次撤回，不单独重提之前的本人立场。
    if (!includeAssistant && m.sender === "assistant") continue;
    const source = sourceOf(m);
    if (source) sources.unshift(source);
    else includeAssistant = false;
  }
  const records: DialogueFact[] = [];
  for (const source of sources) {
    const last = records.at(-1);
    const responding = last?.statement === "proposal" && last.source.sequence + 1 === source.sequence &&
      last.source.speaker !== source.speaker && !/还是|或者|以及|另外|顺便|[。！!；;]|\bor\b/iu.test(last.source.quote) &&
      /(?:吗|行不行|好不好)[?？]?$|^(?:can|will|could|would) you\b/iu.test(last.source.quote.trim()) &&
      (last.source.quote.match(/[？?]/gu)?.length ?? 0) <= 1;
    const status = classify(source, responding);
    if (status.statement === "revision" || status.statement === "limit" || status.commitment === "limited") {
      for (const [i, earlier] of records.entries()) {
        if (source.speaker !== earlier.source.speaker || earlier.recheckAt !== undefined ||
            (earlier.commitment !== "accepted" && earlier.commitment !== "limited")) continue;
        records[i] = { ...earlier, recheckAt: source.sequence };
      }
    }
    if (responding && shortYes.test(source.quote.trim()) && status.commitment === "accepted") {
      records[records.length - 1] = { ...last, responseSequence: source.sequence };
      records.push({ source, ...status, proposalSequence: last.source.sequence });
    } else records.push({ source, ...status });
  }
  const last = messages.at(-1);
  return { windowId, through: end, records,
    ...(last?.windowId === windowId && last.sender === "assistant" && last.status === "completed"
      ? { lastReply: { messageId: last.messageId, sequence: last.sequence, channel: last.channel ?? "scene" } } : {}),
    gap: gap ? { after: end, action: "unknown", result: "unknown" } : null };
}
