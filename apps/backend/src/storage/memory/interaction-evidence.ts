import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import type Database from "better-sqlite3";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { experienceClock } from "../../domain/experience-clock.js";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import type { InteractionSource } from "../../domain/learned-preference.js";
import { sha256 } from "./evidence.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";
import type { NextSegment } from "./memory-store-types.js";

/** 分段偏移是码点。群聊整理输入另带频道和说话人前缀，直聊附件及引用则位于正文之后。 */
export function interactionRanges(source: InteractionSource, segments?: readonly NextSegment[]) {
  const length = Array.from(source.content).length;
  if (!segments) return [{ fromChar: 0, toChar: length }];
  return segments.filter(item => item.evidence.evidenceId === source.evidenceId).flatMap(item => {
    const room = source.scopeKey.startsWith("room:");
    if (room ? !item.content.endsWith(source.content) : !item.content.startsWith(source.content)) return [];
    const offset = room ? Array.from(item.content).length - length : 0;
    const fromChar = Math.max(0, item.segment.fromChar - offset);
    const toChar = Math.min(length, item.segment.toChar - offset);
    return toChar > fromChar ? [{ fromChar, toChar }] : [];
  });
}

/** 同场首棒尚无账本时，牵挂按房间默认剧情线归属。不得给回忆原件虚构剧情坐标。 */
export function threadTimeline({ scope, storyTime }: Pick<ExperienceAudience, "scope" | "storyTime">) {
  const id = scope.kind === "direct" ? scope.windowId : scope.kind === "room" ? scope.roomId : "";
  const time = scope.kind === "room" && scope.channel === "scene" ? storyTime ?? "" : storyTime;
  return experienceClock("", time, id).timelineKey;
}

/** 只接收能重新读回、内容哈希一致的共同经历。工具、日记、摘要、独处反思均不能升格为原话。 */
export function interactionSources(db: Database.Database, roleId: string, ids: readonly string[], audience?: ExperienceAudience) {
  if (!ids.length) return [];
  const refs = new ExperienceReferenceStore(db).many(roleId, ids);
  const rows = db.prepare(`SELECT e.evidence_id evidenceId,e.source_id sourceId,e.local_date localDate,
      coalesce(e.execution_id,m.processed_by_execution_id,m.execution_id) eventId,coalesce(m.content,g.content) content
    FROM json_each(?) j JOIN evidence_records e ON e.evidence_id=j.value
    LEFT JOIN messages m ON e.source_kind='message' AND e.source_id=m.message_id AND m.deleted_at IS NULL
    LEFT JOIN group_turn_mirrors g ON e.source_kind='group_turn' AND e.source_id=g.turnId AND g.revision=(SELECT source_revision FROM experience_references WHERE evidence_id=e.evidence_id)
    WHERE e.role_id=? AND ((m.content IS NOT NULL AND ${DESKTOP_MODEL_MESSAGE_SQL}) OR g.content IS NOT NULL)`)
    .all(JSON.stringify([...new Set(ids)]), roleId) as Pick<InteractionSource, "evidenceId" | "sourceId" | "localDate" | "eventId" | "content">[];
  const result: (InteractionSource & { timelineKey: string; channel: "scene" | "phone" })[] = [];
  for (const row of rows) {
    const ref = refs.get(row.evidenceId);
    if (!ref || ref.status !== "completed" || !ref.actorId || ref.sourceId !== row.sourceId ||
      !row.content.trim() || sha256(row.content) !== ref.contentHash) continue;
    const rights = experiencePermission(ref, audience ?? { actorId: roleId, scope: ref.scope, presentIds: [], recipientIds: [] });
    if (!rights.mayKnow || !rights.mayUsePrivately || audience && rights.disclosure !== "verbatim") continue;
    const scopeKey = ref.scope.kind === "direct" ? "direct" : ref.scope.kind === "room" ? "room:" + ref.scope.roomId : null;
    if (scopeKey) result.push({
      timelineKey: threadTimeline(ref),
      channel: (ref.scope.kind === "direct" || ref.scope.kind === "room") && ref.scope.channel === "phone" ? "phone" : "scene",
      ...row, scopeKey, actorId: ref.actorId, occurredAt: ref.occurredAt,
      ...(ref.storyTime !== undefined && { storyTime: ref.storyTime }),
    });
  }
  return result;
}

/** 回读两人同窗的实际来往。相邻消息仍须属于已完成的玩家发起轮，且双方当时都在场。 */
export function directExchangeSources(db: Database.Database, audience: ExperienceAudience, messageIds: readonly string[]) {
  if (audience.scope.kind !== "direct" || audience.storyTime !== undefined) return [];
  const { actorId, scope } = audience;
  // 回读区间可能从连发的第二条开始。按整次执行核对首条和收发数，不能只看区间内的邻居。
  const ids = db.prepare(`SELECT e.evidence_id FROM json_each(@ids) j JOIN messages m ON m.message_id=j.value
    JOIN executions x ON x.execution_id=CASE m.sender WHEN 'user' THEN m.processed_by_execution_id ELSE m.execution_id END
    JOIN evidence_records e ON e.source_id=m.message_id AND e.source_kind='message' AND e.role_id=x.role_id
    JOIN experience_references r ON r.evidence_id=e.evidence_id AND r.role_id=x.role_id
    WHERE m.window_id=@window AND x.window_id=m.window_id AND x.role_id=@role AND m.is_opening=0
      AND x.trigger_type='user_message' AND x.status='completed' AND x.story_intent_id IS NULL AND x.room_id IS NULL
      AND (m.sender<>'user' OR m.message_id=x.trigger_message_id)
      AND (SELECT count(*) FROM messages u WHERE u.sender='user' AND u.processed_by_execution_id=x.execution_id)=1
      AND (SELECT count(*) FROM messages a WHERE a.sender='assistant' AND a.execution_id=x.execution_id)=1
      AND e.source_status=m.status AND e.window_id=m.window_id AND r.scope_kind='direct' AND r.scope_id=m.window_id
      AND r.story_time IS NULL AND r.occurred_at=m.created_at AND r.channel=m.channel
      AND (SELECT count(DISTINCT participant_id) FROM experience_participants p WHERE p.evidence_id=r.evidence_id
           AND p.relation='witness' AND p.participant_id IN (@role,@player))=2`)
    .pluck().all({ ids: JSON.stringify(messageIds), role: actorId, window: scope.windowId, player: PLAYER_ID }) as string[];
  return interactionSources(db, actorId, ids, audience);
}
