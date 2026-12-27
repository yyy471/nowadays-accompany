import type Database from "better-sqlite3";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { containsReportedSpeech, segmentMessage } from "../../domain/message-segments.js";
import { replyFormat } from "../../domain/reply-format.js";
import type { RoomMemoryItem, RoomMemoryRef } from "../../domain/room-memory-grant.js";
import { INTERNAL_WINDOW_SOURCE, sha256 } from "./evidence.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";

type DirectRow = RoomMemoryItem & { hash: string; mode: "story" | "chat"; roleName: string };

/** 候选和正式派发共用校验。先限定主窗口及已提交执行，再核对本人的直聊原件和发言身份。 */
function readDirectItems(db: Database.Database, roleId: string, refs?: readonly RoomMemoryRef[]) {
  // 只有列候选可以浏览最近消息。实际派发限定到明确选中的证据和修订，空选择不能退回候选。
  const keys = refs?.flatMap(ref => typeof ref?.evidenceId === "string" && Number.isSafeInteger(ref.sourceRevision)
    ? [[ref.evidenceId, ref.sourceRevision]] : []);
  if (keys && !keys.length) return [];
  // 派发和数量检查按主键先取选中的几项，避免为每次发言遍历整段历史。
  const chosen = keys ? `WITH chosen AS MATERIALIZED (
    SELECT * FROM experience_references WHERE (evidence_id,source_revision) IN
      (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(@keys))
  )` : "";
  const rows = db.prepare(`${chosen}
    SELECT r.evidence_id AS evidenceId,r.source_revision AS sourceRevision,m.channel,m.sender,
      m.created_at AS createdAt,m.content AS text,r.content_hash AS hash,x.dialogue_mode AS mode,p.display_name AS roleName
    FROM windows w JOIN roles p ON p.role_id=w.role_id JOIN messages m ON m.window_id=w.window_id
    JOIN evidence_records e ON e.role_id=w.role_id AND e.window_id=w.window_id
      AND e.source_kind='message' AND e.source_id=m.message_id AND e.source_status=m.status
    JOIN ${keys ? "chosen" : "experience_references"} r ON r.evidence_id=e.evidence_id AND r.role_id=e.role_id
      AND r.source_id=m.message_id AND r.scope_kind='direct' AND r.scope_id=m.window_id AND r.channel=m.channel
    JOIN executions x ON x.execution_id=CASE WHEN m.sender='user' THEN m.processed_by_execution_id ELSE m.execution_id END
      AND x.role_id=w.role_id AND x.window_id=m.window_id
    WHERE w.role_id=@roleId AND w.source='nowadays'
      AND w.window_id=(SELECT window_id FROM windows WHERE role_id=@roleId AND kind='main' ORDER BY rowid LIMIT 1)
      AND x.status='completed' AND x.trigger_type='user_message' AND x.room_id IS NULL
      AND (e.execution_id IS NULL OR e.execution_id=x.execution_id)
      AND m.is_opening=0 AND m.deleted_at IS NULL AND m.claimed_by_execution_id IS NULL
      AND m.source_platform IN ('nowadays','qq') AND m.channel IN ('phone','scene')
      AND r.status='completed' AND r.occurred_at=m.created_at
      AND ((m.sender='user' AND m.status='received' AND r.actor_id='player')
        OR (m.sender='assistant' AND m.status='completed' AND r.actor_id=w.role_id))
      AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=r.evidence_id
        AND relation='actor' AND participant_id=r.actor_id)
      AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=r.evidence_id
        AND relation='witness' AND participant_id=w.role_id)
      AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=r.evidence_id
        AND relation='witness' AND participant_id='player')
      AND length(m.content) BETWEEN 1 AND 500 AND instr(m.content,char(0))=0
      AND NOT EXISTS (SELECT 1 FROM message_attachments WHERE message_id=m.message_id)
      AND NOT EXISTS (SELECT 1 FROM message_references WHERE source_message_id=m.message_id)
      AND NOT EXISTS (SELECT 1 FROM message_segments s WHERE s.message_id=m.message_id
        AND (s.window_id<>w.window_id OR s.kind<>'speech' OR s.other_speaker IS NOT NULL))
    ORDER BY m.sequence DESC`).iterate({ roleId, ...(keys && { keys: JSON.stringify(keys) }) }) as Iterable<DirectRow>;
  const items: RoomMemoryItem[] = [];
  for (const { hash, mode, roleName, ...item } of rows) {
    const text = item.text;
    if (!text.trim() || sha256(text) !== hash || replyFormat(text) || containsReportedSpeech(text)) continue;
    // 手机端阅读时允许转引、括号动作等混排，授权时与玩家来句同样按严格的台词归属重判。
    // 只接受整条可用的原话，不从混合旁白、他人署名或控制块里截出半句。
    if (/\[\[\/?nd:|<\/?(?:nd-|think\b|tool_call\b)|〔应用触发，无用户新发言〕/iu.test(text)) continue;
    const author = item.sender === "assistant" ? roleName : undefined;
    const labels = text.matchAll(/(?:^|[。！？!?…\r\n])\s*([\p{L}·_-]{1,32})\s*[：:]/gu);
    if (Array.from(labels).some(([, label]) => label !== author && label !== "台词" && label !== "对白")) continue;
    const segments = segmentMessage(text, item.channel === "scene" && author ? mode : "chat", [], author);
    if (!segments.length || segments.some(s => s.kind !== "speech" || s.otherSpeaker)) continue;
    items.push(item);
    if (!keys && items.length === 20) break;
  }
  return items;
}

export function grantedRoomMemories(db: Database.Database, roleId: string, selected: readonly RoomMemoryRef[]): RoomMemoryItem[] {
  if (!Array.isArray(selected) || !selected.length) return [];
  return readDirectItems(db, roleId, selected);
}

export function eligibleRoomMemories(db: Database.Database, roleId: string, selected: readonly RoomMemoryRef[]): RoomMemoryItem[] {
  const recent = readDirectItems(db, roleId);
  const shown = new Set(recent.map(item => item.evidenceId));
  const older = selected.filter(ref => !shown.has(ref?.evidenceId));
  return recent.concat(grantedRoomMemories(db, roleId, older));
}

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
