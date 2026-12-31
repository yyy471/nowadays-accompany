import { AutonomyQueue } from "./autonomy-queue.js";
import { logReflectionFailure } from "./autonomy-reflection.js";
import type { PeerAvailability } from "./peer-contact.js";
import { EngineeringJobs, engineeringWait } from "../../storage/conversation/engineering-jobs.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { isManagedPiResource } from "../../domain/resource.js";
import { setTimeout as delay } from "node:timers/promises";
import type { ConversationWaitReason } from "../../domain/conversation.js";
import { AppError, ModelCredentialUnavailableError } from "../../domain/errors.js";
import { ROLE_STOP_TASK_END_REASON } from "../../domain/role-activity.js";
import {
  ConversationStore,
  type PendingBatch,
  type StoryContinueIntentRecord,
} from "../../storage/conversation/conversation-store.js";
import { isMobileExecution } from "../../storage/role/mobile-history.js";
import {
  AutonomyStore,
  isFirstActivationWake,
  type AutonomyWakeRecord,
} from "../../storage/conversation/autonomy-store.js";
import { LatestMessageOperations } from "../../storage/conversation/latest-message-operations.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import type { RoleStorageLease } from "../role/role-access.js";
import type { ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type {
  AutonomyExecutionContext,
  ConversationContext,
  ConversationSchedulerPort,
  PendingTaskContinuation,
  RunningExecution,
  RunExecutionInput,
  TurnInput,
} from "./conversation-internal-types.js";
import { windowKey } from "./conversation-prompt-builder.js";

function isReminder(wake: AutonomyWakeRecord) {
  return wake.wakeId.startsWith("user-reminder:") || (wake.kind === "budget_resume" && !!wake.scheduleId);
}

const FIRST_ACTIVATION_CREDENTIAL_RETRY_MS = 1_000;

interface SchedulerDeps extends Pick<ConversationContext,
  | "state" | "roleAccess" | "appStore" | "withConversationStore" | "now" | "timeZone"
  | "activity" | "autonomy" | "reflection" | "memoryRuntime" | "stageVerifier" | "sceneExtraction" | "inputStates"
  | "bindings" | "usesHttpModel" | "resolveModelCredential" | "isResourceUnderMaintenance"
  | "hasExternalWork" | "foregroundGuards" | "mobileAuthorization"> {
  readonly runner: Pick<ConversationContext["runner"], "runExecution" | "releaseTaskResources">;
}

/**
 * 角色排队调度、抢占、唤醒计时器、自主活动与任务续行。
 */
export class ConversationScheduler implements ConversationSchedulerPort {
  private readonly queue: AutonomyQueue;
  constructor(private readonly ctx: SchedulerDeps) {
    this.queue = ctx.foregroundGuards.autonomyQueue ?? new AutonomyQueue(() => ctx.now().getTime());
  }

  private resourceFor(roleId: string, taskId?: string | null) {
    return (taskId ? this.ctx.bindings.taskChatResourceId(roleId,taskId) : null) ??
      this.ctx.bindings.chatResourceId(roleId) ?? roleId;
  }
  resumeRoomTask?: (roleId: string, canRun: (taskId: string) => boolean) => boolean;

  private get state() {
    return this.ctx.state;
  }

  /**
   * 已接收但未安排回复的原因。用于桌面端区分「角色已停止」「缺少对话模型」
   * 「其他窗口正在生成」与「正常排队」，避免用单一字段猜测。
   */
  roleWaitReason(
    roleId: string,
    windowId: string,
  ): ConversationWaitReason | null {
    if (this.ctx.activity !== null && !this.ctx.activity.canStart(roleId)) {
      return "ROLE_STOPPED";
    }
    if (this.state.running.has(roleId)) {
      return "BUSY";
    }
    if (this.state.blockedWindows.has(windowKey(roleId, windowId))) {
      return "WINDOW_BLOCKED";
    }
    let pending: ReturnType<ConversationStore["listPendingWindows"]>;
    try {
      pending = this.ctx.withConversationStore(roleId, (store) =>
        store.listPendingWindows(),
      );
    } catch {
      return "QUEUE_PENDING";
    }
    if (pending.length === 0) {
      return "QUEUE_PENDING";
    }
    const target = pending.find(
      (window) => !this.state.blockedWindows.has(windowKey(roleId, window.windowId)),
    );
    if (target === undefined) {
      return "WINDOW_BLOCKED";
    }
    let pendingTaskId: string | null = null;
    try {
      pendingTaskId = this.ctx.withConversationStore(roleId, (store) =>
        store.pendingBatch(target.windowId)?.taskId ?? null,
      );
    } catch {
      return "QUEUE_PENDING";
    }
    const hasModel =
      this.ctx.bindings.hasChatBinding(roleId) ||
      (pendingTaskId !== null &&
        this.ctx.bindings.hasChatForTask(roleId, pendingTaskId));
    return hasModel ? null : "MODEL_MISSING";
  }

  /**
   * 故事自动推进意图（无用户消息）未安排时的可读原因。
   * 与消息不同，待领取意图不进入用户消息队列，因此单独判断模型与占用。
   */
  storyWaitReason(
    roleId: string,
    windowId: string,
  ): ConversationWaitReason | null {
    if (this.ctx.activity !== null && !this.ctx.activity.canStart(roleId)) {
      return "ROLE_STOPPED";
    }
    if (this.state.running.has(roleId)) {
      return "BUSY";
    }
    if (this.state.blockedWindows.has(windowKey(roleId, windowId))) {
      return "WINDOW_BLOCKED";
    }
    if (
      !this.ctx.bindings.hasChatBinding(roleId) ||
      this.chatTargetUnderMaintenance(roleId, null)
    ) {
      return "MODEL_MISSING";
    }
    return null;
  }

  schedule(roleId: string, options: { allowReflection?: boolean } = {}): boolean {
    const allowReflection = options.allowReflection !== false;
    const started = this.scheduleInternal(roleId, { allowReflection });
    // 单次手动运行可跳过反思，后续正常计时仍须保留晚间机会。
    this.armWakeTimer(roleId);
    return started;
  }

  /** 是否还有属于该角色的执行或后台工具在跑；停止确认据此判断是否要等边界。 */
  isRunning(roleId: string): boolean {
    if (this.state.running.has(roleId)) return true;
    if ((this.state.backgroundToolsByRole.get(roleId) ?? 0) > 0) return true;
    for (const detached of this.state.detached) {
      if (detached.roleId === roleId) return true;
    }
    if (this.ctx.stageVerifier?.isBusy(roleId)) return true;
    return false;
  }

  /** 正在使用目标模型服务的执行角色；不受当前绑定变化影响（283 §7 R01）。 */
  inflightRoleIds(resourceId: string): string[] {
    const roles = new Set<string>();
    for (const entry of this.state.inflightResources.values()) {
      if (entry.resourceId === resourceId) roles.add(entry.roleId);
    }
    return [...roles].sort();
  }

  /** 前台执行、后台工具和外部工作都已释放后，才允许配置写入或恢复活动。 */
  confirmStopIfIdle(
    roleId: string,
    boundaryExecutionId: string | null,
  ): void {
    const activity = this.ctx.activity;
    if (this.state.closed) return;
    if (activity?.isStopRequested(roleId) !== true) return;
    if (this.isRunning(roleId)) return;
    // 后台记忆整理也属于本角色的在途工作，必须等它到达安全边界（283 §5 R01）。
    if (this.ctx.hasExternalWork(roleId)) return;
    try {
      activity.confirmStop(roleId, boundaryExecutionId);
    } catch {
      // 确认失败时保持 stopping，不放行配置写入。
    }
  }

  private readonly burstTimers = new Map<string, NodeJS.Timeout>();
  private armBurst(roleId: string, deadline: number | null) {
    clearTimeout(this.burstTimers.get(roleId));
    this.burstTimers.delete(roleId);
    if (!deadline) return;
    const timer = setTimeout(() => {
      this.burstTimers.delete(roleId);
      if (!this.state.closed) this.schedule(roleId);
    }, Math.max(1, deadline - Date.now())).unref();
    this.burstTimers.set(roleId, timer);
  }

  private readonly waitingForOutfit = new Map<string, Promise<void>>();

  private available(roleId: string) {
    const guards = this.ctx.foregroundGuards;
    return !this.state.closed && !this.state.running.has(roleId) && !guards.isRoleDeleting?.(roleId) &&
      !guards.isRoomBusy(roleId) && (this.ctx.activity === null || this.ctx.activity.canStart(roleId));
  }

  // 挂断只复核已有候选，不启动新的模型步骤。忙碌中的角色留给原调度入口收尾。
  reviewAfterCall(roleId: string) {
    if (this.available(roleId)) this.ctx.autonomy?.flushShares(roleId);
  }

  private scheduleInternal(
    roleId: string,
    options: { allowReflection?: boolean } = {},
  ): boolean {
    const guards = this.ctx.foregroundGuards;
    if (!this.available(roleId)) {
      this.queue.cancel("wake:"+roleId);
      if (!this.state.closed && !guards.isRoleDeleting?.(roleId) && this.ctx.activity?.canStart(roleId)===false)
        this.ctx.autonomy?.reconcileReminders(roleId,true);
      return false;
    }
    this.registerFirstActivation(roleId);
    // 输入结束、真实来信及活动收尾共用这一入口。候选核验失败不阻塞用户消息。
    try { this.ctx.autonomy?.flushShares(roleId); }
    catch (error) { logReflectionFailure("SHARE_REVIEW_FAILED",roleId,error); }
    // DL-204：结算已终态但尚未落库的重新生成标记（如发送新消息抢占后），
    // 避免遗留标记把窗口误判为处理中或触发重复领取。
    try {
      this.ctx.roleAccess.withStore(roleId, (storage) => {
        new LatestMessageOperations(
          storage.business.db,
          roleId,
        ).reconcilePendingRegenerations({ now: this.ctx.now().toISOString() });
      });
    } catch {
      // 结算失败保留标记，不阻塞本轮正常调度。
    }
    let pending: ReturnType<ConversationStore["listPendingWindows"]>;
    try {
      pending = this.ctx.withConversationStore(roleId, (store) =>
        store.listPendingWindows(),
      );
    } catch {
      return false;
    }
    if (pending.some(w => w.mobileCount)) this.armBurst(roleId,
        this.ctx.withConversationStore(roleId, store => store.nextBurstDeadline()));
    const outfit = guards.outfitPreparation;
    if (outfit.state(roleId) !== "idle") {
      const reminder = outfit.state(roleId) === "queued" && this.ctx.autonomy &&
        this.executableWakes(roleId).some(w => isReminder(w) && Date.parse(w.scheduledAt) <= this.ctx.now().getTime());
      if (!reminder && !pending.some(w => w.mobileCount > 0 || w.messageCount > 0 &&
          !this.state.blockedWindows.has(windowKey(roleId, w.windowId)))) return false;
      const waiting = outfit.yieldToForeground(roleId);
      if (waiting) {
        if (this.waitingForOutfit.get(roleId) !== waiting) {
          this.waitingForOutfit.set(roleId, waiting);
          void waiting.then(() => {
            if (this.waitingForOutfit.get(roleId) !== waiting) return;
            this.waitingForOutfit.delete(roleId);
            // 正常完成由选衣的空闲回调唤醒。取消时资源可能还没释放，立即重新检查来信与房间。
            if (!this.state.closed && outfit.state(roleId) === "yielding") this.schedule(roleId);
          });
        }
        return false;
      }
    }
    let target: { windowId: string; batch: PendingBatch } | undefined;
    for (const window of pending) {
      const { windowId } = window;
      const blocked = this.state.blockedWindows.has(windowKey(roleId, windowId));
      if (blocked && !window.mobileCount) continue;
      let batch: PendingBatch | null;
      try {
        batch = this.ctx.withConversationStore(roleId, store => store.pendingBatch(windowId, blocked));
      } catch {
        continue;
      }
      if (!batch) continue;
      // 撤权后即使模型未就绪也要结算该条，不能让后续桌面消息留在队尾。
      if (batch.mobileSubmissionId && (!this.mobileAuthorized(roleId, windowId, batch.mobileSubmissionId) ||
          !this.ctx.bindings.hasChatBinding(roleId))) {
        return this.startExecution(roleId, windowId, batch, true);
      }
      // 维护中的模型服务暂缓领取；其他窗口与任务仍可继续（283 R01）。
      if (this.chatTargetUnderMaintenance(roleId, batch.taskId)) {
        continue;
      }
      target = { windowId, batch };
      break;
    }
    if (target && (
      this.ctx.bindings.hasChatBinding(roleId) ||
      (target.batch.taskId !== null && this.ctx.bindings.hasChatForTask(roleId, target.batch.taskId))
    )) {
      if (this.ctx.inputStates.isTyping(roleId, target.windowId)) {
        return true;
      }
      return this.startExecution(roleId, target.windowId, target.batch);
    }
    if (outfit.state(roleId) !== "idle") return false;
    const continuation = (this.state.pendingContinuations.get(roleId) ?? []).find(
      (item) => !this.chatTargetUnderMaintenance(roleId, item.taskId),
    );
    if (continuation) {
      return this.startTaskContinuation(roleId, continuation);
    }
    const engineering = isAdminSeat(this.ctx.appStore.getRoleIndex(roleId)?.builtinKey ?? null)
      && this.ctx.withConversationStore(roleId, store => store.nextEngineeringDelivery());
    if (engineering && !this.chatTargetUnderMaintenance(roleId, engineering.taskId)) {
      return this.startTaskContinuation(roleId, { ...engineering, engineering: true });
    }
    if (this.resumeRoomTask?.(roleId, taskId => !this.chatTargetUnderMaintenance(roleId, taskId))) return true;
    // 无用户消息的故事自动推进意图：用户消息与任务续行优先，空闲时领取最早一条。
    let story: StoryContinueIntentRecord | null = null;
    try {
      story = this.ctx.withConversationStore(roleId, (store) =>
        store.nextPendingStoryContinue(),
      );
    } catch {
      story = null;
    }
    if (story !== null) {
      if (this.chatTargetUnderMaintenance(roleId, null) || !this.ctx.bindings.hasChatBinding(roleId)) {
        // 模型未就绪时保留意图，不改为自主活动，等待模型恢复后重新调度。
        return false;
      }
      if (this.ctx.inputStates.isTyping(roleId, story.windowId)) {
        return true;
      }
      return this.startStoryContinuation(roleId, story);
    }
    return this.startDueAutonomy(roleId, options);
  }

  /** 该窗口／任务实际使用的对话模型是否正在维护（283 R01、R04）。 */
  private chatTargetUnderMaintenance(
    roleId: string,
    taskId: string | null,
  ): boolean {
    if (this.ctx.isResourceUnderMaintenance === null) {
      return false;
    }
    const resourceId =
      (taskId === null ? null : this.ctx.bindings.taskChatResourceId(roleId, taskId)) ??
      this.ctx.bindings.chatResourceId(roleId);
    return (
      resourceId !== null && this.ctx.isResourceUnderMaintenance(resourceId)
    );
  }

  armWakeTimer(
    roleId: string,
    options: { allowReflection?: boolean } = {},
  ): void {
    const autonomy = this.ctx.autonomy;
    const existing = this.state.wakeTimers.get(roleId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.state.wakeTimers.delete(roleId);
    }
    const guards = this.ctx.foregroundGuards;
    const outfit = guards.outfitPreparation.state(roleId);
    if (this.state.closed || autonomy === null || this.state.running.has(roleId) ||
        guards.isRoomBusy(roleId) || guards.isRoleDeleting?.(roleId) ||
        (outfit !== "idle" && outfit !== "queued") ||
        this.ctx.activity?.canStart(roleId) === false) {
      return;
    }
    const now=this.ctx.now().getTime();
    const alreadyChecked=this.state.dueWakeChecks.get(roleId);
    let due=Infinity;
    let dueKey="";
    // 同一时刻先显式预约。遇到已经检查过或暂不可执行的项继续扫描其他机会。
    const consider=(at:number,key:string)=>{
      if (!Number.isFinite(at) || at>=due || (at<=now && key===alreadyChecked)) return;
      due=at;
      dueKey=key;
    };
    try {
      const wakes=this.executableWakes(roleId);
      for (const w of wakes) if (outfit === "idle" || isReminder(w)) consider(Date.parse(w.scheduledAt),
        `${w.wakeId}\u0000${w.scheduledAt}:${w.scheduleRevision ?? 0}:${w.attemptNo ?? 0}`);
      if (outfit === "idle" && options.allowReflection!==false) {
        const reflection=this.ctx.reflection.nextCandidate(roleId);
        if (reflection) consider(reflection.wakeAtMs,reflection.dueKey);
      }
      const check=autonomy.nextReminderCheck(roleId);
      consider(check,"reminder:review:"+check);
    } catch (error) {
      logReflectionFailure("AUTONOMY_WAKE_READ_FAILED",roleId,error);
      return;
    }
    if (!Number.isFinite(due)) return;
    const remaining=due-now;
    if (remaining>0) this.state.dueWakeChecks.delete(roleId);
    const delay = Math.min(
      Math.max(0, remaining),
      2_147_483_647,
    );
    const timer = setTimeout(() => {
      // 只有实际检查过的到期待办才去重；重投或重新挂钟不能吞掉尚未触发的定时器。
      this.state.dueWakeChecks.set(roleId, dueKey);
      this.state.wakeTimers.delete(roleId);
      void this.schedule(roleId);
    }, delay);
    timer.unref?.();
    this.state.wakeTimers.set(roleId, timer);
  }

  runDueAutonomy(roleId: string): boolean {
    const started = this.schedule(roleId, { allowReflection: false });
    return started && this.state.running.get(roleId)?.autonomous === true;
  }

  refreshWakeTimer(roleId: string): void {
    this.armWakeTimer(roleId);
  }

  /**
   * 后台记忆整理等外部工作收尾后的空闲通知（283 §4 R01）。
   * 停止请求可能只等这些调用；这里在它们真正结束后确认停止。
   */
  notifyExternalIdle(roleId: string, executionId: string | null = null): void {
    if (this.state.closed || this.ctx.foregroundGuards.isRoleDeleting?.(roleId)) return;
    this.confirmStopIfIdle(roleId, executionId);
    if (
      this.ctx.autonomy?.coplay.hasDue(roleId) ||
      isFirstActivationWake(this.state.dueWakeChecks.get(roleId) ?? "") ||
      this.ctx.reflection.dueReflection(roleId) !== null
    ) {
      this.schedule(roleId);
    }
  }

  /**
   * 模型恢复、绑定修复或维护结束后重新检查已有待处理工作（283 R02）。
   * 不传角色时覆盖所有已初始化角色；停止中的角色由统一调度跳过。
   */
  wakePendingWork(roleId?: string): void {
    if (this.state.closed) {
      return;
    }
    const targets =
      roleId === undefined
        ? this.ctx.appStore
            .listRoleIndexes()
            .filter((index) => index.initStatus === "ready")
            .map((index) => index.roleId)
        : [roleId];
    for (const target of targets) {
      this.ctx.memoryRuntime?.kick(target);
      this.schedule(target);
    }
  }

  /**
   * 恢复活动后的重新调度（RA-R02）：把因停止而暂停的任务链排队
   * 续行，再交给统一调度接上到期待办与后台工具留下的续行。待办、任务链与
   * 自主额度原样保留，不新建任务、不清空排队、不重置额度。
   */
  rescheduleAfterStop(roleId: string): void {
    if (this.state.closed) return;
    let resumed: PendingTaskContinuation[] = [];
    try {
      resumed = this.ctx.roleAccess.withStore(roleId, (storage) => {
        // DL-204：角色恢复时按替换执行的真实终态结算遗留的重新生成标记，
        // 避免因停止而暂停的执行把窗口永久留在「处理中」。
        try {
          new LatestMessageOperations(
            storage.business.db,
            roleId,
          ).reconcilePendingRegenerations({
            settlePaused: true,
            now: this.ctx.now().toISOString(),
          });
        } catch {
          // 结算失败保留标记，由下一次调度或重启恢复继续处理。
        }
        const store = new ConversationStore(
          storage.business.db,
          roleId,
          this.ctx.timeZone,
        );
        // 保留暂停依据直到续行真正领取，重启可据此重建用户和自主任务的队列。
        return store.listStoppedTaskContinuations(ROLE_STOP_TASK_END_REASON);
      });
    } catch {
      // 存储暂不可用时不阻塞恢复：下一次调度或新消息会重新接上。
      resumed = [];
    }
    for (const continuation of resumed) {
      this.queueTaskContinuation(roleId, continuation);
    }
    // 因停止而暂停的故事自动推进意图随恢复活动重新排队。
    try {
      this.ctx.withConversationStore(roleId, (store) =>
        store.requeuePausedStoryContinues(this.ctx.now().toISOString()),
      );
    } catch {
      // 存储暂不可用时由下一次调度重新检查。
    }
    // 统一调度同时负责重挂唤醒定时器，让停止期间到期的待办继续推进。
    this.schedule(roleId);
  }

  private executableWakes(roleId:string) {
    const autonomy = this.ctx.autonomy!;
    const now = this.ctx.now().getTime();
    const typing=this.ctx.inputStates.list(roleId).length>0;
    const paused=autonomy.reconcileReminders(roleId,false,typing);
    // 反思只能从下方 dueReflection 续领，不能作为独立的额度唤醒接回。
    return autonomy.pendingWakes(roleId).filter(w => Number.isFinite(Date.parse(w.scheduledAt)) &&
      !(w.kind === "budget_resume" && w.reflectionOpportunityId) &&
      !(isReminder(w) && Date.parse(w.scheduledAt)<=now && (paused || typing)) &&
      (!w.wakeId.startsWith("role-exchange:contact:") || !autonomy.peerBlocked(roleId,w.wakeId)) &&
      this.canStartAutonomyWake(roleId,w)).sort((a,b) =>
        Number(Date.parse(b.scheduledAt)<=now && b.wakeId.startsWith("user-reminder:")) -
        Number(Date.parse(a.scheduledAt)<=now && a.wakeId.startsWith("user-reminder:")) ||
        Number(Date.parse(b.scheduledAt)<=now && !!b.scheduleId)-Number(Date.parse(a.scheduledAt)<=now && !!a.scheduleId));
  }

  private canStartAutonomyWake(
    roleId: string,
    wake: Pick<AutonomyWakeRecord, "wakeId" | "taskId">,
  ): boolean {
    if (isFirstActivationWake(wake.wakeId)) {
      return this.firstActivationModelReady(roleId);
    }
    // 唤醒会接回原任务时按任务模型判断；否则按当前对话模型判断。
    if (this.chatTargetUnderMaintenance(roleId, wake.taskId)) {
      return false;
    }
    if (this.ctx.bindings.hasChatBinding(roleId)) {
      return true;
    }
    if (wake.taskId !== null) {
      return this.ctx.bindings.hasChatForTask(roleId, wake.taskId);
    }
    return false;
  }

  /** 发起前双方都须可用。发言者已持有自主执行槽，后续轮次仍由原队列为用户让路。 */
  peerAvailable(roleId: string, mode: Parameters<PeerAvailability>[1]): boolean {
    const { activity, autonomy, reflection, foregroundGuards: guards } = this.ctx;
    if (this.state.closed || !autonomy || !reflection.canContactPeer() || !activity?.canStart(roleId) ||
        guards.isRoleDeleting?.(roleId) || this.chatTargetUnderMaintenance(roleId, null)) return false;
    try {
      const binding = this.ctx.bindings.resolveChat(roleId);
      if (this.ctx.usesHttpModel) this.resolveModelCredential(binding);
      if (mode === "member") return true;
      if (autonomy.peerBlocked(roleId)) return false;
      if (this.ctx.inputStates.list(roleId).length || guards.isRoomBusy(roleId) ||
          guards.outfitPreparation.state(roleId) !== "idle" || this.ctx.hasExternalWork(roleId)) return false;
      return mode === "acting" || (this.isIdle(roleId) && !autonomy.dueWake(roleId) && !autonomy.hasPendingFirstActivation(roleId));
    } catch {
      return false;
    }
  }

  registerFirstActivation(roleId: string): void {
    const autonomy = this.ctx.autonomy;
    if (autonomy === null || this.ctx.activity?.canStart(roleId) !== true) {
      return;
    }
    try {
      if (autonomy.hasPendingFirstActivation(roleId) &&
          this.firstActivationModelReady(roleId)) {
        autonomy.enqueueFirstActivation(roleId, this.ctx.reflection.firstActivationDelayMs(roleId));
      }
    } catch {
      // 状态与唤醒落在不同的库；下次调度重新检查资格。
    }
  }

  resolveModelCredential(binding: ResolvedModelBinding): string | undefined {
    return this.ctx.resolveModelCredential(binding);
  }

  private firstActivationModelReady(roleId: string): boolean {
    this.clearFirstActivationCredentialRetry(roleId);
    try {
      const binding = this.ctx.bindings.resolveChat(roleId);
      if (this.ctx.isResourceUnderMaintenance?.(binding.resourceId) === true) {
        return false;
      }
      // 与实际调用走同一份本机凭据解析。注入的模型不依赖 HTTP 凭据。
      if (this.ctx.usesHttpModel) this.resolveModelCredential(binding);
      return true;
    } catch (error) {
      if (error instanceof ModelCredentialUnavailableError) {
        // env:/file: 可独立于资源 API 就绪，给已激活的角色重新检查机会。
        const timer = setTimeout(() => {
          this.state.firstActivationCredentialTimers.delete(roleId);
          this.schedule(roleId);
        }, FIRST_ACTIVATION_CREDENTIAL_RETRY_MS);
        timer.unref();
        this.state.firstActivationCredentialTimers.set(roleId, timer);
      }
      return false;
    }
  }

  clearFirstActivationCredentialRetry(roleId: string): void {
    const timer = this.state.firstActivationCredentialTimers.get(roleId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.state.firstActivationCredentialTimers.delete(roleId);
  }

  grantTaskResources(
    storage: RoleStorage,
    roleId: string,
    taskId: string,
  ): string[] {
    const bindings = storage.business.listRoleBindings(roleId);
    const existing = storage.business
      .listResourceContinuations(roleId, taskId)
      .filter((item) => item.endedAt === null);
    const continuationIds = new Set(
      existing.map((item) => item.resourceId),
    );
    const hasChatModel = existing.some((item) => {
      try {
        return this.ctx.appStore.getResource(item.resourceId).kind === "model";
      } catch {
        return false;
      }
    });
    for (const binding of bindings) {
      if (
        binding.capability !== "chat_model" &&
        binding.capability !== "mcp" &&
        binding.capability !== "skill"
      ) {
        continue;
      }
      if (!binding.enabled) {
        continue;
      }
      if (binding.capability === "chat_model" && hasChatModel) {
        continue;
      }
      let resource;
      try {
        resource = this.ctx.appStore.getResource(binding.resourceId);
      } catch {
        continue;
      }
      if (!resource.enabled) {
        continue;
      }
      if (isManagedPiResource(resource) && !isAdminSeat(storage.business.getRole(roleId).builtinKey)) continue;
      storage.business.grantResourceContinuation({
        roleId,
        taskId,
        resourceId: binding.resourceId,
      });
      continuationIds.add(binding.resourceId);
    }
    return [...continuationIds];
  }

  /** 在同一角色库中原子地领取和记录开始事件。事务成功后才占用内存中的执行槽。 */
  private claimTurn<T extends { execution: RunExecutionInput["execution"] }>(
    storage: RoleStorage,
    store: ConversationStore,
    windowId: string,
    claim: () => T | null,
    fields: (turn: T) => Record<string, unknown>,
  ): T | null {
    return storage.business.db.transaction(() => {
      const turn = claim();
      if (!turn) return null;
      const { executionId, triggerType } = turn.execution;
      store.appendStreamEvent({
        windowId, executionId, type: "execution_started",
        payload: { executionId, windowId, triggerType, messageIds: [], ...fields(turn) },
        now: this.ctx.now().toISOString(),
      });
      return turn;
    })();
  }

  /** 日常调度与重启续跑共用一次占用与归还。重新生成的结算必须在释放角色库之前完成。 */
  runTurn(
    lease: RoleStorageLease,
    store: ConversationStore,
    windowId: string,
    input: TurnInput,
    settled?: (running: RunningExecution, resolved: boolean) => void,
    mobileAuthorized?: () => boolean,
    reserved?: () => void,
  ): void {
    const { roleId, executionId } = input.execution;
    const running: RunningExecution = {
      roleId, windowId, executionId, controller: new AbortController(),
      ...(mobileAuthorized && { mobileAuthorized }),
      superseded: false, autonomous: !!input.autonomy, promise: Promise.resolve(),
    };
    this.state.running.set(roleId, running);
    const resource = this.resourceFor(roleId,input.taskId);
    const run = () => this.ctx.runner.runExecution({ ...input, storage: lease.storage, store, running });
    const done = input.autonomy ? reserved : this.queue.foregroundStarted(resource);
    running.promise = (input.autonomy && !reserved
      ? this.queue.run("resume:"+executionId,roleId,resource,running.controller.signal,run)
      : run())
      .then(() => settled?.(running, true), () => settled?.(running, false))
      .finally(lease.release)
      .catch(() => {
        // 执行器负责保存失败／中断状态，未完成的重新生成留给恢复流程。
      })
      .finally(() => {
        if (this.state.running.get(roleId) === running) this.state.running.delete(roleId);
        this.state.detached.delete(running);
        done?.();
        if (this.state.closed) return;
        // 停止通知可能立即触发恢复和下一次停止，不能让它们看到上一轮还占着执行槽。
        this.confirmStopIfIdle(roleId, executionId);
        void this.schedule(roleId);
      });
  }

  private startDueAutonomy(
    roleId: string,
    options: { allowReflection?: boolean } = {},
  ): boolean {
    const autonomy = this.ctx.autonomy;
    if (autonomy === null) {
      return false;
    }
    if (this.ctx.inputStates.list(roleId).length || [...this.state.detached].some(r => r.roleId === roleId)) return false;
    const due = this.executableWakes(roleId).find(w=>Date.parse(w.scheduledAt)<=this.ctx.now().getTime()) ?? null;
    if ((!due || isFirstActivationWake(due.wakeId)) && this.ctx.stageVerifier?.hasPendingReview(roleId)) return false;
    const coplay = due === null ? autonomy.coplay.due(roleId) : undefined;
    const reflection =
      options.allowReflection !== false &&
      due === null &&
      coplay === undefined &&
      this.isIdle(roleId) &&
      !this.ctx.hasExternalWork(roleId)
        ? (this.ctx.reflection.dueReflection(roleId) ?? undefined)
        : undefined;
    const virtualWake = coplay ?? reflection;
    const next = due ?? virtualWake;
    if (!next || (coplay && (!this.isIdle(roleId) || this.ctx.hasExternalWork(roleId))) || !this.canStartAutonomyWake(roleId, next)) {
      this.queue.cancel("wake:"+roleId);
      return false;
    }
    const release = this.queue.acquire("wake:"+roleId,roleId,this.resourceFor(roleId,next.taskId),
      () => {
        try { this.schedule(roleId,options); }
        catch (error) { logReflectionFailure("AUTONOMY_QUEUE_RETRY_FAILED",roleId,error); }
      }, !!due && isReminder(due));
    if (!release) return false;
    let lease: RoleStorageLease | null = null;
    try {
      lease = this.ctx.roleAccess.borrow(roleId);
      const storage = lease.storage;
      const window = storage.business.getOrCreateWindow({
        roleId,
        kind: "custom",
        source: "nowadays-autonomy",
      });
      const store = new ConversationStore(storage.business.db, roleId, this.ctx.timeZone);
      const begun = this.claimTurn(storage, store, window.windowId, () => autonomy.beginDueWake(
        roleId, window.windowId,
        virtualWake ? { wakeId: virtualWake.wakeId, intent: virtualWake.intent } : undefined,due?.wakeId,
      ), turn => ({ taskId: turn.taskId, activityId: turn.activity.activityId }));
      if (!begun) {
        lease.release();
        release();
        return false;
      }
      if (virtualWake && (begun.wake.wakeId === virtualWake.wakeId || begun.wake.reflectionOpportunityId === virtualWake.wakeId)) virtualWake.claimed();
      this.runTurn(lease, store, window.windowId, {
        execution: begun.execution, pendingMessages: [], taskId: begun.taskId,
        autonomy: {
          activityId: begun.activity.activityId,
          wakeId: begun.wake.wakeId,
          intent: begun.wake.intent,
          // budget_resume 或携带任务编号的 scheduled 唤醒都接回原任务链，
          // 需要把已保存的工具结果重放进上下文。
          resumed:
            begun.wake.kind === "budget_resume" || begun.wake.taskId !== null,
        },
      }, undefined, undefined, release);
      return true;
    } catch (error) {
      release();
      logReflectionFailure("AUTONOMY_WAKE_CLAIM_FAILED", roleId, error);
      lease?.release();
      return false;
    }
  }

  private startTaskContinuation(
    roleId: string,
    continuation: PendingTaskContinuation,
  ): boolean {
    let lease: RoleStorageLease | null = null;
    try {
      lease = this.ctx.roleAccess.borrow(roleId);
      const storage = lease.storage;
      const store = new ConversationStore(
        storage.business.db,
        roleId,
        this.ctx.timeZone,
      );
      const begin = () => store.beginTaskContinuation({
        ...(continuation.sourceExecutionId ? { sourceExecutionId: continuation.sourceExecutionId } : {}),
        taskId: continuation.taskId, windowId: continuation.windowId, now: this.ctx.now().toISOString(),
      });
      const business = storage.business;
      const turn = this.claimTurn(storage, store, continuation.windowId, () => {
        const task = business.getTask(roleId, continuation.taskId);
        const stopped = task.status === "paused" &&
          task.endReason === ROLE_STOP_TASK_END_REASON && continuation.sourceExecutionId;
        if (continuation.engineering && (task.status !== "paused" || task.waitReason !== engineeringWait)) return null;
        if (continuation.engineering || stopped) business.resumeTask({ roleId, taskId: task.taskId });
        const execution = begin();
        if (stopped && !execution) throw new AppError(409, "STOP_CONTINUATION_STALE", "暂停的原执行已变化");
        if (continuation.engineering && (!execution || !new EngineeringJobs(business.db).claim(continuation.taskId, execution.executionId))) {
          throw new Error("PI_WAKE_CLAIM_CONFLICT");
        }
        if (!execution) return null;
        let autonomy: AutonomyExecutionContext | null = null;
        if (task.origin === "autonomous") {
          const activity = new AutonomyStore(business.db, roleId, this.ctx.timeZone)
            .resumeActivity(task.taskId, execution, continuation.sourceExecutionId);
          // 独处窗口的每一段都必须接回原活动。主窗接手自主提问后可以只续原任务。
          if (!activity && business.getWindow(roleId, continuation.windowId).source === "nowadays-autonomy")
            throw new AppError(409, "AUTONOMY_CONTINUATION_STALE", "自主活动归属已变化");
          autonomy = {
            activityId: activity?.activityId ?? null, wakeId: activity?.wakeId ?? null,
            intent: task.goal, resumed: true,
          };
        }
        return { execution, autonomy };
      }, turn => ({ taskId: continuation.taskId, ...(turn.autonomy?.activityId && {activityId: turn.autonomy.activityId}) }));
      this.removePendingContinuation(roleId, continuation.taskId);
      if (!turn) {
        lease.release();
        void this.closeTaskCatalog(continuation.taskId);
        return false;
      }
      this.runTurn(lease, store, continuation.windowId, {
        ...turn, pendingMessages: [], taskId: continuation.taskId,
      });
      return true;
    } catch (error) {
      if (continuation.engineering) console.error("PI_DELIVERY_START_FAILED", roleId, continuation.taskId, error);
      if (error instanceof AppError && (error.code === "AUTONOMY_CONTINUATION_STALE" || error.code === "STOP_CONTINUATION_STALE")) {
        this.removePendingContinuation(roleId, continuation.taskId);
        this.closeTaskCatalogAfterSettled(continuation.taskId);
      }
      // 其他领取失败已回滚，保留原续行与工具目录，等下一次外部唤醒再试。
      lease?.release();
      return false;
    }
  }

  queueTaskContinuation(
    roleId: string,
    continuation: PendingTaskContinuation,
  ): void {
    const list = this.state.pendingContinuations.get(roleId) ?? [];
    const existing = list.find(
      (item) => item.taskId === continuation.taskId,
    );
    if (existing) {
      Object.assign(existing, continuation);
    } else {
      list.push(continuation);
    }
    this.state.pendingContinuations.set(roleId, list);
  }

  removePendingContinuation(roleId: string, taskId: string): void {
    const list = this.state.pendingContinuations.get(roleId);
    if (list === undefined) {
      return;
    }
    const next = list.filter((item) => item.taskId !== taskId);
    if (next.length === 0) {
      this.state.pendingContinuations.delete(roleId);
    } else {
      this.state.pendingContinuations.set(roleId, next);
    }
  }

  closeTaskCatalog(taskId: string): Promise<void> {
    const entry = this.state.taskCatalogs.get(taskId);
    if (entry === undefined) {
      return Promise.resolve();
    }
    this.state.taskCatalogs.delete(taskId);
    this.state.closingTaskCatalogs.add(taskId);
    this.state.catalogClosePending.delete(taskId);
    return entry.catalog.close().finally(() => {
      this.state.closingTaskCatalogs.delete(taskId);
      // 连接收尾完成后再释放任务资源占用（283 R03）。
      this.ctx.runner.releaseTaskResources(entry.roleId, taskId);
    });
  }

  /**
   * 任务终结后关闭工具目录，但要等已发出的后台工具结算完再收连接（283 R03）。
   * 在途工具结算回调会再次调用这里，并在关闭完成后释放资源占用。
   */
  closeTaskCatalogAfterSettled(taskId: string): void {
    if ((this.state.backgroundToolsByTask.get(taskId) ?? 0) > 0) {
      this.state.catalogClosePending.add(taskId);
      return;
    }
    void this.closeTaskCatalog(taskId);
  }

  /**
   * 领取无用户消息的故事自动推进意图并建立执行（DL-203）。
   * 执行使用领取时固化的故事模式与意图编号，不写入任何用户消息行。
   */
  private startStoryContinuation(
    roleId: string,
    intent: StoryContinueIntentRecord,
  ): boolean {
    let lease: RoleStorageLease | null = null;
    try {
      lease = this.ctx.roleAccess.borrow(roleId);
      const storage = lease.storage;
      const store = new ConversationStore(
        storage.business.db,
        roleId,
        this.ctx.timeZone,
      );
      const begun = this.claimTurn(storage, store, intent.windowId, () => store.beginStoryContinuation({
        intentId: intent.intentId, now: this.ctx.now().toISOString(),
      }), () => ({ triggerKind: "story_continue", storyIntentId: intent.intentId, dialogueMode: "story" }));
      if (!begun) {
        lease.release();
        return false;
      }
      this.runTurn(lease, store, intent.windowId, {
        execution: begun.execution, pendingMessages: [], taskId: null,
      });
      return true;
    } catch {
      lease?.release();
      return false;
    }
  }

  private mobileAuthorized(roleId: string, windowId: string, submissionId: string): boolean {
    try {
      return this.ctx.mobileAuthorization?.(roleId, windowId, submissionId) === true;
    } catch {
      return false;
    }
  }

  private startExecution(roleId: string, windowId: string, batch: PendingBatch, revoked = false): boolean {
    let lease: RoleStorageLease | null = null;
    try {
      lease = this.ctx.roleAccess.borrow(roleId);
      const storage = lease.storage;
      const store = new ConversationStore(
        storage.business.db,
        roleId,
        this.ctx.timeZone,
      );
      // DL-204：重新生成沿用已保存的用户消息，以 replyOnly 模式只重写文字，
      // 不派发外部工具、不重跑角色写入。须在领取消息前读取，领取会改写归属。
      const latestMessages = new LatestMessageOperations(
        storage.business.db,
        roleId,
      );
      const { mobileSubmissionId } = batch;
      const marker = latestMessages.findPendingRegeneration(windowId);
      const regeneration = marker && isMobileExecution(storage.business.db, marker.previousExecutionId) ===
        (mobileSubmissionId !== null) ? marker : null;
      const failed = mobileSubmissionId ? null : store.getFailedReply(windowId);
      const replyToolSource = mobileSubmissionId ? null : regeneration !== null
        ? (store.replyToolSource(regeneration.previousExecutionId) ?? regeneration.previousExecutionId)
        : failed && (failed.receiptSummary || failed.errorCode !== "PROCESS_INTERRUPTED")
          ? store.replyToolSource(failed.executionId)
          // 进程中断后结果仍未知时，原任务需要读取实际状态；已经进入补答的执行仍沿用其回执来源。
          : failed ? store.savedReplyToolSource(failed.executionId) : null;
      let cancelled = false;
      const begun = this.claimTurn(storage, store, windowId, () => {
        const now = this.ctx.now().toISOString();
        const turn = store.beginExecution({ windowId, expectedBatch: batch, now });
        if (turn && revoked) {
          store.interruptExecution({
            executionId: turn.execution.executionId, status: "failed",
            reason: "MOBILE_AUTHORIZATION_REVOKED", errorCode: "MOBILE_AUTHORIZATION_REVOKED", now,
          });
          if (regeneration) latestMessages.finalizeRegeneration(
            windowId, regeneration.previousExecutionId, false, now, turn.execution.executionId,
          );
          cancelled = true;
          return null;
        }
        if (turn && regeneration) {
          latestMessages.markRegenerationStarted(windowId, regeneration.previousExecutionId, this.ctx.now().toISOString());
        }
        return turn;
      }, turn => ({
        messageIds: turn.messages.map(message => message.messageId),
        ...(failed ? { replyRetryOf: failed.executionId } : {}),
        ...(replyToolSource ? { replyToolSource, receiptSummary: failed?.receiptSummary } : {}),
      }));
      if (!begun) {
        lease.release();
        if (cancelled) queueMicrotask(() => this.schedule(roleId));
        return false;
      }
      this.runTurn(lease, store, windowId, {
        execution: begun.execution,
        pendingMessages: begun.messages,
        withoutContinuityRecord: failed?.modelErrorReason?.startsWith("CONTINUITY_") === true,
        taskId: begun.taskId,
      }, (running, resolved) => {
        const { executionId } = begun.execution;
        if (resolved && begun.execution.triggerType === "user_message" && !running.superseded) {
          try {
            if (store.getExecution(executionId).status === "completed") {
              this.ctx.reflection.noteDirectChatActivity(roleId);
              this.ctx.autonomy?.deferFirstActivation(roleId, this.ctx.reflection.directChatCooldownMs);
            }
          } catch (error) { logReflectionFailure("AUTONOMY_COOLDOWN_FAILED", roleId, error); }
        }
        if (!regeneration) return;
        // 暂停或被抢占时保留标记，失败时恢复旧回复，完成后通知前端替换原轮次。
        const status = resolved ? store.getExecution(executionId).status : "failed";
        if (status !== "completed" && status !== "failed") return;
        latestMessages.finalizeRegeneration(
          windowId, regeneration.previousExecutionId, status === "completed", this.ctx.now().toISOString(), executionId,
        );
        if (status === "completed") {
          store.appendStreamEvent({
            windowId, executionId, type: "turn_mutated",
            payload: { messageId: regeneration.replyMessageId, operation: "regenerate" },
            now: this.ctx.now().toISOString(),
          });
        }
      }, mobileSubmissionId ? () => this.mobileAuthorized(roleId, windowId, mobileSubmissionId) : undefined);
      return true;
    } catch {
      lease?.release();
      return false;
    }
  }

  supersedeWindow(roleId: string, windowId: string): void {
    const running = this.state.running.get(roleId);
    if (!running || running.superseded || running.mobileAuthorized || running.singleAttempt) {
      return;
    }
    if (running.windowId !== windowId && !running.autonomous) {
      return;
    }
    running.superseded = true;
    running.controller.abort();
    try {
      this.ctx.withConversationStore(roleId, (store) =>
        store.interruptExecution({
          executionId: running.executionId,
          ...(running.outputEpoch !== undefined && { outputEpoch: running.outputEpoch }),
          status: "superseded",
          reason: "NEW_MESSAGE",
          supersededByExecutionId: null,
          now: this.ctx.now().toISOString(),
        }),
      );
    } catch {
      // 状态已被其他路径处理时保持既有事件。
    }
    if (this.state.running.get(roleId) === running) {
      this.state.running.delete(roleId);
    }
    this.state.detached.add(running);
  }

  private isIdle(roleId: string): boolean {
    if (this.state.running.has(roleId)) {
      return false;
    }
    if ((this.state.backgroundToolsByRole.get(roleId) ?? 0) > 0) {
      // 仍有转后台的工具在途：结算后可能续行，不算空闲。
      return false;
    }
    if ((this.state.segmentAnnotations.get(roleId)?.size ?? 0) > 0) {
      // 表情标注晚于正文完成，但仍属于本轮演出的收尾工作。
      return false;
    }
    if ([...this.state.detached].some((running) => running.roleId === roleId)) {
      return false;
    }
    if ((this.state.pendingContinuations.get(roleId)?.length ?? 0) > 0) {
      return false;
    }
    if (this.ctx.stageVerifier?.isBusy(roleId)) {
      return false;
    }
    try {
      const hasStory = this.ctx.withConversationStore(roleId, (store) =>
        store.hasPendingStoryContinue(),
      );
      if (hasStory) {
        return false;
      }
      const pending = this.ctx.withConversationStore(roleId, (store) =>
        store.listPendingWindows(),
      );
      return pending.every((window) =>
        !window.mobileCount && this.state.blockedWindows.has(windowKey(roleId, window.windowId)),
      );
    } catch {
      return true;
    }
  }

  private isQuiescent(roleId: string): boolean {
    // 等待彻底静止和普通回复空闲分开，下一轮消息不会被提取流挡住。
    if (this.ctx.sceneExtraction?.isBusy(roleId)) return false;
    if ((this.state.segmentAnnotations.get(roleId)?.size ?? 0) > 0) {
      return false;
    }
    if (this.ctx.stageVerifier?.isBusy(roleId)) {
      return false;
    }
    // 已停止角色不会再启动续行；队列里的搁置续行由删除流程丢弃（283 §12 R03）。
    if (this.ctx.activity !== null && !this.ctx.activity.canStart(roleId)) {
      return true;
    }
    return (this.state.pendingContinuations.get(roleId)?.length ?? 0) === 0;
  }

  async waitForIdle(roleId: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.isIdle(roleId) && !this.queue.isWaiting("wake:"+roleId)) {
        return;
      }
      await delay(20);
    }
    throw new Error("CONVERSATION_IDLE_TIMEOUT");
  }

  /**
   * 删除角色前确认没有前台执行、后台工具、差分标注或待续行。
   * 与 isIdle 不同，不把「已领取但被停止搁置的待处理窗口」算作在途。
   */
  async waitForQuiescent(roleId: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.isRunning(roleId) && this.isQuiescent(roleId)) {
        return;
      }
      await delay(20);
    }
    throw new Error("CONVERSATION_QUIESCE_TIMEOUT");
  }
}
