import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import type Database from "better-sqlite3";
import type { SpriteMotion } from "../../domain/appearance.js";
import type { MessageSegmentRecord } from "../../domain/conversation.js";
import { MessageSegmentNotFoundError } from "../../domain/errors.js";
import { sceneBackgroundSchema, type SceneBackground } from "../../domain/scene-background.js";
import type { DialogueMode } from "../role/role-store.js";

const published = "EXISTS (SELECT 1 FROM published_output_units u WHERE u.segment_id=s.segment_id AND u.performance_json IS NOT NULL) AS performance_published";

export interface SegmentRow {
  performance_published?: number;
  other_speaker: string | null;
  background_json: string | null;
  reply_dialogue_mode?: DialogueMode | null;
  message_content?: string;
  segment_id: string;
  message_id: string;
  window_id: string;
  ordinal: number;
  kind: "speech" | "narration";
  text: string;
  start_offset: number;
  end_offset: number;
  outfit_id: string | null;
  sprite_asset_id: string | null;
  sprite_motion: SpriteMotion | null;
  home_asset_id: string | null;
  voice_emotion: string | null;
  annotated_at: string | null;
  created_at: string;
}

/** 分段读取按窗口与角色隔离，统一排除软删除消息。 */
export class MessageSegmentReader {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  listMessageSegments(messageId: string, fromOrdinal = 0): MessageSegmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, ${published}, e.dialogue_mode AS reply_dialogue_mode FROM message_segments s
           JOIN messages m ON m.message_id = s.message_id
           LEFT JOIN executions e ON e.execution_id = m.execution_id
           JOIN windows w ON w.window_id = m.window_id
          WHERE s.message_id = ? AND w.role_id = ? AND s.ordinal >= ?
            AND ${LIVE_MESSAGE_SQL}
          ORDER BY s.ordinal ASC`,
      )
      .all(messageId, this.roleId, fromOrdinal) as SegmentRow[];
    return rows.map(mapSegment);
  }

  getSegment(windowId: string, segmentId: string): MessageSegmentRecord & { coversMessage: boolean } {
    const row = this.db
      .prepare(
        `SELECT s.*, ${published}, m.content AS message_content, e.dialogue_mode AS reply_dialogue_mode FROM message_segments s
           JOIN messages m ON m.message_id = s.message_id
           LEFT JOIN executions e ON e.execution_id = m.execution_id
           JOIN windows w ON w.window_id = s.window_id
          WHERE s.segment_id = ? AND s.window_id = ? AND w.role_id = ?
            AND ${LIVE_MESSAGE_SQL}`,
      )
      .get(segmentId, windowId, this.roleId) as SegmentRow | undefined;
    if (!row) {
      throw new MessageSegmentNotFoundError(windowId, segmentId);
    }
    return { ...mapSegment(row), coversMessage: row.start_offset === 0 && row.text === row.message_content };
  }

  listMessageSegmentsForMessages(
    windowId: string,
    messageIds: readonly string[],
  ): MessageSegmentRecord[] {
    if (messageIds.length === 0) {
      return [];
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT s.*, ${published}, e.dialogue_mode AS reply_dialogue_mode FROM message_segments s
           JOIN messages m ON m.message_id = s.message_id
           LEFT JOIN executions e ON e.execution_id = m.execution_id
           JOIN windows w ON w.window_id = m.window_id
          WHERE s.window_id = ? AND w.role_id = ?
            AND ${LIVE_MESSAGE_SQL}
            AND s.message_id IN (${placeholders})
          ORDER BY m.sequence ASC, s.ordinal ASC`,
      )
      .all(windowId, this.roleId, ...messageIds) as SegmentRow[];
    return rows.map(mapSegment);
  }

  /** 账本未提交时，用之后实际交付的中断正文继续现场。 */
  getInterruptedSceneBackground(windowId: string, mode: DialogueMode, ledgerUpdatedAt: string | null): SceneBackground | undefined {
    const row = this.db.prepare(
      "SELECT s.background_json, m.status, m.updated_at FROM message_segments s JOIN messages m USING (message_id) " +
      "JOIN windows w ON w.window_id = m.window_id LEFT JOIN executions e ON e.execution_id = m.execution_id " +
      "WHERE w.role_id = ? AND m.window_id = ? AND m.sender = 'assistant' AND m.channel = 'scene' " +
      "AND m.status IN ('completed', 'interrupted') " +
      `AND ${LIVE_MESSAGE_SQL} AND COALESCE(e.dialogue_mode, 'chat') = ? ` +
      "ORDER BY m.sequence DESC, s.ordinal DESC LIMIT 1",
    ).get(this.roleId, windowId, mode) as { background_json: string | null; status: string; updated_at: string } | undefined;
    if (row?.status !== "interrupted" || (ledgerUpdatedAt !== null && row.updated_at <= ledgerUpdatedAt)) return undefined;
    return readSceneBackground(row.background_json);
  }
}

function readSceneBackground(json: string | null | undefined): SceneBackground | undefined {
  if (json == null) return undefined;
  return sceneBackgroundSchema.safeParse(JSON.parse(json)).data;
}

export function mapSegment(row: SegmentRow): MessageSegmentRecord {
  const background = readSceneBackground(row.background_json);
  return {
    ...(background === undefined ? {} : { background }),
    ...(row.performance_published && { performancePublished: true as const }),
    segmentId: row.segment_id,
    messageId: row.message_id,
    windowId: row.window_id,
    ordinal: row.ordinal,
    kind: row.kind,
    ...(row.reply_dialogue_mode ? { dialogueMode: row.reply_dialogue_mode } : {}),
    ...(row.other_speaker && { otherSpeaker: row.other_speaker }),
    text: row.text,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    outfitId: row.outfit_id,
    spriteAssetId: row.sprite_asset_id,
    ...(row.sprite_motion && { spriteMotion: row.sprite_motion }),
    homeAssetId: row.home_asset_id,
    voiceEmotion: row.voice_emotion,
    annotatedAt: row.annotated_at,
    createdAt: row.created_at,
  };
}
