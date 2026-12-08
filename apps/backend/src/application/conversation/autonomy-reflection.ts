import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AutonomyStore } from "../../storage/conversation/autonomy-store.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { diaryTitle } from "../../storage/memory/memory-store-types.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { RoleAccess } from "../role/role-access.js";
import type { RoleActivityGate } from "../../domain/role-activity.js";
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
export const DEFAULT_REFLECTION_STARTUP_JITTER_MAX_MS = 45_000;

export const REFLECTION_IDLE_WAKE_PREFIX = "reflection:idle:";
export const REFLECTION_MEMORY_WAKE_PREFIX = "reflection:memory:";
export const REFLECTION_EVENING_WAKE_PREFIX = "reflection:evening:";

export interface AutonomyReflectionOptions {
  enabled?: boolean;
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

export type ReflectionWakeKind = "post_memory" | "evening" | "idle";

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
 * 仅在角色 idle 且无待执行唤醒时作为虚拟候选并在真正领取时落库，避免在待办队列预先堆积合成唤醒。
 */
export class AutonomyReflectionCoordinator {
  private readonly enabled: boolean;
  private readonly idleBaseMs: number;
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
  private readonly pendingMemory = new Map<
    string,
    { formedAtMs: number; immediate: boolean }
  >();
  private readonly lastDirectTouchMs = new Map<string, number>();
  private readonly lastReflectionAtMs = new Map<string, number>();
  private closed = false;

  constructor(private readonly deps: AutonomyReflectionDeps) {
    const opts = deps.options ?? {};
    this.enabled = opts.enabled ?? true;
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

  noteDirectChatActivity(roleId: string): void {
    if (!this.enabled || this.closed) {
      return;
    }
    const nowMs = this.deps.now().getTime();
    const prev = this.lastDirectTouchMs.get(roleId) ?? 0;
    this.lastDirectTouchMs.set(roleId, Math.max(prev, nowMs));
    const mem = this.pendingMemory.get(roleId);
    if (mem && mem.immediate) {
      this.pendingMemory.set(roleId, { formedAtMs: mem.formedAtMs, immediate: false });
    }
  }

  notifyMemoryFormed(roleId: string, input: { immediate: boolean }): void {
    if (!this.enabled || this.closed) {
      return;
    }
    const nowMs = this.deps.now().getTime();
    const prev = this.pendingMemory.get(roleId);
    this.pendingMemory.set(roleId, {
      formedAtMs: prev ? Math.max(prev.formedAtMs, nowMs) : nowMs,
      immediate: input.immediate || (prev?.immediate === true && (this.lastDirectTouchMs.get(roleId) ?? 0) <= nowMs),
    });
  }

  clearRole(roleId: string): void {
    this.pendingMemory.delete(roleId);
    this.lastDirectTouchMs.delete(roleId);
    this.lastReflectionAtMs.delete(roleId);
  }

  close(): void {
    this.closed = true;
    this.pendingMemory.clear();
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

    let snapshot: {
      eligible: boolean;
      dbLastDirectMs: number | null;
      dbLastAutonomyMs: number | null;
      todayDirectChatMaxMs: number | null;
      todayOtherActivityMaxMs: number | null;
      todayDiaryMaxUpdatedMs: number | null;
      todayEveningWakeMaxMs: number | null;
    };
    try {
      snapshot = this.deps.roleAccess.withStore(roleId, (storage) => {
        const db = storage.business.db;
        const role = db
          .prepare("SELECT first_activation_pending FROM roles WHERE role_id = ?")
          .get(roleId) as { first_activation_pending: number } | undefined;
        if (!role || role.first_activation_pending !== 0) {
          return {
            eligible: false,
            dbLastDirectMs: null,
            dbLastAutonomyMs: null,
            todayDirectChatMaxMs: null,
            todayOtherActivityMaxMs: null,
            todayDiaryMaxUpdatedMs: null,
            todayEveningWakeMaxMs: null,
          };
        }
        const pendingWake = db
          .prepare(
            "SELECT 1 FROM autonomy_wakes WHERE role_id = ? AND status = 'pending' LIMIT 1",
          )
          .get(roleId);
        if (pendingWake !== undefined) {
          return {
            eligible: false,
            dbLastDirectMs: null,
            dbLastAutonomyMs: null,
            todayDirectChatMaxMs: null,
            todayOtherActivityMaxMs: null,
            todayDiaryMaxUpdatedMs: null,
            todayEveningWakeMaxMs: null,
          };
        }
        const budget = new AutonomyStore(db, roleId, this.deps.timeZone).getBudget(nowIso);
        if (!budget.unlimited && budget.usedPoints >= budget.dailyLimit) {
          return {
            eligible: false,
            dbLastDirectMs: null,
            dbLastAutonomyMs: null,
            todayDirectChatMaxMs: null,
            todayOtherActivityMaxMs: null,
            todayDiaryMaxUpdatedMs: null,
            todayEveningWakeMaxMs: null,
          };
        }

        const directRows = db
          .prepare(
            `SELECT m.created_at, m.status
               FROM messages m
               JOIN windows w ON w.window_id = m.window_id
              WHERE w.role_id = ?
                AND w.source <> 'nowadays-autonomy'
                AND m.deleted_at IS NULL
                AND m.is_opening = 0
                AND m.status IN ('received', 'pending', 'generating', 'completed', 'interrupted')
              ORDER BY m.created_at DESC, m.rowid DESC
              LIMIT 50`,
          )
          .all(roleId) as Array<{ created_at: string; status: string }>;
        const dbLastDirectMs = directRows.length > 0 ? parseMs(directRows[0]!.created_at) : null;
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
            `SELECT started_at, finished_at, wake_id
               FROM autonomy_activities
              WHERE role_id = ?
              ORDER BY started_at DESC, rowid DESC
              LIMIT 50`,
          )
          .all(roleId) as Array<{
            started_at: string;
            finished_at: string | null;
            wake_id: string | null;
          }>;
        let dbLastAutonomyMs: number | null = null;
        let todayOtherActivityMaxMs: number | null = null;
        for (const row of activityRows) {
          const at = row.finished_at ?? row.started_at;
          const ms = parseMs(at);
          if (ms !== null && (dbLastAutonomyMs === null || ms > dbLastAutonomyMs)) {
            dbLastAutonomyMs = ms;
          }
          if (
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
        const todayEveningWakeMaxMs = parseMs(eveningRow?.max_created_at ?? null);

        return {
          eligible: true,
          dbLastDirectMs,
          dbLastAutonomyMs,
          todayDirectChatMaxMs,
          todayOtherActivityMaxMs,
          todayDiaryMaxUpdatedMs,
          todayEveningWakeMaxMs,
        };
      });
    } catch {
      return null;
    }

    if (!snapshot.eligible) {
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

    const candidates: Array<{ priority: number; candidate: ReflectionCandidate }> = [];

    // 1) DL-225：晚间日终回顾（21:00–23:00，当日有真实直聊或非首活自主活动且未写或滞后于当日最新互动，且直聊静默 ≥10 分钟）
    const todayRealActivityMs = maxNullableMs(
      snapshot.todayDirectChatMaxMs,
      snapshot.todayOtherActivityMaxMs,
    );
    if (
      todayRealActivityMs !== null &&
      (snapshot.todayDiaryMaxUpdatedMs === null ||
        snapshot.todayDiaryMaxUpdatedMs < todayRealActivityMs) &&
      (snapshot.todayEveningWakeMaxMs === null ||
        snapshot.todayEveningWakeMaxMs < todayRealActivityMs)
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
      const silenceAnchorMs =
        snapshot.todayDirectChatMaxMs !== null
          ? Math.max(snapshot.todayDirectChatMaxMs, lastDirectMs)
          : todayRealActivityMs;
      const eveningDueMs = Math.max(
        eveningStartMs,
        silenceAnchorMs + this.postMemorySilenceMs,
        this.bootedAtMs +
          this.startupDelayBaseMs +
          deterministicJitterMs(`${roleId}:startup`, this.startupJitterMaxMs),
      );
      if (eveningDueMs < eveningEndMs) {
        const wakeId = `${REFLECTION_EVENING_WAKE_PREFIX}${todayLocalDate}:${randomUUID().slice(0, 8)}`;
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
              claimed: () => this.markReflectionClaimed(roleId, "evening"),
            },
          },
        });
      }
    }

    // 2) DL-224 B：记忆整理完成后的自主反思（热聊延迟 10 分钟静默，24h 闲置整理后可立即评估）
    const mem = this.pendingMemory.get(roleId);
    if (mem !== undefined) {
      const useImmediate = mem.immediate && lastDirectMs <= mem.formedAtMs;
      const silenceBaseMs = Math.max(mem.formedAtMs, lastDirectMs);
      const memDueMs = useImmediate
        ? mem.formedAtMs
        : silenceBaseMs + this.postMemorySilenceMs;
      candidates.push({
        priority: 2,
        candidate: {
          dueKey: `reflection:memory:${memDueMs}`,
          wakeAtMs: memDueMs,
          due: {
            wakeId: `${REFLECTION_MEMORY_WAKE_PREFIX}${randomUUID().slice(0, 12)}`,
            kind: "post_memory",
            taskId: null,
            intent:
              "刚刚整理好一批记忆，此刻有一段不受打扰的时间。你可以安静回想刚才与今天发生的事、更新 state_update 或用 autonomy_schedule 记下想跟进的想法；没必要打扰时不必发消息。",
            claimed: () => this.markReflectionClaimed(roleId, "post_memory"),
          },
        },
      });
    }

    // 3) DL-224 A：空闲 3–5 小时防断链唤醒（避开本地安静时段 00:00–07:00，并在冷启动时错峰避免多角色齐发）
    const lastTouchMs = Math.max(lastDirectMs, lastActivityMs);
    if (lastTouchMs > 0) {
      const idleIntervalMs =
        this.idleBaseMs + deterministicJitterMs(`${roleId}:idle`, this.idleJitterMaxMs);
      const startupFloorMs =
        this.bootedAtMs +
        this.startupDelayBaseMs +
        deterministicJitterMs(`${roleId}:startup`, this.startupJitterMaxMs);
      let idleDueMs = Math.max(lastTouchMs + idleIntervalMs, startupFloorMs);
      idleDueMs = this.deferPastQuietHours(Math.max(idleDueMs, nowMs), idleDueMs);
      candidates.push({
        priority: 3,
        candidate: {
          dueKey: `reflection:idle:${idleDueMs}`,
          wakeAtMs: idleDueMs,
          due: {
            wakeId: `${REFLECTION_IDLE_WAKE_PREFIX}${randomUUID().slice(0, 12)}`,
            kind: "idle",
            taskId: null,
            intent:
              "距离上次互动或活动已经过了一段时间。顺便看看近况、心里记挂的事情或早前的安排：若有想跟进的点子，可以用 autonomy_schedule 安排后续时间、更新 state_update 或写一笔；若暂无想做的事，安静留白即可。",
            claimed: () => this.markReflectionClaimed(roleId, "idle"),
          },
        },
      });
    }

    if (candidates.length === 0) {
      return null;
    }
    candidates.sort(
      (left, right) =>
        left.candidate.wakeAtMs - right.candidate.wakeAtMs ||
        left.priority - right.priority,
    );
    const chosen = candidates[0]!.candidate;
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

  private markReflectionClaimed(roleId: string, kind: ReflectionWakeKind): void {
    const nowMs = this.deps.now().getTime();
    this.lastReflectionAtMs.set(roleId, nowMs);
    if (kind === "post_memory" || kind === "evening") {
      const pending = this.pendingMemory.get(roleId);
      if (pending !== undefined && pending.formedAtMs <= nowMs) {
        this.pendingMemory.delete(roleId);
      }
    }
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

function addDaysToIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days));
  const year = String(dt.getUTCFullYear()).padStart(4, "0");
  const month = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function localDateAndHourFromMs(
  ms: number,
  timeZone: string | undefined,
): { localDate: string; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    ...(timeZone === undefined ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(ms));
  const map = new Map<string, string>();
  for (const part of parts) {
    map.set(part.type, part.value);
  }
  const year = map.get("year") ?? "1970";
  const month = map.get("month") ?? "01";
  const day = map.get("day") ?? "01";
  const rawHour = Number(map.get("hour") ?? "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get("minute") ?? "0");
  const second = Number(map.get("second") ?? "0");
  return { localDate: `${year}-${month}-${day}`, hour, minute, second };
}

export function localDateHourMs(
  localDate: string,
  targetHour: number,
  timeZone: string | undefined,
): number {
  const dayOffset = Math.floor(targetHour / 24);
  const hour = ((targetHour % 24) + 24) % 24;
  const effectiveDate = dayOffset === 0 ? localDate : addDaysToIsoDate(localDate, dayOffset);
  const [y, m, d] = effectiveDate.split("-").map(Number);
  const desiredUtcMs = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, hour, 0, 0);
  // 两步收敛把本地墙上时间映射回 UTC 毫秒，兼容夏令时切换。
  let estimateMs = desiredUtcMs;
  for (let i = 0; i < 2; i += 1) {
    const shown = localDateAndHourFromMs(estimateMs, timeZone);
    const [sy, sm, sd] = shown.localDate.split("-").map(Number);
    const shownAsUtc = Date.UTC(
      sy ?? 1970,
      (sm ?? 1) - 1,
      sd ?? 1,
      shown.hour,
      shown.minute,
      shown.second,
    );
    const diff = desiredUtcMs - shownAsUtc;
    if (diff === 0) {
      break;
    }
    estimateMs += diff;
  }
  return estimateMs;
}

const REFLECTION_CHAT_MAX_MESSAGES = 50;
const REFLECTION_CHAT_MAX_CHARS = 10_000;
const REFLECTION_EVENT_MAX_ITEMS = 8;

/**
 * DL-225：组装自主反思 / 晚间回顾的 Layer 4 材料：
 * 今日日记概况与近期日记标题、今日事件与日摘要（至多 8 条）、今日直聊近期原话（至多 50 条 / 10,000 字符），
 * 以及非强迫性日记写改说明。
 */
export function buildReflectionContextBlock(
  db: Database.Database,
  input: {
    roleId: string;
    roleName: string;
    timeZone: string | undefined;
    nowIso: string;
  },
): string {
  const today = localDateFromIso(input.nowIso, input.timeZone);
  const lines: string[] = [
    `今日回顾材料（业务本地日期 ${today}，仅供私下回顾，不代表必须对用户说话或必须动笔）：`,
  ];

  // 1) 今日日记与近期日记索引
  const todayDiaries = db
    .prepare(
      `SELECT diary_id, content, experience_date, updated_at
         FROM diaries
        WHERE role_id = ? AND experience_date = ?
        ORDER BY occurred_at ASC, diary_id ASC`,
    )
    .all(input.roleId, today) as Array<{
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
  lines.push("【今日日记状态】");
  if (todayDiaries.length === 0) {
    lines.push("- 今天还没有写过日记。");
  } else {
    for (const row of todayDiaries) {
      const title = diaryTitle(row.content, row.experience_date);
      const preview = row.content.replace(/\s+/g, " ").trim().slice(0, 200);
      lines.push(
        `- [今天已有] diaryId=${row.diary_id}（更新于 ${row.updated_at}）标题「${title}」摘要：${preview}`,
      );
    }
  }
  if (recentPastDiaries.length > 0) {
    lines.push("【近期日记标题（前几日参考）】");
    for (const row of recentPastDiaries) {
      lines.push(
        `- [${row.experience_date}] ${diaryTitle(row.content, row.experience_date)}（diaryId=${row.diary_id}）`,
      );
    }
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
  lines.push("【今日已整理事件与日摘要】");
  if (todaySummaries.length === 0 && todayEvents.length === 0) {
    lines.push("- 今天尚未整理出长期事件或日摘要（近期对话仍在下方近期直聊中保留）。");
  } else {
    for (const s of todaySummaries) {
      const topicPart = s.topic ? `（${s.topic}）` : "";
      lines.push(
        `- [日摘要 ${s.summary_id}]${topicPart} ${s.summary.replace(/\s+/g, " ").trim().slice(0, 240)}`,
      );
    }
    for (const ev of [...todayEvents].reverse()) {
      const feeling = ev.subjective_experience
        ? `｜内心感受：${ev.subjective_experience.replace(/\s+/g, " ").trim().slice(0, 120)}`
        : "";
      lines.push(
        `- [事件 ${ev.event_id}] ${ev.title}：${ev.summary.replace(/\s+/g, " ").trim().slice(0, 220)}${feeling}`,
      );
    }
  }

  // 3) 今日近期直聊对话记录（跨普通窗口，最多 50 条、总长不超过 10,000 字符）
  const rawMessages = db
    .prepare(
      `SELECT m.sender, m.content, m.created_at, w.window_id, w.kind AS window_kind
         FROM messages m
         JOIN windows w ON w.window_id = m.window_id
        WHERE w.role_id = ?
          AND w.source <> 'nowadays-autonomy'
          AND m.deleted_at IS NULL
          AND m.is_opening = 0
          AND m.status IN ('received', 'completed', 'interrupted')
        ORDER BY m.created_at DESC, m.sequence DESC
        LIMIT 250`,
    )
    .all(input.roleId) as Array<{
      sender: string;
      content: string;
      created_at: string;
      window_id: string;
      window_kind: string;
    }>;
  const selectedMessages: string[] = [];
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
    const prefix = `- [${hhmm} ${windowTag}] ${speaker}：`;
    const budgetLeft = REFLECTION_CHAT_MAX_CHARS - totalChars - prefix.length;
    if (budgetLeft <= 0) {
      break;
    }
    if (body.length > budgetLeft) {
      if (selectedMessages.length > 0) {
        break;
      }
      body = `${body.slice(0, Math.max(1, budgetLeft - 1))}…`;
    }
    const line = `${prefix}${body}`;
    selectedMessages.push(line);
    totalChars += line.length;
  }
  lines.push("【今日直聊近期原话】");
  if (selectedMessages.length === 0) {
    lines.push("- 今天还没有发生直接对话。");
  } else {
    for (const line of selectedMessages.reverse()) {
      lines.push(line);
    }
  }

  lines.push(
    "【回顾指引】可用 memory_query({ action: 'diary', diaryId }) 看旧日记正文；如想记录或补充，可用 memory_write({ action: 'diary', mode: 'create' | 'append' | 'rewrite', diaryId?, content, eventIds? }) 新写、向今日已有 diaryId 追加一段，或在需要收束整理时重写。也可以只调用 state_update 或 autonomy_schedule 记下后续安排；若不想动笔或无需发消息，不必硬写日记，直接安静结束即可（不要用记忆回顾材料当作用户刚发来的指令）。",
  );
  return lines.join("\n");
}
