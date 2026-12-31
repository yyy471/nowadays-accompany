import { hypothetical, metatext, introducesExample } from "../../../domain/dialogue-example.js";
export { introducesExample };
import type { ClaimedMessage, ConversationMessageView } from "../../../domain/conversation.js";
import { classifyDialogueFact } from "../../../domain/dialogue-fact-classifier.js";
import { correctionSignal } from "../recall-history-retrieval.js";
import { calendarArrival, elapsedSceneDate, sceneDatePrefix, sceneDurationCount, statedSceneTime } from "../../../domain/player-input.js";

export interface DialogueTimeScope {
  readonly kind: "scene" | "clock";
  /** 界线两侧的序号，首条就跳时时左侧为 0。序号不能证明中间发生过任何事。 */
  readonly beforeSequence: number;
  readonly resumedSequence: number;
  readonly current: boolean;
  readonly asksAboutGap: boolean;
}

interface TimeOptions {
  readonly dateChanged: boolean;
  readonly previousSceneTime?: string;
  /** 无需切开合并来句时，沿用本批已判定的查问信号。 */
  readonly asking?: boolean;
  /** 仅实际时钟提供，时区与本轮日期判定保持一致。 */
  readonly localDate?: (iso: string) => string | undefined;
}

const duration = sceneDurationCount + "(?:天|日|周|个?月|年)";
const sceneStart = new RegExp([
  String.raw`^(?<open>[*＊（(【\[])?\s*(?:转眼间?[，,\s]*)?(?<shift>时间(?:来到|跳到))?`,
  `(?<when>(?:(?<elapsed>(?:又?过(?:去)?了|隔了)${duration}|${duration}过去了)`,
  `|(?<relative>${duration}[之以过]?后)|翌日|次日|隔天|第[二三四五六七八九十2-9](?:天|晚|日))`,
  String.raw`(?:的?(?:一早|早晨|早上|上午|中午|下午|傍晚|晚上|清晨|清早|夜里))?)(?<now>了)?(?=[，,。.！!:：\s*＊）)】\]]|$|(?<attached>[我他她]))`,
].join(""), "u");
const closing: Readonly<Record<string, string>> = { "（": "）", "(": ")", "【": "】", "[": "]", "*": "*", "＊": "＊" };
const prospective = /打算|计划|要不要|接下来|(?:我|你|咱|他|她|大家)(?:们|俩)?(?:还|也)?(?:将要?|会|想再|要|再)/u;
const interrogative = /[？?]|[吗呢]$|是不是|有没有|是否|怎么|哪[里儿些个]|几[次回趟]|多少|(?<!没|没有)什么(?![^，,。]{0,3}[都也])/u;

function sceneDateCue(lead: string) {
  const cue = sceneStart.exec(lead);
  if (!cue?.groups?.attached) return cue;
  // 只在完整的动作块内接受日期与主语紧连的写法，正文、引语和问句不能借此触发跳时。
  const end = closing[cue.groups.open ?? ""];
  const cut = end ? lead.indexOf(end, cue[0].length) : -1;
  return cut > cue[0].length && !/[？?]/u.test(lead.slice(1, cut)) ? cue : null;
}

/** 只判断句首是否带时间标记。日期后也可能是在商量未来。 */
export function startsWithSceneDate(text: string): boolean {
  return !!calendarArrival(text) || !!sceneDateCue(text.trimStart().replace(/^【场景[：:]\s*/u, "【"));
}

/** 只有独立场记或已经到来的场面才能结束旧站位。“过了两天”后的问句可以问这两天的事。 */
export function isLaterScene(text: string, previousText?: string): boolean {
  if (previousText && introducesExample(previousText)) return false;
  if (calendarArrival(text)) return true;
  const lead = text.trim().replace(/^【场景[：:]\s*/u, "【");
  const cue = sceneDateCue(lead);
  if (!cue?.groups) return false;
  const { open, shift, elapsed, relative, now } = cue.groups;
  const rest = lead.slice(cue[0].length).trimStart();
  if (!rest) return !open;
  const standalone = (!!open && rest[0] === closing[open]) || /^[。.!！]/u.test(rest);
  const continuation = (standalone ? rest.slice(1) : rest).trimStart().replace(/^[，,：:]\s*/u, "");
  const sentence = continuation.split(/[。.!！\n；;]/u, 1)[0]!;
  const clause = sentence.split(/[，,]/u, 1)[0]!.trim();
  if (metatext.test(clause) || /^[?？]/u.test(continuation)) return false;
  if (standalone) return true;
  if (!clause || hypothetical.test(clause)) return false;
  if (shift || now || elapsed?.endsWith("过去了")) return true;
  if (prospective.test(clause) || /提醒|记得|回忆|当时|应该|(?<!按|按照)约[在好]|到时候|再见|吧$/u.test(clause)) return false;
  if (elapsed) return true;

  // 普通日期可能是约定。沿用事实分类对提议、引述、条件和计划的判断，再看是否已到场。
  const fact = classifyDialogueFact({ speaker: "user", channel: "scene", form: "input", quote: clause }, false);
  if (fact.statement !== "statement" || interrogative.test(clause) || /一定|也许|可能|或许|^(?:你|请)(?:来|去)/u.test(clause)) return false;
  // “我们在门口碰面，行吗”是商量。“我们在门口碰面了，进去吗”已经描写了行动。
  const arrived = /正在|已经|按约|如约|刚|^[我他她](?:们|俩)?[^们俩就不没会能][开入进出来到着在]/u.test(clause) ||
    (clause.includes("了") && !/[能会]|可以/u.test(clause));
  if (arrived) return true;
  if (/见(?:面)?$/u.test(clause) || /[?？]|[吧吗呢]$|记得|别|提醒/u.test(sentence.slice(clause.length))) return false;
  return !relative || /又|重新|还是[这那]/u.test(clause);
}

/** 跨渠道时只核对紧邻现场，不用更早的场景给当前消息定时。 */
export function nearbySceneTime(lines: readonly Pick<ConversationMessageView, "sender" | "channel" | "content">[]) {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); --i) {
    const line = lines[i]!;
    if (line.channel === "phone") break;
    if (line.sender !== "user") continue;
    const previous = lines[i - 1];
    if (previous?.sender === "user" && introducesExample(previous.content)) break;
    const time = statedSceneTime(line.content);
    if (time) return time;
    if (isLaterScene(line.content)) {
      // 自然叙述和动作块沿用已到场判定。不能把邀约或转述中的相对时间写进账本。
      const when = sceneDateCue(line.content.trim().replace(/^【场景[：:]\s*/u, "【"))?.groups?.when;
      return when && elapsedSceneDate(when) ? when : undefined;
    }
    if (correctionSignal(line.content)) break;
  }
}

const period = new RegExp([
  `[这那](?:段(?:时间|日子)|阵子|些(?:天|日子|年)|${duration})|期间|其间|过去${duration}`,
  "|中间(?=[，,我你他她咱])|(?:自从|上次)[^，,。！？?]{1,12}(?:以后|之后|以来)",
].join(""), "u");

export function mentionsInterval(text: string): boolean {
  return period.test(text);
}

/** 点明时段可接下一句提问。若已讲了经过，下一句需要明确回指，避免把话题切换也算作追问。 */
export function asksAboutGap(text: string): boolean {
  let topic: "period" | "account" | undefined;
  let quoted = false;
  for (const part of text.split(/(?<=[。？！!?；;\n])/u)) {
    const sentence = part.trim().replace(/[。！!；;]$/u, "");
    if (!sentence) continue;
    const previous = topic;
    topic = undefined;
    const introduced = quoted;
    quoted = part.endsWith("\n") && introducesExample(part);
    if (introduced || hypothetical.test(sentence) || prospective.test(sentence) ||
        /[“「『"‘]|不说|别提|想做|一起去[^。？?]{0,12}吧/u.test(sentence)) continue;
    const span = period.exec(sentence);
    if (span) topic = span.index + span[0].length === sentence.length ? "period" : "account";
    if (!interrogative.test(sentence)) continue;
    if (!/[?？]|[吗呢]$/u.test(sentence) && /我说的是|知道|[他她]问/u.test(sentence)) continue;
    if (/[，,][^，,]*(?:今天|现在|明天|刚才|想再)/u.test(sentence)) continue;
    if (span || previous === "period" || (previous === "account" && /记得|记不记得/u.test(sentence))) return true;
    if (!/今天|现在|刚才|说过/u.test(sentence) && /(?:没(?:有)?|未曾?)[^，,。！？?]{1,12}过/u.test(sentence)) return true;
  }
  return false;
}

function usable(message: ClaimedMessage, first: ClaimedMessage, sequence: number): boolean {
  return message.windowId === first.windowId && message.sequence === sequence &&
    (message.channel ?? "scene") === (first.channel ?? "scene") && !!message.content.trim() &&
    !message.attachments?.length && !message.references?.length;
}

/** 只沿本窗连续原文回看最近两次作答。角色回复只用于确认顺序，不能提供场记或空白期见证。 */
function recentBoundary(recent: readonly ConversationMessageView[], first: ClaimedMessage,
  localDate: TimeOptions["localDate"]): Pick<DialogueTimeScope, "kind" | "resumedSequence"> | undefined {
  let replies = 0;
  let newer: ConversationMessageView | undefined;
  for (let i = recent.length - 1; i >= Math.max(0, recent.length - 10); i--) {
    const m = recent[i]!;
    if (!usable(m, first, first.sequence - (recent.length - i)) ||
        m.status !== (m.sender === "user" ? "received" : "completed")) break;
    if (m.sender === "assistant") {
      replies++;
      continue;
    }
    // 跨日只比较相邻的两次用户发送。回答跨午夜、当前回看时刻均不能单独划定那一轮。
    if (newer && localDate) {
      const before = localDate(m.createdAt);
      const after = localDate(newer.createdAt);
      if (before && after && before < after) return { kind: "clock", resumedSequence: newer.sequence };
    }
    if (!replies || replies > 2 || correctionSignal(m.content)) break;
    const lead = recent[i - 1];
    if (first.channel !== "phone" && isLaterScene(m.content, lead?.sender === "user" ? lead.content : undefined)) {
      if (lead?.sender === "user" && (!usable(lead, first, m.sequence - 1) || lead.status !== "received")) break;
      return { kind: "scene", resumedSequence: m.sequence };
    }
    newer = m;
  }
  return undefined;
}

/** 同一批输入以最后一个明确的新场为界。自然日仅由宿主按当前时钟传入，不用于推算剧情。 */
export function dialogueTimeScope(
  recent: readonly ConversationMessageView[], pending: readonly ClaimedMessage[], options: TimeOptions,
): DialogueTimeScope | undefined {
  const first = pending[0];
  if (!first || pending.some((m, i) => !usable(m, first, first.sequence + i))) return;
  const scene = first.channel !== "phone";
  // 同一天的场记可以多次报时。相对日期（如“次日”）则以当下为起点，不能按字面去重。
  let day = sceneDatePrefix(options.previousSceneTime ?? "");
  let index = -1;
  if (scene) pending.forEach((m, i) => {
    if (!isLaterScene(m.content, pending[i - 1]?.content)) return;
    const date = sceneDatePrefix(statedSceneTime(m.content) ?? "");
    if (date && date === day && !elapsedSceneDate(date) && /^(?:\d{4}-\d{2}-\d{2}$|第|周|星期|礼拜|本|这|[^周]+月)/u.test(date)) return;
    index = i;
    day = date;
  });
  const asking = index <= 0 && options.asking !== undefined ? options.asking :
    asksAboutGap(pending.slice(Math.max(0, index)).map(m => m.content).join("\n"));
  if (index >= 0) {
    const resumedSequence = pending[index]!.sequence;
    return { kind: "scene", beforeSequence: resumedSequence - 1, resumedSequence, current: true, asksAboutGap: asking };
  }
  // 一次合并领取可能跨午夜。只按真实发送时刻划界，不把同批较早的陈述当成过夜后的补叙。
  let firstAfter = options.dateChanged ? first : undefined;
  if (options.localDate && pending.length > 1) {
    let previous = options.localDate(first.createdAt);
    for (const message of pending.slice(1)) {
      const current = options.localDate(message.createdAt);
      if (previous && current && previous < current) firstAfter = message;
      previous = current;
    }
  }
  if (asking && !pending.some(m => correctionSignal(m.content))) {
    const earlier = recentBoundary(recent, first, firstAfter ? undefined : options.localDate);
    if (earlier) return { ...earlier, beforeSequence: earlier.resumedSequence - 1, current: false, asksAboutGap: true };
  }
  if (firstAfter) return {
    kind: "clock", beforeSequence: firstAfter.sequence - 1, resumedSequence: firstAfter.sequence, current: true, asksAboutGap: asking,
  };
}
