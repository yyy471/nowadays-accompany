/** 角色回复的自然句段：文字先独立可读，表情与语音按段关联。 */
import { replyFormat } from "./reply-format.js";
import { actionEndAt, ATX_HEADING, inlineLiteralEnd, isPhoneStageParenthetical, quoteSpanAt, QUOTE_PAIRS } from "./dialogue-markup.js";
type DialogueMode = "chat" | "story" | "phone";
export type MessageSegmentKind = "speech" | "narration";

/** “有人说：‘我……’”里的第一人称可能属于转述对象，不能默认归给发消息的人。 */
export function containsReportedSpeech(text: string): boolean {
  return /(?:说|问|写|道|转述|回复|转发|引用|原话)(?:过|了)?[：:]?\s*[“「『"'‘]/u.test(text);
}

export interface MessageSegmentDraft {
  ordinal: number;
  kind: MessageSegmentKind;
  /** 仅标记明确署名的其他说话人，不能用本角色音色朗读。 */
  otherSpeaker?: string;
  text: string;
  startOffset: number;
  endOffset: number;
}

export const SHORT_SEGMENT_CHARS = 8;
export const MAX_MERGED_CHARS = 30;
/** 群聊兼容整棒无引号口语。明确使用对白标记时，沿用故事模式区分台词和叙述。 */
export const ROOM_SPEECH_MARKER = /[“「『]|(?:台词|对白)\s*[：:]/u;
export const WRITTEN_QUOTE_SUFFIXES = ["二字", "两个字", "几个字", "这行字", "的字样", "按钮"] as const;
const CLOSING_MARKS = new Set(["”", "’", "」", "』", "）", ")", "】", "]", '"', "'"]);
const OPENING_BRACKETS = new Set(["（", "(", "【"]);
const CLOSING_BRACKETS = new Set(["）", ")", "】"]);
interface LineRange {
  start: number;
  end: number;
}

interface KindSpan {
  start: number;
  end: number;
  kind: MessageSegmentKind;
  otherSpeaker?: string;
}

interface TextPiece {
  start: number;
  end: number;
}

interface CollectedPiece extends KindSpan {
  span: number;
}

/**
 * 按自然句段切分回复正文。
 * 先确定显式旁白、星号动作和同行台词的归属，再在范围内断句。
 * 片段范围始终满足 content.slice(startOffset, endOffset) === text。
 */
export function segmentMessage(
  content: string,
  mode: DialogueMode = "chat",
  breakOffsets: readonly number[] = [],
  roleName?: string,
): MessageSegmentDraft[] {
  if (replyFormat(content)) return [{ ordinal: 0, kind: "speech", text: content, startOffset: 0, endOffset: content.length }];
  const breaks = normalizeBreakOffsets(breakOffsets);
  const collected: CollectedPiece[] = [];
  let spanIndex = 0;
  const writtenQuotes = new Set<number>();
  for (const line of splitLines(content)) {
    const spans = classifyLine(content, line, mode, writtenQuotes, roleName);
    for (const span of spans) {
      // 先确定整句归属，句中换装或切背景时每个片段都继承同一说话人。
      const sentences = splitSpan(content, span, writtenQuotes);
      for (const piece of splitSpansAtBreaks(content, sentences, breaks)) {
        collected.push({ ...piece, span: spanIndex });
      }
      spanIndex += 1;
    }
  }
  const merged: CollectedPiece[] = [];
  for (const piece of collected) {
    const previous = merged.at(-1);
    if (
      previous !== undefined &&
      previous.span === piece.span &&
      previous.kind === piece.kind &&
      !breaks.some(offset => offset >= previous.end && offset <= piece.start) &&
      shouldMerge(content, previous, piece)
    ) {
      previous.end = piece.end;
      continue;
    }
    merged.push({ ...piece });
  }
  return merged.map((piece, ordinal) => {
    const text = content.slice(piece.start, piece.end);
    return {
      ordinal,
      kind: piece.kind,
      ...(piece.otherSpeaker && { otherSpeaker: piece.otherSpeaker }),
      text,
      startOffset: piece.start,
      endOffset: piece.end,
    };
  });
}

/** 旧文档判据曾把含行内格式的演出全文存为一个 speech。 */
export function legacyInlineReplySegments(content: string, mode: DialogueMode = "chat"): MessageSegmentDraft[] | null {
  if (!/\*\*[^*\n]+\*\*|__[^_\n]+__|\x60[^\x60\n]+\x60|\]\(/u.test(content)) return null;
  const segments = segmentMessage(content, mode);
  return segments.some(segment => segment.kind === "narration" || segment.otherSpeaker) ? segments : null;
}

/** 旧句段已被阅读进度、过场图引用。按原文范围校正发声归属，保留原编号与边界。 */
export function legacySpeakerCorrections(
  content: string,
  mode: DialogueMode,
  roleName: string,
  saved: readonly { kind?: MessageSegmentKind; startOffset?: number; endOffset?: number }[],
) {
  const segments = segmentMessage(content, mode, [], roleName);
  const changes: Array<{ index: number; kind: MessageSegmentKind; otherSpeaker?: string }> = [];
  let cursor = 0;
  for (const [index, old] of saved.entries()) {
    if (old.kind !== "speech" || old.startOffset === undefined || old.endOffset === undefined) continue;
    while (segments[cursor] && segments[cursor]!.endOffset <= old.startOffset) cursor++;
    const next = segments[cursor];
    if (!next) break;
    if (old.startOffset >= next.startOffset && old.endOffset <= next.endOffset) {
      if (next.kind === "narration" || next.otherSpeaker) {
        changes.push({ index, kind: next.kind, ...(next.otherSpeaker && { otherSpeaker: next.otherSpeaker }) });
      }
    } else if (old.endOffset <= next.startOffset && NAME_PREFIX.test(content.slice(old.startOffset, old.endOffset))) {
      changes.push({ index, kind: "narration" });
    }
  }
  return changes;
}

/** 排除仍会被续写、短句合并或未闭合标记改变的尾部。 */
export function settledMessageSegments(
  content: string,
  mode: DialogueMode = "chat",
  breakOffsets: readonly number[] = [],
  roleName?: string,
): MessageSegmentDraft[] {
  if (replyFormat(content)) return [];
  const drafts = segmentMessage(content, mode, breakOffsets, roleName);
  const lineStart = Math.max(content.lastIndexOf("\n"), content.lastIndexOf("\r")) + 1;
  const last = drafts.at(-1);
  if (last === undefined || last.endOffset <= lineStart) {
    return drafts;
  }
  const line = content.slice(lineStart);
  // 动作和引号可能改变同行短段的类型与合并范围，等换行再发布。
  const hasInlineFormatting = /[*（(【“「『\x60\[]|__|^(?:旁白|台词|对白)\s*[:：]/.test(line.trimStart());
  const boundary = hasInlineFormatting ? lineStart : last.startOffset;
  return drafts.filter((draft) => draft.endOffset <= boundary);
}

function splitLines(content: string): LineRange[] {
  const lines: LineRange[] = [];
  let start = 0;
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index] ?? "";
    if (char === "\n" || char === "\r") {
      lines.push({ start, end: index });
      start = index + 1;
    }
  }
  lines.push({ start, end: content.length });
  return lines;
}

function classifyLine(
  content: string, line: LineRange, mode: DialogueMode, writtenQuotes: Set<number>, roleName?: string,
): KindSpan[] {
  const trimmed = trimRange(content, line.start, line.end);
  if (trimmed === null) {
    return [];
  }
  const text = content.slice(trimmed.start, trimmed.end);
  const heading = ATX_HEADING.exec(content.slice(line.start, line.end));
  if (heading !== null) {
    const body = trimRange(content, line.start + heading[0].length, trimmed.end);
    return body === null ? [] : [{ ...body, kind: "narration" }];
  }
  const marker = /^(?:(旁白|台词|对白)\s*[：:]|【旁白】)\s*/.exec(text);
  const kind = marker !== null
    ? marker[1] === "台词" || marker[1] === "对白" ? "speech" : "narration"
    : mode === "story" ? "narration" : "speech";
  return inlineSpans(content, trimmed.start + (marker?.[0].length ?? 0), trimmed.end, kind, mode, writtenQuotes, roleName);
}

// 只认完整署名。「她说：」等叙事引导语和「纸条上写着」仍属于原段。
const NAME_PREFIX = /(?:^|[。！？!?…]\s*)(?:\*\*)?([\p{L}\p{N}·_-]{1,32})(?:\*\*)?\s*[:：](?:\*\*)?\s*$/u;
const SPEAKING_CUE = /(?:说|问|道|喊|叫|答|念|回应|回答|开口|低语|嘀咕|喃喃|补充)(?:了声|了一句|着)?[：:]?$/u;
const WRITTEN_CUE = /(?:写着|写了|写的是|写道|写满了|写有|刻着|刻有|印着|印有|标着|贴着|显示|注明|题着|绣着|留下一行字|字样|(?:便条|纸条|字条|招牌|门牌|牌子)(?:上面?|里)?(?:是|有)?|短信|标语|标签|引用|想起|心想|默念|说过|提过|转述)\s*[：:]?$/u;

function speakerLabel(prefix: string, roleName?: string) {
  const match = NAME_PREFIX.exec(prefix);
  const name = match?.[1];
  // “她别过脸去：”一类动作引出下一句，不能把整段动作认作署名。
  if (name && name !== roleName && /^[她他它我你您].+/u.test(name)) return null;
  return match;
}

/** 成对标记各占一个独立范围，句段之间不能跨标记合并。 */
function inlineSpans(
  content: string, start: number, end: number, kind: MessageSegmentKind,
  mode: DialogueMode, writtenQuotes: Set<number>, roleName?: string,
): KindSpan[] {
  const spans: KindSpan[] = [];
  let cursor = start;
  let index = start;
  let plainKind = kind;
  let otherSpeaker: string | undefined;
  while (index < end) {
    const literalEnd = inlineLiteralEnd(content, index, end);
    if (literalEnd !== null) {
      index = literalEnd;
      continue;
    }
    const speechMarker = plainKind === "narration"
      ? /^(?:台词|对白)\s*[：:]\s*/.exec(content.slice(index, end))
      : null;
    if (speechMarker !== null) {
      pushSpan(spans, content, cursor, index, plainKind);
      index += speechMarker[0].length;
      cursor = index;
      plainKind = "speech";
      otherSpeaker = undefined;
      continue;
    }
    const quote = quoteSpanAt(content, index, end);
    if (quote !== null) {
      const prefix = content.slice(cursor, index).trimEnd();
      const spoken = SPEAKING_CUE.test(prefix);
      const written = WRITTEN_CUE.test(prefix) || WRITTEN_QUOTE_SUFFIXES.some(suffix =>
        quote.end + suffix.length <= end && content.startsWith(suffix, quote.end));
      if (mode !== "phone" && (written || (!spoken && /[\p{L}\p{N}]$/u.test(prefix)))) {
        // 文字引用连同引号保留在原句，不能单独触发语音或打断阅读。
        if (written) writtenQuotes.add(index);
        index = quote.end;
        continue;
      }
      const label = mode !== "phone" && !spoken ? speakerLabel(prefix, roleName) : null;
      const name = label?.[1];
      if (prefix || cursor === start) otherSpeaker = name === roleName ? undefined : name;
      const labelStart = label ? cursor + label.index + (/^[。！？!?…]/u.test(label[0]) ? 1 : 0) : index;
      pushSpan(spans, content, cursor, labelStart, plainKind);
      pushSpan(spans, content, quote.start + 1, quote.end - 1, "speech", otherSpeaker);
      plainKind = kind;
      index = quote.end;
      cursor = index;
      continue;
    }
    const beforeBracket = /[（(【]/u.test(content[index] ?? "") ? content.slice(cursor, index).trimEnd() : "";
    const actionEnd = actionEndAt(content, index, end, !beforeBracket || /[。！？!?…；;：:]$/u.test(beforeBracket));
    if (actionEnd > index + 1) {
      // 手机模式下，圆括号内若含条件/否定/补充说明而非舞台动作，则保留在口语正文内。
      if (mode === "phone" && (content[index] === "（" || content[index] === "(") &&
          !isPhoneStageParenthetical(content.slice(index + 1, actionEnd))) {
        index = actionEnd + 1;
        continue;
      }
      otherSpeaker = undefined;
      pushSpan(spans, content, cursor, index, plainKind);
      pushSpan(spans, content, index + 1, actionEnd, "narration");
      index = actionEnd + 1;
      cursor = index;
      continue;
    }
    index += 1;
  }
  pushSpan(spans, content, cursor, end, plainKind);
  return spans;
}

function pushSpan(
  spans: KindSpan[],
  content: string,
  start: number,
  end: number,
  kind: MessageSegmentKind,
  otherSpeaker?: string,
): void {
  const range = trimRange(content, start, end);
  if (range !== null) {
    spans.push({ ...range, kind, ...(otherSpeaker && { otherSpeaker }) });
  }
}

function splitSpan(content: string, span: KindSpan, writtenQuotes: ReadonlySet<number>): KindSpan[] {
  const pieces: KindSpan[] = [];
  let kind = span.kind;
  let start = -1;
  let depth = 0;
  let quoteDepth = 0;
  let index = span.start;
  const closePiece = (end: number): void => {
    if (start >= 0) {
      const range = trimRange(content, start, end);
      if (range !== null) {
        pieces.push({ ...span, ...range, kind });
      }
      start = -1;
    }
    kind = span.kind;
    depth = 0;
    quoteDepth = 0;
  };
  while (index < span.end) {
    const char = content[index] ?? "";
    if (start < 0) {
      if (isWhitespace(char)) {
        index += 1;
        continue;
      }
      start = index;
    }
    const literalEnd = inlineLiteralEnd(content, index, span.end);
    if (literalEnd !== null) {
      index = literalEnd;
      continue;
    }
    if (OPENING_BRACKETS.has(char)) {
      depth += 1;
      index += 1;
      continue;
    }
    if (CLOSING_BRACKETS.has(char)) {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    const quoteClose = QUOTE_PAIRS[char];
    if (quoteClose !== undefined) {
      // 只把含纸面引用的自然句归为旁白，前后同一行的口语仍可发声。
      if (writtenQuotes.has(index)) kind = "narration";
      quoteDepth += 1;
      index += 1;
      continue;
    }
    if (quoteDepth > 0 && Object.values(QUOTE_PAIRS).includes(char)) {
      quoteDepth = Math.max(0, quoteDepth - 1);
      index += 1;
      continue;
    }
    if (depth === 0 && quoteDepth === 0 && isSentenceEnd(content, index, span.end)) {
      let end = index + 1;
      while (end < span.end && isSentenceEnd(content, end, span.end)) {
        end += 1;
      }
      while (end < span.end && CLOSING_MARKS.has(content[end] ?? "")) {
        end += 1;
      }
      closePiece(end);
      index = end;
      continue;
    }
    index += 1;
  }
  closePiece(span.end);
  return pieces;
}

function isSentenceEnd(content: string, index: number, end: number): boolean {
  const char = content[index] ?? "";
  if (
    char === "。" ||
    char === "！" ||
    char === "？" ||
    char === "!" ||
    char === "?" ||
    char === "…"
  ) {
    return true;
  }
  if (char === ".") {
    const next = content[index + 1];
    return index + 1 >= end || next === undefined || isWhitespace(next);
  }
  return false;
}

function shouldMerge(
  content: string,
  left: TextPiece,
  right: TextPiece,
): boolean {
  const leftChars = countChars(content.slice(left.start, left.end));
  const rightChars = countChars(content.slice(right.start, right.end));
  return (
    (leftChars < SHORT_SEGMENT_CHARS || rightChars < SHORT_SEGMENT_CHARS) &&
    leftChars + rightChars <= MAX_MERGED_CHARS
  );
}

function trimRange(
  content: string,
  start: number,
  end: number,
): { start: number; end: number } | null {
  let from = start;
  let to = end;
  while (from < to && isWhitespace(content[from] ?? "")) {
    from += 1;
  }
  while (to > from && isWhitespace(content[to - 1] ?? "")) {
    to -= 1;
  }
  return from < to ? { start: from, end: to } : null;
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

function countChars(value: string): number {
  return Array.from(value).length;
}

function normalizeBreakOffsets(offsets: readonly number[]): number[] {
  if (offsets.length === 0) return [];
  return [...new Set(offsets.filter((offset) => Number.isInteger(offset) && offset > 0))].sort((a, b) => a - b);
}

/** 在换装等显式边界处拆分同行片段，防止前后分句被短句合并到同一句段。 */
function splitSpansAtBreaks(
  content: string,
  spans: readonly KindSpan[],
  breaks: readonly number[],
): KindSpan[] {
  if (breaks.length === 0 || spans.length === 0) return [...spans];
  const result: KindSpan[] = [];
  for (const span of spans) {
    let cursor = span.start;
    for (const offset of breaks) {
      if (offset <= cursor || offset >= span.end) continue;
      const head = trimRange(content, cursor, offset);
      if (head !== null) result.push({ ...span, ...head });
      cursor = offset;
    }
    const tail = trimRange(content, cursor, span.end);
    if (tail !== null) result.push({ ...span, ...tail });
  }
  return result;
}
