import type { AgentRunResult, AgentSegmentStopKind, AgentTaskAction } from "../../domain/conversation.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { AutonomyStore } from "../../storage/conversation/autonomy-store.js";
import type { CommitConversationTaskDecision } from "../../storage/conversation/conversation-store.js";
import { EngineeringJobs, engineeringWait } from "../../storage/conversation/engineering-jobs.js";
import { pendingTaskRequirement, requiresReviewedDelivery, reviewedDelivery } from "../../storage/conversation/task-plans.js";
import { TASK_REPLY_USER_WAIT_REASONS, TaskReplyRequests } from "../../storage/conversation/task-reply-requests.js";
import { CIRCUIT_FAILURE_THRESHOLD } from "./turn-engine.js";

type Decision = CommitConversationTaskDecision;
type Resolution = { decision: Decision; notice?: string; reviewedText?: boolean };

export interface TaskResourceGrants {
  grantTaskResources(storage: RoleStorage, roleId: string, taskId: string): string[];
}

export interface RoomTaskAnchor {
  roomId: string;
  turnId: string;
  revision: number;
  roleId: string;
  executionId: string;
  taskId: string;
}

/** 一段执行只提议收尾。决定、回执与活动都属于同一个任务。 */
export class TaskLifecycle {
  constructor(private readonly storage: RoleStorage, private readonly roleId: string) {}

  initiate(grants: TaskResourceGrants, executionId: string, goal: string): string {
    const { business } = this.storage;
    const roleId = this.roleId;
    return business.db.transaction(() => {
      const { taskId } = business.createTask({ roleId, goal, origin: "user", initiatorExecutionId: executionId });
      business.linkExecutionTask({ roleId, executionId, taskId, relation: "initiates" });
      grants.grantTaskResources(this.storage, roleId, taskId);
      return taskId;
    })();
  }

  /** 只认角色库内同房间、同一发言修订下的最后一段主执行。 */
  roomSource(roomId: string, turnId: string, revision: number) {
    const row = this.storage.business.db.prepare(`SELECT et.task_id AS taskId, x.execution_id AS executionId,
        x.status AS executionStatus, t.status, t.wait_reason AS waitReason
      FROM executions x JOIN execution_tasks et USING(execution_id) JOIN tasks t USING(task_id)
      WHERE t.role_id=? AND x.role_id=t.role_id AND x.room_id=? AND x.room_turn_id=? AND x.room_turn_revision=?
        AND x.window_id IS NULL AND et.relation IN ('initiates','continues')
        AND NOT EXISTS (SELECT 1 FROM execution_tasks e2 JOIN executions later USING(execution_id)
          WHERE e2.task_id=t.task_id AND e2.relation IN ('initiates','continues') AND later.rowid>x.rowid)
      ORDER BY x.rowid DESC LIMIT 1`).get(this.roleId, roomId, turnId, revision) as {
        executionId: string; taskId: string; status: string; waitReason: string | null; executionStatus: string;
      } | undefined;
    if (!row) return null;
    const { taskId, executionId } = row;
    const anchor = { roomId, turnId, revision, taskId, executionId, roleId: this.roleId };
    return { anchor, ...row };
  }

  roomReadiness(anchor: RoomTaskAnchor): "ready" | "waiting" | "closed" {
    const source = this.roomSource(anchor.roomId, anchor.turnId, anchor.revision);
    if (anchor.roleId !== this.roleId || !source || source.executionId !== anchor.executionId ||
        source.taskId !== anchor.taskId || source.executionStatus === "running") return "closed";
    if (source.status !== "active" && !(source.status === "paused" && source.waitReason === engineeringWait)) return "closed";
    const jobs = new EngineeringJobs(this.storage.business.db);
    if (jobs.running(anchor.taskId)) return "waiting";
    return source.status === "active" || jobs.awaiting(anchor.taskId) ? "ready" : "closed";
  }

  /** 与新执行的写入处于同一事务。只有原等待仍有效才接回，未返回的工程照常保留。 */
  attachRoomTask(anchor: RoomTaskAnchor, executionId: string, playerReply: boolean) {
    const { business } = this.storage;
    const roleId = this.roleId, taskId = anchor.taskId;
    const current = this.roomSource(anchor.roomId, anchor.turnId, anchor.revision);
    if (!current || current.executionId !== anchor.executionId || current.taskId !== taskId ||
        (playerReply
          ? current.status !== "paused" || !TASK_REPLY_USER_WAIT_REASONS.some(reason => reason === current.waitReason)
          : this.roomReadiness(anchor) !== "ready")) throw new Error("ROOM_TASK_WAIT_CHANGED");
    if (current.status === "paused") business.resumeTask({ roleId, taskId });
    business.linkExecutionTask({ roleId, taskId, executionId, relation: "continues" });
    const claimed = new EngineeringJobs(business.db).claim(taskId, executionId);
    if (current.waitReason === engineeringWait && !claimed) throw new Error("PI_WAKE_CLAIM_CONFLICT");
  }

  suspendRoomTask(anchor: RoomTaskAnchor): void {
    const { business } = this.storage;
    const source = this.roomSource(anchor.roomId, anchor.turnId, anchor.revision);
    if (source?.executionId === anchor.executionId && source.taskId === anchor.taskId &&
        (source.status === "active" || source.waitReason === engineeringWait)) {
      business.db.prepare(`UPDATE tasks SET status='paused', wait_reason='ROOM_TURN_CHANGED',
        end_reason='原群聊发言已失效', continuable=0, updated_at=?
        WHERE role_id=? AND task_id=? AND (status='active' OR (status='paused' AND wait_reason=?))`)
        .run(new Date().toISOString(), this.roleId, anchor.taskId, engineeringWait);
    }
  }

  /** 有待回收的回执或未验收步骤时，不向窗口流式投递可能的成功结论。 */
  holdsOutput(taskId: string | null): boolean {
    if (!taskId) return false;
    const { db } = this.storage.business;
    return new EngineeringJobs(db).awaiting(taskId) || requiresReviewedDelivery(db, taskId) ||
      pendingTaskRequirement(db, taskId) !== null;
  }

  resolve(result: AgentRunResult, continuation: boolean): Resolution | null {
    const { taskId, segment, taskAction } = result;
    if (!taskId) return null;
    const next = this.check(taskId, taskAction, segment.stopKind);
    const { business } = this.storage;
    const task = business.getTask(this.roleId, taskId);
    if (task.status !== "active") throw new Error("TASK_NO_LONGER_ACTIVE");
    const counting = continuation && next.decision.action.kind === "continue";
    // 计划尚未通过时，重复查询、写笔记和重复声明完成都不算推进。
    const noProgress = !counting ? task.consecutiveNoProgress
      : this.hasProgress(result, next) ? 0 : task.consecutiveNoProgress + 1;
    business.setTaskCircuitCounters({
      roleId: this.roleId, taskId, consecutiveNoProgress: noProgress,
      consecutiveFailures: business.taskToolFailureStreak(this.roleId, taskId)?.count ?? 0,
    });
    if (counting && noProgress >= CIRCUIT_FAILURE_THRESHOLD) return this.breaker(taskId);
    if (!next.notice && requiresReviewedDelivery(business.db, taskId)) {
      const { action } = next.decision;
      if (action.kind === "finish" && action.status === "completed") {
        const text = reviewedDelivery(business.db, taskId);
        if (!text) throw new Error("TASK_REVIEWED_DELIVERY_MISSING");
        return { ...next, notice: text, reviewedText: true };
      }
      // 交付正文的委托不能把模型的阶段性复述当成可展示的草稿。
      return { ...next, notice: action.kind === "finish" ? "任务未完成，尚未交付正文。"
        : action.kind === "pause" ? "任务已暂停，尚未交付正文。" : "正在核对最终稿。" };
    }
    return next;
  }

  /** 补交只承认当前执行实际提交的签审稿。回复前断流时不能仅凭模型的结束请求判成功。 */
  recover(taskId: string, executionId: string, action: Decision["action"] | null): Resolution {
    const next = this.check(taskId, action);
    const { db } = this.storage.business;
    if (next.decision.action.kind === "finish" && next.decision.action.status === "completed") {
      const text = reviewedDelivery(db, taskId);
      if (text && !db.prepare(`SELECT 1 FROM executions e WHERE e.execution_id=? AND e.status='completed'
          AND (json_extract(e.room_result_json,'$.text')=? OR EXISTS (
            SELECT 1 FROM messages m WHERE m.execution_id=e.execution_id AND m.window_id=e.window_id
              AND m.sender='assistant' AND m.status='completed' AND m.content=?))`).get(executionId, text, text)) {
        return this.check(taskId, { kind: "pause", reason: "TASK_REVIEWED_DELIVERY_MISSING" });
      }
    }
    return next;
  }

  private hasProgress(result: AgentRunResult, next: Resolution): boolean {
    const { db } = this.storage.business;
    const { taskId, action } = next.decision;
    if (next.notice && action.kind === "continue") {
      const previous = db.prepare(`SELECT json_extract(x.task_decision_json,'$.action.reason') AS reason FROM executions x
        JOIN execution_tasks et USING(execution_id)
        WHERE et.task_id=? AND et.relation IN ('initiates','continues') AND x.status='completed'
        ORDER BY x.rowid DESC LIMIT 1`).get(taskId) as { reason: string | null } | undefined;
      return previous?.reason !== action.reason;
    }
    return result.segment.successfulToolCalls > 0 || result.segment.progressNotes > 0;
  }

  private breaker(taskId: string): Resolution {
    return {
      decision: { taskId, action: { kind: "pause", reason: "TASK_CIRCUIT_BREAKER", waitReason: "CIRCUIT_BREAKER" } },
      notice: "（任务先暂停一下）连续多次执行没有取得进展。已保存现有结果，请确认接下来要调整目标还是取消任务。",
    };
  }

  /** 恢复旧决定和异常补交时也必须重新验证当前业务事实。 */
  private check(taskId: string, action: AgentTaskAction | Decision["action"] | null, stop?: AgentSegmentStopKind | null): Resolution {
    if (stop === "circuit_breaker") return this.breaker(taskId);
    if (action?.kind === "pause") {
      const waitReason = "waitReason" in action ? action.waitReason : undefined;
      return { decision: { taskId, action: { kind: "pause", reason: action.reason, waitReason: waitReason ?? "AWAITING_USER_INPUT" } } };
    }
    if (action?.kind === "finish" && action.status === "failed") {
      return { decision: { taskId, action: { kind: "finish", status: "failed", endReason: action.endReason } } };
    }
    const { db } = this.storage.business;
    if (new EngineeringJobs(db).awaiting(taskId)) {
      return {
        decision: { taskId, action: { kind: "pause", reason: "等待工程回执", waitReason: engineeringWait } },
        notice: "工程已交办，等收到全部回执后我再核对结果。",
      };
    }
    const pending = pendingTaskRequirement(db, taskId);
    if (pending !== null) {
      return {
        decision: { taskId, action: { kind: "continue", reason: pending } },
        notice: "当前进度已保存，还有步骤需要核验，我会接着处理。",
      };
    }
    if (action?.kind === "continue" || stop === "round_limit" || stop === "continue_requested") {
      return { decision: { taskId, action: { kind: "continue", reason: action?.kind === "continue" ? action.reason : stop! } } };
    }
    return { decision: { taskId, action: { kind: "finish", status: "completed", endReason: action?.endReason ?? "回复完成" } } };
  }

  /** 只返回本次实际终结的任务号，调用方在最外层事务提交后再执行收尾。 */
  apply(decision: Decision, executionId: string, now: string, activityId?: string | null): string | undefined {
    const { action, taskId } = decision;
    if (action.kind === "continue") return;
    const { business } = this.storage;
    const roleId = this.roleId;
    return business.db.transaction(() => {
      if (business.getTask(roleId, taskId).status !== "active") return;
      const autonomy = new AutonomyStore(business.db, roleId);
      if (action.kind === "finish") {
        business.finishTask({ roleId, taskId, status: action.status, endReason: action.endReason });
        autonomy.cancelPendingBudgetResumes(taskId, "TASK_ENDED", now);
        return taskId;
      }
      const waitReason = action.waitReason ?? "AWAITING_USER_INPUT";
      business.pauseTask({ roleId, taskId, endReason: action.reason, waitReason });
      const activity = activityId ? autonomy.getActivity(activityId) : autonomy.getActivityByExecution(executionId);
      if (activity?.status === "running") {
        autonomy.updateActivity({ activityId: activity.activityId, status: "paused", now });
      }
      if (!(TASK_REPLY_USER_WAIT_REASONS as readonly string[]).includes(waitReason)) return;
      // 只有本段真正投递的自主分享能登记待回复。历史无效锚点不应回滚暂停。
      try {
        const requests = new TaskReplyRequests(business.db, roleId);
        const anchor = requests.findProactiveShareAnchor({ taskId, executionId, activityId: activity?.activityId ?? null });
        if (anchor) requests.register({ taskId, ...anchor, now });
      } catch {
        // 无法验证锚点时只保留真实暂停。
      }
    })();
  }
}
