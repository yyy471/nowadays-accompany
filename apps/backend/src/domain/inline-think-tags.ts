/**
 * 对话内联思考链标签流式剥离：从模型增量输出流中移除
 * `<think>...</think>`、`<thinking>...</thinking>`、`<thought>...</thought>`，
 * 防止推理草稿泄漏进可见回复、污染历史，或触发 `replyFormat() === 'literal'` 导致演出排版退化。
 *
 * - 须排在流式剥离链最前（先于 `InlineSceneTagParser`），避免 `<thinking>` 内起草的
 *   未闭合 `[[nd:scene]]` 或测试片段污染场景账本或吞噬真实正文；
 * - 跨分片保持完整前缀/闭合符匹配状态；断流或超长未闭合时直接丢弃缓冲，绝不外泄思考草稿。
 */

export interface InlineThinkTagOptions {
  /** 是否启用思考标签剥离；默认 true。 */
  enabled?: boolean;
  /** 单段思考块最大字符数；超限未闭合时丢弃并恢复普通扫描。 */
  maxBlockLength?: number;
}

export interface InlineThinkChunk {
  text: string;
  strippedCount: number;
  truncatedCount: number;
}

export interface InlineThinkParseResult {
  text: string;
  strippedCount: number;
  truncatedCount: number;
}

const DEFAULT_MAX_THINK_BLOCK_LENGTH = 65_536;
const OPEN_THINK_PATTERN = /<(thinking|thought|think)(?:\s[^>\n]*)?>/iu;
const TRAILING_OPEN_PREFIX = /^<(?:(?:t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?|o(?:u(?:g(?:h(?:t)?)?)?)?)?)?)?)?(?:\s[^>\n]*)?)?$/iu;

function closingTagPattern(tagName: string): RegExp {
  return new RegExp(`</${tagName}\\s*>`, "iu");
}

function trailingPrefixLength(buffer: string): number {
  const ltIndex = buffer.lastIndexOf("<");
  if (ltIndex < 0) return 0;
  const tail = buffer.slice(ltIndex);
  // 最长合法开标签（含紧凑属性）限制在 48 字符内；超过则放行前面文本避免无界滞留。
  if (tail.length > 48) return 0;
  return TRAILING_OPEN_PREFIX.test(tail) ? tail.length : 0;
}

export class InlineThinkTagParser {
  private readonly enabled: boolean;
  private readonly maxBlockLength: number;
  private buffer = "";
  private activeTag: string | null = null;
  private droppedBlockLength = 0;
  private trimLeadingNewline = false;
  strippedCount = 0;
  truncatedCount = 0;

  constructor(options: InlineThinkTagOptions = {}) {
    this.enabled = options.enabled !== false;
    this.maxBlockLength =
      options.maxBlockLength ?? DEFAULT_MAX_THINK_BLOCK_LENGTH;
  }

  push(chunk: string): InlineThinkChunk {
    if (!this.enabled) {
      return { text: chunk, strippedCount: 0, truncatedCount: 0 };
    }
    if (chunk.length > 0) {
      this.buffer += chunk;
    }
    return this.drain(false);
  }

  flush(): InlineThinkChunk {
    if (!this.enabled) {
      return { text: "", strippedCount: 0, truncatedCount: 0 };
    }
    return this.drain(true);
  }

  private drain(final: boolean): InlineThinkChunk {
    let text = "";
    let strippedCount = 0;
    let truncatedCount = 0;

    for (;;) {
      if (this.trimLeadingNewline) {
        if (this.buffer.length === 0) {
          break;
        }
        if (this.buffer.startsWith("\r\n")) {
          this.buffer = this.buffer.slice(2);
          this.trimLeadingNewline = false;
          continue;
        }
        if (this.buffer.startsWith("\n")) {
          this.buffer = this.buffer.slice(1);
          this.trimLeadingNewline = false;
          continue;
        }
        if (this.buffer === "\r" && !final) {
          break;
        }
        this.trimLeadingNewline = false;
      }

      if (this.activeTag !== null) {
        const closeMatch = closingTagPattern(this.activeTag).exec(this.buffer);
        if (closeMatch !== null) {
          this.buffer = this.buffer.slice(
            closeMatch.index + closeMatch[0].length,
          );
          this.activeTag = null;
          this.droppedBlockLength = 0;
          strippedCount += 1;
          this.strippedCount += 1;
          this.trimLeadingNewline = true;
          continue;
        }
        if (final || this.droppedBlockLength + this.buffer.length > this.maxBlockLength) {
          this.buffer = "";
          this.activeTag = null;
          this.droppedBlockLength = 0;
          truncatedCount += 1;
          this.truncatedCount += 1;
          break;
        }
        // 保留尾部可能被分片截断的闭标签前缀（如 "</think"），丢弃更早的无用推理文本以节省内存，同时累计总块长。
        const keepTail = Math.min(this.buffer.length, 32);
        if (this.buffer.length > keepTail) {
          this.droppedBlockLength += this.buffer.length - keepTail;
          this.buffer = this.buffer.slice(this.buffer.length - keepTail);
        }
        break;
      }

      const openMatch = OPEN_THINK_PATTERN.exec(this.buffer);
      if (openMatch === null) {
        if (final) {
          text += this.buffer;
          this.buffer = "";
        } else {
          const hold = trailingPrefixLength(this.buffer);
          const safeLength = this.buffer.length - hold;
          if (safeLength > 0) {
            text += this.buffer.slice(0, safeLength);
            this.buffer = this.buffer.slice(safeLength);
          }
        }
        break;
      }

      if (openMatch.index > 0) {
        text += this.buffer.slice(0, openMatch.index);
      }
      this.buffer = this.buffer.slice(openMatch.index + openMatch[0].length);
      this.activeTag = openMatch[1]!.toLowerCase();
      this.droppedBlockLength = 0;
    }

    return { text, strippedCount, truncatedCount };
  }
}

/** 一次性剥离完整文本中的思考标签；流式调用请使用 {@link InlineThinkTagParser}。 */
export function parseInlineThinkTags(
  input: string,
  options: InlineThinkTagOptions = {},
): InlineThinkParseResult {
  const parser = new InlineThinkTagParser(options);
  const head = parser.push(input);
  const tail = parser.flush();
  return {
    text: head.text + tail.text,
    strippedCount: head.strippedCount + tail.strippedCount,
    truncatedCount: head.truncatedCount + tail.truncatedCount,
  };
}
