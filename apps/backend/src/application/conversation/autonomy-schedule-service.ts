import { randomUUID } from "node:crypto";
import { z } from "zod";
import type Database from "better-sqlite3";
import { AutonomyQuietPolicy } from "../../domain/autonomy-quiet-policy.js";
import { directPlayerClauses } from "../../domain/direct-player-clauses.js";
import { AppError } from "../../domain/errors.js";
import { AutonomyScheduleStore, delegated, reminderDecision, reminderSubject, scheduleTopic, type Schedule } from "../../storage/conversation/autonomy-schedule-store.js";
import { sha256 } from "../../storage/memory/evidence.js";

export type ScheduleCommand = {
  operation: "create" | "update" | "cancel" | "list"; executionId: string; stepKey: string;
  scheduleId?: string; expectedRevision?: number; wakeAt?: string; intent?: string;
};
type Payload = { id: string; intent: string; dueAt: string; messageId?: string; hash?: string };
type Original = { messageId: string; content: string };
const protectedError = () => new AppError(409, "AUTONOMY_SCHEDULE_PROTECTED", "只能管理自己的独立计划，变更委托需要本轮明确的本人原话");
const limitError = () => new AppError(409, "AUTONOMY_SCHEDULE_LIMIT", "独立安排应提前 15 分钟，限未来 30 天、每次 2 条、共 8 条");

function authorizes(text: string, op: string, topic: string) {
  const { speech, clauses } = directPlayerClauses(text);
  // 明确重新委托可以取代较早的取消，后续的否定或有条件反悔仍具有否决权。
  if (op === "create") {
    const latest = clauses.reverse().find(clause => reminderDecision(clause, topic) === "create");
    if (!latest || reminderDecision(text, topic) !== "create") return false;
    return !/不要|不用|取消|无需|不必|别再?(?:帮我|给我)?(?:提醒|叫我|通知我|设|定)/u.test(speech.slice(speech.lastIndexOf(latest)));
  }
  if (/(?:不要|不用|别|无需|不必)再?(?:取消|改|删掉|挪到|推迟|提前)/u.test(speech)) return false;
  // “别再提醒我”可以取消已有委托，不能据此创建或改期。
  if (op !== "cancel" && /(?:别|不要|不用|无需|不必)再?(?:帮我|给我)?(?:提醒|叫我|通知我|设|定)/u.test(speech)) return false;
  const explicit = op === "cancel" ? /取消|不用再?提醒|别再?提醒|删掉|不要再?提醒/u : /改到|改成|挪到|推迟|提前|改一下|修改/u;
  // 只能用原话中实际出现的事项授权，不能靠一个公共词顺带给另一事项提权。
  const subject = reminderSubject(topic);
  return subject.length >= 2 && clauses.some(clause => explicit.test(clause) && scheduleTopic(clause).includes(subject));
}

/** 每次调度与投递都重读委托原件，改稿、撤回或无关句中的时刻不能授权夜间联系。 */
export function schedulePermitsContact(db: Database.Database, now: string, zone?: string, schedule?: Schedule) {
  const policy = new AutonomyQuietPolicy(zone);
  if (!policy.quiet(now) || schedule?.origin !== "direct_user") return policy.permits(now, schedule);
  const original = db.prepare(`SELECT m.content,m.created_at createdAt FROM autonomy_schedules s
    JOIN experience_references x ON x.role_id=s.role_id AND x.source_id=s.source_message_id
      AND x.source_revision=s.source_revision AND x.content_hash=s.source_hash
    JOIN messages m ON m.message_id=x.source_id
    WHERE s.schedule_id=? AND s.revision=? AND s.origin='direct_user' AND s.due_at=? AND x.scope_kind='direct'
      AND x.status='completed' AND x.actor_id='player' AND m.deleted_at IS NULL AND m.sender='user'`)
    .get(schedule.scheduleId, schedule.revision, schedule.dueAt) as { content: string; createdAt: string } | undefined;
  if (!original || sha256(original.content) !== schedule.sourceHash) return false;
  const clause = directPlayerClauses(original.content).clauses.reverse().find(line =>
    authorizes(line, "create", schedule.topicKey) || authorizes(line, "update", schedule.topicKey));
  return policy.permits(now, schedule, clause, original.createdAt);
}

export class AutonomyScheduleService {
  readonly store: AutonomyScheduleStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string, zone?: string) {
    this.store = new AutonomyScheduleStore(db, roleId, zone);
  }

  projection(now: string, mode: "autonomy" | "direct" | "room", query: string, wakeId?: string | null) {
    if (mode === "room" || mode === "direct" && !/日程|安排|有空|什么时候|几点|约(?:个|好|在|时间)|提醒|计划|空闲|哪天/u.test(query)) return [];
    const solo = mode === "autonomy";
    const items = this.store.list(solo ? 5 : 8, solo ? new Date(Date.parse(now) + 7 * 86_400_000).toISOString() : undefined);
    if (solo && wakeId && !items.some(s => s.activeWakeId === wakeId)) {
      const id = this.db.prepare("SELECT schedule_id FROM autonomy_schedules WHERE role_id=? AND active_wake_id=?")
        .pluck().get(this.roleId, wakeId) as string | undefined;
      if (id) { items.splice(4, 1, this.store.get(id)!); items.sort((a, b) => a.dueAt.localeCompare(b.dueAt)); }
    }
    return items.map(s => ({
      scheduleId: s.scheduleId, revision: s.revision, dueAt: s.dueAt, intent: s.intent.slice(0, 240),
      current: s.activeWakeId === wakeId, delegated: delegated(s.origin), status: s.status
    }));
  }

  private guard(c: ScheduleCommand, p: Payload, now: string) {
    const advance = Date.parse(p.dueAt) - Date.parse(now);
    if (advance < 900_000 || advance > 30 * 86_400_000) throw limitError();
    const count = (sql: string, ...args: unknown[]) => Number(this.db.prepare(sql).pluck().get(...args));
    if (c.operation === "create" && (count(`SELECT count(*) FROM autonomy_schedules WHERE role_id=?
        AND origin IN ('independent','legacy_independent') AND status='pending'`, this.roleId) >= 8 ||
      count(`SELECT count(*) FROM autonomy_schedule_commands WHERE role_id=? AND execution_id=?
        AND operation='create' AND status='applied' AND json_extract(payload_json,'$.messageId') IS NULL`, this.roleId, c.executionId) >= 2))
      throw limitError();
    if (this.db.prepare(`SELECT 1 FROM autonomy_schedules WHERE role_id=? AND topic_key=? AND schedule_id<>?
      AND status IN ('pending','executing') AND abs(unixepoch(due_at)-unixepoch(?))<=1800`)
      .get(this.roleId, scheduleTopic(p.intent), p.id, p.dueAt))
      throw new AppError(409, "AUTONOMY_SCHEDULE_DUPLICATE", "半小时内已有同主题安排");
  }

  command(c: ScheduleCommand, now: string) {
    return this.db.transaction(() => {
      const prior = this.db.prepare(`SELECT result_json FROM autonomy_schedule_commands WHERE role_id=? AND execution_id=? AND step_key=?`)
        .pluck().get(this.roleId, c.executionId, c.stepKey) as string | undefined;
      if (prior) return JSON.parse(prior) as Record<string, unknown>;
      if (!this.db.prepare("SELECT 1 FROM executions WHERE role_id=? AND execution_id=? AND status='running' AND room_id IS NULL")
        .get(this.roleId, c.executionId)) throw protectedError();
      if (c.operation === "list") {
        const result = { items: this.projection(now, "direct", "日程") };
        this.db.prepare("INSERT INTO autonomy_schedule_commands VALUES (?,?,?,?,?,NULL,NULL,'{}','applied',?,?)")
          .run(randomUUID(), this.roleId, c.operation, c.executionId, c.stepKey, JSON.stringify(result), now);
        return result;
      }
      if (c.operation !== "cancel" && this.db.prepare(`SELECT 1 FROM executions x JOIN windows w USING(window_id)
        LEFT JOIN window_scene_states s ON s.window_id=w.window_id
        WHERE x.execution_id=? AND x.role_id=? AND w.source<>'nowadays-autonomy'
          AND coalesce(json_extract(s.state_json,'$.timeAndScene.clockMode'),w.dialogue_mode)='story'`)
        .get(c.executionId,this.roleId)) throw new AppError(409,"STORY_CLOCK_SCHEDULE","剧情约定只在剧情中接续");
      const previous = c.operation === "create" ? undefined : this.store.mutable(c.scheduleId ?? "", c.expectedRevision ?? -1);
      const intent = (c.intent ?? previous?.intent ?? "").trim();
      if (!intent || intent.length > 2000) throw new AppError(400, "INVALID_TOOL_ARGUMENTS", "需要清楚的日程目标");
      const at = c.wakeAt ?? previous?.dueAt ?? "";
      if (c.operation !== "cancel" && (!z.iso.datetime({ offset: true }).safeParse(at).success || !Number.isFinite(Date.parse(at)) || Date.parse(at) <= Date.parse(now)))
        throw new AppError(400, "AUTONOMY_SCHEDULE_TIME_AMBIGUOUS", "请指定带时区的未来时间");
      const originals = this.db.prepare(`SELECT m.message_id messageId,m.content FROM messages m JOIN executions x
        ON x.execution_id=m.claimed_by_execution_id AND x.window_id=m.window_id JOIN windows w ON w.window_id=m.window_id
        WHERE x.role_id=? AND x.execution_id=? AND x.status='running' AND x.trigger_type='user_message'
        AND m.sender='user' AND m.source_platform='nowadays' AND m.deleted_at IS NULL AND m.submission_id IS NOT NULL
        AND w.source<>'nowadays-autonomy' ORDER BY m.sequence DESC`).all(this.roleId, c.executionId) as Original[];
      const topic = previous?.topicKey ?? scheduleTopic(intent);
      const decision = originals.map(o => reminderDecision(o.content, topic)).find(Boolean);
      // 已取消的委托不能回落成独立日程，尤其是到期时间超过 15 分钟时。
      if (c.operation === "create" && decision === "cancel") throw protectedError();
      const original = (!previous || delegated(previous.origin)) &&
        originals.find(o => authorizes(o.content, c.operation, topic));
      if (previous && delegated(previous.origin) && !original) throw protectedError();
      if (original && previous && c.intent && scheduleTopic(c.intent) !== previous.topicKey &&
        !authorizes(original.content, c.operation, scheduleTopic(c.intent))) throw protectedError();
      const p: Payload = {
        id: previous?.scheduleId ?? randomUUID(), intent, dueAt: new Date(at).toISOString(),
        ...(original && { messageId: original.messageId, hash: sha256(original.content) })
      };
      if (original && c.operation === "create") {
        // 工具步骤号只能消除回放，业务幂等还要核对原件、主题和到期时间。
        const saved = this.store.existingDelegation(original.messageId, p.hash!, intent, p.dueAt);
        if (saved) return saved;
        const queued = this.db.prepare(`SELECT payload_json AS payload,result_json AS result
          FROM autonomy_schedule_commands WHERE role_id=? AND execution_id=? AND operation='create'
          AND status='awaiting_commit' AND json_extract(payload_json,'$.messageId')=?
          AND json_extract(payload_json,'$.hash')=? AND abs(unixepoch(json_extract(payload_json,'$.dueAt'))-unixepoch(?))<=1800`)
          .all(this.roleId, c.executionId, original.messageId, p.hash, p.dueAt) as { payload: string; result: string }[];
        const match = queued.find(row => scheduleTopic((JSON.parse(row.payload) as Payload).intent) === topic);
        if (match) return JSON.parse(match.result) as Record<string, unknown>;
      }
      if (!original && c.operation !== "cancel") this.guard(c, p, now);
      // 用户委托只预记命令。此时还没有可投递的日程或物理唤醒。
      const result = original ? { scheduleId: p.id, status: "awaiting_commit", scheduledAt: p.dueAt } :
        this.apply(c, p, now, previous);
      this.db.prepare(`INSERT INTO autonomy_schedule_commands VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(randomUUID(), this.roleId, c.operation, c.executionId, c.stepKey, p.id, c.expectedRevision ?? null,
          JSON.stringify(p), original ? "awaiting_commit" : "applied", JSON.stringify(result), now);
      return result;
    }).immediate();
  }

  private apply(c: ScheduleCommand, p: Payload, now: string, previous?: Schedule) {
    if (c.operation === "cancel") return this.store.cancel(previous!, now, "USER_CANCELLED");
    return this.store.create({
      id: p.id, origin: "independent", executionId: c.executionId,
      intent: p.intent, dueAt: p.dueAt, now, ...(previous && { previous })
    });
  }

}
