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
  "CONTINUITY_TOOL_CONFLICT", "CONTINUITY_NATIVE_UNSAFE",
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
const THINK_OPEN_PREFIXES = ["<think", "<thinking", "<thought"] as const;
const MAX_PENDING_OPEN_LITERAL = 2048;
const OPEN_CONTINUITY_PATTERN = /<nd-continuity(?:>|\s(?:[^<>\n]{0,32}>|[^<>\n]{33}|[^<>\n]{0,32}[<\n]))/iu;
const NESTED_OPEN = new RegExp("^" + OPEN_CONTINUITY_PATTERN.source, "iu");
const CLOSE_CONTINUITY = /^<\/nd-continuity\s*>/iu;
const CLOSE_PREFIX = "</nd-continuity";
const PARTIAL_CLOSE = /^<\/nd-continuity\s*$/iu;
const PARTIAL_RECORD = /^<nd-continuity\s[^<>\n]{0,32}$/iu;

function closingTagPattern(tagName: string): RegExp {
  return new RegExp(`</${tagName}\\s*>`, "iu");
}

function partialRecordOpen(value: string): boolean {
  return (value.length <= 14 && "<nd-continuity".startsWith(value.toLowerCase())) || PARTIAL_RECORD.test(value);
}

function isPartialThinkOpen(tail: string): boolean {
  if (!tail.startsWith("<") || tail.includes("\n") || tail.includes(">")) {
    return false;
  }
  const lower = tail.toLowerCase();
  if (THINK_OPEN_PREFIXES.some(name => name.startsWith(lower))) return true;
  return /^<(?:thinking|thought|think)(?:\s[^>\n]*)?$/iu.test(lower);
}

function matchPendingThinkOpenStart(tail: string): string | null {
  if (!tail.startsWith("<") || tail.includes("\n") || tail.includes(">")) return null;
  const m = /^<(thinking|thought|think)\s/iu.exec(tail);
  return m ? m[1]!.toLowerCase() : null;
}

function trailingPrefixLength(buffer: string, continuity: boolean, thinking: boolean): number {
  const ltIndex = buffer.lastIndexOf("<");
  if (ltIndex < 0) return 0;
  const tail = buffer.slice(ltIndex);
  if (continuity && partialRecordOpen(tail)) return tail.length;
  if (thinking && isPartialThinkOpen(tail)) return tail.length;
  return 0;
}

/** 块内丢弃时，若尾部存在可能被分片截断的同标签嵌套开标签或闭标签前缀，则完整保留该前缀。 */
function innerKeepTailLength(buffer: string, tagName: string): number {
  const minKeep = Math.min(buffer.length, 32);
  const ltIndex = buffer.lastIndexOf("<");
  if (ltIndex < 0) return minKeep;
  const tail = buffer.slice(ltIndex);
  if (tail.includes("\n") || tail.includes(">")) return minKeep;
  const lower = tail.toLowerCase();
  const openTag = `<${tagName}`;
  const closeTag = `</${tagName}`;
  const maybeOpen = openTag.startsWith(lower) || new RegExp(`^<${tagName}(?:\\s[^>\\n]*)?$`, "iu").test(lower);
  const maybeClose = closeTag.startsWith(lower) || new RegExp(`^</${tagName}\\s*$`, "iu").test(lower);
  return maybeOpen || maybeClose ? Math.max(minKeep, tail.length) : minKeep;
}

export class InlineThinkTagParser {
  private readonly enabled: boolean;
  private readonly continuity: boolean;
  private readonly thinking: boolean;
  private readonly thinkingStage?: InlineThinkTagParser;
  private readonly maxBlockLength: number;
  private buffer = "";
  private activeTag: string | null = null;
  private thinkDepth = 0;
  private thinkOverflowed = false;
  /** 超长属性的未闭合思考开标签状态（O(1) 内存吸收属性直到 `>` 或 `\n`，防止任意长度属性跨片泄漏）。 */
  private pendingOpenTag: string | null = null;
  private pendingOpenLiteral = "";
  private pendingOpenOverflowed = false;
  private pendingNestedOpen = false;
  private readonly maxContinuityLength: number;
  private readonly maxContinuityDepth: number;
  private continuityDepth = 0;
  private continuityLength = 0;
  private closeWhitespace = 0;
  private discardingContinuity = false;
  sawOverflow = false;

  /** 仅长度越界仍可扫描。结构失真后故障是终态，不能靠下一个闭符解除。 */
  get inPrivateBlock() {
    return this.continuityDepth > 0 || !!this.fault ||
      (this.continuity && this.buffer.length > 0 && partialRecordOpen(this.buffer));
  }

  private addContinuityLength(size: number) {
    if (this.discardingContinuity) return;
    this.continuityLength += size;
    if (this.continuityLength > this.maxContinuityLength) {
      this.discardingContinuity = this.sawOverflow = true;
      this.truncatedCount++;
    }
  }
  private fault?: InlineProtocolFault;
  private droppedBlockLength = 0;
  private trimLeadingNewline = false;
  strippedCount = 0;
  truncatedCount = 0;
  sawContinuity = false;

  constructor(options: InlineThinkTagOptions = {}) {
    this.continuity = !!options.continuity;
    // 先剥离全部私密记录，防止块内的 </think> 提前终止外部思考块并放出私密尾文。
    this.thinking = !this.continuity && options.enabled !== false;
    if (this.continuity && options.enabled !== false) {
      this.thinkingStage = new InlineThinkTagParser({ ...options, continuity: false });
    }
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
    return this.filterThinking(this.drain(false), false);
  }

  flush(): InlineThinkChunk {
    if (!this.enabled) {
      return { text: "", strippedCount: 0, truncatedCount: 0 };
    }
    return this.filterThinking(this.drain(true), true);
  }

  private filterThinking(chunk: InlineThinkChunk, final: boolean): InlineThinkChunk {
    if (!this.thinkingStage) return chunk;
    const head = this.thinkingStage.push(chunk.text);
    const tail = final ? this.thinkingStage.flush() : undefined;
    const stripped = head.strippedCount + (tail?.strippedCount ?? 0);
    const truncated = head.truncatedCount + (tail?.truncatedCount ?? 0);
    this.strippedCount += stripped;
    this.truncatedCount += truncated;
    return { ...chunk, text: head.text + (tail?.text ?? ""),
      strippedCount: chunk.strippedCount + stripped, truncatedCount: chunk.truncatedCount + truncated };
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
            this.addContinuityLength(close ? marker[0].length + this.closeWhitespace : [...marker[0]].length);
          }
          this.closeWhitespace = 0;
          if (!marker[0].endsWith(">")) {
            this.fault = "CONTINUITY_BLOCK_TOO_LONG";
            return;
          }
          if (!this.continuityDepth) return;
          continue;
        }
        if (!final && PARTIAL_CLOSE.test(this.buffer)) {
          // 跨片空白只留长度。若后面不是闭合符，仍须计入实际消费量。
          this.closeWhitespace = Math.min(this.maxContinuityLength + 1, this.closeWhitespace + this.buffer.length - CLOSE_PREFIX.length);
          this.buffer = CLOSE_PREFIX;
          return;
        }
        if (!final && (partialRecordOpen(this.buffer) ||
            (this.buffer.length <= CLOSE_PREFIX.length && CLOSE_PREFIX.startsWith(this.buffer.toLowerCase())))) return;
        this.addContinuityLength(this.closeWhitespace);
        this.closeWhitespace = 0;
      }
      if (!final && this.buffer.length === 1 && /[\uD800-\uDBFF]/u.test(this.buffer)) return;
      if (this.discardingContinuity && this.buffer[0] !== "<") {
        const marker = this.buffer.indexOf("<");
        this.buffer = marker < 0 ? "" : this.buffer.slice(marker);
        continue;
      }
      this.addContinuityLength(1);
      this.buffer = this.buffer.slice(this.buffer.codePointAt(0)! > 0xffff ? 2 : 1);
    }
    if (final) this.fault = this.discardingContinuity ? "CONTINUITY_BLOCK_TOO_LONG" : "CONTINUITY_BLOCK_UNCLOSED";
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
        const prior = this.truncatedCount;
        this.consumeContinuity(final);
        truncatedCount += this.truncatedCount - prior;
        if (this.fault) {
          this.buffer = "";
          if (!this.discardingContinuity) {
            this.truncatedCount++;
            truncatedCount++;
          }
          break;
        }
        if (this.continuityDepth) break;
        strippedCount++;
        this.strippedCount++;
        this.trimLeadingNewline = true;
        continue;
      }
      if (this.pendingOpenTag !== null) {
        const gt = this.buffer.indexOf(">");
        const nl = this.buffer.indexOf("\n");
        if (gt >= 0 && (nl < 0 || gt < nl)) {
          this.activeTag = this.pendingOpenTag;
          this.thinkDepth = 1;
          this.thinkOverflowed = false;
          this.droppedBlockLength = 0;
          this.pendingOpenTag = null;
          this.pendingOpenLiteral = "";
          this.pendingOpenOverflowed = false;
          this.buffer = this.buffer.slice(gt + 1);
          continue;
        }
        if (nl >= 0) {
          // 遇到换行仍未闭合，说明并非合法单行思考开标签，恢复普通文本流。
          if (!this.pendingOpenOverflowed) {
            text += this.pendingOpenLiteral + this.buffer.slice(0, nl + 1);
          } else {
            text += this.buffer.slice(nl + 1, nl + 1);
          }
          this.pendingOpenTag = null;
          this.pendingOpenLiteral = "";
          this.pendingOpenOverflowed = false;
          this.buffer = this.buffer.slice(nl + 1);
          continue;
        }
        if (final) {
          if (!this.pendingOpenOverflowed) {
            text += this.pendingOpenLiteral + this.buffer;
          }
          this.pendingOpenTag = null;
          this.pendingOpenLiteral = "";
          this.pendingOpenOverflowed = false;
          this.buffer = "";
          break;
        }
        if (!this.pendingOpenOverflowed) {
          if (this.pendingOpenLiteral.length + this.buffer.length <= MAX_PENDING_OPEN_LITERAL) {
            this.pendingOpenLiteral += this.buffer;
          } else {
            this.pendingOpenLiteral = "";
            this.pendingOpenOverflowed = true;
          }
        }
        this.buffer = "";
        break;
      }

      if (this.activeTag !== null) {
        if (this.pendingNestedOpen) {
          const gt = this.buffer.indexOf(">");
          const nl = this.buffer.indexOf("\n");
          if (gt >= 0 && (nl < 0 || gt < nl)) {
            this.droppedBlockLength += gt + 1;
            this.buffer = this.buffer.slice(gt + 1);
            this.thinkDepth += 1;
            this.pendingNestedOpen = false;
            if (!this.thinkOverflowed && this.droppedBlockLength > this.maxBlockLength) {
              this.thinkOverflowed = true;
              truncatedCount += 1;
              this.truncatedCount += 1;
            }
            continue;
          }
          if (nl >= 0) {
            this.droppedBlockLength += nl + 1;
            this.buffer = this.buffer.slice(nl + 1);
            this.pendingNestedOpen = false;
            continue;
          }
          if (final) {
            this.buffer = "";
            this.pendingNestedOpen = false;
            this.activeTag = null;
            this.thinkDepth = 0;
            if (!this.thinkOverflowed) {
              truncatedCount += 1;
              this.truncatedCount += 1;
            }
            this.thinkOverflowed = false;
            this.droppedBlockLength = 0;
            break;
          }
          this.droppedBlockLength += this.buffer.length;
          this.buffer = "";
          break;
        }
        const closePattern = closingTagPattern(this.activeTag);
        const nestedOpenPattern = new RegExp(`<${this.activeTag}(?:\\s[^>\\n]*)?>`, "iu");
        const closeMatch = closePattern.exec(this.buffer);
        const openNested = nestedOpenPattern.exec(this.buffer);
        if (openNested !== null && (closeMatch === null || openNested.index < closeMatch.index)) {
          this.droppedBlockLength += openNested.index + openNested[0].length;
          this.buffer = this.buffer.slice(openNested.index + openNested[0].length);
          this.thinkDepth += 1;
          if (!this.thinkOverflowed && this.droppedBlockLength > this.maxBlockLength) {
            this.thinkOverflowed = true;
            truncatedCount += 1;
            this.truncatedCount += 1;
          }
          continue;
        }
        if (closeMatch !== null) {
          this.droppedBlockLength += closeMatch.index + closeMatch[0].length;
          this.buffer = this.buffer.slice(closeMatch.index + closeMatch[0].length);
          this.thinkDepth = Math.max(0, this.thinkDepth - 1);
          if (this.thinkDepth === 0) {
            this.activeTag = null;
            this.thinkOverflowed = false;
            this.droppedBlockLength = 0;
            strippedCount += 1;
            this.strippedCount += 1;
            this.trimLeadingNewline = true;
          }
          continue;
        }
        if (final) {
          this.buffer = "";
          this.activeTag = null;
          this.thinkDepth = 0;
          this.pendingNestedOpen = false;
          if (!this.thinkOverflowed) {
            truncatedCount += 1;
            this.truncatedCount += 1;
          }
          this.thinkOverflowed = false;
          this.droppedBlockLength = 0;
          break;
        }
        const nestedPartialIndex = this.buffer.lastIndexOf("<");
        if (nestedPartialIndex >= 0) {
          const tail = this.buffer.slice(nestedPartialIndex);
          if (
            tail.length > MAX_PENDING_OPEN_LITERAL &&
            !tail.includes("\n") &&
            !tail.includes(">") &&
            new RegExp(`^<${this.activeTag}\\s`, "iu").test(tail)
          ) {
            this.droppedBlockLength += this.buffer.length;
            this.buffer = "";
            this.pendingNestedOpen = true;
            break;
          }
        }
        if (!this.thinkOverflowed && this.droppedBlockLength + this.buffer.length > this.maxBlockLength) {
          // 超长未闭合时绝不重置 activeTag，继续保持丢弃态直到遇到匹配闭标签或流结束，防止草稿泄漏。
          this.thinkOverflowed = true;
          truncatedCount += 1;
          this.truncatedCount += 1;
        }
        // 保留尾部可能被分片截断的闭标签/嵌套开标签（含长属性）前缀，丢弃更早的无用推理文本以节省内存。
        const keepTail = innerKeepTailLength(this.buffer, this.activeTag);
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
          const hold = this.continuity ? trailingPrefixLength(this.buffer, true, false) : 0;
          const partial = hold > 0 && /^<nd-/iu.test(this.buffer.slice(-hold));
          text += partial ? this.buffer.slice(0, -hold) : this.buffer;
          if (partial) {
            this.fault = "CONTINUITY_BLOCK_UNCLOSED";
            this.truncatedCount++;
            truncatedCount++;
          }
          this.buffer = "";
        } else {
          const hold = trailingPrefixLength(this.buffer, this.continuity, this.thinking);
          const safeLength = this.buffer.length - hold;
          if (safeLength > 0) {
            text += this.buffer.slice(0, safeLength);
            this.buffer = this.buffer.slice(safeLength);
          }
          if (this.thinking && this.buffer.length > MAX_PENDING_OPEN_LITERAL) {
            const pendingTag = matchPendingThinkOpenStart(this.buffer);
            if (pendingTag !== null) {
              this.pendingOpenTag = pendingTag;
              this.pendingOpenLiteral = "";
              this.pendingOpenOverflowed = true;
              this.buffer = "";
            }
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
        this.discardingContinuity = false;
        this.continuityLength = 0;
      } else {
        this.activeTag = openMatch[1]!.toLowerCase();
        this.thinkDepth = 1;
        this.thinkOverflowed = false;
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
