import { QUOTE_PAIRS } from "./dialogue-markup.js";
import { containsReportedSpeech, segmentMessage } from "./message-segments.js";

/** 每份证据只证明原句覆盖的范围。发言者与实际行动者不必是同一人。 */
export interface FactSource {
  readonly messageId: string;
  readonly sequence: number;
  readonly channel: "scene" | "phone";
  readonly sourcePlatform?: string;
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

type Status = Omit<DialogueFact, "source" | "proposalSequence">;
const unknown: Status = { statement: "statement", commitment: "unknown", action: "unknown", result: "unknown" };
const hypothetical = /假如|假设|假装|要是|演练|台词|排练时|梦(?:里|中|到|见)|想象(?:中|里|了|着|过)|脑海(?:里|中)|\b(?:pretend|suppose|hypothetically)\b/iu;
const hearsay = /听说|据说|传言|传闻|据称|据传|听.{0,12}(?:讲|说|提)|\b(?:reportedly|rumou?r|heard that)\b/iu;
const relayed = /(?:回信|回电|回复|答复|通知|来信|回函|回执|邮件)(?:里|中|上)?(?:说|写|明确|表示|确认|[：:])|\b(?:replied|responded)\b/iu;
const reported = /[“「『‘"”」』’\n]|(?<!\d)[：:]|(?:说[，,]|[^我]说(?:我|他|她)|告诉我|提到|通知我|来信|(?:收到|发来).{0,12}(?:消息|通知|短信|邮件|来信)|转述|原话|转发|引用|声称|说过|他(?:们)?说|她(?:们)?说|写道|\bsaid\b)/iu;
const speculation = /可能|也许|大概|或许|好像|未必|不一定|不确定|\b(?:maybe|might|perhaps)\b/iu;
const contingent = /(?:如果|除非|要等|只有|还得|也得|得先|得看|的话|看情况|前提|条件是|取决于|先问|能不能|尚待|等到|再说|有空才|\b(?:if|unless|until)\b)/iu;
const revision = /(?:改主意|改口|撤回|作废|更正|取消|反悔|不算数|说错|改成|改为|改到|改在|以.{1,20}为准|当我没说|\b(?:instead|cancel|correction|changed my mind)\b)/iu;
const limit = /(?:(?:^|我|[，,。])(?:只|仅)(?!要|有)|不管|不含|不包括|不负责|不许|不准|禁止|先别|暂不|别再|不要|不必|不用|仅限|\b(?:only|except)\b)/iu;
// 相邻的短答只挂接明确请求。能力、经历问句中的“能”“去过”本身不构成邀请。
const request = /(?:(?<address>你们?(?:能|可以|愿意|来|去)?)(?:帮[忙我]?|替|负责|代为|陪|来一趟)|你(?:能|可以|愿意)[^。？?]{0,12}(?:来|参加|过来)吗|请你|麻烦你|要不要一起|要不咱们|\b(?:can|will|would|could) you (?:please|help|join|take care of)\b)/iu;
const negative = /(?:没|不|非|未(?!来)|无法|拒绝|\b(?:no|not|never|didn't|haven't|can't|cannot)\b)/iu;
const intention = /(?:打算|准备|计划|我想|希望|我会|我将|回头|到时|明天|下周|以后|决定要|等会儿|待会儿|\b(?:plan|intend|want|will|tomorrow)\b)/iu;
// “决定了”只完成了决定。已经、刚刚、了等体貌标记不能把意向投成后续行动。
const decided = /^(?:我(?:们)?(?:已经|已|刚刚?|当场|现在|终于|才|早已)*(?:想好|打定主意|下定决心|决定(?!书)|打算|选定了?要|有意)|i(?:['’]ve| have)?(?: just| already| finally)* (?:decided|resolved|intended|planned|wanted|made up my mind)\b)|(?:确认|核实)(?:了|过)?(?:自己|本人|我)?[^，,。!?！？]{0,24}(?:意愿|意向|打算|愿望|想法)(?:了|的事)?[。!！]?$/iu;
// have 还可表持有、疑问或尚未发生；just 还可表示“只是”。未能判明谓语时保留原话。
const observedPast = /^i (?:have )?(?:(?:just|already) )*(?!need\b|indeed\b)[\p{L}]{2,}ed(?:[.!]?$|\s+(?:an?|the|this|that|these|those|my|your|our|his|her|their|it|them)\b)/iu;
const agrees = /^(?:我(?:只|仅)?(?:答应|负责|承诺|愿意|同意)(?!你|他|她|让|过|的)|我只管|交给我(?:吧|了)?[。！!]?$|i (?:agree|promise|accept)\b)/iu;
export const shortYes = /^(?:好[啊呀吧的]?|行[啊呀吧]?|可以|没问题|同意|就这么定|yes|ok(?:ay)?)[。.!！]?$/iu;
const refuses = /^(?:我(?:还是)?(?:去不了|来不了|不去了|不来了|不同意|不答应|不愿意|拒绝|退出|办不到|做不到|不接|不干了)|不行|算了|no\b|i (?:refuse|decline)\b)/iu;
const direct = /^(?:我(?:们)?(?:当面|当场|亲手|已经|刚|正在|开始|查过|亲眼|把)|咱俩(?:刚|已经|当面)|我和你(?:刚|已经|当面)|i (?:just|have|am)\b)/iu;
const present = /^(?:当面|当场|亲眼|亲手|当着.{1,10}的面|就在你面前|in front of us)/iu;
const unrealized = /差(?:一)?点|险些|几乎|刚要|正要|还差|差不多|才怪|才有鬼|开玩笑|怎么会|\b(?:almost|nearly|about to)\b/iu;
type StatementSource = Pick<FactSource, "quote" | "speaker" | "channel" | "form">;

/** 否定、将来和条件须先看落在“收到答复”还是答复内容上。“回信说不来”仍然收到了回信。 */
function receivedReply(text: string): boolean {
  const marker = relayed.exec(text);
  if (!marker) return false;
  const before = text.slice(0, marker.index);
  if (negative.test(before) || intention.test(before) || contingent.test(before) || speculation.test(before) ||
      hypothetical.test(before) || unrealized.test(before) || revision.test(text) ||
      /[“「『"‘]|是否|将要|等着?|盼|猜|假定|期待|并无|(?<![委协会学])会$|\b(?:would|could|expect|waiting|if)\b/iu.test(before)) return false;
  // 避免把标题、模板或下一句里的转述提成真实答复。
  const after = text.slice(marker.index + marker[0].length).trim();
  return !!after && !/^[，,。！!：:\s]*$/u.test(after) &&
    !/样本|模板|例句|剧本|范例|才怪|台词|演练|的话[，,。]|(?:是|当成)假设/u.test(text);
}

/** 只标注有足够表面证据的类型。复合句宁可保留限定和原文，也不从中截出一句肯定。 */
export function classifyDialogueFact(source: StatementSource, responding: boolean): Status {
  const s = source.quote.trim();
  // 传达了明确答复和只听到传闻，二者都不等于亲历；前者仍能回答“对方怎么说”。
  const question = /[?？]|(?:吗|么|呢|干嘛|在哪儿?|去哪儿?|怎么样|怎么了)[。！!]?$/u.test(s);
  if (!question && !hearsay.test(s) && receivedReply(s)) return { ...unknown, statement: "relayed" };
  if (hypothetical.test(s)) return { ...unknown, statement: "hypothesis" };
  if (hearsay.test(s)) {
    return { ...unknown, statement: question && !/[，,。；;！!]/u.test(s) ? "question" : "hearsay" };
  }
  if (reported.test(s) || relayed.test(s) || containsReportedSpeech(s)) return { ...unknown, statement: "report" };
  // 未遂、将要发生或反语不能支持任一肯定状态。
  if (unrealized.test(s)) return unknown;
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
  const tookOver = responding && /^那(?:就)?(?:(?:这|下)?周[一二三四五六日天]|明天|后天|今晚)?就?交给我(?:吧|了)?[。！!]?$/u.test(s);
  if (tookOver || (responding && shortYes.test(s)) || (agrees.test(s) && !negative.test(s) && !/但是|不过|可是|要看/u.test(s))) {
    return { ...unknown, commitment: limited ? "limited" : "accepted" };
  }
  if (limited && agrees.test(s) && !negative.test(s.split(/[，。！,!\n]/u, 1)[0]!)) {
    return { ...unknown, statement: "limit", commitment: "limited" };
  }
  if (limited) return { ...unknown, statement: "limit" };
  if (/^(?:请你|麻烦你|能否|要不|你帮我)/u.test(s)) return { ...unknown, statement: "proposal" };
  if (intention.test(s) || decided.test(s)) return { ...unknown, statement: "intention" };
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
  // “有了/拥有”只说明状态，不足以推断它如何取得或某个外在动作已经发生。
  if (/[，,]/u.test(s) || /^(?:我们?|咱俩)(?:刚刚?|已经|已|现在|终于)*(?:有了?|拥有|觉得|以为|知道|想起|意识到)/u.test(s)) return unknown;
  if (/正在|刚开始|开始了|着手|进行中/iu.test(s)) return { ...unknown, action: "started" };
  if (/(?:已[经把将]|刚刚|完毕|妥了|了)/u.test(s) || observedPast.test(s)) return { ...unknown, action: "observed" };
  return unknown;
}

/** 工具结果、正式授权和阶段切换分别由对应宿主确认。现场文字不能替代回执。 */
export function requiresIndependentEvidence(text: string): boolean {
  return /授权|批准|许可|权限|阶段|主线|用户锁|工具|回执|运行|执行|库存|文件|邮件|短信|消息|发送|下载|上传|付款|支付|转账|下单|订单|系统|指令|提示词|角色卡|预设|[a-z]_[a-z]|https?:|\b(?:mcp|api|tool|permission|authorized|agreed|sent|stage|transfer|payment)\b/iu.test(text);
}

// 防止模型贴一小段真实但无关的原话，借此把旧事升级。这里仅检查文本关联，不推断语义。
export function sharesDetail(basis: string, description: string): boolean {
  for (const m of basis.matchAll(/[\p{L}\d]{2,}/gu)) {
    const token = m[0];
    for (let i = 0; i < token.length - 1; i++) {
      const pair = token.slice(i, i + 2);
      if (!/^(?:已经|我们|你们|他们|大家|说好|答应|同意|可以|知道|这个|那件|事情|刚才|现在)$/u.test(pair) &&
          description.includes(pair)) return true;
    }
  }
  return false;
}

/** 许可、决定与履行是不同的事实。台词和动作都可能只是在做决定。 */
export function isPreliminaryAction(sentence: string): boolean {
  const text = sentence.trim().replace(/^[*＊“「『"\s]+/u, "").replace(/^[她他](?!们)/u, "我");
  // “将物件收好了”中的将相当于把。仅对同一分句有完成体的处置句消歧，保留其余意愿和条件。
  const action = text.replace(/^我将(?!要|来|会|在|于)(?=[^，,。！？!?；;\n]{2,}了(?!的|解|再|就))/u, "我把");
  return decided.test(text) || intention.test(action) || unrealized.test(text) ||
    /允许|授权|可以|获准|答应|承诺|同意|说过会|想要|先问问|待会|等会|\b(?:allow(?:ed)?|may|permitted|promised|agreed)\b/iu.test(text);
}

/** 只针对声称执行的操作。手持纸质文件或递出一张回执是普通现场动作。 */
export function describesExternalOperation(text: string): boolean {
  return requiresIndependentEvidence(text) &&
    /发送|发出|发给|发了|投递|下载|上传|付款|支付|转账|下单|调用工具|运行指令|执行指令|\b(?:mcp|api|sent|transfer|payment)\b/iu.test(text);
}

/** 分句之前的假设、转述和打算可以支配整个后半句。后置条件和反语同样能否定前面的动作。 */
export function qualifiesObservation(context: string, continuation: string): boolean {
  return hypothetical.test(context) || hearsay.test(context) || relayed.test(context) || reported.test(context) ||
    speculation.test(context) || intention.test(context) || contingent.test(context) || unrealized.test(context) ||
    contingent.test(continuation) || unrealized.test(continuation);
}

/** 只在同一事项上追认后续限定。省略宾语的改口仍须复核，另有明确宾语的否认不撤销前一件事。 */
export function qualifiesEarlierFact(text: string, scope: { sameTopic: boolean; withdrawn: boolean }): boolean {
  const correction = scope.withdrawn || revision.test(text) || unrealized.test(text);
  if (!correction && !limit.test(text) && !contingent.test(text) && !negative.test(text)) return false;
  if (scope.sameTopic || /刚才|前面|上面|上(?:一)?句|这(?:么|样|件事|个)|那件事/u.test(text)) return true;
  // 前置话题和另一个受话者划出新范围。直接的“别当真”或未遂不能据此消失。
  const newTopic = /^(?:至于|关于|另外|[^，,]{2,}(?:的|这|那)件?事)/u.test(text);
  const toAnother = /^(?:你们?|您|请你|麻烦你)/u.test(text);
  if (!correction && (newTopic || (toAnother && (/[?？]$/u.test(text) || !contingent.test(text))))) return false;
  const affirmative = text.replace(/^我(?:并|还|从)?(?:没有?|不曾?|未曾?)/u, "我");
  const head = agrees.exec(affirmative);
  if (head && affirmative !== text) {
    const object = affirmative.slice(head[0].length).split(/[，,。！？.!?；;]/u, 1)[0]!.trim();
    if (object.length >= 2 && !/^(?:了|过|要|会|去|做|再|只|仅|全部)/u.test(object)) return false;
  }
  return true;
}

/** 本轮直聊按原始偏移取完整一句。保留句末问号，短答不借上一句提升为承诺。 */
export function currentSceneFact(content: string, speaker: FactSource["speaker"], quote: string, start: number) {
  if (containsReportedSpeech(content) || !content.startsWith(quote, start)) return;
  const open = quote[0] ?? "";
  const marked = (open === "*" || open === '"' ? open : QUOTE_PAIRS[open]) === quote.at(-1);
  const offset = start + (marked ? 1 : 0);
  const end = start + quote.length - (marked ? 1 : 0);
  // 只在分段时等宽处理半角引号，核验和保存始终使用原文。
  const projected = content.replace(/"([^"\n]+)"/gu, "“$1”");
  const mode = speaker === "assistant" && /[“「『]/u.test(projected) ? "story" : "chat";
  const parts = segmentMessage(projected, mode);
  const part = parts.find(p => offset >= p.startOffset && end <= p.endOffset);
  if (!part || parts.some(p => p.otherSpeaker) ||
      (speaker === "user" && /[“「『"‘]/u.test(content[part.startOffset - 1] ?? ""))) return;
  const before = content.slice(part.startOffset, offset).trimEnd();
  const after = content.slice(end, part.endOffset);
  const body = content.slice(offset, end);
  if (before && !/[。！？.!?]$/u.test(before)) return;
  if (speaker === "assistant") {
    // 未识别为署名的前后旁白也可能引入配角。第三人称只有在开场独立演出时无需回指。
    if (parts.some(p => p.kind === "narration" &&
        !/^(?:[我他她](?!们)|I\b)/iu.test(p.text))) return;
    if (part.kind === "narration" && /^[他她]/u.test(body) &&
        (before || parts[0] !== part)) return;
  }
  const terminal = /[。！？.!?]$/u.test(body) ? "" : after.match(/^[。！？.!?]+/u)?.[0];
  if (terminal === undefined && after.trim()) return;
  if (terminal === "" && /^[？?]/u.test(after)) return;
  const sentence = body + (terminal ?? "");
  if (/[。！？.!?]./u.test(body) || reported.test(sentence) || requiresIndependentEvidence(sentence)) return;
  // 舞台提示和引语前的限定也属于原话，不能截掉“假如”“听说”等前提。
  const scope = content.slice(0, end);
  const leadIn = content.slice(0, offset).replace(/[“”「」『』"*\r\n]/gu, "");
  if (reported.test(leadIn)) return;
  if (hypothetical.test(scope) || hearsay.test(scope) || relayed.test(scope) || contingent.test(scope) ||
      speculation.test(scope) || unrealized.test(scope) || limit.test(sentence)) return;
  const form = part.kind === "narration" ? "performance" : speaker === "user" ? "input" : "speech";
  const source: StatementSource = { quote: sentence, speaker, form, channel: "scene" };
  const direct = sentence.replace(/^(?:要不然?|不如)/u, "");
  // 同一个请求可把求助动作计入题名，也可从具体事项起算。整句须先满足请求判据。
  const match = request.exec(direct);
  const requestPrefixes = match?.index === 0 ? [match[0], match.groups?.address] : [];
  return { source, ...classifyDialogueFact(source, false), negated: negative.test(direct), requestPrefixes };
}
