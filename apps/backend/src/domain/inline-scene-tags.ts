/**
 * DL-210 流式场景账本标签剥离：从模型增量流中移除
 * `[[nd:scene]]{增量 JSON 补丁}[[/nd:scene]]`，只把纯净正文交给下游，
 * 并把解析成功的补丁收集起来供后续合并进窗口账本。
 *
 * 关键约束：`[[nd:scene]]` 与 DL-206 的 `[[nd:sprite=...;voice=...]]` 共享
 * `[[nd:` 前缀。在确认完整场景开标签之前，只 hold 住可能构成该标签的尾部前缀；
 * 一旦分片表明是演出标签（如 `[[nd:sp`），立即把缓冲原样释放给下游的
 * `InlinePerformanceTagParser`，绝不吞掉演出标签。
 *
 * 场景块内容始终不外泄：JSON/Zod 解析失败只静默计数并丢弃该块；
 * 断流时未闭合的场景块同样丢弃，不会把补丁文本泄漏到聊天气泡或历史上下文。
 */

import {
  sceneLedgerPatchSchema,
  type SceneLedgerPatch,
} from "./scene-ledger.js";

const SCENE_OPEN = "[[nd:scene]]";
const SCENE_CLOSE = "[[/nd:scene]]";
const DEFAULT_MAX_BLOCK_LENGTH = 16384;

export interface InlineSceneTagOptions {
  /** 单次场景块内部文本的最大字符数；超过仍未闭合时安全丢弃。 */
  maxBlockLength?: number;
}

/** 流式解析时每个增量返回的净正文与本分片完成的补丁。 */
export interface InlineSceneChunk {
  /** 本分片剥离场景标签后的净正文。 */
  text: string;
  /** 本分片内成功解析的场景补丁。 */
  patches: SceneLedgerPatch[];
  /** 本分片内被静默丢弃的非法或超长场景块数量。 */
  invalidCount: number;
}

/** 一次性解析完整文本的结果。 */
export interface InlineSceneParseResult {
  text: string;
  patches: SceneLedgerPatch[];
  /** 整段输入中被静默丢弃的非法或超长场景块总数。 */
  invalidCount: number;
}

/**
 * 有状态流式解析器：`push` 接收任意分片（可切开开标签、闭合符或 `[[nd:` 前缀），
 * 返回可直接下发的净正文增量；流结束时必须调用 `flush` 收尾。
 */
export class InlineSceneTagParser {
  private readonly maxBlockLength: number;
  private buffer = "";
  private depth = 0;
  private discarding = false;
  /** 可见流末尾紧跟完整场景块，供断流时确认分隔符，不暴露隐藏内容。 */
  endsWithBlock = false;
  /** 累计被静默丢弃的非法场景块数量，供接线方观测而不影响对话。 */
  invalidCount = 0;

  constructor(options: InlineSceneTagOptions = {}) {
    this.maxBlockLength = options.maxBlockLength ?? DEFAULT_MAX_BLOCK_LENGTH;
  }

  push(chunk: string): InlineSceneChunk {
    if (chunk.length > 0) {
      this.buffer += chunk;
    }
    return this.drain(false);
  }

  /** 结束流：未闭合的场景块整段丢弃，普通正文原样输出。 */
  flush(): InlineSceneChunk {
    return this.drain(true);
  }

  private drain(final: boolean): InlineSceneChunk {
    const patches: SceneLedgerPatch[] = [];
    let invalidCount = 0;
    let text = "";
    let lastBlockAt = this.endsWithBlock ? 0 : -1;
    const discard = () => {
      if (this.discarding) return;
      this.discarding = true;
      invalidCount += 1;
      this.invalidCount += 1;
    };

    for (;;) {
      if (this.depth > 0) {
        const nested = this.buffer.indexOf(SCENE_OPEN);
        const closeIndex = this.buffer.indexOf(SCENE_CLOSE);
        if (nested >= 0 && (closeIndex < 0 || nested < closeIndex)) {
          // 账本块不能嵌套。内层的结束标记不能提前放出外层的隐藏尾段。
          discard();
          this.depth += 1;
          this.buffer = this.buffer.slice(nested + SCENE_OPEN.length);
          continue;
        }
        if (closeIndex >= 0) {
          if (!this.discarding) {
            const patch = closeIndex > this.maxBlockLength ? null : parseSceneBlock(this.buffer.slice(0, closeIndex));
            if (patch === null) discard();
            else patches.push(patch);
          }
          this.buffer = this.buffer.slice(closeIndex + SCENE_CLOSE.length);
          this.depth -= 1;
          if (this.depth === 0) lastBlockAt = text.length;
          if (this.depth === 0) this.discarding = false;
          continue;
        }
        if (final) {
          discard();
          this.buffer = "";
          this.depth = 0;
          this.discarding = false;
        } else {
          // 闭合符前缀不计入正文上限。超限后仅保留可能跨片的标记前缀，直至外层闭合。
          const hold = trailingMarkerPrefixLength(this.buffer);
          if (this.buffer.length - hold > this.maxBlockLength) discard();
          if (this.discarding) this.buffer = this.buffer.slice(this.buffer.length - hold);
        }
        break;
      }

      const openIndex = this.buffer.indexOf(SCENE_OPEN);
      const strayCloseIndex = this.buffer.indexOf(SCENE_CLOSE);

      if (
        openIndex >= 0 &&
        (strayCloseIndex < 0 || openIndex <= strayCloseIndex)
      ) {
        if (openIndex > 0) {
          text += this.buffer.slice(0, openIndex);
        }
        this.buffer = this.buffer.slice(openIndex + SCENE_OPEN.length);
        this.depth = 1;
        continue;
      }

      if (strayCloseIndex >= 0) {
        text += this.buffer.slice(0, strayCloseIndex);
        this.buffer = this.buffer.slice(strayCloseIndex);
        // 偶有把开符也写成闭符的输出。只在紧随 JSON 对象时走原有的块校验；
        // 标记恰好切在分片尾部时等到能判断为止，不能先把半份 JSON 发到气泡。
        const rest = this.buffer.slice(SCENE_CLOSE.length);
        const prefix = rest.slice(0, 64);
        if (!final && rest.length < 64 && /^\s*(?:\{\s*)?$/u.test(prefix)) break;
        this.buffer = rest;
        if (/^\s*\{\s*["}]/u.test(prefix)) this.depth = 1;
        continue;
      }

      // 尚未出现完整标记：非终态只 hold 可能是开／闭标签前缀的尾部字符。
      const hold = final ? 0 : trailingMarkerPrefixLength(this.buffer);
      const emitLength = this.buffer.length - hold;
      if (emitLength > 0) {
        text += this.buffer.slice(0, emitLength);
        this.buffer = this.buffer.slice(emitLength);
      }
      break;
    }

    this.endsWithBlock = lastBlockAt === text.length;
    return { text, patches, invalidCount };
  }
}

/** 一次性解析完整输入，内部等价于 `push` 后立即 `flush`。 */
export function parseInlineSceneTags(
  input: string,
  options: InlineSceneTagOptions = {},
): InlineSceneParseResult {
  const parser = new InlineSceneTagParser(options);
  const first = parser.push(input);
  const last = parser.flush();
  return {
    text: first.text + last.text,
    patches: [...first.patches, ...last.patches],
    invalidCount: parser.invalidCount,
  };
}

/**
 * 解析场景块内部文本：先 trim，再剥离偶发的 ```json 代码围栏，
 * 然后 JSON.parse 与 Zod 校验。任何失败都返回 null，由调用方静默计数。
 */
function parseSceneBlock(raw: string): SceneLedgerPatch | null {
  const text = stripCodeFence(raw);
  if (text.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const result = sceneLedgerPatchSchema.safeParse(value);
  return result.success ? result.data : null;
}

function stripCodeFence(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "");
    text = text.replace(/\s*```$/, "");
  }
  return text.trim();
}

/**
 * 返回 buffer 末尾可作为场景开／闭标签前缀的最大长度。
 *
 * 这是防止演出标签被误吞的关键：只有当尾部仍可能补全为
 * `[[nd:scene]]` 或 `[[/nd:scene]]` 时才 hold；`[[nd:sp` 已不可能是场景开标签，
 * 因此返回 0，整个缓冲立即释放给演出解析器。
 */
function trailingMarkerPrefixLength(buffer: string): number {
  const max = Math.min(SCENE_CLOSE.length - 1, buffer.length);
  for (let length = max; length > 0; length -= 1) {
    const suffix = buffer.slice(buffer.length - length);
    if (
      SCENE_OPEN.startsWith(suffix) ||
      SCENE_CLOSE.startsWith(suffix)
    ) {
      return length;
    }
  }
  return 0;
}
