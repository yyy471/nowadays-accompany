import type Database from "better-sqlite3";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { INTERNAL_WINDOW_SOURCE, sha256 } from "./evidence.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";

/** 只计算本人的相处节奏，不读出任一方的原话、称谓、话题、窗口或时刻。 */
export function directRapport(db: Database.Database, roleId: string, channel: "phone" | "scene") {
  // 同一次执行的来信和回信都应仍然有效。自主唤醒、单向来信、撤回和中断均不算一次往来。
  const rows = db.prepare(`SELECT m.channel=? AND length(trim(m.content)) <= 40 AS brief
    FROM messages m JOIN windows w USING(window_id)
    JOIN executions x ON x.execution_id=m.execution_id AND x.window_id=m.window_id AND x.role_id=w.role_id
    JOIN evidence_records e ON e.source_kind='message' AND e.role_id=w.role_id AND e.source_id=m.message_id
    JOIN experience_references r ON r.evidence_id=e.evidence_id AND r.role_id=w.role_id
    WHERE w.role_id=? AND w.source<>? AND x.status='completed' AND x.trigger_type='user_message'
      AND m.sender='assistant' AND m.status='completed' AND m.deleted_at IS NULL AND length(trim(m.content))>0
      AND r.scope_kind='direct' AND r.scope_id=m.window_id AND r.status='completed' AND r.actor_id=w.role_id
      AND EXISTS (SELECT 1 FROM messages u
        JOIN evidence_records ue ON ue.source_kind='message' AND ue.role_id=w.role_id AND ue.source_id=u.message_id
        JOIN experience_references ur ON ur.evidence_id=ue.evidence_id AND ur.role_id=w.role_id
        WHERE u.sender='user' AND u.processed_by_execution_id=x.execution_id AND u.deleted_at IS NULL
          AND u.window_id=m.window_id AND u.sequence<m.sequence AND ur.status='completed'
          AND ur.scope_kind='direct' AND ur.scope_id=u.window_id AND ur.actor_id=?)
    ORDER BY e.role_sequence DESC LIMIT 3`).pluck().all(channel, roleId, INTERNAL_WINDOW_SOURCE, PLAYER_ID);
  if (!rows.length) return;
  return { repeated: rows.length === 3, brief: rows.length === 3 && rows.every(Boolean) };
}

export type RoomQuote = {
  roomId: string;
  roomName: string;
  turnId: string;
  speakerName: string;
  speaker: "player" | "self" | "peer" | "narrator";
  content: string;
  occurredAt: string;
  channel: "phone" | "scene" | null;
  storyTime: string | null;
};

const roomOriginals = `FROM evidence_records e JOIN group_turn_mirrors g ON g.turnId=e.source_id
  JOIN experience_references r ON r.evidence_id=e.evidence_id
  WHERE e.role_id=? AND e.source_kind='group_turn' AND r.role_id=e.role_id
    AND r.scope_kind='room' AND r.scope_id=g.roomId AND r.source_revision=g.revision AND r.source_id=g.turnId
    AND r.status=e.source_status AND r.status<>'revoked'`;

/** 只为点名消歧查历史房名。与原话一样要求全部听众见证，不读取旧正文或应用库的当前成员名单。 */
export function directRoomNames(db: Database.Database, roleId: string, audience: ExperienceAudience) {
  if (audience.actorId !== roleId || audience.scope.kind !== "direct") return [];
  const listeners = [...new Set([roleId, PLAYER_ID, ...audience.presentIds, ...audience.recipientIds])];
  // 先合并重名快照，再沿角色、房间索引找到一条仍获准的原件即可。
  return db.prepare(`WITH names AS MATERIALIZED (SELECT DISTINCT roomId,roomName FROM group_turn_mirrors)
    SELECT roomId,roomName FROM names n WHERE EXISTS (
      SELECT 1 ${roomOriginals} AND r.status='completed' AND r.scope_id=n.roomId AND g.roomName=n.roomName
        AND NOT EXISTS (SELECT 1 FROM json_each(?) listener WHERE NOT EXISTS (
          SELECT 1 FROM experience_participants p WHERE p.evidence_id=r.evidence_id
            AND p.participant_id=listener.value AND p.relation='witness'
        ))
    )`).all(roleId, JSON.stringify(listeners)) as { roomId: string; roomName: string }[];
}

/** 直聊只回看本人和玩家共同见证的原件。自动补近况只选完整棒，指定原件仍可核对受限的已发表片段。 */
export function directRoomQuotes(db: Database.Database, roleId: string, audience: ExperienceAudience,
    evidenceIds?: readonly string[]): RoomQuote[] {
  if (audience.actorId !== roleId || audience.scope.kind !== "direct" || evidenceIds?.length === 0) return [];
  // 近况沿角色收件顺序的索引倒取，再按原件时刻排列，补投的旧棒不能冒充最新发言。
  const rows = db.prepare(`SELECT g.roomId,g.roomName,g.turnId,g.speakerName,g.content,g.occurredAt,
      CASE WHEN r.actor_id=r.role_id THEN 'self' WHEN r.actor_id='player' THEN 'player'
        WHEN r.actor_id IS NULL THEN 'narrator' ELSE 'peer' END speaker,
      r.room_channel channel,r.story_time storyTime,e.evidence_id
    ${roomOriginals}
      ${evidenceIds ? "AND e.evidence_id IN (SELECT value FROM json_each(?))" : "AND r.status='completed'"}
    ORDER BY e.role_sequence DESC LIMIT 40`)
    .all(roleId, ...(evidenceIds ? [JSON.stringify(evidenceIds)] : [])) as (RoomQuote & { evidence_id: string })[];
  if (!rows.length) return [];
  const refs = new ExperienceReferenceStore(db).many(roleId, rows.map(r => r.evidence_id));
  return rows.flatMap(({ evidence_id, ...turn }) => {
    const ref = refs.get(evidence_id);
    if (!ref || !experiencePermission(ref, audience).mayDisclose || sha256(turn.content) !== ref.contentHash) return [];
    return [turn];
  }).sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
}
