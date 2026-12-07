import { actionEndAt, ATX_HEADING, quoteSpanAt } from "./dialogue-markup.js";

/** 对话与桌面历史共用的文本判别。单星号动作、全角括号仍走角色演出。 */
export function replyFormat(text: string): 'markdown' | 'literal' | null {
  const value = text.trimStart();
  if (!value) return null;
  if (/^(?:#![^\n]+\n|(?:async +)?def +\w+\([^\n]*\)[^\n]*:\s*\n|(?:export +)?(?:async +)?function +[\w$]+\([^\n]*\)\s*\{|\[[\w.-]+\]\s*\n[\w.-]+\s*=)/.test(value)) return 'literal';
  if (/^(?:\{\s*(?:"|\}|$)|\[\s*(?:\{|\[|"|\]|-?\d|true\b|false\b|null\b))/.test(value)) return 'literal';
  if (/^(?:<\?xml\b|<!doctype\b|<([\w:-]+)(?:\s[^>]*|\/?)>[\s\S]*<\/\1>)/i.test(value) ||
      /^(?:---\r?\n)?[\w.-]+:[^\n]*\r?\n[ \t]*(?:[\w.-]+:|-[ \t])/.test(value)) return 'literal';
  if (/^ {0,3}(?:\x60{3,}|~{3,})/m.test(text) ||
      /^[ \t]*\|?[ \t]*:?-{3,}:?(?:[ \t]*\|[ \t]*:?-{3,}:?)*[ \t]*\|[ \t]*$/m.test(text) ||
      /^ {0,3}:?-{3,}:?(?:[ \t]*\|[ \t]*:?-{3,}:?)+[ \t]*$/m.test(text)) return 'markdown';
  if (/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+[^\r\n]+\r?\n {0,3}(?:[-+*]|\d+[.)])[ \t]+/m.test(text) ||
      /^ {0,3}>[ \t]+[^\r\n]+\r?\n {0,3}>[ \t]+/m.test(text)) return 'markdown';
  if (ATX_HEADING.test(text) && !text.split(/\r\n?|\n/u).some(isDialogueLine)) return 'markdown';
  return null;
}

/** 含成对台词且整行由演出标记组成，排除引用按钮名等说明正文。 */
function isDialogueLine(line: string): boolean {
  let hasSpeech = false;
  let index = 0;
  while (index < line.length) {
    if (/[ \t。！？!?…]/u.test(line.charAt(index))) {
      index += 1;
      continue;
    }
    const quote = quoteSpanAt(line, index, line.length);
    if (quote !== null && quote.end > index + 2) {
      hasSpeech = true;
      index = quote.end;
      continue;
    }
    const actionEnd = actionEndAt(line, index, line.length, true);
    if (actionEnd <= index + 1) return false;
    index = actionEnd + 1;
  }
  return hasSpeech;
}
