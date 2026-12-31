import type Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import type { MessageChannel, MessageRecord } from "../../domain/conversation-records.js";
import type { MessageSegmentRecord } from "../../domain/conversation.js";
import { assertOutputRange, assertPublishedEnd, hasInterruptedObservation, OUTPUT_PARSER_VERSION, type ExecutionDraft, type ExecutionOutputIdentity,
  type PublishedOutputView, type PublishedPerformance, type PublishedUnit } from "../../domain/execution-output.js";
import type { MessageSegmentDraft } from "../../domain/message-segments.js";
import type { PerformanceSeed } from "../../domain/performance-seed.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { registerMessageEvidence } from "../memory/evidence.js";
import { insertAssistantRow } from "./assistant-message.js";
import { ExecutionDraftStore } from "./execution-draft-store.js";
import { ExecutionOutputReader } from "./execution-output-reader.js";
import { MessageSegmentReader } from "./message-segment-reader.js";
import { MessageSegmentWriter, type InlinePerformanceInput, type SceneBackgroundPoint } from "./message-segment-writer.js";
import { SceneLedgerStore } from "./scene-ledger-store.js";
import { appendStreamEvent } from "./stream-event.js";

type OutputKey = Pick<ExecutionOutputIdentity, "executionId" | "outputEpoch">;
interface BeginOutputInput {
  executionId: string;
  windowId: string;
  channel: MessageChannel;
  now: string;
}
export interface OutputPerformance {
  inlinePerformance?: InlinePerformanceInput;
  sceneBackgrounds?: readonly SceneBackgroundPoint[];
  replyStage?: { stageId: string | null; snapshot: WindowSceneState };
  sceneOutfitId?: string | null;
}
export interface PublishStableUnitsInput extends OutputKey, OutputPerformance {
  publishedText: string;
  segments: readonly MessageSegmentDraft[];
  literal?: boolean;
  now: string;
}

function anchor(segment: MessageSegmentRecord): PublishedPerformance {
  const { outfitId, homeAssetId, spriteAssetId, spriteMotion, voiceEmotion, background, otherSpeaker } = segment;
  return { outfitId, homeAssetId, spriteAssetId, voiceEmotion, ...(spriteMotion && { spriteMotion }),
    ...(background && { background }), ...(otherSpeaker && { otherSpeaker }) };
}

/** 每次输出的消息、演出、发布位置与 V1 事件共用同一角色库事务。 */
export class ExecutionOutputStore extends ExecutionOutputReader {
  readonly drafts: ExecutionDraftStore;
  private readonly writer: MessageSegmentWriter;

  constructor(db: Database.Database, roleId: string, private readonly timeZone?: string) {
    super(db, roleId);
    this.drafts = new ExecutionDraftStore(db, roleId);
    this.writer = new MessageSegmentWriter(db, roleId);
  }

  beginOutput(input: BeginOutputInput): ExecutionOutputIdentity {
    const row = this.db.prepare(`INSERT INTO execution_outputs
      (execution_id, output_epoch, role_id, window_id, channel, state, parser_version, created_at, updated_at)
      SELECT e.execution_id, coalesce((SELECT max(output_epoch) FROM execution_outputs WHERE execution_id=e.execution_id),0)+1,
        e.role_id, e.window_id, @channel, 'open', @parser, @now, @now
      FROM executions e JOIN windows w USING(role_id, window_id)
      WHERE e.role_id=@roleId AND e.window_id=@windowId AND e.execution_id=@executionId AND e.status='running'
        AND NOT EXISTS (SELECT 1 FROM execution_outputs WHERE execution_id=e.execution_id AND state='open')
      RETURNING output_epoch AS outputEpoch`).get({ ...input, roleId: this.roleId, parser: OUTPUT_PARSER_VERSION }) as
      { outputEpoch: number } | undefined;
    if (!row) throw new Error("OUTPUT_BEGIN_CONFLICT");
    return { executionId: input.executionId, windowId: input.windowId, channel: input.channel,
      outputEpoch: row.outputEpoch, messageId: null };
  }

  saveDraft(input: ExecutionDraft) { return this.drafts.saveDraft(input); }

  private requireOpen(key: OutputKey) {
    const current = this.readPublished(key.executionId, key.outputEpoch);
    if (current?.state !== "open" || !this.db.prepare(`SELECT 1 FROM executions
        WHERE role_id=? AND execution_id=? AND window_id=? AND status='running'`)
      .get(this.roleId, key.executionId, current.windowId)) throw new Error("OUTPUT_EPOCH_STALE");
    return current;
  }

  publish(input: PublishStableUnitsInput): PublishedUnit[] {
    return this.db.transaction(() => {
      const current = this.requireOpen(input);
      const { executionId, outputEpoch, channel, windowId, publishedOrdinal, publishedEnd } = current;
      const { now, publishedText, segments, inlinePerformance } = input;
      const phone = channel === "phone";
      if (!publishedText.startsWith(current.publishedText) || publishedText.length <= publishedEnd ||
          (phone ? publishedOrdinal !== 0 || segments.length !== 0 : !segments.length)) {
        throw new Error("OUTPUT_PREFIX_CONFLICT");
      }
      let end = publishedEnd;
      for (const [index, segment] of segments.entries()) {
        assertOutputRange(publishedText, segment.startOffset, segment.endOffset);
        if (segment.ordinal !== publishedOrdinal + index || segment.startOffset < end ||
            segment.text !== publishedText.slice(segment.startOffset, segment.endOffset)) throw new Error("OUTPUT_SEGMENT_INVALID");
        end = segment.endOffset;
      }
      if (!phone) assertPublishedEnd(publishedText, end, channel);
      const message = current.messageId === null
        ? insertAssistantRow(this.db, { executionId, windowId, channel, status: "generating", content: publishedText, now })
        : this.generatingMessage(current);
      const { messageId, sequence, createdAt } = message;
      if (current.messageId !== null) {
        this.db.prepare("UPDATE messages SET content=?, updated_at=? WHERE message_id=?").run(publishedText, now, messageId);
      }
      if (current.messageId === null && input.replyStage) {
        new SceneLedgerStore(this.db, this.roleId).saveMessageSnapshot({
          messageId, windowId, sequence, snapshot: input.replyStage.snapshot, replyStageId: input.replyStage.stageId,
          replyStageOnly: true, now,
        });
      }
      const backgrounds = (input.sceneBackgrounds ?? []).filter(point => point.offset < publishedText.length);
      const changes = backgrounds.filter(point => point.offset >= publishedEnd);
      const event = appendStreamEvent(this.db, this.roleId, { executionId, windowId, type: "message_delta", now,
        payload: { channel, outputEpoch, delta: publishedText.slice(publishedEnd),
          ...(changes.length ? { sceneBackgroundChanges: changes, sceneBackgroundMessageId: messageId } : {}) } });
      let publicationEventId = event.streamEventId;
      let records: MessageSegmentRecord[] = [];
      const seeds: PerformanceSeed[] = [];
      if (!phone) {
        const outfit = inlinePerformance?.outfitId ?? input.sceneOutfitId ?? null;
        records = this.writer.appendSegments(messageId, windowId, segments, outfit, now, backgrounds,
          current.units.at(-1)?.performance?.background);
        if (records.length !== segments.length) throw new Error("OUTPUT_SEGMENTS_INCONSISTENT");
        if (inlinePerformance) records = this.writer.applyInlinePerformance(
          messageId, windowId, records, inlinePerformance, now, outfit, {
            from: current.units.at(-1)?.endOffset ?? 0, previous: current.units.at(-1)?.performance?.performanceV1, seeds,
          });
        records = records.map(record => ({ ...record, performancePublished: true }));
        publicationEventId = appendStreamEvent(this.db, this.roleId, { executionId, windowId, type: "message_segments", now,
          payload: { outputEpoch, replyMessageId: messageId, replySequence: sequence, replyCreatedAt: createdAt, partial: true, segments: records },
        }).streamEventId;
      }
      const insert = this.db.prepare(`INSERT INTO published_output_units (execution_id, output_epoch, ordinal,
        segment_id, start_offset, end_offset, kind, publication_event_id, performance_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const units = (phone ? [null] : records).map((record, index): PublishedUnit => {
        const unit: PublishedUnit = { executionId, outputEpoch, ordinal: publishedOrdinal + index + 1,
          segmentId: record?.segmentId ?? null, startOffset: record?.startOffset ?? 0,
          endOffset: record?.endOffset ?? publishedText.length,
          kind: !record ? "bubble" : input.literal ? "literal" : record.kind,
          performance: record ? { ...anchor(record), ...(seeds[index] && { performanceV1: seeds[index] }) } : null,
          publicationEventId };
        insert.run(executionId, outputEpoch, unit.ordinal, unit.segmentId, unit.startOffset, unit.endOffset, unit.kind,
          publicationEventId, unit.performance ? JSON.stringify(unit.performance) : null, now);
        return unit;
      });
      const changed = this.db.prepare(`UPDATE execution_outputs SET message_id=?, published_text=?, published_end=?,
        published_ordinal=?, updated_at=? WHERE role_id=? AND execution_id=? AND output_epoch=? AND state='open'
        AND published_end<? AND published_ordinal<?`).run(messageId, publishedText, publishedText.length,
          publishedOrdinal + units.length, now, this.roleId, executionId, outputEpoch, publishedText.length, publishedOrdinal + units.length);
      if (!changed.changes) throw new Error("OUTPUT_EPOCH_STALE");
      return units;
    })();
  }

  private generatingMessage(output: PublishedOutputView) {
    const row = this.db.prepare(`SELECT message_id AS messageId, sequence, created_at AS createdAt FROM messages
      WHERE message_id=? AND execution_id=? AND window_id=? AND sender='assistant' AND channel=?
        AND status='generating' AND deleted_at IS NULL`).get(output.messageId, output.executionId, output.windowId, output.channel) as
      { messageId: string; sequence: number; createdAt: string } | undefined;
    if (!row) throw new Error("OUTPUT_MESSAGE_INCONSISTENT");
    return row;
  }

  /** 只核对已落库的稳定段，绝不从尾部、旧事件或新解析器重建。 */
  verifiedSegments(output: PublishedOutputView) {
    const segments = output.messageId ? new MessageSegmentReader(this.db, this.roleId).listMessageSegments(output.messageId) : [];
    if (segments.length !== (output.channel === "phone" ? 0 : output.publishedOrdinal) ||
        segments.some((segment, index) => {
          const unit = output.units[index]!;
          const { performanceV1: _seed, ...published } = unit.performance ?? {};
          return segment.ordinal !== index || unit.segmentId !== segment.segmentId ||
            unit.startOffset !== segment.startOffset || unit.endOffset !== segment.endOffset ||
            output.publishedText.slice(unit.startOffset, unit.endOffset) !== segment.text ||
            (unit.kind !== "literal" && unit.kind !== segment.kind) ||
            !isDeepStrictEqual(published, anchor(segment));
        })) throw new Error("OUTPUT_SEGMENTS_INCONSISTENT");
    return segments;
  }

  private closeOutput(output: PublishedOutputView, state: Exclude<PublishedOutputView["state"], "open">, now: string) {
    const { executionId, outputEpoch } = output;
    const result = this.db.prepare(`UPDATE execution_outputs SET state=?, updated_at=? WHERE role_id=?
      AND execution_id=? AND output_epoch=? AND state='open'`).run(state, now, this.roleId, executionId, outputEpoch);
    if (!result.changes) throw new Error("OUTPUT_EPOCH_STALE");
    this.drafts.clear(executionId, outputEpoch);
  }

  settle(input: OutputKey & { content: string; now: string }) {
    return this.db.transaction(() => {
      const output = this.requireOpen(input);
      const trailing = input.content.slice(output.publishedEnd);
      if (!input.content.startsWith(output.publishedText) || trailing.trim()) throw new Error("OUTPUT_SETTLEMENT_CONFLICT");
      // 分片边界恰好落在换行前时，保留原文排版，不为纯空白伪造一句演出。
      if (trailing) appendStreamEvent(this.db, this.roleId, {
        executionId: output.executionId, windowId: output.windowId, type: "message_delta", now: input.now,
        payload: { channel: output.channel, outputEpoch: output.outputEpoch, delta: trailing },
      });
      if (output.publishedOrdinal) this.generatingMessage(output);
      const segments = this.verifiedSegments(output);
      this.closeOutput(output, "completed", input.now);
      return { messageId: output.messageId, segments };
    })();
  }

  discard(input: OutputKey & { now: string; failed?: boolean }) {
    this.db.transaction(() => {
      const output = this.requireOpen(input);
      if (output.publishedOrdinal) throw new Error("OUTPUT_ALREADY_PUBLISHED");
      this.closeOutput(output, input.failed ? "failed" : "discarded", input.now);
      this.db.prepare(`DELETE FROM messages WHERE execution_id=? AND window_id=? AND sender='assistant'
        AND status='generating' AND content=''`).run(output.executionId, output.windowId);
    })();
  }

  interrupt(input: OutputKey & { now: string; reason: string; failed?: boolean }) {
    return this.db.transaction(() => {
      const output = this.requireOpen(input);
      const { publishedText, executionId, windowId, channel } = output;
      const { now, reason } = input;
      if (!output.publishedOrdinal) {
        this.discard(input);
        return null;
      }
      const { messageId, sequence, createdAt } = this.generatingMessage(output);
      const segments = this.verifiedSegments(output);
      this.closeOutput(output, "interrupted", now);
      this.db.prepare("UPDATE messages SET content=?, status='interrupted', updated_at=? WHERE message_id=?")
        .run(publishedText, now, messageId);
      if (hasInterruptedObservation(output)) {
        registerMessageEvidence(this.db, { roleId: this.roleId, messageIds: [messageId], executionId,
          ...(this.timeZone ? { timeZone: this.timeZone } : {}), now });
      }
      const replyMessage: MessageRecord = { messageId, windowId, sequence, createdAt, updatedAt: now, channel,
        sourcePlatform: "nowadays", submissionId: null, sender: "assistant", content: publishedText, status: "interrupted" };
      const meta = { outputEpoch: output.outputEpoch, replyMessageId: messageId, replySequence: sequence, replyCreatedAt: createdAt };
      if (segments.length) appendStreamEvent(this.db, this.roleId, { executionId, windowId, now,
        type: "message_segments", payload: { ...meta, interrupted: true, segments } });
      const event = appendStreamEvent(this.db, this.roleId, { executionId, windowId, now, type: "message_interrupted",
        payload: { ...meta, reason, ...(channel === "phone" ? { phoneMessage: replyMessage } : {}) } });
      return { replyMessage, event };
    })();
  }
}
