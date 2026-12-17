import type Database from "better-sqlite3";
import type { StoryLine, StoryProgressProjection } from "../../domain/story-progress.js";
import type { BuiltinSceneGroupKey } from "../../domain/dialogue-preset.js";
import { sceneFields } from "../../domain/scene-field-overlay.js";
import { VISIBLE_HISTORY_MESSAGE_SQL } from "../memory/evidence.js";
import { SceneLedgerStore } from "./scene-ledger-store.js";

export class StoryProgressStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  source(windowId: string, groups: ReadonlySet<BuiltinSceneGroupKey>, uncertain: readonly string[]) {
    // V61 之后中断只看 Published。旧包只带正式历史，不读流式草稿。
    const lines = this.db.prepare(`SELECT m.sender,m.sequence,m.created_at AS createdAt,m.status,
      CASE WHEN m.status='interrupted' THEN COALESCE((SELECT published_text FROM execution_outputs
        WHERE message_id=m.message_id ORDER BY output_epoch DESC LIMIT 1),m.content) ELSE m.content END AS content
      FROM messages m JOIN windows w USING(window_id)
      WHERE w.role_id=? AND m.window_id=? AND ${VISIBLE_HISTORY_MESSAGE_SQL}
      ORDER BY m.sequence DESC LIMIT 12`).all(this.roleId,windowId) as StoryLine[];
    const scene = new SceneLedgerStore(this.db,this.roleId).getWindowState(windowId,"story");
    const fields = sceneFields(scene.state);
    const hidden = new Set(uncertain);
    const anchors = this.db.prepare(`SELECT a.field_key AS key,a.updated_at AS at FROM scene_field_versions a
      WHERE a.role_id=? AND a.window_id=? AND a.status='confirmed'
        AND (a.source_message_id IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.message_id=a.source_message_id
          AND m.window_id=a.window_id AND ${VISIBLE_HISTORY_MESSAGE_SQL}))
        AND NOT EXISTS (SELECT 1 FROM pending_scene_fields p WHERE p.window_id=a.window_id
          AND p.field_key=a.field_key AND p.status='pending')
      ORDER BY a.revision DESC,a.field_key LIMIT 24`).all(this.roleId,windowId) as {key:string; at:string}[];
    const changes = anchors.flatMap(({key,at}) => {
      const value = fields.get(key);
      if (hidden.has(key) || value == null) return [];
      if (key === "place" || key === "time") {
        if (!groups.has("time_and_scene")) return [];
      } else if (!groups.has("present_and_spatial") || !/^(spatial|present|position|holding|action)(:|$)/u.test(key)) return [];
      return [{at, text: "已确认 " + key + " " + JSON.stringify(value).slice(0,150)}];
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
