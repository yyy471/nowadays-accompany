import type Database from "better-sqlite3";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import type { InteractionSource } from "../../domain/learned-preference.js";
import { sha256 } from "./evidence.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";

/** 只接收能重新读回、内容哈希一致的共同经历。工具、日记、摘要、独处反思均不能升格为原话。 */
export function interactionSources(db: Database.Database, roleId: string, ids: readonly string[], audience?: ExperienceAudience) {
  if (!ids.length) return [];
  const refs = new ExperienceReferenceStore(db).many(roleId, ids);
  const rows = db.prepare(`SELECT e.evidence_id evidenceId,e.source_id sourceId,e.local_date localDate,
      coalesce(e.execution_id,m.processed_by_execution_id,m.execution_id) eventId,coalesce(m.content,g.content) content
    FROM json_each(?) j JOIN evidence_records e ON e.evidence_id=j.value
    LEFT JOIN messages m ON e.source_kind='message' AND e.source_id=m.message_id AND m.deleted_at IS NULL
    LEFT JOIN group_turn_mirrors g ON e.source_kind='group_turn' AND e.source_id=g.turnId
    WHERE e.role_id=? AND (m.content IS NOT NULL OR g.content IS NOT NULL)`)
    .all(JSON.stringify([...new Set(ids)]), roleId) as Pick<InteractionSource, "evidenceId" | "sourceId" | "localDate" | "eventId" | "content">[];
  const result: InteractionSource[] = [];
  for (const row of rows) {
    const ref = refs.get(row.evidenceId);
    if (!ref || ref.status !== "completed" || !ref.actorId || ref.sourceId !== row.sourceId ||
      !row.content.trim() || sha256(row.content) !== ref.contentHash) continue;
    const rights = experiencePermission(ref, audience ?? { actorId: roleId, scope: ref.scope, presentIds: [], recipientIds: [] });
    if (!rights.mayKnow || !rights.mayUsePrivately || audience && rights.disclosure !== "verbatim") continue;
    const scopeKey = ref.scope.kind === "direct" ? "direct" : ref.scope.kind === "room" ? "room:" + ref.scope.roomId : null;
    if (scopeKey) result.push({
      ...row, scopeKey, actorId: ref.actorId, occurredAt: ref.occurredAt,
      ...(ref.storyTime && { storyTime: ref.storyTime }),
    });
  }
  return result;
}
