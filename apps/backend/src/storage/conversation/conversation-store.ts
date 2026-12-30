import { StoryChoiceStore } from "./story-choice-store.js";
import { ConcernSignalStore } from "../memory/concern-signal-store.js";
import { AutonomyRecordStore } from "./autonomy-record-store.js";
import { AutonomyStore } from "./autonomy-store.js";
import type { AutonomyFinish } from "../../domain/autonomy-record.js";
import { AutonomyScheduleStore } from "./autonomy-schedule-store.js";
import { cancelQueuedStory } from "./story-intent.js";
import { ExecutionOutputStore } from "./execution-output-store.js";
import { insertAssistantRow, type AssistantMessageInput } from "./assistant-message.js";
import { MessageSegmentWriter, type InlinePerformanceInput, type SceneBackgroundPoint } from "./message-segment-writer.js";
import { parseJsonObject, parseJsonValue } from "./conversation-json.js";
import { ModelCallStore, type StartModelCallInput, type FinishModelCallInput } from "./model-call-store.js";
import { ToolReceiptStore, type SaveInternalToolReceiptInput, type RecordToolMeteringInput } from "./tool-receipt-store.js";
import { MessageSegmentReader, mapSegment, type SegmentRow } from "./message-segment-reader.js";
import { ExecutionRecoveryStore, type CommitConversationTaskDecision, type RecoveredExecution,
  type RecoverableTaskContinuation, type PrimaryExecutionTask, type CommittedExecutionGap } from "./execution-recovery-store.js";
import { EngineeringJobs } from "./engineering-jobs.js";
import { pendingTaskRequirement, requiresReviewedDelivery } from "./task-plans.js";
import { TaskReplyRequests } from "./task-reply-requests.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { randomUUID } from "node:crypto";
import { observeDialogue } from "./dialogue-batches.js";
import type { SceneBackground } from "../../domain/scene-background.js";
import type Database from "better-sqlite3";
import { SceneImageStore } from "../media/scene-image-store.js";
import { StreamReplay } from "./stream-replay.js";
import { appendStreamEvent } from "./stream-event.js";
import type {
  ClaimedMessage,
  ConversationActiveReply,
  ConversationExecutionDetail,
  FailedReply,
  ConversationMessageView,
  ConversationStreamEvent,
  ConversationStreamType,
  MessageDetail,
  MessageSegmentRecord,
  PendingWindow,
} from "../../domain/conversation.js";
import {
  AppError,
  ExecutionNotFoundError,
  ExecutionNotRunningError,
  MessageNotFoundError,
  StateVersionConflictError,
  WindowNotFoundError,
} from "../../domain/errors.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";
import { hasCognitionDelivery, isMobileExecution } from "../role/mobile-history.js";
import { SceneLedgerStore, type WindowSceneStateRecord } from "./scene-ledger-store.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { INTERNAL_WINDOW_SOURCE, registerMessageEvidence } from "../memory/evidence.js";
import { RoleDialoguePresetStore } from "../role/role-dialogue-preset-store.js";
import { readWebToolProjection } from "./web-reading.js";
import { MessageAttachmentStore } from "./message-attachments.js";
import { MessageReferenceStore } from "./message-references.js";
import { deliveredReceiptColumn } from "../role/role-store.js";
import type {
  DialogueMode,
  ExecutionRecord,
  ExecutionStatus,
  ExecutionTriggerType,
  MessageRecord,
  MessageChannel,
  ToolCallRecord,
  ToolResultRecord,
} from "../role/role-store.js";

interface ExecutionRow {
  execution_id: string;
  role_id: string;
  window_id: string | null;
  trigger_type: ExecutionTriggerType;
  trigger_message_id: string | null;
  status: ExecutionStatus;
  state_version_loaded: number | null;
  state_version_committed: number | null;
  superseded_by_execution_id: string | null;
  decision_round: number | null;
  dialogue_preset_version: number | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  delivered_receipt?: string;
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  content: string;
  source_platform: string;
  channel: MessageChannel;
  status: string;
  sequence: number;
  submission_id: string | null;
  created_at: string;
  updated_at: string;
}

const mobileSubmissionSql = `(m.submission_id GLOB '${MOBILE_SUBMISSION_PREFIX}*'
  OR EXISTS (SELECT 1 FROM mobile_submissions s WHERE s.message_id = m.message_id))`;

// 兼容旧进程已把失败的只读执行放回待领取队列的情况。手机由自己的重试令牌授权。
const dispatchableInputSql = `(m.execution_id IS NULL OR ${mobileSubmissionSql} OR NOT EXISTS (
  SELECT 1 FROM mobile_cognition_deliveries d JOIN executions ex ON ex.execution_id=d.execution_id
  WHERE d.execution_id=m.execution_id AND ex.status='failed'))`;

// 预判、领取和失败重试对准同一批。旧版手机每条单独领取，桌面失败阻塞时只准越过它领取手机消息。
const firstPendingBatchSql = (mobileOnly = false) => `
  WITH pending AS MATERIALIZED (
    SELECT m.message_id, m.sequence, m.channel, m.source_platform, r.request_id, burst.batch_id AS burst_id, burst.due_at,
           CASE WHEN ${mobileSubmissionSql} THEN COALESCE(NULLIF(m.submission_id,''), '${MOBILE_SUBMISSION_PREFIX}') END AS mobile_submission_id
      FROM messages m JOIN windows w ON w.window_id = m.window_id
      LEFT JOIN mobile_reply_batch_inputs bi ON bi.message_id=m.message_id
      LEFT JOIN mobile_bursts burst ON burst.batch_id=bi.batch_id
      LEFT JOIN task_reply_requests r ON r.window_id = m.window_id
       AND r.reply_message_id = m.message_id AND r.status = 'settled'
     WHERE m.window_id = @windowId AND w.role_id = @roleId AND m.sender = 'user'
       AND m.status <> 'transfer_interrupted' AND m.deleted_at IS NULL
       AND m.processed_by_execution_id IS NULL AND m.claimed_by_execution_id IS NULL
       AND (burst.phase IS NULL OR burst.phase IN ('collecting','frozen'))
       AND ${dispatchableInputSql}
       ${mobileOnly ? `AND ${mobileSubmissionSql}` : ""}
  ), head AS (
    SELECT * FROM pending ORDER BY sequence LIMIT 1
  ), boundary AS (
    SELECT MIN(p.sequence) AS next_sequence FROM pending p CROSS JOIN head h
     WHERE p.channel <> h.channel OR p.source_platform <> h.source_platform
        OR p.request_id IS NOT h.request_id
        OR (h.burst_id IS NULL AND (p.mobile_submission_id IS NOT h.mobile_submission_id
          OR (h.mobile_submission_id IS NOT NULL AND p.message_id <> h.message_id)))
        OR (h.burst_id IS NOT NULL AND (p.burst_id IS NOT h.burst_id OR EXISTS (
          SELECT 1 FROM messages x LEFT JOIN mobile_reply_batch_inputs xi ON xi.message_id=x.message_id
          WHERE x.window_id=@windowId AND x.sequence BETWEEN h.sequence AND p.sequence
            AND (xi.batch_id IS NOT h.burst_id OR x.claimed_by_execution_id IS NOT NULL
              OR x.processed_by_execution_id IS NOT NULL OR x.deleted_at IS NOT NULL))))
  ), batch AS (
    SELECT p.* FROM pending p CROSS JOIN boundary b
     WHERE (b.next_sequence IS NULL OR p.sequence < b.next_sequence)
       AND coalesce((SELECT due_at FROM head),0) <= CAST(round(unixepoch('subsec')*1000) AS INTEGER)
  )`;

interface PendingMessage {
  message_id: string;
  sequence: number;
  channel: MessageChannel;
  source_platform: string;
  request_id: string | null;
  mobile_submission_id: string | null;
  burst_id: string | null;
}

export interface PendingBatch {
  messageId: string;
  mobileSubmissionId: string | null;
  taskId: string | null;
}

interface StoryIntentRow {
  intent_id: string;
  role_id: string;
  window_id: string;
  submission_id: string;
  status: StoryContinueStatus;
  execution_id: string | null;
  error_code: string | null;
  dialogue_mode: DialogueMode;
  created_at: string;
  updated_at: string;
}

export interface BeginExecutionResult {
  execution: ExecutionRecord;
  messages: ClaimedMessage[];
  taskId: string | null;
}

/** 无用户消息的故事自动推进意图状态（DL-203）。 */
export type StoryContinueStatus =
  | "pending"
  | "claimed"
  | "completed"
  | "failed"
  | "superseded"
  | "paused";

export interface StoryContinueIntentRecord {
  intentId: string;
  roleId: string;
  windowId: string;
  submissionId: string;
  status: StoryContinueStatus;
  executionId: string | null;
  errorCode: string | null;
  dialogueMode: DialogueMode;
  createdAt: string;
  updatedAt: string;
}

export interface BeginStoryContinuationResult {
  execution: ExecutionRecord;
  intent: StoryContinueIntentRecord;
}

/**
 * DL-203：失败故事续写原位重试的存储结果。
 * - `requeued`：本次把同一意图从失败改回待领取，调用方可以调度一次；
 * - `inflight`：意图已在排队或执行，重复点击不再次调度；
 * - `stale`：没有可重试的最新失败意图（已完成、被新轮取代或窗口内已有更新执行）。
 */
export type RetryStoryContinueResult =
  | { status: "requeued"; intent: StoryContinueIntentRecord }
  | { status: "inflight"; intent: StoryContinueIntentRecord }
  | { status: "stale"; intent: StoryContinueIntentRecord | null };

export interface ExecutionStoryContext {
  dialogueMode: DialogueMode;
  /** 非空表示本执行由故事自动推进意图产生（无用户消息）。 */
  storyIntentId: string | null;
}

export interface CommitConversationInput {
  outputEpoch?: number;
  batchDelayMs?: number;
  automaticScene?: import("../../domain/scene-image.js").SceneImageConfigSnapshot | null;
  executionId: string;
  content: string;
  statePatch: Record<string, unknown>;
  sceneOutfitId?: string;
  countsAsConversationRound?: boolean;
  taskDecision?: CommitConversationTaskDecision | null;
  /** DL-206：主对话内联演出标签解析得到的差分／语音绑定。 */
  inlinePerformance?: InlinePerformanceInput;
  sceneBackgrounds?: readonly SceneBackgroundPoint[];
  /** 同事务内提交衍生场景状态，保证在 message_completed 发出前完成落库。 */
  onBeforeComplete?: (context: {
    replyMessage: MessageRecord;
    now: string;
  }) => {
    sceneStateUpdated?: {
      windowId: string;
      version: number;
      updatedKeys: string[];
    };
  } | void;
  now?: string;
}

export interface SegmentAnnotationInput {
  segmentId: string;
  outfitId: string | null;
  spriteAssetId: string | null;
  voiceEmotion?: string | null;
}

export type { InlinePerformanceInput, InlinePerformanceDirectiveInput } from "./message-segment-writer.js";

export interface CommitConversationResult {
  observedBatch: boolean;
  execution: ExecutionRecord;
  replyMessage: MessageRecord;
  stateVersion: number;
  state: Record<string, unknown>;
  decisionRound: number | null;
  event: ConversationStreamEvent;
}

export interface InterruptExecutionInput {
  autoRetryPending?: boolean;
  executionId: string;
  outputEpoch?: number;
  /** 仅兼容没有 V61 输出记录的旧执行。 */
  partialText?: string;
  status: "superseded" | "failed" | "paused";
  reason: string;
  errorCode?: string | null;
  modelErrorReason?: string;
  modelHttpStatus?: number;
  supersededByExecutionId?: string | null;
  /**
   * 为 true 时不释放本执行领取的用户消息（慢工具转后台场景），
   * 消息由原任务的续行接手，避免立即重新决策。
   */
  keepClaimedMessages?: boolean;
  /** DL-206：已产出的内联演出绑定随中断段落一并保存。 */
  inlinePerformance?: InlinePerformanceInput;
  sceneBackgrounds?: readonly SceneBackgroundPoint[];
  now?: string;
}

export interface InterruptExecutionResult {
  execution: ExecutionRecord;
  replyMessage: MessageRecord | null;
  events: ConversationStreamEvent[];
}

export type { CommitConversationTaskDecision, RecoveredExecution, RecoverableTaskContinuation, PrimaryExecutionTask, CommittedExecutionGap };

export class ConversationStore {
  readonly outputs: ExecutionOutputStore;
  readonly modelCalls: ModelCallStore;
  readonly toolReceipts: ToolReceiptStore;
  readonly recovery: ExecutionRecoveryStore;
  readonly segments: MessageSegmentReader;
  private readonly writer: MessageSegmentWriter;
  private readonly replay: StreamReplay;

  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
    private readonly timeZone?: string,
  ) {
    this.replay = new StreamReplay(db, roleId);
    this.outputs = new ExecutionOutputStore(db, roleId, timeZone);
    this.modelCalls = new ModelCallStore(db, roleId);
    this.recovery = new ExecutionRecoveryStore(db, roleId);
    // 保留会话入口的事件写入策略。房间编号不属于直聊窗口，房间执行会将窗口置空。
    this.toolReceipts = new ToolReceiptStore(db, roleId, this.recovery, input => this.appendStreamEvent(input));
    this.segments = new MessageSegmentReader(db, roleId);
    this.writer = new MessageSegmentWriter(db, roleId);
  }

  nextEngineeringDelivery() { return new EngineeringJobs(this.db).nextDelivery(); }

  /** 取消只结算原任务已领取的来信。新来信仍待调度，已经发出的操作独立保存真实回执。 */
  settleCancelledInputs(taskId: string, now: string): void {
    const inputs = this.db.prepare(`UPDATE messages
      SET processed_by_execution_id=claimed_by_execution_id, claimed_by_execution_id=NULL, updated_at=?
      WHERE sender='user' AND processed_by_execution_id IS NULL AND claimed_by_execution_id IN (
        SELECT e.execution_id FROM execution_tasks et JOIN executions e USING(execution_id)
          WHERE et.task_id=? AND e.role_id=? AND et.relation IN ('initiates','continues')
      ) RETURNING message_id, processed_by_execution_id`).all(now, taskId, this.roleId) as
      { message_id: string; processed_by_execution_id: string }[];
    for (const row of inputs) registerMessageEvidence(this.db, {
      roleId: this.roleId, messageIds: [row.message_id], executionId: row.processed_by_execution_id,
      ...(this.timeZone ? { timeZone: this.timeZone } : {}), now,
    });
  }

  listPendingWindows(): (PendingWindow & { mobileCount: number })[] {
    const rows = this.db
      .prepare(
        `SELECT m.window_id, MIN(m.sequence) AS first_sequence,
                MAX(m.created_at) AS last_created_at, COUNT(*) AS message_count,
                COUNT(*) FILTER (WHERE ${mobileSubmissionSql}) AS mobile_count
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE w.role_id = ? AND m.sender = 'user'
            AND m.status <> 'transfer_interrupted'
            AND m.deleted_at IS NULL
            AND m.processed_by_execution_id IS NULL
            AND m.claimed_by_execution_id IS NULL AND ${dispatchableInputSql}
          GROUP BY m.window_id
          ORDER BY MIN(m.created_at) ASC, first_sequence ASC`,
      )
      .all(this.roleId) as Array<{
      window_id: string;
      first_sequence: number;
      last_created_at: string;
      message_count: number;
      mobile_count: number;
    }>;
    return rows.map((row) => ({
      windowId: row.window_id,
      firstSequence: row.first_sequence,
      lastCreatedAt: row.last_created_at,
      messageCount: row.message_count,
      mobileCount: row.mobile_count,
    }));
  }

  getRunningExecution(): ExecutionRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM executions WHERE role_id = ? AND status = 'running' ORDER BY created_at ASC LIMIT 1",
      )
      .get(this.roleId) as ExecutionRow | undefined;
    return row ? mapExecution(row) : null;
  }

  listRunningExecutions(): ExecutionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM executions WHERE role_id = ? AND status = 'running' ORDER BY created_at ASC, rowid ASC",
      )
      .all(this.roleId) as ExecutionRow[];
    return rows.map(mapExecution);
  }

  getRunningExecutionForWindow(windowId: string): ExecutionRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM executions WHERE role_id = ? AND window_id = ? AND status = 'running' ORDER BY created_at ASC LIMIT 1",
      )
      .get(this.roleId, windowId) as ExecutionRow | undefined;
    return row ? mapExecution(row) : null;
  }

  /** 旧库若存在跨来源的任务关联，禁止通过续行路径取得未授权的输入或资源。 */
  private isMobileTask(taskId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM execution_tasks et JOIN executions e USING(execution_id)
      JOIN messages m ON m.message_id = e.trigger_message_id OR m.claimed_by_execution_id = e.execution_id
        OR m.message_id IN (SELECT message_id FROM mobile_execution_inputs WHERE execution_id = e.execution_id)
      WHERE et.task_id = ? AND e.role_id = ? AND m.sender = 'user' AND ${mobileSubmissionSql}
      LIMIT 1`).get(taskId, this.roleId) !== undefined;
  }

  listStoppedTaskContinuations(endReason: string) {
    return this.recovery.listStoppedTaskContinuations(endReason).filter(row => !this.isMobileTask(row.taskId));
  }

  /** 按提交标识找回已接收的故事续写意图（幂等与活动停止后确认）。 */
  findStoryContinueIntent(
    windowId: string,
    submissionId: string,
  ): StoryContinueIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM story_continue_intents
          WHERE role_id = ? AND window_id = ? AND submission_id = ?`,
      )
      .get(this.roleId, windowId, submissionId) as StoryIntentRow | undefined;
    return row === undefined ? null : mapStoryIntent(row);
  }

  /** 新建故事自动推进意图；同一窗口与提交标识幂等复用。 */
  createStoryContinueIntent(input: {
    windowId: string;
    submissionId: string;
    now?: string;
  }): { intent: StoryContinueIntentRecord; duplicate: boolean } {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const window = this.db
        .prepare(
          "SELECT dialogue_mode FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(input.windowId, this.roleId) as
        | { dialogue_mode: DialogueMode }
        | undefined;
      if (!window) {
        throw new WindowNotFoundError(input.windowId);
      }
      const existing = this.findStoryContinueIntent(
        input.windowId,
        input.submissionId,
      );
      if (existing !== null) {
        return { intent: existing, duplicate: true };
      }
      // 不同提交键也只能排一条。已领取的执行及失败重试仍按原意图处理。
      const queued = this.db.prepare(`SELECT * FROM story_continue_intents WHERE role_id=? AND window_id=?
        AND status IN ('pending','paused') ORDER BY rowid DESC LIMIT 1`).get(this.roleId,input.windowId) as StoryIntentRow | undefined;
      if (queued) return {intent:mapStoryIntent(queued),duplicate:true};
      const intentId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO story_continue_intents
             (intent_id, role_id, window_id, submission_id, status, execution_id,
              error_code, dialogue_mode, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)`,
        )
        .run(
          intentId,
          this.roleId,
          input.windowId,
          input.submissionId,
          window.dialogue_mode,
          now,
          now,
        );
      return {
        intent: this.getStoryContinueIntent(intentId)!,
        duplicate: false,
      };
    })();
  }

  /** 最早待领取的故事续写意图。 */
  nextPendingStoryContinue(): StoryContinueIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM story_continue_intents
          WHERE role_id = ? AND status = 'pending'
          ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(this.roleId) as StoryIntentRow | undefined;
    return row === undefined ? null : mapStoryIntent(row);
  }

  hasPendingStoryContinue(): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM story_continue_intents WHERE role_id = ? AND status = 'pending' LIMIT 1",
        )
        .get(this.roleId) !== undefined
    );
  }

  /** 普通发送抢占窗口：尚未领取的故事续写意图一并作废，避免落后触发。 */
  cancelPendingStoryContinues(
    windowId: string,
    now = new Date().toISOString(),
  ): number {
    return cancelQueuedStory(this.db,this.roleId,windowId,now);
  }

  /** 恢复活动后重新排队因角色停止而暂停的故事续写意图（RA-R02）。 */
  requeuePausedStoryContinues(
    now = new Date().toISOString(),
  ): number {
    return this.db
      .prepare(
        `UPDATE story_continue_intents
            SET status = 'pending', execution_id = NULL, error_code = NULL, updated_at = ?
          WHERE role_id = ? AND status = 'paused'`,
      )
      .run(now, this.roleId).changes;
  }

  /** 窗口内最新一条故事续写意图；无则返回 null。 */
  private latestStoryContinueIntent(
    windowId: string,
  ): StoryContinueIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM story_continue_intents
          WHERE role_id = ? AND window_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(this.roleId, windowId) as StoryIntentRow | undefined;
    return row === undefined ? null : mapStoryIntent(row);
  }

  /**
   * 窗口本身是否仍允许手动故事推进：与 HTTP 入口的守卫一致，
   * 内部自主窗口、非故事模式或已关闭自动推进时都不再提供重试。
   */
  private storyContinueWindowAllowsRetry(windowId: string): boolean {
    const window = this.db
      .prepare(
        "SELECT source, dialogue_mode, story_auto_continue FROM windows WHERE window_id = ? AND role_id = ?",
      )
      .get(windowId, this.roleId) as
      | { source: string; dialogue_mode: DialogueMode; story_auto_continue: number }
      | undefined;
    return window !== undefined
      && window.source.trim() !== INTERNAL_WINDOW_SOURCE
      && window.dialogue_mode === "story"
      && window.story_auto_continue === 1;
  }

  /**
   * 新轮守卫：失败执行之后若已插入其他执行（用户新话或后续轮次），
   * 或仍有已接收但未领取的用户消息，旧失败意图都不能再原位重试。
   */
  private hasNewerStoryContinueTurn(
    windowId: string,
    executionId: string,
  ): boolean {
    const newerTurn = this.db
      .prepare(
        `SELECT 1 FROM executions
          WHERE role_id = ? AND window_id = ?
            AND rowid > (SELECT rowid FROM executions WHERE execution_id = ? AND role_id = ?)
          LIMIT 1`,
      )
      .get(this.roleId, windowId, executionId, this.roleId);
    if (newerTurn !== undefined) return true;
    const newerMessage = this.db
      .prepare(
        `SELECT 1 FROM messages
          WHERE window_id = ? AND sender = 'user' AND deleted_at IS NULL
            AND status <> 'transfer_interrupted'
            AND processed_by_execution_id IS NULL AND claimed_by_execution_id IS NULL
          LIMIT 1`,
      )
      .get(windowId);
    return newerMessage !== undefined;
  }

  /**
   * DL-203：消息页读取时投影仍可原位重试的最新失败意图。
   * 只读，不迁移状态；与 retryLatestFailedStoryContinue 共用同一套
   * 窗口模式、新执行与未领取消息守卫，整页重载后据此恢复重试入口。
   */
  latestRetryableFailedStoryContinue(
    windowId: string,
  ): StoryContinueIntentRecord | null {
    const latest = this.latestStoryContinueIntent(windowId);
    if (latest === null || latest.status !== "failed" || latest.executionId === null) {
      return null;
    }
    if (!this.storyContinueWindowAllowsRetry(windowId)) return null;
    if (this.hasNewerStoryContinueTurn(windowId, latest.executionId)) return null;
    return latest;
  }

  /**
   * DL-203：失败故事续写原位重试。
   *
   * 只复用窗口内已保存的最新意图本身，不新建意图、不写伪造用户消息；
   * 仍失败的才迁回待领取（保留原 `intent_id` 与 `submission_id`），
   * 已完成后又有新意图、或失败后已有更新的执行轮次时返回 `stale`，
   * 保住已完成的故事且避免旧轮乱序重试。重复点击在排队／执行中返回
   * `inflight`，调用方据此不再启动第二个调度。
   */
  retryLatestFailedStoryContinue(input: {
    windowId: string;
    /** 旧页面携带的意图编号；与当前最新意图不符时判为过期点击。 */
    intentId?: string;
    now?: string;
  }): RetryStoryContinueResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction((): RetryStoryContinueResult => {
      const latest = this.latestStoryContinueIntent(input.windowId);
      if (latest === null) {
        return { status: "stale", intent: null };
      }
      if (input.intentId !== undefined && latest.intentId !== input.intentId) {
        return { status: "stale", intent: latest };
      }
      if (latest.status === "pending" || latest.status === "claimed") {
        // 重试请求已在排队或正被调度：不重复启动。
        return { status: "inflight", intent: latest };
      }
      if (
        latest.status !== "failed"
        || latest.executionId === null
        || !this.storyContinueWindowAllowsRetry(input.windowId)
        || this.hasNewerStoryContinueTurn(input.windowId, latest.executionId)
      ) {
        // completed / superseded / paused、缺少失败执行锚点、模式关闭或已有更新轮次：保持现状。
        return { status: "stale", intent: latest };
      }
      const changed = this.db
        .prepare(
          `UPDATE story_continue_intents
              SET status = 'pending', execution_id = NULL, error_code = NULL, updated_at = ?
            WHERE intent_id = ? AND role_id = ? AND status = 'failed'`,
        )
        .run(now, latest.intentId, this.roleId).changes;
      if (changed === 0) {
        // 并发重试抢先改写：以读回状态为准，已在排队／执行时按重复点击处理。
        const current = this.getStoryContinueIntent(latest.intentId);
        if (current === null) {
          return { status: "stale", intent: null };
        }
        return current.status === "pending" || current.status === "claimed"
          ? { status: "inflight", intent: current }
          : { status: "stale", intent: current };
      }
      return {
        status: "requeued",
        intent: this.getStoryContinueIntent(latest.intentId)!,
      };
    })();
  }

  /**
   * 领取故事续写意图并建立无用户消息的执行。
   * 窗口模式在领取时仍须为 story；否则作废该意图，避免累计无效触发。
   */
  beginStoryContinuation(input: {
    intentId: string;
    now?: string;
  }): BeginStoryContinuationResult | null {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      if (this.getRunningExecution()) {
        return null;
      }
      const row = this.db
        .prepare(
          `SELECT * FROM story_continue_intents
            WHERE intent_id = ? AND role_id = ? AND status = 'pending'`,
        )
        .get(input.intentId, this.roleId) as StoryIntentRow | undefined;
      if (!row) {
        return null;
      }
      const window = this.db
        .prepare(
          "SELECT dialogue_mode FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(row.window_id, this.roleId) as
        | { dialogue_mode: DialogueMode }
        | undefined;
      if (!window) {
        this.db
          .prepare(
            "UPDATE story_continue_intents SET status = 'failed', error_code = 'WINDOW_NOT_FOUND', updated_at = ? WHERE intent_id = ?",
          )
          .run(now, input.intentId);
        return null;
      }
      if (window.dialogue_mode !== "story") {
        this.db
          .prepare(
            "UPDATE story_continue_intents SET status = 'failed', error_code = 'STORY_MODE_REQUIRED', updated_at = ? WHERE intent_id = ?",
          )
          .run(now, input.intentId);
        return null;
      }
      const role = this.db
        .prepare("SELECT state_version FROM roles WHERE role_id = ?")
        .get(this.roleId) as { state_version: number } | undefined;
      if (!role) {
        return null;
      }
      const executionId = randomUUID();
      const presetVersion = new RoleDialoguePresetStore(this.db, this.roleId).activeExecutionVersion();
      this.db
        .prepare(
          `INSERT INTO executions
             (execution_id, role_id, window_id, trigger_type, trigger_message_id,
              status, state_version_loaded, state_version_committed, dialogue_mode,
              story_intent_id, dialogue_preset_version, created_at, updated_at)
           VALUES (?, ?, ?, 'user_message', NULL, 'running', ?, NULL, 'story', ?, ?, ?, ?)`,
        )
        .run(
          executionId,
          this.roleId,
          row.window_id,
          role.state_version,
          input.intentId,
          presetVersion,
          now,
          now,
        );
      this.db
        .prepare(
          `UPDATE story_continue_intents
              SET status = 'claimed', execution_id = ?, error_code = NULL, updated_at = ?
            WHERE intent_id = ?`,
        )
        .run(executionId, now, input.intentId);
      return {
        execution: this.getExecution(executionId),
        intent: this.getStoryContinueIntent(input.intentId)!,
      };
    })();
  }

  private getStoryContinueIntent(
    intentId: string,
  ): StoryContinueIntentRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM story_continue_intents WHERE intent_id = ? AND role_id = ?",
      )
      .get(intentId, this.roleId) as StoryIntentRow | undefined;
    return row === undefined ? null : mapStoryIntent(row);
  }

  /** 执行开始时固化的对话模式与故事意图编号；供提示词、SSE 与终态落库关联。 */
  getExecutionStoryContext(executionId: string): ExecutionStoryContext {
    const row = this.db
      .prepare(
        "SELECT dialogue_mode, story_intent_id FROM executions WHERE execution_id = ? AND role_id = ?",
      )
      .get(executionId, this.roleId) as
      | { dialogue_mode: DialogueMode; story_intent_id: string | null }
      | undefined;
    return row === undefined
      ? { dialogueMode: "chat", storyIntentId: null }
      : { dialogueMode: row.dialogue_mode, storyIntentId: row.story_intent_id };
  }

  private storyIntentIdOf(executionId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT story_intent_id FROM executions WHERE execution_id = ? AND role_id = ?",
      )
      .get(executionId, this.roleId) as
      | { story_intent_id: string | null }
      | undefined;
    return row?.story_intent_id ?? null;
  }

  private batchTask(windowId: string, first: PendingMessage, through: number) {
    if (first.mobile_submission_id !== null) return null;
    const paused = new TaskReplyRequests(this.db, this.roleId).findResumablePausedTask(windowId, first);
    const taskId = paused ?? this.recovery.findInterruptedUserTask(windowId, through);
    return taskId && !this.isMobileTask(taskId) ? { taskId, paused: paused !== null } : null;
  }

  nextBurstDeadline() {
    return this.db.prepare(`SELECT min(b.due_at) FROM mobile_bursts b JOIN mobile_reply_batch_inputs i USING(batch_id)
      JOIN messages m USING(message_id) JOIN windows w USING(window_id)
      WHERE b.phase='collecting' AND b.due_at>? AND w.role_id=? AND m.deleted_at IS NULL
      AND m.processed_by_execution_id IS NULL AND m.claimed_by_execution_id IS NULL`).pluck()
      .get(Date.now(), this.roleId) as number | null;
  }

  pendingBatch(windowId: string, mobileOnly = false): PendingBatch | null {
    const head = this.db.prepare(`${firstPendingBatchSql(mobileOnly)}
      SELECT *, (SELECT MAX(sequence) FROM batch) AS through FROM batch ORDER BY sequence LIMIT 1`)
      .get({ roleId: this.roleId, windowId }) as (PendingMessage & { through: number }) | undefined;
    if (!head) return null;
    return {
      messageId: head.message_id,
      mobileSubmissionId: head.mobile_submission_id,
      taskId: this.batchTask(windowId, head, head.through)?.taskId ?? null,
    };
  }

  isInFirstPendingBatch(windowId: string, messageId: string): boolean {
    return this.db.prepare(`${firstPendingBatchSql()}
      SELECT 1 FROM batch WHERE message_id = @messageId`
    ).get({ roleId: this.roleId, windowId, messageId }) !== undefined;
  }

  beginExecution(input: {
    windowId: string;
    expectedBatch?: PendingBatch;
    triggerType?: ExecutionTriggerType;
    now?: string;
  }): BeginExecutionResult | null {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const running = this.getRunningExecution();
      if (running) {
        return null;
      }
      const messages = this.db
        .prepare(
          `${firstPendingBatchSql(input.expectedBatch?.mobileSubmissionId != null)}
           SELECT b.*, m.window_id, m.content, m.created_at
             FROM batch b JOIN messages m ON m.message_id = b.message_id
            ORDER BY m.sequence ASC`,
        )
        .all({ windowId: input.windowId, roleId: this.roleId }) as Array<PendingMessage & {
        window_id: string;
        content: string;
        created_at: string;
      }>;
      const first = messages[0];
      if (first === undefined) return null;
      const task = this.batchTask(input.windowId, first, messages.at(-1)!.sequence);
      const taskId = task?.taskId ?? null;
      const expected = input.expectedBatch;
      if (expected && (first.message_id !== expected.messageId ||
          first.mobile_submission_id !== expected.mobileSubmissionId || taskId !== expected.taskId)) return null;
      if (first.burst_id) {
        this.db.prepare("UPDATE mobile_bursts SET phase='frozen' WHERE batch_id=? AND phase='collecting'").run(first.burst_id);
        this.db.prepare("UPDATE mobile_bursts SET phase='claimed' WHERE batch_id=? AND phase='frozen'").run(first.burst_id);
      }
      if (task?.paused) {
        // 用户回复即是接回信号：与原任务续行同一语义，保留进度与资源延续。
        this.db
          .prepare(
            `UPDATE tasks
                SET status = 'active', end_reason = NULL,
                    wait_reason = NULL, continuable = 0, updated_at = ?
              WHERE task_id = ? AND role_id = ? AND status = 'paused'`,
          )
          .run(now, task.taskId, this.roleId);
        // 已经接回原任务：没被本次答复结算的陈旧待回复不再展示（DL-208）。
        new TaskReplyRequests(this.db, this.roleId).closePendingForTask(
          task.taskId,
          now,
        );
      }
      const window = this.db
        .prepare(
          "SELECT dialogue_mode FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(input.windowId, this.roleId) as
        | { dialogue_mode: DialogueMode }
        | undefined;
      if (!window) {
        return null;
      }
      const role = this.db
        .prepare("SELECT state_version FROM roles WHERE role_id = ?")
        .get(this.roleId) as { state_version: number } | undefined;
      if (!role) {
        return null;
      }
      const executionId = randomUUID();
      const triggerMessageId = messages[0]?.message_id ?? null;
      const regenSource = this.db
        .prepare(
          `SELECT e.dialogue_preset_version AS dialogue_preset_version
             FROM messages m
             JOIN executions e ON e.execution_id = m.execution_id
            WHERE m.window_id = ? AND m.sender = 'assistant'
              AND m.status IN ('regenerating', 'regenerating_deleted')
              AND m.execution_id IS NOT NULL
            ORDER BY m.sequence DESC
            LIMIT 1`,
        )
        .get(input.windowId) as { dialogue_preset_version: number | null } | undefined;
      const presetVersion = regenSource !== undefined
        ? regenSource.dialogue_preset_version
        : new RoleDialoguePresetStore(this.db, this.roleId).activeExecutionVersion();
      this.db
        .prepare(
          `INSERT INTO executions
             (execution_id, role_id, window_id, trigger_type, trigger_message_id,
              status, state_version_loaded, state_version_committed, dialogue_mode,
              story_intent_id, dialogue_preset_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL, ?, ?, ?)`,
        )
        .run(
          executionId,
          this.roleId,
          input.windowId,
          input.triggerType ?? "user_message",
          triggerMessageId,
          role.state_version,
          first.channel === "phone" ? "chat" : window.dialogue_mode,
          presetVersion,
          now,
          now,
        );
      if (taskId !== null) {
        this.db.prepare(
          `INSERT INTO execution_tasks (execution_id, task_id, relation, created_at)
           VALUES (?, ?, 'continues', ?)`,
        ).run(executionId, taskId, now);
      }
      this.db
        .prepare(
          `UPDATE messages
              SET execution_id = ?, claimed_by_execution_id = ?
            WHERE window_id = ? AND sender = 'user' AND message_id IN (SELECT value FROM json_each(?))
              AND status <> 'transfer_interrupted'
              AND deleted_at IS NULL
              AND processed_by_execution_id IS NULL
              AND claimed_by_execution_id IS NULL`,
        )
        .run(executionId, executionId, input.windowId, JSON.stringify(messages.map(row => row.message_id)));
      return {
        execution: this.getExecution(executionId),
        taskId,
        messages: withAttachmentViews(this.db, this.roleId, messages.map((row) => ({
          messageId: row.message_id,
          windowId: row.window_id,
          channel: row.channel,
          sourcePlatform: row.source_platform,
          content: row.content,
          sequence: row.sequence,
          createdAt: row.created_at,
        })), { activeTargetsOnly: true }),
      };
    })();
  }

  beginTaskContinuation(input: {
    taskId: string;
    windowId: string;
    sourceExecutionId?: string;
    now?: string;
  }): ExecutionRecord | null {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      if (this.getRunningExecution()) {
        return null;
      }
      const task = this.db
        .prepare(
          "SELECT status FROM tasks WHERE task_id = ? AND role_id = ?",
        )
        .get(input.taskId, this.roleId) as { status: string } | undefined;
      if (!task || task.status !== "active" || this.isMobileTask(input.taskId)) {
        return null;
      }
      // 在建立续行的同一事务核对原执行。重复通知和过期回调都不能领取下一段。
      if (input.sourceExecutionId !== undefined) {
        const source = this.db.prepare(`SELECT e.execution_id, e.window_id FROM execution_tasks et
          JOIN executions e USING(execution_id) WHERE et.task_id=? AND et.relation IN ('initiates','continues')
          ORDER BY e.rowid DESC LIMIT 1`).get(input.taskId) as {execution_id: string; window_id: string | null} | undefined;
        if (source?.execution_id !== input.sourceExecutionId || source.window_id !== input.windowId) return null;
      }
      const window = this.db
        .prepare(
          "SELECT dialogue_mode FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(input.windowId, this.roleId) as
        | { dialogue_mode: DialogueMode }
        | undefined;
      if (!window) {
        return null;
      }
      const role = this.db
        .prepare("SELECT state_version FROM roles WHERE role_id = ?")
        .get(this.roleId) as { state_version: number } | undefined;
      if (!role) {
        return null;
      }
      const executionId = randomUUID();
      const prevTaskExec = this.db
        .prepare(
          `SELECT e.dialogue_preset_version AS dialogue_preset_version
             FROM execution_tasks et
             JOIN executions e ON e.execution_id = et.execution_id
            WHERE et.task_id = ?
            ORDER BY e.rowid DESC
            LIMIT 1`,
        )
        .get(input.taskId) as { dialogue_preset_version: number | null } | undefined;
      const presetVersion = prevTaskExec !== undefined
        ? prevTaskExec.dialogue_preset_version
        : new RoleDialoguePresetStore(this.db, this.roleId).activeExecutionVersion();
      this.db
        .prepare(
          `INSERT INTO executions
             (execution_id, role_id, window_id, trigger_type, trigger_message_id,
              status, state_version_loaded, state_version_committed, dialogue_mode,
              story_intent_id, dialogue_preset_version, created_at, updated_at)
           VALUES (?, ?, ?, 'tool_result', NULL, 'running', ?, NULL, ?, NULL, ?, ?, ?)`,
        )
        .run(
          executionId,
          this.roleId,
          input.windowId,
          role.state_version,
          window.dialogue_mode,
          presetVersion,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO execution_tasks (execution_id, task_id, relation, created_at)
           VALUES (?, ?, 'continues', ?)`,
        )
        .run(executionId, input.taskId, now);
      // 慢工具转后台、角色停止等场景：原任务链的终态执行仍领取着未处理消息，
      // 续行接手这些消息并在提交时完成处理与证据登记。停止时执行记为 paused
      // 且保留领取，恢复后的续行必须能接手，否则消息会永远悬挂。
      this.db
        .prepare(
          `UPDATE messages
              SET claimed_by_execution_id = ?, updated_at = ?
            WHERE processed_by_execution_id IS NULL
              AND deleted_at IS NULL
              AND claimed_by_execution_id IN (
                SELECT e.execution_id FROM executions e
                JOIN execution_tasks et ON et.execution_id = e.execution_id
                WHERE et.task_id = ?
                  AND e.status IN ('superseded', 'failed', 'paused')
              )`,
        )
        .run(executionId, now, input.taskId);
      return this.getExecution(executionId);
    })();
  }

  getExecution(executionId: string): ExecutionRecord {
    const row = this.db
      .prepare(
        "SELECT * FROM executions WHERE execution_id = ? AND role_id = ?",
      )
      .get(executionId, this.roleId) as ExecutionRow | undefined;
    if (!row) {
      throw new ExecutionNotFoundError(executionId);
    }
    return mapExecution(row);
  }

  getExecutionDetail(
    executionId: string,
    eventLimit = 50,
  ): ConversationExecutionDetail {
    const execution = this.getExecution(executionId);
    const messages = this.db
      .prepare(
        `SELECT * FROM messages
          WHERE execution_id = ? OR claimed_by_execution_id = ?
             OR processed_by_execution_id = ?
          ORDER BY sequence ASC`,
      )
      .all(executionId, executionId, executionId) as MessageRow[];
    const calls = this.db
      .prepare(
        `SELECT t.*, COALESCE((SELECT e.mode FROM tool_call_mode_events e WHERE e.tool_call_id = t.tool_call_id ORDER BY e.rowid DESC LIMIT 1), 'foreground') AS mode
           FROM tool_calls t WHERE t.execution_id = ? ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(executionId) as Array<{
      tool_call_id: string;
      task_id: string;
      execution_id: string;
      step_key: string;
      tool_name: string;
      args_json: string;
      status: ToolCallRecord["status"];
      mode: ToolCallRecord["mode"];
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
    }>;
    const results = this.db
      .prepare(
        "SELECT tr.* FROM tool_results tr JOIN tool_calls tc ON tc.tool_call_id = tr.tool_call_id WHERE tc.execution_id = ? ORDER BY tr.saved_at ASC",
      )
      .all(executionId) as Array<{
      tool_call_id: string;
      status: ToolResultRecord["status"];
      raw_response_json: string | null;
      adapted_result_json: string | null;
      diagnostic_code: string | null;
      error_json: string | null;
      saved_at: string;
      previous_status: ToolResultRecord["previousStatus"];
      previous_diagnostic_code: string | null;
      previous_raw_response_json: string | null;
      previous_adapted_result_json: string | null;
      previous_error_json: string | null;
      reconciled_at: string | null;
      reconciled_by_call_id: string | null;
    }>;
    return {
      execution,
      triggerMessages: messages
        .filter((row) => row.sender === "user")
        .map(mapMessage),
      toolCalls: calls.map((row) => ({
        toolCallId: row.tool_call_id,
        taskId: row.task_id,
        executionId: row.execution_id,
        stepKey: row.step_key,
        toolName: row.tool_name,
        args: parseJsonObject(row.args_json),
        status: row.status,
        mode: row.mode,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
      })),
      toolResults: results.map((row) => {
        const web = readWebToolProjection(this.db, this.roleId, row.tool_call_id);
        return {
          toolCallId: row.tool_call_id,
          status: row.status,
          rawResponse: web === undefined ? parseJsonValue(row.raw_response_json) : null,
          adaptedResult: parseJsonValue(web ?? row.adapted_result_json),
          diagnosticCode: row.diagnostic_code,
          error: parseJsonValue(row.error_json),
          savedAt: row.saved_at,
          previousStatus: row.previous_status,
          previousDiagnosticCode: row.previous_diagnostic_code,
          previousRawResponse: parseJsonValue(row.previous_raw_response_json),
          previousAdaptedResult: parseJsonValue(row.previous_adapted_result_json),
          previousError: parseJsonValue(row.previous_error_json),
          reconciledAt: row.reconciled_at,
          reconciledByCallId: row.reconciled_by_call_id,
        };
      }),
      latestEvents: this.listLatestEvents(executionId, eventLimit),
    };
  }

  listRecentMessages(
    windowId: string,
    limit = 30,
  ): ConversationMessageView[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM messages
            WHERE window_id = ? AND deleted_at IS NULL
              AND (sender = 'user' OR content <> '')
            ORDER BY sequence DESC LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(windowId, limit) as MessageRow[];
    return withAttachmentViews(this.db, this.roleId, rows.map((row) => ({
      messageId: row.message_id,
      windowId: row.window_id,
      sender: row.sender,
      channel: row.channel,
      sourcePlatform: row.source_platform,
      content: row.content,
      status: row.status,
      sequence: row.sequence,
      createdAt: row.created_at,
    })));
  }

  getMessageDetail(windowId: string, messageId: string): MessageDetail {
    const row = this.db
      .prepare(
        `SELECT m.*, ${deliveredReceiptColumn} FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.message_id = ? AND m.window_id = ? AND w.role_id = ?
            AND m.deleted_at IS NULL`,
      )
      .get(messageId, windowId, this.roleId) as MessageRow | undefined;
    if (!row) {
      throw new MessageNotFoundError(windowId, messageId);
    }
    return {
      message: mapMessage(row),
      segments: this.listMessageSegments(messageId),
    };
  }

  listMessageSegments(messageId: string): MessageSegmentRecord[] {
    return this.segments.listMessageSegments(messageId);
  }

  getSegment(windowId: string, segmentId: string): MessageSegmentRecord & { coversMessage: boolean } {
    return this.segments.getSegment(windowId, segmentId);
  }

  listMessageSegmentsForMessages(
    windowId: string,
    messageIds: readonly string[],
  ): MessageSegmentRecord[] {
    return this.segments.listMessageSegmentsForMessages(windowId, messageIds);
  }

  getActiveReply(windowId: string, channel?: MessageChannel): ConversationActiveReply | null {
    const row = this.db
      .prepare(
        `SELECT m.message_id, m.execution_id, m.channel FROM messages m
           JOIN windows w ON w.window_id = m.window_id
          WHERE m.window_id = ? AND w.role_id = ?
            AND m.sender = 'assistant' AND m.status = 'generating'
            AND m.deleted_at IS NULL AND (? IS NULL OR m.channel = ?)
          ORDER BY m.sequence DESC LIMIT 1`,
      )
      .get(windowId, this.roleId, channel ?? null, channel ?? null) as
      | { message_id: string; execution_id: string | null; channel: MessageChannel }
      | undefined;
    if (row === undefined || row.execution_id === null) {
      return null;
    }
    const output = this.outputs.readLatestOutput(row.execution_id);
    if (output && (!output.publishedOrdinal || output.state !== "open")) return null;
    if (output && output.messageId !== row.message_id) throw new Error("OUTPUT_MESSAGE_INCONSISTENT");
    return {
      messageId: row.message_id,
      executionId: row.execution_id,
      ...(output ? { outputEpoch: output.outputEpoch } : {}),
      text: output?.publishedText ?? this.partialText(row.execution_id),
      ...(row.channel === "scene" ? { segments: output ? this.outputs.verifiedSegments(output) : this.listMessageSegments(row.message_id) } : {}),
      channel: row.channel,
    };
  }

  /** 账本未提交时，用之后实际交付的中断正文继续现场。 */
  getInterruptedSceneBackground(windowId: string, mode: DialogueMode, ledgerUpdatedAt: string | null): SceneBackground | undefined {
    return this.segments.getInterruptedSceneBackground(windowId, mode, ledgerUpdatedAt);
  }

  getAwaitingReply(windowId: string) {
    const row = this.db.prepare(`SELECT e.execution_id AS executionId, m.message_id AS messageId,
      (SELECT json_extract(s.payload_json,'$.receiptSummary') FROM execution_stream_events s
        WHERE s.execution_id=e.execution_id AND s.event_type='execution_started' LIMIT 1) AS receipt,
      (SELECT CASE WHEN s.event_type='tool_started' THEN 'tool'
          ELSE json_extract(s.payload_json,'$.stage') END FROM execution_stream_events s
        WHERE s.execution_id=e.execution_id AND s.event_type IN ('model_call_status','tool_started')
        ORDER BY s.stream_event_id DESC LIMIT 1) AS stage
      FROM messages m JOIN executions e ON e.execution_id = m.claimed_by_execution_id
      WHERE e.role_id = ? AND e.window_id = ? AND m.window_id = e.window_id
        AND e.status = 'running' AND m.sender = 'user' AND m.processed_by_execution_id IS NULL
        AND m.deleted_at IS NULL
      ORDER BY m.sequence DESC LIMIT 1`).get(this.roleId, windowId) as { executionId: string; messageId: string; receipt: string | null; stage: string | null } | undefined;
    return row ? {executionId:row.executionId, messageId:row.messageId, ...(row.receipt ? {receiptSummary:row.receipt} : {}), ...(row.stage ? {stage:row.stage} : {})} : null;
  }

  getFailedReply(windowId: string, includeDelivered = false): FailedReply | null {
    // 同批新消息会取代旧重试目标。没有待领取消息时，仅允许显式重试末条已交付的回执。
    const stored = this.db.prepare(`
      ${firstPendingBatchSql()}, target AS (
        SELECT COALESCE(
          (SELECT message_id FROM batch ORDER BY sequence DESC LIMIT 1),
          (SELECT message_id FROM messages WHERE @includeDelivered AND window_id = @windowId AND sender = 'user'
             AND deleted_at IS NULL ORDER BY sequence DESC LIMIT 1)
        ) AS message_id
      )
      SELECT m.message_id AS messageId, e.execution_id AS executionId,
             COALESCE((SELECT json_extract(payload_json, '$.errorCode') FROM execution_stream_events
               WHERE execution_id = e.execution_id AND event_type = 'execution_failed'
               ORDER BY stream_event_id DESC LIMIT 1), 'EXECUTION_FAILED') AS errorCode,
             (SELECT json_extract(payload_json, '$.modelErrorReason') FROM execution_stream_events
               WHERE execution_id=e.execution_id AND event_type='execution_failed'
               ORDER BY stream_event_id DESC LIMIT 1) AS modelErrorReason,
             (SELECT json_extract(payload_json, '$.autoRetryPending') FROM execution_stream_events
               WHERE execution_id=e.execution_id AND event_type='execution_failed'
               ORDER BY stream_event_id DESC LIMIT 1) AS autoRetryPending
        FROM target JOIN messages m USING(message_id) JOIN executions e ON e.execution_id = m.execution_id
       WHERE e.role_id = @roleId AND e.window_id = m.window_id AND e.status = 'failed'
         AND (m.processed_by_execution_id IS NULL OR (@includeDelivered AND (m.status='receipt_delivered'
           OR EXISTS(SELECT 1 FROM mobile_cognition_deliveries d WHERE d.execution_id=e.execution_id))))
         AND m.claimed_by_execution_id IS NULL
         AND m.status <> 'transfer_interrupted' AND m.submission_id IS NOT NULL AND NOT ${mobileSubmissionSql}
    `).get({ windowId, roleId: this.roleId, includeDelivered: includeDelivered ? 1 : 0 }) as
      (Omit<FailedReply, "autoRetryPending"> & { autoRetryPending?: number | null }) | undefined;
    if (!stored) return null;
    const { autoRetryPending, modelErrorReason, ...identity } = stored;
    const row: FailedReply = { ...identity, ...(autoRetryPending && !hasCognitionDelivery(this.db, stored.executionId) ? { autoRetryPending: true } : {}),
      ...(modelErrorReason ? { modelErrorReason } : {}) };
    // 多次补答失败仍显示原执行的回执。只读取已保存的事实，不把模型拟写的结束原因当作结果。
    const source = this.savedReplyToolSource(row.executionId) ?? row.executionId;
    const { count } = this.db.prepare(`SELECT count(*) AS count FROM tool_calls c
      JOIN tool_results r USING(tool_call_id) WHERE c.execution_id=? AND r.status='success'`).get(source) as { count: number };
    const extension = this.db.prepare(`SELECT json_extract(payload_json, '$.outcome.adaptedResult.extId') AS id,
        json_extract(payload_json,'$.outcome.adaptedResult.version') AS version
      FROM execution_stream_events WHERE execution_id=? AND event_type='tool_result_saved'
        AND json_extract(payload_json,'$.toolName') IN ('app_extension_upsert','app_extension_publish_work')
        AND json_extract(payload_json,'$.status')='success'
        AND json_extract(payload_json,'$.outcome.adaptedResult.status')='enabled'
      ORDER BY stream_event_id DESC LIMIT 1`).get(source) as {id: string; version: string} | undefined;
    const receipts = [];
    if (extension?.id && extension.version) receipts.push(`扩展 ${extension.id}（${extension.version}）启用成功`);
    if (count) receipts.push(`${count} 次工具调用成功`);
    if (!receipts.length) {
      const finish = this.savedTaskFinish(source);
      if (finish?.status === "completed" && !new EngineeringJobs(this.db).awaiting(finish.taskId) &&
          !requiresReviewedDelivery(this.db, finish.taskId) && !pendingTaskRequirement(this.db, finish.taskId)) {
        receipts.push("任务已标记为完成");
      }
      if (finish?.status === "failed") receipts.push("任务已标记为失败");
    }
    if (!receipts.length) return row;
    let receiptSummary = receipts.join("，") + "。";
    if (count) {
      const last = this.db.prepare(`SELECT CASE WHEN json_type(r.adapted_result_json)='text'
        AND length(json_extract(r.adapted_result_json,'$')) BETWEEN 1 AND 240
        THEN json_extract(r.adapted_result_json,'$') END AS result
        FROM tool_calls c JOIN tool_results r USING(tool_call_id)
        WHERE c.execution_id=? AND r.status='success' ORDER BY r.saved_at DESC, r.rowid DESC LIMIT 1`)
        .get(source) as { result: string | null } | undefined;
      if (last?.result) receiptSummary += `工具返回：${last.result}`;
    }
    return { ...row, receiptSummary };
  }

  hasAssistantAttachment(executionId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM message_attachments
      WHERE role_id = ? AND execution_id = ? AND sender = 'assistant'
        AND status IN ('staged', 'committed') LIMIT 1`).get(this.roleId, executionId) !== undefined;
  }

  wasReplyRetry(executionId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM execution_stream_events
      WHERE execution_id=? AND role_id=? AND event_type='execution_started'
        AND json_type(payload_json, '$.replyRetryOf')='text' LIMIT 1`).get(executionId, this.roleId) !== undefined;
  }

  reopenDeliveredReply(executionId: string, windowId: string): void {
    // 只读执行的派发记录永久保留。仅在用户明确重试时解除原输入与失败执行的绑定。
    if (hasCognitionDelivery(this.db, executionId)) {
      this.db.prepare(`UPDATE messages SET processed_by_execution_id=NULL,execution_id=NULL
        WHERE window_id=? AND execution_id=? AND sender='user' AND deleted_at IS NULL
          AND claimed_by_execution_id IS NULL AND (processed_by_execution_id IS NULL OR processed_by_execution_id=?)`)
        .run(windowId, executionId, executionId);
      return;
    }
    this.db.prepare(`UPDATE messages SET processed_by_execution_id=NULL
      WHERE window_id=? AND execution_id=? AND processed_by_execution_id=?
        AND sender='user' AND deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM messages WHERE window_id=? AND execution_id=? AND status='receipt_delivered')`)
      .run(windowId, executionId, executionId, windowId, executionId);
  }

  /** 一次补答可多次失败，始终沿用最早已派发工具的执行及其真实回执。 */
  savedReplyToolSource(executionId: string): string | null {
    const previous = this.db.prepare(`
      SELECT json_extract(payload_json, '$.replyToolSource') AS source FROM execution_stream_events
       WHERE role_id = ? AND execution_id = ? AND event_type = 'execution_started'
         AND json_type(payload_json, '$.replyToolSource') = 'text'
       ORDER BY stream_event_id DESC LIMIT 1
    `).get(this.roleId, executionId) as { source: string | null } | undefined;
    return previous?.source ?? null;
  }

  replyToolSource(executionId: string): string | null {
    const previous = this.savedReplyToolSource(executionId);
    if (previous) return previous;
    const dispatched = this.db.prepare(`
      SELECT 1 FROM execution_stream_events WHERE role_id = ? AND execution_id = ? AND event_type = 'tool_started'
      UNION ALL SELECT 1 FROM execution_tasks et JOIN tool_calls c ON c.task_id = et.task_id
        WHERE et.execution_id = ? AND et.relation IN ('initiates', 'continues') LIMIT 1
    `).get(this.roleId, executionId, executionId);
    return dispatched ? executionId : null;
  }

  recoveryToolKeys(executionId: string): string[] {
    return (this.db.prepare(`
      SELECT DISTINCT json_extract(payload_json, '$.toolCallId') AS id FROM execution_stream_events
       WHERE role_id = ? AND execution_id = ? AND event_type = 'tool_started' ORDER BY stream_event_id DESC LIMIT 40
    `).all(this.roleId, executionId) as { id: string }[]).map(row => row.id);
  }

  savedTaskFinish(executionId: string) {
    return this.db.prepare(`SELECT json_extract(payload_json,'$.outcome.adaptedResult.taskId') AS taskId,
      json_extract(payload_json,'$.outcome.adaptedResult.status') AS status,
      json_extract(payload_json,'$.outcome.adaptedResult.endReason') AS reason
      FROM execution_stream_events WHERE execution_id=? AND event_type='tool_result_saved'
      AND (json_extract(payload_json,'$.toolName')='task_finish'
        OR (json_extract(payload_json,'$.toolName')='task_control' AND json_extract(payload_json,'$.outcome.adaptedResult.kind')='finish'))
      AND json_extract(payload_json,'$.status')='success'
      AND json_extract(payload_json,'$.outcome.adaptedResult.status') IN ('completed','failed')
      ORDER BY stream_event_id DESC LIMIT 1`).get(executionId) as {taskId:string;status:"completed"|"failed";reason:string} | undefined;
  }

  /** 读取指定回复之前的最近若干条已完成消息，供情绪与动作标注参考上下文。 */
  listRecentContextBefore(
    windowId: string,
    messageId: string,
    limit: number = 4,
  ): Array<{ sender: "user" | "assistant"; content: string }> {
    const target = this.db
      .prepare(
        `SELECT m.sequence
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.message_id = ? AND m.window_id = ? AND w.role_id = ?
            AND m.deleted_at IS NULL`,
      )
      .get(messageId, windowId, this.roleId) as { sequence: number } | undefined;
    if (!target) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT sender, content FROM (
           SELECT m.sender, m.content, m.sequence
             FROM messages m JOIN windows w ON w.window_id = m.window_id
            WHERE m.window_id = ? AND w.role_id = ?
              AND m.sequence < ? AND m.sender IN ('user', 'assistant')
              AND m.deleted_at IS NULL
              AND (m.sender = 'user' OR (m.status IN ('completed', 'interrupted') AND m.content <> ''))
            ORDER BY m.sequence DESC LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(windowId, this.roleId, target.sequence, Math.max(1, limit)) as Array<{
      sender: "user" | "assistant";
      content: string;
    }>;
    return rows;
  }

  applySegmentAnnotations(input: {
    messageId: string;
    windowId: string;
    executionId: string;
    annotations: readonly SegmentAnnotationInput[];
    now?: string;
  }): MessageSegmentRecord[] {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const updated: MessageSegmentRecord[] = [];
      const update = this.db.prepare(
        `UPDATE message_segments
            SET outfit_id = COALESCE(outfit_id, ?), sprite_asset_id = ?,
                home_asset_id = COALESCE(
                  home_asset_id,
                  (SELECT a.asset_id
                     FROM outfit_assets a
                    WHERE a.outfit_id = COALESCE(message_segments.outfit_id, ?)
                      AND a.role_id = ?
                      AND a.usage = 'home'
                      AND a.deleted_at IS NULL
                    ORDER BY a.created_at DESC, a.rowid DESC
                    LIMIT 1)
                ),
                voice_emotion = CASE WHEN kind='speech' AND other_speaker IS NULL THEN COALESCE(voice_emotion, ?) END,
                sprite_motion = CASE WHEN other_speaker IS NULL THEN ? END,
                annotated_at = ?
          WHERE segment_id = ? AND message_id = ? AND window_id = ?
            AND annotated_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM published_output_units u
              WHERE u.segment_id=message_segments.segment_id AND u.performance_json IS NOT NULL)`,
      );
      const select = this.db.prepare(
        "SELECT * FROM message_segments WHERE segment_id = ?",
      );
      for (const annotation of input.annotations) {
        const performance = annotation.spriteAssetId
          ? this.writer.activeSprite(annotation.spriteAssetId, annotation.outfitId)?.performance : undefined;
        const result = update.run(
          annotation.outfitId,
          annotation.spriteAssetId,
          annotation.outfitId,
          this.roleId,
          performance?.voice ?? annotation.voiceEmotion ?? null,
          performance?.motion ?? null,
          now,
          annotation.segmentId,
          input.messageId,
          input.windowId,
        );
        if (result.changes > 0) {
          updated.push(mapSegment(select.get(annotation.segmentId) as SegmentRow));
        }
      }
      if (updated.length > 0) {
        this.appendStreamEventInternal({
          windowId: input.windowId,
          executionId: input.executionId,
          type: "segment_annotations",
          payload: {
            executionId: input.executionId,
            messageId: input.messageId,
            items: updated.map((segment) => ({
              segmentId: segment.segmentId,
              outfitId: segment.outfitId,
              spriteAssetId: segment.spriteAssetId,
              ...(segment.spriteMotion && { spriteMotion: segment.spriteMotion }),
              homeAssetId: segment.homeAssetId,
              ...(segment.voiceEmotion === null
                ? {}
                : { voiceEmotion: segment.voiceEmotion }),
            })),
          },
          now,
        });
      }
      return updated;
    })();
  }

  private readCurrentOutfitId(): string | null {
    return this.writer.outfitIdOf(this.readRoleState());
  }

  private readRoleState(): Record<string, unknown> {
    const row = this.db
      .prepare("SELECT state_json FROM roles WHERE role_id = ?")
      .get(this.roleId) as { state_json: string } | undefined;
    return row === undefined ? {} : parseJsonObject(row.state_json);
  }

  getRoleContext(): {
    builtinKey: string | null;
    isBuiltin: boolean;
    displayName: string;
    bioText: string;
    definitionRevision: number;
    definitionText: string;
    definitionPayload: Record<string, unknown>;
    state: Record<string, unknown>;
    stateVersion: number;
  } {
    const row = this.db
      .prepare(
        "SELECT builtin_key, display_name, bio_text, definition_revision, definition_text, definition_payload_json, state_json, state_version FROM roles WHERE role_id = ?",
      )
      .get(this.roleId) as
      | {
          builtin_key: string | null;
          display_name: string;
          bio_text: string;
          definition_revision: number;
          definition_text: string;
          definition_payload_json: string;
          state_json: string;
          state_version: number;
        }
      | undefined;
    if (!row) {
      throw new ExecutionNotRunningError(this.roleId, "role_missing");
    }
    return {
      builtinKey: row.builtin_key,
      isBuiltin: isAdminSeat(row.builtin_key),
      displayName: row.display_name,
      bioText: row.bio_text,
      definitionRevision: row.definition_revision,
      definitionText: row.definition_text,
      definitionPayload: parseJsonObject(row.definition_payload_json),
      state: parseJsonObject(row.state_json),
      stateVersion: row.state_version,
    };
  }

  getExecutionChannel(executionId: string): MessageChannel {
    const row = this.db.prepare(
      `SELECT COALESCE(m.channel, (
          SELECT origin.channel
            FROM execution_tasks current
            JOIN execution_tasks related ON related.task_id = current.task_id
            JOIN executions previous ON previous.execution_id = related.execution_id
            JOIN messages origin ON origin.message_id = previous.trigger_message_id
           WHERE current.execution_id = e.execution_id AND previous.role_id = e.role_id
           ORDER BY previous.created_at DESC, previous.rowid DESC
           LIMIT 1
        )) AS channel FROM executions e
         LEFT JOIN messages m ON m.message_id = e.trigger_message_id
         WHERE e.execution_id = ? AND e.role_id = ?`,
    ).get(executionId, this.roleId) as { channel: MessageChannel } | undefined;
    return row?.channel ?? "scene";
  }

  insertAssistantMessage(input: AssistantMessageInput): MessageRecord {
    const { messageId } = insertAssistantRow(this.db, {
      ...input, channel: input.channel ?? this.getExecutionChannel(input.executionId), now: input.now ?? new Date().toISOString(),
    });
    return this.getMessage(messageId);
  }

  appendProactiveMessage(input: {
    source?: "autonomy_share" | "task_circuit_breaker";
    coplay?: boolean;
    channel?: MessageChannel;
    windowId: string;
    content: string;
    executionId: string;
    now?: string;
  }): MessageRecord {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const window = this.db
        .prepare(
          "SELECT window_id FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(input.windowId, this.roleId) as { window_id: string } | undefined;
      if (!window) {
        throw new WindowNotFoundError(input.windowId);
      }
      const channel = input.channel ?? this.getExecutionChannel(input.executionId);
      const content = channel === "phone" ? phoneSpeech(input.content) : input.content;
      if (!content.trim()) throw new AppError(400, "PROACTIVE_EMPTY_SPEECH", "主动联系没有可发送的短信正文");
      const message = this.insertAssistantMessage({
        channel,
        windowId: input.windowId,
        content,
        status: "completed",
        executionId: input.executionId,
        now,
      });
      registerMessageEvidence(this.db, {
        roleId: this.roleId,
        messageIds: [message.messageId],
        executionId: input.executionId,
        ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
        now,
      });
      // 延后投递时，独处可能早已结算。已由产物或阅读原件承载的经历不再借分享重复整理。
      if (input.source==="autonomy_share") this.db.prepare(`INSERT OR IGNORE INTO autonomy_evidence_policy
        SELECT e.evidence_id,e.role_id,e.execution_id,'excluded','published_copy',0,NULL,'ALREADY_RECORDED',r.policy_version
        FROM evidence_records e JOIN autonomy_records r USING(role_id,execution_id)
        WHERE e.role_id=? AND e.source_kind='message' AND e.source_id=?
          AND r.record_kind IN ('grounded_experience','authored_artifact','meaningful_change')`).run(this.roleId,message.messageId);
      const segments = this.writer.insertMessageSegments(
        message.messageId,
        input.windowId,
        content,
        this.readCurrentOutfitId(),
        now,
      );
      if (segments.length > 0) {
        this.appendStreamEventInternal({
          windowId: input.windowId,
          executionId: input.executionId,
          type: "message_segments",
          payload: {
            executionId: input.executionId,
            replyMessageId: message.messageId,
            replySequence: message.sequence,
            replyCreatedAt: message.createdAt,
            proactive: true,
            segments,
          },
          now,
        });
      }
      this.db
        .prepare(
          "UPDATE windows SET updated_at = ? WHERE window_id = ? AND role_id = ?",
        )
        .run(now, input.windowId, this.roleId);
      this.appendStreamEventInternal({
        windowId: input.windowId,
        executionId: input.executionId,
        type: "message_completed",
        payload: {
          executionId: input.executionId,
          replyMessageId: message.messageId,
          replySequence: message.sequence,
          replyCreatedAt: message.createdAt,
          proactive: true,
          source: input.source ?? "system",
          ...(message.channel === "phone" ? { phoneMessage: message } : {}),
          ...(input.coplay ? { coplay: true } : {}),
          ...(input.source === "autonomy_share" ? {
            channel: message.channel,
            summary: message.channel === "phone" ? "收到新短信" : Array.from(content).slice(0, 140).join(""),
            homeAssetId: segments[0]?.homeAssetId ?? null,
          } : {}),
        },
        now,
      });
      return message;
    })();
  }

  /** 判断窗口是否已被锁定，不再允许切换或自定义开场白（含软删墓碑及故事续写/活动执行）。 */
  isOpeningLocked(windowId: string): boolean {
    const hasDialogue =
      this.db
        .prepare(
          `SELECT 1 AS hit FROM messages
            WHERE window_id = ?
              AND (sender = 'user' OR (sender = 'assistant' AND is_opening = 0))
            LIMIT 1`,
        )
        .get(windowId) !== undefined;
    if (hasDialogue) return true;
    const hasStoryIntent =
      this.db
        .prepare(
          "SELECT 1 AS hit FROM story_continue_intents WHERE window_id = ? LIMIT 1",
        )
        .get(windowId) !== undefined;
    if (hasStoryIntent) return true;
    return (
      this.db
        .prepare(
          "SELECT 1 AS hit FROM executions WHERE window_id = ? AND status IN ('running', 'paused') LIMIT 1",
        )
        .get(windowId) !== undefined
    );
  }

  /**
   * 仅在窗口尚无任何真实用户发言（含墓碑）、普通助手回复（含墓碑）、续写意图或进行中执行时，
   * 写入/切换该窗口的 `is_opening=1` 开场白；不写入 `evidence_records`。
   */
  replaceOpeningGreeting(input: {
    windowId: string;
    content: string;
    dialogueMode: DialogueMode;
    stageId?: string | undefined;
    now?: string;
    onDeletedOpening?: (signal: {
      messageId: string;
      executionId: string | null;
      sequence: number;
    }) => void;
  }): {
    message: MessageRecord;
    segments: MessageSegmentRecord[];
    deletedOpeningIds: string[];
    sceneRecord: WindowSceneStateRecord;
  } {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const windowRow = this.db
        .prepare(
          "SELECT window_id FROM windows WHERE window_id = ? AND role_id = ?",
        )
        .get(input.windowId, this.roleId) as { window_id: string } | undefined;
      if (!windowRow) {
        throw new WindowNotFoundError(input.windowId);
      }

      if (this.isOpeningLocked(input.windowId)) {
        throw new AppError(
          409,
          "OPENING_LOCKED_AFTER_USER_MESSAGE",
          "窗口已有真实对话或续写记录，无法切换或覆盖开场白",
          { roleId: this.roleId, windowId: input.windowId },
        );
      }

      const existingOpenings = this.db
        .prepare(
          `SELECT message_id, execution_id, sequence
             FROM messages
            WHERE window_id = ? AND deleted_at IS NULL AND is_opening = 1
            ORDER BY sequence ASC, rowid ASC`,
        )
        .all(input.windowId) as Array<{
          message_id: string;
          execution_id: string | null;
          sequence: number;
        }>;
      const deletedOpeningIds = existingOpenings.map((row) => row.message_id);
      if (existingOpenings.length > 0) {
        this.db
          .prepare(
            `UPDATE messages
                SET deleted_at = ?, updated_at = ?
              WHERE window_id = ? AND deleted_at IS NULL AND is_opening = 1`,
          )
          .run(now, now, input.windowId);
        for (const oldOpening of existingOpenings) {
          input.onDeletedOpening?.({
            messageId: oldOpening.message_id,
            executionId: oldOpening.execution_id,
            sequence: oldOpening.sequence,
          });
        }
      }

      const executionId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO executions
             (execution_id, role_id, window_id, trigger_type, trigger_message_id,
              status, state_version_loaded, state_version_committed, decision_round,
              created_at, updated_at)
           VALUES (?, ?, ?, 'recovery', NULL, 'completed', NULL, NULL, NULL, ?, ?)`,
        )
        .run(executionId, this.roleId, input.windowId, now, now);

      const sequence =
        (
          this.db
            .prepare(
              "SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM messages WHERE window_id = ?",
            )
            .get(input.windowId) as { next_sequence: number }
        ).next_sequence;
      const messageId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO messages
             (message_id, window_id, sender, content, source_platform, status,
              sequence, submission_id, submission_hash, created_at, updated_at,
              execution_id, is_opening)
           VALUES (?, ?, 'assistant', ?, 'nowadays', 'completed', ?, NULL, NULL, ?, ?, ?, 1)`,
        )
        .run(messageId, input.windowId, input.content, sequence, now, now, executionId);
      const message = this.getMessage(messageId);

      const segments = this.writer.insertMessageSegments(
        message.messageId,
        input.windowId,
        input.content,
        this.readCurrentOutfitId(),
        now,
        { mode: input.dialogueMode },
      );

      const ledger = new SceneLedgerStore(this.db, this.roleId);
      let sceneRecord: WindowSceneStateRecord;
      if (input.stageId !== undefined) {
        sceneRecord = ledger.setWindowStage({
          windowId: input.windowId,
          dialogueMode: input.dialogueMode,
          currentStageId: input.stageId,
          lastTransitionMessageId: null,
          lastMessageId: message.messageId,
          now,
        });
      } else {
        sceneRecord = ledger.getWindowState(input.windowId, input.dialogueMode);
      }
      ledger.saveMessageSnapshot({
        messageId: message.messageId,
        windowId: input.windowId,
        sequence: message.sequence,
        snapshot: sceneRecord.state,
        changeFlags: {
          locationChanged: false,
          charactersChanged: false,
          outfitChanged: false,
          lightingChanged: false,
          majorBeat: input.stageId !== undefined,
          summary: input.stageId !== undefined ? `切换开场白阶段：${input.stageId}` : "设置开场白",
        },
        now,
      });

      this.db
        .prepare(
          "UPDATE windows SET updated_at = ? WHERE window_id = ? AND role_id = ?",
        )
        .run(now, input.windowId, this.roleId);

      if (input.stageId !== undefined) {
        this.appendStreamEventInternal({
          windowId: input.windowId,
          executionId,
          type: "scene_state_updated",
          payload: {
            executionId,
            replyMessageId: message.messageId,
            windowId: input.windowId,
            version: sceneRecord.version,
            updatedKeys: sceneRecord.sectionMeta.updatedKeys,
          },
          now,
        });
      }
      if (segments.length > 0) {
        this.appendStreamEventInternal({
          windowId: input.windowId,
          executionId,
          type: "message_segments",
          payload: {
            executionId,
            replyMessageId: message.messageId,
            replySequence: message.sequence,
            replyCreatedAt: message.createdAt,
            isOpening: true,
            segments,
          },
          now,
        });
      }
      this.appendStreamEventInternal({
        windowId: input.windowId,
        executionId,
        type: "message_completed",
        payload: {
          executionId,
          replyMessageId: message.messageId,
          replySequence: message.sequence,
          replyCreatedAt: message.createdAt,
          isOpening: true,
        },
        now,
      });

      return { message, segments, deletedOpeningIds, sceneRecord };
    })();
  }

  private generatingMessageMeta(
    executionId: string,
  ): { messageId: string; sequence: number; createdAt: string } | null {
    const row = this.db
      .prepare(
        "SELECT message_id, sequence, created_at FROM messages WHERE execution_id = ? AND sender = 'assistant' AND status = 'generating' ORDER BY sequence ASC LIMIT 1",
      )
      .get(executionId) as
      | { message_id: string; sequence: number; created_at: string }
      | undefined;
    return row === undefined
      ? null
      : {
          messageId: row.message_id,
          sequence: row.sequence,
          createdAt: row.created_at,
        };
  }

  private generatingMessageId(executionId: string): string | null {
    return this.generatingMessageMeta(executionId)?.messageId ?? null;
  }

  appendMessageDelta(input: {
    executionId: string;
    windowId: string;
    text: string;
    fullText?: string;
    /** DL-206：仅主对话内联演出时提供，用于给新结算句段绑定差分／语音。 */
    inlinePerformance?: InlinePerformanceInput;
    sceneBackgrounds?: readonly SceneBackgroundPoint[];
    newSceneBackgrounds?: readonly SceneBackgroundPoint[];
    replyStage?: { stageId: string; snapshot: WindowSceneState };
    now?: string;
  }): ConversationStreamEvent {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      if (this.outputs.readLatestOutput(input.executionId)) throw new Error("OUTPUT_LEGACY_WRITE_FORBIDDEN");
      let messageMeta = this.generatingMessageMeta(input.executionId);
      if (input.text.length > 0 && messageMeta === null) {
        const inserted = this.insertAssistantMessage({
          windowId: input.windowId,
          content: "",
          status: "generating",
          executionId: input.executionId,
          now,
        });
        messageMeta = {
          messageId: inserted.messageId,
          sequence: inserted.sequence,
          createdAt: inserted.createdAt,
        };
        if (input.replyStage) {
          // 有可见输出即保存落笔阶段，遇到中断或进程恢复仍可按这条消息重放。
          new SceneLedgerStore(this.db, this.roleId).saveMessageSnapshot({
            messageId: inserted.messageId,
            windowId: input.windowId,
            sequence: inserted.sequence,
            snapshot: input.replyStage.snapshot,
            replyStageId: input.replyStage.stageId,
            replyStageOnly: true,
            now,
          });
        }
      }
      const event = this.appendStreamEventInternal({
        windowId: input.windowId,
        executionId: input.executionId,
        type: "message_delta",
        payload: {
          executionId: input.executionId,
          delta: input.text,
          channel: this.getExecutionChannel(input.executionId),
          ...(input.newSceneBackgrounds?.length && messageMeta ? {
            sceneBackgroundChanges: input.newSceneBackgrounds,
            sceneBackgroundMessageId: messageMeta.messageId,
          } : {}),
        },
        now,
      });
      if (messageMeta !== null && input.fullText !== undefined && this.getExecutionChannel(input.executionId) === "scene") {
        const inserted = this.writer.insertMessageSegments(
          messageMeta.messageId,
          input.windowId,
          input.fullText,
          input.inlinePerformance?.outfitId ?? null,
          now,
          {
            mode: this.getExecutionStoryContext(input.executionId).dialogueMode,
            streaming: true,
            breakOffsets: this.writer.performanceBoundaries(input.inlinePerformance?.directives).breakOffsets,
            ...(input.sceneBackgrounds === undefined ? {} : { sceneBackgrounds: input.sceneBackgrounds }),
          },
        );
        const segments = input.inlinePerformance === undefined
          ? inserted
          : this.writer.applyInlinePerformance(
              messageMeta.messageId,
              input.windowId,
              inserted,
              input.inlinePerformance,
              now,
            );
        if (segments.length > 0) {
          this.appendStreamEventInternal({
            windowId: input.windowId,
            executionId: input.executionId,
            type: "message_segments",
            payload: {
              executionId: input.executionId,
              replyMessageId: messageMeta.messageId,
              replySequence: messageMeta.sequence,
              replyCreatedAt: messageMeta.createdAt,
              partial: true,
              segments,
            },
            now,
          });
        }
      }
      return event;
    })();
  }

  /** 内部留白与互聊只结算执行、用量和业务回执，不进入消息流。 */
  commitAutonomyOutcome(input:{executionId:string;outcome:AutonomyFinish|"peer";digest:string;now:string;
      taskDecision:CommitConversationTaskDecision|null;statePatch:Record<string,unknown>}) {
    return this.db.transaction(()=>{
      const {executionId,now,outcome}=input;
      const execution=this.getExecution(executionId);
      const store=new AutonomyStore(this.db,this.roleId,this.timeZone);
      const activity=store.getActivityByExecution(executionId);
      if (!activity || activity.executionId!==executionId || execution.status!=="running" ||
          !["autonomous","tool_result"].includes(execution.triggerType))
        throw new AppError(409,"AUTONOMY_FINISH_PROTECTED","执行身份无效");
      const records=new AutonomyRecordStore(this.db,this.roleId);
      if (outcome!=="peer") records.assertFinish(executionId,outcome);
      else if (!activity.wakeId.startsWith("role-exchange:")) throw Error("PEER_RECEIPT_INVALID");
      const output=this.outputs.readLatestOutput(executionId);
      if (output?.state==="open") this.outputs.discard({...output,now});
      const patch=outcome==="quiet" || outcome==="peer"?{}:input.statePatch;
      const version=execution.stateVersionLoaded!;
      const changed=this.db.prepare("UPDATE roles SET state_json=?,state_version=state_version+1,updated_at=? WHERE role_id=? AND state_version=?")
        .run(JSON.stringify({...this.readRoleState(),...patch}),now,this.roleId,version);
      if (!changed.changes) throw Error("STATE_VERSION_CONFLICT");
      this.db.prepare(`UPDATE executions SET status='completed',state_version_committed=?,task_decision_json=?,updated_at=?
        WHERE execution_id=? AND role_id=?`).run(version+1,JSON.stringify(input.taskDecision),now,executionId,this.roleId);
      const digest=outcome==="quiet"?"":input.digest.slice(0,360);
      const record=records.record(executionId,digest,now,outcome);
      store.updateActivity({activityId:activity.activityId,status:"completed",summary:digest || null,now});
      store.completeWake({wakeId:activity.wakeId,now});
      return record;
    }).immediate();
  }

  commitConversation(input: CommitConversationInput): CommitConversationResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const execution = this.getExecution(input.executionId);
      if (execution.status === "completed") {
        const reply = this.db
          .prepare(
            "SELECT * FROM messages WHERE execution_id = ? AND sender = 'assistant' AND status = 'completed' ORDER BY sequence DESC LIMIT 1",
          )
          .get(input.executionId) as MessageRow | undefined;
        if (!reply) {
          throw new ExecutionNotRunningError(input.executionId, execution.status);
        }
        const round = this.decisionRoundOf(input.executionId);
        return {
          execution,
          observedBatch: false,
          replyMessage: mapMessage(reply),
          stateVersion: execution.stateVersionCommitted ?? 0,
          state: this.readRoleState(),
          decisionRound: round,
          event: this.listLatestEvents(input.executionId, 1)[0]!,
        };
      }
      if (execution.status !== "running") {
        throw new ExecutionNotRunningError(input.executionId, execution.status);
      }
      const role = this.db
        .prepare(
          "SELECT state_json, state_version, builtin_key FROM roles WHERE role_id = ?",
        )
        .get(this.roleId) as
        | { state_json: string; state_version: number; builtin_key: string | null }
        | undefined;
      if (!role) {
        throw new ExecutionNotRunningError(input.executionId, "role_missing");
      }
      if (
        execution.stateVersionLoaded !== null &&
        execution.stateVersionLoaded !== role.state_version
      ) {
        throw new StateVersionConflictError(
          execution.stateVersionLoaded,
          role.state_version,
        );
      }
      const nextState = {
        ...parseJsonObject(role.state_json),
        ...input.statePatch,
      };
      const nextVersion = role.state_version + 1;
      this.db
        .prepare(
          "UPDATE roles SET state_json = ?, state_version = ?, updated_at = ? WHERE role_id = ?",
        )
        .run(JSON.stringify(nextState), nextVersion, now, this.roleId);
      if (input.outputEpoch === undefined && this.outputs.readLatestOutput(input.executionId)) {
        throw new Error("OUTPUT_EPOCH_REQUIRED");
      }
      const settled = input.outputEpoch === undefined ? null : this.outputs.settle({
        executionId: input.executionId, outputEpoch: input.outputEpoch, content: input.content, now,
      });
      const generatingId = settled ? settled.messageId : this.generatingMessageId(input.executionId);
      const windowId = execution.windowId;
      // DL-204：重新生成沿用原轮已保存的用户消息，本次提交只是在替换原回复。
      // 该轮不推进对话轮次，也不再登记观察批次：原用户消息在更早批次里已经观察过，
      // 已投递批次保留为原始证据，未投递批次由重新生成清理提前丢弃。
      const replacingRegeneration =
        windowId !== null &&
        this.hasPendingRegenerationMarker(windowId, input.executionId);
      let replyMessage: MessageRecord | null = null;
      if (windowId === null) {
        replyMessage = null;
      } else if (generatingId !== null) {
        this.db
          .prepare(
            "UPDATE messages SET content = ?, status = 'completed', updated_at = ? WHERE message_id = ?",
          )
          .run(input.content, now, generatingId);
        replyMessage = this.getMessage(generatingId);
      } else {
        replyMessage = this.insertAssistantMessage({
          windowId,
          content: input.content,
          status: "completed",
          executionId: input.executionId,
          now,
        });
      }
      if (replyMessage === null || windowId === null) {
        throw new ExecutionNotRunningError(input.executionId, "window_missing");
      }
      const deliveredAttachments = new MessageAttachmentStore(
        this.db,
        this.roleId,
      ).commitExecutionDeliveries({
        executionId: input.executionId,
        messageId: replyMessage.messageId,
        windowId,
        now,
      });
      const round =
        input.countsAsConversationRound === false || replacingRegeneration
          ? null
          : (
              this.db
                .prepare(
                  "SELECT COALESCE(MAX(decision_round), 0) + 1 AS round FROM executions WHERE role_id = ?",
                )
                .get(this.roleId) as { round: number }
            ).round;
      this.db
        .prepare(
          `UPDATE executions
              SET status = 'completed', state_version_committed = ?,
                  decision_round = ?, task_decision_json = ?, updated_at = ?
            WHERE execution_id = ?`,
        )
        .run(
          nextVersion,
          round,
          input.taskDecision === undefined || input.taskDecision === null
            ? null
            : JSON.stringify(input.taskDecision),
          now,
          input.executionId,
        );
      this.db
        .prepare(
          `UPDATE messages
              SET processed_by_execution_id = ?, claimed_by_execution_id = NULL,
                  updated_at = ?
            WHERE claimed_by_execution_id = ? AND processed_by_execution_id IS NULL`,
        )
        .run(input.executionId, now, input.executionId);
      const userMessages = this.db
        .prepare(
          "SELECT message_id, sequence FROM messages WHERE processed_by_execution_id = ? AND sender = 'user' AND window_id = ? ORDER BY sequence ASC",
        )
        .all(input.executionId, windowId) as Array<{ message_id: string; sequence: number }>;
      // 故事自动续写没有用户消息，但仍是用户直窗的一次成功回复，同样登记观察批次。
      const storyIntentId = this.storyIntentIdOf(input.executionId);
      const mobileReply = isMobileExecution(this.db, input.executionId);
      const sharedReply = hasCognitionDelivery(this.db, input.executionId);
      const observedBatch = !mobileReply && !sharedReply && round !== null && execution.triggerType !== "autonomous" &&
        (userMessages.length > 0 || storyIntentId !== null) &&
        !isAdminSeat(role.builtin_key);
      if (observedBatch) {
        // 无用户消息时以真实助手回复作为批次起点，成员只来自本轮实际领取的来信与回复，
        // 不写空或伪造的用户 messageId。
        observeDialogue(this.db, {
          roleId: this.roleId, windowId, executionId: input.executionId,
          replyId: replyMessage.messageId, replySeq: replyMessage.sequence,
          firstSeq: userMessages[0]?.sequence ?? replyMessage.sequence,
          userCount: userMessages.length,
          delayMs: input.batchDelayMs ?? null, now,
        });
      }
      // 已发布的句段及演出不可由完成时的新状态重新切分或覆盖。
      let segments = settled?.segments;
      if (!segments) {
        const { breakOffsets, inlineSwitch } = this.writer.performanceBoundaries(input.inlinePerformance?.directives);
        const insertedSegments = this.writer.insertMessageSegments(
          replyMessage.messageId,
          windowId,
          input.content,
          inlineSwitch && input.inlinePerformance
            ? input.inlinePerformance.outfitId
            : typeof input.statePatch.outfitId === "string" ? this.writer.outfitIdOf(nextState)
              : input.sceneOutfitId ?? this.writer.outfitIdOf(nextState),
          now,
          { mode: this.getExecutionStoryContext(input.executionId).dialogueMode, preserveOutfit: inlineSwitch, breakOffsets,
            ...(input.sceneBackgrounds === undefined ? {} : { sceneBackgrounds: input.sceneBackgrounds }) },
        );
        segments = input.inlinePerformance === undefined
          ? insertedSegments
          : this.writer.applyInlinePerformance(
              replyMessage.messageId,
              windowId,
              insertedSegments,
              input.inlinePerformance,
              now,
              inlineSwitch ? input.inlinePerformance.outfitId : undefined,
            );
      }
      if (segments.length > 0) {
        this.appendStreamEventInternal({
          windowId,
          executionId: input.executionId,
          type: "message_segments",
          payload: {
            executionId: input.executionId,
            ...(input.outputEpoch === undefined ? {} : { outputEpoch: input.outputEpoch }),
            replyMessageId: replyMessage.messageId,
            replySequence: replyMessage.sequence,
            replyCreatedAt: replyMessage.createdAt,
            segments,
          },
          now,
        });
      }
      const hydratedReply = this.getMessage(replyMessage.messageId);
      if (observedBatch && hydratedReply.channel === "scene" && execution.triggerType === "user_message" &&
          this.getExecutionStoryContext(input.executionId).dialogueMode === "story") {
        new StoryChoiceStore(this.db, this.roleId).commit(windowId, input.executionId, now);
      }
      const beforeComplete = input.onBeforeComplete?.({
        replyMessage: hydratedReply,
        now,
      });
      if (beforeComplete?.sceneStateUpdated) {
        this.appendStreamEventInternal({
          windowId,
          executionId: input.executionId,
          type: "scene_state_updated",
          payload: {
            executionId: input.executionId,
            replyMessageId: replyMessage.messageId,
            ...beforeComplete.sceneStateUpdated,
          },
          now,
        });
      }
      if (!mobileReply) registerMessageEvidence(this.db, {
        roleId: this.roleId,
        ...(sharedReply && windowId && {
          readonlyStoryTime: new SceneLedgerStore(this.db, this.roleId)
            .readonlyStoryTime(windowId, this.getExecutionStoryContext(input.executionId).dialogueMode),
        }),
        messageIds: [
          ...userMessages.map((message) => message.message_id),
          ...(!sharedReply && (input.content || deliveredAttachments.length > 0) ? [replyMessage.messageId] : []),
        ],
        executionId: input.executionId,
        ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
        now,
      });
      if (execution.triggerType==="autonomous" || execution.triggerType==="tool_result") new AutonomyRecordStore(this.db,this.roleId)
        .record(input.executionId,input.content,now);
      if (!mobileReply && userMessages.length) {
        const capture=new ConcernSignalStore(this.db,this.roleId,this.timeZone);
        for (const message of userMessages) capture.capture(message.message_id,now);
        new AutonomyScheduleStore(this.db,this.roleId,this.timeZone).activate(input.executionId,now);
      }
      // 故事自动推进意图随回复提交一并终结，SSE 与该轮执行可按意图编号关联。
      if (storyIntentId !== null) {
        this.db
          .prepare(
            `UPDATE story_continue_intents
                SET status = 'completed', execution_id = ?, error_code = NULL, updated_at = ?
              WHERE intent_id = ?`,
          )
          .run(input.executionId, now, storyIntentId);
      }
      const event = this.appendStreamEventInternal({
        windowId,
        executionId: input.executionId,
        type: "message_completed",
        payload: {
          executionId: input.executionId,
          ...(input.outputEpoch === undefined ? {} : { outputEpoch: input.outputEpoch }),
          ...(this.savedReplyToolSource(input.executionId) ? { receiptReply: true } : {}),
          ...(storyIntentId === null
            ? {}
            : { storyIntentId, triggerKind: "story_continue" }),
          replyMessageId: replyMessage.messageId,
          replySequence: replyMessage.sequence,
          replyCreatedAt: replyMessage.createdAt,
          ...(deliveredAttachments.length === 0 ? {} : { attachments: deliveredAttachments }),
          ...(replyMessage.channel === "phone" ? { phoneMessage: hydratedReply } : {}),
          stateVersion: nextVersion,
          ...(round === null ? {} : { decisionRound: round }),
        },
        now,
      });
      // DL-204：重新生成不推进轮次（round 为空、不重复登记观察者），但仍是直接对话的
      // 新回复。自动过场图沿用本轮已校验的配置，从替换后的新消息与新句段建任务，
      // 不读取已被软删除的旧回复；手动过场图入口不受影响。
      const automaticSceneConfig = input.automaticScene?.settings?.autoGenerateEnabled
        ? input.automaticScene
        : null;
      const automaticSceneEligible =
        automaticSceneConfig !== null &&
        segments.length > 0 &&
        execution.triggerType !== "autonomous" &&
        (round !== null || replacingRegeneration);
      if (automaticSceneEligible) {
        // 与正式回复同事务登记，即使完成后进程立即退出，待判图任务也不会丢失。
        new SceneImageStore(this.db, this.roleId).createTask({
          roleId: this.roleId, windowId, messageId: replyMessage.messageId, executionId: input.executionId,
          trigger: "auto", layerMode: "full_scene", startSegmentId: segments[0]!.segmentId,
          endSegmentId: segments.at(-1)!.segmentId, idempotencyKey: null, attempt: 1, config: automaticSceneConfig, now,
        });
      }
      return {
        execution: this.getExecution(input.executionId),
        observedBatch,
        replyMessage: this.getMessage(replyMessage.messageId),
        stateVersion: nextVersion,
        state: nextState,
        decisionRound: round,
        event,
      };
    })();
  }

  private readPublishedSceneBackgrounds(executionId: string, messageId: string): SceneBackgroundPoint[] {
    const rows = this.db.prepare(
      "SELECT json_extract(payload_json, '$.sceneBackgroundChanges') AS changes FROM execution_stream_events " +
      "WHERE execution_id = ? AND event_type = 'message_delta' " +
      "AND json_extract(payload_json, '$.sceneBackgroundMessageId') = ? ORDER BY stream_event_id",
    ).all(executionId, messageId) as { changes: string }[];
    return rows.flatMap(row => JSON.parse(row.changes) as SceneBackgroundPoint[]);
  }

  interruptExecution(input: InterruptExecutionInput): InterruptExecutionResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const execution = this.getExecution(input.executionId);
      if (execution.status !== "running") {
        return {
          execution,
          replyMessage: null,
          events: [],
        };
      }
      const events: ConversationStreamEvent[] = [];
      let replyMessage: MessageRecord | null = null;
      const output = this.outputs.readLatestOutput(input.executionId);
      if (input.outputEpoch !== undefined && output?.outputEpoch !== input.outputEpoch) throw new Error("OUTPUT_EPOCH_STALE");
      if (output?.state === "open") {
        const result = this.outputs.interrupt({ ...output, reason: input.reason, now,
          failed: input.status === "failed" && input.reason !== "PROCESS_INTERRUPTED" });
        if (result) {
          replyMessage = result.replyMessage;
          events.push(result.event);
        }
      } else if (!output && execution.windowId !== null) {
        const partialText = input.partialText ?? this.partialText(input.executionId);
        const generatingId = this.generatingMessageId(input.executionId);
        if (generatingId !== null && partialText.length === 0) {
          this.db.prepare("DELETE FROM message_segments WHERE message_id = ?").run(generatingId);
          this.db
            .prepare("DELETE FROM messages WHERE message_id = ?")
            .run(generatingId);
        } else if (partialText.length > 0) {
          if (generatingId !== null) {
            this.db
              .prepare(
                "UPDATE messages SET content = ?, status = 'interrupted', updated_at = ? WHERE message_id = ?",
              )
              .run(partialText, now, generatingId);
            replyMessage = this.getMessage(generatingId);
          } else {
            const insertedSequence =
              input.status === "superseded"
                ? this.makeRoomForInterruptedReply(
                    execution.windowId,
                    input.executionId,
                  )
                : undefined;
            replyMessage = this.insertAssistantMessage({
              windowId: execution.windowId,
              content: partialText,
              status: "interrupted",
              executionId: input.executionId,
              ...(insertedSequence === undefined
                ? {}
                : { sequence: insertedSequence }),
              now,
            });
          }
          registerMessageEvidence(this.db, {
            roleId: this.roleId,
            messageIds: [replyMessage.messageId],
            executionId: input.executionId,
            ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
            now,
          });
          const { breakOffsets, inlineSwitch } = this.writer.performanceBoundaries(input.inlinePerformance?.directives);
          const sceneBackgrounds = input.sceneBackgrounds ?? this.readPublishedSceneBackgrounds(input.executionId, replyMessage.messageId);
          const insertedSegments = this.writer.insertMessageSegments(
            replyMessage.messageId,
            execution.windowId,
            partialText,
            input.inlinePerformance === undefined ? this.readCurrentOutfitId() : input.inlinePerformance.outfitId,
            now,
            {
              mode: this.getExecutionStoryContext(input.executionId).dialogueMode,
              preserveOutfit: inlineSwitch,
              breakOffsets,
              sceneBackgrounds,
            },
          );
          const segments = input.inlinePerformance === undefined
            ? insertedSegments
            : this.writer.applyInlinePerformance(
                replyMessage.messageId,
                execution.windowId,
                insertedSegments,
                input.inlinePerformance,
                now,
                inlineSwitch ? input.inlinePerformance.outfitId : undefined,
              );
          if (segments.length > 0) {
            this.appendStreamEventInternal({
              windowId: execution.windowId,
              executionId: input.executionId,
              type: "message_segments",
              payload: {
                executionId: input.executionId,
                replyMessageId: replyMessage.messageId,
                replySequence: replyMessage.sequence,
                replyCreatedAt: replyMessage.createdAt,
                interrupted: true,
                segments,
              },
              now,
            });
          }
          events.push(
            this.appendStreamEventInternal({
              windowId: execution.windowId,
              executionId: input.executionId,
              type: "message_interrupted",
              payload: {
                executionId: input.executionId,
                replyMessageId: replyMessage.messageId,
                replySequence: replyMessage.sequence,
                replyCreatedAt: replyMessage.createdAt,
                reason: input.reason,
                ...(replyMessage.channel === "phone" ? { phoneMessage: replyMessage } : {}),
              },
              now,
            }),
          );
        }
      }
      this.db
        .prepare(
          `UPDATE executions
              SET status = ?, superseded_by_execution_id = ?, updated_at = ?
            WHERE execution_id = ?`,
        )
        .run(
          input.status,
          input.supersededByExecutionId ?? null,
          now,
          input.executionId,
        );
      if (input.status==="failed") new AutonomyRecordStore(this.db,this.roleId).record(input.executionId,"",now,"failed");
      this.db.prepare("UPDATE autonomy_schedule_commands SET status='revoked' WHERE role_id=? AND execution_id=? AND status='awaiting_commit'")
        .run(this.roleId,input.executionId);
      // 手机短信仅在停止或重启且确定未派发时重新排队。其余失败保留在原执行下，
      // 不让桌面新消息、重试按钮或恢复调度再次派发结果未知的调用。
      const mobile = isMobileExecution(this.db, input.executionId);
      const shared = !mobile && hasCognitionDelivery(this.db, input.executionId);
      // 结果未知的桌面只读执行也要在持久队列中摘下。手动重试才会释放原输入。
      if (shared) this.db.prepare(`UPDATE messages SET execution_id=claimed_by_execution_id,
        processed_by_execution_id=claimed_by_execution_id, claimed_by_execution_id=NULL, updated_at=?
        WHERE claimed_by_execution_id=? AND processed_by_execution_id IS NULL AND sender='user'`)
        .run(now, input.executionId);
      const mayRequeue = mobile && (input.status === "paused" || input.reason === "PROCESS_INTERRUPTED") &&
        !this.db.prepare("SELECT 1 FROM model_calls WHERE role_id = ? AND execution_id = ? LIMIT 1")
          .get(this.roleId, input.executionId);
      if (mobile) {
        this.db.prepare(`UPDATE mobile_bursts SET phase=? WHERE batch_id IN (SELECT i.batch_id FROM mobile_reply_batch_inputs i
          JOIN mobile_execution_inputs e USING(message_id) WHERE e.execution_id=?) AND phase<>'committed'`)
          .run(mayRequeue ? "frozen" : input.reason === "MOBILE_AUTHORIZATION_REVOKED" ? "cancelled" :
            input.reason === "PROCESS_INTERRUPTED" ? "unconfirmed" : input.status === "paused" ? "interrupted" : "failed", input.executionId);
        this.db.prepare(`UPDATE messages AS m SET processed_by_execution_id =
          CASE WHEN ? THEN NULL ELSE claimed_by_execution_id END,
          claimed_by_execution_id = NULL, updated_at = ?
          WHERE claimed_by_execution_id = ? AND processed_by_execution_id IS NULL
            AND sender = 'user' AND ${mobileSubmissionSql}`).run(Number(mayRequeue), now, input.executionId);
      }
      // 已委派的工程保留原消息领取，交给工程续行结算，避免重启把原交办当成新指令。
      const recoveringEngineering = (input.reason === "PROCESS_INTERRUPTED" || input.reason === "RECOVERY_RESUME_FAILED") && this.db.prepare(`
        SELECT 1 FROM execution_tasks et JOIN engineering_jobs j USING(task_id) JOIN tasks t USING(task_id)
        WHERE et.execution_id=? AND et.relation IN ('initiates','continues') AND t.status='active' LIMIT 1
      `).get(input.executionId);
      if (!input.keepClaimedMessages && !recoveringEngineering) {
        this.db
          .prepare(
            `UPDATE messages SET execution_id = CASE WHEN ? = 'failed' THEN claimed_by_execution_id ELSE execution_id END,
               claimed_by_execution_id = NULL, updated_at = ? WHERE claimed_by_execution_id = ? AND processed_by_execution_id IS NULL`,
          )
          .run(input.status, now, input.executionId);
      }
      // 故事自动推进意图随执行终态结算。进程中断的执行回到待领取，
      // 重启后的统一调度可重新领取；模型失败等其他终态保持失败以供观察。
      const storyIntentId = this.storyIntentIdOf(input.executionId);
      if (storyIntentId !== null) {
        const recoverable =
          input.reason === "PROCESS_INTERRUPTED" ||
          input.reason === "RECOVERY_RESUME_FAILED";
        const nextStatus: StoryContinueStatus =
          input.status === "paused"
            ? "paused"
            : input.status === "superseded"
              ? "superseded"
              : recoverable
                ? "pending"
                : "failed";
        this.db
          .prepare(
            `UPDATE story_continue_intents
                SET status = ?, error_code = ?, updated_at = ?
              WHERE intent_id = ?`,
          )
          .run(
            nextStatus,
            nextStatus === "pending" ? null : (input.errorCode ?? input.reason),
            now,
            storyIntentId,
          );
      }
      const failedReply = !mobile && input.status === "failed" && execution.windowId !== null ? this.getFailedReply(execution.windowId, shared) : null;
      // 补答失败或遇到不能重试的错误时，保留模型失败与半句，系统回执附在用户原消息下。
      const deliveredReceipt = failedReply?.executionId === input.executionId &&
        (input.autoRetryPending === false ||
          (input.autoRetryPending === undefined && this.savedReplyToolSource(input.executionId) !== null))
        ? failedReply.receiptSummary : undefined;
      if (deliveredReceipt && failedReply) {
        const handled = this.db.prepare(`SELECT message_id FROM messages WHERE execution_id=? AND sender='user'
          AND processed_by_execution_id IS NULL`).all(input.executionId) as {message_id: string}[];
        this.db.prepare(`UPDATE messages SET processed_by_execution_id=?, updated_at=?,
          status=CASE WHEN message_id=? THEN 'receipt_delivered' ELSE status END
          WHERE execution_id=? AND sender='user' AND processed_by_execution_id IS NULL`)
          .run(input.executionId, now, failedReply.messageId, input.executionId);
        registerMessageEvidence(this.db, {roleId:this.roleId, executionId:input.executionId,
          messageIds:handled.map(row=>row.message_id), now, ...(this.timeZone ? {timeZone:this.timeZone} : {})});
      }
      events.push(
        this.appendStreamEventInternal({
          windowId: execution.windowId,
          executionId: input.executionId,
          type:
            input.status === "superseded"
              ? "execution_superseded"
              : input.status === "paused"
                ? "execution_paused"
                : "execution_failed",
          payload:
            input.status === "superseded"
              ? {
                  executionId: input.executionId,
                  ...(storyIntentId === null
                    ? {}
                    : { storyIntentId, triggerKind: "story_continue" }),
                  supersededByExecutionId:
                    input.supersededByExecutionId ?? null,
                }
              : {
                  executionId: input.executionId,
                  ...(storyIntentId === null
                    ? {}
                    : { storyIntentId, triggerKind: "story_continue" }),
                  errorCode: input.errorCode ?? "EXECUTION_FAILED",
                  ...(!shared && input.autoRetryPending && failedReply?.executionId === input.executionId ? { autoRetryPending: true } : {}),
                  ...(input.modelErrorReason ? { modelErrorReason: input.modelErrorReason } : {}),
                  ...(input.modelHttpStatus ? { modelHttpStatus: input.modelHttpStatus } : {}),
                  ...(failedReply?.executionId === input.executionId ? {
                    failedMessageId: failedReply.messageId,
                    ...(failedReply.receiptSummary ? { receiptSummary: failedReply.receiptSummary } : {}),
                    ...(deliveredReceipt ? { deliveredReceipt } : {}),
                  } : {}),
                },
          now,
        }),
      );
      return {
        execution: this.getExecution(input.executionId),
        replyMessage,
        events,
      };
    })();
  }

  appendStreamEvent(input: {
    windowId: string | null;
    executionId: string;
    type: ConversationStreamType;
    payload: Record<string, unknown>;
    now?: string;
  }): ConversationStreamEvent {
    return this.appendStreamEventInternal({
      ...input,
      now: input.now ?? new Date().toISOString(),
    });
  }

  listStreamEventsAfter(windowId: string, after: number, limit = 200) {
    return this.replay.listStreamEventsAfter(windowId, after, limit);
  }

  sharesAfter(windowId: string, after: number) {
    // 只读已提交且仍可定位的主动来信。兼容旧事件的短信标记，短信摘要不离开数据库。
    return this.db.prepare(`WITH notices AS (
      SELECT s.stream_event_id AS streamEventId, m.message_id AS messageId,
        CASE WHEN m.channel = 'phone' OR json_extract(s.payload_json, '$.phoneMessage') IS NOT NULL
          OR json_extract(s.payload_json, '$.channel') = 'phone' THEN 'phone' ELSE 'scene' END AS channel,
        json_extract(s.payload_json, '$.summary') AS summary,
        json_extract(s.payload_json, '$.homeAssetId') AS homeAssetId
      FROM execution_stream_events s JOIN messages m
        ON m.message_id = json_extract(s.payload_json, '$.replyMessageId')
        AND m.window_id = s.window_id AND m.execution_id = s.execution_id
      WHERE s.role_id = ? AND s.window_id = ? AND s.stream_event_id > ?
        AND s.event_type = 'message_completed' AND json_extract(s.payload_json, '$.source') = 'autonomy_share'
        AND json_extract(s.payload_json, '$.proactive') = 1
        AND m.sender = 'assistant' AND m.status = 'completed' AND m.deleted_at IS NULL
    ) SELECT streamEventId, messageId, channel,
        CASE WHEN channel = 'phone' THEN '收到新短信' ELSE coalesce(substr(summary, 1, 140), '收到新分享') END AS summary,
        CASE WHEN channel = 'scene' THEN homeAssetId END AS homeAssetId
      FROM notices ORDER BY streamEventId`)
      .all(this.roleId, windowId, after) as {
        streamEventId: number; messageId: string; channel: MessageChannel; summary: string; homeAssetId: string | null;
      }[];
  }

  listLatestEvents(executionId: string, limit = 50) {
    return this.replay.listLatestEvents(executionId, limit);
  }

  latestEventId(windowId: string) {
    return this.replay.latestEventId(windowId);
  }

  validateCursor(windowId: string, after: number) {
    this.replay.validateCursor(windowId, after);
  }

  startModelCall(input: StartModelCallInput): string {
    return this.modelCalls.startModelCall(input);
  }

  finishModelCall(input: FinishModelCallInput): void {
    this.modelCalls.finishModelCall(input);
  }

  attachWireCallIds(modelCallId: string, wireCallIds: Record<string, string>): void {
    this.modelCalls.attachWireCallIds(modelCallId, wireCallIds);
  }

  scheduleReceipt(executionId:string,stepKey:string) {
    return this.toolReceipts.scheduleReceipt(executionId,stepKey);
  }

  getInternalToolReceipt(executionId: string, stepKey: string) {
    return this.toolReceipts.getInternalToolReceipt(executionId, stepKey);
  }

  saveInternalToolReceipt(input: SaveInternalToolReceiptInput): void {
    this.toolReceipts.saveInternalToolReceipt(input);
  }

  reconcileInterruptedInternalTools(now = new Date().toISOString()): number {
    return this.toolReceipts.reconcileInterruptedInternalTools(now);
  }

  listTaskInternalToolFacts(taskId: string) {
    return this.toolReceipts.listTaskInternalToolFacts(taskId);
  }

  recordToolMetering(input: RecordToolMeteringInput): void {
    this.toolReceipts.recordToolMetering(input);
  }

  recoverInterruptedExecutions(
    now = new Date().toISOString(),
    excludedExecutionIds: readonly string[] = [],
  ): RecoveredExecution[] {
    const rows = this.recovery.listInterruptedExecutions(excludedExecutionIds);
    const recovered: RecoveredExecution[] = [];
    for (const row of rows) {
      this.interruptExecution({
        executionId: row.execution_id,
        status: "failed",
        reason: "PROCESS_INTERRUPTED",
        errorCode: "PROCESS_INTERRUPTED",
        now,
      });
      this.modelCalls.markRunningFailed(row.execution_id, now, "PROCESS_INTERRUPTED");
      const task = isMobileExecution(this.db, row.execution_id) ? undefined : this.recovery.getInterruptedTask(row.execution_id);
      recovered.push({
        executionId: row.execution_id,
        windowId: row.window_id,
        triggerType: row.trigger_type,
        taskId: task?.task_id ?? null,
        taskStatus: task?.status ?? null,
        taskOrigin: task?.origin ?? null,
      });
    }
    return recovered;
  }

  listSupersededTaskContinuations(): RecoverableTaskContinuation[] {
    return this.recovery.listSupersededTaskContinuations().filter(row => !this.isMobileTask(row.taskId));
  }

  failOrphanedModelCalls(now = new Date().toISOString()): number {
    return this.modelCalls.failOrphanedModelCalls(now);
  }

  failRunningModelCalls(
    executionId: string,
    now = new Date().toISOString(),
    errorCode = "PROCESS_INTERRUPTED",
  ): number {
    return this.db.transaction(() => {
      const changes = this.modelCalls.markRunningFailed(executionId, now, errorCode);
      const output = this.outputs.readLatestOutput(executionId);
      // 即使模型已结束、图检查点已保存，业务提交之前崩溃也必须关闭旧代际。
      if (output?.state === "open") {
        this.outputs.interrupt({ ...output, reason: errorCode, now });
      } else if (!output && changes > 0) {
        const messageId = this.generatingMessageId(executionId);
        const text = this.partialText(executionId);
        if (messageId !== null && text.length > 0) {
          // 原执行可以继续，但未完成的模型输出必须独立保留，不能被新输出覆盖。
          this.db.prepare(
            "UPDATE messages SET content = ?, status = 'interrupted', updated_at = ? WHERE message_id = ?",
          ).run(text, now, messageId);
          registerMessageEvidence(this.db, {
            roleId: this.roleId, messageIds: [messageId], executionId,
            ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }), now,
          });
          const sceneBackgrounds = this.readPublishedSceneBackgrounds(executionId, messageId);
          const recoveredReply = this.getMessage(messageId);
          const windowId = this.getExecution(executionId).windowId;
          if (windowId !== null) {
            const segments = this.writer.insertMessageSegments(
              messageId,
              windowId,
              text,
              this.readCurrentOutfitId(),
              now,
              { mode: this.getExecutionStoryContext(executionId).dialogueMode, sceneBackgrounds },
            );
            if (segments.length > 0) {
              this.appendStreamEventInternal({
                windowId,
                executionId,
                type: "message_segments",
                payload: {
                  executionId,
                  replyMessageId: messageId,
                  replySequence: recoveredReply.sequence,
                  replyCreatedAt: recoveredReply.createdAt,
                  interrupted: true,
                  segments,
                },
                now,
              });
            }
          }
          this.appendStreamEventInternal({
            windowId: this.getExecution(executionId).windowId,
            executionId,
            type: "message_interrupted",
            payload: {
              executionId,
              replyMessageId: messageId,
              replySequence: recoveredReply.sequence,
              replyCreatedAt: recoveredReply.createdAt,
              reason: errorCode,
              ...(recoveredReply.channel === "phone" ? { phoneMessage: recoveredReply } : {}),
            },
            now,
          });
        }
      }
      return changes;
    })();
  }

  listClaimedMessages(executionId: string): ClaimedMessage[] {
    const rows = this.db
      .prepare(
        `SELECT m.message_id, m.window_id, m.content, m.sequence, m.created_at, m.channel, m.source_platform
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.claimed_by_execution_id = ? AND w.role_id = ?
            AND m.sender = 'user' AND m.processed_by_execution_id IS NULL
            AND m.deleted_at IS NULL
          ORDER BY m.sequence ASC`,
      )
      .all(executionId, this.roleId) as Array<{
      message_id: string;
      window_id: string;
      content: string;
      sequence: number;
      created_at: string;
      channel: MessageChannel;
      source_platform: string;
    }>;
    return withAttachmentViews(this.db, this.roleId, rows.map((row) => ({
      messageId: row.message_id,
      windowId: row.window_id,
      channel: row.channel,
      sourcePlatform: row.source_platform,
      content: row.content,
      sequence: row.sequence,
      createdAt: row.created_at,
    })), { activeTargetsOnly: true });
  }

  getExecutionPurpose(executionId: string): "user_chat" | "autonomous" {
    return this.modelCalls.getExecutionPurpose(executionId);
  }

  getPrimaryExecutionTask(executionId: string): PrimaryExecutionTask | null {
    return this.recovery.getPrimaryExecutionTask(executionId);
  }

  listCommittedExecutionGaps(): CommittedExecutionGap[] {
    return this.recovery.listCommittedExecutionGaps().filter(row => !this.isMobileTask(row.taskId));
  }

  hasInterruptedOutput(executionId: string): boolean {
    return this.recovery.hasInterruptedOutput(executionId);
  }

  partialText(executionId: string): string {
    return this.recovery.partialText(executionId);
  }

  getMessage(messageId: string): MessageRecord {
    const row = this.db
      .prepare(
        `SELECT m.* FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.message_id = ? AND w.role_id = ?`,
      )
      .get(messageId, this.roleId) as MessageRow | undefined;
    if (!row) {
      throw new ExecutionNotRunningError(messageId, "message_missing");
    }
    return mapMessage(row);
  }

  private makeRoomForInterruptedReply(
    windowId: string,
    executionId: string,
  ): number | undefined {
    const claimed = this.db
      .prepare(
        "SELECT MAX(sequence) AS sequence FROM messages WHERE claimed_by_execution_id = ? AND sender = 'user'",
      )
      .get(executionId) as { sequence: number | null };
    if (claimed.sequence === null) {
      return undefined;
    }
    const later = this.db
      .prepare(
        "SELECT message_id, sequence FROM messages WHERE window_id = ? AND sequence > ? ORDER BY sequence DESC",
      )
      .all(windowId, claimed.sequence) as Array<{
      message_id: string;
      sequence: number;
    }>;
    for (const message of later) {
      this.db
        .prepare("UPDATE messages SET sequence = ? WHERE message_id = ?")
        .run(message.sequence + 1, message.message_id);
    }
    return claimed.sequence + 1;
  }

  private decisionRoundOf(executionId: string): number | null {
    const row = this.db
      .prepare(
        "SELECT decision_round FROM executions WHERE execution_id = ? AND role_id = ?",
      )
      .get(executionId, this.roleId) as
      | { decision_round: number | null }
      | undefined;
    return row?.decision_round ?? null;
  }

  /**
   * 该窗口是否有本次提交之外、仍等待结算的重新生成原回复标记（DL-204）。
   *
   * 标记由重新生成准备阶段落在原回复上，直到替换执行提交后才结算。提交时
   * 据此把本次识别为「回复重写」：沿用的用户消息不再重复登记观察批次，也不
   * 推进对话轮次，避免 UNIQUE(message_id) 与记忆末轮封存计数错位。
   */
  private hasPendingRegenerationMarker(
    windowId: string,
    executionId: string,
  ): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM messages
            WHERE window_id = ? AND sender = 'assistant'
              AND status IN ('regenerating', 'regenerating_deleted')
              AND execution_id IS NOT NULL AND execution_id <> ?
            LIMIT 1`,
        )
        .get(windowId, executionId) !== undefined
    );
  }

  private appendStreamEventInternal(input: {
    windowId: string | null;
    executionId: string;
    type: ConversationStreamType;
    payload: Record<string, unknown>;
    now: string;
  }): ConversationStreamEvent {
    return appendStreamEvent(this.db, this.roleId, input);
  }
}

function mapExecution(row: ExecutionRow): ExecutionRecord {
  return {
    executionId: row.execution_id,
    roleId: row.role_id,
    windowId: row.window_id,
    triggerType: row.trigger_type,
    triggerMessageId: row.trigger_message_id,
    status: row.status,
    stateVersionLoaded: row.state_version_loaded,
    stateVersionCommitted: row.state_version_committed,
    decisionRound: row.decision_round,
    dialoguePresetVersion: row.dialogue_preset_version ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): MessageRecord {
  return {
    ...(row.delivered_receipt ? { deliveredReceipt: row.delivered_receipt } : {}),
    messageId: row.message_id,
    windowId: row.window_id,
    sender: row.sender,
    content: row.content,
    sourcePlatform: row.source_platform,
    channel: row.channel,
    status: row.status,
    sequence: row.sequence,
    submissionId: row.submission_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapStoryIntent(row: StoryIntentRow): StoryContinueIntentRecord {
  return {
    intentId: row.intent_id,
    roleId: row.role_id,
    windowId: row.window_id,
    submissionId: row.submission_id,
    status: row.status,
    executionId: row.execution_id,
    errorCode: row.error_code,
    dialogueMode: row.dialogue_mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 给已读取的消息补上附件摘要与普通引用；没有附件/引用的旧消息保持原对象形状。 */
function withAttachmentViews<T extends { messageId: string }>(
  db: Database.Database,
  roleId: string,
  messages: T[],
  options?: { activeTargetsOnly: boolean },
): T[] {
  if (messages.length === 0) {
    return messages;
  }
  const messageIds = messages.map((message) => message.messageId);
  const groupedAttachments = new MessageAttachmentStore(db, roleId).listViewsForMessages(messageIds);
  const groupedReferences = new MessageReferenceStore(db, roleId).listViewsForMessages(messageIds, options);
  return messages.map((message) => {
    const attachments = groupedAttachments.get(message.messageId);
    const references = groupedReferences.get(message.messageId);
    if (attachments === undefined && references === undefined) {
      return message;
    }
    return {
      ...message,
      ...(attachments === undefined ? {} : { attachments }),
      ...(references === undefined ? {} : { references }),
    } as T;
  });
}
