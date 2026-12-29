import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { PreferenceAuthorityProjection, preferenceValue, suppressionKey, type LearnedPreference } from "../../domain/learned-preference.js";
import { sha256 } from "./evidence.js";

const select = `SELECT p.preference_id preferenceId,p.role_id roleId,p.subject_id subjectId,p.canonical_key canonicalKey,
  p.description,p.scope_key scopeKey,p.confidence,p.status,p.revision,p.updated_at updatedAt,
  (SELECT json_group_array(evidence_id) FROM learned_preference_sources WHERE preference_id=p.preference_id) sources
  FROM learned_preferences p WHERE p.role_id=?`;
type Row = Omit<LearnedPreference, "sourceEvidenceIds"> & { sources: string };
function mapPreference({ sources, ...row }: Row): LearnedPreference {
  return { ...row, sourceEvidenceIds: JSON.parse(sources) };
}
type Identity = Pick<LearnedPreference, "scopeKey" | "canonicalKey" | "subjectId">;

export function preferenceFingerprint(subject: string, ids: readonly string[]) {
  return sha256(JSON.stringify([subject, [...new Set(ids)].sort()]));
}

export class LearnedPreferenceStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) { }

  get(id: string) {
    const row = this.db.prepare(select + " AND preference_id=?").get(this.roleId, id) as Row | undefined;
    return row && mapPreference(row);
  }

  find(key: Identity) {
    const row = this.db.prepare(select + ` AND subject_id=? AND scope_key=? AND canonical_key=?
      AND status IN ('candidate','active','locked')`)
      .get(this.roleId, key.subjectId, key.scopeKey, key.canonicalKey) as Row | undefined;
    return row && mapPreference(row);
  }

  relearnable() {
    return (this.db.prepare(select + ` AND scope_key='direct' AND subject_id IN ('player','shared')
      AND status IN ('candidate','active')`).all(this.roleId) as Row[]).map(mapPreference);
  }

  list(scope?: string) {
    return (this.db.prepare(select + " AND status IN ('active','locked')" + (scope ? " AND scope_key=?" : "") +
      " ORDER BY (status='locked') DESC,confidence DESC,updated_at DESC,preference_id")
      .all(this.roleId, ...(scope ? [scope] : [])) as Row[]).map(mapPreference);
  }

  // 语义键含主体。旧经历换属性名仍按指纹拦截，同键的新证据也不能擅自恢复用户删除项。
  suppressed(key: Identity, ids: readonly string[]) {
    return !!this.db.prepare(`SELECT 1 FROM preference_suppressions WHERE role_id=? AND scope_key=?
      AND (canonical_key=? OR evidence_fingerprint=?) LIMIT 1`)
      .get(this.roleId, key.scopeKey, suppressionKey(key.subjectId, key.canonicalKey), preferenceFingerprint(key.subjectId, ids));
  }

  private snapshot(id:string, now:string, reason:string) {
    const p=this.get(id)!;
    const versionId=randomUUID();
    this.db.prepare(`UPDATE learned_preference_versions SET effective_to=?,status='superseded'
      WHERE preference_id=? AND role_id=? AND effective_to IS NULL`).run(now,id,this.roleId);
    this.db.prepare(`INSERT INTO learned_preference_versions VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(versionId,id,this.roleId,p.revision,p.description,p.confidence,preferenceValue(p.description),now,
        p.status==="deleted" ? now : null,p.status,reason);
    this.db.prepare(`INSERT INTO experience_derivations SELECT evidence_id,'preference_version',?
      FROM learned_preference_sources WHERE preference_id=?`).run(versionId,id);
  }

  alreadyRetired(id:string,evidenceId:string) {
    return !!this.db.prepare(`SELECT 1 FROM experience_derivations d JOIN learned_preference_versions v
      ON v.version_id=d.target_id WHERE d.target_kind='preference_version' AND d.evidence_id=?
        AND v.preference_id=? AND v.role_id=? AND v.effective_to IS NOT NULL`).get(evidenceId,id,this.roleId);
  }

  saveCandidate(p: LearnedPreference, now: string, reset=false) {
    if (reset) {
      this.db.prepare("DELETE FROM learned_preference_sources WHERE preference_id=?").run(p.preferenceId);
      this.db.prepare("DELETE FROM experience_derivations WHERE target_kind='preference' AND target_id=?").run(p.preferenceId);
    }
    this.db.prepare(`INSERT INTO learned_preferences(preference_id,role_id,subject_id,canonical_key,description,
        scope_key,confidence,status,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'candidate',1,?,?)
      ON CONFLICT(preference_id) DO UPDATE SET updated_at=excluded.updated_at,revision=revision+1,
        description=excluded.description,confidence=excluded.confidence,status='candidate' WHERE status IN ('active','candidate') AND role_id=excluded.role_id`)
      .run(p.preferenceId, this.roleId, p.subjectId, p.canonicalKey, p.description, p.scopeKey, p.confidence, now, now);
    const link = this.db.prepare("INSERT OR IGNORE INTO learned_preference_sources VALUES(?,?)");
    for (const id of p.sourceEvidenceIds) link.run(p.preferenceId, id);
    this.snapshot(p.preferenceId,now,reset?"changed_mind":"evidence");
  }

  setStatus(p: LearnedPreference, status: LearnedPreference["status"], now: string) {
    const result = this.db.prepare(`UPDATE learned_preferences SET status=?,revision=revision+1,updated_at=?
      WHERE role_id=? AND preference_id=? AND revision=? AND status<>'deleted'`)
      .run(status, now, this.roleId, p.preferenceId, p.revision);
    if (!result.changes) throw new AppError(409, "PREFERENCE_REVISION_CONFLICT", "相处偏好已更新，请刷新后重试");
    this.snapshot(p.preferenceId,now,status);
    return this.get(p.preferenceId)!;
  }

  suppress(p: LearnedPreference, now: string) {
    const key = suppressionKey(p.subjectId, p.canonicalKey);
    this.db.prepare(`INSERT INTO preference_suppressions(suppression_id,role_id,canonical_key,scope_key,evidence_fingerprint,created_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(role_id,scope_key,canonical_key,evidence_fingerprint) DO NOTHING`)
      .run(randomUUID(), this.roleId, key, p.scopeKey, preferenceFingerprint(p.subjectId, p.sourceEvidenceIds), now);
    this.db.prepare(`UPDATE learned_preferences SET status='deleted',revision=revision+1,updated_at=?
      WHERE role_id=? AND scope_key=? AND subject_id=? AND canonical_key=? AND status='candidate'`)
      .run(now, this.roleId, p.scopeKey, p.subjectId, p.canonicalKey);
  }

  authority() {
    const row = this.db.prepare("SELECT definition_text,definition_payload_json FROM roles WHERE role_id=?")
      .get(this.roleId) as { definition_text: string; definition_payload_json: string };
    return new PreferenceAuthorityProjection(row.definition_text,JSON.parse(row.definition_payload_json));
  }

  recheckCard(now: string, card = this.authority()) {
    const active = this.list();
    if (!active.length) return;
    for (const p of active) {
      if (p.status === "active" && card.veto(p))
        this.setStatus(p, "candidate", now);
    }
  }
}
