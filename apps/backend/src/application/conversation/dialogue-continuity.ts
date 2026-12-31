import type { ClaimedMessage, ConversationMessageView } from "../../domain/conversation.js";
import { messageOrigin, originName } from "../../domain/model.js";
import type { BuiltinSceneGroupKey } from "../../domain/dialogue-preset.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { personId } from "../../domain/scene-field-overlay.js";
import { describeGoalStep } from "../../domain/goal-evidence.js";
import { segmentMessage } from "../../domain/message-segments.js";
import { proposalLines } from "./role-decision.js";
import { memoryQueryTokens } from "../../domain/memory-query-tokens.js";
import { calendarArrival } from "../../domain/player-input.js";
import { correctionSignal } from "./recall-history-retrieval.js";

// 借前文只为找回短指代的所指，独立新话题不能被旧台词淹没。
const followUp = /^(?:那个呢|那件事呢|那后来呢|然后呢|后来呢|接着(?:说|讲)?|继续(?:说|讲)?|再说说|你刚(?:刚|才)说的(?:那个)?|what happened next|go on|tell me more|(?:那|所以)?(?:你|咱们|我们)?(?:还)?(?:记得|记不记得|忘了|认得|留着|想起|知道)(?:它|他|她|那(?:个|件事|次|天|时候|句话|件东西))|(?:它|他|她|那件事|那个|那天|那句话)(?:呢|还在|后来(?:呢|怎么了|怎么样了)|怎么样了|最后呢))[啊呀吧吗嘛呢了？?！!。.…，\s]*$/iu;

function clean(text: string, limit: number): string {
  const s = text.replace(/\s+/gu, " ").trim();
  if (s.length <= limit) return s;
  const head = Math.floor(limit * 0.36);
  // 保留开头的主体和末尾的新进展，避免拆开代理对。
  return s.slice(0, head).replace(/[\uD800-\uDBFF]$/u, "") + " " +
    s.slice(head + 1 - limit).replace(/^[\uDC00-\uDFFF]/u, "");
}

function words(message: ClaimedMessage): string {
  return [message.content, ...(message.attachments?.map(file => file.fileName) ?? [])].join(" ");
}

function committed(message: ConversationMessageView): boolean {
  return message.sender === "user" || message.status === "completed";
}

const boundaryCue = /(?:改主意|取消|作废|撤回|不算数|改[成为在去到]|以[^，。！？\n]{1,32}为准|说错了|别再|先别|请别|不必|不用|不要|别来|别去|不想|不同意|不愿意|别替我|别碰|别动|别按|别摸|别抱|放开我|松手|到此为止)/u;
const directRefusalCue = /(?:我拒绝|拒绝[你这那]|(?:^|[，,。！!？?\s“「『"])停(?:一下|一停|下|手|住)?(?=[！!，,。；;\s”」』"]|$)|住手|走开|滚开|离我远点|别(?:亲|吻|搂|抱|靠近|过来|碰|摸|动|按|抓|拉|扯|脱|逼|缠)|不要(?:碰|亲|吻|搂|靠近|过来|摸|抱)|(?:不准|不许)(?:碰|亲|吻|搂|抱|靠近|过来|动|这样)|放开|放手|够了|别这样)/u;

function hasBoundarySignal(text: string): boolean {
  const s = text.trim();
  return boundaryCue.test(s) || directRefusalCue.test(s);
}

export function possibleRevision(text: string): boolean {
  return hasBoundarySignal(text) || changedMind.test(text);
}

export function asksAboutOutcome(line: string): boolean {
  return /(?:[？?]|[吗呢么]|怎么|如何|到哪|有没有|哪[些件个]|说说|告诉)/u.test(line) &&
    /(?:结果|进展|成果|后续|处理|解决|做到|做完|办[成好完]|成功|完成|搞定|兑现|说好|说定|答应|约好|后来|最后|有消息|下文|怎么样了)/u.test(line);
}

/** 跳时不会把待办变成既成事实。提示所用的进度来自本轮开始时冻结的可见目标。 */
export function pendingProgressHint(goals: WindowSceneState["goals"], asking = true, direct = false): string {
  const active = goals.filter(g => g.status === "active").slice(-3);
  const pending = active.map(g => [g.title, g.lastStep && describeGoalStep(g.lastStep, direct), g.progress].filter(Boolean).join(" — "))
    .filter(value => value.length <= 150);
  const snapshot = pending.length ? "上次可核实到" + JSON.stringify(pending) + "。本轮新事实优先。" : "";
  const revised = direct && active.some(g => g.lastStep?.step === "declined" || g.lastStep?.step === "changed");
  const next = asking
    ? "先找最后一件确实发生的事，用自己的口气直接答到那里。" +
      (revised ? "若已拒绝、取消或改口，以最后的表态为准。" : "若只商量过，就说当时怎么商量、现在先做什么。")
    : "接新场景眼下的话题，不主动汇报旧任务。";
  return "【此刻的事实边界】" + snapshot + next +
    "时间过去只证明时间过去。空白期间谁接了差事、有没有去做、成败如何都要有明示。别用新编的回忆、第三人的反应或突然出现的成品替过去作证。" +
    (revised ? "不要沿用已经失效的约定。" : "可以在此刻亲自动手。");
}

/** 先完成归属与更正判定，预算选出历史后才知道哪些引文可以换成定位信息。 */
export interface HistoryQuoteProjection {
  messageIds: readonly string[];
  render(covered: (messageId: string) => boolean): string;
}

/** 跳过一段时间后，只用短而连续的用户发言辅助核对其行动。角色自己的叙述不列作对方的答复。 */
export function recentPlayerEvidence(recent: readonly ConversationMessageView[], query: string,
  project?: (projection: HistoryQuoteProjection) => void): string {
  if (!asksAboutOutcome(query) && !/(?:昨天|先前|之前|上回|上次|那天|刚才|说过|说的|约好|说好|说定)/u.test(query)) return "";
  const messages = recent.slice(-6);
  const quotes: string[] = [];
  for (const [i, m] of messages.entries()) {
    const prev = messages[i-1];
    if (prev && (prev.windowId !== m.windowId || prev.sequence + 1 !== m.sequence)) return "";
    if (m.sender === "assistant") {
      if (m.status !== "completed") return "";
      continue;
    }
    if (m.status !== "received" || m.references?.length || m.attachments?.length || !m.content.trim()) return "";
    quotes.push(m.content);
  }
  const text = JSON.stringify(quotes);
  if (!quotes.length || text.length > 200) return "";
  const last = messages.at(-1);
  const after = last?.sender === "assistant" ?
    "你最后一次发言之后，对方只有本轮新消息。你让对方做的事，找不到对方自己的回应，就只算你开过口。" : "";
  const users = messages.filter(m => m.sender === "user");
  const render = (covered: (id: string) => boolean) =>
    "【核对对方的行动】先前几条用户原话，仅作引文" +
    JSON.stringify(users.map(m => covered(m.messageId) ? { 已见历史序号: m.sequence } : m.content)) +
    "。连同新消息和更早的确证核对。" + after + "对方在场、愿意帮忙、带了东西，各自只证明这一步。";
  project?.({ messageIds: users.map(m => m.messageId), render });
  return render(() => false);
}

/** 提议也可能用陈述句。仅提示核对，既不预判对方答应了，也不替对方拒绝。 */
export function lastReplyProposed(recent: readonly ConversationMessageView[]): boolean {
  const last = recent.at(-1);
  if (!last || last.sender !== "assistant" || last.status !== "completed") return false;
  const text = last.content.slice(-2400);
  const cue = /[?？]|要不|可否|麻烦你|你(?:们)?(?:来|去|得|帮|负责|替|记得)|(?:帮|替)我|咱们就|说定了|说好了/u;
  if (last.channel === "phone") return cue.test(text);
  return segmentMessage(text, /[“「『"]/u.test(text) ? "story" : "chat")
    .some(s => s.kind === "speech" && !s.otherSpeaker && cue.test(s.text));
}

// 只有提议、请求或分工才可能需要回看双方的原话。普通问句仍由上一轮提醒处理。
const requestCue = /要不|可否|(?:麻烦你|拜托你)(?!了)|请你|(?<!帮|替|让|陪)你(?:们)?(?:能不能|愿不愿意|愿意|能否|可不可以|来|去|得|帮|负责|替|记得要)|(?<!知道|谢谢)(?:帮|替|陪)我|跟我(?:一起|来|去|走)|能帮忙|咱们就|一起.{0,12}[吗吧？?]|好不好|行不行/u;
const agreementCue = /说好|说定|约好|约定|谈妥|谈成|答应|应下|同意|承诺|保证过|商量好|分工|谁负责/u;
const changedMind = /不[去来干做接]|去不了|来不了|做不到|算了|反悔|退出|没空|再说吧|我决定了|就这么定|(?:我|还是|改成)不[^，。！？\n]{1,10}了/u;

export function mentionsAgreement(text: string): boolean {
  return agreementCue.test(text);
}

function agreementTerms(text: string): string[] {
  return memoryQueryTokens(text, "auto").filter(t => t.length >= 2 && t.length <= 16 &&
    !/^(?:我去|我来|我要|你想|自己|有人|事情|那件事|现在|还是|刚才|只有|可以|能不能|愿意|不肯|安排|负责|帮忙|到底|来着|好的|完了|今晚|晚上|上午|下午|明早|地方|第[一二三四五六七八九十\d]+)$/u.test(t) &&
    !requestCue.test(t) && !agreementCue.test(t));
}

function ownLines(m: ConversationMessageView): string[] {
  return proposalLines({ text: m.content, phone: m.channel === "phone" });
}

/** 历史原话只作定位。提醒核对回应和后来变更，不把关键词、临近发言或转述直接判作承诺。 */
export function agreementHint(recent: readonly ConversationMessageView[], pending: readonly string[],
  project?: (projection: HistoryQuoteProjection) => void): string {
  if (recent.length < 2 || !pending.length) return "";
  const query = pending.join(" ").slice(-500);
  // 没有词面命中时，只为不带明确对象的回问寻找唯一提议。“答应我一件事”本身不在追问旧事。
  const checking = agreementCue.test(query) && (/什么|来着|原话|怎么|谁|哪[些件个]/u.test(query) ||
    /^(?:那|所以|当时|之前|后来|你|我|到底|有没有)*(?:答应|同意|说好|说定|约好)[过了你我没]*[吗呢？?]+$/u.test(query));
  const negotiating = requestCue.test(query) || agreementCue.test(query) ||
    possibleRevision(query) || /谁|怎么|还要|愿不愿|哪[个件]|帮忙|安排|负责|行吗|[约陪]你|你.{0,5}来/u.test(query);
  const terms = agreementTerms(query);
  if (!checking && !terms.length) return "";
  // 短地名等可能被分词拆开。只有明确回问且双方原话和回问三处都有同一短词时才辅助排序。
  const anchors = checking ? [...query.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map(m => m[1]!)
    .filter(t => !/[你我他她它这那的了过着吗么谁]|今天|昨天|明天|之前|当时/u.test(t) && !agreementCue.test(t)) : [];
  // 只看当前对话周期内连续、完整的公开消息。断口可能恰好缺了一次改口。
  let start = recent.length;
  while (start > Math.max(0, recent.length - 60)) {
    const m = recent[start - 1]!;
    const next = recent[start];
    if (m.content.length > 2400 || (m.status !== "completed" && !(m.sender === "user" && m.status === "received")) ||
        (next && (m.windowId !== next.windowId || m.sequence + 1 !== next.sequence))) break;
    start--;
  }
  let choice: { index: number; line: string; score: number } | undefined;
  let ambiguous = false;
  for (let index = recent.length - 2; index >= start; index--) {
    const m = recent[index]!;
    if (m.sender === recent[index + 1]!.sender || !requestCue.test(m.content)) continue;
    for (const line of ownLines(m)) {
      if (!requestCue.test(line)) continue;
      const lower = line.toLowerCase();
      const matched = terms.filter(t => lower.includes(t));
      // 单个普通双字词容易碰巧重合。除非正在商量安排或核对约定，只取较具体的命中。
      const score = matched.length || (anchors.some(t => line.includes(t) && recent[index + 1]!.content.includes(t)) ? 0.5 : 0);
      if (!checking && (!score || (!negotiating && score === 1 && matched[0]!.length < 3))) continue;
      if (!choice || score > choice.score) {
        choice = { index, line, score };
        ambiguous = false;
      } else if (score === choice.score && score < 1 && choice.index !== index) ambiguous = true;
    }
  }
  if (!choice || ambiguous) return "";
  const { index, line } = choice;
  const asked = recent[index]!;
  const answer = recent[index + 1]!;
  const excerpt = (m: ConversationMessageView, text: string) =>
    [m.sender === "user" ? "用户" : "角色本人", originName(messageOrigin(m)), text];
  const reply = (m: ConversationMessageView) => m.sender === "user" ? m.content : ownLines(m).join("…");
  const spoken = reply(answer);
  if (!spoken.trim() || answer.references?.some(r => r.messageId !== asked.messageId)) return "";
  const lines = [excerpt(asked, reply(asked)), excerpt(answer, spoken)];
  const selected = [asked, answer];
  const subject = agreementTerms(line);
  let revisedAfterAnswer = false;
  for (let i = index + 2; i < recent.length; i++) {
    const m = recent[i]!;
    const linked = m.references?.some(r => r.messageId === asked.messageId || r.messageId === answer.messageId);
    const lower = m.content.toLowerCase();
    const same = subject.some(term => lower.includes(term));
    const revised = possibleRevision(m.content) || correctionSignal(m.content);
    const following = m.sender === answer.sender && i === index + 2;
    if (revised && !same && !linked && i > index + 2) return "";
    if (linked || revised || following || (m.sender === answer.sender && (same || agreementCue.test(m.content)))) {
      const text = reply(m);
      if (!text.trim() || lines.length >= 3 || (!linked && m.references?.length)) return "";
      revisedAfterAnswer = i === index + 2 && m.sender === asked.sender && !!revised;
      lines.push(excerpt(m, text));
      selected.push(m);
    }
  }
  // 整条保留后续回应，以免把「行，但……」截成无条件同意。
  // 长篇发言可只定位到本人提出请求的整句。其余话里若另有限定，宁可回看完整历史。
  if (JSON.stringify(lines).length > 180 && asked.sender === "assistant") {
    const pieces = ownLines(asked);
    const pos = pieces.indexOf(line);
    const limited = pieces.some((s, i) => i !== pos && (/只有|除非|仅限|前提|但是|条件/u.test(s) || (i > pos && possibleRevision(s))));
    lines[0] = excerpt(asked, line);
    if (limited || JSON.stringify(lines).length > 180) {
      // 本人刚在对方回应后调整要求，优先给出对方实际回应和自己的后续原话。
      if (!revisedAfterAnswer) return "";
      lines.shift();
      selected.shift();
    }
  }
  const quotes = JSON.stringify(lines);
  if (quotes.length > 180) return "";
  const render = (covered: (id: string) => boolean) => "【约定核对】旧话节选，仅供核对" +
    JSON.stringify(selected.map((m, i) => covered(m.messageId)
      ? excerpt(m, "见历史第" + m.sequence + "条") : lines[i])) +
    "。认下各自明确接受的范围和条件，后来改口优先。提议、转述、换话题都不算答应，答应也不等于做完。无需催问。";
  project?.({ messageIds: selected.map(m => m.messageId), render });
  return render(() => false);
}

/** 只提醒检查最后的约定，不重放原文，也不以关键词判定是否发生或撤销。 */
export function hasRecentBoundary(recent: readonly ConversationMessageView[]): boolean {
  return recent.filter(m => m.sender === "user").slice(-3).some(m => hasBoundarySignal(m.content));
}

/** 当前话轮只给演员语境线索。拒绝的是哪件事、对谁说、是否改口，由模型按原话判断。 */
export function interactionHint(lines: readonly string[], allowShortReply: boolean, checkFacts = false): string {
  const hints: string[] = [];
  if (checkFacts && lines.some(line => /我的|我[这那][^，。！？\s]{1,8}的|我自己|我家的|属于我|归我/u.test(line))) {
    hints.push("先辨清物主和动作的主语。玩家说的“我的”在你口中是“你的”。引述里的人称跟随原说话人，别照着玩家的第一人称重说一遍。");
  }
  if (checkFacts && lines.some(asksAboutOutcome)) {
    hints.push("若在问进展，答到有依据的最后一步。分别核对已经发生、只是商量过、还没消息的部分。中间经过若没演到，就让人物此刻去听、看、问，或说自己的打算。别替人补交付、回信、履约或成功的结果。");
  } else if (checkFacts && lines.some(line =>
    /[?？]|(?:吗|呢)[。…\s]*$/u.test(line) &&
    /(?:到底|究竟|说过|告诉过|记不记得|还记得|有没有|是否已经|已经.{0,12}了|(?:是|归|由)谁|谁(?:的|做|说|写|给|拿|去|来|先))/u.test(line))) {
    hints.push("若在追问过去，先按原话分清当事人和先后。只说自己能确认的那一部分。约好做的事、对外的说法，都不能证明后来真的做了。缺的那一段，用自己的口气问回去或保留猜测。");
  }
  if (lines.some(line => hasBoundarySignal(line))) {
    hints.push("分清当事人的话和引述。若有人刚拒绝或叫停，尊重他最后明确的意思，相关动作停在这里，另选合乎性格的做法。别把安静当同意。");
  }
  if (checkFacts && lines.some(line => /只(?:能|可|许|准|同意|愿意|允许|负责|答应|管)|仅限|仅允许|限于/u.test(line)) &&
      lines.some(line => /不(?:能|可|许|准|行|同意|愿意|允许|负责|答应|管|要|算|含|包括)|禁止|别再|也别/u.test(line))) {
    hints.push("这次答复带有限制。每一项都按当事人允许的范围来，你可以选择不接。即使换了做法，也别把对方排除的部分悄悄加回来，更不能替其他人放宽条件。");
  }
  if (allowShortReply && lines.some(line => /不想(?:再|多)?说话|说话都嫌累|让我静静|想静一静|安静一会|先别说话|不用回[答复]|不想聊/u.test(line))) {
    hints.push("若对方此刻想安静，这次正文留一拍就停。按原格式最多一句短话，免去追问和第二次收尾。");
  }
  return hints.join("");
}

const sceneDuration = String.raw`[几一二两三四五六七八九十\d]+(?:天|日|周|个?月|年)`;
const laterSceneCue = new RegExp([
  String.raw`^[*＊（(【\s]*(?:转眼间?[，,\s]*)?`,
  String.raw`(?:翌日|次日|隔天|第二(?:天|晚|日)|(?:又?过了|过去了|隔了)${sceneDuration}|${sceneDuration}(?:过去了|之?后))`,
  String.raw`(?:的?(?:一早|早晨|早上|上午|中午|下午|傍晚|晚上|清晨|夜里))?了?(?=[，,。.:：\s*＊）)】]|$)`,
].join(""), "u");

/** 只采信玩家明确写出的新一场。关掉应用过了一夜，或台词里安排明天，都不表示剧情跳时。 */
export function startsLaterScene(pending: readonly Pick<ClaimedMessage, "content">[]): boolean {
  return pending.some(({ content }) => {
    if (calendarArrival(content)) return true;
    const lead = content.trim().replace(/^【场景[：:]\s*/u, "【");
    const cue = laterSceneCue.exec(lead);
    if (!cue) return false;
    const rest = lead.slice(cue[0].length).trimStart();
    // 独立场记之后可以紧接问句。普通句则只看日期后的第一分句，避免把约见当作赴约。
    if (!rest || /^[*＊）)】。]/u.test(rest)) return true;
    const clause = rest.replace(/^[，,：:]\s*/u, "").split(/[，,。.!！\n]/u, 1)[0] ?? "";
    return !/(?:[？?]|记得(?:要|把|带|去|来)|提醒|打算|如果|假设|计划|要不要|想象|比如|台词|应该|会不会|到时候|再见|[吧吗呢]$|^(?:我|你|咱|大家)们?(?:将要?|还?会|想再|准备))/u.test(clause);
  });
}

/** 续写时从最近的已提交对话向前取材，给最后一问和最后一答分别留空间。 */
export function storyContextQuery(recent: readonly ConversationMessageView[]): string {
  const parts: string[] = [];
  let left = 500;
  for (const message of recent.filter(committed).slice(-6).reverse()) {
    const part = clean(message.content, Math.min(left, parts.length ? 210 : 285));
    if (!part) continue;
    parts.unshift(part);
    left -= part.length + 1;
    if (left < 12) break;
  }
  return parts.join(" ");
}

export function recallContextQuery(
  pending: readonly ClaimedMessage[], recent: readonly ConversationMessageView[], extraQuery: string,
): string {
  const parts = pending.slice().reverse().map(words);
  if (extraQuery) parts.push(extraQuery);
  else if (pending.length === 1 && !pending[0]?.attachments?.length && !pending[0]?.references?.length &&
      referringBack(pending[0]?.content ?? "")) {
    const ids = new Set(pending.map(message => message.messageId));
    const previous = recent.filter(message => committed(message) && !ids.has(message.messageId));
    // 一条长回复不应挤掉用户亲自提过的名称。
    for (const message of previous.slice(-2)) parts.push(clean(words(message), 220));
  }
  return parts.map(x => clean(x, 500)).filter(Boolean).join(" ").slice(0, 500).replace(/[\uD800-\uDBFF]$/u, "");
}

function referringBack(line: string): boolean {
  const text = line.trim();
  if (followUp.test(text)) return true;
  // 只承接缺少具体对象的回问，任何一句带上新的事物就让它自行检索。
  if (text.length > 64 || !/之前|当时|那时|最后|后来|上次|刚才|[这那](?:件|个|事|东西)/u.test(text) ||
      !/怎么|谁|哪|如何|结果|进展/u.test(text)) return false;
  const original = text.replace(/之前|当时|那时|最后|后来|上次|刚才|到底|究竟|来着|所以|现在|我们|你们|他们|咱们/gu, "");
  const subjects = original.replace(/怎么|如何|回事|东西|一步|情况|结果|进展|处理|解决|决定|安排|[你我他她它谁这那个件事哪儿里]/gu, "");
  return !subjects.replace(/[到说拿给管想办走做选定归是有在还样过着好了的啊呀吧吗嘛呢，,。？！?!…\s]/gu, "");
}

// 阶段二 #5：承接短回指追问（如“那票呢？”“那边周末开不开？”“后来呢？”），
// 仅作为低优先级 historical 来源补扫紧邻上一轮同渠道连续已提交消息，自动绕过带激活策略的世界书条目。
const worldbookDemonstrativeLead =
  /^(?:那边|那里|那儿|这边|这里|那家|那个|那件|那种|那班|那趟|那条|那处|那间|那座|那张|那本|那封|那位|它|他|她|刚才|刚刚|前面|上面)/u;
// 要求明确的疑问或省略追问结构，排除带句号的普通陈述句（如“她还在睡觉呢。”“她知道怎么回家。”）。
const worldbookInquiryCue =
  /(?:[？?]$|(?:呢|吗|嘛|么)[？?！!]*$|(?:怎么|如何|几点|多久|多少|在哪|哪儿|哪里|开不开|关没关|行不行|能不能|有没有)[^。]*[？?]?$)/u;
const worldbookDeclarativeStatement = /。$|(?:还在|正在|一直在|已经|知道|懂得|明白|觉得|认为)/u;
const worldbookBareNaEllipsis =
  /^那(?!今[天晚早]|明[天晚早]|昨[天晚早]|晚[上饭]|早[上饭]|中[午饭]|吃什么|算了|好吧|行吧|没事|没关系)[\p{Script=Han}\p{L}\p{N}]{1,8}(?:呢|吗|嘛|怎么(?:样|办|买|去|走)?|几点|多少钱?)[？?！!。]*$/u;
const worldbookTopicDrop = /(?:换个话题|不说(?:这个|那个|它|了)|不聊(?:这个|那个|它|了)|先不说)/u;

function stripMatchedQuotes(text: string): string {
  const s = text.trim();
  const pairs: readonly [string, string][] = [["“", "”"], ["「", "」"], ["『", "』"], ['"', '"']];
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close) && s.length > 2) return s.slice(1, -1).trim();
  }
  return s;
}

export function isWorldbookFollowUp(pending: readonly Pick<ClaimedMessage, "content">[]): boolean {
  if (pending.length !== 1 || startsLaterScene(pending)) return false;
  const text = stripMatchedQuotes(pending[0]?.content ?? "");
  if (!text || text.length > 48 || worldbookTopicDrop.test(text)) return false;
  // 带句号的陈述句（如“她还在呢。”“那边还在下雨呢。”）不触发历史回扫；显式问号或疑问助词“吗/嘛”结尾（即使省略问号）允许回扫。
  if (worldbookDeclarativeStatement.test(text) && !/[？?吗嘛]$/u.test(text)) return false;
  if (referringBack(text)) return true;
  if (worldbookBareNaEllipsis.test(text)) return true;
  return worldbookDemonstrativeLead.test(text) && worldbookInquiryCue.test(text);
}

function isDeliveredHistoryMessage(message: ConversationMessageView): boolean {
  return (message.sender === "user" && message.status === "received") ||
    (message.sender === "assistant" && message.status === "completed");
}

export function worldbookFollowUpSources(
  pending: readonly ClaimedMessage[],
  recent: readonly ConversationMessageView[],
  channel: "scene" | "phone",
): { text: string; priority: number; historical: true }[] {
  if (!isWorldbookFollowUp(pending)) return [];
  const pendingIds = new Set(pending.map(message => message.messageId));
  const pendingSeq = pending[0]?.sequence;
  // 按原始历史尾部逆序检查连续性：仅接受已收达的用户消息(received)与已完成回复(completed)，遇渠道切换或序号断口立即停止。
  const history = recent.filter(message => !pendingIds.has(message.messageId));
  if (history.length === 0) return [];
  const selected: ConversationMessageView[] = [];
  let expectedSeq = pendingSeq !== undefined ? pendingSeq - 1 : history.at(-1)!.sequence;
  for (let i = history.length - 1; i >= 0 && selected.length < 2; i--) {
    const message = history[i]!;
    if (!isDeliveredHistoryMessage(message)) break;
    if ((message.channel ?? "scene") !== channel) break;
    if (message.sequence !== expectedSeq) break;
    // 只取紧邻的上一轮（最多一条角色回复 + 其紧前一条用户原话），不跨轮拼入更早对话。
    if (selected.length === 1 && selected[0]!.sender === "user") break;
    if (selected.length === 1 && selected[0]!.sender === "assistant" && message.sender !== "user") break;
    selected.unshift(message);
    expectedSeq = message.sequence - 1;
  }
  const sources: { text: string; priority: number; historical: true }[] = [];
  for (const message of selected) {
    const text = clean(message.content, 240);
    if (!text) continue;
    sources.push({
      text,
      priority: message.sender === "user" ? 15 : 5,
      historical: true,
    });
  }
  return sources;
}

/** 近期几次回答都提到同一件事，又换了话题时弱化惯性。只发节奏提示，避免重复注入旧事本身。 */
export function keepsReturningToTopic(replies: readonly string[], pending: readonly string[]): boolean {
  const incoming = pending.join(" ").trim();
  if (replies.length < 2 || incoming.length < 5 || referringBack(incoming)) return false;
  const spoken = (reply: string) => {
    const sample = reply.slice(0, 1600);
    return segmentMessage(sample, /[“「『"]/u.test(sample) ? "story" : "chat")
      .filter(s => s.kind === "speech" && !s.otherSpeaker).map(s => s.text).join(" ").toLowerCase();
  };
  const last = spoken(replies.at(-1)!);
  const previous = spoken(replies.at(-2)!);
  // 同一个词独立成句和嵌在长句里时分词可能不同。两个互相包含的词只算一次。
  const repeated: string[] = [];
  for (const term of memoryQueryTokens(last, "auto")) {
    if (term.length < 2 || term.length > 12 || !previous.includes(term)) continue;
    if (!repeated.some(t => t.includes(term) || term.includes(t))) repeated.push(term);
  }
  const query = incoming.toLowerCase();
  return repeated.length >= 2 && !repeated.some(term => query.includes(term));
}

/** 手机只承接本人知道的关系余波。位置、服饰、他人潜台词等绝不跟入。 */
export function phoneRelationshipHint(
  scene: WindowSceneState, enabled: ReadonlySet<BuiltinSceneGroupKey> | undefined, role: string,
  emotionalResidue?: string,
): string {
  const own = (!enabled || enabled.has("present_and_spatial"))
    ? scene.present.find(p => p.kind === "role" && p.name === role && personId(scene, p) === "role") : undefined;
  const relation = (!enabled || enabled.has("relationship_and_tone"))
    ? scene.relationshipAndTone.relationshipDynamics : "";
  // 气氛、关系约定和本人想法共用原有上限。优先保留完整的相处条件，不能在“但……”之前截断。
  const hints: string[] = [];
  let remaining = 540;
  for (const raw of [...relation.split("\n").sort((a, b) => Number(/^用户/u.test(b)) - Number(/^用户/u.test(a))),
    own && (own.mood || emotionalResidue), own?.subtext]) {
    const text = raw?.trim();
    if (!text || text.length > remaining || hints.includes(text)) continue;
    hints.push(text);
    remaining -= text.length;
  }
  if (!hints.length) return "";
  return "【上次见面留下的感受】" + JSON.stringify(hints) +
    "。仅供把握自己此刻的语气，后来的消息和更正优先，别照搬或假定仍在一起。";
}

/** 群聊兼容路径。直聊只使用原卡风格和例句，不根据语体词或比例改写要求。 */
export function voiceDirection(voice: string, phone: boolean, naturalLength: boolean): string {
  const hints: string[] = [];
  // 条件和例外常在逗号另一侧，先按完整句核对适用范围，再识别其中的正面要求。
  const sentences = voice.split(/[。；;！？\n]/u).filter(s =>
    !/仅(?:在|限|当)|只(?:有|在|限|当)|若|如果|除非|遇到|当.{1,24}时|时(?:[，,:：]|才|可|要|需|动作|旁白)|场合|期间|视情况|酌情|反例|示例|例如|比如|并非/u.test(s));
  const clauses = sentences.flatMap(s => s.split(/[，,]/u));
  const positive = (s: string) => !/不|无须|无需|可选|免|勿|禁|避免|拒绝|杜绝|未必|别再/u.test(s);
  const affirmative = clauses.filter(positive);
  const modern = affirmative.some(s => {
    const percent = s.match(/(\d+(?:\.\d+)?)\s*[%％]/u)?.[1];
    return (!percent || Number(percent) > 50) && /现代.{0,12}(?:白话|雅白|口语)/u.test(s);
  });
  const exclusions = clauses.filter(s => /(?:禁|不用|不使用|避免|杜绝|拒绝|不要|勿).{0,15}(?:文言|古装|古风|戏腔)/u.test(s));
  const mainVoice = affirmative.some(s => /(?:日常主力|为主|主调|[6-9]\d\s*[%％])/u.test(s) && /现代.{0,12}(?:白话|雅白|口语)/u.test(s));
  if (modern && (exclusions.length || mainVoice)) {
    const namesOnly = exclusions.every(s => /称谓|称呼/u.test(s));
    hints.push("日常以现代白话为主，先想这句话平时会怎么说。书面味留给确有需要的词，别把整句都绕成文绉绉的反问。");
    if (exclusions.length) hints.push(namesOnly ? "称谓避开作者禁用的叫法。" : "避开设定明确排除的腔调。");
    // 次语体标题后的描述往往带有条件。提醒它的存在，适用范围仍按原卡。
    const registers = affirmative.concat(voice.split(/[。；;！？\n]/u)
      .map(s => s.split(/[：:]/u, 1)[0]!).filter(s => positive(s) && /\d\s*[%％]/u.test(s)));
    const accents = [
      registers.some(s => /雅语|雅致|半白话/u.test(s)) && "雅语",
      registers.some(s => /调侃/u.test(s)) && "调侃",
    ].filter(Boolean);
    if (accents.length) hints.push("设定中的" + accents.join("和") + "按各自情境点到为止，无需每轮凑齐。");
  }
  const paired = !phone && sentences.some(sentence =>
    !/手机|短信|线上|私信|微信|只适用|仅适用|字数|篇幅|长度|占比|比重|比例|可选|参考|大致|大概|接近|约\s*1|无需|不(?:必|要求|强求|强制|一定|是)/u.test(sentence) &&
    sentence.split(/[，,]/u).some(clause => positive(clause) &&
      /(?:动作|旁白).{0,12}(?:台词|对白).{0,12}(?<![\d.])1\s*[:：]\s*1(?![\d.]|\s*[:：]\s*\d)/u.test(clause)));
  if (paired) {
    const actionFirst = /每(?:推进|写|做).{1,40}(?:即|就|再|后).{0,12}(?:简短台词|短对白)/u.test(voice);
    hints.push("按作者的一对一节拍，" +
      (actionFirst ? "每个动作接一句短对白，沿用作者的标记方式。" : "动作与台词一一照应，先后、长短和标记按作者写法。") +
      (naturalLength ? "普通接话选最贴切的一拍，确有变化再往下写。不必为收尾另起一段。" : ""));
  }
  return hints.join("");
}

/** 只取动作的核心部分，避免把前缀里的姓名、称谓一起写进提醒。 */
function expressionPieces(reply: string, phone: boolean): Set<string> {
  const pieces = new Set<string>();
  const sample = reply.slice(0, 1600);
  if (phone) {
    // 口语称呼通常位于逗号前，只比较完整句尾，避免截出姓名里的连续五个字。
    for (const sentence of sample.split(/[。！？!?\n]/u)) {
      const tail = sentence.split(/[，,、：:]/u).at(-1)?.trim() ?? "";
      if (/^[\u3400-\u9fff]{5,18}$/u.test(tail) && /[吧呢呀啊啦嘛哦了]|休息|晚安|记得|注意|照顾/u.test(tail)) pieces.add(tail);
    }
    return pieces;
  }
  // 有引号的故事段落也能用普通旁白。没有标记的短答按口语处理，避免把对白当动作。
  const mode = /[“「『"]/u.test(sample) ? "story" : "chat";
  for (const segment of segmentMessage(sample, mode)) {
    if (segment.kind !== "narration" || segment.otherSpeaker) continue;
    for (const [phrase] of segment.text.matchAll(/[\u3400-\u9fff]{2,}/gu)) {
      const gestures = phrase.match(/([抬低垂眨挑皱抿偏侧转摇点伸收捏揉摸移勾])(?:了\1)?[了下起过着动一自己的]{0,4}[头眼眉眸唇嘴肩手指鼻目][睛帘角尖光梢腕]?|([笑停顿])了\2/gu);
      if (gestures) {
        for (const gesture of gestures) pieces.add(gesture);
      } else if (phrase.length >= 5) {
        const predicate = phrase.match(/(?:把|将|向|从|轻轻|慢慢|缓缓).{4,}|.了.{3,}/u)?.[0];
        if (predicate) pieces.add(predicate.slice(0, 10));
      }
    }
  }
  return pieces;
}

/** 只做本轮措辞提醒，不改写历史。统计不同轮的共同片段，保护称谓、短口头禅和对白引用。 */
export function recentExpressionHint(replies: readonly string[], phone: boolean): string {
  if (replies.length < 2) return "";
  const counts = new Map<string, number>();
  for (const reply of replies.slice(-4).reverse()) {
    for (const piece of expressionPieces(reply, phone)) counts.set(piece, (counts.get(piece) ?? 0) + 1);
  }
  // 简短如“点头”的动作本就常用，单独出现两次尚不足以提醒。
  const common = [...counts].filter(([, count]) => count >= 2);
  const repeated = common.filter(([piece, count]) => piece.length > 2 || count >= 3 || common.length > 1)
    .slice(0, 3).map(([piece]) => piece);
  if (!repeated.length) return "";
  const cue = phone ? "保留惯用的称呼，省掉例行开场和客套收尾。" : "若只是惯用过场，可略去。保留此刻确有必要的动作和人物习惯。";
  return "【近几轮重复的措辞】" + repeated.map(s => "「" + s + "」").join("、") + "。" + cue;
}

/** 动作换了词，轮轮仍是同一套开场、追问。只观察本人的公开输出，不把这些习惯写回人设。 */
export { recentRhythmHint } from "./dialogue-rhythm.js";

export function groupRhythmHint(replies: readonly string[], phone: boolean): string {
  if (replies.length < 2) return "";
  const turns = replies.slice(-3).map(reply => {
    if (phone) return { pose: false, end: reply.trimEnd() };
    const parts = segmentMessage(reply.slice(0, 2400), /[“「『"]/u.test(reply) ? "story" : "chat");
    const spoken = parts.filter(p => p.kind === "speech" && !p.otherSpeaker);
    return {
      pose: parts[0]?.kind === "narration" && spoken.length > 0,
      end: reply.length <= 2400 ? spoken.at(-1)?.text.trimEnd() ?? "" : "",
    };
  });
  const hints = [];
  if (turns.every(t => t.pose)) hints.push("最近都先铺动作再开口。这一拍可以直接说话，动作留给真的有变化的地方。");
  if (turns.every(t => /[？?][”」』"’]*$/u.test(t.end))) hints.push("接连几次用问题收尾了。如果自己已有主意，说到决定处就可以停。");
  return hints.join("");
}
