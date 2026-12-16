import { describeGoalStep } from "../../domain/goal-evidence.js";
import { memoryQueryTokens } from "../../domain/memory-query-tokens.js";
import { containsReportedSpeech, segmentMessage } from "../../domain/message-segments.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";

type Goals = WindowSceneState["goals"];
type OwnReply = { text: string; phone: boolean };

/**
 * 直聊只回看与新消息有关的公开发言和可见账本。词面相近只用于定位，
 * 不推断发言者的偏好、承诺或执行结果。找不到依据时不追加表演指令。
 */
export function decisionEvidence(
  prompt: string, replies: readonly OwnReply[], goals: Goals, checkingFacts: boolean,
): string {
  if (checkingFacts || (!replies.length && !goals.length)) return "";
  const query = prompt.trim().slice(-600).toLowerCase();
  const subject = query.replace(/[\p{P}\s]/gu, "");
  const keys = memoryQueryTokens(query, "auto").filter(t => t.length >= (/\p{Script=Han}/u.test(t) ? 2 : 4));
  if (!keys.length) return "";

  // 短词单独重合容易误召回。要求完整短题名、一个长词，或两个不同的词。
  function related(text: string): boolean {
    const words = new Set(memoryQueryTokens(text, "auto"));
    const shared = keys.filter(key => words.has(key));
    return shared.length >= 2 || shared.some(key =>
      key === subject || key === text.toLowerCase() || key.length >= (/\p{Script=Han}/u.test(key) ? 3 : 6));
  }

  const evidence: string[] = [];
  // 不跳过后来的限定或改口。命中较早的一轮时，连带保留其后的本人原话，
  // 任何一轮来源不明或整体太长，就把判断留给原始历史。
  const turns: string[][] = [];
  for (const reply of replies.slice(-3).reverse()) {
    if (reply.phone !== replies.at(-1)?.phone) break;
    const lines = ownSpeech(reply);
    if (!lines.length) break;
    turns.unshift(lines);
    const quote = JSON.stringify(turns);
    if (quote.length > 180) break;
    if (related(lines.join(" "))) {
      evidence.push((reply.phone ? "本人短信" : "本人现场台词") + "（按先后，仅证明当时这样说过）" + quote);
      break;
    }
  }
  const matches = goals.filter(g => g.status === "active" && related(g.title));
  if (matches.length === 1) {
    const goal = matches[0]!;
    const record = JSON.stringify([goal.title, goal.lastStep && describeGoalStep(goal.lastStep, true), goal.progress].filter(Boolean));
    if (record.length <= 120) evidence.push("场景账本中的进行中目标" + record);
  }
  return evidence.join("\n");
}

/** 分句只用于核对说话人。按原文偏移合拢相邻片段，不在引文里补连接词或省略号。 */
function ownSpeech(reply: OwnReply): string[] {
  return /[?？]/u.test(reply.text) ? [] : speechLines(reply, true);
}

/** 问句也可以出现在有明确来源的往来中，不能单凭它推断本人已经作出决定。 */
export function publicLines(reply: OwnReply): string[] {
  return speechLines(reply, false);
}

/** 约定定位要逐句检查条件，同时遵守与本人立场相同的来源限制。 */
export function proposalLines(reply: OwnReply): string[] {
  return speechLines(reply, true, false);
}

function speechLines({ text, phone }: OwnReply, allowGesture: boolean, merge = true): string[] {
  if (!text.trim() || text.length > 2400 || containsReportedSpeech(text)) return [];
  const quoted = /[“「『"]/u.test(text);
  if (phone && quoted) return [];
  const lines: string[] = [];
  let end = -1;
  for (const part of segmentMessage(text, quoted ? "story" : "chat")) {
    if (part.otherSpeaker) return [];
    if (part.kind !== "speech") {
      // 只省略明确标为动作的短句。无主语的补充、复句和演绎提示都留给完整历史。
      if (!allowGesture || phone || text[part.startOffset - 1] !== "*" ||
          !/^[我他她][\p{Script=Han}]{1,16}。?$/u.test(part.text.trim()) ||
          /如果|只有|要是|倘若|除非|前提|[只仅限才则]|说|扮|读|演|念|练|转述|引用|模仿|假装/u.test(part.text)) return [];
      continue;
    }
    // 数字之间的冒号是时间等数值的一部分，不按署名剔除。
    if (/[“「『"‘]|(?:^|\s)'|^[^，。！？,\n]{1,32}[：:]/u.test(part.text.replace(/\d[：:]\d/gu, ""))) return [];
    if (merge && end >= 0 && !text.slice(end, part.startOffset).trim()) {
      lines[lines.length - 1] += text.slice(end, part.endOffset);
    } else lines.push(part.text);
    end = part.endOffset;
  }
  return lines;
}

// 以下为群聊原有的发言提示，直聊只使用上面的证据投影。
const invitation = /(?:你|您)(?:自己|会|到底|更|最|还|先)?(?:选|想|愿意|打算|准备|觉得|怎么[选办打]|看着办|决定|定吧|肯不肯|敢不敢|接不接|去不去)|能.{0,16}吗|要不要|怎么办|陪我|帮我|想让你|来吧|一起.{0,15}[吧吗]|你说了算|条件是|就看你|不如|要么|[肯敢愿行收接去来要]吗|还是.{0,18}[？?]/u;
const stakes = /(?:可是|但是|除非|不然|否则|宁[可愿]|与其|要么|偏偏|只剩|只够|只能|错过|前提|条件|代价|来不及|改口|改主意|反悔|翻倍|(?:一|两|三|几|\d+)倍|就要|赶不上|赶不及)/u;
const ownChoice = /(?:我|咱)(?:自己|可|倒|还是|偏|就|更|只|也|最|先)?(?:想|要|宁[可愿]|愿|怕|舍不得|答应|负责|决定|打算|坚持|得|选|来|去|留|收|接|不|看重|才|就|可以|能|会)|宁[可愿]|决不|说好|坚持|说定|不能|一定要|不敢|给[你您]留|要是|除非|只要/u;
const reversal = /改主意|反悔|当我没说|算了|取消|作废|改[成为在到]|说错了|不算数|不[去来做干]了|我决定|我改/u;

function terms(text: string): string[] {
  // “去机场还是留家”里的短选项可能不在分词词典里。只补明确的备选项，不对整段对话做模糊匹配。
  const options = [...text.matchAll(/(?:还是|要么|或者|你选)([\p{L}\d]{2,12}?)(?=还是|要么|或者|[，,。？?！!\s]|$)/gu)]
    .map(m => m[1]!.toLowerCase());
  return [...memoryQueryTokens(text.slice(-450), "auto"), ...options].filter(t => t.length >= 2 && t.length <= 14 &&
    !/^(?:自己|现在|准备|打算|愿意|觉得|还是|只有|可以|不能|能不能|决定|安排|刚才|要不要|来不及|上午|下午|晚上|今晚|时候|什么事|这件事|先去|事情|到底|第一|第二)$/u.test(t));
}

/** 从本人近期明确说过的选择提取一处短引。条件与例外较长时整段放弃，不把别人的要求投射成偏好。 */
function ownStance(replies: readonly OwnReply[], keys: readonly string[], follow: boolean): string {
  for (let i = replies.length - 1; i >= Math.max(0, replies.length - 10); i--) {
    const reply = replies[i]!;
    if (reply.text.length > 2400 || containsReportedSpeech(reply.text) || /听说|据说|你说过|转告/u.test(reply.text)) break;
    const lines: string[] = [];
    if (reply.phone) lines.push(reply.text);
    else {
      let end = -1;
      for (const part of segmentMessage(reply.text, /[“「『"]/u.test(reply.text) ? "story" : "chat")) {
        if (part.kind !== "speech" || part.otherSpeaker) continue;
        // 切句服务于演出。提取倾向时先重组同一段话，保留句尾的反悔和附加条件。
        if (end === part.startOffset) lines[lines.length - 1] += part.text;
        else lines.push(part.text);
        end = part.endOffset;
      }
    }
    // 宁可引用一段完整取舍或不摘录，避免把另起一句的条件省掉。后说的变化优先。
    const line = lines.join("…").trim();
    const shared = keys.some(t => line.toLowerCase().includes(t));
    if ((shared || (follow && i === replies.length - 1)) && ownChoice.test(line)) {
      return line.length <= 160 && !/[?？“「『"]|假如|要是我说/u.test(line) ? line : "";
    }
    if (reversal.test(reply.text)) break;
  }
  return "";
}

/** 只在取舍真正相关时构造临时线索。发言只证明本人当时的态度，不创建人物档案或新的世界事实。 */
export function decisionContext(
  prompt: string, replies: readonly OwnReply[], goals: Goals, checkingFacts: boolean,
): string {
  const line = prompt.trim().slice(-600);
  if (!line || checkingFacts) return "";
  const pressure = stakes.test(line);
  const asked = invitation.test(line);
  if (!asked && !pressure) return "";
  const keys = terms(line);
  const follow = /^(?:那|所以|到底|这回|现在|还是|你|您|自己|看|就|来|，|\s)*(?:怎么选|选哪个|怎么办|怎么打算|定吧|决定|说了算)[了呢啊吧？?！!。]*$/u.test(line);
  const prior = ownStance(replies, keys, follow);
  const relevant = goals.filter(g => g.status === "active" && g.title.length <= 48 &&
    keys.some(term => g.title.toLowerCase().includes(term)));
  const goal = relevant.at(-1);
  if (!asked && !prior && !goal) return "";
  const context = [
    prior && "你先前的说法" + JSON.stringify(prior) + "。只代表当时的心意，后来的变化优先。",
    goal && "手头还惦记着" + JSON.stringify(goal.title) + "。",
    prior || goal || pressure
      ? "新条件值得你改主意吗？坚持或让步都可以，让人从这次取舍听出缘由。"
      : "哪一点值得你争，哪一点可以让？按自己的处境做一个具体选择。",
    "让决定落在这次说的话或能做的事上，不必列方案或解释性格。",
  ];
  return "【此刻的取舍】" + context.filter(Boolean).join("");
}
