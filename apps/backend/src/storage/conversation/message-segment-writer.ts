import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { resolveSpritePerformance, type OutfitAssetRecord } from "../../domain/appearance.js";
import type { MessageSegmentRecord } from "../../domain/conversation.js";
import { segmentMessage, settledMessageSegments, type MessageSegmentDraft } from "../../domain/message-segments.js";
import type { SceneBackground } from "../../domain/scene-background.js";
import { segmentDirectives } from "../../domain/segment-performance.js";
import { AppearanceStore } from "../media/appearance-store.js";
import type { DialogueMode, MessageChannel } from "../role/role-store.js";
import { MessageSegmentReader } from "./message-segment-reader.js";

export type SceneBackgroundPoint = { offset: number; background: SceneBackground };

/** 内联演出标签的净正文偏移绑定；`offset` 对应该句段正文起点（字符偏移）。 */
export interface InlinePerformanceDirectiveInput {
  offset: number;
  sprite?: string;
  outfit?: string;
  voice?: string;
}

/** 主对话流内联演出标签落到句段的输入；流式句段采用当次模型调用的服饰。 */
export interface InlinePerformanceInput {
  outfitId: string | null;
  directives: readonly InlinePerformanceDirectiveInput[];
}

export class MessageSegmentWriter {
  private readonly reader: MessageSegmentReader;

  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.reader = new MessageSegmentReader(db, roleId);
  }

  /**
   * DL-206：把内联演出标签按净正文偏移落到尚未标注的句段。
   *
   * 标签位于其关联句段正文之前，作用范围从该净正文偏移起直到下一个标签，
   * 因此句段取最后一个 `offset < endOffset` 的标签；没有前置标签的句段保持
   * 默认立绘回退（不写入差分，也不额外调用独立标注模型）。语音情绪只写入
   * 台词句段。已标注的句段不再改写，便于 partial 与最终提交重复调用。
   */
  applyInlinePerformance(
    messageId: string,
    windowId: string,
    segments: readonly MessageSegmentRecord[],
    input: readonly InlinePerformanceDirectiveInput[],
    now: string,
    baseOutfitId?: string | null,
  ): MessageSegmentRecord[] {
    if (segments.length === 0 || input.length === 0) {
      return [...segments];
    }
    const takeDirectives = segmentDirectives(input);
    const update = this.db.prepare(
      `UPDATE message_segments
          SET outfit_id = ?, home_asset_id = ?, sprite_asset_id = ?,
              voice_emotion = ?, sprite_motion = ?, annotated_at = ?
        WHERE segment_id = ? AND message_id = ? AND window_id = ?`,
    );
    let directiveIndex = 0;
    let outfitId = baseOutfitId === undefined ? segments[0]!.outfitId : baseOutfitId;
    let homeAssetId = baseOutfitId === undefined ? segments[0]!.homeAssetId : this.homeAssetIdOf(outfitId);
    let sprite: OutfitAssetRecord | null = null;
    let voice: string | null = null;
    const updated = new Map<string, MessageSegmentRecord>();
    for (const segment of segments) {
      for (const directive of takeDirectives(segment.endOffset)) {
        directiveIndex++;
        if (directive.outfit !== undefined && this.outfitIdOf({ outfitId: directive.outfit }) !== null) {
          if (outfitId !== directive.outfit) {
            outfitId = directive.outfit;
            homeAssetId = this.homeAssetIdOf(outfitId);
            sprite = null;
          }
        }
        if (directive.sprite !== undefined) {
          sprite = this.activeSprite(directive.sprite, outfitId);
        }
        if (directive.voice !== undefined) voice = directive.voice;
      }
      if (directiveIndex === 0 && segment.outfitId === outfitId) continue;
      const spriteAssetId = sprite?.assetId ?? null;
      const { voiceEmotion, spriteMotion } = resolveSpritePerformance(sprite?.performance, segment, voice);
      if (outfitId === segment.outfitId && sprite === null && voiceEmotion === null && segment.annotatedAt === null) continue;
      const annotatedAt = directiveIndex > 0 ? segment.annotatedAt ?? now : null;
      update.run(outfitId, homeAssetId, spriteAssetId, voiceEmotion, spriteMotion, annotatedAt, segment.segmentId, messageId, windowId);
      updated.set(segment.segmentId, {
        ...segment, outfitId, homeAssetId, spriteAssetId, voiceEmotion, annotatedAt,
        ...(spriteMotion || segment.spriteMotion ? { spriteMotion } : {}),
      });
    }
    return segments.map((segment) => updated.get(segment.segmentId) ?? segment);
  }

  insertMessageSegments(
    messageId: string,
    windowId: string,
    content: string,
    outfitId: string | null,
    now: string,
    {
      mode = "chat",
      streaming = false,
      preserveOutfit = false,
      breakOffsets = [],
      sceneBackgrounds = [],
    }: {
      mode?: DialogueMode;
      streaming?: boolean;
      preserveOutfit?: boolean;
      breakOffsets?: readonly number[];
      sceneBackgrounds?: readonly SceneBackgroundPoint[];
    } = {},
  ): MessageSegmentRecord[] {
    const message = this.db.prepare(
      "SELECT m.channel, r.display_name FROM messages m JOIN windows w USING(window_id) JOIN roles r ON r.role_id=w.role_id WHERE m.message_id=?",
    ).get(messageId) as { channel: MessageChannel; display_name: string } | undefined;
    if (message?.channel === "phone") return [];
    const boundaries = [...breakOffsets, ...sceneBackgrounds.map(point => point.offset)];
    const drafts = streaming
      ? settledMessageSegments(content, mode, boundaries, message?.display_name)
      : segmentMessage(content, mode, boundaries, message?.display_name);
    if (streaming && drafts.length === 0) {
      return [];
    }
    const existing = this.reader.listMessageSegments(messageId);
    const homeAssetId = this.homeAssetIdOf(outfitId);
    let retained = 0;
    while (retained < existing.length && sameSegment(existing[retained]!, drafts[retained])) {
      retained += 1;
    }
    if (streaming && retained !== existing.length) {
      return [];
    }
    if (!streaming && existing.length > 0) {
      // 恢复后若正式正文改变，只替换发生变化的后缀，保留一致句段的 ID。
      if (retained < existing.length) {
        this.db.prepare("DELETE FROM message_segments WHERE message_id = ? AND ordinal >= ?")
          .run(messageId, retained);
      }
      if (!preserveOutfit) this.db.prepare(
        `UPDATE message_segments
            SET outfit_id = ?, home_asset_id = ?,
                sprite_asset_id = CASE
                  WHEN sprite_asset_id IS NULL THEN NULL
                  WHEN EXISTS (
                    SELECT 1 FROM outfit_assets a
                     WHERE a.asset_id = message_segments.sprite_asset_id
                       AND a.outfit_id = ?
                       AND a.role_id = ?
                       AND a.usage = 'sprite'
                       AND a.deleted_at IS NULL
                  ) THEN sprite_asset_id
                  ELSE NULL
                END
          WHERE message_id = ?`,
      ).run(outfitId, homeAssetId, outfitId, this.roleId, messageId);
    }
    const pending = drafts.slice(retained);
    if (streaming && pending.length === 0) {
      return [];
    }
    return this.appendSegments(messageId, windowId, pending, outfitId, now, sceneBackgrounds,
      existing[retained - 1]?.background, streaming ? retained : 0);
  }

  /** V61 只允许追加，不能重切或覆盖已对外发布的句段。 */
  appendSegments(messageId: string, windowId: string, pending: readonly MessageSegmentDraft[],
    outfitId: string | null, now: string, sceneBackgrounds: readonly SceneBackgroundPoint[], background?: SceneBackground,
    fromOrdinal = pending[0]?.ordinal ?? 0,
  ): MessageSegmentRecord[] {
    const homeAssetId = this.homeAssetIdOf(outfitId);
    const insert = this.db.prepare(
      `INSERT INTO message_segments
         (segment_id, message_id, window_id, ordinal, kind, text, start_offset,
          end_offset, outfit_id, sprite_asset_id, home_asset_id, annotated_at,
          created_at, background_json, other_speaker)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?)`,
    );
    const timeline = [...sceneBackgrounds].sort((a, b) => a.offset - b.offset);
    let change = 0;
    for (const draft of pending) {
      while (timeline[change] !== undefined && timeline[change]!.offset <= draft.startOffset) {
        background = timeline[change]!.background;
        change += 1;
      }
      insert.run(
        randomUUID(),
        messageId,
        windowId,
        draft.ordinal,
        draft.kind,
        draft.text,
        draft.startOffset,
        draft.endOffset,
        outfitId,
        homeAssetId,
        now,
        background === undefined ? null : JSON.stringify(background),
        draft.otherSpeaker ?? null,
      );
    }
    return this.reader.listMessageSegments(messageId, fromOrdinal);
  }

  performanceBoundaries(directives: readonly InlinePerformanceDirectiveInput[] = []) {
    // 两个短句即使会自然合并，也不能跨过中间的换装、表情或语气标记。
    const breakOffsets: number[] = [];
    let inlineSwitch = false;
    for (const directive of directives) {
      const switchOutfit = directive.outfit !== undefined && this.outfitIdOf({ outfitId: directive.outfit }) !== null;
      if (switchOutfit) inlineSwitch = true;
      if (switchOutfit || directive.sprite || directive.voice) breakOffsets.push(directive.offset);
    }
    return { breakOffsets, inlineSwitch };
  }

  outfitIdOf(state: Record<string, unknown>): string | null {
    const outfitId =
      typeof state.outfitId === "string" ? state.outfitId : null;
    if (outfitId === null) {
      return null;
    }
    const row = this.db
      .prepare(
        "SELECT 1 FROM outfits WHERE outfit_id = ? AND role_id = ? AND deleted_at IS NULL",
      )
      .get(outfitId, this.roleId);
    return row === undefined ? null : outfitId;
  }

  /** 校验差分资源确实属于指定服饰；换装后旧服饰的差分不能沿用到新片段。 */
  activeSprite(assetId: string, outfitId: string | null): OutfitAssetRecord | null {
    if (!outfitId) return null;
    const asset = new AppearanceStore(this.db, this.roleId).getAsset(assetId);
    return asset?.usage === "sprite" && asset.outfitId === outfitId && !asset.deletedAt ? asset : null;
  }

  /** 句段落库时快照服饰当前的主页立绘，之后替换或删除不影响旧回放。 */
  homeAssetIdOf(outfitId: string | null): string | null {
    if (outfitId === null) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT asset_id FROM outfit_assets
          WHERE outfit_id = ? AND role_id = ? AND usage = 'home'
            AND deleted_at IS NULL
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(outfitId, this.roleId) as { asset_id: string } | undefined;
    return row?.asset_id ?? null;
  }
}

function sameSegment(
  segment: MessageSegmentRecord,
  draft: MessageSegmentDraft | undefined,
): boolean {
  return draft !== undefined &&
    segment.kind === draft.kind &&
    segment.otherSpeaker === draft.otherSpeaker &&
    segment.text === draft.text &&
    segment.startOffset === draft.startOffset &&
    segment.endOffset === draft.endOffset;
}
