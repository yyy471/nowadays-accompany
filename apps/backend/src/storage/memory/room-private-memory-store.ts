import type Database from "better-sqlite3";
import { atOrBeforeStory } from "../../domain/experience-clock.js";
import { containsReportedSpeech, segmentMessage } from "../../domain/message-segments.js";
import { publicRoomSceneText } from "../../domain/player-input.js";
import { replyFormat } from "../../domain/reply-format.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import { sha256 } from "./evidence.js";

/** 仅在该角色业务库内读写引用。原文、提示和判断理由都不进入房间或执行快照，话题与场合只存摘要值。 */
export interface PrivateMemoryReceipt {
  seen: string[];
  setting: string;
  topic: string;
  source?: string;
  later?: boolean;
}

export interface PrivateLine {
  evidenceId: string;
  sourceRevision: number;
  sequence: number;
  executionId: string;
  windowId: string;
  createdAt: string;
  storyTime: string | null;
  channel: "phone" | "scene";
  sender: "user" | "assistant";
  text: string;
}

type Original = PrivateLine & { hash: string; mode: "story" | "chat"; roleName: string };

const mainWindow = "SELECT window_id FROM windows WHERE role_id=@roleId AND kind='main' AND source='nowadays' ORDER BY rowid LIMIT 1";

export function privateWindow(db: Database.Database, roleId: string) {
  return db.prepare(`SELECT scope_id FROM experience_references WHERE role_id=@roleId AND scope_kind='direct'
    AND scope_id=(${mainWindow}) AND status='completed' LIMIT 1`).pluck().get({ roleId }) as string | undefined;
}

/** 最近原件和长期记忆定位到的旧原件使用相同的资格检查。只认本角色主窗口内已成功交付的双人经历。 */
export function privateLines(db: Database.Database, roleId: string, now: string,
    storyTime: string | undefined, ids?: readonly string[]): PrivateLine[] {
  if (ids && !ids.length) return [];
  // 先限定要读取的消息，再按主键核验原件。避免在长窗口中每次发言和分段发布都扫描整段历史。
  const candidates = ids
    ? `SELECT source_id AS message_id, evidence_id FROM evidence_records
        WHERE evidence_id IN (SELECT value FROM json_each(@ids))`
    : `SELECT message_id, NULL AS evidence_id FROM messages WHERE window_id=(${mainWindow})
        AND deleted_at IS NULL ORDER BY sequence DESC LIMIT 64`;
  // 无输入的故事续写也沿用 user_message，必须按续写意图区分，避免把旁白当成双人往来。
  const rows = db.prepare(`WITH selected AS MATERIALIZED (${candidates})
    SELECT x.execution_id AS executionId, m.window_id AS windowId, m.sequence, r.story_time AS storyTime,
      r.evidence_id AS evidenceId, r.source_revision AS sourceRevision, m.channel, m.sender, m.created_at AS createdAt,
      m.content AS text, r.content_hash AS hash, x.dialogue_mode AS mode, p.display_name AS roleName
    FROM selected c CROSS JOIN messages m ON m.message_id=c.message_id
    JOIN windows w ON w.window_id=m.window_id JOIN roles p ON p.role_id=w.role_id
    JOIN evidence_records e ON e.role_id=w.role_id AND e.window_id=w.window_id
      AND e.source_kind='message' AND e.source_id=m.message_id AND e.source_status=m.status
      AND (c.evidence_id IS NULL OR c.evidence_id=e.evidence_id)
    JOIN experience_references r ON r.evidence_id=e.evidence_id AND r.role_id=e.role_id
      AND r.source_id=m.message_id AND r.scope_kind='direct' AND r.scope_id=m.window_id AND r.channel=m.channel
    JOIN executions x ON x.execution_id=CASE WHEN m.sender='user' THEN m.processed_by_execution_id ELSE m.execution_id END
      AND x.role_id=w.role_id AND x.window_id=m.window_id
    WHERE w.role_id=@roleId AND w.window_id=(${mainWindow})
      AND x.status='completed' AND x.trigger_type='user_message' AND x.story_intent_id IS NULL AND x.room_id IS NULL
      AND (e.execution_id IS NULL OR e.execution_id=x.execution_id)
      AND m.is_opening=0 AND m.deleted_at IS NULL AND m.claimed_by_execution_id IS NULL
      AND m.source_platform IN ('nowadays','qq') AND m.channel IN ('phone','scene') AND ${DESKTOP_MODEL_MESSAGE_SQL}
      AND r.status='completed' AND r.occurred_at=m.created_at
      AND ((m.sender='user' AND m.status='received' AND r.actor_id='player')
        OR (m.sender='assistant' AND m.status='completed' AND r.actor_id=w.role_id))
      AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=r.evidence_id
        AND relation='actor' AND participant_id=r.actor_id)
      AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=r.evidence_id
        AND relation='witness' AND participant_id=w.role_id)
      AND EXISTS (SELECT 1 FROM experience_participants WHERE evidence_id=r.evidence_id
        AND relation='witness' AND participant_id='player')
      AND length(m.content) BETWEEN 1 AND 8000 AND instr(m.content,char(0))=0
      AND NOT EXISTS (SELECT 1 FROM message_attachments WHERE message_id=m.message_id)
      AND NOT EXISTS (SELECT 1 FROM message_references WHERE source_message_id=m.message_id)
      AND NOT EXISTS (SELECT 1 FROM message_segments s WHERE s.message_id=m.message_id
        AND (s.window_id<>w.window_id OR s.other_speaker IS NOT NULL))
    ORDER BY m.sequence DESC`).all({ roleId, ...(ids && { ids: JSON.stringify(ids) }) }) as Original[];
  return rows.flatMap(({ hash, mode, roleName, ...line }) => {
    if (!(Date.parse(line.createdAt) <= Date.parse(now)) || sha256(line.text) !== hash) return [];
    if (line.storyTime !== null && !atOrBeforeStory(line.storyTime, storyTime ?? "")) return [];
    // 玩家心声、控制块和转述不当作角色亲历。现场保留可观察的动作，避免把叙述归成说过的话。
    const text = line.channel === "scene" ? publicRoomSceneText(line.text) : line.text;
    if (!text.trim() || replyFormat(text) || containsReportedSpeech(text) ||
        /\[\[\/?nd:|<\/?(?:nd-|think\b|tool_call\b)|〔应用触发，无用户新发言〕/iu.test(text)) return [];
    const author = line.sender === "assistant" ? roleName : undefined;
    const labels = text.matchAll(/(?:^|[。！？!?…\r\n])\s*([\p{L}·_-]{1,32})\s*[：:]/gu);
    if (Array.from(labels).some(([, label]) => label !== author && label !== "台词" && label !== "对白")) return [];
    const parts = segmentMessage(text, line.channel === "scene" && author ? mode : "chat", [], author);
    if (!parts.length || parts.some(p => p.otherSpeaker)) return [];
    return [{ ...line, text }];
  });
}

/** 只核对轮次是否完整，不能把被过滤的正文补进来。缺失的那句可能恰好约束了整次往来。 */
export function partialPrivateExchanges(db: Database.Database, lines: readonly PrivateLine[]) {
  const selected = new Map<string, number>();
  for (const { executionId } of lines) selected.set(executionId, (selected.get(executionId) ?? 0) + 1);
  const totals = db.prepare(`SELECT value id,
      (SELECT count(*) FROM messages WHERE sender='user' AND processed_by_execution_id=j.value) incoming,
      (SELECT count(*) FROM messages WHERE sender='assistant' AND execution_id=j.value) replies
    FROM json_each(?) j`).all(JSON.stringify([...selected.keys()])) as { id: string; incoming: number; replies: number }[];
  return new Set(totals.filter(t => !t.incoming || !t.replies || t.incoming + t.replies !== selected.get(t.id)).map(t => t.id));
}

/** 旧事的索引有时只指向一方的发言。带上同次对话的另一方，保留归属、否定和保密约定。 */
export function privateExchanges(db: Database.Database, roleId: string, now: string,
    storyTime: string | undefined, ids: readonly string[]) {
  const originals = privateLines(db, roleId, now, storyTime, ids);
  if (!originals.length) return [];
  const peers = db.prepare(`WITH selected AS (SELECT value FROM json_each(@executions))
    SELECT evidence_id FROM evidence_records WHERE role_id=@roleId AND source_kind='message' AND source_id IN (
      SELECT message_id FROM messages WHERE processed_by_execution_id IN selected AND sender='user'
      UNION ALL SELECT message_id FROM messages WHERE execution_id IN selected AND sender='assistant'
    ) LIMIT 64`).pluck().all({ roleId, executions: JSON.stringify(originals.map(o => o.executionId)) }) as string[];
  const found = new Set(ids);
  return [...originals, ...privateLines(db, roleId, now, storyTime, peers.filter(id => !found.has(id)))];
}

/** 同一轮继续、重演及跨房均不继承他人的判断。只用最近几次有效交付抑制重复，不累计正文。 */
export function recentPrivateDecisions(db: Database.Database, roleId: string, roomId: string, turnId: string) {
  const rows = db.prepare(`SELECT json_extract(room_result_json,'$.privateMemory') FROM executions
    WHERE role_id=? AND room_id=? AND room_turn_id<>? AND status='completed'
      AND json_type(room_result_json,'$.privateMemory')='object' AND json_extract(room_result_json,'$.pendingTask') IS NULL
      AND json_extract(room_result_json,'$.worldbookActivation.revoked') IS NULL
    ORDER BY rowid DESC LIMIT 4`).pluck().all(roleId, roomId, turnId) as (string | null)[];
  return rows.flatMap(row => row ? [JSON.parse(row) as PrivateMemoryReceipt] : []);
}

/** 留待私聊仅是下一次本人主窗口回复的线索。核对已封存的同修订原件，重演、撤回、旧执行都不能替代它。 */
export function privateHandoff(db: Database.Database, roleId: string, windowId: string) {
  return db.prepare(`SELECT json_extract(x.room_result_json,'$.privateMemory.source') AS source,
      r.evidence_id AS roomEvidenceId, x.updated_at AS decidedAt
    FROM executions x
    JOIN evidence_records e ON e.role_id=x.role_id AND e.source_kind='group_turn' AND e.source_id=x.room_turn_id
    JOIN experience_references r ON r.evidence_id=e.evidence_id AND r.role_id=x.role_id AND r.scope_kind='room'
      AND r.scope_id=x.room_id AND r.source_id=x.room_turn_id AND r.source_revision=x.room_turn_revision
      AND r.status='completed' AND r.actor_id=x.role_id
    WHERE x.role_id=@roleId AND x.status='completed' AND x.room_id IS NOT NULL
      AND x.rowid>coalesce((SELECT max(rowid) FROM executions
        WHERE role_id=@roleId AND window_id=@windowId AND status='completed'
          AND trigger_type='user_message' AND story_intent_id IS NULL),0)
      AND @windowId=(${mainWindow})
      AND json_extract(x.room_result_json,'$.privateMemory.later')=1
      AND json_extract(x.room_result_json,'$.worldbookActivation.revoked') IS NULL
    ORDER BY x.rowid DESC LIMIT 1`).get({ roleId, windowId }) as
      { source: string; roomEvidenceId: string; decidedAt: string } | undefined;
}
