import { firstPersonPlan, makesPromise } from "./evidence-expression.js";
import { QUOTE_PAIRS } from "../../../../domain/dialogue-markup.js";
import { performedSpeech } from "../../../../domain/player-input.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import {
  conditionalRevision, directStance, indirectRevision, namesObject, sentenceBoundary, stageRevision, topicalRevision, type Revision,
} from "./evidence-revisions.js";
import { referencesEarlierStageTopic, type StageEvidenceMessage } from "./evidence.js";

type SourcePart = {
  kind: "speech" | "narration" | "input";
  startOffset: number;
  endOffset: number;
  text: string;
  elsewhere: boolean;
  // 玩家混合输入中，区分台词以外的动作说明和无法归属的引语。
  accompanying?: boolean;
};

interface Utterance {
  start: number;
  end: number;
  sequence: number;
}

export type StageSource = {
  parts: SourcePart[];
  corrections: (Utterance & { by: number })[];
};

function playerInput(content: string, startOffset: number, endOffset: number,
    form: "direct" | "accompanying" | "unattributed" = "direct"): SourcePart {
  return { text: content.slice(startOffset, endOffset), startOffset, endOffset, kind: "input",
    elsewhere: form === "unattributed", accompanying: form === "accompanying" };
}

// 引号只在首尾出现。不能认定为本人发言时，整段都须保留这个限制，
// 防止截取无引号的中间句充当自己的行动或撤回。段外的独立句仍可用。
function unattributedInput(content: string): SourcePart[] {
  if (!/[“「『"]/u.test(content)) return [playerInput(content, 0, content.length)];
  const closing: string[] = [];
  let start = 0;
  return content.split(sentenceBoundary).map(sentence => {
    let quoted = closing.length > 0;
    for (const m of sentence.matchAll(/[“”「」『』"]/gu)) {
      const mark = m[0];
      if (mark === closing.at(-1)) closing.pop();
      else if (mark === '"' || QUOTE_PAIRS[mark]) closing.push(QUOTE_PAIRS[mark] ?? mark);
      quoted = true;
    }
    const part = playerInput(content, start, start + sentence.length, quoted ? "unattributed" : "accompanying");
    start = part.endOffset;
    return part;
  });
}

function directLead(text: string) {
  return !conditionalRevision(text) &&
    !/[:：]|转述|复述|引用|念出|听说|看到|读到|读出|原话|台词|\b(?:said|heard|read|quote|repeat)\b/iu.test(text);
}

// 独立台词以成对引号收尾，换行只分句，不改变发布者。未能完整解析时保留所有限定语。
// 所有定位直接取原消息的 UTF-16 区间，不拼接表演动作、署名和正文。
function playerParts(content: string, scene: boolean): SourcePart[] {
  // 括号动作与口语共存时，直接按原文坐标切开。保留引号归属与引用保护。
  const mixed = scene && /[（(]/u.test(content) ? performedSpeech(content) : undefined;
  if (mixed?.some(p => p.kind === "action") &&
      mixed.every(p => p.kind === "action" || !/转述|引用|原话|(?:^|\n)(?:她|他|角色|玩家)(?:说|问)|[：:]\s*$/u.test(p.text))) {
    return mixed.map(p => playerInput(content, p.from, p.to, p.kind === "action" ? "accompanying" : "direct"));
  }
  const parts: SourcePart[] = [];
  const opening = /(?:(?:我(?:说|问|回答|答道)|I (?:say|ask|reply))[ \t]*[：:，,][ \t]*)?([“「『"])/iyu;
  const action = /\*(?:我|I\b)[^*\r\n]+\*/iyu;
  const next = /\S/gu;
  // 动作和台词可同段排版。前面的第一人称陈述须已独立结束，不能把署名、条件
  // 或转述的引导语留在引号外。动作和后续台词都参与更正检查，不拼成一句。
  const quote = content.search(/[“「『"]/u);
  if (quote < 0) return [playerInput(content, 0, content.length)];
  const lead = content.slice(0, quote).trimEnd();
  if (/[。！？.!?]$/u.test(lead) && /我|\bI\b/iu.test(lead) && !lead.includes("*") && directLead(lead)) {
    parts.push(playerInput(content, 0, quote, "accompanying"));
    next.lastIndex = quote;
  }
  let spoken = false;
  for (let token; (token = next.exec(content));) {
    const start = token.index;
    opening.lastIndex = action.lastIndex = start;
    const move = action.exec(content)?.[0];
    if (move) {
      if (!directLead(move)) return unattributedInput(content);
      next.lastIndex = action.lastIndex;
      parts.push(playerInput(content, start, next.lastIndex, "accompanying"));
      // 星号已明确划出独立动作，后续玩家台词无需另起一行。
      if (/^[ \t]*[“「『"]/u.test(content.slice(next.lastIndex))) continue;
    } else {
      const open = opening.exec(content)?.[1];
      if (!open) return unattributedInput(content);
      const from = opening.lastIndex;
      const end = content.indexOf(open === '"' ? open : QUOTE_PAIRS[open]!, from);
      if (end < 0) return unattributedInput(content);
      const body = content.slice(from, end);
      // 嵌套署名、转述、剧本和冒号引导的引用不能逐行剥掉引号。
      if (!body.trim() || /[“”「」『』"]|[：:]\s*(?:\r?\n|$)|(?:转述|引用|复述|原话|念出|照读|台词)|\b(?:quoting|quot(?:e|ed)|reads? from|recited)\b/iu.test(body)) return unattributedInput(content);
      // 逗号或未完条件之后的换行不构成独立断言。
      if (body.split(/\r?\n/u).slice(0, -1).some(line => line.trim() && !/[。！？.!?；;]$/u.test(line.trimEnd()))) {
        return unattributedInput(content);
      }
      spoken = true;
      let offset = from;
      for (const sentence of body.split(sentenceBoundary)) {
        const text = sentence.trim();
        const other = /^(?:她|他|你|您|对方|主角|角色|用户|玩家|(?:you|she|he|they)\b)/iu.test(text);
        if (text && (!other || /[?？]$/u.test(text))) {
          parts.push(playerInput(content, offset, offset + sentence.length));
        }
        offset += sentence.length;
      }
      next.lastIndex = end + 1;
      // 先问后做与先做后问使用同一来源规则。只接独立结束的第一人称行动，
      // 不将引语后的署名、复述或其他人的叙述拼进前一句。
      const tail = content.slice(end + 1).trim();
      if (/[？?]$/u.test(body.trimEnd()) && /^(?:我(?![们的])|I\b)/iu.test(tail) &&
          /^[^“”「」『』"*\n]+[。！!.]$/u.test(tail) && directLead(tail)) {
        const offset = content.indexOf(tail, end + 1);
        parts.push(playerInput(content, offset, offset + tail.length, "accompanying"));
        return parts;
      }
    }
    // 行内紧随的署名或旁白仍属于同一语境。
    if (next.lastIndex < content.length && !/^[^\S\r\n]*(?:\r?\n|\r|$)/u.test(content.slice(next.lastIndex))) return unattributedInput(content);
  }
  return spoken ? parts : unattributedInput(content);
}

// 旁白、台词分段发布时，星号隔开了署名与引号。只在紧邻引语的署名处复核，
// 无主语的语气提示、本人及其人称代词不单独改变说话人。
const words = new Intl.Segmenter(["zh", "en"], { granularity: "word" });
const speechCue = /(?:开口|出声|接着|轻声|低声|笑着)?(?:说|问|答|喊|回答|回应|表示|道)(?:道|了声|了一句|着)?$| (?:said|says|asked|replied)$/iu;
function attributedElsewhere(narration: string, side: "before" | "after", roleName?: string): boolean {
  const before = side === "before";
  const text = narration.trim();
  // 逗号只能配合明确的发言谓语。后置署名须到句末，不能把下一位的引导语倒挂给前一句。
  if (before && /(?:照着|照本|照读|念出|读出|朗读|复述|引用).{0,20}(?:台词|原文|剧本|原话)|(?:台词|原文|剧本|原话).{0,12}(?:念出|照读|读出|朗读|复述)|\b(?:quotes?|reads? from) (?:the |a )?(?:script|screenplay)\b/iu.test(text)) return true;
  if (before && !/[:：,，]$/u.test(text)) return false;
  const label = before && /[:：]$/u.test(text);
  const lead = text.slice(0, -1).trim();
  const cue = before ? lead.split(/[。！？!?；;，,\n]/u).at(-1)!.trim()
    : /^([^。！？!?,，;；：:\n]+?)(?:[。.!！？?]|$)/u.exec(text)?.[1]?.trim();
  if (!cue || cue === roleName) return false;
  // 叙事末尾只认带明确发言谓语的新主语，单独的语调或动作没有署名作用。
  const embedded = before && cue !== lead;
  if (embedded) {
    const predicate = words.segment(cue).containing(cue.length - 1)?.segment ?? "";
    if (!/^(?:说|说[道着]|回答|回应|表示|said|says|asked|replied)$/iu.test(predicate)) return false;
  }
  const name = cue.replace(speechCue, "").trim();
  if (!name || name === roleName || /^(?:[我她他它](?!的)|I\b|he\b|she\b)/iu.test(name)) return false;
  // 独立标签允许长称谓。声调说明和方式状语本身不能指认另一位说话人。
  if (/^(?:语调|语气|声线|语速|声音)|^(?:轻|低|小|大|高|柔|齐|出|沉|低低)声(?:地)?$/u.test(name)) return false;
  // 英文多词署名中的空格不取消署名。普通描述性的整句仍按旁白保留。
  const multiword = /^\p{Lu}[\p{L}'’.-]*(?: +\p{Lu}[\p{L}'’.-]*){1,4}$/u.test(name);
  if (name === cue && (!label || !multiword && /[着了过地的]|\s/u.test(name))) return false;
  return /^[\p{L}\p{N}·_.'’ -]{1,48}$/u.test(name);
}

function sourceParts(turn: StageEvidenceMessage, roleName?: string): SourcePart[] {
  const { content } = turn;
  if (turn.sender === "user") return playerParts(content, turn.channel === "scene");
  // 等宽替换成对英文引号、引号前的署名冒号，避免连续署名被当作整段配置文本。
  // 引文和坐标仍使用未处理的发布正文。
  const display = content.replace(/"([^"\r\n]+)"/gu, "“$1”")
    .replace(/^([ \t]*[\p{L}\p{N}·_-]{1,32}):(?=[ \t]*[“「『])/gmu, "$1：");
  const parts = segmentMessage(display, /[“「『]/u.test(display) ? "story" : "chat", [], roleName);
  // 一对引号内可能已有多个语音分段。同一个署名应覆盖整句，但不能串到下一段独立引语。
  const result: SourcePart[] = parts.map(part => ({ ...part, elsewhere: !!part.otherSpeaker }));
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.kind !== "speech") continue;
    const first = i;
    while (parts[i + 1]?.kind === "speech" &&
        !/[”」』“「『]/u.test(display.slice(parts[i]!.endOffset, parts[i + 1]!.startOffset))) i++;
    const previous = parts[first - 1], next = parts[i + 1];
    if ((previous?.kind === "narration" && attributedElsewhere(previous.text, "before", roleName)) ||
        (next?.kind === "narration" && attributedElsewhere(next.text, "after", roleName))) {
      for (let index = first; index <= i; index++) result[index]!.elsewhere = true;
    }
  }
  return result;
}

interface Clause extends Utterance {
  text: string;
  stance: number;
}

interface Transcript {
  sentences: Utterance[];
  clauses: Clause[];
}

type Reference = Exclude<Revision, string>;

/** 对象和表态类型同时命中，避免后来的问句、单纯提及或反面立场占掉原表态。 */
function referredClauses(prior: Transcript, scope: Reference, trigger: string) {
  const matched = prior.clauses.filter(c => {
    if (namesObject(c.text, scope.object)) return true;
    // 点名撤销承诺可省略名词前的结构助词。双方仍须完整命中同一串字和编号。
    if (scope.stance !== 1 || !makesPromise(c.text) || !/[\p{Script=Han}]{4}/u.test(scope.object)) return false;
    return namesObject(c.text.replace(/(?<=\p{Script=Han})的(?=\p{Script=Han})/gu, ""), scope.object);
  });
  if (scope.plan) return matched.filter(c => firstPersonPlan(c.text));
  const exact = scope.stance ? matched.filter(c => c.stance === scope.stance) : matched;
  if (exact.length) {
    // “刚才”限定最近一次。明确点名撤回同一立场时，不能靠更早的同意绕过撤回。
    return scope.relative || !scope.stance ? exact.slice(-1) : exact;
  }
  const last = prior.clauses.at(-1);
  if (!scope.relative || !last || scope.stance && last.stance !== scope.stance) return [];
  if (namesObject(trigger, scope.object) || referencesEarlierStageTopic(trigger, scope.object, last.text)) return [last];
  return [];
}

function referred(prior: Transcript, scope: Revision, trigger: string) {
  if (scope === "last") return prior.sentences.slice(-1);
  if (scope === "lastPromise") {
    return prior.clauses.filter(c => makesPromise(c.text)).slice(-1);
  }
  if (scope === "lastApproval" || scope === "lastObjection") {
    const side = scope === "lastApproval" ? 1 : -1;
    return prior.clauses.filter(c => c.stance === side && !makesPromise(c.text)).slice(-1);
  }
  if (scope !== "all") return referredClauses(prior, scope, trigger);
  prior.clauses.length = 0;
  return prior.sentences.splice(0);
}

/**
 * 每人独立记录整句和可引用的分句。对“上一句”保留没被模型引用的插话；
 * 点名时再按对象和表态归属定位，不能按模型选证顺序猜指代。
 */
export function stageSources(messages: readonly StageEvidenceMessage[], roleName?: string, trigger = "") {
  const sources = new Map<number, StageSource>();
  const transcript = (): Transcript => ({ sentences: [], clauses: [] });
  const history = { user: transcript(), assistant: transcript() };
  for (const turn of [...messages].sort((a, b) => a.sequence - b.sequence)) {
    const parts = sourceParts(turn, roleName);
    sources.set(turn.sequence, { parts, corrections: [] });
    const role = turn.sender === "assistant";
    if (role && turn.status && turn.status !== "completed") continue;
    const prior = history[turn.sender];
    let correcting: number | undefined;
    for (const part of parts) {
      if (part.elsewhere || part.kind === "narration") {
        correcting = undefined;
        continue;
      }
      // 以独立更正标识开头时，紧随其后的新说法不充当要撤销的旧声明。
      if (/^\s*(?:更正|纠正|correction)\s*[。.：:]/iu.test(part.text)) correcting = prior.clauses.length;
      let offset = part.startOffset;
      for (const sentence of part.text.split(sentenceBoundary)) {
        const base = offset;
        offset += sentence.length;
        const conditional = conditionalRevision(sentence);
        const topic = conditional ? null : topicalRevision(sentence);
        const body = sentence.replace(/[。！？!?；;\n.]$/u, "");
        let current: Utterance | undefined;
        for (const m of body.matchAll(topic ? /.+/gu : /[^，,]+/gu)) {
          const text = m[0].trim().replace(/^(?:但(?:是)?|不过|然而|其实)/u, "");
          if (!/[\p{L}\p{N}]/u.test(text)) continue;
          const question = m.index + m[0].length === body.length && /[?？]$/u.test(sentence) ||
            /[吗呢]$|^(?:do|does|did|when|where|why|how|is|are)\b/iu.test(text);
          const scope = conditional || question ? null : topic ?? stageRevision(text, role);
          if (!scope) {
            const start = base + m.index;
            const position = { start, end: start + m[0].length, sequence: turn.sequence };
            if (current) current.end = position.end;
            else {
              current = { ...position };
              prior.sentences.push(current);
            }
            if (!question && !conditional && !indirectRevision(text)) {
              // “我答应你，……”的对象在逗号之后，点名核对须保留这一对原文区间。
              const head = prior.clauses.at(-1);
              if (head && head.sequence === turn.sequence && head.start === current.start &&
                  /^我(?:们)?(?:保证|承诺|许诺|答应)(?:你|您)?$/u.test(head.text) && !/^(?:但|我|你|您)/u.test(m[0].trim())) {
                head.end = position.end;
                head.text = turn.content.slice(head.start, head.end);
              } else {
                prior.clauses.push({ ...position, text, stance: directStance(text) });
              }
            }
            continue;
          }
          current = undefined;
          const historyBeforeRevision = correcting !== undefined && typeof scope === "object" && scope.correction
            ? { ...prior, clauses: prior.clauses.slice(0, correcting) } : prior;
          correcting = undefined;
          for (const { sequence, start, end } of referred(historyBeforeRevision, scope, trigger)) {
            const corrections = sources.get(sequence)!.corrections;
            if (!corrections.some(c => c.start === start && c.end === end)) {
              corrections.push({ sequence, start, end, by: turn.sequence });
            }
          }
        }
      }
    }
  }
  return sources;
}
