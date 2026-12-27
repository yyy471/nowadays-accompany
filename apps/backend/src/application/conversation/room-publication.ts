import { resolveSpritePerformance, type SpritePerformance } from "../../domain/appearance.js";
import { IncrementalSegmentAssembler, type SegmentAssemblyResult } from "../../domain/incremental-segment-assembler.js";
import type { InlinePerformanceDirective } from "../../domain/inline-performance-tags.js";
import type { RoomBackground, RoomPublicationPort, RoomPublishedSegment, RoomTurn } from "../../domain/room-turn.js";

export type RoomDirective = InlinePerformanceDirective & { homeAssetId?: string; background?: RoomBackground };

/** 一次演员执行独享。续行只向同一修订追加，尾段随角色结果重放。 */
export class RoomSegmentStream {
  private readonly assembler: IncrementalSegmentAssembler;
  private readonly base: number;
  private text = "";
  private pendingHeader = "";
  private headerLength: number | undefined;
  private nextDirective = 0;
  private nextBreak = 0;
  private end = 0;
  private asset: string | null;
  private outfit: string | null | undefined;
  private home: string | null | undefined;
  private voice?: string;
  private background?: RoomBackground;
  private hasQuote = false;
  private pending = Promise.resolve();
  private failure: unknown;
  private tail?: RoomPublishedSegment[];

  constructor(
    private readonly roomId: string, private readonly turn: RoomTurn,
    private readonly directives: RoomDirective[], private readonly performances: Record<string, SpritePerformance>,
    private readonly stripHeader: (text: string) => string,
    private readonly port: RoomPublicationPort,
    private readonly prepareDirective?: (directive: RoomDirective, visible: string) => void,
  ) {
    this.assembler = new IncrementalSegmentAssembler("story", turn.name, true);
    const last = turn.segments.at(-1);
    this.base = turn.content.length;
    this.asset = last?.assetId ?? turn.preSeat?.assetId ?? turn.assetId;
    this.home = last?.homeAssetId ?? turn.preSeat?.homeAssetId;
    this.outfit = last?.outfitId ?? turn.preSeat?.outfitId;
    if (last?.background) this.background = last.background;
  }

  append(chunk: string) {
    if (this.failure) throw this.failure;
    if (this.headerLength === undefined) {
      // 身份回显可能横跨多个分片，等到方括号及其后空白均已确定再开始计偏移。
      this.pendingHeader += chunk;
      const clean = this.stripHeader(this.pendingHeader);
      if (!clean.trim() || /^\s*(?:\[第\d+棒\][ \t]*)?(?:\[[^\]\r\n]*)?$/u.test(clean)) return;
      this.headerLength = this.pendingHeader.length - clean.length;
      this.pendingHeader = "";
      chunk = clean;
    }
    this.push(chunk);
  }

  private push(chunk: string) {
    const breaks = this.directives.slice(this.nextBreak).map(d => this.offset(d));
    this.nextBreak = this.directives.length;
    this.text += chunk;
    this.collect(this.assembler.push({ text: chunk, breakOffsets: breaks }));
  }

  settleBeforeControlBlock() {
    this.collect(this.assembler.settleBeforeControlBlock());
  }

  private offset(d: RoomDirective) { return Math.max(0, d.offset - (this.headerLength ?? 0)); }

  private collect(batch: SegmentAssemblyResult) {
    for (const [i, draft] of batch.settled.entries()) {
      const next = batch.settled[i + 1];
      // 同一分片有多段时，前一段的闭符随它提交。不能把下一段的署名或开引号带入。
      let end = next ? draft.endOffset : batch.publishedEnd;
      while (next && end < next.startOffset && /[”’」』）)】]/u.test(this.text.charAt(end))) end++;
      const sourceText = this.text.slice(this.end, end);
      this.end = end;
      const previous = this.asset;
      while (this.nextDirective < this.directives.length) {
        const d = this.directives[this.nextDirective]!;
        if (this.offset(d) >= draft.endOffset) break;
        this.nextDirective++;
        this.prepareDirective?.(d, this.text.slice(0, end));
        if (d.outfit && d.outfit !== this.outfit) {
          this.outfit = d.outfit;
          this.home = d.homeAssetId;
          this.asset = this.home || this.turn.preSeat?.assetId || null;
        }
        if (d.sprite) this.asset = d.sprite;
        if (d.voice) this.voice = d.voice;
        if (d.background) this.background = d.background;
      }
      // 兼容不带引号的口语短答。动作、书面引语与显式旁白不能交给本人语音。
      this.hasQuote ||= /[“「『]/u.test(sourceText);
      const kind = draft.kind === "narration" && !this.hasQuote &&
        !/^\s*(?:旁白\s*[:：]|[（(【*])/u.test(sourceText) ? "speech" : draft.kind;
      const { voiceEmotion, spriteMotion } = resolveSpritePerformance(
        this.asset ? this.performances[this.asset] : undefined, { ...draft, kind }, this.voice);
      const ordinal = this.turn.segments.length + draft.ordinal;
      const unit: RoomPublishedSegment = {
        ...draft, kind, ordinal, sourceText, roomId: this.roomId, turnId: this.turn.turnId, revision: this.turn.revision,
        speakerRoleId: this.turn.speakerRoleId, segmentId: [this.turn.turnId, this.turn.revision, ordinal].join("/"),
        startOffset: this.base + draft.startOffset, endOffset: this.base + draft.endOffset,
        ...(this.asset && { assetId: this.asset }), ...(this.home && { homeAssetId: this.home }),
        ...(this.outfit && { outfitId: this.outfit }), ...(this.background && { background: this.background }),
        ...(voiceEmotion && { voiceEmotion }), ...(spriteMotion && this.asset !== previous && { spriteMotion }),
      };
      if (this.tail) {
        this.tail.push(unit);
        continue;
      }
      // 模型图的 emitDelta 是同步钩子。串行等待发布回执，失败后停止写入，在角色提交前排空。
      this.pending = this.pending.then(async () => {
        if (!this.failure && await this.port.publish(unit) !== "accepted") throw new Error("ROOM_PUBLICATION_STALE");
      }).catch(error => { this.failure = error; });
    }
  }

  async drain() {
    await this.pending;
    if (this.failure) throw this.failure;
  }

  /** 只有终态才能判定的尾段随 room_result_json 提交。跨库断电时还原原编号和演出。 */
  finish(text: string, notice: boolean) {
    this.tail = [];
    const published = this.text.slice(0, this.end);
    if (notice && published && !text.startsWith(published)) text = published + "\n" + text;
    if (!text.startsWith(published)) throw new Error("ROOM_OUTPUT_PREFIX_CONFLICT");
    if (text !== this.text) {
      this.assembler.discardUnpublished();
      this.text = published;
      this.push(text.slice(published.length));
    }
    this.collect(this.assembler.finish());
    return { text: this.turn.content + text, tail: this.tail };
  }
}

export function roomSegment(unit: RoomPublishedSegment): RoomTurn["segments"][number] {
  const { roomId, turnId, revision, sourceText, speakerRoleId, voiceEmotion, ...segment } = unit;
  return { ...segment, ...(voiceEmotion && { voice: voiceEmotion }) };
}
