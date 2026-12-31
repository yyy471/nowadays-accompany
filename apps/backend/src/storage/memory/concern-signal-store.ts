import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { concernTopics } from "../../domain/concern-signal.js";
import { localDateFromIso } from "./evidence.js";
import { localDateHourMs } from "../../domain/autonomy-clock.js";

function eventTime(text: string, at: string, zone?: string) {
  const local = localDateFromIso(at, zone);
  const weekday = /下周([一二三四五六日天])/u.exec(text)?.[1];
  const days = weekday ? 7 - (new Date(local + "T00:00Z").getUTCDay() + 6) % 7 + "一二三四五六日".indexOf(weekday.replace("天", "日"))
    : /后天/u.test(text) ? 2 : /明天|明早|明晚|明日/u.test(text) ? 1 : 0;
  const clock = /(\d{1,2})(?:点|:|：)(\d{1,2})?/u.exec(text);
  let hour = clock ? Number(clock[1]) : /下午/u.test(text) ? 15 : /晚/u.test(text) ? 19 : 9;
  if (hour < 12 && /下午|晚上/u.test(text)) hour += 12;
  if (hour > 23 || Number(clock?.[2] ?? 0) > 59) return null;
  return localDateHourMs(local, days * 24 + hour, zone) + Number(clock?.[2] ?? 0) * 60_000;
}

import type { ConcernSignal } from "../../domain/concern-signal.js";

const projection = `c.signal_id AS signalId,c.scope_key AS scopeKey,c.evidence_id AS evidenceId,c.revision,c.topic_key AS topicKey,
  c.kind,c.observed_at AS observedAt,c.eligible_at AS eligibleAt,c.expires_at AS expiresAt,c.event_at AS eventAt,c.time_domain AS timeDomain,c.status`;
const live = `FROM concern_signals c JOIN experience_references x USING(evidence_id,role_id)
  JOIN messages m ON m.message_id=x.source_id
  WHERE c.role_id=? AND x.status='completed' AND x.scope_kind='direct' AND x.actor_id='player'
    AND x.source_revision=c.source_revision AND x.content_hash=c.source_hash AND m.deleted_at IS NULL
    AND m.processed_by_execution_id IS NOT NULL AND c.expires_at>? AND c.time_domain='real_utc'`;

export class ConcernSignalStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string, private readonly zone?: string) { }
  capture(messageId: string, now: string) {
    const r = this.db.prepare(`SELECT m.content,m.window_id win,x.evidence_id id,x.source_revision revision,x.content_hash hash,
      x.story_time story,m.created_at at FROM messages m JOIN experience_references x ON m.message_id=x.source_id
      WHERE x.role_id=? AND x.scope_kind='direct' AND x.actor_id='player' AND x.status='completed'
        AND m.sender='user' AND m.message_id=? AND m.deleted_at IS NULL AND m.processed_by_execution_id IS NOT NULL
        AND m.source_platform='nowadays' AND m.submission_id IS NOT NULL`).get(this.roleId, messageId) as
      { content: string; win: string; id: string; revision: number; hash: string; story: string | null; at: string } | undefined;
    if (!r) return;
    const scope = "direct:" + r.win, domain = r.story !== null ? "story" : "real_utc";
    for (const item of concernTopics(r.content)) {
      const { kind, topicKey, clause } = item;
      const observed = Date.parse(r.at);
      const event = kind === "event" && r.story===null ? eventTime(clause, r.at, this.zone) : null;
      const eligible = event === null ? observed + 45 * 60_000 : Math.max(observed + 30 * 60_000, event - 90 * 60_000);
      const expires = event === null ? observed + 24 * 3_600_000 : event + 6 * 3_600_000;
      if (this.db.prepare(`SELECT 1 FROM concern_signals WHERE role_id=? AND evidence_id=? AND topic_key=?
        AND status<>'revoked'`).get(this.roleId, r.id, topicKey)) continue;
      this.db.prepare(`UPDATE concern_signals SET status='resolved',revision=revision+1 WHERE role_id=? AND scope_key=?
        AND subject_id='player' AND time_domain=? AND (?='*' OR (kind=? AND topic_key=?))
        AND status IN ('provisional','evaluated')`).run(this.roleId, scope, domain, topicKey, kind, topicKey);
      if (item.closed || expires <= Date.parse(now)) continue;
      const id = randomUUID();
      this.db.prepare(`INSERT INTO concern_signals VALUES (?,?,?,?,?,?,?,'player',?,'provisional',?,?,?,?,?,NULL,1)`)
        .run(id, this.roleId, scope, r.id, r.revision, r.hash, topicKey, kind, r.at, new Date(eligible).toISOString(),
          new Date(expires).toISOString(), event === null ? null : new Date(event).toISOString(), domain);
      this.db.prepare("INSERT INTO experience_derivations VALUES (?,'concern_signal',?)").run(r.id, id);
    }
  }


  next(now: string, windowId?: string) {
    return this.db.prepare(`SELECT ${projection} ${live} AND c.status='provisional'
      AND (? IS NULL OR c.scope_key=?) ORDER BY c.eligible_at,c.observed_at,c.signal_id LIMIT 1`)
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
