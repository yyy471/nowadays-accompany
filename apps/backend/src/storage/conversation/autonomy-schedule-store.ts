import { directPlayerClauses } from "../../domain/direct-player-clauses.js";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";

export type ScheduleOrigin = "independent" | "legacy_independent" | "desktop_user" | "direct_user";
export interface Schedule {
  scheduleId: string; revision: number; origin: ScheduleOrigin; intent: string; topicKey: string;
  dueAt: string; status: string; activeWakeId: string; expiresAt: string | null; updatedAt: string;
  sourceMessageId: string | null; sourceRevision: number | null; sourceHash: string | null;
}
export type ScheduleProof = { messageId: string; revision: number; hash: string; evidenceId: string };
const columns = `schedule_id AS scheduleId,revision,origin,intent,topic_key AS topicKey,due_at AS dueAt,status,
  active_wake_id AS activeWakeId,expires_at AS expiresAt,updated_at AS updatedAt,
  source_message_id AS sourceMessageId,source_revision AS sourceRevision,source_hash AS sourceHash`;
export function delegated(origin: ScheduleOrigin) { return origin === "desktop_user" || origin === "direct_user"; }
// 时间已由 due_at 核对。只剥离开头连续的时间和委托用语，保留事项本身的数量。
const reminderPrefix = /^(?:半小时后|一刻钟后|[零〇一二两三四五六七八九十百\d]+(?:分钟|小时|天|周)后|今天|明天|后天|今晚|明早|明晚|早上|上午|下午|晚上|中午|[零〇一二两三四五六七八九十\d]+点(?:[零〇一二两三四五六七八九十\d]+分|半)?|请|记得|提醒我?|帮我|到时(?:候)?|一下)+/u;
export function scheduleTopic(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "")
    .replace(reminderPrefix, "").replace(/提醒$/u, "").slice(0, 100);
}

export function reminderSubject(topic: string) {
  return topic.replace(/(?:下午|上午|今晚|晚上|早上|中午|通知我|叫我|帮我|记得|用户|到时|提醒|\d+(?:点|时|分|分钟|小时))/gu, "");
}

// 只读本人的有效分句，按最近一次明确表态决定。无主题的改口只约束本批，不取消其他日程。
export function reminderDecision(text: string, topic: string) {
  const subject = reminderSubject(topic);
  const { clauses } = directPlayerClauses(text);
  for (const clause of clauses.reverse()) {
    if (/[？?]|(?:不要|别|不用|不必|无需)再?取消/u.test(clause)) continue;
    const related = subject.length >= 2 && scheduleTopic(clause).includes(subject);
    if (/^(?:算了|还是|那就|刚才的?|这个|这条|那个|提醒)*(?:不用了|不用提醒了|不要了|不需要了)$/u.test(clause)) return "cancel";
    const cancel = /取消|撤销|作废|删掉|(?:别|不要|不用|无需|不必)再?(?:帮我|给我)?(?:设|定)?(?:提醒|叫我|通知我)/u;
    if (cancel.test(clause) && (related ||
        /^(?:算了|还是|那就|先|请|刚才的?|这个|这条|所有|全部|把这个)*(?:取消|撤销|删掉|别|不要|不用|无需|不必)再?(?:帮我|给我)?(?:设|定)?(?:(?:刚才|之前|上一个|前面)的?)?(?:这个|这条|那个|那条)?(?:提醒|叫我|通知我)?(?:我|吧|了|啦|啊)*$/u.test(clause))) return "cancel";
    if (related && /提醒我|叫我|通知我|帮我(?:设|定|记个)|给我(?:设|定)|别忘了提醒/u.test(clause)) return "create";
  }
}

export class AutonomyScheduleStore {
  constructor(readonly db: Database.Database, readonly roleId: string, private readonly zone?: string) { }

  get(id: string) {
    return this.db.prepare(`SELECT ${columns} FROM autonomy_schedules WHERE role_id=? AND schedule_id=?`)
      .get(this.roleId, id) as Schedule | undefined;
  }

  list(limit = 8, until?: string) {
    return this.db.prepare(`SELECT ${columns} FROM autonomy_schedules WHERE role_id=?
      AND status IN ('pending','executing','paused','candidate_pending') AND (? IS NULL OR due_at<=?)
      ORDER BY due_at,schedule_id LIMIT ?`).all(this.roleId, until ?? null, until ?? null, Math.min(limit, 8)) as Schedule[];
  }

  existingDelegation(messageId: string, hash: string, intent: string, dueAt: string) {
    return this.db.prepare(`SELECT schedule_id AS scheduleId,revision,active_wake_id AS wakeId,due_at AS scheduledAt,status
      FROM autonomy_schedules WHERE role_id=? AND source_message_id=? AND source_hash=? AND topic_key=?
      AND origin='direct_user' AND abs(unixepoch(due_at)-unixepoch(?))<=1800
      ORDER BY created_at LIMIT 1`).get(this.roleId, messageId, hash, scheduleTopic(intent), dueAt) as
      { scheduleId: string; revision: number; wakeId: string; scheduledAt: string; status: string } | undefined;
  }

  mutable(id: string, revision: number) {
    const s = this.get(id);
    if (!s || s.revision !== revision) throw new AppError(409, "AUTONOMY_SCHEDULE_REVISION_CONFLICT", "日程版本已变化，请重新查看");
    if (s.status !== "pending" || !this.db.prepare(`SELECT 1 FROM autonomy_wakes WHERE role_id=? AND wake_id=?
      AND status='pending' AND task_id IS NULL AND kind='scheduled' AND claimed_at IS NULL AND schedule_revision=?`)
      .get(this.roleId, s.activeWakeId, revision))
      throw new AppError(409, "AUTONOMY_SCHEDULE_PROTECTED", "日程已被领取或受保护");
    return s;
  }

  create(input: {
    id: string; origin: ScheduleOrigin; intent: string; dueAt: string; executionId: string | null; now: string;
    proof?: ScheduleProof; previous?: Schedule; wakeId?: string
  }) {
    const { id, origin, intent, dueAt, executionId, now, proof, previous } = input;
    if (proof && !previous && origin === "direct_user") {
      const saved = this.existingDelegation(proof.messageId, proof.hash, intent, dueAt);
      if (saved) return saved;
    }
    const revision = (previous?.revision ?? 0) + 1;
    const wakeId = input.wakeId ?? (delegated(origin) ? "user-reminder:" : "") + randomUUID();
    const expiresAt = delegated(origin) ? new Date(Date.parse(dueAt) + 86_400_000).toISOString() : null;
    if (previous) this.cancel(previous, now, "SCHEDULE_REVISED");
    this.db.prepare(`INSERT INTO autonomy_schedules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)
      ON CONFLICT(schedule_id) DO UPDATE SET origin=excluded.origin,intent=excluded.intent,topic_key=excluded.topic_key,
        due_at=excluded.due_at,source_execution_id=excluded.source_execution_id,source_message_id=excluded.source_message_id,
        source_revision=excluded.source_revision,source_hash=excluded.source_hash,status='pending',revision=excluded.revision,
        active_wake_id=excluded.active_wake_id,expires_at=excluded.expires_at,updated_at=excluded.updated_at
      WHERE autonomy_schedules.role_id=excluded.role_id AND autonomy_schedules.status='cancelled'`)
      .run(id, this.roleId, origin, intent, scheduleTopic(intent), dueAt, this.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        executionId, proof?.messageId ?? null, proof?.revision ?? null, proof?.hash ?? null, "respect", revision, wakeId, expiresAt, now, now);
    this.insertWake(id, revision, wakeId, dueAt, intent, executionId, 1, now);
    if (proof) this.db.prepare("INSERT OR IGNORE INTO experience_derivations VALUES (?,'schedule',?)").run(proof.evidenceId, id);
    if (delegated(origin)) this.db.prepare(`INSERT INTO reminder_deliveries
      (schedule_id,schedule_revision,role_id,status,due_at,attempt_count,updated_at) VALUES (?,?,?,'pending',?,0,?)`)
      .run(id, revision, this.roleId, dueAt, now);
    return { scheduleId: id, revision, wakeId, scheduledAt: dueAt, status: "pending" };
  }

  insertWake(id: string, rev: number, wakeId: string, at: string, intent: string, executionId: string | null, attempt: number, now: string) {
    this.db.prepare(`INSERT INTO autonomy_wakes(wake_id,role_id,kind,scheduled_at,intent,status,source_execution_id,
      schedule_id,schedule_revision,attempt_no,created_at,updated_at) VALUES (?,?,'scheduled',?,?,'pending',?,?,?,?,?,?)`)
      .run(wakeId, this.roleId, at, intent, executionId, id, rev, attempt, now, now);
  }

  cancel(s: Schedule, now: string, reason: string) {
    this.db.prepare(`UPDATE autonomy_wakes SET status='cancelled',completed_at=?,updated_at=?
      WHERE role_id=? AND schedule_id=? AND schedule_revision=? AND status='pending'`).run(now, now, this.roleId, s.scheduleId, s.revision);
    this.db.prepare(`UPDATE autonomy_schedules SET status='cancelled',updated_at=? WHERE role_id=? AND schedule_id=? AND revision=?
      AND status IN ('executing','pending','paused','candidate_pending')`).run(now, this.roleId, s.scheduleId, s.revision);
    this.db.prepare(`UPDATE reminder_deliveries SET status='cancelled',terminal_reason=?,updated_at=?
      WHERE role_id=? AND schedule_id=? AND schedule_revision=? AND message_id IS NULL AND status NOT IN ('closed','expired')`)
      .run(reason, now, this.roleId, s.scheduleId, s.revision);
    this.db.prepare(`UPDATE proactive_share_candidates SET status='cancelled',resolved_reason=?,updated_at=?
      WHERE role_id=? AND schedule_id=? AND schedule_revision=? AND status='pending'`).run(reason, now, this.roleId, s.scheduleId, s.revision);
    return { scheduleId: s.scheduleId, revision: s.revision, status: "cancelled" };
  }

  activate(executionId: string, now: string) {
    const rows = this.db.prepare(`SELECT command_id AS commandId,operation,step_key AS stepKey,execution_id AS executionId,
      expected_revision AS expectedRevision,payload_json AS payload FROM autonomy_schedule_commands
      WHERE role_id=? AND execution_id=? AND status='awaiting_commit' ORDER BY rowid`).all(this.roleId, executionId) as
      { operation: string; executionId: string; expectedRevision: number | null; commandId: string; payload: string }[];
    for (const c of rows) {
      const p = JSON.parse(c.payload) as { id: string; messageId: string; hash: string; intent: string; dueAt: string };
      const proof = this.db.prepare(`SELECT x.evidence_id evidenceId,x.source_id messageId,x.source_revision revision,x.content_hash hash
        FROM experience_references x JOIN messages m ON m.message_id=x.source_id
        WHERE x.role_id=? AND x.scope_kind='direct' AND x.actor_id='player' AND x.status='completed'
          AND m.processed_by_execution_id=? AND m.deleted_at IS NULL AND m.message_id=? AND x.content_hash=?`)
        .get(this.roleId, executionId, p.messageId, p.hash) as ScheduleProof | undefined;
      const previous = c.operation === "create" ? undefined : this.get(p.id);
      const later = c.operation === "create" ? this.db.prepare(`SELECT content FROM messages WHERE
        processed_by_execution_id=? AND deleted_at IS NULL AND sender='user' AND source_platform='nowadays'
        AND sequence >= (SELECT sequence FROM messages WHERE message_id=?) ORDER BY sequence DESC`)
        .pluck().all(executionId, p.messageId) as string[] : [];
      const cancelled = later.map(text => reminderDecision(text, scheduleTopic(p.intent))).find(Boolean) === "cancel";
      const valid = proof && !cancelled && (c.operation === "create" || previous?.revision === c.expectedRevision && previous?.status === "pending");
      const result = valid ? c.operation === "cancel" ? this.cancel(previous!, now, "USER_CANCELLED") :
        this.create({ id: p.id, origin: "direct_user", executionId: c.executionId, intent: p.intent, dueAt: p.dueAt, now, proof, ...(previous && { previous }) }) : { status: "revoked" };
      this.db.prepare("UPDATE autonomy_schedule_commands SET status=?,result_json=? WHERE command_id=?")
        .run(valid ? "applied" : "revoked", JSON.stringify(result), c.commandId);
    }
  }
}
