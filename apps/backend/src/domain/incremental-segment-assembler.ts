import { MAX_MERGED_CHARS, ROOM_SPEECH_MARKER, SHORT_SEGMENT_CHARS, segmentMessage, type MessageSegmentDraft } from "./message-segments.js";
import { QUOTE_PAIRS } from "./dialogue-markup.js";
import { replyFormat } from "./reply-format.js";
import { departureDestination } from "./room-audience.js";
import { SegmentStability, type SegmentFormat, type StableBoundary } from "./segment-stability.js";

export interface SegmentAssemblerInput {
  /** 本次新增的净正文。演出偏移始终相对于整轮正文，以 UTF-16 计。 */
  text: string;
  breakOffsets?: readonly number[];
  final?: boolean;
}

/** 同一个增量内可能跨过多个稳定边界。群聊还要逐段保留闭符、换行等净文本以外的原文。 */
type SettledSegment = MessageSegmentDraft & { sourceEnd?: number };

export interface SegmentAssemblyResult {
  /** 只返回这次新增的稳定段。 */
  settled: readonly SettledSegment[];
  publishedEnd: number;
  pendingLength: number;
  format: SegmentFormat;
}

/** 每个输出代际独享。已定界的原文只留绝对水位、序号和相邻引号的说话人。 */
export class IncrementalSegmentAssembler {
  private state = new SegmentStability();
  private end = 0;
  private ordinal = 0;
  private pending = "";
  private blankLines = "";
  private lookahead = "";
  private readonly breaks = new Set<number>();
  private speaker: string | undefined;
  private firstOnLine = true;
  private finished = false;
  private scanned = 0;
  private roomLead: { boundary: "sentence" | "line"; full: boolean } | undefined;

  constructor(
    private readonly mode: "chat" | "story" | "phone" | "room" = "chat",
    private readonly roleName?: string,
    // V61 现场要求独立首句即时可见，后面的短句仍按原有韵律合并。
    private readonly immediateFirst = false,
    private roomDialogue = false,
  ) {}

  /** 状态机读取量加上交给兼容分段器的区间长度，用于离线回归。 */
  get scannedLength() { return this.scanned; }

  push(input: SegmentAssemblerInput): SegmentAssemblyResult {
    if (this.finished && input.text) throw new Error("SEGMENT_ASSEMBLY_FINISHED");
    for (const offset of input.breakOffsets ?? []) {
      if (Number.isSafeInteger(offset) && offset > this.end) this.breaks.add(offset);
    }
    const settled: SettledSegment[] = [];
    const text = this.lookahead + input.text;
    this.lookahead = "";
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      this.scanned++;
      // 现场的引子可能有几个短句。开引号到达时，先发表之前已经定界的旁白，不必等台词说完。
      if (this.mode === "room" && !this.roomDialogue) {
        this.roomDialogue = !!QUOTE_PAIRS[text[i]!];
        if (this.roomLead && !/\s/u.test(text[i]!)) {
          const { boundary, full } = this.roomLead;
          this.roomLead = undefined;
          if (this.roomDialogue || full || /[（(【*]/u.test(text[i]!)) {
            this.pending += text.slice(start, i);
            start = i;
            this.collect(boundary, settled, true);
          }
        }
      }
      const boundary = this.state.scan(text, i, !!input.final);
      if (!boundary) continue;
      if (boundary === "lookahead") {
        this.lookahead = text.slice(i);
        break;
      }
      this.pending += text.slice(start, i + 1);
      start = i + 1;
      this.collect(boundary, settled);
    }
    this.pending += text.slice(start, text.length - this.lookahead.length);
    if (input.final && !this.finished) {
      this.collect("final", settled);
      this.finished = true;
    }
    return this.result(settled);
  }

  finish() { return this.push({ text: "", final: true }); }

  /** 隐藏协议块截断了可见流。只消歧紧邻的闭符，绝不把其余草稿当作正常终态。 */
  settleBeforeControlBlock(): SegmentAssemblyResult {
    const settled: SettledSegment[] = [];
    if (/^[”」』*]$/u.test(this.lookahead)) {
      this.scanned++;
      const boundary = this.state.scan(this.lookahead, 0, true);
      this.pending += this.lookahead;
      this.lookahead = "";
      if (boundary === "quote" || boundary === "action") this.collect(boundary, settled);
    }
    return this.result(settled);
  }

  private result(settled: SettledSegment[]): SegmentAssemblyResult {
    return { settled, publishedEnd: this.end, format: this.state.format,
      pendingLength: this.blankLines.length + this.pending.length + this.lookahead.length };
  }

  discardUnpublished(roomDialogue = false) {
    this.pending = this.lookahead = this.blankLines = "";
    this.roomLead = undefined;
    this.roomDialogue = roomDialogue;
    this.breaks.clear();
    this.state = new SegmentStability();
  }

  private collect(boundary: StableBoundary | "final", settled: SettledSegment[], lookedAhead = false) {
    const line = boundary === "line";
    const leading = this.firstOnLine || this.blankLines.length > 0;
    // 独占一行的标记与空行没有可发布单元，留在原文，但不能吞进下一代码块的净文本。
    if (boundary === "action" && this.pending.trim() === "【旁白】") {
      this.state.waitForLine();
      return;
    }
    if (line && /^(?:(?:旁白|台词|对白)\s*[:：]|【旁白】)?$/u.test(this.pending.trim())) {
      this.blankLines += this.pending;
      this.pending = "";
      return;
    }
    const base = this.end ? this.end + this.blankLines.length : 0;
    const raw = this.end ? this.pending : this.blankLines + this.pending;
    if (!raw) {
      this.end = base;
      this.blankLines = "";
      return;
    }
    if (this.mode === "room") this.roomDialogue ||= ROOM_SPEECH_MARKER.test(raw);
    if (this.mode === "room" && !this.roomDialogue && !lookedAhead && (line || boundary === "sentence")) {
      // 无标记的短答仍即时送达。第三人称、角色名和处置句可能在写动作，最多等一个自然合并区间。
      const lead = raw.trim();
      const chars = lead.length >= 2 * MAX_MERGED_CHARS ? MAX_MERGED_CHARS : Array.from(lead).length;
      const narrativeLead = /^(?:[她他它]|[我你]?[把将])/u.test(lead) || !!this.roleName && lead.startsWith(this.roleName);
      const shortReply = chars < SHORT_SEGMENT_CHARS && !narrativeLead && !departureDestination(lead, this.roleName);
      if (!shortReply && !/^(?:(?:旁白|台词|对白)\s*[:：]|【旁白】)/u.test(lead)) {
        this.roomLead = { boundary, full: chars >= MAX_MERGED_CHARS };
        return;
      }
    }
    this.roomLead = undefined;
    const offsets: number[] = [];
    if (this.breaks.size) {
      for (let at = 1; at < raw.length; at++) {
        if (this.breaks.has(base + at) &&
            !(/[\uD800-\uDBFF]/u.test(raw.charAt(at - 1)) && /[\uDC00-\uDFFF]/u.test(raw.charAt(at)))) offsets.push(at);
      }
    }
    this.scanned += raw.length;
    const format = boundary === "final" ? replyFormat(raw) : null;
    const mode = this.mode === "room" ? this.roomDialogue ? "story" : "chat" : this.mode;
    const drafts = segmentMessage(raw, mode, offsets, this.roleName);
    const last = drafts.at(-1);
    if (boundary === "quote" || boundary === "action") {
      // 纸面引语、语义括号的闭符仍在净文本内，不能把它当作独立发言的结束。
      if (!last || last.endOffset === raw.length) {
        this.state.waitForLine();
        return;
      }
    }
    if (!drafts.length && boundary !== "final") return;
    let length = raw.length;
    if (last && boundary === "sentence") {
      const chars = last.text.length >= 2 * MAX_MERGED_CHARS ? MAX_MERGED_CHARS : Array.from(last.text).length;
      // “嗯。”等单字应答仍可接后一句。现场首句独立送达后，绝不跨它合并。
      const immediate = this.immediateFirst && ((leading && chars > 2) || chars >= SHORT_SEGMENT_CHARS);
      if (!immediate && chars < MAX_MERGED_CHARS && !this.breaks.has(base + length)) {
        // 最后一段仍能与下一短句合并。最多只重判一个受合并上限约束的尾段。
        if (drafts.length === 1) return;
        drafts.pop();
        length = drafts.at(-1)!.endOffset;
      }
    }
    if (format) this.state.format = format;
    else if (drafts.length) this.state.format = "dialogue";
    const inherited = !this.blankLines && this.speaker && /^\s*[“「『]/u.test(raw) ? this.speaker : undefined;
    for (const draft of drafts) {
      settled.push({ ...draft, ordinal: this.ordinal++, startOffset: base + draft.startOffset,
        endOffset: base + draft.endOffset, ...(inherited && draft.kind === "speech" && !draft.otherSpeaker && { otherSpeaker: inherited }) });
    }
    this.speaker = boundary === "quote" ? settled.at(-1)?.otherSpeaker : undefined;
    this.firstOnLine = line;
    const oldEnd = this.end;
    this.end = base + length;
    if (this.mode === "room" && drafts.length) settled.at(-1)!.sourceEnd = this.end;
    this.blankLines = "";
    this.pending = raw.slice(length);
    if (this.breaks.size) for (let i = oldEnd + 1; i <= this.end; i++) this.breaks.delete(i);
  }
}
