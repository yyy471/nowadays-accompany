/**
 * B3 标签抓取流式剥离：按角色启用的预设条目声明的自定义起止标签
 * （例如 `<status>...</status>`）从模型输出流中剥离内部区块并收集抓取正文。
 *
 * 与 `InlineSceneTagParser`、`InlinePerformanceTagParser` 保持同一流式边界：
 * - 在确认闭合标签前，只保留可能匹配某条开标签的最长尾部前缀；
 * - 一旦进入抓标签区间，收集内部文本并在遇到对应闭标签时产出；
 * - 超过单块上限或断流结束时仍未闭合，整段静默丢弃，绝不泄漏进聊天气泡或续写上下文。
 */

export interface CaptureTagSpec {
  itemId: string;
  open: string;
  close: string;
}

export interface CapturedTagBlock {
  itemId: string;
  content: string;
}

export interface InlineCaptureTagOptions {
  specs: readonly CaptureTagSpec[];
  maxBlockLength?: number;
}

export interface InlineCaptureChunk {
  text: string;
  captures: CapturedTagBlock[];
  truncatedCount: number;
}

export interface InlineCaptureParseResult {
  text: string;
  captures: CapturedTagBlock[];
  truncatedCount: number;
}

const DEFAULT_MAX_CAPTURE_BLOCK_LENGTH = 16_384;

export class InlineCaptureTagParser {
  private readonly specs: readonly CaptureTagSpec[];
  private readonly maxBlockLength: number;
  private buffer = "";
  private activeSpec: CaptureTagSpec | null = null;
  truncatedCount = 0;

  constructor(options: InlineCaptureTagOptions) {
    this.specs = options.specs.filter(
      (spec) => spec.open.length > 0 && spec.close.length > 0,
    );
    this.maxBlockLength =
      options.maxBlockLength ?? DEFAULT_MAX_CAPTURE_BLOCK_LENGTH;
  }

  push(chunk: string): InlineCaptureChunk {
    if (chunk.length > 0) {
      this.buffer += chunk;
    }
    return this.drain(false);
  }

  flush(): InlineCaptureChunk {
    return this.drain(true);
  }

  private drain(final: boolean): InlineCaptureChunk {
    if (this.specs.length === 0) {
      const text = this.buffer;
      this.buffer = "";
      return { text, captures: [], truncatedCount: 0 };
    }
    const captures: CapturedTagBlock[] = [];
    let truncatedCount = 0;
    let text = "";

    for (;;) {
      if (this.activeSpec !== null) {
        const closeIndex = this.buffer.indexOf(this.activeSpec.close);
        if (closeIndex >= 0) {
          const body = this.buffer.slice(0, closeIndex).trim();
          this.buffer = this.buffer.slice(
            closeIndex + this.activeSpec.close.length,
          );
          if (body.length > 0) {
            captures.push({ itemId: this.activeSpec.itemId, content: body });
          }
          this.activeSpec = null;
          continue;
        }
        if (final || this.buffer.length > this.maxBlockLength) {
          this.buffer = "";
          this.activeSpec = null;
          truncatedCount += 1;
          this.truncatedCount += 1;
        }
        break;
      }

      const match = findEarliestOpen(this.buffer, this.specs);
      if (match === null) {
        if (final) {
          text += this.buffer;
          this.buffer = "";
        } else {
          const hold = trailingAnyOpenPrefixLength(this.buffer, this.specs);
          const safe = this.buffer.length - hold;
          if (safe > 0) {
            text += this.buffer.slice(0, safe);
            this.buffer = this.buffer.slice(safe);
          }
        }
        break;
      }

      if (match.index > 0) {
        text += this.buffer.slice(0, match.index);
      }
      this.buffer = this.buffer.slice(match.index + match.spec.open.length);
      this.activeSpec = match.spec;
    }

    return { text, captures, truncatedCount };
  }
}

export function parseInlineCaptureTags(
  input: string,
  options: InlineCaptureTagOptions,
): InlineCaptureParseResult {
  const parser = new InlineCaptureTagParser(options);
  const head = parser.push(input);
  const tail = parser.flush();
  return {
    text: head.text + tail.text,
    captures: [...head.captures, ...tail.captures],
    truncatedCount: head.truncatedCount + tail.truncatedCount,
  };
}

function findEarliestOpen(
  buffer: string,
  specs: readonly CaptureTagSpec[],
): { index: number; spec: CaptureTagSpec } | null {
  let best: { index: number; spec: CaptureTagSpec } | null = null;
  for (const spec of specs) {
    const index = buffer.indexOf(spec.open);
    if (index < 0) continue;
    if (
      best === null ||
      index < best.index ||
      (index === best.index && spec.open.length > best.spec.open.length)
    ) {
      best = { index, spec };
    }
  }
  return best;
}

function trailingAnyOpenPrefixLength(
  buffer: string,
  specs: readonly CaptureTagSpec[],
): number {
  let maxHold = 0;
  for (const spec of specs) {
    const upper = Math.min(spec.open.length - 1, buffer.length);
    for (let len = upper; len > maxHold; len -= 1) {
      if (buffer.endsWith(spec.open.slice(0, len))) {
        maxHold = len;
        break;
      }
    }
  }
  return maxHold;
}
