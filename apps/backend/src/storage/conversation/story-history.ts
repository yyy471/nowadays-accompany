import type Database from "better-sqlite3";
import { atOrBeforeStory } from "../../domain/experience-clock.js";

/** 消息别名为 m。玩家来句和该轮回复共用落笔快照，手机消息不套用现场时钟。 */
export const MESSAGE_STORY_TIME_SQL = `CASE WHEN m.channel <> 'phone' THEN (
  SELECT CASE WHEN json_extract(s.snapshot_json,'$.timeAndScene.clockMode')='story'
           THEN coalesce(json_extract(s.snapshot_json,'$.timeAndScene.storyTime'),'')
         WHEN s.message_id IS NULL AND x.dialogue_mode='story' THEN '' END
    FROM (SELECT 1)
    LEFT JOIN executions x ON x.execution_id=coalesce(m.processed_by_execution_id,m.execution_id,m.claimed_by_execution_id)
    LEFT JOIN message_scene_snapshots s ON s.message_id=coalesce(
      (SELECT ms.message_id FROM message_scene_snapshots ms WHERE ms.message_id=m.message_id),
      (SELECT reply.message_id FROM messages reply JOIN message_scene_snapshots snap ON snap.message_id=reply.message_id
        WHERE m.sender='user' AND reply.execution_id=x.execution_id AND reply.sender='assistant'
          AND reply.window_id=m.window_id AND reply.channel='scene' ORDER BY reply.sequence LIMIT 1))
) END`;

/** 只决定时间上不可见的原件。受众、发布、撤回等条件仍由各读取入口核对。 */
export function hiddenStoryMessages(
  db: Database.Database, roleId: string, windowId: string | undefined, storyTime: string | undefined,
  keepUndatedInWindow = false, candidateIds?: readonly string[],
): Set<string> {
  const hidden = new Set<string>();
  if (storyTime === undefined || candidateIds?.length === 0) return hidden;
  // 已封存的证据以当时记录为准。仅旧消息未建锚时才按登记证据的规则还原时间。
  const rows = db.prepare(`
    SELECT m.message_id AS id, CASE WHEN r.evidence_id IS NULL THEN ${MESSAGE_STORY_TIME_SQL}
           ELSE r.story_time END AS at
      FROM messages m JOIN windows w ON w.window_id=m.window_id
      LEFT JOIN evidence_records e ON e.role_id=w.role_id AND e.source_kind='message' AND e.source_id=m.message_id
      LEFT JOIN experience_references r ON r.evidence_id=e.evidence_id
     WHERE w.role_id=@roleId AND m.channel='scene'
       ${windowId === undefined ? "" : "AND m.window_id=@windowId"}
       ${candidateIds ? "AND m.message_id IN (SELECT value FROM json_each(@ids))" : ""}
       AND (r.story_time IS NOT NULL OR r.evidence_id IS NULL)
  `).iterate({ roleId, windowId: windowId ?? null, ids: candidateIds ? JSON.stringify(candidateIds) : null }) as
    IterableIterator<{ id: string; at: string | null }>;
  for (const { id, at } of rows) {
    // 同窗近期连续对白可以都没有坐标。主动查证和跨窗检索没有这项例外。
    if (keepUndatedInWindow && windowId !== undefined && storyTime === "" && at === "") continue;
    if (!atOrBeforeStory(at ?? undefined, storyTime)) hidden.add(id);
  }
  return hidden;
}
