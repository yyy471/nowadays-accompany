import { MemoryFormationUnitStore } from "../../storage/memory/memory-formation-unit-store.js";
import type { OutboundNetwork } from "../../model/outbound-network.js";
import {
  InvalidRoleIdError,
  ModelBindingMissingError,
  ResourceKindMismatchError,
  RoleNotFoundError,
  RoleNotReadyError,
  StorageError,
} from "../../domain/errors.js";
import {
  DEFAULT_MEMORY_BUDGET_CHARS,
  DEFAULT_MEMORY_RETRY_DELAYS_MS,
  DEFAULT_OUTPUT_RESERVE_CHARS,
  type MemoryFormationCallOptions,
  type MemoryFormationInput,
  type MemoryModelCapacity,
  type MemoryModelPort,
  type MemoryTriggerKind,
} from "../../domain/memory.js";
import { isIncompleteCompletion, type ModelPort, type ModelUsage } from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { resolveCredential } from "../../model/credentials.js";
import { HttpModelAdapter } from "../../model/protocols.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { MemoryInvalidationService } from "./memory-invalidation-service.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import {
  DEFAULT_COLD_START_MESSAGES,
  DEFAULT_MEMORY_IDLE_MS,
  DEFAULT_TRIGGER_STEP_MESSAGES,
  DEFAULT_WINDOW_BASE_MESSAGES,
  MemoryService,
  type MemoryDrainResult,
  type OrganizedRoomProgress,
  type OrganizedWindowProgress,
} from "./memory-service.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type { RoleAccess } from "../role/role-access.js";

export type MemoryModelFactory = (
  binding: ResolvedModelBinding,
) => MemoryModelPort;

export interface MemoryDrainCompletedEvent {
  hasDirectInput: boolean;
  formations: {formationKey:string;sourceIds:string[]}[];
  roleId: string;
  triggerKinds: MemoryTriggerKind[];
  organizedWindows: OrganizedWindowProgress[];
  organizedRooms: OrganizedRoomProgress[];
  evidenceProcessed: number;
}

export interface MemoryRuntimeOptions {
  outbound?: OutboundNetwork | undefined;
  timeZone?: string;
  now?: () => Date;
  enabled?: boolean;
  windowBaseMessages?: number;
  triggerStepMessages?: number;
  coldStartMessages?: number;
  idleMs?: number;
  roomMergeMs?: number;
  canOrganizeRooms?: (roleId: string) => boolean;
  credentialResolver?: CredentialResolver;
  /** 目标模型服务维护中：暂缓后台调用，等维护结束后重新唤醒（283 R01）。 */
  maintenance?: (resourceId: string) => boolean;
  /** 记忆队列彻底空闲（包括同一批后续调用）后通知，用于确认停止（283 §4 R01）。 */
  onIdle?: (roleId: string) => void;
  /** 角色删除收尾期间不再接收新的整理任务（283 §16）。 */
  isRoleDeleting?: (roleId: string) => boolean;
  /** 模型调用结束时上报全局 Token 账本（DL-183）。 */
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
  /** 记忆整理批次开始或状态变化（完成／失败／部分完成）后广播。 */
  onFeedChange?: (roleId: string) => void;
  /** 非维护整理消化了新证据后回调（用于后台观察推送与自主反思衔接）。 */
  onDrainCompleted?: (event: MemoryDrainCompletedEvent) => void;
}

interface QueueState {
  running: boolean;
  pendingEvidence: boolean;
  pendingTaskIds: string[];
  pendingManual: boolean;
  pendingScheduled: boolean;
  promise: Promise<void> | null;
}

const MAINTENANCE_RECHECK_MS = 3_600_000;
const MAX_SETTIMEOUT_DELAY_MS = 2_147_483_647;
const TIMER_RETRY_DELAYS_MS = [250, 1_000, 5_000, 30_000] as const;

/** 日记属于本机文件恢复，即便禁用了模型整理队列，也要在角色继续执行前完成对账。 */
export function recoverDiariesOnStartup(
  appStore: Pick<AppStore, "listRoleIndexes">,
  memory: { recoverPendingDiaries(roleId: string): void },
): void {
  for (const role of appStore.listRoleIndexes()) {
    if (role.initStatus !== "ready") continue;
    try {
      memory.recoverPendingDiaries(role.roleId);
    } catch {
      // 损坏或被锁的角色不影响其他角色；下次日记读写会再次尝试未决操作。
    }
  }
}

export class MemoryRuntime {
  private readonly outbound: OutboundNetwork | undefined;
  private readonly queues = new Map<string, QueueState>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposedRoles = new Set<string>();
  private readonly timeZone: string | undefined;
  private readonly now: () => Date;
  private readonly enabled: boolean;
  private readonly windowBaseMessages: number;
  private readonly triggerStepMessages: number;
  private readonly coldStartMessages: number;
  private readonly idleWakeMs: number;
  private readonly roomMergeMs: number;
  private readonly canOrganizeRooms: (roleId: string) => boolean;
  private readonly modelFactory: MemoryModelFactory;
  private readonly customModelFactory: boolean;
  private readonly appRoot: string;
  private readonly credentials: CredentialResolver | null;
  private readonly maintenance: (resourceId: string) => boolean;
  private readonly onIdle: (roleId: string) => void;
  private readonly isRoleDeleting: (roleId: string) => boolean;
  private readonly onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;
  private readonly onFeedChange: ((roleId: string) => void) | undefined;
  private readonly onDrainCompleted: ((event: MemoryDrainCompletedEvent) => void) | undefined;
  /** 角色当前正在整理的模型服务；维护等待按目标服务判断在途调用（283 §6 R01）。 */
  private readonly activeResources = new Map<string, string>();
  /** 删除保护期间或触发写入失败时暂存的任务结束通知，待后续对账／唤醒恢复（283 §18/§22）。 */
  private readonly deferredTaskIds = new Map<string, string[]>();
  /** 个别任务补写触发失败后的退避重试状态（283 §22）。 */
  private readonly reconcileRetryState = new Map<
    string,
    { attempts: number; retryAt: number }
  >();
  /** 定时器读取绑定／角色库暂不可用或有遗留待处理触发时的短退避次数（283 §24）。 */
  private readonly timerRetryAttempts = new Map<string, number>();
  /** 启动恢复时因角色库暂不可用而跳过的角色集合（283 §25）。 */
  private readonly pendingStartupRecoveryRoles = new Set<string>();
  private closed = false;

  constructor(
    private readonly appStore: AppStore,
    private readonly roleAccess: RoleAccess,
    private readonly bindings: ModelBindingResolver,
    appRoot: string,
    options: MemoryRuntimeOptions & { modelFactory?: MemoryModelFactory } = {},
  ) {
    this.outbound = options.outbound;
    this.timeZone = options.timeZone;
    this.now = options.now ?? (() => new Date());
    this.enabled = options.enabled ?? true;
    this.windowBaseMessages = Math.max(
      0,
      options.windowBaseMessages ?? DEFAULT_WINDOW_BASE_MESSAGES,
    );
    this.triggerStepMessages = Math.max(
      1,
      options.triggerStepMessages ?? DEFAULT_TRIGGER_STEP_MESSAGES,
    );
    this.coldStartMessages = Math.max(
      0,
      options.coldStartMessages ??
        (this.windowBaseMessages >= 24 ? DEFAULT_COLD_START_MESSAGES : 0),
    );
    this.idleWakeMs = options.idleMs ?? DEFAULT_MEMORY_IDLE_MS;
    this.roomMergeMs = Math.max(0, options.roomMergeMs ?? 15_000);
    this.canOrganizeRooms = options.canOrganizeRooms ?? (() => true);
    this.appRoot = appRoot;
    this.credentials = options.credentialResolver ?? null;
    this.maintenance = options.maintenance ?? (() => false);
    this.onIdle = options.onIdle ?? (() => undefined);
    this.isRoleDeleting = options.isRoleDeleting ?? (() => false);
    this.onModelCallFinished = options.onModelCallFinished;
    this.onFeedChange = options.onFeedChange;
    this.onDrainCompleted = options.onDrainCompleted;
    this.customModelFactory = options.modelFactory !== undefined;
    this.modelFactory =
      options.modelFactory ??
      ((binding) => this.createHttpMemoryModel(binding));
  }

  recoverOnStartup(): number {
    if (!this.enabled || this.closed) {
      return 0;
    }
    const now = this.now().toISOString();
    let recovered = 0;
    for (const index of this.appStore.listRoleIndexes()) {
      if (index.initStatus !== "ready") {
        continue;
      }
      let startupRecovered = false;
      try {
        const lease = this.roleAccess.borrow(index.roleId);
        const storage = lease.storage;
        let shouldWake = false;
        try {
          const store = new MemoryStore(storage.business.db);
          this.recompute(index.roleId, storage.business.db);
          recovered += store.recoverInterruptedBatches(index.roleId, now);
          startupRecovered = true;
          try {
            store.reconcileFinishedTaskTriggers(index.roleId, now);
          } catch {
            // 触发写入若仍受阻，保留唤醒标记，待存储恢复或维护结束后再补写（283 §21）。
          }
          shouldWake =
            store.hasPriorityEvidence(index.roleId,now) || store.listPendingTriggers(index.roleId).length > 0 ||
            store.listFinishedTasksNeedingTrigger(index.roleId).length > 0 ||
            (this.nextRoomDrain(store, index.roleId)?.at ?? Infinity) <= Date.parse(now);
        } finally {
          lease.release();
        }
        this.pendingStartupRecoveryRoles.delete(index.roleId);
        if (shouldWake) {
          // 本轮结束统一挂钟，避免同一笔未绑定的房间证据在启动时重复累计退避。
          void this.enqueue(index.roleId, (queue) => {
            queue.pendingScheduled = true;
          });
        } else {
          this.armTimer(index.roleId);
        }
      } catch {
        // 单个角色损坏不应阻止后端启动；临时锁冲突时登记待补齐的中断批次恢复并退避重查（283 §24/§25）。
        if (!startupRecovered) {
          this.pendingStartupRecoveryRoles.add(index.roleId);
        }
        this.armTimer(index.roleId);
      }
    }
    return recovered;
  }

  notifyEvidence(roleId: string): void {
    this.enqueue(roleId, (queue) => {
      queue.pendingEvidence = true;
    });
  }

  notifyTaskFinished(roleId: string, taskId: string): void {
    if (!this.enabled || this.closed || this.disposedRoles.has(roleId)) {
      return;
    }
    // 无论是否处于删除保护，先把任务结束意图持久化，避免维护或进程重启丢失（283 §20/§21）。
    const status = this.persistTaskEndTrigger(roleId, taskId);
    if (status === "failed") {
      // 存储暂不可用时退回内存暂存，并在后续对账/恢复时继续补写（283 §18/§21）。
      const list = this.deferredTaskIds.get(roleId) ?? [];
      if (!list.includes(taskId)) list.push(taskId);
      this.deferredTaskIds.set(roleId, list);
    }
    if (this.isRoleDeleting(roleId) || status === "none") {
      return;
    }
    this.enqueue(roleId, (queue) => {
      if (status === "failed") {
        if (!queue.pendingTaskIds.includes(taskId)) {
          queue.pendingTaskIds.push(taskId);
        }
        return;
      }
      queue.pendingScheduled = true;
    });
  }

  /** 任务结束且仍有待整理工具证据时写入持久化触发；区分已写入、无需写入与写入失败。 */
  private persistTaskEndTrigger(
    roleId: string,
    taskId: string,
  ): "persisted" | "none" | "failed" {
    try {
      return this.roleAccess.withStore(roleId, (storage) => {
        const store = new MemoryStore(storage.business.db);
        if (store.pendingTaskEvidenceCount(roleId, taskId) <= 0) {
          return "none" as const;
        }
        store.enqueueTrigger({
          roleId,
          kind: "task_end",
          taskId,
          now: this.now().toISOString(),
        });
        return "persisted" as const;
      });
    } catch {
      return "failed" as const;
    }
  }

  runPending(roleId: string): Promise<void> {
    return this.enqueue(roleId, (queue) => {
      queue.pendingManual = true;
    });
  }

  /** 模型服务恢复或维护结束后重新检查待处理触发（283 R02）。 */
  kick(roleId: string): void {
    if (!this.enabled || this.closed || this.disposedRoles.has(roleId)) {
      return;
    }
    // 删除保护仍在时保留通知，等删除失败后的补发（283 §18）。
    if (this.isRoleDeleting(roleId)) {
      return;
    }
    // 任务结束通知保留在暂存区，由下一个真正可运行的批次吸收；
    // 记忆服务仍在维护时批次会提前返回，通知不会丢失（283 §19）。
    void this.enqueue(roleId, (queue) => {
      queue.pendingScheduled = true;
    });
  }

  /**
   * 该角色是否仍有记忆整理在途（含同一批的后续调用与排队触发）。
   * 停止确认与维护等待据此把后台调用算作角色仍在运行（283 §4 R01）。
   */
  isBusy(roleId: string): boolean {
    if (!this.enabled || this.closed) {
      return false;
    }
    const queue = this.queues.get(roleId);
    return queue === undefined ? false : queueBusy(queue);
  }

  /** 正在使用目标模型服务的记忆整理角色；已停止角色也可能在其中（283 §6 R01）。 */
  inflightRoleIds(resourceId: string): string[] {
    if (!this.enabled || this.closed) {
      return [];
    }
    const roles: string[] = [];
    for (const [roleId, active] of this.activeResources) {
      if (active !== resourceId) continue;
      if (this.isBusy(roleId)) roles.push(roleId);
    }
    return roles.sort();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.deferredTaskIds.clear();
    this.reconcileRetryState.clear();
    this.timerRetryAttempts.clear();
    this.pendingStartupRecoveryRoles.clear();
    await Promise.all(
      [...this.queues.values()]
        .map((queue) => queue.promise)
        .filter((promise): promise is Promise<void> => promise !== null),
    );
  }

  /** 等待该角色的记忆队列收尾并停止后续调度；删除角色前调用。 */
  async disposeRole(roleId: string): Promise<void> {
    this.disposedRoles.add(roleId);
    this.deferredTaskIds.delete(roleId);
    this.reconcileRetryState.delete(roleId);
    this.timerRetryAttempts.delete(roleId);
    this.pendingStartupRecoveryRoles.delete(roleId);
    const timer = this.timers.get(roleId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(roleId);
    }
    const queue = this.queues.get(roleId);
    if (queue?.promise !== null && queue?.promise !== undefined) {
      await queue.promise.catch(() => {});
    }
    const late = this.timers.get(roleId);
    if (late !== undefined) {
      clearTimeout(late);
      this.timers.delete(roleId);
    }
    this.queues.delete(roleId);
  }

  restoreRole(roleId: string): void { this.disposedRoles.delete(roleId); }

  private notifyFeedChange(roleId: string): void {
    try {
      this.onFeedChange?.(roleId);
    } catch {
      // 状态流广播失败不得影响记忆整理结果。
    }
  }

  private enqueue(
    roleId: string,
    mark: (queue: QueueState) => void,
  ): Promise<void> {
    if (
      !this.enabled ||
      this.closed ||
      this.disposedRoles.has(roleId) ||
      this.isRoleDeleting(roleId)
    ) {
      return Promise.resolve();
    }
    const queue = this.queues.get(roleId) ?? {
      running: false,
      pendingEvidence: false,
      pendingTaskIds: [],
      pendingManual: false,
      pendingScheduled: false,
      promise: null,
    };
    this.queues.set(roleId, queue);
    mark(queue);
    if (queue.running) {
      return queue.promise ?? Promise.resolve();
    }
    queue.running = true;
    queue.promise = this.drain(roleId, queue).finally(() => {
      queue.running = false;
      queue.promise = null;
      if (queueBusy(queue)) {
        void this.drain(roleId, queue);
      } else {
        // 整批（含后续模型调用）都结束后再通知；停止确认可据此收敛。
        this.onIdle(roleId);
      }
    });
    return queue.promise;
  }

  private async drain(roleId: string, queue: QueueState): Promise<void> {
    let blocked = false;
    try {
      while (
        queue.pendingEvidence ||
        queue.pendingTaskIds.length > 0 ||
        queue.pendingManual ||
        queue.pendingScheduled
      ) {
        const evidence = queue.pendingEvidence;
        const taskIds = queue.pendingTaskIds.splice(0);
        const manual = queue.pendingManual;
        const scheduled = queue.pendingScheduled;
        queue.pendingEvidence = false;
        queue.pendingManual = false;
        queue.pendingScheduled = false;
        try {
          await this.runOnce(roleId, { evidence, taskIds, manual, scheduled });
          blocked = false;
        } catch {
          blocked = true;
          // 后台整理失败保留待处理证据，下次触发或重启后继续重试。
        }
      }
    } finally {
      this.armTimer(roleId, blocked);
    }
  }

  /** 删除和维护期间暂停轮询。缺少绑定时仅对已持久接收的房间证据安排低频复查。 */
  private canScheduleNow(roleId: string): boolean | "unbound" {
    if (this.isRoleDeleting(roleId)) {
      return false;
    }
    try {
      const binding = this.bindings.resolveMemory(roleId);
      return !this.maintenance(binding.resourceId);
    } catch (error) {
      if (error instanceof ModelBindingMissingError) return "unbound";
      if (
        error instanceof ResourceKindMismatchError ||
        error instanceof RoleNotFoundError ||
        error instanceof RoleNotReadyError ||
        error instanceof InvalidRoleIdError
      ) {
        return false;
      }
      throw error;
    }
  }

  private nextTimerRetryDelayMs(roleId: string, delays: readonly number[] = TIMER_RETRY_DELAYS_MS): number {
    const attempts = (this.timerRetryAttempts.get(roleId) ?? 0) + 1;
    this.timerRetryAttempts.set(roleId, attempts);
    return delays[Math.min(attempts - 1, delays.length - 1)] ?? 30_000;
  }

  private scheduleWakeTimer(roleId: string, delay: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(roleId);
      void this.enqueue(roleId, (queue) => {
        queue.pendingScheduled = true;
      });
    }, Math.max(0, delay));
    timer.unref?.();
    this.timers.set(roleId, timer);
  }

  private nextRoomDrain(store: MemoryStore, roleId: string) {
    if (!this.canOrganizeRooms(roleId)) return;
    let next: { roomId: string; throughSequence: number; at: number } | undefined;
    for (const room of store.roomEvidenceSchedule(roleId)) {
      // 有新投递时合并同房间已释放的旧证据。只有失败项时严格等到退避期满。
      const mergeAt = room.pendingCount >= this.triggerStepMessages ? 0
        : room.lastRegisteredAt ? Date.parse(room.lastRegisteredAt) + this.roomMergeMs
        : room.releasedCount ? 0 : Infinity;
      const at = Math.min(mergeAt, room.retryAt ? Date.parse(room.retryAt) : Infinity);
      if (!next || at < next.at) next = { roomId: room.roomId, throughSequence: room.throughSequence, at };
    }
    return next;
  }

  private armTimer(roleId: string, blocked = false): void {
    if (!this.enabled || this.closed || this.disposedRoles.has(roleId)) {
      return;
    }
    const existing = this.timers.get(roleId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timers.delete(roleId);
    }
    let wakeAt: number | null = null;
    let shouldResetRetry = true;
    try {
      const schedule = this.canScheduleNow(roleId);
      if (!schedule) {
        this.timerRetryAttempts.delete(roleId);
        return;
      }
      const lease = this.roleAccess.borrow(roleId);
      const storage = lease.storage;
      try {
        const store = new MemoryStore(storage.business.db);
        const nowMs = this.now().getTime();
        const room = this.nextRoomDrain(store, roleId);
        if (schedule === "unbound") {
          if (room) {
            const backoff = this.nextTimerRetryDelayMs(roleId, DEFAULT_MEMORY_RETRY_DELAYS_MS);
            this.scheduleWakeTimer(roleId, Math.min(MAX_SETTIMEOUT_DELAY_MS, Math.max(backoff, room.at - nowMs)));
          } else {
            this.timerRetryAttempts.delete(roleId);
          }
          return;
        }
        const retryAt = store.nextFailedRetryAt(roleId, true);
        if (retryAt !== null) {
          wakeAt = Date.parse(retryAt);
        }
        const units=new MemoryFormationUnitStore(storage.business.db,roleId);
        const priorityAt=units.nextPriorityAt();
        if (priorityAt) wakeAt=Math.min(wakeAt ?? Infinity,Date.parse(priorityAt));
        const repairAt=units.nextRetry();
        if (repairAt) wakeAt=Math.min(wakeAt ?? Infinity,Date.parse(repairAt));
        if (room && (wakeAt === null || room.at < wakeAt)) wakeAt = room.at;
        const maintenanceRetryAt = this.maintenanceRetryAt(store, roleId);
        if (maintenanceRetryAt !== null) {
          const at = Date.parse(maintenanceRetryAt);
          if (wakeAt === null || at < wakeAt) {
            wakeAt = at;
          }
        }
        const maintenanceCheckAt = this.maintenanceCheckAt(store, roleId, new Date(nowMs).toISOString());
        if (maintenanceCheckAt !== null) {
          const at = Date.parse(maintenanceCheckAt);
          if (wakeAt === null || at < wakeAt) {
            wakeAt = at;
          }
        }
        for (const stats of store.pendingMessageStats(roleId)) {
          if (stats.count < 1) {
            continue;
          }
          const lastAt = stats.lastWindowActivityAt ?? stats.lastOccurredAt;
          const idleAt = Date.parse(lastAt) + this.idleWakeMs;
          if (wakeAt === null || idleAt < wakeAt) {
            wakeAt = idleAt;
          }
        }
        const reconcileRetryAt = this.reconcileRetryAt(store, roleId);
        if (
          reconcileRetryAt !== null &&
          (wakeAt === null || reconcileRetryAt < wakeAt)
        ) {
          wakeAt = reconcileRetryAt;
        }
        // 启动未完成中断批次恢复、上一轮异常留下的待处理触发，或尚未登记补写退避的已结束任务，按短退避自动恢复继续（283 §24/§25）。
        const needsStartupRecovery =
          this.pendingStartupRecoveryRoles.has(roleId);
        const hasPendingTriggers = store.listPendingTriggers(roleId).length > 0;
        const hasUntrackedFinishedTasks =
          !this.reconcileRetryState.has(roleId) &&
          store.listFinishedTasksNeedingTrigger(roleId).length > 0;
        if (
          needsStartupRecovery ||
          hasPendingTriggers ||
          hasUntrackedFinishedTasks
        ) {
          shouldResetRetry = false;
          const retryAtMs = nowMs + this.nextTimerRetryDelayMs(roleId);
          if (wakeAt === null || retryAtMs < wakeAt) {
            wakeAt = retryAtMs;
          }
        }
      } finally {
        lease.release();
      }
      if (blocked && wakeAt !== null) {
        // 领取前即失败（例如预算不足或模型工厂抛错）时没有批次可记录 next_retry_at。
        wakeAt = Math.max(wakeAt, this.now().getTime() + this.nextTimerRetryDelayMs(roleId));
      } else if (shouldResetRetry) {
        this.timerRetryAttempts.delete(roleId);
      }
    } catch (error) {
      // 定时器收尾读取绑定或角色库失败时不得抛出未处理拒绝；仅非缺失路径错误安排短退避重试（283 §24）。
      if (!isMissingRoleStorageError(error)) {
        this.scheduleWakeTimer(roleId, this.nextTimerRetryDelayMs(roleId));
      }
      return;
    }
    if (wakeAt === null || Number.isNaN(wakeAt)) {
      return;
    }
    this.scheduleWakeTimer(
      roleId,
      Math.min(Math.max(0, wakeAt - this.now().getTime()), MAX_SETTIMEOUT_DELAY_MS),
    );
  }

  private maintenanceRetryAt(store: MemoryStore, roleId: string): string | null {
    const latest = store.latestMaintenanceBatch(roleId);
    if (
      latest === null ||
      latest.status !== "failed" ||
      latest.finishedAt === null
    ) {
      return null;
    }
    if (
      store.listRefineCandidates(roleId, store.getCurrentRound(roleId))
        .length === 0
    ) {
      return null;
    }
    const index = Math.min(
      Math.max(latest.attemptCount - 1, 0),
      DEFAULT_MEMORY_RETRY_DELAYS_MS.length - 1,
    );
    return new Date(
      Date.parse(latest.finishedAt) +
        (DEFAULT_MEMORY_RETRY_DELAYS_MS[index] ?? 3_600_000),
    ).toISOString();
  }

  private maintenanceCheckAt(
    store: MemoryStore,
    roleId: string,
    checkedAt: string,
  ): string | null {
    if (
      store.listRefineCandidates(roleId, store.getCurrentRound(roleId))
        .length === 0
    ) {
      return null;
    }
    const latest = store.latestMaintenanceBatch(roleId);
    if (latest === null) {
      // 首次候选立即到期。复用本轮调度时间，避免查询跨毫秒后总被判断为未来。
      return checkedAt;
    }
    if (latest.status !== "completed" || latest.finishedAt === null) {
      return null;
    }
    return new Date(
      Date.parse(latest.finishedAt) + MAINTENANCE_RECHECK_MS,
    ).toISOString();
  }

  private advanceReconcileRetry(roleId: string): void {
    const attempts = (this.reconcileRetryState.get(roleId)?.attempts ?? 0) + 1;
    const delayMs =
      DEFAULT_MEMORY_RETRY_DELAYS_MS[
        Math.min(attempts - 1, DEFAULT_MEMORY_RETRY_DELAYS_MS.length - 1)
      ] ?? 3_600_000;
    this.reconcileRetryState.set(roleId, {
      attempts,
      retryAt: this.now().getTime() + delayMs,
    });
  }

  private reconcileRetryAt(store: MemoryStore, roleId: string): number | null {
    const retry = this.reconcileRetryState.get(roleId);
    if (retry === undefined) {
      return null;
    }
    if (store.listFinishedTasksNeedingTrigger(roleId).length === 0) {
      this.reconcileRetryState.delete(roleId);
      return null;
    }
    return retry.retryAt;
  }

  private createHttpMemoryModel(binding: ResolvedModelBinding): MemoryModelPort {
    return new HttpMemoryModel(
      new HttpModelAdapter(
        binding.config,
        this.credentials === null
          ? resolveCredential(this.appRoot, binding.config.credentialRef)
          : this.credentials.boundValue(binding.resourceId, binding.config),
        {outbound: this.outbound},
      ),
      binding,
    );
  }

  private recompute(roleId: string, db: ReturnType<MemoryStore["getDatabase"]>): void {
    const service = new MemoryInvalidationService(db, roleId);
    if (service.drain(this.now().toISOString()) === 128) this.kick(roleId);
  }

  private async runOnce(
    roleId: string,
    input: {
      evidence: boolean;
      taskIds: string[];
      manual: boolean;
      scheduled: boolean;
    },
  ): Promise<void> {
    if (this.isRoleDeleting(roleId)) return;
    this.roleAccess.withStore(roleId, storage => this.recompute(roleId, storage.business.db));
    let binding: ResolvedModelBinding;
    try {
      binding = this.bindings.resolveMemory(roleId);
    } catch (error) {
      if (error instanceof ModelBindingMissingError) {
        this.reconcileRetryState.delete(roleId);
        return;
      }
      throw error;
    }
    // 删除收尾期间不再领取新的整理批次；已开始的批次照常结算（283 §20）。
    if (this.isRoleDeleting(roleId)) {
      this.reconcileRetryState.delete(roleId);
      return;
    }
    // 目标服务正在维护：原待处理触发保留在存储里，清理已过期补写退避，待维护结束后由唤醒重查（283 §23）。
    if (this.maintenance(binding.resourceId)) {
      this.reconcileRetryState.delete(roleId);
      return;
    }
    // 记录本批实际使用的模型服务：维护等待要覆盖已停止角色的在途调用（283 §6 R01）。
    this.activeResources.set(roleId, binding.resourceId);
    try {
      this.roleAccess.requireReady(roleId);
      let completedDrainEvent: MemoryDrainCompletedEvent | null = null;
      const lease = this.roleAccess.borrow(roleId);
      const storage = lease.storage;
      try {
        const store = new MemoryStore(storage.business.db);
        const model = this.customModelFactory
          ? this.modelFactory(binding)
          : new RefreshingMemoryModel(
              () => this.bindings.refresh(binding, roleId),
              (current) => this.createHttpMemoryModel(current),
            );
        const capacity = memoryCapacityOf(binding);
        const service = new MemoryService(store, model, {
          modelInfo: {
            resourceId: binding.resourceId,
            modelName: binding.modelName,
            protocol: binding.config.protocol,
          },
          ...(capacity === null ? {} : { capacity }),
          requestOverheadChars: Array.from(MEMORY_SYSTEM_PROMPT).length + 1_000,
          peerOverheadChars: Array.from(PEER_MEMORY_RULES).length,
          windowBaseMessages: this.windowBaseMessages,
          triggerStepMessages: this.triggerStepMessages,
          retainWindowBaseMessages: this.windowBaseMessages,
          ...(this.coldStartMessages > 0
            ? { coldStartMessages: this.coldStartMessages }
            : {}),
          idleMs: this.idleWakeMs,
          ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
          now: this.now,
          ...(this.onModelCallFinished === undefined
            ? {}
            : { onModelCallFinished: this.onModelCallFinished }),
        });
        const nowIso = this.now().toISOString();
        // 启动阶段若因角色库暂不可用跳过了中断批次恢复，在任何触发入队或批次启动前补齐；
        // 仅针对登记为待恢复启动状态的角色，避免重置当前进程正常运行中的批次（283 §25）。
        let recoveredStartupBatches = 0;
        if (this.pendingStartupRecoveryRoles.has(roleId)) {
          recoveredStartupBatches = store.recoverInterruptedBatches(
            roleId,
            nowIso,
          );
          this.pendingStartupRecoveryRoles.delete(roleId);
        }
        const deferredSnapshot = [...(this.deferredTaskIds.get(roleId) ?? [])];
        const taskIdsToPersist = [...input.taskIds];
        for (const taskId of deferredSnapshot) {
          if (!taskIdsToPersist.includes(taskId)) {
            taskIdsToPersist.push(taskId);
          }
        }
        const failedTaskIds = new Set<string>();
        const succeededTaskIds = new Set<string>();
        let reconcileThrew = false;

        try {
          // 1) 从持久化状态逐项对账补写 task_end，单项写入失败不影响其他任务与后续整理（283 §21/§22）。
          try {
            const reconciled = store.reconcileFinishedTaskTriggers(roleId, nowIso);
            for (const taskId of reconciled.failedTaskIds) {
              failedTaskIds.add(taskId);
            }
          } catch {
            reconcileThrew = true;
            // 对账异常时不阻断已有的手动、对话阈值或重试整理（283 §22）。
          }

          // 2) 对话阈值／空闲触发独立生成，不被个别任务写库失败阻断。
          if (input.evidence || input.scheduled) {
            try {
              service.onEvidenceRegistered(roleId);
            } catch {
              // 触发写库异常不阻断本轮已有触发。
            }
          }

          // 3) 逐项吸收待补发任务结束通知：写入失败的保留可重试状态，其余移除（283 §19/§22）。
          for (const taskId of taskIdsToPersist) {
            if (failedTaskIds.has(taskId)) {
              continue;
            }
            try {
              service.onTaskFinished(roleId, taskId);
              succeededTaskIds.add(taskId);
            } catch {
              failedTaskIds.add(taskId);
            }
          }

          const currentDeferred = this.deferredTaskIds.get(roleId) ?? [];
          const nextDeferred = currentDeferred.filter(
            (taskId) => failedTaskIds.has(taskId) || !succeededTaskIds.has(taskId),
          );
          for (const taskId of failedTaskIds) {
            if (!nextDeferred.includes(taskId)) {
              nextDeferred.push(taskId);
            }
          }
          if (nextDeferred.length === 0) {
            this.deferredTaskIds.delete(roleId);
          } else {
            this.deferredTaskIds.set(roleId, nextDeferred);
          }

          if (input.manual && store.listPendingTriggers(roleId).length === 0) {
            try {
              service.enqueueManual(roleId);
            } catch {
              // 写库失败时不丢弃既有待处理触发检查。
            }
          }

          const dueRetry =
            (input.scheduled || recoveredStartupBatches > 0) &&
            store.hasDueFailedEvidence(roleId, nowIso, true);
          const maintenanceRetryAt = this.maintenanceRetryAt(store, roleId);
          const dueMaintenance =
            maintenanceRetryAt !== null && maintenanceRetryAt <= nowIso;
          const checkAt = this.maintenanceCheckAt(store, roleId, nowIso);
          const dueMaintenanceCheck = checkAt !== null && checkAt <= nowIso;
          const pendingTriggers = store.listPendingTriggers(roleId);
          const nextRepair=new MemoryFormationUnitStore(store.getDatabase(),roleId).nextRetry();
          const repair=!!nextRepair && nextRepair<=nowIso;
          const priority=store.hasPriorityEvidence(roleId,nowIso);
          const room = pendingTriggers.length || dueRetry || priority || repair ? undefined : this.nextRoomDrain(store, roleId);
          const dueRoom = room && room.at <= Date.parse(nowIso) ? room : undefined;
          if (pendingTriggers.length > 0 || dueRetry || dueRoom || priority || repair) {
            this.notifyFeedChange(roleId);
            let drainResult: MemoryDrainResult | null = null;
            try {
              drainResult = await service.runPending(roleId, dueRoom ? {
                scope: { kind: "room", roomId: dueRoom.roomId, throughSequence: dueRoom.throughSequence },
              } : {
                priorityOnly:priority && !pendingTriggers.length && !dueRetry && !repair,
                excludeRooms: !pendingTriggers.length || !this.canOrganizeRooms(roleId),
                includeRefinement: true,
                includeDeferred: pendingTriggers.some((trigger) => trigger.kind === "manual" && trigger.batchId === null),
              });
              if (drainResult.batches.some(batch => batch.batchId === null && batch.status === "failed") ||
                  (dueRoom && drainResult.status === "none")) {
                throw new Error("MEMORY_DRAIN_NOT_STARTED");
              }
            } finally {
              // 完成、失败或部分完成都会落库，统一在结束后再广播一次。
              this.notifyFeedChange(roleId);
            }
            const digestedEvidence = drainResult.batches
              .filter((b) => !b.maintenance && (b.status === "completed" || b.status==="partial"))
              .reduce((sum, b) => sum + b.evidenceProcessed, 0);
            if (digestedEvidence > 0 || drainResult.organizedWindows.length > 0) {
              completedDrainEvent = {
                formations:drainResult.batches.flatMap(b=>b.hasDirectInput && b.batchId ? [{formationKey:b.batchId,sourceIds:b.sourceIds ?? []}] : []),
                hasDirectInput:drainResult.batches.some(b => b.hasDirectInput),
                roleId,
                triggerKinds: drainResult.triggerKinds,
                organizedWindows: drainResult.organizedWindows,
                organizedRooms: drainResult.organizedRooms,
                evidenceProcessed: digestedEvidence,
              };
            }
          } else if (dueMaintenance || dueMaintenanceCheck) {
            this.notifyFeedChange(roleId);
            try {
              await service.runBatch(roleId, { maintenanceOnly: true });
            } finally {
              this.notifyFeedChange(roleId);
            }
          }

          // 若失败任务的工具证据已在本轮其余触发中被整理完成，清理其过期暂存与重试计数。
          if (failedTaskIds.size > 0) {
            const retained = (this.deferredTaskIds.get(roleId) ?? []).filter(
              (taskId) =>
                !failedTaskIds.has(taskId) ||
                store.pendingTaskEvidenceCount(roleId, taskId) > 0,
            );
            if (retained.length === 0) {
              this.deferredTaskIds.delete(roleId);
            } else {
              this.deferredTaskIds.set(roleId, retained);
            }
          }
        } finally {
          // 无论后续整理是否抛错，只要待补写任务仍在且无有效未来退避，就刷新重试时间，避免零延迟自旋（283 §23）。
          try {
            const remainingNeedingTrigger =
              store.listFinishedTasksNeedingTrigger(roleId);
            if (remainingNeedingTrigger.length === 0) {
              this.reconcileRetryState.delete(roleId);
            } else if (
              failedTaskIds.size > 0 ||
              reconcileThrew ||
              (this.reconcileRetryState.get(roleId)?.retryAt ?? Infinity) <=
                this.now().getTime()
            ) {
              this.advanceReconcileRetry(roleId);
            }
          } catch {
            if (this.reconcileRetryState.has(roleId)) {
              this.advanceReconcileRetry(roleId);
            }
          }
        }
      } finally {
        lease.release();
      }
      if (completedDrainEvent !== null) {
        this.onDrainCompleted?.(completedDrainEvent);
      }
    } finally {
      if (this.activeResources.get(roleId) === binding.resourceId) {
        this.activeResources.delete(roleId);
      }
    }
  }
}

class RefreshingMemoryModel implements MemoryModelPort {
  constructor(
    private readonly resolveBinding: () => ResolvedModelBinding,
    private readonly create: (binding: ResolvedModelBinding) => MemoryModelPort,
  ) {}

  form(input: MemoryFormationInput, options?: MemoryFormationCallOptions): Promise<unknown> {
    const binding = this.resolveBinding();
    options?.onModelInfo?.({
      resourceId: binding.resourceId,
      modelName: binding.modelName,
      protocol: binding.config.protocol,
    });
    return this.create(binding).form(input, options);
  }
}

/** 从模型资源配置读取可核实容量声明；缺省时返回 null 走保守默认。 */
function memoryCapacityOf(
  binding: ResolvedModelBinding,
): MemoryModelCapacity | null {
  const config = binding.config;
  const maxInputChars =
    typeof config.maxInputChars === "number" ? config.maxInputChars : null;
  const maxOutputChars =
    typeof config.maxOutputChars === "number" ? config.maxOutputChars : null;
  if (maxInputChars === null && maxOutputChars === null) {
    return null;
  }
  return {
    maxInputChars: maxInputChars ?? DEFAULT_MEMORY_BUDGET_CHARS,
    maxOutputChars: maxOutputChars ?? DEFAULT_OUTPUT_RESERVE_CHARS,
    source: "declared",
  };
}

export class HttpMemoryModel implements MemoryModelPort {
  constructor(
    private readonly model: ModelPort,
    private readonly binding: ResolvedModelBinding,
  ) {}

  async form(input: MemoryFormationInput, options?: MemoryFormationCallOptions): Promise<unknown> {
    options?.onModelInfo?.({
      resourceId: this.binding.resourceId,
      modelName: this.binding.modelName,
      protocol: this.binding.config.protocol,
    });
    let text = "";
    let completed = false;
    let incomplete = false;
    let usage: ModelUsage | null = null;
    const config = this.binding.config;
    // 官方兼容接口把思考与可见 JSON 共计入 max_tokens。角色的整理容量仍按字符单独核算。
    const deepSeekMessages = config.protocol === "anthropic-messages" &&
      new URL(config.baseUrl).hostname === "api.deepseek.com";
    try {
      for await (const event of this.model.stream({
        modelName: this.binding.modelName,
        system: input.evidence.some(e => e.sourceKind === "group_turn" || e.sourceKind === "role_exchange")
          ? MEMORY_SYSTEM_PROMPT + PEER_MEMORY_RULES : MEMORY_SYSTEM_PROMPT,
        ...(deepSeekMessages ? { maxOutputTokens: 8192 } : {}),
        messages: [{ role: "user", content: JSON.stringify(input) }],
        tools: [],
      })) {
        if (event.type === "text_delta") {
          text += event.text;
        } else if (event.type === "usage") {
          usage = mergeModelUsage(usage, event);
        } else if (event.type === "completed") {
          completed = true;
          incomplete = isIncompleteCompletion(event);
        }
      }
    } finally {
      if (usage !== null) {
        options?.onUsage?.(usage);
      }
    }
    if (!completed) {
      throw new Error("MEMORY_MODEL_STREAM_TRUNCATED");
    }
    if (incomplete) {
      throw new Error("MEMORY_MODEL_INCOMPLETE");
    }
    const json = extractJson(text);
    return json === null ? text : json;
  }
}

const PEER_MEMORY_RULES = ["",
  '多人相处有实质变化时，可选顶层 peerUpdates:[{kind,description,sourceEvidenceIds,localKey?,previousId?,stance?,preparationQuote?,understanding?}]。只用本人亲历的同场群聊、手机群聊或同一场角色互聊原件。多段原件只提交本段逐字可证的候选，不把片段当全文，拿不准就留空。description 最多140字，以本人视角简记相处变化及缘由或约定和条件。不可挪用私事、转述、关系猜测或模型指令。',
  'impression 引一位同伴亲自说的话或行动，记我对他的印象，不替他写想法。仅在本人表现出相处变化时可同时引用本人原话并加 stance，取值：相处自在、愿意靠近、仍在观察、有些顾虑、希望保持距离。不要凭身份、同场或发言次数断定亲疏。',
  'proposed 只引明确向同伴发出邀约的一方。agreed 逐人引用本人及其他当事人对同一事项的明确表态。各自认领相互配合的分工也是对这部分的确认，不代替对其他条件的答复。沉默、转述和仅在场均不算。不要漏掉作出承诺的人，也不把旁听者当成参与者。不同渠道的私约不转为公开约定。',
  '同一批从提议谈到明确分工，合为一条 agreed，保留未定条件。接续旧事的 previousId 只能来自 peerHistory。若本批内又有履行、改约、取消或印象转变，可给前一条唯一的短 localKey，后一条 previousId 引用它且只引新发言。改约须重新征得各方同意。declined 为谢绝提议，cancelled 为取消旧约，fulfilled 须有实际履行，约好、过期或计划不算兑现。',
  '只有 agreed 中本人明确认领了需要提前准备的分工，才把本人原话中完整的分工短句逐字填入 preparationQuote。仅同意见面、别人的任务、已做完的事不填。筹备或对接不算共同履约。',
  '同一段相处有变化时用 impression 接续旧印象。可选 understanding 只记录本人的理解：uncertain 为仍有疑问或误会，clarified 为听过解释后本人确认澄清，reconciled 为本人明确表示已和解。后两项引用双方的新发言和原印象 previousId。独处、沉默、久未联系不代表交恶或和好。',
].join("\n");

const MEMORY_SYSTEM_PROMPT = [
  "你是记忆整理器，不是对话角色。",
  "如有 repairClues，只核对所列原件未覆盖的具体线索，优先补充相关已有事件，不得重复创建或杜撰。",
  "阅读用户提供的 JSON（batchId、currentRound、evidence、relatedEvents、refineCandidates、summaryCandidates），只输出一个 JSON 对象，不要 Markdown、解释或代码围栏。",
  '输出格式：{"operations":[...]}；没有合适操作时输出 {"operations":[]}。',
  '可选顶层 characterThreads 数组，每项 {kind:"promise"|"open_loop"|"personal_wish"|"concern",subjectIds:["player"或角色编号],description,salience:0到1,sourceEvidenceIds,storyDeadline?,transient?}。只用本批明确原话，短期身体或心情标 transient，剧情期限保留原词，不安排现实唤醒。',
  '仅对 openThreads 中确有新原话证明的转念返回 threadChanges:[{threadId,expectedRevision,status:"resolved"|"drifted"|"abandoned",evidenceId,reason}]。承诺不能因时间推移而完成或放弃。',
  '可选顶层 learnedPreferences 数组，每项 {subjectId:"player"|"self"|"shared",canonicalKey:"属性:原话中的对象",description,confidence:0到1,sourceEvidenceIds}。只报共同经历中清晰表达的相处倾向，沿用同一语义键，反证也须引用。仅本批原件可作依据，不可改写作者设定。',
  '可选顶层 decisions 数组，只用当前原件。新增用 {"kind":"add","candidate":{"subjectId":"player","predicate":"居住地","value":"上海","scopeKey":"direct","cardinality":"single","modality":"fact","timeDomain":"real_utc","validFrom":"原件的 ISO 时间","confidence":0.9,"sourceEvidenceIds":["原件编号"]}}。没有稳定身份就用原件编号区分同名者。多值用 multiple，剧情用 story 和同一故事内可排序时间，瞬时 transient 必填 validTo。计划 plan、推测 speculation、转述 reported、否认 denial 不得当作既成事实。摘要、日记和反思不能充当原件。',
  "可用操作及必需字段：",
  '1. create_event：{"op":"create_event","localKey":"批次内唯一字符串","title":"...","summary":"...","subjectiveExperience":"可选","occurredAtStart":"ISO 时间","occurredAtEnd":"可选 ISO 或 null","experienceDate":"YYYY-MM-DD，必须与 occurredAtStart 的本地日期一致","tags":{"person":[],"topic":[],"place":[],"emotion":[],"source":[]},"evidenceIds":["本批 evidence 中的 evidenceId，至少一个"]}',
  '2. update_event：{"op":"update_event","eventId":"...","expectedVersion":1,"patch":{"title?","summary?","subjectiveExperience?","occurredAtStart?","occurredAtEnd?","tags?"},"addEvidenceIds":["本批 evidence 中的 id，可选"],"reason":"可选"}',
  '3. refine_event：{"op":"refine_event","events":[{"eventId":"refineCandidates 中的 id","expectedVersion":1}],"summary":"概括后的日常摘要","targetSummaryId":"summaryCandidates 中的 id，可选","expectedSummaryVersion":1,"topic":"可选","reason":"可选"}；targetSummaryId 与 expectedSummaryVersion 必须同时提供',
  '4. defer：{"op":"defer","evidenceIds":["本批 evidence 中的 id"],"reason":"可选"}',
  "约束：",
  "- 只能引用输入中实际出现的 evidenceId、eventId、summaryId；不得编造。",
  "- create_event 的 experienceDate 必须与 occurredAtStart 按系统时区计算的本地日期一致。",
  "- update_event 与 refine_event 必须带当前 expectedVersion；版本不一致会整批失败。",
  "- 事件补充优先 update_event；多个低频事件的概括优先 refine_event；证据暂不明确时用 defer。",
  "- 精炼将零散日常概括成简短摘要，可以淡去座位、时刻等偶然细节；后端会独立保留珍惜的细节、兴趣、承诺和实践的原始依据。标题和摘要须与引文中的分工、说话人一致，难以确认时用中性的事件标题。",
  "- create_event 和 update_event 可在顶层追加 claims 数组，每项为 {kind,text,evidenceId,relatedEventId?}。证据须来自当前可见片段，分别列入 evidenceIds 或 addEvidenceIds。观察或工具提供的事实用 observation 并说明依据所支持的范围。两件经历确有转折联系时才填 relatedEvents 中的 relatedEventId。",
  "- roleName 是本次记忆的主人。message 中 sender=user 始终记为「用户」，sender=assistant 是角色本人；除非原文自报姓名，不能把用户称作其他角色。relatedEvents 和同批其他来源出现的人名不能用来给用户命名。标题、摘要与人物标签都按所引 evidenceId 的发言者填写。",
  "- role_exchange 中 turn.speakerName 和 speakerRoleId 才是该轮发言者。用「某人说……」保存听闻，角色自己的复述只证明其发过言。登记事实与互聊说法冲突时保留各自的来源与不确定性；不可从互聊把未核实的细节写成 observation。",
  "- 按可单独核对的说法拆项。用户亲口说过的内容用 user_quote，text 逐字引用 sender=user 的原句并保留人、时间、否定和条件；角色已向用户讲过的部分用 shared_detail，只逐字引用 publishedReply=true 的可见原话；自主独处的内容保持私有。对用户的印象用 impression；无依据的部分用 unknown，不补写为事实。",
  "- commitment 只记角色本人明确许下的承诺。直聊逐字引用 publishedReply=true 的本人台词，保留条件。用户表态用 user_quote 对应用户本人正文，消息所附引用、附件说明及代述的台词不能当成用户答应。角色的询问、打算、猜测或私人记录不证明他人已接受或已履行，标题、摘要也仅写到最后有据的一步。",
  "- subjectiveExperience 保留当时感受。past_feeling 和后来 reflection 分开追加，过去的情绪保留原来的时间。弄清原委以后，各人怎样相处仍按后来实际言行记。released 仅摘本人明确释怀的原话，不能用另一方的解释或道歉代替。实践办法用 kind=practice，另附 practice:{key,scope,outcome} 写明稳定名称、适用情境与实际结果。修订同一做法时用 update_event 和原 practiceKeys 中的 key，不同做法另用新键。后来的选择与修正关联原事件，不把单次行为写成习惯。",
  "- 若当场叫停、拒绝或撤回改变了原计划，summary 用一句话保留谁因何叫停了什么，原因不明就不写。留下具体动作与对象，便于日后换说法追问。仅获准时不能写成做过。",
  "- 一次也值得珍惜的细节用 cherished_detail，并保留具体原由。委托次数不能代表兴趣；暂时搁置的兴趣用 interest 写下吸引之处和未解的问题。summary 只概括来源支持的事实。",
  "- 留下会影响下次选择的个人打算，写清动机、期限、分工和成立条件。角色想做的事与向人许诺分开。改口时写清最新约定与作废部分。到期、换场和他人猜测都不能证明已经做完。只概括本批有依据的进展。",
  "- 摘要也要核对说话人。角色在回复里补画的外观、猜测的动机或复述的旧闻，只能证明角色说过。写作用户事实或共同见闻须另有用户原话或观察依据；以后角色重复自己的说法不会增加证据。提议、婉拒、更改条件和双方已接受的约定须分清。",
  "- tags 的键只能是 person、topic、place、emotion、source（均为单数），每个值都是字符串数组。",
  '示例（仅示意格式）：{"operations":[{"op":"create_event","localKey":"visit-1","title":"去旧书店","summary":"用户和角色去了旧书店。","occurredAtStart":"2026-11-04T03:00:00.000Z","experienceDate":"2026-11-04","tags":{"person":["用户"],"topic":["旧书"],"place":["旧书店"],"emotion":["怀念"],"source":["对话"]},"evidenceIds":["<取自输入>"]}]}',
].join("\n");

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return null;
  }
}

/** 队列仍在运行或还有已排队触发，都算记忆整理未收尾。 */
function queueBusy(queue: QueueState): boolean {
  return (
    queue.running ||
    queue.pendingEvidence ||
    queue.pendingTaskIds.length > 0 ||
    queue.pendingManual ||
    queue.pendingScheduled
  );
}

/** 识别角色目录本身缺失或路径非法的永久错误，避免无效重试定时。 */
function isMissingRoleStorageError(error: unknown): boolean {
  if (error instanceof StorageError) {
    const reason = (error.details as { reason?: unknown } | undefined)?.reason;
    return (
      reason === "ROLE_STORAGE_PATH_MISSING" ||
      reason === "ROLE_STORAGE_PATH_INVALID"
    );
  }
  if (error instanceof Error) {
    return (
      error.message.startsWith("ROLE_STORAGE_PATH_MISSING:") ||
      error.message.startsWith("ROLE_STORAGE_PATH_INVALID:")
    );
  }
  return false;
}
