/**
 * DL-206 内联演出标签解析：从模型增量流中剥离 `[[nd:sprite=...;voice=...]]`，
 * 按净正文的字符偏移返回演出元数据，供后续接线写入句段。
 *
 * 约定：标签位于其关联句段正文之前，按净正文偏移归入该段，后续继承由发布端裁定。
 * 同一偏移上的多个标签按出现顺序累积，同名字段后者覆盖前者。标签语法：
 * `[[nd:key=value;key=value]]`，键名目前支持 `sprite`（差分标识）与 `voice`
 * （语音情绪）。非法、未知键或缺值只丢弃该字段；整个标签始终从正文中剥离，
 * 不会泄漏到净文本、历史上下文或后续模型输入。
 */

import { sceneBackgroundCategorySchema, type ScenePlace } from "./scene-background.js";

const TAG_OPEN = "[[nd:";
const TAG_CLOSE = "]]";
const DEFAULT_MAX_TAG_LENGTH = 256;

/** 流式解析时每个增量返回的净正文与本次完成的标签元数据。 */
export interface InlinePerformanceChunk {
  /** 本分片剥离标签后的净正文。 */
  text: string;
  /** 本分片内完成解析的标签，`offset` 为净正文的累计字符偏移。 */
  directives: InlinePerformanceDirective[];
}

export interface InlinePerformanceDirective {
  /** 标签在净正文中的字符偏移，作用于该位置起的后续句段正文。 */
  offset: number;
  /** 差分资源标识，已按当前服饰的 `spriteWhitelist` 过滤。 */
  sprite?: string;
  spriteConflict?: boolean;
  outfit?: string;
  place?: ScenePlace;
  /** 语音情绪短标签，用于 TTS。 */
  voice?: string;
}

export interface InlinePerformanceTagOptions {
  /**
   * 当前服饰可用的差分标识白名单。提供时，命中不了的 `sprite` 字段会被丢弃，
   * 其余字段（如 `voice`）保留；未提供时不做资源校验，由接线方自行过滤。
   */
  spriteWhitelist?: ReadonlySet<string>;
  /** 当前服饰白名单内可按名称引用的差分；重名登记为 null。 */
  spriteAliases?: ReadonlyMap<string, string | null>;
  wardrobeOutfits?: ReadonlyMap<string, {
    sprites: ReadonlySet<string>;
    spriteAliases: ReadonlyMap<string, string | null>;
  }>;
  outfitAliases?: ReadonlyMap<string, string | null>;
  initialOutfitId?: string | null;
  scenePlaces?: boolean;
  /** 单个标签候选的最大字符数；超过仍未见 `]]` 时按普通正文处理。 */
  maxTagLength?: number;
}

/** 一次性解析完整文本的结果；流式调用请使用 {@link InlinePerformanceTagParser}。 */
export interface InlinePerformanceParseResult {
  text: string;
  directives: InlinePerformanceDirective[];
}

/**
 * 有状态流式解析器：`push` 接收任意分片（可切开标签、闭合符或前缀），
 * 返回可直接下发的净正文增量；流结束时必须调用 `flush` 收尾。
 * 未闭合的有效标签前缀在 `flush` 时被丢弃，不会泄漏到正文。
 */
export class InlinePerformanceTagParser {
  private spriteWhitelist: ReadonlySet<string> | undefined;
  private spriteAliases: ReadonlyMap<string, string | null> | undefined;
  private readonly maxTagLength: number;
  private buffer = "";
  private netOffset = 0;

  constructor(private readonly options: InlinePerformanceTagOptions = {}) {
    const initial = options.initialOutfitId ? options.wardrobeOutfits?.get(options.initialOutfitId) : undefined;
    this.spriteWhitelist = initial?.sprites ?? options.spriteWhitelist;
    this.spriteAliases = initial?.spriteAliases ?? options.spriteAliases;
    this.maxTagLength = options.maxTagLength ?? DEFAULT_MAX_TAG_LENGTH;
  }

  push(chunk: string): InlinePerformanceChunk {
    if (chunk.length > 0) {
      this.buffer += chunk;
    }
    return this.drain(false);
  }

  /** 结束流：输出仍持有的普通正文，丢弃未闭合的有效标签前缀。 */
  flush(): InlinePerformanceChunk {
    return this.drain(true);
  }

  private drain(final: boolean): InlinePerformanceChunk {
    const directives: InlinePerformanceDirective[] = [];
    let text = "";
    let emitted = 0;

    while (this.buffer.length > 0) {
      const openIndex = this.buffer.indexOf(TAG_OPEN);
      if (openIndex < 0) {
        // 非终态时保留可能是标签开头的尾部前缀（如 "[["），等下一分片再判定。
        const hold = final ? 0 : trailingOpenPrefixLength(this.buffer);
        const emitLength = this.buffer.length - hold;
        if (emitLength > 0) {
          text += this.buffer.slice(0, emitLength);
          emitted += emitLength;
          this.buffer = this.buffer.slice(emitLength);
        }
        break;
      }
      if (openIndex > 0) {
        text += this.buffer.slice(0, openIndex);
        emitted += openIndex;
        this.buffer = this.buffer.slice(openIndex);
      }

      const closeIndex = this.buffer.indexOf(TAG_CLOSE, TAG_OPEN.length);
      if (closeIndex >= 0) {
        if (closeIndex - TAG_OPEN.length > this.maxTagLength) {
          // 无论整块还是跨分片到达，超长标签一律仅剥离开头以保证分片等价性。
          this.buffer = this.buffer.slice(TAG_OPEN.length);
          continue;
        }
        const raw = this.buffer.slice(TAG_OPEN.length, closeIndex);
        this.buffer = this.buffer.slice(closeIndex + TAG_CLOSE.length);
        const fields = this.parseTag(raw);
        if (fields !== null) {
          directives.push({ offset: this.netOffset + emitted, ...fields });
        }
        continue;
      }

      const trailingCloseCarry = !final && this.buffer.endsWith("]") ? 1 : 0;
      if (this.buffer.length > TAG_OPEN.length + this.maxTagLength + trailingCloseCarry) {
        // 仅当末尾恰好是半个闭合符 "]" 且正文未超长时再等下一分片，保证正好 maxTagLength 字符且闭合符被拆开时与整块等价。
        this.buffer = this.buffer.slice(TAG_OPEN.length);
        continue;
      }
      if (final) {
        // 断流时未闭合的标签前缀属于无效标记，整段丢弃。
        this.buffer = "";
        break;
      }
      // 等待下一个分片补全标签或闭合符。
      break;
    }

    this.netOffset += emitted;
    return { text, directives };
  }

  private parseTag(raw: string): {
    spriteConflict?: boolean;
    sprite?: string;
    voice?: string;
    outfit?: string;
    place?: ScenePlace;
  } | null {
    let sprite: string | undefined;
    let spriteConflict = false;
    let voice: string | undefined;
    let outfit: string | undefined;
    let location = "";
    let subLocation = "";
    let category: ScenePlace["category"];
    for (const part of raw.split(";")) {
      const piece = part.trim();
      if (piece.length === 0) {
        continue;
      }
      const equals = piece.indexOf("=");
      if (equals <= 0) {
        continue;
      }
      const key = piece.slice(0, equals).trim().toLowerCase();
      const value = piece.slice(equals + 1).trim();
      if (value.length === 0) {
        continue;
      }
      if (key === "sprite") {
        sprite = value;
      } else if (key === "voice") {
        voice = value;
      } else if (key === "outfit") {
        outfit = value;
      } else if (this.options.scenePlaces) {
        if (key === "place" && value.length <= 200 && value !== "标准地点名") location = value;
        if (key === "area" && value.length <= 160 && value !== "细部") subLocation = value;
        if (key === "category") category = sceneBackgroundCategorySchema.safeParse(value).data;
      }
    }
    if (outfit !== undefined) {
      const candidate = this.options.wardrobeOutfits?.has(outfit)
        ? outfit : this.options.outfitAliases?.get(outfit);
      const target = candidate ? this.options.wardrobeOutfits?.get(candidate) : undefined;
      outfit = target ? candidate ?? undefined : undefined;
      if (target) {
        this.spriteWhitelist = target.sprites;
        this.spriteAliases = target.spriteAliases;
      }
    }
    if (
      sprite !== undefined &&
      this.spriteWhitelist !== undefined &&
      !this.spriteWhitelist.has(sprite)
    ) {
      const alias = this.spriteAliases?.get(sprite);
      // 新套装出现重名，或明确点了其他套装的素材，都不能让旧表情兜底。
      const requested = sprite;
      spriteConflict = alias === null || (alias === undefined && (outfit !== undefined ||
        [...(this.options.wardrobeOutfits?.values() ?? [])].some(item => item.sprites.has(requested))));
      sprite = alias && this.spriteWhitelist.has(alias) ? alias : undefined;
    }
    if (!spriteConflict && sprite === undefined && voice === undefined && outfit === undefined && location === "") {
      return null;
    }
    return {
      ...(spriteConflict && { spriteConflict }),
      ...(sprite === undefined ? {} : { sprite }),
      ...(voice === undefined ? {} : { voice }),
      ...(outfit === undefined ? {} : { outfit }),
      ...(location ? { place: { location, subLocation, ...(category === undefined ? {} : { category }) } } : {}),
    };
  }
}

/** 一次性解析完整输入，内部等价于 `push` 后立即 `flush`。 */
export function parseInlinePerformanceTags(
  input: string,
  options: InlinePerformanceTagOptions = {},
): InlinePerformanceParseResult {
  const parser = new InlinePerformanceTagParser(options);
  const first = parser.push(input);
  const last = parser.flush();
  return {
    text: first.text + last.text,
    directives: [...first.directives, ...last.directives],
  };
}

/** 返回 buffer 末尾可作为标签开头的最大前缀长度，最多 hold 住 `[[nd`。 */
function trailingOpenPrefixLength(buffer: string): number {
  const max = Math.min(TAG_OPEN.length - 1, buffer.length);
  for (let length = max; length > 0; length -= 1) {
    if (buffer.endsWith(TAG_OPEN.slice(0, length))) {
      return length;
    }
  }
  return 0;
}
