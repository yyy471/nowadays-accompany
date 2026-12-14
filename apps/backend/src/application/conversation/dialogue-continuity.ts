import type { ClaimedMessage, ConversationMessageView } from "../../domain/conversation.js";
import type { BuiltinSceneGroupKey } from "../../domain/dialogue-preset.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { segmentMessage } from "../../domain/message-segments.js";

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

const boundaryCue = /(?:改主意|取消|作废|改成|说错了|别再|先别|请别|不必|不用|不要|别来|别去|不想|不同意|不愿意|别替我|别碰|别动|别按|别摸|别抱|放开我|松手|到此为止)/u;

/** 只提醒检查最后的约定，不重放原文，也不以关键词判定是否发生或撤销。 */
export function hasRecentBoundary(recent: readonly ConversationMessageView[]): boolean {
  return recent.filter(m => m.sender === "user").slice(-3).some(m => boundaryCue.test(m.content));
}

/** 当前话轮只给演员语境线索。拒绝的是哪件事、对谁说、是否改口，由模型按原话判断。 */
export function interactionHint(lines: readonly string[], allowShortReply: boolean, checkFacts = false): string {
  const hints: string[] = [];
  if (checkFacts && lines.some(line =>
    /[?？]|(?:吗|呢)[。…\s]*$/u.test(line) &&
    /(?:到底|究竟|说过|告诉过|记不记得|还记得|有没有|是否已经|已经.{0,12}了|(?:是|归|由)谁|谁(?:的|做|说|写|给|拿|去|来|先))/u.test(line))) {
    hints.push("若在追问过去，先按原话分清当事人和先后。只说自己能确认的那一部分。约好做的事、对外的说法，都不能证明后来真的做了。缺的那一段，用自己的口气问回去或保留猜测。");
  }
  if (lines.some(line => boundaryCue.test(line))) {
    hints.push("分清当事人的话和引述。若有人刚拒绝或叫停，尊重他最后明确的意思，相关动作停在这里，另选合乎性格的做法。别把安静当同意。");
  }
  if (allowShortReply && lines.some(line => /不想(?:再|多)?说话|说话都嫌累|让我静静|想静一静|安静一会|先别说话|不用回[答复]|不想聊/u.test(line))) {
    hints.push("若对方此刻想安静，这次正文留一拍就停。按原格式最多一句短话，免去追问和第二次收尾。");
  }
  return hints.join("");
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
