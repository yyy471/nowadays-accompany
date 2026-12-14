import type { ClaimedMessage, ConversationMessageView } from "../../domain/conversation.js";
import type { BuiltinSceneGroupKey } from "../../domain/dialogue-preset.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";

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

/** 只提醒检查最后的约定，不重放原文，也不以关键词判定是否发生或撤销。 */
export function hasRecentBoundary(recent: readonly ConversationMessageView[]): boolean {
  return recent.filter(m => m.sender === "user").slice(-3).some(m =>
    /(?:改主意|取消|作废|改成|说错了|别再|先别|请别|不必|不用|不要|别来|别去|不想|不同意|不愿意|别替我)/u.test(m.content));
}

/** 只采信玩家明确写出的新一场。关掉应用过了一夜，或台词里安排明天，都不表示剧情跳时。 */
export function startsLaterScene(pending: readonly ClaimedMessage[]): boolean {
  return pending.some(({ content }) => {
    const lead = content.trim();
    const cue = /^[*＊（(【\s]*(?:翌日|次日|隔天|第二(?:天|晚|日)|(?:又?过了|隔了)[几一二三四五六七八九十\d]+(?:天|日|周|个?月|年)|[几一二三四五六七八九十\d]+(?:天|日|周|个?月|年)(?:过去了|之?后))(?:的?(?:一早|早晨|早上|上午|中午|下午|傍晚|晚上|清晨|夜里))?了?(?=[，,。.:：\s*＊）)】]|$)/u.exec(lead);
    if (!cue) return false;
    const rest = lead.slice(cue[0].length).trimStart();
    // 独立场记之后可以紧接问句。普通句则只看日期后的第一分句，避免把约见当作赴约。
    if (!rest || /^[*＊）)】。]/u.test(rest)) return true;
    const clause = rest.replace(/^[，,：:]\s*/u, "").split(/[，,。.!！\n]/u, 1)[0] ?? "";
    return !/(?:[？?]|记得要|打算|如果|假设|计划|要不要|想象|比如|台词|应该|会不会|到时候|再见|[吧吗呢]$)/u.test(clause);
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
  else if (followUp.test(pending.at(-1)?.content.trim() ?? "")) {
    const ids = new Set(pending.map(message => message.messageId));
    const previous = recent.filter(message => committed(message) && !ids.has(message.messageId));
    // 一条长回复不应挤掉用户亲自提过的名称。
    for (const message of previous.slice(-2)) parts.push(clean(words(message), 220));
  }
  return parts.map(x => clean(x, 500)).filter(Boolean).join(" ").slice(0, 500).replace(/[\uD800-\uDBFF]$/u, "");
}

/** 手机只承接本人知道的关系余波。位置、服饰、他人潜台词等绝不跟入。 */
export function phoneRelationshipHint(
  scene: WindowSceneState, enabled: ReadonlySet<BuiltinSceneGroupKey> | undefined, role: string,
): string {
  const own = (!enabled || enabled.has("present_and_spatial"))
    ? scene.present.find(p => p.kind === "role" && p.name === role) : undefined;
  const relation = (!enabled || enabled.has("relationship_and_tone"))
    ? scene.relationshipAndTone.relationshipDynamics : "";
  const hints = [relation, own?.mood, own?.subtext].map(x => x?.trim()).filter((x): x is string => !!x);
  if (!hints.length) return "";
  return "【上次见面留下的感受】" + JSON.stringify(hints.map(x => x.slice(0, 180))) +
    "。仅供把握自己此刻的语气，后来的消息和更正优先，别照搬或假定仍在一起。";
}

/** 只重申作者已经指定的语体与拆拍要求。短信只能使用短信口吻，不向它透传现场文风。 */
export function voiceDirection(voice: string, phone: boolean, naturalLength: boolean): string {
  const hints: string[] = [];
  const clauses = voice.split(/[，,。；;！？\n]/u);
  // 只强化正面、无歧义的要求。含否定、反例、比例解释的子句按原卡理解。
  const affirmative = clauses.filter(s => !/不|无须|无需|可选|免|勿|禁|反例|避免|拒绝|杜绝|例如|比如|未必|别再/u.test(s));
  if (affirmative.some(s => /现代.{0,12}(?:白话|雅白|口语)/u.test(s)) &&
      clauses.some(s => /(?:禁|不用|避免|杜绝|拒绝|不要|勿).{0,15}(?:文言|古装|古风|戏腔)/u.test(s))) {
    hints.push("称谓照设定，其他词用今天会说的白话。用体贴和分寸显出教养，把古装腔换成日常说法，如“刚才、今天、跟你、怎么”。");
  }
  if (!phone && affirmative.some(s => /(?:动作|旁白).{0,12}(?:台词|对白).{0,12}(?<!\d)1\s*[:：]\s*1(?!\d)/u.test(s))) {
    hints.push("按作者的一对一节拍，每个 *动作* 只接一句短对白“……”，交替写。" +
      (naturalLength ? "简单接话通常一两拍就够，确有转折再展开。每拍都要有新的意思。" : ""));
  }
  return hints.join("");
}

/** 只做本轮措辞提醒，不改写历史。统计不同轮的共同片段，保护称谓、短口头禅和对白引用。 */
export function recentExpressionHint(replies: readonly string[], phone: boolean): string {
  if (replies.length < 2) return "";
  const seen = new Set<string>();
  const repeated: string[] = [];
  for (const reply of replies.slice(-4).reverse()) {
    const sample = reply.slice(0, 1600);
    const prose = phone ? sample : Array.from(sample.matchAll(/\*([^*]+)\*/gu), m => m[1]).join(" ");
    const pieces = new Set<string>();
    for (const [phrase] of prose.matchAll(/[\u3400-\u9fff]{5,}/gu)) {
      for (let i = 0; i <= phrase.length - 5; i++) {
        const piece = phrase.slice(i, i + 5);
        if (seen.has(piece) && !repeated.some(x => x.includes(piece.slice(0, 3)))) repeated.push(piece);
        pieces.add(piece);
        if (repeated.length === 3) break;
      }
      if (repeated.length === 3) break;
    }
    if (repeated.length === 3) break;
    for (const p of pieces) seen.add(p);
  }
  if (!repeated.length) return "";
  const cue = phone ? "保留惯用的称呼，省掉例行开场和客套收尾。" : "略过已经演过的动作与外貌特写，写这次才会有的反应。";
  return "【近几轮重复的措辞】" + repeated.map(s => "「" + s + "」").join("、") + "。" + cue;
}
