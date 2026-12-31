import { planIdle, rhythmJitter } from "../../storage/conversation/autonomy-rhythm.js";
import { ThreadFeedbackService } from "../memory/thread-feedback-service.js";
import { AutonomyQuietPolicy } from "../../domain/autonomy-quiet-policy.js";
import { roomReflectionProjection } from "../memory/room-reflection-projection.js";
import { addDaysToIsoDate,localDateAndHourFromMs,localDateHourMs } from "../../domain/autonomy-clock.js";
export {localDateAndHourFromMs,localDateHourMs} from "../../domain/autonomy-clock.js";
import { ConcernSignalStore } from "../../storage/memory/concern-signal-store.js";
import type { ConcernSignal } from "../../domain/concern-signal.js";
import { AutonomyArbitrationStore } from "../../storage/conversation/autonomy-arbitration-store.js";
import { adjacentTopicAnchors } from "../../domain/memory-query-tokens.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { boundedDialogueExcerpt, projectDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/mobile-history.js";
import { LIVE_MESSAGE_SQL } from "../../storage/memory/experience-reference-store.js";
import { directAudience } from "../../domain/experience-visibility.js";
import { ExperienceResolver } from "../memory/experience-resolver.js";
import type { ReflectionOpportunity, ReflectionOpportunityKind } from "../../domain/reflection-opportunity.js";
import { ReflectionOpportunityStore } from "../../storage/conversation/reflection-opportunity-store.js";
import type Database from "better-sqlite3";
import { AutonomyStore } from "../../storage/conversation/autonomy-store.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { RoleAccess } from "../role/role-access.js";
import type { RoleActivityGate } from "../../domain/role-activity.js";
import { MESSAGE_CHANNEL_LABELS } from "../../domain/model.js";
import type { ModelBindingResolver } from "../resources/model-binding-resolver.js";
import type { InputStateRegistry } from "./input-state.js";

export const DEFAULT_REFLECTION_IDLE_BASE_MS = 3 * 3_600_000;
export const DEFAULT_REFLECTION_IDLE_JITTER_MAX_MS = 2 * 3_600_000;
export const DEFAULT_REFLECTION_POST_MEMORY_SILENCE_MS = 600_000;
export const DEFAULT_REFLECTION_EVENING_START_HOUR = 21;
export const DEFAULT_REFLECTION_EVENING_END_HOUR = 23;
export const DEFAULT_REFLECTION_EVENING_JITTER_MAX_MS = 15 * 60_000;
export const DEFAULT_REFLECTION_QUIET_START_HOUR = 0;
export const DEFAULT_REFLECTION_QUIET_END_HOUR = 7;
export const DEFAULT_REFLECTION_STARTUP_DELAY_BASE_MS = 15_000;
export const DEFAULT_REFLECTION_STARTUP_JITTER_MAX_MS = 105_000;

export const REFLECTION_IDLE_WAKE_PREFIX = "reflection:idle:";
const CONCERN_WAKE_PREFIX = REFLECTION_IDLE_WAKE_PREFIX + "concern:";
export const REFLECTION_MEMORY_WAKE_PREFIX = "reflection:memory:";
export const REFLECTION_EVENING_WAKE_PREFIX = "reflection:evening:";

/** 重试会追加物理派工序号，仍对应原先那一条牵挂。 */
export function concernWakeSignalId(wakeId: string): string | undefined {
  if (!wakeId.startsWith(CONCERN_WAKE_PREFIX)) return;
  return wakeId.slice(CONCERN_WAKE_PREFIX.length).replace(/:retry:\d+$/u, "") || undefined;
}

export interface AutonomyReflectionOptions {
  enabled?: boolean;
  directChatCooldownMs?: number;
  idleBaseMs?: number;
  idleJitterMaxMs?: number;
  postMemorySilenceMs?: number;
  eveningStartHour?: number;
  eveningEndHour?: number;
  eveningJitterMaxMs?: number;
  quietStartHour?: number;
  quietEndHour?: number;
  startupDelayBaseMs?: number;
  startupJitterMaxMs?: number;
}

export type ReflectionWakeKind = ReflectionOpportunityKind;

export interface DueReflectionWake {
  wakeId: string;
  intent: string;
  kind: ReflectionWakeKind;
  taskId: null;
  claimed(): void;
}

export interface ReflectionCandidate {
  dueKey: string;
  wakeAtMs: number;
  due: DueReflectionWake;
}

export interface AutonomyReflectionDeps {
  appStore: AppStore;
  roleAccess: RoleAccess;
  answeredConcerns?: (roleId: string, signals: readonly ConcernSignal[]) => Set<string>;
  bindings: ModelBindingResolver;
  activity: RoleActivityGate | null;
  inputStates: InputStateRegistry;
  isResourceUnderMaintenance: ((resourceId: string) => boolean) | null;
  timeZone: string | undefined;
  now: () => Date;
  options?: AutonomyReflectionOptions;
}

/**
 * DL-224 / DL-225：统一计算并维护角色的被动自主反思触发（空闲防断链、记忆整理后、晚间 21:00–23:00 日终回顾）。
 * 机会独立于预约。只在领取事务中创建唤醒和活动，空闲与整理后反思仍避开预约。
 */
export class AutonomyReflectionCoordinator {
  private readonly enabled: boolean;
  private readonly idleBaseMs: number;
  readonly directChatCooldownMs: number;
  private readonly idleJitterMaxMs: number;
  private readonly postMemorySilenceMs: number;
  private readonly eveningStartHour: number;
  private readonly eveningEndHour: number;
  private readonly eveningJitterMaxMs: number;
  private readonly quietStartHour: number;
  private readonly quietEndHour: number;
  private readonly startupDelayBaseMs: number;
  private readonly startupJitterMaxMs: number;
  private readonly bootedAtMs: number;
  private readonly lastDirectTouchMs = new Map<string, number>();
  private readonly lastReflectionAtMs = new Map<string, number>();
  private closed = false;

  constructor(private readonly deps: AutonomyReflectionDeps) {
    const opts = deps.options ?? {};
    this.enabled = opts.enabled ?? true;
    this.directChatCooldownMs = Math.max(0, opts.directChatCooldownMs ?? 20_000);
    this.idleBaseMs = Math.max(
      0,
      opts.idleBaseMs ?? DEFAULT_REFLECTION_IDLE_BASE_MS,
    );
    this.idleJitterMaxMs = Math.max(
      0,
      opts.idleJitterMaxMs ?? DEFAULT_REFLECTION_IDLE_JITTER_MAX_MS,
    );
    this.postMemorySilenceMs = Math.max(
      0,
      opts.postMemorySilenceMs ?? DEFAULT_REFLECTION_POST_MEMORY_SILENCE_MS,
    );
    this.eveningStartHour = clampHour(
      opts.eveningStartHour ?? DEFAULT_REFLECTION_EVENING_START_HOUR,
    );
    this.eveningEndHour = Math.max(
      this.eveningStartHour + 1,
      Math.min(24, Math.trunc(opts.eveningEndHour ?? DEFAULT_REFLECTION_EVENING_END_HOUR)),
    );
    this.eveningJitterMaxMs = Math.max(
      0,
      opts.eveningJitterMaxMs ?? DEFAULT_REFLECTION_EVENING_JITTER_MAX_MS,
    );
    this.quietStartHour = clampHour(
      opts.quietStartHour ?? DEFAULT_REFLECTION_QUIET_START_HOUR,
    );
    this.quietEndHour = clampHour(
      opts.quietEndHour ?? DEFAULT_REFLECTION_QUIET_END_HOUR,
    );
    this.startupDelayBaseMs = Math.max(
      0,
      opts.startupDelayBaseMs ?? DEFAULT_REFLECTION_STARTUP_DELAY_BASE_MS,
    );
    this.startupJitterMaxMs = Math.max(
      0,
      opts.startupJitterMaxMs ?? DEFAULT_REFLECTION_STARTUP_JITTER_MAX_MS,
    );
    this.bootedAtMs = deps.now().getTime();
  }

  firstActivationDelayMs(roleId: string) {
    return this.startupDelayBaseMs + rhythmJitter([roleId, "first-activation"], this.startupJitterMaxMs);
  }

  noteDirectChatActivity(roleId: string): void {
    if (!this.enabled || this.closed) {
      return;
    }
    const nowMs = this.deps.now().getTime();
    const prev = this.lastDirectTouchMs.get(roleId) ?? 0;
    this.lastDirectTouchMs.set(roleId, Math.max(prev, nowMs));
  }

  notifyMemoryFormed(roleId: string, input: { immediate: boolean; formationKey?:string; sourceIds?:string[] }): void {
    if (!this.enabled || this.closed) {
      return;
    }
    try {
      this.deps.roleAccess.withStore(roleId, storage =>
        new AutonomyStore(storage.business.db, roleId, this.deps.timeZone)
          .markMemoryReflection(this.deps.now().toISOString(), input.immediate,input.formationKey,input.sourceIds));
    } catch (error) {
      logReflectionFailure("REFLECTION_MARK_FAILED", roleId, error);
    }
  }

  clearRole(roleId: string): void {
    this.lastDirectTouchMs.delete(roleId);
    this.lastReflectionAtMs.delete(roleId);
  }

  close(): void {
    this.closed = true;
    this.lastDirectTouchMs.clear();
    this.lastReflectionAtMs.clear();
  }

  dueReflection(roleId: string): DueReflectionWake | null {
    const candidate = this.nextCandidate(roleId);
    if (candidate === null) {
      return null;
    }
    if (this.hasActiveTyping(roleId)) {
      return null;
    }
    return candidate.wakeAtMs <= this.deps.now().getTime() ? candidate.due : null;
  }

  nextCandidate(roleId: string): ReflectionCandidate | null {
    if (!this.enabled || this.closed) {
      return null;
    }
    try {
      return this.readCandidate(roleId);
    } catch (error) {
      logReflectionFailure("REFLECTION_READ_FAILED", roleId, error);
      return null;
    }
  }

  /** 私聊机会与空闲反思使用同一开关和本地静默时段。 */
  canContactPeer(): boolean {
    const now = this.deps.now().getTime();
    return this.enabled && !this.closed && !new AutonomyQuietPolicy(this.deps.timeZone).quiet(now) &&
      this.deferPastQuietHours(now, now) === now;
  }

  private readCandidate(roleId: string): ReflectionCandidate | null {
    const index = this.deps.appStore.getRoleIndex(roleId);
    if (!index || index.initStatus !== "ready") {
      return null;
    }
    if (this.deps.activity !== null && !this.deps.activity.canStart(roleId)) {
      return null;
    }
    if (!this.deps.bindings.hasChatBinding(roleId)) {
      return null;
    }
    const chatResourceId = this.deps.bindings.chatResourceId(roleId);
    if (
      chatResourceId !== null &&
      this.deps.isResourceUnderMaintenance?.(chatResourceId) === true
    ) {
      return null;
    }

    const nowDate = this.deps.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const todayLocalDate = localDateFromIso(nowIso, this.deps.timeZone);

    const snapshot = this.deps.roleAccess.withStore(roleId, (storage) => {
      const db = storage.business.db;
      const role = db.prepare("SELECT first_activation_pending, last_opportunity_at, last_meaningful_at, pending_reflection_seq,pending_reflection_at, pending_reflection_immediate FROM roles WHERE role_id = ?")
        .get(roleId) as { first_activation_pending: number; last_opportunity_at:string|null; last_meaningful_at:string|null; pending_reflection_seq:number; pending_reflection_at: string | null; pending_reflection_immediate: number } | undefined;
      if (!role || role.first_activation_pending !== 0) return null;
      new ReflectionOpportunityStore(db,roleId).expire(nowIso);
      new ThreadFeedbackService(db,roleId).reconcile(nowIso);
      if (db.prepare("SELECT 1 FROM executions WHERE role_id=? AND status='running' LIMIT 1").get(roleId)) return null;
      const budget = new AutonomyStore(db, roleId, this.deps.timeZone).getBudget(nowIso);
      if (!budget.unlimited && budget.usedPoints >= budget.dailyLimit) return null;

      const directRows = db
        .prepare(
          `SELECT m.message_id, m.created_at, m.status
             FROM messages m
             JOIN windows w ON w.window_id = m.window_id
            WHERE w.role_id = ?
              AND w.source <> 'nowadays-autonomy'
              AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
              AND m.is_opening = 0
              AND m.status IN ('received', 'pending', 'generating', 'completed', 'interrupted')
            ORDER BY m.created_at DESC, m.rowid DESC
            LIMIT 50`,
        )
        .all(roleId) as Array<{ message_id: string; created_at: string; status: string }>;
      const dbLastDirectMs = directRows.length > 0 ? parseMs(directRows[0]!.created_at) : null;
      // 只参加过群聊的普通角色也有空闲起点。这里仅读亲历的发言时间，不把群原文带进独处反思。
      const lastRoomAt = isAdminSeat(index.builtinKey) ? null : db.prepare(`
        SELECT max(r.occurred_at) FROM experience_references r
        WHERE r.role_id=? AND r.scope_kind='room' AND r.status='completed' AND r.occurred_at<=?
          AND r.actor_id NOT IN (r.role_id,?) AND EXISTS (
            SELECT 1 FROM experience_participants p WHERE p.evidence_id=r.evidence_id
              AND p.relation='witness' AND p.participant_id=r.role_id)`)
        .pluck().get(roleId, nowIso, PLAYER_ID) as string | null;
      let todayDirectChatMaxMs: number | null = null;
      for (const row of directRows) {
        if (
          row.status !== "received" &&
          row.status !== "completed" &&
          row.status !== "interrupted"
        ) {
          continue;
        }
        if (localDateFromIso(row.created_at, this.deps.timeZone) !== todayLocalDate) {
          continue;
        }
        const ms = parseMs(row.created_at);
        if (ms !== null && (todayDirectChatMaxMs === null || ms > todayDirectChatMaxMs)) {
          todayDirectChatMaxMs = ms;
        }
      }

      const activityRows = db
        .prepare(
          `SELECT activity_id, started_at, finished_at, wake_id,
              (SELECT record_kind FROM autonomy_records r WHERE r.execution_id=a.execution_id) AS record_kind
             FROM autonomy_activities a
            WHERE role_id = ?
            ORDER BY started_at DESC, rowid DESC
            LIMIT 50`,
        )
        .all(roleId) as Array<{
          activity_id: string;
          started_at: string;
          finished_at: string | null;
          wake_id: string | null;
          record_kind:string|null;
        }>;
      let dbLastAutonomyMs: number | null = parseMs(role.last_opportunity_at);
      let todayOtherActivityMaxMs: number | null = null;
      for (const row of activityRows) {
        const at = row.finished_at ?? row.started_at;
        const ms = parseMs(at);
        if (ms !== null && (dbLastAutonomyMs === null || ms > dbLastAutonomyMs)) {
          dbLastAutonomyMs = ms;
        }
        if (
          row.record_kind && !["grounded_experience","authored_artifact","meaningful_change"].includes(row.record_kind) ||
          row.wake_id &&
          (row.wake_id.startsWith("first-activation:") ||
            row.wake_id.startsWith(REFLECTION_EVENING_WAKE_PREFIX))
        ) {
          continue;
        }
        if (localDateFromIso(at, this.deps.timeZone) === todayLocalDate && ms !== null) {
          if (todayOtherActivityMaxMs === null || ms > todayOtherActivityMaxMs) {
            todayOtherActivityMaxMs = ms;
          }
        }
      }

      const diaryRow = db
        .prepare(
          `SELECT MAX(updated_at) AS max_updated_at
             FROM diaries
            WHERE role_id = ? AND experience_date = ?`,
        )
        .get(roleId, todayLocalDate) as { max_updated_at: string | null } | undefined;
      const todayDiaryMaxUpdatedMs = parseMs(diaryRow?.max_updated_at ?? null);

      const eveningRow = db
        .prepare(
          `SELECT MAX(created_at) AS max_created_at
             FROM autonomy_wakes
            WHERE role_id = ? AND wake_id LIKE ?`,
        )
        .get(roleId, `${REFLECTION_EVENING_WAKE_PREFIX}${todayLocalDate}:%`) as
        | { max_created_at: string | null }
        | undefined;
      const pendingEvening = new ReflectionOpportunityStore(db,roleId).retry(REFLECTION_EVENING_WAKE_PREFIX+todayLocalDate+":"+roleId);
      const todayEveningWakeMaxMs = pendingEvening?.retryAt ? null : parseMs(eveningRow?.max_created_at ?? null);

      const signals=new ConcernSignalStore(db,roleId);
      signals.expire(nowIso);
      return {
        concerns:signals.upcoming(nowIso,storage.business.getDefaultWindow(roleId).windowId),
        generation: role.pending_reflection_seq,
        formedAtMs: parseMs(role.pending_reflection_at),
        immediate: role.pending_reflection_immediate === 1,
        eventKey: JSON.stringify([directRows[0]?.message_id, dbLastDirectMs, lastRoomAt,
          activityRows[0]?.activity_id, dbLastAutonomyMs, role.last_meaningful_at]),
        dbLastDirectMs,
        lastRoomMs: parseMs(lastRoomAt),
        sharedRoomMs: parseMs(roomReflectionProjection(db,roleId,todayLocalDate,nowIso).latest),
        dbLastAutonomyMs,
        todayDirectChatMaxMs,
        todayOtherActivityMaxMs,
        todayDiaryMaxUpdatedMs,
        todayEveningWakeMaxMs,
      };
    });

    if (!snapshot) {
      return null;
    }

    const lastDirectMs = Math.max(
      snapshot.dbLastDirectMs ?? 0,
      this.lastDirectTouchMs.get(roleId) ?? 0,
    );
    const lastActivityMs = Math.max(
      snapshot.dbLastAutonomyMs ?? 0,
      this.lastReflectionAtMs.get(roleId) ?? 0,
    );

    const candidates: Array<{ priority: number; candidate: ReflectionCandidate; concernExpiresAt?: string }> = [];

    // 1) DL-225：晚间日终回顾（21:00–23:00，当日有真实直聊或非首活自主活动且未写或滞后于当日最新互动，且直聊静默 ≥10 分钟）
    const todayRealActivityMs = maxNullableMs(
      snapshot.todayDirectChatMaxMs,
      maxNullableMs(snapshot.todayOtherActivityMaxMs,snapshot.sharedRoomMs),
    );
    if (
      todayRealActivityMs !== null &&
      (snapshot.todayDiaryMaxUpdatedMs === null ||
        snapshot.todayDiaryMaxUpdatedMs < todayRealActivityMs) &&
      snapshot.todayEveningWakeMaxMs === null
    ) {
      const eveningStartMs =
        localDateHourMs(todayLocalDate, this.eveningStartHour, this.deps.timeZone) +
        deterministicJitterMs(
          `${roleId}:${todayLocalDate}:evening`,
          this.eveningJitterMaxMs,
        );
      const eveningEndMs = localDateHourMs(
        todayLocalDate,
        this.eveningEndHour,
        this.deps.timeZone,
      );
      const silenceAnchorMs = Math.max(lastDirectMs,snapshot.sharedRoomMs ?? 0);
      const eveningDueMs = Math.max(
        eveningStartMs,
        silenceAnchorMs + this.postMemorySilenceMs,
        this.bootedAtMs +
          this.startupDelayBaseMs +
          deterministicJitterMs(`${roleId}:startup`, this.startupJitterMaxMs),
      );
      if (nowMs < eveningEndMs && eveningDueMs < eveningEndMs) {
        const wakeId = `${REFLECTION_EVENING_WAKE_PREFIX}${todayLocalDate}:${roleId}`;
        candidates.push({
          priority: 1,
          candidate: {
            dueKey: `reflection:evening:${todayLocalDate}:${eveningDueMs}`,
            wakeAtMs: eveningDueMs,
            due: {
              wakeId,
              kind: "evening",
              taskId: null,
              intent:
                "现在是晚间回顾时间（21:00–23:00）。请结合今天的经历、已有日记与近期对话，判断是否要新写、用 append 追加或用 rewrite 重写今天的日记，也可以只顺手更新 state_update；若无需动笔，安静结束即可。",
              claimed: () => this.markReflectionClaimed(roleId),
            },
          },
        });
      }
    }

    // 2) DL-224 B：记忆整理完成后的自主反思（热聊延迟 10 分钟静默，24h 闲置整理后可立即评估）
    const { formedAtMs, immediate } = snapshot;
    if (formedAtMs !== null) {
      // 整理耗时也计入静默期。无直接对话记录时才用整理时刻兜底。
      const memDueMs = immediate && lastDirectMs <= formedAtMs
        ? formedAtMs
        : Math.max(formedAtMs, (lastDirectMs || formedAtMs) + this.postMemorySilenceMs);
      candidates.push({
        priority: 2,
        candidate: {
          dueKey: `reflection:memory:${memDueMs}`,
          wakeAtMs: memDueMs,
          due: {
            wakeId: `${REFLECTION_MEMORY_WAKE_PREFIX}${formedAtMs}:${snapshot.generation}`,
            kind: "post_memory",
            taskId: null,
            intent:
              "刚刚整理好一批记忆，此刻有一段不受打扰的时间。你可以安静回想刚才与今天发生的事、更新 state_update 或用 autonomy_schedule 记下想跟进的想法；没必要打扰时不必发消息。",
            claimed: () => this.markReflectionClaimed(roleId),
          },
        },
      });
    }

    // 3) DL-224 A：空闲 3–5 小时防断链唤醒（避开本地安静时段 00:00–07:00，并在冷启动时错峰避免多角色齐发）
    const lastTouchMs = Math.max(lastDirectMs, lastActivityMs, snapshot.lastRoomMs ?? 0);
    if (lastTouchMs > 0) {
      const planned = this.deps.roleAccess.withStore(roleId, ({business}) => planIdle(business.db, {
        roleId, eventKey: snapshot.eventKey, localDate: todayLocalDate, now: nowIso,
        anchorMs: lastTouchMs, baseMs: this.idleBaseMs, jitterMs: this.idleJitterMaxMs,
        earliestMs: Math.max(this.bootedAtMs + this.firstActivationDelayMs(roleId), lastDirectMs + this.directChatCooldownMs),
      }));
      // 同一周期重开会原样返回过期的 next_idle_at。仅在调度层叠加本次启动门槛，不改周期、提醒或记忆机会。
      let idleDueMs = Math.max(planned, this.bootedAtMs + this.firstActivationDelayMs(roleId),
        lastDirectMs + this.directChatCooldownMs);
      idleDueMs = this.deferPastQuietHours(Math.max(idleDueMs, nowMs), idleDueMs);
      candidates.push({
        priority: 3,
        candidate: {
          dueKey: `reflection:idle:${idleDueMs}`,
          wakeAtMs: idleDueMs,
          due: {
            wakeId: `${REFLECTION_IDLE_WAKE_PREFIX}${lastTouchMs}`,
            kind: "idle",
            taskId: null,
            intent:
              "距离上次互动或活动已经过了一段时间。顺便看看近况、心里记挂的事情或早前的安排：若有想跟进的点子，可以用 autonomy_schedule 安排后续时间、更新 state_update 或写一笔；若暂无想做的事，安静留白即可。",
            claimed: () => this.markReflectionClaimed(roleId),
          },
        },
      });
    }

    // 普通反思临近时合并唤醒。各条牵挂单独核对，首项静默后过期不能挡住下一项。
    const plannedTimes = candidates.map(item => item.candidate.wakeAtMs);
    const answered = this.deps.answeredConcerns?.(roleId, snapshot.concerns);
    for (const signal of snapshot.concerns) {
      if (answered?.has(signal.signalId)) continue;
      const earliest=Math.max(Date.parse(signal.eligibleAt),lastDirectMs+15*60_000,lastActivityMs+60*60_000);
      let at=this.deferPastQuietHours(Math.max(nowMs,earliest),earliest);
      const {localDate,hour}=localDateAndHourFromMs(Math.max(nowMs,at),this.deps.timeZone);
      if (hour>=23 || hour<7) at=localDateHourMs(localDate,hour>=23?31:7,this.deps.timeZone);
      if (Math.max(nowMs,at)<Date.parse(signal.expiresAt) &&
          !plannedTimes.some(time => time >= earliest && time <= at + 10*60_000)) {
        const id = CONCERN_WAKE_PREFIX + signal.signalId;
        candidates.push({priority:4,concernExpiresAt:signal.expiresAt,candidate:{dueKey:id+":"+signal.revision,wakeAtMs:at,due:{
          wakeId:id,kind:"idle",taskId:null,intent:"有一件近期的事情可以顺便想想。只核对仍有效的原话，不必打扰。",
          claimed:()=>this.markReflectionClaimed(roleId),
        }}});
      }
    }
    if (candidates.length === 0) {
      return null;
    }
    this.deps.roleAccess.withStore(roleId,({business:{db}}) => {
      const arbitration = new AutonomyArbitrationStore(db);
      const opportunities = new ReflectionOpportunityStore(db,roleId);
      for (let i=candidates.length-1;i>=0;i--) {
        const { candidate: c, concernExpiresAt } = candidates[i]!;
        // 已完成或跳过的机会不能挡住队列中下一项。
        if (db.prepare("SELECT 1 FROM reflection_opportunities WHERE role_id=? AND opportunity_id=? AND status<>'pending'")
          .get(roleId,c.due.wakeId)) {candidates.splice(i,1);continue;}
        const retry = opportunities.retry(c.due.wakeId);
        if (retry?.retryAt) c.wakeAtMs=Math.max(c.wakeAtMs,Date.parse(retry.retryAt));
        const effective=Math.max(nowMs,c.wakeAtMs);
        const quiet=new AutonomyQuietPolicy(this.deps.timeZone);
        const nextAllowed = quiet.next(effective, !!concernExpiresAt);
        if (nextAllowed > effective) c.wakeAtMs = nextAllowed;
        if (concernExpiresAt && c.wakeAtMs >= Date.parse(concernExpiresAt)) { candidates.splice(i,1); continue; }
        c.dueKey += ":"+c.due.wakeId+":"+snapshot.generation+":"+(retry?.attempts ?? 0);
        if (arbitration.findBlockingWake(roleId,new Date(Math.max(nowMs,c.wakeAtMs)).toISOString(),c.due.kind))
          candidates.splice(i,1);
      }
    });
    if (!candidates.length) return null;
    candidates.sort(
      (left, right) =>
        // 多种机会均已到期时优先晚间回顾，一并消费已形成的反思标记。
        Math.max(nowMs,left.candidate.wakeAtMs) - Math.max(nowMs,right.candidate.wakeAtMs) ||
        left.priority - right.priority,
    );
    const { candidate: chosen, concernExpiresAt } = candidates[0]!;
    const kind = chosen.due.kind;
    chosen.due.intent += "\n如有值得巩固的内容，可用 memory_query 核对原件，再用 memory_write 的 rethink 提交事实、关注线和偏好候选。摘要、日记或自己的转述都不能代替玩家原话。冲突只列作待核，不改作者设定。";
    const opportunity: ReflectionOpportunity = {
      opportunityId:chosen.due.wakeId, roleId, kind, localDate:todayLocalDate,
      eligibleAt:new Date(chosen.wakeAtMs).toISOString(),
      sourceRevision:kind === "evening" ? todayRealActivityMs! : kind === "post_memory" ? snapshot.generation : lastTouchMs,
      idempotencyKey:kind === "evening" ? "evening:" + todayLocalDate : chosen.due.wakeId,
      ...(concernExpiresAt && {expiresAt: concernExpiresAt}),
      ...(kind === "evening" && {expiresAt:new Date(localDateHourMs(todayLocalDate,this.eveningEndHour,this.deps.timeZone)).toISOString()}),
    };
    if (!this.deps.roleAccess.withStore(roleId, ({business}) =>
      new ReflectionOpportunityStore(business.db,roleId).plan(opportunity,nowIso))) return null;
    if (this.hasActiveTyping(roleId)) {
      const deferredAtMs = Math.max(chosen.wakeAtMs, nowMs + 2_000);
      return {
        dueKey: `${chosen.dueKey}:typing`,
        wakeAtMs: deferredAtMs,
        due: chosen.due,
      };
    }
    return chosen;
  }

  private hasActiveTyping(roleId: string): boolean {
    return this.deps.inputStates.list(roleId).length > 0;
  }

  private markReflectionClaimed(roleId: string): void {
    this.lastReflectionAtMs.set(roleId, this.deps.now().getTime());
  }

  private deferPastQuietHours(effectiveNowMs: number, candidateMs: number): number {
    if (this.quietStartHour === this.quietEndHour) {
      return candidateMs;
    }
    const { localDate, hour } = localDateAndHourFromMs(
      effectiveNowMs,
      this.deps.timeZone,
    );
    const inQuiet =
      this.quietStartHour < this.quietEndHour
        ? hour >= this.quietStartHour && hour < this.quietEndHour
        : hour >= this.quietStartHour || hour < this.quietEndHour;
    if (!inQuiet) {
      return candidateMs;
    }
    const targetDate =
      this.quietStartHour > this.quietEndHour && hour >= this.quietStartHour
        ? addDaysToIsoDate(localDate, 1)
        : localDate;
    return Math.max(
      candidateMs,
      localDateHourMs(targetDate, this.quietEndHour, this.deps.timeZone),
    );
  }
}

export function logReflectionFailure(code: string, roleId: string, error: unknown) {
  // 日志只保留错误类别，避免输出路径或记录内容。
  const reason = error && typeof error === "object" && "code" in error ? String(error.code) : "UNKNOWN";
  console.warn(code, roleId, /^[A-Z0-9_]+$/.test(reason) ? reason : "UNKNOWN");
}

export function isReflectionWakeId(wakeId: string): boolean {
  return (
    wakeId.startsWith(REFLECTION_IDLE_WAKE_PREFIX) ||
    wakeId.startsWith(REFLECTION_MEMORY_WAKE_PREFIX) ||
    wakeId.startsWith(REFLECTION_EVENING_WAKE_PREFIX)
  );
}

function clampHour(hour: number): number {
  const truncated = Math.trunc(hour);
  return Math.max(0, Math.min(23, truncated));
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function maxNullableMs(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function deterministicJitterMs(seed: string, maxMs: number): number {
  if (maxMs <= 0) {
    return 0;
  }
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % (maxMs + 1);
}

const REFLECTION_CHAT_MAX_MESSAGES = 50;
const REFLECTION_CHAT_MAX_CHARS = 10_000;
const REFLECTION_EVENT_MAX_ITEMS = 8;
const REFLECTION_DIARY_MAX_ITEMS = 8;

function reflectionTitle(content: string, date: string) {
  return boundedDialogueExcerpt(content.trim().split(/\r?\n/u, 1)[0]?.trim() || date, 120);
}

/**
 * DL-225：组装自主反思 / 晚间回顾的 Layer 4 材料：
 * 今日日记概况与近期日记标题、今日事件与日摘要（至多 8 条）、今日直聊近期原话（至多 50 条 / 10,000 字符），
 * 以及非强迫性日记写改说明。
 */
interface ReflectionInput {
  roleId: string;
  roleName: string;
  workspaceDir?: string;
  timeZone: string | undefined;
  nowIso: string;
}

interface ReflectionMessage {
  sender: string;
  channel: keyof typeof MESSAGE_CHANNEL_LABELS;
  status: string;
  content: string;
  created_at: string;
  window_id: string;
  window_kind: string;
  window_source: string;
  sequence: number;
  evidence_id: string | null;
}

/** 跨日接续只回查同主窗紧邻的用户原话。只读前一段，不让旧提醒重新触发，也不从角色自己的答复倒推出用户经历。 */
function earlierStatements(messages: readonly ReflectionMessage[], today: string,
  input: ReflectionInput, resolver: ExperienceResolver): string | undefined {
  const main = messages.filter(m => m.window_kind === "main" && m.window_source === "nowadays");
  const day = (m: ReflectionMessage) => localDateFromIso(m.created_at, input.timeZone);
  const boundary = main.findIndex(m => day(m) < today);
  // 今天刚延续上次的话题时，过去的原话才有必要另列。对话已展开则交给常规检索。
  if (boundary <= 0 || boundary > 4) return;
  const current = main.slice(0, boundary);
  const query = current.filter(m => m.sender === "user" && day(m) === today).map(m => m.content).join(" ");
  if (!query) return;
  const first = current.at(-1)!;
  const date = day(main[boundary]!);
  const history: ReflectionMessage[] = [];
  for (let i = boundary; i < Math.min(boundary + 4, main.length); i++) {
    const row = main[i]!;
    // 撤回或遗失的中间消息可能是改口，不跳过缺口去恢复更早的旧说法。
    if (row.window_id !== first.window_id || row.sequence !== main[i - 1]!.sequence - 1 || day(row) !== date) break;
    if (row.sender !== "user") continue;
    if (row.status !== "received" || !row.evidence_id || !resolver.evidence(row.evidence_id)) break;
    history.unshift(row);
    if (history.length === 2) break;
  }
  if (!history.length) return;
  // 只按实际可见的节选判断相关性。从首句命中处起保留后续改口，别把前一个无关话题也带进来。
  const terms = adjacentTopicAnchors(query.slice(0, 1_000));
  const excerpts = history.map(m => ({ channel: m.channel, ...projectDialogueExcerpt(m.content.trim(), 220) }));
  const start = excerpts.findIndex(row => {
    for (const word of adjacentTopicAnchors(row.source)) if (terms.has(word)) return true;
    return false;
  });
  if (start < 0) return;
  return [`【此前同窗来句 · ${date}】用户当时的说法。按先后核对限定和改口，不能据此推断后来发生了什么。`,
    ...excerpts.slice(start).map(m => MESSAGE_CHANNEL_LABELS[m.channel] + " 用户 " + JSON.stringify(m.display))].join("\n");
}

export function buildReflectionContextBlock(db: Database.Database, input: ReflectionInput): string {
  return buildReflectionProjection(db, input).full;
}

export function buildReflectionProjection(db: Database.Database, input: ReflectionInput) {
  const today = localDateFromIso(input.nowIso, input.timeZone);
  // 同一个自主模型可以直接发起分享，材料在送入模型前按玩家受众裁选。
  const resolver = new ExperienceResolver(db, input.roleId, directAudience(input.roleId, "", "scene"), input.workspaceDir);
  const lines: string[] = [
    `今日回顾材料（业务本地日期 ${today}，仅供私下回顾，不代表必须对用户说话或必须动笔）：`,
  ];

  const sharedRoom = roomReflectionProjection(db,input.roleId,today,input.nowIso);
  if (sharedRoom.block) lines.push(sharedRoom.block);

  // 1) 今日日记与近期日记索引
  const todayDiaries = db
    .prepare(
      `SELECT diary_id, content, experience_date, updated_at
         FROM diaries
        WHERE role_id = ? AND experience_date = ?
        ORDER BY updated_at DESC, occurred_at DESC, diary_id DESC
        LIMIT ?`,
    )
    .all(input.roleId, today, REFLECTION_DIARY_MAX_ITEMS + 1) as Array<{
      diary_id: string;
      content: string;
      experience_date: string;
      updated_at: string;
    }>;
  const recentPastDiaries = db
    .prepare(
      `SELECT diary_id, content, experience_date
         FROM diaries
        WHERE role_id = ? AND experience_date < ?
        ORDER BY experience_date DESC, occurred_at DESC, diary_id ASC
        LIMIT 3`,
    )
    .all(input.roleId, today) as Array<{
      diary_id: string;
      content: string;
      experience_date: string;
    }>;
  const brief = [...lines, "【今日日记状态】"];
  lines.push("【今日日记状态】");
  if (todayDiaries.length === 0) {
    lines.push("- 今天还没有写过日记。");
    brief.push(lines.at(-1)!);
  } else {
    let listed = 0;
    for (const row of todayDiaries) {
      if (!resolver.canRead("diary", row.diary_id)) continue;
      if (listed >= REFLECTION_DIARY_MAX_ITEMS) {
        lines.push("［较早日记未展开，需要时再检索］");
        break;
      }
      const title = reflectionTitle(row.content, row.experience_date);
      if (listed++ === 0) brief.push(`- [今天已有] diaryId=${row.diary_id} 标题「${title}」`);
      const preview = boundedDialogueExcerpt(row.content.replace(/\s+/g, " ").trim(), 200);
      lines.push(
        `- [今天已有] diaryId=${row.diary_id}（更新于 ${row.updated_at}）标题「${title}」摘要：${preview}`,
      );
    }
  }
  if (recentPastDiaries.length > 0) {
    const index = lines.length;
    lines.push("【近期日记标题（前几日参考）】");
    for (const row of recentPastDiaries) {
      if (!resolver.canRead("diary", row.diary_id)) continue;
      lines.push(
        `- [${row.experience_date}] ${reflectionTitle(row.content, row.experience_date)}（diaryId=${row.diary_id}）`,
      );
    }
    if (lines.length > index + 1) brief.push(lines[index]!, lines[index + 1]!);
  }

  // 2) 今日已整理事件与日摘要（合计至多 8 条）
  const todaySummaries = db
    .prepare(
      `SELECT summary_id, topic, summary
         FROM daily_summaries
        WHERE role_id = ? AND experience_date = ?
        ORDER BY updated_at DESC, summary_id ASC
        LIMIT 3`,
    )
    .all(input.roleId, today) as Array<{
      summary_id: string;
      topic: string;
      summary: string;
    }>;
  const remainingEventQuota = Math.max(
    1,
    REFLECTION_EVENT_MAX_ITEMS - todaySummaries.length,
  );
  const todayEvents = db
    .prepare(
      `SELECT event_id, title, summary, subjective_experience, occurred_at_start
         FROM memory_events
        WHERE role_id = ? AND experience_date = ?
        ORDER BY occurred_at_start DESC, event_id ASC
        LIMIT ?`,
    )
    .all(input.roleId, today, remainingEventQuota) as Array<{
      event_id: string;
      title: string;
      summary: string;
      subjective_experience: string;
      occurred_at_start: string;
    }>;
  const eventIndex = lines.length;
  lines.push("【今日已整理事件与日摘要】");
  if (todaySummaries.length === 0 && todayEvents.length === 0) {
    lines.push("- 今天尚未整理出长期事件或日摘要（近期对话仍在下方近期直聊中保留）。");
  } else {
    for (const s of todaySummaries) {
      if (!resolver.canRead("daily_summary", s.summary_id)) continue;
      const topicPart = s.topic ? `（${boundedDialogueExcerpt(s.topic, 100)}）` : "";
      lines.push(
        `- [日摘要 ${s.summary_id}]${topicPart} ${boundedDialogueExcerpt(s.summary.replace(/\s+/g, " ").trim(), 240)}`,
      );
    }
    for (const ev of [...todayEvents].reverse()) {
      if (!resolver.canRead("event", ev.event_id)) continue;
      const feeling = ev.subjective_experience
        ? `｜内心感受：${boundedDialogueExcerpt(ev.subjective_experience.replace(/\s+/g, " ").trim(), 120)}`
        : "";
      lines.push(
        `- [事件 ${ev.event_id}] ${boundedDialogueExcerpt(ev.title, 100)}：${boundedDialogueExcerpt(ev.summary.replace(/\s+/g, " ").trim(), 220)}${feeling}`,
      );
    }
  }

  // 缩减分支也要约束日记和摘要，不让早期记录耗尽本轮可用预算。
  if (lines.length > eventIndex + 1) brief.push(lines[eventIndex]!, lines.at(-1)!);

  // 3) 今日近期直聊对话记录（跨普通窗口，最多 50 条、总长不超过 10,000 字符）
  const rawMessages = db
    .prepare(
      `SELECT m.sender, m.channel, m.status, m.content, m.created_at, w.window_id, w.kind AS window_kind,
              w.source AS window_source, m.sequence,
              (SELECT er.evidence_id FROM evidence_records er WHERE er.role_id=w.role_id
                 AND er.source_kind='message' AND er.source_id=m.message_id LIMIT 1) AS evidence_id
         FROM messages m
         JOIN windows w ON w.window_id = m.window_id
        WHERE w.role_id = ?
          AND w.source <> 'nowadays-autonomy'
          AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
          AND m.is_opening = 0
          AND m.status IN ('received', 'completed', 'interrupted')
        ORDER BY m.created_at DESC, m.sequence DESC
        LIMIT 250`,
    )
    .all(input.roleId) as ReflectionMessage[];
  const selectedMessages: string[] = [];
  const shortMessages: string[] = [];
  let totalChars = 0;
  for (const msg of rawMessages) {
    if (localDateFromIso(msg.created_at, input.timeZone) !== today) {
      continue;
    }
    if (selectedMessages.length >= REFLECTION_CHAT_MAX_MESSAGES) {
      break;
    }
    const { hour, minute } = localDateAndHourFromMs(
      Date.parse(msg.created_at) || 0,
      input.timeZone,
    );
    const hhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    const speaker = msg.sender === "user" ? "用户" : input.roleName;
    const windowTag = msg.window_kind === "main" ? "主窗" : msg.window_id;
    let body = msg.content.trim();
    // 状态与渠道写在摘录前，避免超长回复裁剪后把半句话当成完整表态。
    const interrupted = msg.status === "interrupted" ? "[回复中断，未完成]" : "";
    const prefix = `- [${hhmm} ${windowTag}] ${MESSAGE_CHANNEL_LABELS[msg.channel]}${interrupted} ${speaker}：`;
    const budgetLeft = REFLECTION_CHAT_MAX_CHARS - totalChars - prefix.length - selectedMessages.length;
    if (budgetLeft <= 0) {
      break;
    }
    if (shortMessages.length < 4) shortMessages.push(prefix + boundedDialogueExcerpt(body, 200));
    if (body.length > budgetLeft) {
      if (budgetLeft < 80) break;
      body = boundedDialogueExcerpt(body, budgetLeft);
    }
    const line = `${prefix}${body}`;
    selectedMessages.push(line);
    totalChars += line.length;
  }
  lines.push("【今日直聊近期原话】");
  brief.push(lines.at(-1)!);
  if (selectedMessages.length === 0) {
    lines.push("- 今天还没有发生直接对话。");
  } else {
    for (const line of selectedMessages.reverse()) {
      lines.push(line);
    }
  }

  lines.push(
    "【回顾指引】日记和摘要是当时的记录，意向、猜测和感受不代表已办成。标有［中段省略］的节选如影响决定，先查原文和后续更正。可用 memory_query({ action: 'diary', diaryId }) 看旧日记正文；如想记录或补充，可用 memory_write({ action: 'diary', mode: 'create' | 'append' | 'rewrite', diaryId?, content, eventIds? }) 新写、向今日已有 diaryId 追加一段，或在需要收束整理时重写。也可以只调用 state_update 或 autonomy_schedule 记下后续安排；若不想动笔或无需发消息，不必硬写日记，直接安静结束即可（不要用记忆回顾材料当作用户刚发来的指令）。",
  );
  const full = lines.join("\n");
  // 模型实际窗口不够时才启用。使用同一次受众过滤和原文，不能通过重采样换入别的经历。
  const compact = [...brief, "［仅列最近节选，早先记录未展开］",
    ...shortMessages.reverse(), lines.at(-1)!].join("\n");
  const earlier = earlierStatements(rawMessages, today, input, resolver);
  return { full, compact: compact.length < full.length ? compact : full, ...(earlier && { earlier }) };
}
