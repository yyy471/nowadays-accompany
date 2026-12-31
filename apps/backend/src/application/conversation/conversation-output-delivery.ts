import { IncrementalSegmentAssembler, type SegmentAssemblyResult } from "../../domain/incremental-segment-assembler.js";
import { OUTPUT_PARSER_VERSION, type ExecutionOutputIdentity, type OutputCheckpoint } from "../../domain/execution-output.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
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
  privateSettlement?: boolean;
  now: () => Date;
}

/** 每轮独享内存缓冲。图检查点仅携带进度提示，所有恢复与中断都重新读取角色库。 */
export class ConversationOutputDelivery {
  private readonly identity: ExecutionOutputIdentity | null;
  private readonly assembler: IncrementalSegmentAssembler;
  private directiveCount = 0;
  private backgroundCount = 0;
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
    this.assembler = new IncrementalSegmentAssembler(options.dialogueMode, options.roleName, true);
    // V60 的执行继续沿用它原来的写入与恢复契约，不能将旧增量冒充稳定单元。
    const previous = resume ? store.outputs.readLatestOutput(executionId) : null;
    if (resume && !previous) {
      this.identity = null;
      this.text = store.partialText(executionId);
    } else if (previous && options.completedText !== undefined) {
      // 只补结算一次，沿用原消息、单元和代际。图检查点的进度不参与发布。
      if (previous.state !== "open" || (!previous.publishedOrdinal && !options.privateSettlement) || previous.windowId !== windowId ||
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
    if (this.options.channel === "scene") this.assemble(chunk, performance);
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
    const replaced = content !== this.text;
    this.text = content;
    if (this.options.channel === "phone") {
      if (this.unpublishedTail.trim()) this.publish(performance);
      return;
    }
    if (this.options.completedText !== undefined) return;
    if (replaced) {
      this.assembler.discardUnpublished();
      this.directiveCount = this.backgroundCount = 0;
    }
    this.assemble(replaced ? this.unpublishedTail : "", performance);
    this.publish(performance, this.assembler.finish(), true);
  }

  settleBeforeControlBlock(performance: OutputPerformance) {
    if (this.identity && this.options.channel === "scene") {
      this.publish(performance, this.assembler.settleBeforeControlBlock());
    }
  }

  discardUnpublished() {
    this.assembler.discardUnpublished();
    this.text = this.published;
  }

  checkpoint(): OutputCheckpoint | undefined {
    if (!this.identity) return undefined;
    this.flushDraft(true);
    return { outputEpoch: this.identity.outputEpoch, publishedOrdinal: this.ordinal,
      draftRevision: this.revision, parserVersion: OUTPUT_PARSER_VERSION };
  }

  private flushDraft(force: boolean) {
    if (!this.identity || this.published.length === this.text.length || this.text.length === this.lastSavedLength) return;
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

  private assemble(text: string, performance: OutputPerformance) {
    const directives = performance.inlinePerformance?.directives ?? [];
    const backgrounds = performance.sceneBackgrounds ?? [];
    const breakOffsets = [
      ...directives.slice(this.directiveCount).filter(d => d.outfit || d.sprite || d.spriteConflict || d.voice),
      ...backgrounds.slice(this.backgroundCount),
    ].map(point => point.offset);
    this.directiveCount = directives.length;
    this.backgroundCount = backgrounds.length;
    this.publish(performance, this.assembler.push({ text, breakOffsets }));
  }

  private publish(performance: OutputPerformance, batch?: SegmentAssemblyResult, final = false) {
    if (!this.identity || (batch && !batch.settled.length)) return;
    const publishedText = this.text.slice(0, batch?.publishedEnd);
    const units = this.store.outputs.publish({ ...this.identity, ...performance, publishedText, segments: batch?.settled ?? [],
      literal: final && (batch?.format === "markdown" || batch?.format === "literal"), now: this.options.now().toISOString() });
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
