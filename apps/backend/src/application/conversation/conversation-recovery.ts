import { ReflectionOpportunityStore } from "../../storage/conversation/reflection-opportunity-store.js";
import { ROLE_STOP_TASK_END_REASON } from "../../domain/role-activity.js";
import { logReflectionFailure } from "./autonomy-reflection.js";
import { SceneExtractionStore } from "../../storage/conversation/scene-extraction-store.js";
import { EngineeringJobs, engineeringWait } from "../../storage/conversation/engineering-jobs.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { AutonomyRecordStore } from "../../storage/conversation/autonomy-record-store.js";
import type {
  PrimaryExecutionTask,
  RecoverableTaskContinuation,
  RecoveredExecution,
} from "../../storage/conversation/conversation-store.js";
import { AutonomyStore } from "../../storage/conversation/autonomy-store.js";
import { LatestMessageOperations } from "../../storage/conversation/latest-message-operations.js";
import { hasCognitionDelivery, isMobileExecution } from "../../storage/role/mobile-history.js";
import { TaskLifecycle } from "./task-lifecycle.js";
import type { RoleStorageLease } from "../role/role-access.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import type { ExecutionRecord } from "../../storage/role/role-store.js";
import type {
  AutonomyExecutionContext,
  ConversationContext,
  ResumableExecution,
} from "./conversation-internal-types.js";
import { windowKey } from "./conversation-prompt-builder.js";

interface RecoveryDeps extends Pick<ConversationContext,
  | "state" | "roleAccess" | "appStore" | "withConversationStore" | "now" | "timeZone"
  | "activity" | "autonomy" | "exchanges" | "memoryRuntime" | "stageVerifier" | "sceneExtraction" | "schedule"> {
  readonly runner: Pick<ConversationContext["runner"], "afterTaskFinished">;
  readonly scheduler: Pick<ConversationContext["scheduler"],
    "queueTaskContinuation" | "registerFirstActivation" | "armWakeTimer" | "runTurn">;
}

/**
 * 启动恢复协调器：把宿主重启前的在途执行、已提交但未落实的任务决定
 * 和被打断的工程回执接回统一调度。
 */
export class ConversationRecovery {
  constructor(private readonly ctx: RecoveryDeps) {}

  recoverOnStartup(): number {
    let recovered = 0;
    for (const index of this.ctx.appStore.listRoleIndexes()) {
      if (index.initStatus !== "ready") {
        continue;
      }
      try {
        const now = this.ctx.now().toISOString();
        this.ctx.exchanges.recover(index.roleId);
        const lease = this.ctx.roleAccess.borrow(index.roleId);
        const storage = lease.storage;
        let interrupted: RecoveredExecution[] = [];
        let superseded: RecoverableTaskContinuation[] = [];
        const resumable: ResumableExecution[] = [];
        let pendingUserRecovery = false;
        let pendingStoryRecovery = false;
        try {
          if (!this.ctx.sceneExtraction?.hostExperiment) {
            // 新宿主没有显式授权。历史待办作废，不能等到以后恰好配上模型时再转发。
            new SceneExtractionStore(storage.business.db, index.roleId).discardOpen(now);
          }
          const store = new ConversationStore(
            storage.business.db,
            index.roleId,
            this.ctx.timeZone,
          );
          const jobs = new EngineeringJobs(storage.business.db);
          jobs.discardTerminalWakes();
          const latestMessages = new LatestMessageOperations(
            storage.business.db,
            index.roleId,
          );
          for (const job of jobs.listRunning()) jobs.recoverResult(job.jobId, now);
          const interruptedMobileWindows = new Set<string>();
          for (const execution of store.listRunningExecutions()) {
            // 手机执行不进普通任务检查点。中断结算后即使该条不能重发，仍须唤醒排在后面的来信。
            if (execution.windowId !== null && (isMobileExecution(storage.business.db, execution.executionId) ||
                hasCognitionDelivery(storage.business.db, execution.executionId))) {
              interruptedMobileWindows.add(execution.windowId);
              continue;
            }
            // DL-204：重新生成的替换执行不续跑，交由批量中断恢复判失败后
            // 按真实终态恢复原回复，避免重复生成或遗留隐藏标记。
            if (
              execution.windowId !== null &&
              latestMessages.isPendingRegenerationAttempt(
                execution.windowId,
                execution.executionId,
              )
            ) {
              continue;
            }
            const resumableTask = this.resumableTask(
              store,
              storage,
              execution,
            );
            if (resumableTask === null) {
              continue;
            }
            resumable.push({
              execution,
              taskId: resumableTask.task?.taskId ?? null,
              taskStatus: resumableTask.task?.status ?? null,
              taskOrigin: resumableTask.task?.origin ?? null,
              windowId: execution.windowId!,
            });
            if (!resumableTask.settlePublished) store.failRunningModelCalls(execution.executionId, now);
          }
          const resumableIds = resumable.map(
            (item) => item.execution.executionId,
          );
          store.reconcileInterruptedInternalTools(now);
          const autonomyStore = new AutonomyStore(
            storage.business.db,
            index.roleId,
            this.ctx.timeZone,
          );
          try {
            autonomyStore.reconcileToolReservations(now);
          } catch {
            // 预留结算失败保留原状态，后续启动继续重试。
          }
          interrupted = store.recoverInterruptedExecutions(now, resumableIds);
          // DL-204：按替换执行的真实终态结算遗留的重新生成标记，避免重启后
          // 原回复一直被收起、窗口永远停留在「处理中」。
          try {
            latestMessages.reconcilePendingRegenerations({
              settlePaused: true,
              now,
            });
          } catch {
            // 单个窗口结算失败保留标记，后续调度或下次启动重试。
          }
          // 进程中断的续写意图已回到待领取；重启后由统一调度重新领取。
          pendingStoryRecovery = store.hasPendingStoryContinue();
          store.failOrphanedModelCalls(now);
          superseded = store.listSupersededTaskContinuations();
          storage.business.recoverInterruptedToolCalls(
            index.roleId,
            now,
            resumableIds,
          );
          this.reconcileCommittedGaps(
            storage,
            store,
            autonomyStore,
            index.roleId,
            now,
            interrupted,
          );
          // 活动已恢复，宿主却可能在内存续行被领取前退出。停止中的角色仍须等本人恢复。
          if (this.ctx.activity?.canStart(index.roleId)) {
            for (const target of store.listStoppedTaskContinuations(ROLE_STOP_TASK_END_REASON))
              this.ctx.scheduler.queueTaskContinuation(index.roleId, target);
          }
          for (const { windowId, mobileCount } of store.listPendingWindows()) {
            // 手机短信从原提交重新鉴权。桌面失败仍按原批次阻塞，允许手机在同窗单独处理。
            if (mobileCount || interruptedMobileWindows.has(windowId)) pendingUserRecovery = true;
            const batch = store.pendingBatch(windowId);
            if (!batch || batch.mobileSubmissionId !== null) continue;
            const failed = store.getFailedReply(windowId);
            if (failed && failed.errorCode !== "PROCESS_INTERRUPTED") {
              if (failed.autoRetryPending) pendingUserRecovery = true;
              else this.ctx.state.blockedWindows.add(windowKey(index.roleId, windowId));
            }
            if (batch.taskId !== null) pendingUserRecovery = true;
          }
        } finally {
          lease.release();
        }
        if (this.ctx.sceneExtraction?.hostExperiment) this.ctx.sceneExtraction.recoverRole(index.roleId);
        this.ctx.stageVerifier?.recoverRole(index.roleId);
        // 已提交的 continue 由 reconcileCommittedGaps 放回队列，即使没有中断执行也要调度。
        let continuationQueued = this.ctx.state.pendingContinuations.has(index.roleId);
        const resumableTaskIds = new Set(
          resumable
            .map((item) => item.taskId)
            .filter((taskId): taskId is string => taskId !== null),
        );
        for (const item of interrupted) {
          if (item.taskId !== null && !resumableTaskIds.has(item.taskId)) {
            continuationQueued = this.fallbackFromResume(index.roleId, item) || continuationQueued;
          }
        }
        for (const item of superseded) {
          if (resumableTaskIds.has(item.taskId)) {
            continue;
          }
          this.ctx.scheduler.queueTaskContinuation(index.roleId, {
            taskId: item.taskId,
            windowId: item.windowId,
          });
          continuationQueued = true;
        }
        let resumeFallback = false;
        for (const item of resumable) {
          if (this.startResumedExecution(index.roleId, item)) {
            recovered += 1;
            continue;
          }
          resumeFallback = true;
          continuationQueued =
            this.fallbackFromResume(index.roleId, item) || continuationQueued;
        }
        recovered += interrupted.length;
        this.ctx.scheduler.registerFirstActivation(index.roleId);
        this.ctx.scheduler.armWakeTimer(index.roleId);
        if (continuationQueued || pendingUserRecovery || pendingStoryRecovery || resumeFallback || this.ctx.autonomy?.hasPendingShares(index.roleId) || this.ctx.withConversationStore(index.roleId, s => s.nextEngineeringDelivery())) {
          this.ctx.schedule(index.roleId);
        }
      } catch (error) {
        logReflectionFailure("CONVERSATION_RECOVERY_FAILED", index.roleId, error);
        // 单个角色损坏不应阻止后端启动；读取时仍会返回存储错误。
      }
    }
    return recovered;
  }

  private resumableTask(
    store: ConversationStore,
    storage: RoleStorage,
    execution: ExecutionRecord,
  ): { task: PrimaryExecutionTask | null; settlePublished?: boolean } | null {
    if (execution.status !== "running" || execution.windowId === null) {
      return null;
    }
    let roleVersion: number;
    try {
      roleVersion = store.getRoleContext().stateVersion;
    } catch {
      return null;
    }
    if (
      execution.stateVersionLoaded === null ||
      execution.stateVersionLoaded !== roleVersion
    ) {
      return null;
    }
    const task = store.getPrimaryExecutionTask(execution.executionId);
    if (task !== null && task.status !== "active") {
      return null;
    }
    const pending = store.listPendingWindows();
    if (pending.some((window) => window.windowId === execution.windowId && window.messageCount > window.mobileCount)) {
      return null;
    }
    if (!storage.checkpoint.hasCompletedCheckpoint(execution.executionId)) return null;
    const output = store.outputs.readLatestOutput(execution.executionId);
    if (output) {
      const saved = storage.checkpoint.loadLatestCheckpoint(execution.executionId);
      if (saved?.nextNode === "done") {
        // 图已结束，只差业务提交。公开回复必须完整发布，纯私人收尾另验原活动和工具回执。
        const { modelCallId, text, pendingCalls } = saved.state;
        if (!modelCallId || pendingCalls.length || !store.modelCalls.hasSucceeded(execution.executionId, modelCallId) ||
            output.state !== "open" || output.publishedText !== text) return null;
        if (!output.publishedOrdinal && (task?.origin !== "autonomous" || saved.state.taskId !== task.taskId ||
            saved.state.executionId !== execution.executionId || saved.state.windowId !== execution.windowId ||
            !new AutonomyRecordStore(storage.business.db, execution.roleId).canSettlePrivate(saved.state))) return null;
        store.outputs.verifiedSegments(output);
        return { task, settlePublished: true };
      }
    }
    return { task };
  }

  private reconcileCommittedGaps(
    storage: RoleStorage,
    store: ConversationStore,
    autonomyStore: AutonomyStore,
    roleId: string,
    now: string,
    interrupted: RecoveredExecution[],
  ): void {
    const gaps = store.listCommittedExecutionGaps();
    // 任务仍要接着做，不能把前一段执行的结束同时当作唤醒结束，再额外安排一次补发。
    const continuing = new Set(interrupted.filter(item =>
      item.taskOrigin === "autonomous" && item.taskStatus === "active" && item.windowId &&
      item.triggerType !== "user_message").map(item => item.executionId));
    // 同一任务可能有多条已完成执行：旧暂停在续行后已不是当前决定，
    // 只落实最后一条尚未执行的终态决定。查询按提交顺序返回，
    // 后面的记录覆盖前面的同任务记录。
    const latestByTask = new Map<string, (typeof gaps)[number]>();
    for (const gap of gaps) {
      latestByTask.set(gap.taskId, gap);
    }
    for (const gap of latestByTask.values()) {
      try {
        const task = storage.business.getTask(roleId, gap.taskId);
        if (task.status !== "active") {
          continue;
        }
        const lifecycle = new TaskLifecycle(storage, roleId);
        const { decision } = lifecycle.recover(gap.taskId, gap.executionId, gap.taskDecision?.action ?? null);
        const finished = lifecycle.apply(decision, gap.executionId, now);
        if (decision.action.kind === "continue" && gap.windowId !== null) {
          continuing.add(gap.executionId);
          this.ctx.scheduler.queueTaskContinuation(roleId, {
            taskId: gap.taskId,
            windowId: gap.windowId,
            sourceExecutionId: gap.executionId,
          });
        }
        if (finished) this.ctx.runner.afterTaskFinished(roleId, finished);
      } catch {
        // 单个任务收尾失败不阻塞其他恢复；下次启动仍可重试。
      }
    }
    try {
      storage.business.endOpenResourceContinuationsForTerminalTasks(roleId, now);
    } catch {
      // 资源清理失败保留记录，下次启动按任务终态重试。
    }
    try {
      autonomyStore.reconcileTerminalActivities(now, continuing);
      new ReflectionOpportunityStore(storage.business.db, roleId, this.ctx.timeZone).reconcile(now);
    } catch {
      // 活动收尾失败保留原记录，下次启动重试。
    }
    if (gaps.length > 0) {
      this.ctx.memoryRuntime?.notifyEvidence(roleId);
    }
  }

  private startResumedExecution(
    roleId: string,
    item: ResumableExecution,
  ): boolean {
    if (this.ctx.state.running.has(roleId)) {
      return false;
    }
    let lease: RoleStorageLease | null = null;
    try {
      lease = this.ctx.roleAccess.borrow(roleId);
      const storage = lease.storage;
      const store = new ConversationStore(
        storage.business.db,
        roleId,
        this.ctx.timeZone,
      );
      const execution = store.getExecution(item.execution.executionId);
      if (execution.status !== "running" || execution.windowId === null) {
        lease.release();
        return false;
      }
      const task =
        item.taskId === null
          ? null
          : storage.business.getTask(roleId, item.taskId);
      if (task !== null && task.status !== "active") {
        lease.release();
        return false;
      }
      const pendingMessages = store.listClaimedMessages(execution.executionId);
      const activity =
        this.ctx.autonomy?.getActivityByExecution(roleId, execution.executionId) ??
        null;
      const autonomous = (task?.origin === "autonomous" && execution.triggerType !== "user_message") || activity !== null;
      const autonomyContext: AutonomyExecutionContext | null = autonomous
        ? {
            activityId: activity?.activityId ?? null,
            wakeId: activity?.wakeId ?? null,
            intent: task?.goal ?? "继续中断的自主活动",
            resumed: true,
          }
        : null;
      const storyContext = store.getExecutionStoryContext(execution.executionId);
      store.appendStreamEvent({
        windowId: execution.windowId,
        executionId: execution.executionId,
        type: "execution_started",
        payload: {
          executionId: execution.executionId,
          windowId: execution.windowId,
          triggerType: execution.triggerType,
          taskId: task?.taskId ?? null,
          messageIds: pendingMessages.map((message) => message.messageId),
          ...(storyContext.storyIntentId === null
            ? {}
            : {
                triggerKind: "story_continue",
                storyIntentId: storyContext.storyIntentId,
              }),
          dialogueMode: storyContext.dialogueMode,
          recovered: true,
        },
        now: this.ctx.now().toISOString(),
      });
      this.ctx.scheduler.runTurn(lease, store, execution.windowId, {
        execution, pendingMessages, taskId: task?.taskId ?? null, autonomy: autonomyContext, resume: true,
      });
      return true;
    } catch {
      lease?.release();
      return false;
    }
  }

  private fallbackFromResume(
    roleId: string,
    item: ResumableExecution | RecoveredExecution,
  ): boolean {
    // 缺少节点检查点的执行已在批量中断恢复时结算，只有续跑启动失败才需在此结算。
    if ("execution" in item) {
      try {
        this.ctx.withConversationStore(roleId, (store) => {
          if (store.getExecution(item.execution.executionId).status !== "running") {
            return;
          }
          const now = this.ctx.now().toISOString();
          store.failRunningModelCalls(
            item.execution.executionId,
            now,
            "RECOVERY_RESUME_FAILED",
          );
          store.interruptExecution({
            executionId: item.execution.executionId,
            status: "failed",
            reason: "RECOVERY_RESUME_FAILED",
            errorCode: "RECOVERY_RESUME_FAILED",
            now,
          });
        });
      } catch {
        return false;
      }
    }
    const {taskId, windowId, taskStatus, taskOrigin} = item;
    if (!taskId || !windowId || taskStatus !== "active") return false;
    const engineering = this.ctx.roleAccess.withStore(roleId, storage => {
      const jobs = new EngineeringJobs(storage.business.db);
      if (jobs.awaiting(taskId)) {
        storage.business.pauseTask({ roleId, taskId, waitReason: engineeringWait, endReason: "等待工程回执" });
        return "waiting";
      }
      return jobs.receipts(taskId, "execution" in item ? item.execution.executionId : item.executionId).length ? "claimed" : null;
    });
    if (engineering === "waiting") return true;
    const triggerType = "execution" in item ? item.execution.triggerType : item.triggerType;
    // 用户已答复自主提问并被领取后崩溃。答复消息本身已能接回原任务，不再另排自主续行。
    if (triggerType === "user_message" &&
        this.ctx.withConversationStore(roleId, store => store.pendingBatch(windowId)?.taskId) === taskId) return true;
    if (taskOrigin === "autonomous" || engineering === "claimed" || triggerType === "tool_result") {
      const sourceExecutionId = "execution" in item ? item.execution.executionId : item.executionId;
      this.ctx.scheduler.queueTaskContinuation(roleId, { taskId, windowId,
        ...(taskOrigin === "autonomous" && { sourceExecutionId }) });
      return true;
    }
    return false;
  }
}
