/**
 * 对话内联思考链标签流式剥离：从模型增量输出流中移除
 * `<think>...</think>`、`<thinking>...</thinking>`、`<thought>...</thought>`，
 * 防止推理草稿泄漏进可见回复、污染历史，或触发 `replyFormat() === 'literal'` 导致演出排版退化。
 *
 * - 须排在流式剥离链最前（先于 `InlineSceneTagParser`），避免 `<thinking>` 内起草的
 *   未闭合 `[[nd:scene]]` 或测试片段污染场景账本或吞噬真实正文；
 * - 跨分片保持完整前缀/闭合符匹配状态；断流或超长未闭合时直接丢弃缓冲，绝不外泄思考草稿。
 */

export const INLINE_PROTOCOL_FAULTS = [
  "CONTINUITY_BLOCK_TOO_LONG", "CONTINUITY_BLOCK_UNCLOSED", "CONTINUITY_NESTING_EXCEEDED",
] as const;

export type InlineProtocolFault = typeof INLINE_PROTOCOL_FAULTS[number];

export interface InlineThinkTagOptions {
  /** 是否启用思考标签剥离；默认 true。 */
  enabled?: boolean;
  /** 单段思考块最大字符数；超限未闭合时丢弃并恢复普通扫描。 */
  maxBlockLength?: number;
  /** 直聊的临时事实记录也需先于补丁和演出标签丢弃，开关与思考标签独立。 */
  continuity?: boolean;
  /** 最外层标签之间的 Unicode 码点数，包含嵌套标记。 */
  maxContinuityLength?: number;
  maxContinuityDepth?: number;
}

export interface InlineThinkChunk {
  text: string;
  strippedCount: number;
  truncatedCount: number;
  fault?: InlineProtocolFault;
}

export type InlineThinkParseResult = InlineThinkChunk;

const DEFAULT_MAX_THINK_BLOCK_LENGTH = 65_536;
const OPEN_THINK_PATTERN = /<(thinking|thought|think)(?:\s[^>\n]*)?>/iu;
const OPEN_CONTINUITY_PATTERN = /<nd-continuity(?:>|\s(?:[^<>\n]{0,32}>|[^<>\n]{33}|[^<>\n]{0,32}[<\n]))/iu;
const NESTED_OPEN = new RegExp("^" + OPEN_CONTINUITY_PATTERN.source, "iu");
const CLOSE_CONTINUITY = /^<\/nd-continuity\s*>/iu;
const CLOSE_PREFIX = "</nd-continuity";
const PARTIAL_CLOSE = /^<\/nd-continuity\s*$/iu;
const PARTIAL_RECORD = /^<nd-continuity\s[^<>\n]{0,32}$/iu;
const TRAILING_OPEN_PREFIX = /^<(?:(?:t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?|o(?:u(?:g(?:h(?:t)?)?)?)?)?)?)?)?(?:\s[^>\n]*)?)?$/iu;

function closingTagPattern(tagName: string): RegExp {
  return new RegExp(`</${tagName}\\s*>`, "iu");
}

function partialRecordOpen(value: string): boolean {
  return (value.length <= 14 && "<nd-continuity".startsWith(value.toLowerCase())) || PARTIAL_RECORD.test(value);
}

function trailingPrefixLength(buffer: string, continuity: boolean): number {
  const ltIndex = buffer.lastIndexOf("<");
  if (ltIndex < 0) return 0;
  const tail = buffer.slice(ltIndex);
  if (continuity && partialRecordOpen(tail)) return tail.length;
  if (tail.length > 48) return 0;
  return TRAILING_OPEN_PREFIX.test(tail) ? tail.length : 0;
}

export class InlineThinkTagParser {
  private readonly enabled: boolean;
  private readonly continuity: boolean;
  private readonly thinking: boolean;
  private readonly maxBlockLength: number;
  private buffer = "";
  private activeTag: string | null = null;
  private readonly maxContinuityLength: number;
  private readonly maxContinuityDepth: number;
  private continuityDepth = 0;
  private continuityLength = 0;
  private closeWhitespace = 0;
  private fault?: InlineProtocolFault;
  private droppedBlockLength = 0;
  private trimLeadingNewline = false;
  strippedCount = 0;
  truncatedCount = 0;
  sawContinuity = false;

  constructor(options: InlineThinkTagOptions = {}) {
    this.continuity = !!options.continuity;
    this.thinking = options.enabled !== false;
    this.enabled = this.continuity || this.thinking;
    this.maxContinuityLength = options.maxContinuityLength ?? 256;
    this.maxContinuityDepth = Math.max(1, options.maxContinuityDepth ?? 4);
    this.maxBlockLength =
      options.maxBlockLength ?? DEFAULT_MAX_THINK_BLOCK_LENGTH;
  }

  push(chunk: string): InlineThinkChunk {
    if (!this.enabled) {
      return { text: chunk, strippedCount: 0, truncatedCount: 0 };
    }
    if (this.fault) return { text: "", strippedCount: 0, truncatedCount: 0, fault: this.fault };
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

  /** 只保留可能延续的标签前缀或半个代理对。计数贯穿整个最外层场记。 */
  private consumeContinuity(final: boolean): void {
    while (this.buffer.length) {
      if (this.buffer[0] === "<") {
        const close = CLOSE_CONTINUITY.exec(this.buffer);
        const marker = close ?? NESTED_OPEN.exec(this.buffer);
        if (marker) {
          this.buffer = this.buffer.slice(marker[0].length);
          this.continuityDepth += close ? -1 : 1;
          if (this.continuityDepth > this.maxContinuityDepth) {
            this.fault = "CONTINUITY_NESTING_EXCEEDED";
            return;
          }
          // 最外层闭标签不占正文预算。其余标记也计长，防止反复嵌套空块绕过上限。
          if (this.continuityDepth) {
            this.continuityLength += close ? marker[0].length + this.closeWhitespace : [...marker[0]].length;
          }
          this.closeWhitespace = 0;
          if (!marker[0].endsWith(">") || this.continuityLength > this.maxContinuityLength) {
            this.fault = "CONTINUITY_BLOCK_TOO_LONG";
            return;
          }
          if (!this.continuityDepth) return;
          continue;
        }
        if (!final && PARTIAL_CLOSE.test(this.buffer)) {
          // 跨片空白只留长度。若后面不是闭合符，仍须计入实际消费量。
          this.closeWhitespace += this.buffer.length - CLOSE_PREFIX.length;
          this.buffer = CLOSE_PREFIX;
          return;
        }
        if (!final && (partialRecordOpen(this.buffer) ||
            (this.buffer.length <= CLOSE_PREFIX.length && CLOSE_PREFIX.startsWith(this.buffer.toLowerCase())))) return;
        this.continuityLength += this.closeWhitespace;
        this.closeWhitespace = 0;
      }
      if (!final && this.buffer.length === 1 && /[\uD800-\uDBFF]/u.test(this.buffer)) return;
      if (++this.continuityLength > this.maxContinuityLength) {
        this.fault = "CONTINUITY_BLOCK_TOO_LONG";
        return;
      }
      this.buffer = this.buffer.slice(this.buffer.codePointAt(0)! > 0xffff ? 2 : 1);
    }
    if (final) this.fault = "CONTINUITY_BLOCK_UNCLOSED";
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

      if (this.fault) break;
      if (this.continuityDepth) {
        this.consumeContinuity(final);
        if (this.fault) {
          this.buffer = "";
          this.truncatedCount++;
          truncatedCount++;
          break;
        }
        if (this.continuityDepth) break;
        strippedCount++;
        this.strippedCount++;
        this.trimLeadingNewline = true;
        continue;
      }
      if (this.activeTag !== null) {
        const closeMatch = closingTagPattern(this.activeTag).exec(this.buffer);
        if (closeMatch !== null) {
          this.buffer = this.buffer.slice(closeMatch.index + closeMatch[0].length);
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

      const think = this.thinking ? OPEN_THINK_PATTERN.exec(this.buffer) : null;
      const record = this.continuity ? OPEN_CONTINUITY_PATTERN.exec(this.buffer) : null;
      const openMatch = record && (!think || record.index < think.index) ? record : think;
      if (openMatch === null) {
        if (final) {
          const hold = this.continuity ? trailingPrefixLength(this.buffer, true) : 0;
          const partial = hold > 0 && /^<nd-/iu.test(this.buffer.slice(-hold));
          text += partial ? this.buffer.slice(0, -hold) : this.buffer;
          if (partial) {
            this.fault = "CONTINUITY_BLOCK_UNCLOSED";
            this.truncatedCount++;
            truncatedCount++;
          }
          this.buffer = "";
        } else {
          const hold = trailingPrefixLength(this.buffer, this.continuity);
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
      if (openMatch === record) {
        this.sawContinuity = true;
        // 识别出场记名后，超长或损坏的属性也不可回退为可见文本。
        if (!openMatch[0].endsWith(">")) {
          this.fault = "CONTINUITY_BLOCK_TOO_LONG";
          this.buffer = "";
          this.truncatedCount++;
          truncatedCount++;
          break;
        }
        this.continuityDepth = 1;
        this.continuityLength = 0;
      } else {
        this.activeTag = openMatch[1]!.toLowerCase();
        this.droppedBlockLength = 0;
      }
    }

    return { text, strippedCount, truncatedCount, ...(this.fault && { fault: this.fault }) };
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
    ...(tail.fault && { fault: tail.fault }),
  };
}
