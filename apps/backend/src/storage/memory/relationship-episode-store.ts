import type Database from "better-sqlite3";
import type { RelationshipEpisode } from "../../domain/relationship-episode.js";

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
