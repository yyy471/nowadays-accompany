import { actionEndAt, inlineLiteralEnd, quoteSpanAt, QUOTE_PAIRS } from "../../domain/dialogue-markup.js";
import { OUTPUT_PARSER_VERSION, type ExecutionOutputIdentity, type OutputCheckpoint } from "../../domain/execution-output.js";
import { segmentMessage } from "../../domain/message-segments.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { replyFormat } from "../../domain/reply-format.js";
import type { DialogueMode } from "../../domain/scene-ledger.js";
import type { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { OutputPerformance } from "../../storage/conversation/execution-output-store.js";

interface DeliveryOptions {
  executionId: string;
  windowId: string;
  channel: "scene" | "phone";
  dialogueMode: DialogueMode;
  roleName: string;
  resume: boolean;
  completedText?: string;
  now: () => Date;
}

/** 只扫描未发布尾部。换行、闭合台词和独立动作可以定界，成对标记内部不能在句号处截断。 */
function stableEnd(tail: string): number {
  // 列表、表格、引用等在第二行到达后才能被完整识别，第一行也要留在同一字面量内。
  if (replyFormat(tail) || /^ {0,3}(?:(?:[-+*>]|\d+[.)])[ \t]+|\||#!|<\/?[a-zA-Z][\w:-]*[\s>])/m.test(tail)) return 0;
  let boundary = 0;
  for (let i = 0; i < tail.length; i++) {
    const char = tail[i]!;
    const literal = inlineLiteralEnd(tail, i, tail.length);
    if (literal !== null) {
      i = literal - 1;
      continue;
    }
    if (char === '"') {
      const end = tail.indexOf('"', i + 1);
      if (end < 0) break;
      i = end;
      if (/[。！？!?…]/u.test(tail.charAt(i - 1))) boundary = end + 1;
    } else if (QUOTE_PAIRS[char]) {
      const quote = quoteSpanAt(tail, i, tail.length);
      if (!quote) break;
      i = quote.end - 1;
      if (/[。！？!?…]/u.test(tail.charAt(i - 1))) boundary = quote.end;
    } else if ("*（(【".includes(char)) {
      const end = actionEndAt(tail, i, tail.length, true);
      if (end < 0) break;
      if (tail.slice(i, end + 1) !== "【旁白】" && (char === "*" || !tail.slice(boundary, i).trim())) {
        boundary = end + 1;
      }
      i = end;
    } else if (char === "\x60" || char === "[" || tail.startsWith("__", i)) {
      break;
    } else if (/[。！？!?]/u.test(char) || (char === "." && /\s/u.test(tail.charAt(i + 1)))) {
      boundary = i + 1;
    } else if (char === "\r" || char === "\n") {
      boundary = tail.slice(0, i).trimEnd().length;
    }
  }
  return boundary && !tail.slice(boundary).trim() ? tail.length : boundary;
}

/** 每轮独享内存缓冲。图检查点仅携带进度提示，所有恢复与中断都重新读取角色库。 */
export class ConversationOutputDelivery {
  private readonly identity: ExecutionOutputIdentity | null;
  private published = "";
  private text = "";
  private ordinal = 0;
  private revision = 0;
  private lastSavedLength = 0;
  private lastSavedAt = -Infinity;
  private legacyBackgrounds = 0;
  draftBytesWritten = 0;

  constructor(
    private readonly store: Pick<ConversationStore, "outputs" | "appendMessageDelta" | "partialText">,
    private readonly options: DeliveryOptions,
  ) {
    const { executionId, windowId, channel, now, resume } = options;
    // V60 的执行继续沿用它原来的写入与恢复契约，不能将旧增量冒充稳定单元。
    const previous = resume ? store.outputs.readLatestOutput(executionId) : null;
    if (resume && !previous) {
      this.identity = null;
      this.text = store.partialText(executionId);
    } else if (previous && options.completedText !== undefined) {
      // 只补结算一次，沿用原消息、单元和代际。图检查点的进度不参与发布。
      if (previous.state !== "open" || !previous.publishedOrdinal || previous.windowId !== windowId ||
          previous.channel !== channel || previous.publishedText !== options.completedText) {
        throw new Error("OUTPUT_SETTLEMENT_CONFLICT");
      }
      this.identity = previous;
      this.published = this.text = previous.publishedText;
      this.ordinal = previous.publishedOrdinal;
    } else {
      this.identity = store.outputs.beginOutput({ executionId, windowId, channel, now: now().toISOString() });
    }
  }

  get outputEpoch() { return this.identity?.outputEpoch; }
  get cleanText() { return this.text; }
  get unpublishedTail() { return this.text.slice(this.published.length); }

  append(chunk: string, performance: OutputPerformance) {
    if (!chunk) return;
    this.text += chunk;
    if (!this.identity) {
      if (this.options.channel === "scene") this.legacyDelta(chunk, performance);
      return;
    }
    if (this.options.channel === "scene") this.publish(stableEnd(this.unpublishedTail), performance);
    this.flushDraft(false);
  }

  /** 工具轮已交付的说明仍属原话。宿主裁决只能替换未交付部分。 */
  replaceUnpublishedTail(reviewed: string): string {
    if (!this.published || !reviewed || reviewed.startsWith(this.published)) return reviewed || this.published;
    return this.published + (this.published.endsWith("\n") ? "" : "\n") + reviewed;
  }

  /** 净正文已审核后才允许整条短信或字面量发布；辅助提取尚未结束时仍可能中断。 */
  finish(content: string, performance: OutputPerformance) {
    if (!this.identity) {
      if (content && (this.options.channel === "phone" || !this.text)) {
        this.text = content;
        this.legacyDelta(content, performance);
      }
      return;
    }
    if (this.options.completedText !== undefined && content !== this.published) throw new Error("OUTPUT_SETTLEMENT_CONFLICT");
    if (!content.startsWith(this.published)) throw new Error("OUTPUT_PREFIX_CONFLICT");
    this.text = content;
    if (this.unpublishedTail.trim()) this.publish(this.unpublishedTail.length, performance);
  }

  checkpoint(): OutputCheckpoint | undefined {
    if (!this.identity) return undefined;
    this.flushDraft(true);
    return { outputEpoch: this.identity.outputEpoch, publishedOrdinal: this.ordinal,
      draftRevision: this.revision, parserVersion: OUTPUT_PARSER_VERSION };
  }

  private flushDraft(force: boolean) {
    if (!this.identity || !this.unpublishedTail || this.text.length === this.lastSavedLength) return;
    const now = this.options.now();
    if (!force && now.getTime() - this.lastSavedAt < 100 && this.text.length - this.lastSavedLength < 512) return;
    // 代理对可能跨模型分片，等低代理到达再交给 SQLite 的 UTF-8 编码器。
    if (/[\uD800-\uDBFF]$/.test(this.text)) return;
    const cleanText = this.options.channel === "phone" ? phoneSpeech(this.text, { preserveChannelLabels: true }) : this.text;
    if (!cleanText) return;
    const result = this.store.outputs.saveDraft({ ...this.identity, revision: this.revision + 1,
      cleanText, publishedEnd: this.published.length, parserVersion: OUTPUT_PARSER_VERSION, updatedAt: now.toISOString() });
    if (result !== "saved") throw new Error("OUTPUT_DRAFT_STALE");
    this.revision++;
    this.lastSavedAt = now.getTime();
    this.lastSavedLength = this.text.length;
    this.draftBytesWritten += Buffer.byteLength(cleanText);
  }

  private publish(length: number, performance: OutputPerformance) {
    if (!this.identity || length === 0) return;
    const start = this.published.length;
    const tail = this.unpublishedTail.slice(0, length);
    const { channel, roleName, dialogueMode, now } = this.options;
    const breaks = [
      ...(performance.inlinePerformance?.directives ?? []).filter(d => d.outfit || d.sprite || d.voice),
      ...(performance.sceneBackgrounds ?? []),
    ].map(point => point.offset - start);
    const segments = channel === "phone" ? [] : segmentMessage(tail, dialogueMode, breaks, roleName).map(segment => ({
      ...segment, ordinal: this.ordinal + segment.ordinal, startOffset: start + segment.startOffset, endOffset: start + segment.endOffset,
    }));
    const publishedText = this.text.slice(0, start + length);
    const units = this.store.outputs.publish({ ...this.identity, ...performance, publishedText, segments,
      literal: replyFormat(tail) !== null, now: now().toISOString() });
    this.ordinal += units.length;
    this.published = publishedText;
  }

  private legacyDelta(text: string, performance: OutputPerformance) {
    const { executionId, windowId, now } = this.options;
    const backgrounds = performance.sceneBackgrounds ?? [];
    this.store.appendMessageDelta({ executionId, windowId, text, fullText: this.text, ...performance,
      newSceneBackgrounds: backgrounds.slice(this.legacyBackgrounds), now: now().toISOString() });
    this.legacyBackgrounds = backgrounds.length;
  }
}
