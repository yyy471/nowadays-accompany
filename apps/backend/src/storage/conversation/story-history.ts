import type Database from "better-sqlite3";
import { atOrBeforeStory } from "../../domain/experience-clock.js";
import { elapsedSceneDate, sceneClockField } from "../../domain/player-input.js";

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

// 同一幕先写了间隔、后来才报钟点。仅同窗连续对白可按此顺序接续。
function startsElapsedScene(at: string | null, current: string) {
  return !!at && at === elapsedSceneDate(current) && sceneClockField(current);
}

/** 跨月场记只证明本次跳时之前已经可见的内容。原来句改过、撤回或时钟被手改，就停止回溯。 */
function elapsedScenes(db: Database.Database, roleId: string, windowId: string, current: string) {
  const boundaries: { start: number; before: string }[] = [];
  if (!elapsedSceneDate(current)) return boundaries;
  const rows = db.prepare(`
    SELECT min(u.sequence) AS start, json_extract(s.snapshot_json, '$.elapsedFrom.time') AS previous,
           json_extract(s.snapshot_json, '$.timeAndScene.storyTime') AS at,
           min(u.deleted_at IS NULL AND r.status IS 'completed' AND r.source_revision=1) AS intact
      FROM message_scene_snapshots s JOIN messages m ON m.message_id=s.message_id AND m.window_id=s.window_id
      JOIN messages u ON u.processed_by_execution_id=m.execution_id AND u.window_id=s.window_id AND u.sender='user'
      LEFT JOIN experience_references r ON r.source_id=u.message_id AND r.role_id=s.role_id
        AND r.scope_kind='direct' AND r.scope_id=s.window_id AND r.channel='scene'
      JOIN scene_field_versions f ON f.window_id=s.window_id AND f.role_id=s.role_id AND f.field_key='time'
     WHERE s.role_id=? AND s.window_id=? AND m.deleted_at IS NULL AND m.status='completed'
       AND json_extract(s.snapshot_json, '$.elapsedFrom.version')>f.manual_revision
     GROUP BY s.sequence ORDER BY s.sequence DESC
  `).iterate(roleId, windowId) as IterableIterator<{ start: number; previous: string; at: string; intact: number }>;
  for (const { start, previous, at, intact } of rows) {
    if (!intact || (!atOrBeforeStory(at, current) && !startsElapsedScene(at, current))) break;
    boundaries.push({ start, before: previous });
    if (!elapsedSceneDate(previous)) break;
    current = previous;
  }
  return boundaries;
}

/** 只决定时间上不可见的原件。受众、发布、撤回等条件仍由各读取入口核对。 */
export function hiddenStoryMessages(
  db: Database.Database, roleId: string, windowId: string | undefined, storyTime: string | undefined,
  keepUndatedInWindow = false, candidateIds?: readonly string[],
): Set<string> {
  const hidden = new Set<string>();
  if (storyTime === undefined || candidateIds?.length === 0) return hidden;
  const sameWindow = keepUndatedInWindow && windowId !== undefined;
  const boundaries = sameWindow ? elapsedScenes(db, roleId, windowId, storyTime) : [];
  // 已封存的证据以当时记录为准。仅旧消息未建锚时才按登记证据的规则还原时间。
  const rows = db.prepare(`
    SELECT m.message_id AS id, m.sequence, CASE WHEN r.evidence_id IS NULL THEN ${MESSAGE_STORY_TIME_SQL}
           ELSE r.story_time END AS at
      FROM messages m JOIN windows w ON w.window_id=m.window_id
      LEFT JOIN evidence_records e ON e.role_id=w.role_id AND e.source_kind='message' AND e.source_id=m.message_id
      LEFT JOIN experience_references r ON r.evidence_id=e.evidence_id
     WHERE w.role_id=@roleId AND m.channel='scene'
       ${windowId === undefined ? "" : "AND m.window_id=@windowId"}
       ${candidateIds ? "AND m.message_id IN (SELECT value FROM json_each(@ids))" : ""}
       AND (r.story_time IS NOT NULL OR r.evidence_id IS NULL)
       ${boundaries.length ? "ORDER BY m.sequence DESC" : ""}
  `).iterate({ roleId, windowId: windowId ?? null, ids: candidateIds ? JSON.stringify(candidateIds) : null }) as
    IterableIterator<{ id: string; sequence: number; at: string | null }>;
  let index = 0, clock = storyTime;
  for (const { id, sequence, at } of rows) {
    while (index < boundaries.length && sequence < boundaries[index]!.start) clock = boundaries[index++]!.before;
    // 同窗近期连续对白可以都没有坐标。主动查证和跨窗检索没有这项例外。
    if (sameWindow && ((clock === "" && at === "") || startsElapsedScene(at, clock))) continue;
    if (!atOrBeforeStory(at ?? undefined, clock)) hidden.add(id);
  }
  return hidden;
}
