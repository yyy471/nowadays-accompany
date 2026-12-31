import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import type Database from "better-sqlite3";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { experienceClock } from "../../domain/experience-clock.js";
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
