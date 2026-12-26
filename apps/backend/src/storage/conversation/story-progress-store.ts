import type Database from "better-sqlite3";
import type { StoryLine, StoryProgressProjection } from "../../domain/story-progress.js";
import type { BuiltinSceneGroupKey } from "../../domain/dialogue-preset.js";
import { projectSceneForPrompt, sceneFields, type SceneFieldAnchor } from "../../domain/scene-field-overlay.js";
import { VISIBLE_HISTORY_MESSAGE_SQL } from "../memory/evidence.js";
import { SceneFieldStore } from "./scene-field-store.js";
import { SceneLedgerStore } from "./scene-ledger-store.js";

function sanitizePresentValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizePresentValue);
  if (!value || typeof value !== "object") return value;
  const entry = value as Record<string, unknown>;
  // 故事续写只看角色可见投影，不暴露 NPC 或用户的私有潜台词。
  if (entry.kind !== "role" && "subtext" in entry) {
    const { subtext: _private, ...visible } = entry;
    return visible;
  }
  return entry;
}

export class StoryProgressStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  source(
    windowId: string,
    groups: ReadonlySet<BuiltinSceneGroupKey>,
    uncertain: readonly string[],
    channel: "scene" | "phone" = "scene",
  ) {
    // V61 之后中断只看 Published。旧包只带正式历史，不读流式草稿；按渠道隔离避免手机闲聊抹掉现场待选。
    const lines = this.db.prepare(`SELECT m.sender,m.sequence,m.created_at AS createdAt,m.status,
      CASE WHEN m.status='interrupted' THEN COALESCE((SELECT published_text FROM execution_outputs
        WHERE message_id=m.message_id ORDER BY output_epoch DESC LIMIT 1),m.content) ELSE m.content END AS content
      FROM messages m JOIN windows w USING(window_id)
      WHERE w.role_id=? AND m.window_id=? AND COALESCE(m.channel, 'scene')=? AND ${VISIBLE_HISTORY_MESSAGE_SQL}
      ORDER BY m.sequence DESC LIMIT 12`).all(this.roleId,windowId,channel) as StoryLine[];
    const scene = new SceneLedgerStore(this.db,this.roleId).getWindowState(windowId,"story");
    const fieldStore = new SceneFieldStore(this.db, this.roleId);
    const rawAnchors = fieldStore.anchors(windowId);
    const pendingOverlays = fieldStore.pending(windowId, scene.lastMessageId);
    // 复用 SceneFieldStore 的待办筛选与修订号时序判断，与直聊共用同一套正式场景投影。
    const uncertainSet = new Set(uncertain);
    const anchors: SceneFieldAnchor[] = [
      ...rawAnchors.map(anchor => uncertainSet.has(anchor.key) ? { ...anchor, status: "uncertain" as const } : anchor),
      ...[...uncertainSet]
        .filter(key => !rawAnchors.some(anchor => anchor.key === key))
        .map(key => ({ key, revision: 0, sourceSequence: 0, manualRevision: 0, status: "uncertain" as const })),
    ];
    const projected = projectSceneForPrompt(scene.state, anchors, pendingOverlays);
    const fields = sceneFields(projected.state);
    const hidden = new Set([...uncertain, ...projected.uncertainKeys]);
    const confirmedAnchors = this.db.prepare(`SELECT a.field_key AS key,a.updated_at AS at FROM scene_field_versions a
      WHERE a.role_id=? AND a.window_id=? AND a.status='confirmed'
        AND (a.source_message_id IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.message_id=a.source_message_id
          AND m.window_id=a.window_id AND ${VISIBLE_HISTORY_MESSAGE_SQL}))
      ORDER BY a.revision DESC,a.field_key LIMIT 24`).all(this.roleId,windowId) as {key:string; at:string}[];
    const changes = confirmedAnchors.flatMap(({key,at}) => {
      const value = fields.get(key);
      if (hidden.has(key) || value == null) return [];
      if (hidden.has("place") && (key === "spatial" || key.startsWith("position:"))) return [];
      if (key === "place" || key === "time") {
        if (!groups.has("time_and_scene")) return [];
      } else if (!groups.has("present_and_spatial") || !/^(spatial|present|position|holding|action)(:|$)/u.test(key)) return [];
      const sanitized = key === "present" || key.startsWith("present:") ? sanitizePresentValue(value) : value;
      // 投影后被清空的一次性动作或地点不确定时的旧空间关系不再冒充已确认变化。
      if (typeof sanitized === "string" && !sanitized.trim()) return [];
      if (key === "spatial" && Array.isArray(sanitized) && !sanitized[0] && (!sanitized[1] || sanitized[1] === "unknown")) return [];
      return [{at, text: "已确认 " + key + " " + JSON.stringify(sanitized).slice(0,150)}];
    });
    return { lines: lines.reverse(), generation: scene.version, changes };
  }

  save(p: StoryProgressProjection, now: string) {
    this.db.prepare(`INSERT INTO story_progress_projections
      (window_id,role_id,source_sequence,scene_generation,recent_changes_json,active_thread_ids_json,
       pending_player_choices_json,recent_narrative_patterns_json,last_meaningful_change_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(window_id) DO UPDATE SET
      source_sequence=excluded.source_sequence,scene_generation=excluded.scene_generation,
      recent_changes_json=excluded.recent_changes_json,active_thread_ids_json=excluded.active_thread_ids_json,
      pending_player_choices_json=excluded.pending_player_choices_json,recent_narrative_patterns_json=excluded.recent_narrative_patterns_json,
      last_meaningful_change_at=excluded.last_meaningful_change_at,updated_at=excluded.updated_at`)
      .run(p.windowId,this.roleId,p.sourceSequence,p.sceneGeneration,JSON.stringify(p.recentChanges),
        JSON.stringify(p.activeThreadIds),JSON.stringify(p.pendingPlayerChoices),JSON.stringify(p.recentNarrativePatterns),
        p.lastMeaningfulChangeAt ?? null,now);
  }
}
