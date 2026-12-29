import type Database from "better-sqlite3";
import { directAudience } from "../../domain/experience-visibility.js";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";

/** 镜像只在封存回流时产生。先按当时的见证关系、修订和业务日筛选，再复核原话哈希和披露权限。 */
export function roomReflectionProjection(db: Database.Database, roleId: string, date: string, now: string) {
  const rows = db.prepare(`WITH seen AS (
    SELECT r.evidence_id id,r.occurred_at at,r.room_channel channel,g.speakerName speaker,
      row_number() OVER (PARTITION BY r.scope_id ORDER BY r.occurred_at DESC,g.seq DESC) pos
    FROM experience_references r JOIN evidence_records e USING(evidence_id)
    JOIN group_turn_mirrors g ON g.turnId=r.source_id AND g.roomId=r.scope_id AND g.revision=r.source_revision
    JOIN experience_participants p ON p.evidence_id=r.evidence_id AND p.relation='witness' AND p.participant_id='player'
    JOIN experience_participants a ON a.evidence_id=r.evidence_id AND a.relation='witness' AND a.participant_id=r.role_id
    WHERE r.role_id=? AND r.scope_kind='room' AND r.status='completed' AND e.source_status='completed'
      AND e.source_kind='group_turn' AND e.local_date=? AND r.occurred_at<=?)
    SELECT * FROM seen WHERE pos<=2 ORDER BY at DESC LIMIT 4`).all(roleId, date, now) as
    { id: string; at: string; channel: string | null; speaker: string }[];
  const originals = interactionSources(db, roleId, rows.map(r => r.id), directAudience(roleId, "", "scene"));
  const items = rows.flatMap(row => {
    const ref = originals.find(r => r.evidenceId === row.id);
    if (!ref) return [];
    const label = row.channel === "phone" ? "手机群聊" : "群聊";
    const speaker = ref.actorId === "player" ? "用户" : ref.actorId === roleId ? "自己" : row.speaker.slice(0, 24);
    return [{ at: row.at, text: label + " · " + speaker + "说 " + JSON.stringify(boundedDialogueExcerpt(ref.content, 148)) }];
  });
  const lines = items.map(i => i.text).reverse();
  return {
    latest: items[0]?.at, block: lines.length ? "【今日共同见证的群聊原话】只代表当时发言，不据此推断他人后续行动。\n" +
      lines.join("\n").slice(0, 760) : ""
  };
}
