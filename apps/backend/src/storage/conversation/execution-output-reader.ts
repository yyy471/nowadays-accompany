import type { PerformanceSeed } from "../../domain/performance-seed.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import type Database from "better-sqlite3";
import { assertOutputRange, assertPublishedEnd, interruptedObservations, type PublishedOutputView, type PublishedUnit } from "../../domain/execution-output.js";

type OutputHeader = Omit<PublishedOutputView, "units">;
type UnitRow = Omit<PublishedUnit, "performance"> & { performanceJson: string | null };
const projection = `SELECT execution_id AS executionId, output_epoch AS outputEpoch, window_id AS windowId,
  message_id AS messageId, channel, state, published_text AS publishedText, published_end AS publishedEnd,
  published_ordinal AS publishedOrdinal, parser_version AS parserVersion FROM execution_outputs WHERE role_id=?`;

/** 只读业务库。零发布、无记录与损坏分别处理，任何一种都不能靠草稿修复。 */
export class ExecutionOutputReader {
  constructor(protected readonly db: Database.Database, protected readonly roleId: string) {}

  /** 只看最近回复的最后一次正式发布。中断、换渠道、旧快照或来源撤回时都不向前翻找。 */
  performanceSeed(windowId: string, channel: string, scope: string): PerformanceSeed | undefined {
    const row = this.db.prepare(`SELECT u.performance_json AS performance FROM messages m
      JOIN execution_outputs o ON o.message_id=m.message_id AND o.execution_id=m.execution_id
      JOIN published_output_units u ON u.execution_id=o.execution_id AND u.output_epoch=o.output_epoch
        AND u.ordinal=o.published_ordinal
      WHERE o.role_id=? AND o.window_id=? AND o.channel=? AND o.state='completed'
        AND m.message_id=(SELECT message_id FROM messages WHERE window_id=? AND sender='assistant'
          ORDER BY sequence DESC LIMIT 1)
        AND m.status='completed' AND m.channel=o.channel AND m.window_id=o.window_id
        AND u.kind<>'literal' AND ${LIVE_MESSAGE_SQL}`).get(this.roleId, windowId, channel, windowId) as
      { performance: string | null } | undefined;
    if (!row?.performance) return;
    let seed: PerformanceSeed | undefined;
    try { seed = JSON.parse(row.performance)?.performanceV1; } catch { return; }
    if (!seed || seed.scope !== scope || !(seed.sprite || seed.voice)) return;
    const published = this.db.prepare(`SELECT 1 FROM published_output_units u JOIN execution_outputs o
      USING(execution_id, output_epoch) JOIN messages m ON m.message_id=o.message_id
      WHERE u.segment_id=? AND o.message_id=? AND o.role_id=? AND o.window_id=? AND o.channel=?
        AND o.state='completed' AND m.status='completed' AND u.performance_json IS NOT NULL AND ${LIVE_MESSAGE_SQL}`);
    for (const source of [seed.sprite, seed.voice]) {
      if (source && (typeof source.messageId !== "string" || typeof source.segmentId !== "string" ||
          typeof source.value !== "string" || ![1, 2].includes(source.remaining) ||
          !published.get(source.segmentId, source.messageId, this.roleId, windowId, channel))) return;
    }
    return seed;
  }

  readLatestOutput(executionId: string): PublishedOutputView | null {
    const row = this.db.prepare(projection + " AND execution_id=? ORDER BY output_epoch DESC LIMIT 1")
      .get(this.roleId, executionId) as OutputHeader | undefined;
    return row ? this.readUnits(row) : null;
  }

  readPublished(executionId: string, outputEpoch: number): PublishedOutputView | null {
    const row = this.db.prepare(projection + " AND execution_id=? AND output_epoch=?")
      .get(this.roleId, executionId, outputEpoch) as OutputHeader | undefined;
    return row ? this.readUnits(row) : null;
  }

  /** 仅用于核对工具轮上下文，不能作为新代际的正文。空串表示确实没有交付，null 表示旧执行。 */
  interruptedContext(executionId: string): string | null {
    const rows = this.db.prepare(projection + " AND execution_id=? AND state<>'open' ORDER BY output_epoch")
      .all(this.roleId, executionId) as OutputHeader[];
    if (!rows.length) return null;
    return rows.filter(row => row.state === "interrupted").map(row => this.readUnits(row).publishedText).join("");
  }

  observations(messageId: string, evidenceId: string) {
    const row = this.db.prepare(projection + " AND message_id=? AND state='interrupted'")
      .get(this.roleId, messageId) as OutputHeader | undefined;
    return row ? interruptedObservations(this.readUnits(row), evidenceId) : null;
  }

  private readUnits(row: OutputHeader): PublishedOutputView {
    const rows = this.db.prepare(`SELECT execution_id AS executionId, output_epoch AS outputEpoch, ordinal,
      segment_id AS segmentId, start_offset AS startOffset, end_offset AS endOffset, kind,
      publication_event_id AS publicationEventId, performance_json AS performanceJson
      FROM published_output_units WHERE execution_id=? AND output_epoch=? ORDER BY ordinal`)
      .all(row.executionId, row.outputEpoch) as UnitRow[];
    if (rows.length !== row.publishedOrdinal || row.publishedEnd !== row.publishedText.length ||
        (rows.length === 0) !== (row.publishedEnd === 0) ||
        (row.channel === "phone" && rows.length > 1) ||
        (row.state === "interrupted" && !rows.length) ||
        ((row.state === "failed" || row.state === "discarded") && rows.length > 0) ||
        (row.state === "open" && rows.length > 0 && !row.messageId)) throw new Error("OUTPUT_FACTS_INCONSISTENT");
    let end = 0;
    const units = rows.map(({ performanceJson, ...unit }, index): PublishedUnit => {
      if (unit.ordinal !== index + 1 || unit.startOffset < end ||
          (row.channel === "phone") !== (unit.kind === "bubble") ||
          (unit.kind === "bubble" && unit.startOffset !== 0) ||
          (unit.kind === "bubble") !== (unit.segmentId === null)) throw new Error("OUTPUT_UNIT_INCONSISTENT");
      assertOutputRange(row.publishedText, unit.startOffset, unit.endOffset);
      end = unit.endOffset;
      return { ...unit, performance: performanceJson === null ? null : JSON.parse(performanceJson) };
    });
    assertPublishedEnd(row.publishedText, end, row.channel);
    return { ...row, units };
  }
}
