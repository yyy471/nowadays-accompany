import type Database from "better-sqlite3";
import { disputesRepair, repairSpeech, withdrawsPreviousSpeech, type RelationshipEpisode } from "../../domain/relationship-episode.js";
import type { ExperienceReference, ExperienceScope } from "../../domain/experience-reference.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";

export class RelationshipEpisodeStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }
  list(scope: string, timeline: string) {
    return this.db.prepare(`SELECT episode_version_id id,episode_id episodeId,revision,theme_key theme,episode_kind kind,
      status,before_text AS "before",change_text AS change,current_guidance guidance,scope_key scope,timeline_key timeline,
      valid_from validFrom FROM relationship_episode_versions WHERE role_id=? AND subject_id='player' AND scope_key=?
      AND timeline_key=? AND status IN ('candidate','active') ORDER BY updated_at DESC,revision DESC`)
      .all(this.roleId, scope, timeline) as RelationshipEpisode[];
  }
  sources(versionId: string) {
    return this.db.prepare(`SELECT CASE WHEN r.status='completed' AND d.dependency_revision=r.source_revision
      THEN d.dependency_id ELSE '' END FROM projection_dependencies d
      LEFT JOIN experience_references r ON r.evidence_id=d.dependency_id AND r.role_id=?
      WHERE target_kind='relationship_episode' AND target_id=? AND dependency_kind='experience'`)
      .pluck().all(this.roleId, versionId) as string[];
  }
  adjacentTurns(roomId: string, ids: string[]) {
    return !!this.db.prepare(`SELECT count(*)=2 AND max(m.seq)-min(m.seq)=1
      FROM group_turn_mirrors m JOIN experience_references r ON r.source_id=m.turnId AND r.source_revision=m.revision
      WHERE r.role_id=? AND m.roomId=? AND r.evidence_id IN (SELECT value FROM json_each(?))`)
      .pluck().get(this.roleId, roomId, JSON.stringify(ids));
  }
  /** 直聊若有已发表分段，不能把其中的旁白和配角台词按整封回复重新归给本人。 */
  ownSpeech(ref: ExperienceReference, content: string) {
    const speech = repairSpeech(content, ref.scope.kind === "direct" || ref.scope.kind === "room" ? ref.scope.channel : undefined);
    if (ref.scope.kind !== "direct" || ref.actorId !== this.roleId || !speech) return speech;
    const parts = this.db.prepare(`SELECT kind,other_speaker speaker,text,start_offset start,end_offset end
      FROM message_segments WHERE message_id=? AND window_id=? ORDER BY ordinal`)
      .all(ref.sourceId, ref.scope.windowId) as {kind: string; speaker: string | null; text: string; start: number; end: number}[];
    if (!parts.length) return speech;
    const own = parts.filter(p => p.kind === "speech" && !p.speaker && content.slice(p.start, p.end) === p.text);
    return speech.split("。").filter(s => own.some(p => p.text.includes(s))).join("。");
  }
  /** 旧版本不会登记单方改口。只定位可能的反证，使用前仍需按当前听众重读原件。 */
  objections(scope: Extract<ExperienceScope, { kind: "direct" | "room" }>, story: boolean, ids: string[], until?: string) {
    const room = scope.kind === "room";
    const origin = room ? "group_turn_mirrors m ON m.turnId=r.source_id AND m.revision=r.source_revision"
      : "messages m ON m.message_id=r.source_id AND m.deleted_at IS NULL";
    const rows = this.db.prepare(`SELECT r.evidence_id id, m.content, r.scope_id scope, r.actor_id actor,
        coalesce(r.room_channel,r.channel,'scene') channel,
        r.occurred_at atTime, ${room ? "m.seq" : "m.sequence"} seq FROM evidence_records start
      JOIN evidence_records e ON e.role_id=start.role_id AND e.role_sequence >= start.role_sequence
      JOIN experience_references r ON r.evidence_id=e.evidence_id JOIN ${origin}
      WHERE start.evidence_id=(SELECT evidence_id FROM evidence_records WHERE evidence_id IN (SELECT value FROM json_each(?))
        ORDER BY role_sequence LIMIT 1)
        AND r.role_id=? AND r.scope_kind=? AND r.actor_id IN (?, 'player') AND r.status='completed'
        AND r.occurred_at>=start.occurred_at AND (? IS NULL OR r.occurred_at<=?) AND (r.story_time IS NOT NULL)=?
        AND (? IS NULL OR r.scope_id=?) ORDER BY e.role_sequence`);
    const target = room ? scope.roomId : story ? scope.windowId : null;
    type Row = { id: string; content: string; channel: "scene" | "phone"; actor: string; scope: string; atTime: string; seq: number };
    const last = new Map<string, Row>(), found: string[] = [];
    for (const r of rows.iterate(JSON.stringify(ids), this.roleId, scope.kind, this.roleId, until ?? null, until ?? null,
      Number(story), target, target) as Iterable<Row>) {
      // “收回刚才的话”只回指同一窗口本人紧邻的单一陈述。中间最多允许对方接了一句。
      const prior = last.get(r.actor);
      if (disputesRepair(r.content, r.channel) || withdrawsPreviousSpeech(r.content, r.channel) && prior && ids.includes(prior.id) &&
          prior.scope === r.scope && r.atTime >= prior.atTime && r.seq > prior.seq && r.seq <= prior.seq + 2 &&
          Date.parse(r.atTime) - Date.parse(prior.atTime) <= 30 * 60_000 && !repairSpeech(prior.content, prior.channel).includes("。")) {
        found.push(r.id);
      }
      last.set(r.actor, r);
    }
    return found;
  }
  hasReplySince(windowId: string, since: string, until: string) {
    return !!this.db.prepare(`SELECT 1 FROM experience_references r JOIN messages m ON r.source_id=m.message_id
      WHERE r.role_id=? AND r.actor_id=? AND r.scope_kind='direct' AND r.scope_id=? AND r.story_time IS NULL
      AND r.status='completed' AND m.deleted_at IS NULL AND r.occurred_at>? AND r.occurred_at<=? AND ${DESKTOP_MODEL_MESSAGE_SQL} LIMIT 1`)
      .get(this.roleId, this.roleId, windowId, since, until);
  }
  save(e: RelationshipEpisode, previous: string | null, ids: string[], now: string) {
    if (previous) this.db.prepare(`UPDATE relationship_episode_versions SET status='superseded',valid_to=?,updated_at=?
      WHERE role_id=? AND episode_version_id=? AND status IN ('candidate','active')`).run(now, now, this.roleId, previous);
    this.db.prepare(`INSERT INTO relationship_episode_versions VALUES(?,?,?,'player',?,?,?,?,?,?,?,?,'candidate',?,NULL,?,?,?)`)
      .run(e.id, e.episodeId, this.roleId, e.scope, e.timeline === "real" ? "real_utc" : "story", e.timeline, e.theme, e.kind,
        e.before, e.change, e.guidance, e.validFrom, e.revision, previous, now);
    for (const id of ids) {
      this.db.prepare("INSERT INTO experience_derivations VALUES (?,'relationship_episode',?)").run(id, e.id);
      this.db.prepare(`INSERT INTO projection_dependencies SELECT 'relationship_episode',?,'experience',evidence_id,source_revision
        FROM experience_references WHERE role_id=? AND evidence_id=? AND status='completed'`).run(e.id, this.roleId, id);
    }
    if (e.status === "active") this.db.prepare(`UPDATE relationship_episode_versions SET status='active'
      WHERE episode_version_id=? AND status='candidate'`).run(e.id);
  }
  close(id: string, status: "disputed" | "revoked", now: string) {
    return this.db.prepare(`UPDATE relationship_episode_versions SET status=?,valid_to=coalesce(valid_to,?),updated_at=?
      WHERE episode_version_id=? AND role_id=? AND status IN ('candidate','active','disputed')`)
      .run(status, now, now, id, this.roleId).changes === 1;
  }
}
