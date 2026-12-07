/** 对话标记扫描供句段切分与标题格式判定共用。 */
export const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+/m;
const ACTION_BRACKETS: Readonly<Record<string, string>> = { "（": "）", "(": ")", "【": "】" };
const INLINE_LITERAL = /(?:\*\*[^*\n]+\*\*|__[^_\n]+__|\x60[^\x60\n]+\x60|\[[^\]\n]+\]\([^\s)]+\))/y;
export const QUOTE_PAIRS: Readonly<Record<string, string>> = {
  "“": "”",
  "「": "」",
  "『": "』",
};

export function actionEndAt(content: string, index: number, end: number, allowBracket: boolean): number {
  const char = content[index] ?? "";
  const closing = ACTION_BRACKETS[char];
  if (closing && allowBracket) return closingBracketAt(content, index, end, closing);
  if (char === "*" && content[index - 1] !== "*" &&
      (content[index + 1] !== "*" || inlineLiteralEnd(content, index + 1, end) !== null)) {
    return closingStarAt(content, index, end);
  }
  return -1;
}

export function inlineLiteralEnd(content: string, index: number, end: number): number | null {
  INLINE_LITERAL.lastIndex = index;
  const match = INLINE_LITERAL.exec(content);
  return match !== null && INLINE_LITERAL.lastIndex <= end ? INLINE_LITERAL.lastIndex : null;
}

function closingStarAt(content: string, index: number, end: number): number {
  let emphasisEnd = -1;
  for (let next = index + 1; next < end; next += 1) {
    const literalEnd = inlineLiteralEnd(content, next, end);
    if (literalEnd !== null) {
      emphasisEnd = literalEnd;
      next = literalEnd - 1;
    } else if (content[next] === "*" && (next === emphasisEnd || content[next - 1] !== "*") && content[next + 1] !== "*") {
      return next;
    }
  }
  return -1;
}

function closingBracketAt(content: string, index: number, end: number, closing: string): number {
  const expected = [closing];
  for (let next = index + 1; next < end; next += 1) {
    const char = content[next] ?? "";
    if (ACTION_BRACKETS[char]) {
      expected.push(ACTION_BRACKETS[char]);
    } else if (char === expected.at(-1)) {
      expected.pop();
      if (expected.length === 0) return next;
    }
  }
  return -1;
}

export function quoteSpanAt(
  content: string,
  index: number,
  end: number,
): { start: number; end: number } | null {
  const open = content[index] ?? "";
  const close = QUOTE_PAIRS[open];
  if (close === undefined) {
    return null;
  }
  for (let next = index + 1; next < end; next += 1) {
    if (content[next] === close) {
      return { start: index, end: next + 1 };
    }
  }
  return null;
}
