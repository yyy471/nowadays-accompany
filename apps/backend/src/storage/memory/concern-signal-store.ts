import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { adjacentConcern, concernTopics, type ConcernSignal } from "../../domain/concern-signal.js";
import { concernWindow } from "../../domain/concern-window.js";
import { directAudience } from "../../domain/experience-visibility.js";
import { interactionSources } from "./interaction-evidence.js";

/** 先定位相邻消息，再验同窗原件和受众。中间如有不可用的消息，不再向前猜。 */
export function precedingConcern(db: Database.Database, roleId: string, windowId: string, sequence: number) {
  const id = db.prepare(`SELECT evidence_id FROM evidence_records WHERE role_id=? AND source_kind='message'
    AND source_id=(SELECT message_id FROM messages WHERE window_id=? AND sequence<? ORDER BY sequence DESC LIMIT 1)`)
    .pluck().get(roleId, windowId, sequence) as string | undefined;
  if (!id) return;
  const [prev] = interactionSources(db, roleId, [id], directAudience(roleId, windowId, "scene"));
  if (prev?.timelineKey === "real" && prev.scopeKey === "direct" && (prev.actorId === roleId || prev.actorId === "player"))
    return adjacentConcern(prev.content, prev.actorId === "player");
}

const projection = `c.signal_id AS signalId,c.scope_key AS scopeKey,c.evidence_id AS evidenceId,x.source_id AS sourceMessageId,
  c.revision,c.topic_key AS topicKey,c.kind,c.observed_at AS observedAt,c.eligible_at AS eligibleAt,c.expires_at AS expiresAt,
  c.event_at AS eventAt,c.time_domain AS timeDomain,c.status`;
const source = `x.status='completed' AND x.scope_kind='direct' AND x.actor_id='player' AND x.scope_id=m.window_id
  AND m.sender='user' AND m.deleted_at IS NULL AND m.processed_by_execution_id IS NOT NULL
  AND m.source_platform='nowadays' AND m.submission_id IS NOT NULL`;
const live = `FROM concern_signals c JOIN experience_references x USING(evidence_id,role_id)
  JOIN messages m ON m.message_id=x.source_id
  WHERE c.role_id=? AND ${source} AND c.scope_key='direct:'||m.window_id AND x.story_time IS NULL
    AND x.source_revision=c.source_revision AND x.content_hash=c.source_hash
    AND c.expires_at>? AND c.time_domain='real_utc'`;
const pending = `SELECT ${projection} ${live} AND c.status='provisional'
  AND (? IS NULL OR c.scope_key=?) ORDER BY c.eligible_at,c.observed_at,c.signal_id`;

export class ConcernSignalStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string, private readonly zone?: string) { }
  capture(messageId: string, now: string) {
    const r = this.db.prepare(`SELECT m.content,m.window_id win,m.sequence,x.evidence_id id,x.source_revision revision,x.content_hash hash,
      x.story_time story,m.created_at at FROM messages m JOIN experience_references x ON m.message_id=x.source_id
      WHERE x.role_id=? AND m.message_id=? AND ${source}`).get(this.roleId, messageId) as
      { content: string; win: string; sequence: number; id: string; revision: number; hash: string; story: string | null; at: string } | undefined;
    if (!r) return;
    const observed = Date.parse(r.at), current = Date.parse(now);
    if (!(observed <= current)) return;
    const read = (row: { content: string; sequence: number }) => concernTopics(row.content).map(t => {
      if (t.topicKey !== "*" || r.story !== null) return t;
      const prior = precedingConcern(this.db, this.roleId, r.win, row.sequence);
      return prior ? { ...t, ...prior } : t;
    });
    const topics = read(r);
    if (!topics.length) return;
    const scope = "direct:" + r.win, domain = r.story !== null ? "story" : "real_utc";
    // 拒绝或结清不会生成新信号。补录旧原件时也要看之后的原话，不能只比对现存信号。
    const later = this.db.prepare(`SELECT m.content,m.sequence FROM messages m
      JOIN evidence_records e ON e.role_id=? AND e.source_kind='message' AND e.source_id=m.message_id
      JOIN experience_references x USING(evidence_id,role_id)
      WHERE m.window_id=? AND m.sequence>? AND (x.story_time IS NULL)=? AND ${source}`)
      .iterate(this.roleId, r.win, r.sequence, Number(r.story === null)) as Iterable<{ content: string; sequence: number }>;
    const superseded = new Set<string>();
    for (const row of later) {
      for (const item of read(row)) superseded.add(item.topicKey);
      if (superseded.has("*") || topics.every(t => superseded.has(t.topicKey))) return;
    }
    for (const { kind, topicKey, clause, closed } of topics) {
      if (superseded.has(topicKey)) continue;
      const window = concernWindow(observed, kind === "event" && r.story === null && !closed ? clause : undefined, this.zone);
      if (!window || window.expires <= current || window.eligible >= window.expires) continue;
      if (this.db.prepare(`SELECT 1 FROM concern_signals WHERE role_id=? AND evidence_id=? AND topic_key=?
        AND source_revision=?`).get(this.roleId, r.id, topicKey, r.revision)) continue;
      this.db.prepare(`UPDATE concern_signals SET status='resolved',revision=revision+1 WHERE role_id=? AND scope_key=?
        AND subject_id='player' AND time_domain=? AND (?='*' OR (kind=? AND topic_key=?))
        AND observed_at<=? AND status IN ('provisional','evaluated','delivered') AND EXISTS (
          SELECT 1 FROM experience_references x JOIN messages m ON m.message_id=x.source_id
          WHERE x.evidence_id=concern_signals.evidence_id AND x.role_id=? AND m.window_id=? AND m.sequence<?)`)
        .run(this.roleId, scope, domain, topicKey, kind, topicKey, r.at, this.roleId, r.win, r.sequence);
      if (closed) continue;
      const id = randomUUID();
      const { eligible, expires, event } = window;
      this.db.prepare(`INSERT INTO concern_signals VALUES (?,?,?,?,?,?,?,'player',?,'provisional',?,?,?,?,?,NULL,1)`)
        .run(id, this.roleId, scope, r.id, r.revision, r.hash, topicKey, kind, r.at, new Date(eligible).toISOString(),
          new Date(expires).toISOString(), event === null ? null : new Date(event).toISOString(), domain);
      this.db.prepare("INSERT INTO experience_derivations VALUES (?,'concern_signal',?)").run(r.id, id);
    }
  }

  // 预排唤醒需要看未来项，实际使用前仍以 valid 核对起止时间和原件修订。
  upcoming(now: string, windowId?: string) {
    return this.db.prepare(pending).all(this.roleId, now, windowId ?? null, windowId ? "direct:" + windowId : null) as ConcernSignal[];
  }

  // 已问过的事仍可能在手机端被回应或叫停。只供投递前复核，不授予再次提问的机会。
  liveConcerns(now: string, windowId: string) {
    return this.db.prepare(`SELECT ${projection} ${live} AND c.scope_key=? AND c.status IN ('provisional','evaluated','delivered')
      ORDER BY c.eligible_at,c.observed_at,c.signal_id`).all(this.roleId, now, "direct:" + windowId) as ConcernSignal[];
  }

  next(now: string, windowId?: string) {
    return this.db.prepare(pending + " LIMIT 1")
      .get(this.roleId, now, windowId ?? null, windowId ? "direct:" + windowId : null) as ConcernSignal | undefined;
  }

  valid(id: string, revision: number, now: string) {
    return this.db.prepare(`SELECT ${projection} ${live} AND c.signal_id=? AND c.revision=?
      AND c.status IN ('provisional','evaluated') AND c.eligible_at<=?`)
      .get(this.roleId, now, id, revision, now) as ConcernSignal | undefined;
  }

  mark(id: string, status: "evaluated" | "delivered" | "revoked") {
    this.db.prepare(`UPDATE concern_signals SET status=? WHERE role_id=? AND signal_id=?
      AND status IN ('provisional','evaluated')`).run(status, this.roleId, id);
  }

  revokeMessage(messageId: string) {
    this.db.prepare(`UPDATE concern_signals SET status='revoked',revision=revision+1 WHERE role_id=? AND status<>'revoked'
      AND evidence_id IN (SELECT evidence_id FROM experience_references WHERE role_id=? AND source_id=?)`)
      .run(this.roleId, this.roleId, messageId);
  }

  expire(now: string) {
    this.db.prepare(`UPDATE concern_signals SET status='expired',revision=revision+1
      WHERE role_id=? AND expires_at<=? AND status IN ('provisional','evaluated')`).run(this.roleId, now);
  }
}
