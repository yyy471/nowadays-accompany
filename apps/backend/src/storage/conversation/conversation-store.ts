import { resolveSpritePerformance, type OutfitAssetRecord, type SpriteMotion } from "../../domain/appearance.js";
import { AppearanceStore } from "../media/appearance-store.js";
import { EngineeringJobs } from "./engineering-jobs.js";
import { pendingTaskRequirement, requiresReviewedDelivery } from "./task-plans.js";
import { TaskReplyRequests } from "./task-reply-requests.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { randomUUID } from "node:crypto";
import { observeDialogue } from "./dialogue-batches.js";
import { sceneBackgroundSchema, type SceneBackground } from "../../domain/scene-background.js";
import type Database from "better-sqlite3";
import { SceneImageStore } from "../media/scene-image-store.js";
import { appendStreamEvent } from "./stream-event.js";
import { segmentDirectives } from "../../domain/segment-performance.js";
import type {
  ClaimedMessage,
  ConversationActiveReply,
  ConversationExecutionDetail,
  FailedReply,
  ConversationMessageView,
  ConversationStreamEvent,
  ConversationStreamType,
  ConversationToolOutcome,
  MessageDetail,
  MessageSegmentRecord,
  PendingWindow,
} from "../../domain/conversation.js";
import {
  segmentMessage,
  settledMessageSegments,
  type MessageSegmentDraft,
} from "../../domain/message-segments.js";
import {
  AppError,
  ExecutionNotFoundError,
  ExecutionNotRunningError,
  MessageNotFoundError,
  MessageSegmentNotFoundError,
  SseCursorInvalidError,
  StateVersionConflictError,
  WindowNotFoundError,
} from "../../domain/errors.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { SceneLedgerStore, type WindowSceneStateRecord } from "./scene-ledger-store.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { INTERNAL_WINDOW_SOURCE, registerMessageEvidence } from "../memory/evidence.js";
import { RoleDialoguePresetStore } from "../role/role-dialogue-preset-store.js";
import { readWebToolProjection } from "./web-reading.js";
import { MessageAttachmentStore } from "./message-attachments.js";
import { MessageReferenceStore } from "./message-references.js";
import { deliveredReceiptColumn } from "../role/role-store.js";
import type { ModelProtocol, ModelUsage } from "../../domain/model.js";
import type {
  DialogueMode,
  ExecutionRecord,
  ExecutionStatus,
  ExecutionTriggerType,
  MessageRecord,
  MessageChannel,
  ModelCallKind,
  TaskOrigin,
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

interface StreamRow {
  stream_event_id: number;
  role_id: string;
  window_id: string | null;
  execution_id: string;
  event_type: ConversationStreamType;
  payload_json: string;
  created_at: string;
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

type SceneBackgroundPoint = { offset: number; background: SceneBackground };

interface SegmentRow {
  other_speaker: string | null;
  background_json: string | null;
  reply_dialogue_mode?: DialogueMode | null;
  message_content?: string;
  segment_id: string;
  message_id: string;
  window_id: string;
  ordinal: number;
  kind: "speech" | "narration";
  text: string;
  start_offset: number;
  end_offset: number;
  outfit_id: string | null;
  sprite_asset_id: string | null;
  sprite_motion: SpriteMotion | null;
  home_asset_id: string | null;
  voice_emotion: string | null;
  annotated_at: string | null;
  created_at: string;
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

export interface CommitConversationTaskDecision {
  taskId: string;
  action:
    | { kind: "pause"; reason: string; waitReason?: string }
    | { kind: "continue"; reason: string }
    | { kind: "finish"; status: "completed" | "failed"; endReason: string };
}

export interface CommitConversationInput {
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

/** 内联演出标签的净正文偏移绑定；`offset` 对应该句段正文起点（字符偏移）。 */
export interface InlinePerformanceDirectiveInput {
  offset: number;
  sprite?: string;
  outfit?: string;
  voice?: string;
}

/** 主对话流内联演出标签落到句段的输入；流式句段采用当次模型调用的服饰。 */
export interface InlinePerformanceInput {
  outfitId: string | null;
  directives: readonly InlinePerformanceDirectiveInput[];
}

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
  partialText: string;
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

export interface RecoveredExecution {
  executionId: string;
  windowId: string | null;
  triggerType: ExecutionTriggerType;
  taskId: string | null;
  taskStatus: string | null;
  taskOrigin: string | null;
}

export interface RecoverableTaskContinuation {
  taskId: string;
  windowId: string;
  origin: TaskOrigin;
}

export interface PrimaryExecutionTask {
  taskId: string;
  status: string;
  origin: TaskOrigin;
  relation: "initiates" | "continues" | "references";
}

export interface CommittedExecutionGap {
  executionId: string;
  taskId: string;
  windowId: string | null;
  replyContent: string;
  /** 已提交的助手回复消息编号；用于重启后重建待回复登记（DL-208）。 */
  replyMessageId: string | null;
  taskDecision: CommitConversationTaskDecision | null;
}

interface InternalToolReceiptRow {
  execution_id: string;
  window_id: string | null;
  execution_status: string;
  payload_json: string;
  created_at: string;
}

export class ConversationStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
    private readonly timeZone?: string,
  ) {}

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

  listPendingWindows(): PendingWindow[] {
    const rows = this.db
      .prepare(
        `SELECT m.window_id, MIN(m.sequence) AS first_sequence,
                MAX(m.created_at) AS last_created_at, COUNT(*) AS message_count
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE w.role_id = ? AND m.sender = 'user'
            AND m.status <> 'transfer_interrupted'
            AND m.deleted_at IS NULL
            AND m.processed_by_execution_id IS NULL
            AND m.claimed_by_execution_id IS NULL
          GROUP BY m.window_id
          ORDER BY MIN(m.created_at) ASC, first_sequence ASC`,
      )
      .all(this.roleId) as Array<{
      window_id: string;
      first_sequence: number;
      last_created_at: string;
      message_count: number;
    }>;
    return rows.map((row) => ({
      windowId: row.window_id,
      firstSequence: row.first_sequence,
      lastCreatedAt: row.last_created_at,
      messageCount: row.message_count,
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

  findInterruptedUserTask(windowId: string, through = Number.MAX_SAFE_INTEGER): string | null {
    // 待回复消息仍指向原中断执行；在改写消息归属前找回独立任务。
    const row = this.db.prepare(
      `SELECT t.task_id
         FROM messages m
         JOIN executions e ON e.execution_id = m.execution_id
         JOIN execution_tasks et ON et.execution_id = e.execution_id
         JOIN tasks t ON t.task_id = et.task_id
        WHERE m.window_id = ? AND e.role_id = ? AND m.sender = 'user' AND m.sequence <= ?
          AND m.status <> 'transfer_interrupted'
          AND m.deleted_at IS NULL
          AND m.processed_by_execution_id IS NULL
          AND m.claimed_by_execution_id IS NULL
          AND e.status = 'failed' AND t.status = 'active' AND et.relation IN ('initiates','continues')
          AND ((t.origin = 'user' AND (
              EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.task_id = t.task_id)
              OR EXISTS (SELECT 1 FROM task_plans p WHERE p.task_id=t.task_id)
              OR EXISTS (SELECT 1 FROM execution_stream_events s WHERE s.execution_id=e.execution_id
                AND s.event_type='tool_result_saved' AND json_extract(s.payload_json,'$.taskId')=t.task_id)))
            OR (e.trigger_type='user_message' AND et.relation='continues' AND EXISTS (
              SELECT 1 FROM task_reply_requests r WHERE r.task_id=t.task_id AND r.window_id=m.window_id
                AND r.status='settled' AND r.reply_message_id=m.message_id)))
          AND EXISTS (
            SELECT 1 FROM execution_stream_events se
             WHERE se.execution_id = e.execution_id AND se.event_type = 'execution_failed'
               AND json_extract(se.payload_json, '$.errorCode') IN ('PROCESS_INTERRUPTED','RECOVERY_RESUME_FAILED')
          )
        ORDER BY m.sequence ASC LIMIT 1`,
    ).get(windowId, this.roleId, through) as { task_id: string } | undefined;
    return row?.task_id ?? null;
  }

  /**
   * 因角色停止而暂停、等待恢复后继续的任务链及其窗口（RA-R02）。
   * 恢复时据此把原任务改回 active 并排队续行，不重新创建任务。
   */
  listStoppedTaskContinuations(
    endReason: string,
  ): Array<{ taskId: string; windowId: string }> {
    const rows = this.db
      .prepare(
        `SELECT t.task_id AS task_id, e.window_id AS window_id
           FROM tasks t
           JOIN execution_tasks et ON et.task_id = t.task_id
           JOIN executions e ON e.execution_id = et.execution_id
          WHERE t.role_id = ? AND t.status = 'paused' AND t.end_reason = ?
            AND e.status = 'paused' AND e.window_id IS NOT NULL
          ORDER BY t.created_at ASC, e.created_at DESC, e.rowid DESC`,
      )
      .all(this.roleId, endReason) as Array<{
      task_id: string;
      window_id: string;
    }>;
    const seen = new Set<string>();
    const result: Array<{ taskId: string; windowId: string }> = [];
    for (const row of rows) {
      if (seen.has(row.task_id)) continue;
      seen.add(row.task_id);
      result.push({ taskId: row.task_id, windowId: row.window_id });
    }
    return result;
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
    return this.db
      .prepare(
        `UPDATE story_continue_intents
            SET status = 'superseded', error_code = 'NEW_MESSAGE', updated_at = ?
          WHERE role_id = ? AND window_id = ? AND status = 'pending'`,
      )
      .run(now, this.roleId, windowId).changes;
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

  /**
   * 同窗口等待用户回应的暂停任务（DL-158）。
   *
   * 模型暂停（内容待澄清）或熔断暂停的任务保留 `continuable = 1`；
   * 用户在该窗口发新消息时自动接回同一任务，不另开新任务链。
   */
  findResumablePausedTask(
    windowId: string,
    first?: { channel: MessageChannel; sequence: number; request_id: string | null },
  ): string | null {
    // 维护窗口、停用资源与实际领取均按最早一条待处理消息核对。显式答复不回退到其他等待。
    const head = first ?? this.db.prepare(`SELECT m.channel, m.sequence, r.request_id
      FROM messages m LEFT JOIN task_reply_requests r ON r.reply_message_id=m.message_id AND r.status='settled'
      WHERE m.window_id=? AND m.sender='user' AND m.deleted_at IS NULL AND m.status<>'transfer_interrupted'
        AND m.claimed_by_execution_id IS NULL AND m.processed_by_execution_id IS NULL
      ORDER BY m.sequence LIMIT 1`).get(windowId) as typeof first;
    if (!head) return null;
    if (head.request_id !== null) {
      return new TaskReplyRequests(this.db, this.roleId).resumableTaskForWindow(windowId, head.sequence, head.request_id);
    }
    const { channel } = head;
    const row = this.db
      .prepare(
        `SELECT t.task_id AS task_id
           FROM tasks t
           JOIN execution_tasks et ON et.task_id = t.task_id
           JOIN executions e ON e.execution_id = et.execution_id
           LEFT JOIN messages trigger ON trigger.message_id = e.trigger_message_id
          WHERE e.window_id = ? AND e.role_id = ?
            AND et.relation IN ('initiates','continues')
            AND NOT EXISTS (SELECT 1 FROM execution_tasks newer JOIN executions x USING(execution_id)
              WHERE newer.task_id=t.task_id AND newer.relation IN ('initiates','continues') AND x.rowid>e.rowid)
            AND COALESCE(trigger.channel, (SELECT reply.channel FROM messages reply
              WHERE reply.execution_id=e.execution_id AND reply.window_id=e.window_id AND reply.sender='assistant'
              ORDER BY reply.sequence DESC LIMIT 1), 'scene') = ?
            AND t.status = 'paused' AND t.origin = 'user' AND t.continuable = 1
            AND t.wait_reason IN ('AWAITING_USER_INPUT', 'CIRCUIT_BREAKER')
          ORDER BY e.created_at DESC, e.rowid DESC
          LIMIT 1`,
      )
      .get(windowId, this.roleId, channel) as { task_id: string } | undefined;
    return row?.task_id ?? null;
  }

  beginExecution(input: {
    windowId: string;
    triggerType?: ExecutionTriggerType;
    now?: string;
  }): BeginExecutionResult | null {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const running = this.getRunningExecution();
      if (running) {
        return null;
      }
      const pending = this.db
        .prepare(
          `SELECT m.message_id, m.window_id, m.content, m.sequence, m.created_at, m.channel, r.request_id
             FROM messages m JOIN windows w ON w.window_id = m.window_id
             LEFT JOIN task_reply_requests r ON r.reply_message_id=m.message_id AND r.status='settled'
            WHERE m.window_id = ? AND w.role_id = ? AND m.sender = 'user'
              AND m.status <> 'transfer_interrupted'
              AND m.deleted_at IS NULL
              AND m.processed_by_execution_id IS NULL
              AND m.claimed_by_execution_id IS NULL
            ORDER BY m.sequence ASC`,
        )
        .all(input.windowId, this.roleId) as Array<{
        message_id: string;
        window_id: string;
        content: string;
        sequence: number;
        created_at: string;
        channel: MessageChannel;
        request_id: string | null;
      }>;
      const first = pending[0];
      if (first === undefined) return null;
      const boundary = pending.findIndex((row) => row.channel !== first.channel || row.request_id !== first.request_id);
      const messages = boundary < 0 ? pending : pending.slice(0, boundary);
      const through = messages.at(-1)!.sequence;
      // 暂停等待用户澄清／熔断的任务优先接回；其次才是中断执行的原任务。
      const pausedTaskId = this.findResumablePausedTask(input.windowId, first);
      const taskId =
        pausedTaskId ?? this.findInterruptedUserTask(input.windowId, through);
      if (pausedTaskId !== null) {
        // 用户回复即是接回信号：与原任务续行同一语义，保留进度与资源延续。
        this.db
          .prepare(
            `UPDATE tasks
                SET status = 'active', end_reason = NULL,
                    wait_reason = NULL, continuable = 0, updated_at = ?
              WHERE task_id = ? AND role_id = ? AND status = 'paused'`,
          )
          .run(now, pausedTaskId, this.roleId);
        // 已经接回原任务：没被本次答复结算的陈旧待回复不再展示（DL-208）。
        new TaskReplyRequests(this.db, this.roleId).closePendingForTask(
          pausedTaskId,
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
            WHERE window_id = ? AND sender = 'user' AND sequence <= ?
              AND status <> 'transfer_interrupted'
              AND deleted_at IS NULL
              AND processed_by_execution_id IS NULL
              AND claimed_by_execution_id IS NULL`,
        )
        .run(executionId, executionId, input.windowId, through);
      return {
        execution: this.getExecution(executionId),
        taskId,
        messages: withAttachmentViews(this.db, this.roleId, messages.map((row) => ({
          messageId: row.message_id,
          windowId: row.window_id,
          channel: row.channel,
          content: row.content,
          sequence: row.sequence,
          createdAt: row.created_at,
        }))),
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
      if (!task || task.status !== "active") {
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
    const rows = this.db
      .prepare(
        `SELECT s.*, e.dialogue_mode AS reply_dialogue_mode FROM message_segments s
           JOIN messages m ON m.message_id = s.message_id
           LEFT JOIN executions e ON e.execution_id = m.execution_id
           JOIN windows w ON w.window_id = m.window_id
          WHERE s.message_id = ? AND w.role_id = ?
            AND m.deleted_at IS NULL
          ORDER BY s.ordinal ASC`,
      )
      .all(messageId, this.roleId) as SegmentRow[];
    return rows.map(mapSegment);
  }

  getSegment(windowId: string, segmentId: string): MessageSegmentRecord & { coversMessage: boolean } {
    const row = this.db
      .prepare(
        `SELECT s.*, m.content AS message_content, e.dialogue_mode AS reply_dialogue_mode FROM message_segments s
           JOIN messages m ON m.message_id = s.message_id
           LEFT JOIN executions e ON e.execution_id = m.execution_id
           JOIN windows w ON w.window_id = s.window_id
          WHERE s.segment_id = ? AND s.window_id = ? AND w.role_id = ?
            AND m.deleted_at IS NULL`,
      )
      .get(segmentId, windowId, this.roleId) as SegmentRow | undefined;
    if (!row) {
      throw new MessageSegmentNotFoundError(windowId, segmentId);
    }
    return { ...mapSegment(row), coversMessage: row.start_offset === 0 && row.text === row.message_content };
  }

  listMessageSegmentsForMessages(
    windowId: string,
    messageIds: readonly string[],
  ): MessageSegmentRecord[] {
    if (messageIds.length === 0) {
      return [];
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT s.*, e.dialogue_mode AS reply_dialogue_mode FROM message_segments s
           JOIN messages m ON m.message_id = s.message_id
           LEFT JOIN executions e ON e.execution_id = m.execution_id
           JOIN windows w ON w.window_id = m.window_id
          WHERE s.window_id = ? AND w.role_id = ?
            AND m.deleted_at IS NULL
            AND s.message_id IN (${placeholders})
          ORDER BY m.sequence ASC, s.ordinal ASC`,
      )
      .all(windowId, this.roleId, ...messageIds) as SegmentRow[];
    return rows.map(mapSegment);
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
    return {
      messageId: row.message_id,
      executionId: row.execution_id,
      text: this.partialText(row.execution_id),
      ...(row.channel === "scene" ? { segments: this.listMessageSegments(row.message_id) } : {}),
      channel: row.channel,
    };
  }

  /** 账本未提交时，用之后实际交付的中断正文继续现场。 */
  getInterruptedSceneBackground(windowId: string, mode: DialogueMode, ledgerUpdatedAt: string | null): SceneBackground | undefined {
    const row = this.db.prepare(
      "SELECT s.background_json, m.status, m.updated_at FROM message_segments s JOIN messages m USING (message_id) " +
      "JOIN windows w ON w.window_id = m.window_id LEFT JOIN executions e ON e.execution_id = m.execution_id " +
      "WHERE w.role_id = ? AND m.window_id = ? AND m.sender = 'assistant' AND m.channel = 'scene' " +
      "AND m.status IN ('completed', 'interrupted') " +
      "AND m.deleted_at IS NULL AND COALESCE(e.dialogue_mode, 'chat') = ? " +
      "ORDER BY m.sequence DESC, s.ordinal DESC LIMIT 1",
    ).get(this.roleId, windowId, mode) as { background_json: string | null; status: string; updated_at: string } | undefined;
    if (row?.status !== "interrupted" || (ledgerUpdatedAt !== null && row.updated_at <= ledgerUpdatedAt)) return undefined;
    return readSceneBackground(row.background_json);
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
    // 先选窗口最后一条用户消息，再检查领取状态。发了新话、已答或正在重试时旧按钮自然失效。
    const stored = this.db.prepare(`
      WITH latest AS (
        SELECT m.* FROM messages m JOIN windows w ON w.window_id = m.window_id
         WHERE m.window_id = ? AND w.role_id = ? AND m.sender = 'user'
           AND m.deleted_at IS NULL
         ORDER BY m.sequence DESC LIMIT 1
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
        FROM latest m JOIN executions e ON e.execution_id = m.execution_id
       WHERE e.role_id = ? AND e.window_id = m.window_id AND e.status = 'failed'
         AND (m.processed_by_execution_id IS NULL OR (? AND m.status='receipt_delivered'))
         AND m.claimed_by_execution_id IS NULL
         AND m.status <> 'transfer_interrupted' AND m.submission_id IS NOT NULL
    `).get(windowId, this.roleId, this.roleId, includeDelivered ? 1 : 0) as (Omit<FailedReply, "autoRetryPending"> & { autoRetryPending?: number | null }) | undefined;
    if (!stored) return null;
    const { autoRetryPending, modelErrorReason, ...identity } = stored;
    const row: FailedReply = { ...identity, ...(autoRetryPending ? { autoRetryPending: true } : {}),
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

  wasReplyRetry(executionId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM execution_stream_events
      WHERE execution_id=? AND role_id=? AND event_type='execution_started'
        AND json_type(payload_json, '$.replyRetryOf')='text' LIMIT 1`).get(executionId, this.roleId) !== undefined;
  }

  reopenDeliveredReply(executionId: string, windowId: string): void {
    // 已持久交付的事实仍然可见，明确重试只重新排入原轮用户输入。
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
            AND annotated_at IS NULL`,
      );
      const select = this.db.prepare(
        "SELECT * FROM message_segments WHERE segment_id = ?",
      );
      for (const annotation of input.annotations) {
        const performance = annotation.spriteAssetId
          ? this.activeSprite(annotation.spriteAssetId, annotation.outfitId)?.performance : undefined;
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

  /**
   * DL-206：把内联演出标签按净正文偏移落到尚未标注的句段。
   *
   * 标签位于其关联句段正文之前，作用范围从该净正文偏移起直到下一个标签，
   * 因此句段取最后一个 `offset < endOffset` 的标签；没有前置标签的句段保持
   * 默认立绘回退（不写入差分，也不额外调用独立标注模型）。语音情绪只写入
   * 台词句段。已标注的句段不再改写，便于 partial 与最终提交重复调用。
   */
  private applyInlinePerformance(
    messageId: string,
    windowId: string,
    segments: readonly MessageSegmentRecord[],
    input: readonly InlinePerformanceDirectiveInput[],
    now: string,
    baseOutfitId?: string | null,
  ): MessageSegmentRecord[] {
    if (segments.length === 0 || input.length === 0) {
      return [...segments];
    }
    const takeDirectives = segmentDirectives(input);
    const update = this.db.prepare(
      `UPDATE message_segments
          SET outfit_id = ?, home_asset_id = ?, sprite_asset_id = ?,
              voice_emotion = ?, sprite_motion = ?, annotated_at = ?
        WHERE segment_id = ? AND message_id = ? AND window_id = ?`,
    );
    let directiveIndex = 0;
    let outfitId = baseOutfitId === undefined ? segments[0]!.outfitId : baseOutfitId;
    let homeAssetId = baseOutfitId === undefined ? segments[0]!.homeAssetId : this.homeAssetIdOf(outfitId);
    let sprite: OutfitAssetRecord | null = null;
    let voice: string | null = null;
    const updated = new Map<string, MessageSegmentRecord>();
    for (const segment of segments) {
      for (const directive of takeDirectives(segment.endOffset)) {
        directiveIndex++;
        if (directive.outfit !== undefined && this.outfitIdOf({ outfitId: directive.outfit }) !== null) {
          if (outfitId !== directive.outfit) {
            outfitId = directive.outfit;
            homeAssetId = this.homeAssetIdOf(outfitId);
            sprite = null;
          }
        }
        if (directive.sprite !== undefined) {
          sprite = this.activeSprite(directive.sprite, outfitId);
        }
        if (directive.voice !== undefined) voice = directive.voice;
      }
      if (directiveIndex === 0 && segment.outfitId === outfitId) continue;
      const spriteAssetId = sprite?.assetId ?? null;
      const { voiceEmotion, spriteMotion } = resolveSpritePerformance(sprite?.performance, segment, voice);
      if (outfitId === segment.outfitId && sprite === null && voiceEmotion === null && segment.annotatedAt === null) continue;
      const annotatedAt = directiveIndex > 0 ? segment.annotatedAt ?? now : null;
      update.run(outfitId, homeAssetId, spriteAssetId, voiceEmotion, spriteMotion, annotatedAt, segment.segmentId, messageId, windowId);
      updated.set(segment.segmentId, {
        ...segment, outfitId, homeAssetId, spriteAssetId, voiceEmotion, annotatedAt,
        ...(spriteMotion || segment.spriteMotion ? { spriteMotion } : {}),
      });
    }
    return segments.map((segment) => updated.get(segment.segmentId) ?? segment);
  }

  private insertMessageSegments(
    messageId: string,
    windowId: string,
    content: string,
    outfitId: string | null,
    now: string,
    {
      mode = "chat",
      streaming = false,
      preserveOutfit = false,
      breakOffsets = [],
      sceneBackgrounds = [],
    }: {
      mode?: DialogueMode;
      streaming?: boolean;
      preserveOutfit?: boolean;
      breakOffsets?: readonly number[];
      sceneBackgrounds?: readonly SceneBackgroundPoint[];
    } = {},
  ): MessageSegmentRecord[] {
    const message = this.db.prepare(
      "SELECT m.channel, r.display_name FROM messages m JOIN windows w USING(window_id) JOIN roles r ON r.role_id=w.role_id WHERE m.message_id=?",
    ).get(messageId) as { channel: MessageChannel; display_name: string } | undefined;
    if (message?.channel === "phone") return [];
    const boundaries = [...breakOffsets, ...sceneBackgrounds.map(point => point.offset)];
    const drafts = streaming
      ? settledMessageSegments(content, mode, boundaries, message?.display_name)
      : segmentMessage(content, mode, boundaries, message?.display_name);
    if (streaming && drafts.length === 0) {
      return [];
    }
    const existing = this.listMessageSegments(messageId);
    const homeAssetId = this.homeAssetIdOf(outfitId);
    let retained = 0;
    while (retained < existing.length && sameSegment(existing[retained]!, drafts[retained])) {
      retained += 1;
    }
    if (streaming && retained !== existing.length) {
      return [];
    }
    if (!streaming && existing.length > 0) {
      // 恢复后若正式正文改变，只替换发生变化的后缀，保留一致句段的 ID。
      if (retained < existing.length) {
        this.db.prepare("DELETE FROM message_segments WHERE message_id = ? AND ordinal >= ?")
          .run(messageId, retained);
      }
      if (!preserveOutfit) this.db.prepare(
        `UPDATE message_segments
            SET outfit_id = ?, home_asset_id = ?,
                sprite_asset_id = CASE
                  WHEN sprite_asset_id IS NULL THEN NULL
                  WHEN EXISTS (
                    SELECT 1 FROM outfit_assets a
                     WHERE a.asset_id = message_segments.sprite_asset_id
                       AND a.outfit_id = ?
                       AND a.role_id = ?
                       AND a.usage = 'sprite'
                       AND a.deleted_at IS NULL
                  ) THEN sprite_asset_id
                  ELSE NULL
                END
          WHERE message_id = ?`,
      ).run(outfitId, homeAssetId, outfitId, this.roleId, messageId);
    }
    const pending = drafts.slice(retained);
    if (streaming && pending.length === 0) {
      return [];
    }
    const insert = this.db.prepare(
      `INSERT INTO message_segments
         (segment_id, message_id, window_id, ordinal, kind, text, start_offset,
          end_offset, outfit_id, sprite_asset_id, home_asset_id, annotated_at,
          created_at, background_json, other_speaker)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?)`,
    );
    const timeline = [...sceneBackgrounds].sort((a, b) => a.offset - b.offset);
    let background = existing[retained - 1]?.background;
    let change = 0;
    for (const draft of pending) {
      while (timeline[change] !== undefined && timeline[change]!.offset <= draft.startOffset) {
        background = timeline[change]!.background;
        change += 1;
      }
      insert.run(
        randomUUID(),
        messageId,
        windowId,
        draft.ordinal,
        draft.kind,
        draft.text,
        draft.startOffset,
        draft.endOffset,
        outfitId,
        homeAssetId,
        now,
        background === undefined ? null : JSON.stringify(background),
        draft.otherSpeaker ?? null,
      );
    }
    const segments = this.listMessageSegments(messageId);
    return streaming ? segments.slice(retained) : segments;
  }

  private performanceBoundaries(directives: readonly InlinePerformanceDirectiveInput[] = []) {
    // 两个短句即使会自然合并，也不能跨过中间的换装、表情或语气标记。
    const breakOffsets: number[] = [];
    let inlineSwitch = false;
    for (const directive of directives) {
      const switchOutfit = directive.outfit !== undefined && this.outfitIdOf({ outfitId: directive.outfit }) !== null;
      if (switchOutfit) inlineSwitch = true;
      if (switchOutfit || directive.sprite || directive.voice) breakOffsets.push(directive.offset);
    }
    return { breakOffsets, inlineSwitch };
  }

  /** 句段服饰在回复落库时确定；没有对应服饰时为空，差分仍可后补。 */
  private readCurrentOutfitId(): string | null {
    return this.outfitIdOf(this.readRoleState());
  }

  private outfitIdOf(state: Record<string, unknown>): string | null {
    const outfitId =
      typeof state.outfitId === "string" ? state.outfitId : null;
    if (outfitId === null) {
      return null;
    }
    const row = this.db
      .prepare(
        "SELECT 1 FROM outfits WHERE outfit_id = ? AND role_id = ? AND deleted_at IS NULL",
      )
      .get(outfitId, this.roleId);
    return row === undefined ? null : outfitId;
  }

  /** 校验差分资源确实属于指定服饰；换装后旧服饰的差分不能沿用到新片段。 */
  private activeSprite(assetId: string, outfitId: string | null): OutfitAssetRecord | null {
    if (!outfitId) return null;
    const asset = new AppearanceStore(this.db, this.roleId).getAsset(assetId);
    return asset?.usage === "sprite" && asset.outfitId === outfitId && !asset.deletedAt ? asset : null;
  }

  /** 句段落库时快照服饰当前的主页立绘，之后替换或删除不影响旧回放。 */
  private homeAssetIdOf(outfitId: string | null): string | null {
    if (outfitId === null) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT asset_id FROM outfit_assets
          WHERE outfit_id = ? AND role_id = ? AND usage = 'home'
            AND deleted_at IS NULL
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(outfitId, this.roleId) as { asset_id: string } | undefined;
    return row?.asset_id ?? null;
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
    definitionText: string;
    definitionPayload: Record<string, unknown>;
    state: Record<string, unknown>;
    stateVersion: number;
  } {
    const row = this.db
      .prepare(
        "SELECT builtin_key, display_name, bio_text, definition_text, definition_payload_json, state_json, state_version FROM roles WHERE role_id = ?",
      )
      .get(this.roleId) as
      | {
          builtin_key: string | null;
          display_name: string;
          bio_text: string;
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

  insertAssistantMessage(input: {
    channel?: MessageChannel;
    windowId: string;
    content: string;
    status: "generating" | "completed" | "interrupted";
    executionId: string;
    sequence?: number;
    now?: string;
  }): MessageRecord {
    const now = input.now ?? new Date().toISOString();
    const sequence =
      input.sequence ??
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
            execution_id, channel)
         VALUES (?, ?, 'assistant', ?, 'nowadays', ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        input.windowId,
        input.content,
        input.status,
        sequence,
        now,
        now,
        input.executionId,
        input.channel ?? this.getExecutionChannel(input.executionId),
      );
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
      const segments = this.insertMessageSegments(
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
            summary: Array.from(content).slice(0, 140).join(""),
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

      const segments = this.insertMessageSegments(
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
        const inserted = this.insertMessageSegments(
          messageMeta.messageId,
          input.windowId,
          input.fullText,
          input.inlinePerformance?.outfitId ?? null,
          now,
          {
            mode: this.getExecutionStoryContext(input.executionId).dialogueMode,
            streaming: true,
            breakOffsets: this.performanceBoundaries(input.inlinePerformance?.directives).breakOffsets,
            ...(input.sceneBackgrounds === undefined ? {} : { sceneBackgrounds: input.sceneBackgrounds }),
          },
        );
        const segments = input.inlinePerformance === undefined
          ? inserted
          : this.applyInlinePerformance(
              messageMeta.messageId,
              input.windowId,
              inserted,
              input.inlinePerformance.directives,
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
      const generatingId = this.generatingMessageId(input.executionId);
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
      const observedBatch = round !== null && execution.triggerType !== "autonomous" &&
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
      const { breakOffsets, inlineSwitch } = this.performanceBoundaries(input.inlinePerformance?.directives);
      const insertedSegments = this.insertMessageSegments(
        replyMessage.messageId,
        windowId,
        input.content,
        inlineSwitch && input.inlinePerformance
          ? input.inlinePerformance.outfitId
          : typeof input.statePatch.outfitId === "string" ? this.outfitIdOf(nextState)
            : input.sceneOutfitId ?? this.outfitIdOf(nextState),
        now,
        { mode: this.getExecutionStoryContext(input.executionId).dialogueMode, preserveOutfit: inlineSwitch, breakOffsets,
          ...(input.sceneBackgrounds === undefined ? {} : { sceneBackgrounds: input.sceneBackgrounds }) },
      );
      const segments = input.inlinePerformance === undefined
        ? insertedSegments
        : this.applyInlinePerformance(
            replyMessage.messageId,
            windowId,
            insertedSegments,
            input.inlinePerformance.directives,
            now,
            inlineSwitch ? input.inlinePerformance.outfitId : undefined,
          );
      if (segments.length > 0) {
        this.appendStreamEventInternal({
          windowId,
          executionId: input.executionId,
          type: "message_segments",
          payload: {
            executionId: input.executionId,
            replyMessageId: replyMessage.messageId,
            replySequence: replyMessage.sequence,
            replyCreatedAt: replyMessage.createdAt,
            segments,
          },
          now,
        });
      }
      const hydratedReply = this.getMessage(replyMessage.messageId);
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
      registerMessageEvidence(this.db, {
        roleId: this.roleId,
        messageIds: [
          ...userMessages.map((message) => message.message_id),
          ...(input.content || deliveredAttachments.length > 0 ? [replyMessage.messageId] : []),
        ],
        executionId: input.executionId,
        ...(this.timeZone === undefined ? {} : { timeZone: this.timeZone }),
        now,
      });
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
      if (execution.windowId !== null) {
        const generatingId = this.generatingMessageId(input.executionId);
        if (generatingId !== null && input.partialText.length === 0) {
          this.db.prepare("DELETE FROM message_segments WHERE message_id = ?").run(generatingId);
          this.db
            .prepare("DELETE FROM messages WHERE message_id = ?")
            .run(generatingId);
        } else if (input.partialText.length > 0) {
          if (generatingId !== null) {
            this.db
              .prepare(
                "UPDATE messages SET content = ?, status = 'interrupted', updated_at = ? WHERE message_id = ?",
              )
              .run(input.partialText, now, generatingId);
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
              content: input.partialText,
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
          const { breakOffsets, inlineSwitch } = this.performanceBoundaries(input.inlinePerformance?.directives);
          const sceneBackgrounds = input.sceneBackgrounds ?? this.readPublishedSceneBackgrounds(input.executionId, replyMessage.messageId);
          const insertedSegments = this.insertMessageSegments(
            replyMessage.messageId,
            execution.windowId,
            input.partialText,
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
            : this.applyInlinePerformance(
                replyMessage.messageId,
                execution.windowId,
                insertedSegments,
                input.inlinePerformance.directives,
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
      const failedReply = input.status === "failed" && execution.windowId !== null ? this.getFailedReply(execution.windowId) : null;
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
                  ...(input.autoRetryPending && failedReply?.executionId === input.executionId ? { autoRetryPending: true } : {}),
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

  listStreamEventsAfter(
    windowId: string,
    after: number,
    limit = 200,
  ): ConversationStreamEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM execution_stream_events
          WHERE role_id = ? AND window_id = ? AND stream_event_id > ?
          ORDER BY stream_event_id ASC LIMIT ?`,
      )
      .all(this.roleId, windowId, after, limit) as StreamRow[];
    return rows.map(mapStreamEvent);
  }

  coplaySharesAfter(windowId: string, after: number) {
    return this.db.prepare(`SELECT stream_event_id AS streamEventId,
      json_extract(payload_json, '$.replyMessageId') AS messageId, json_extract(payload_json, '$.summary') AS summary
      FROM execution_stream_events WHERE role_id = ? AND window_id = ? AND stream_event_id > ?
      AND event_type = 'message_completed' AND json_extract(payload_json, '$.coplay') = 1 ORDER BY stream_event_id`)
      .all(this.roleId, windowId, after) as { streamEventId: number; messageId: string; summary: string }[];
  }

  listLatestEvents(
    executionId: string,
    limit = 50,
  ): ConversationStreamEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM execution_stream_events
          WHERE role_id = ? AND execution_id = ?
          ORDER BY stream_event_id DESC LIMIT ?`,
      )
      .all(this.roleId, executionId, limit) as StreamRow[];
    return rows.reverse().map(mapStreamEvent);
  }

  latestEventId(windowId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(stream_event_id), 0) AS latest FROM execution_stream_events WHERE role_id = ? AND window_id = ?",
      )
      .get(this.roleId, windowId) as { latest: number };
    return row.latest;
  }

  validateCursor(windowId: string, after: number): void {
    if (after === 0) {
      return;
    }
    const row = this.db
      .prepare(
        "SELECT stream_event_id FROM execution_stream_events WHERE role_id = ? AND window_id = ? AND stream_event_id = ?",
      )
      .get(this.roleId, windowId, after) as
      | { stream_event_id: number }
      | undefined;
    if (!row) {
      throw new SseCursorInvalidError(after);
    }
  }

  startModelCall(input: {
    executionId: string | null;
    resourceId: string;
    modelName: string;
    protocol: ModelProtocol;
    taskId?: string | null;
    callKind?: ModelCallKind;
    purpose?: "user_chat" | "user_task" | "memory_maintenance" | "autonomous" | "connection_test";
    counted?: boolean;
    now?: string;
  }): string {
    const now = input.now ?? new Date().toISOString();
    const purpose = input.purpose ?? "user_chat";
    const callKind: ModelCallKind = input.callKind ?? "other";
    return this.db.transaction(() => {
      const modelCallId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO model_calls
             (model_call_id, role_id, execution_id, batch_id, task_id, call_kind,
              purpose, resource_id, model_name, protocol, status, error_code,
              started_at, finished_at, usage_json, raw_response_json)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, NULL, NULL, NULL)`,
        )
        .run(
          modelCallId,
          this.roleId,
          input.executionId,
          input.taskId ?? null,
          callKind,
          purpose,
          input.resourceId,
          input.modelName,
          input.protocol,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO call_metering
             (metering_id, role_id, execution_id, task_id, batch_id, call_kind,
              call_id, purpose, counted, created_at)
           VALUES (?, ?, ?, NULL, NULL, 'model', ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          this.roleId,
          input.executionId,
          modelCallId,
          purpose,
          input.counted === true ? 1 : 0,
          now,
        );
      return modelCallId;
    })();
  }

  finishModelCall(input: {
    modelCallId: string;
    status: "succeeded" | "failed";
    errorCode: string | null;
    usage?: ModelUsage | null;
    rawResponse?: unknown;
    continuation?: unknown;
    wireCallIds?: Record<string, string>;
    now?: string;
  }): void {
    const now = input.now ?? new Date().toISOString();
    const raw =
      input.rawResponse === undefined &&
      input.continuation === undefined &&
      input.wireCallIds === undefined
        ? null
        : JSON.stringify({
            ...(input.rawResponse === undefined
              ? {}
              : { rawResponse: input.rawResponse }),
            ...(input.continuation === undefined
              ? {}
              : { continuation: input.continuation }),
            ...(input.wireCallIds === undefined
              ? {}
              : { wireCallIds: input.wireCallIds }),
          });
    this.db
      .prepare(
        `UPDATE model_calls
            SET status = ?, error_code = ?, finished_at = ?, usage_json = ?,
                raw_response_json = ?
          WHERE model_call_id = ? AND role_id = ?`,
      )
      .run(
        input.status,
        input.errorCode,
        now,
        input.usage === undefined || input.usage === null
          ? null
          : JSON.stringify(input.usage),
        raw,
        input.modelCallId,
        this.roleId,
      );
  }

  attachWireCallIds(
    modelCallId: string,
    wireCallIds: Record<string, string>,
  ): void {
    const row = this.db
      .prepare(
        "SELECT raw_response_json FROM model_calls WHERE model_call_id = ? AND role_id = ?",
      )
      .get(modelCallId, this.roleId) as
      | { raw_response_json: string | null }
      | undefined;
    if (!row) {
      return;
    }
    const payload =
      row.raw_response_json === null
        ? {}
        : parseJsonObject(row.raw_response_json);
    this.db
      .prepare(
        "UPDATE model_calls SET raw_response_json = ? WHERE model_call_id = ?",
      )
      .run(
        JSON.stringify({
          ...payload,
          wireCallIds: {
            ...(payload.wireCallIds !== null &&
            typeof payload.wireCallIds === "object" &&
            !Array.isArray(payload.wireCallIds)
              ? (payload.wireCallIds as Record<string, string>)
              : {}),
            ...wireCallIds,
          },
        }),
        modelCallId,
      );
  }

  getInternalToolReceipt(executionId: string, stepKey: string): {
    outcome: ConversationToolOutcome | null;
    counted: boolean;
    dispatchedAt: string;
  } | null {
    const row = this.db.prepare(
      `SELECT payload_json, created_at FROM execution_stream_events
        WHERE role_id = ? AND execution_id = ?
          AND event_type IN ('tool_started', 'tool_result_saved')
          AND json_extract(payload_json, '$.internalStepKey') = ?
        ORDER BY stream_event_id DESC LIMIT 1`,
    ).get(this.roleId, executionId, stepKey) as
      { payload_json: string; created_at: string } | undefined;
    if (row === undefined) return null;
    const payload = parseJsonObject(row.payload_json);
    return {
      outcome: (payload.outcome as ConversationToolOutcome | undefined) ?? null,
      counted: payload.counted === true,
      dispatchedAt: typeof payload.dispatchedAt === "string" ? payload.dispatchedAt : row.created_at,
    };
  }

  saveInternalToolReceipt(input: {
    executionId: string;
    windowId: string | null;
    taskId: string | null;
    stepKey: string;
    toolName: string;
    purpose: "user_chat" | "autonomous";
    counted: boolean;
    outcome?: ConversationToolOutcome;
    now: string;
  }): void {
    // 复用业务事件保存步骤凭据；完成凭据与计量在同一事务中落盘。
    this.db.transaction(() => {
      const previous = this.getInternalToolReceipt(input.executionId, input.stepKey);
      const dispatchedAt = previous?.dispatchedAt ?? input.now;
      this.appendStreamEvent({
        windowId: input.windowId,
        executionId: input.executionId,
        type: input.outcome === undefined ? "tool_started" : "tool_result_saved",
        payload: {
          executionId: input.executionId,
          toolCallId: input.stepKey,
          toolName: input.toolName,
          internalStepKey: input.stepKey,
          taskId: input.taskId,
          purpose: input.purpose,
          counted: input.counted,
          dispatchedAt,
          ...(input.outcome === undefined ? {} : { status: input.outcome.status, outcome: input.outcome }),
        },
        now: input.now,
      });
      if (input.outcome !== undefined && input.purpose === "autonomous") {
        this.recordToolMetering({
          executionId: input.executionId,
          taskId: input.taskId,
          toolCallId: input.stepKey,
          purpose: input.purpose,
          counted: input.counted,
          now: dispatchedAt,
        });
      }
    })();
  }

  private latestInternalToolReceipts(taskId: string | null = null): InternalToolReceiptRow[] {
    return this.db.prepare(
      `SELECT s.execution_id, s.window_id, e.status AS execution_status,
              s.payload_json, s.created_at
         FROM execution_stream_events s JOIN executions e ON e.execution_id = s.execution_id
        WHERE s.role_id = ? AND e.role_id = ?
          AND s.event_type IN ('tool_started', 'tool_result_saved')
          AND json_extract(s.payload_json, '$.internalStepKey') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM execution_stream_events newer
             WHERE newer.role_id = s.role_id AND newer.execution_id = s.execution_id
               AND newer.event_type IN ('tool_started', 'tool_result_saved')
               AND newer.stream_event_id > s.stream_event_id
               AND json_extract(newer.payload_json, '$.internalStepKey') = json_extract(s.payload_json, '$.internalStepKey')
          )
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM execution_tasks et
             WHERE et.execution_id = s.execution_id AND et.task_id = ?
               AND et.relation IN ('initiates', 'continues')
          ))
        ORDER BY s.stream_event_id ASC`,
    ).all(this.roleId, this.roleId, taskId, taskId) as InternalToolReceiptRow[];
  }

  reconcileInterruptedInternalTools(now = new Date().toISOString()): number {
    // 启动协调不依赖再次进入原节点；终态任务也必须保存实际操作的未知事实。
    return this.db.transaction(() => {
      let reconciled = 0;
      for (const row of this.latestInternalToolReceipts()) {
        if (row.execution_status === "paused") continue;
        const payload = parseJsonObject(row.payload_json);
        const primary = this.getPrimaryExecutionTask(row.execution_id);
        const task = primary?.relation === "references" ? null : primary;
        const purpose = payload.purpose === "autonomous" ||
          (payload.purpose === undefined && (payload.counted === true || task?.origin === "autonomous"))
          ? "autonomous" : "user_chat";
        const stepKey = String(payload.internalStepKey);
        const dispatchedAt = typeof payload.dispatchedAt === "string" ? payload.dispatchedAt : row.created_at;
        if (payload.outcome === undefined || payload.outcome === null) {
          this.saveInternalToolReceipt({
            executionId: row.execution_id, windowId: row.window_id,
            taskId: task?.taskId ?? null, stepKey, toolName: String(payload.toolName),
            purpose, counted: payload.counted === true, now,
            outcome: {
              status: "unknown", diagnosticCode: "PROCESS_INTERRUPTED",
              adaptedResult: { error: { code: "PROCESS_INTERRUPTED", message: "内部操作已进入执行但结果未保存，请先核查实际记录。" } },
            },
          });
          reconciled++;
        } else if (purpose === "autonomous") {
          // 完成凭据已有时仍允许幂等补账，绝不再消耗点数。
          this.recordToolMetering({
            executionId: row.execution_id, taskId: task?.taskId ?? null,
            toolCallId: stepKey, purpose, counted: payload.counted === true, now: dispatchedAt,
          });
        }
      }
      return reconciled;
    })();
  }

  listTaskInternalToolFacts(taskId: string): Array<{
    stepKey: string; toolName: string; dispatchedAt: string;
    executionId: string; executionStatus: string; outcome: ConversationToolOutcome;
  }> {
    return this.latestInternalToolReceipts(taskId).flatMap((row) => {
      const payload = parseJsonObject(row.payload_json);
      if (payload.outcome === undefined || payload.outcome === null) return [];
      return [{
        stepKey: String(payload.internalStepKey), toolName: String(payload.toolName),
        dispatchedAt: typeof payload.dispatchedAt === "string" ? payload.dispatchedAt : row.created_at,
        executionId: row.execution_id, executionStatus: row.execution_status,
        outcome: payload.outcome as ConversationToolOutcome,
      }];
    });
  }

  recordToolMetering(input: {
    executionId: string;
    taskId: string | null;
    toolCallId: string;
    purpose?: "user_chat" | "user_task" | "memory_maintenance" | "autonomous" | "connection_test";
    counted?: boolean;
    now?: string;
  }): void {
    if (this.db.prepare(
      "SELECT 1 FROM call_metering WHERE role_id = ? AND call_kind = 'tool' AND call_id = ?",
    ).get(this.roleId, input.toolCallId)) return;
    const reservation = this.db.prepare(
      `SELECT updated_at FROM autonomy_tool_reservations
        WHERE role_id = ? AND tool_call_id = ? AND status = 'committed'`,
    ).get(this.roleId, input.toolCallId) as { updated_at: string } | undefined;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO call_metering
           (metering_id, role_id, execution_id, task_id, batch_id, call_kind,
            call_id, purpose, counted, created_at)
         VALUES (?, ?, ?, ?, NULL, 'tool', ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        this.roleId,
        input.executionId,
        input.taskId,
        input.toolCallId,
        input.purpose ?? "user_chat",
        input.counted === true ? 1 : 0,
        reservation?.updated_at ?? input.now ?? new Date().toISOString(),
      );
  }

  recoverInterruptedExecutions(
    now = new Date().toISOString(),
    excludedExecutionIds: readonly string[] = [],
  ): RecoveredExecution[] {
    const excluded = excludedExecutionIds.filter(
      (executionId) => executionId.length > 0,
    );
    const placeholders = excluded.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM executions
          WHERE role_id = ? AND status = 'running'
            ${excluded.length === 0 ? "" : `AND execution_id NOT IN (${placeholders})`}
          ORDER BY created_at ASC`,
      )
      .all(this.roleId, ...excluded) as ExecutionRow[];
    const recovered: RecoveredExecution[] = [];
    for (const row of rows) {
      const text = this.partialText(row.execution_id);
      this.interruptExecution({
        executionId: row.execution_id,
        partialText: text,
        status: "failed",
        reason: "PROCESS_INTERRUPTED",
        errorCode: "PROCESS_INTERRUPTED",
        now,
      });
      this.db
        .prepare(
          "UPDATE model_calls SET status = 'failed', error_code = 'PROCESS_INTERRUPTED', finished_at = ? WHERE execution_id = ? AND status = 'running'",
        )
        .run(now, row.execution_id);
      const task = this.db
        .prepare(
          `SELECT et.task_id, t.status, t.origin
             FROM execution_tasks et JOIN tasks t ON t.task_id = et.task_id
            WHERE et.execution_id = ? AND t.role_id = ?
            ORDER BY CASE WHEN t.origin = 'autonomous' AND t.status = 'active'
                          THEN 0 ELSE 1 END,
                     et.created_at ASC
            LIMIT 1`,
        )
        .get(row.execution_id, this.roleId) as
        | { task_id: string; status: string; origin: string }
        | undefined;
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
    const rows = this.db
      .prepare(
        `SELECT et.task_id, t.origin, e.window_id
           FROM execution_tasks et
           JOIN executions e ON e.execution_id = et.execution_id
           JOIN tasks t ON t.task_id = et.task_id
          WHERE t.role_id = ? AND t.status = 'active'
            AND e.status = 'superseded' AND e.window_id IS NOT NULL
            AND et.relation IN ('initiates', 'continues')
            AND NOT EXISTS (
              SELECT 1 FROM execution_tasks newer JOIN executions x USING (execution_id)
               WHERE newer.task_id = et.task_id AND newer.relation IN ('initiates', 'continues')
                 AND x.rowid > e.rowid
            )
            AND (
              t.origin = 'autonomous' OR EXISTS (
                SELECT 1 FROM tool_calls tc WHERE tc.task_id = et.task_id
              )
            )
          ORDER BY e.created_at DESC, e.rowid DESC`,
      )
      .all(this.roleId) as Array<{
      task_id: string;
      origin: TaskOrigin;
      window_id: string;
    }>;
    const seen = new Set<string>();
    const continuations: RecoverableTaskContinuation[] = [];
    for (const row of rows) {
      if (seen.has(row.task_id)) {
        continue;
      }
      seen.add(row.task_id);
      continuations.push({
        taskId: row.task_id,
        windowId: row.window_id,
        origin: row.origin,
      });
    }
    return continuations;
  }

  /** 启动收尾：已完成或已中断执行遗留的在途调用归为进程中断。 */
  failOrphanedModelCalls(now = new Date().toISOString()): number {
    return this.db
      .prepare(
        `UPDATE model_calls
            SET status = 'failed', error_code = 'PROCESS_INTERRUPTED',
                finished_at = ?
          WHERE role_id = ? AND status = 'running'
            AND (execution_id IS NOT NULL OR (batch_id IS NULL AND purpose IN ('autonomous', 'user_chat') AND call_kind = 'other'))`,
      )
      .run(now, this.roleId).changes;
  }

  failRunningModelCalls(
    executionId: string,
    now = new Date().toISOString(),
    errorCode = "PROCESS_INTERRUPTED",
  ): number {
    return this.db.transaction(() => {
      const result = this.db.prepare(
        `UPDATE model_calls
            SET status = 'failed', error_code = ?, finished_at = ?
          WHERE execution_id = ? AND role_id = ? AND status = 'running'`,
      ).run(errorCode, now, executionId, this.roleId);
      if (result.changes > 0) {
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
            const segments = this.insertMessageSegments(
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
      return result.changes;
    })();
  }

  listClaimedMessages(executionId: string): ClaimedMessage[] {
    const rows = this.db
      .prepare(
        `SELECT m.message_id, m.window_id, m.content, m.sequence, m.created_at, m.channel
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
    }>;
    return withAttachmentViews(this.db, this.roleId, rows.map((row) => ({
      messageId: row.message_id,
      windowId: row.window_id,
      channel: row.channel,
      content: row.content,
      sequence: row.sequence,
      createdAt: row.created_at,
    })));
  }

  /** 附加模型调用按任务来源计量：自主任务扣点，其余走用户对话。 */
  getExecutionPurpose(executionId: string): "user_chat" | "autonomous" {
    const row = this.db
      .prepare(
        `SELECT e.trigger_type, t.origin
           FROM executions e
           LEFT JOIN execution_tasks et ON et.execution_id = e.execution_id
             AND et.relation IN ('initiates', 'continues')
           LEFT JOIN tasks t ON t.task_id = et.task_id AND t.role_id = e.role_id
          WHERE e.execution_id = ? AND e.role_id = ?
          ORDER BY CASE et.relation
                     WHEN 'initiates' THEN 0
                     WHEN 'continues' THEN 1
                     ELSE 2
                   END ASC,
                   et.created_at ASC
          LIMIT 1`,
      )
      .get(executionId, this.roleId) as
      | { trigger_type: string; origin: string | null }
      | undefined;
    if (row === undefined) {
      return "user_chat";
    }
    return row.origin === "autonomous" ||
      (row.origin === null && row.trigger_type === "autonomous")
      ? "autonomous"
      : "user_chat";
  }

  getPrimaryExecutionTask(executionId: string): PrimaryExecutionTask | null {
    const row = this.db
      .prepare(
        `SELECT et.task_id, et.relation, t.status, t.origin
           FROM execution_tasks et JOIN tasks t ON t.task_id = et.task_id
          WHERE et.execution_id = ? AND t.role_id = ?
          ORDER BY CASE et.relation
                     WHEN 'initiates' THEN 0
                     WHEN 'continues' THEN 1
                     ELSE 2
                   END ASC,
                   et.created_at ASC
          LIMIT 1`,
      )
      .get(executionId, this.roleId) as
      | {
          task_id: string;
          relation: "initiates" | "continues" | "references";
          status: string;
          origin: TaskOrigin;
        }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      taskId: row.task_id,
      relation: row.relation,
      status: row.status,
      origin: row.origin,
    };
  }

  listCommittedExecutionGaps(): CommittedExecutionGap[] {
    const rows = this.db
      .prepare(
        `SELECT e.execution_id, et.task_id, e.window_id, e.task_decision_json,
                (SELECT m.content FROM messages m
                  WHERE m.execution_id = e.execution_id
                    AND m.sender = 'assistant' AND m.status = 'completed'
                    AND m.deleted_at IS NULL
                  ORDER BY m.sequence DESC LIMIT 1) AS reply_content,
                (SELECT m.message_id FROM messages m
                  WHERE m.execution_id = e.execution_id
                    AND m.sender = 'assistant' AND m.status = 'completed'
                    AND m.deleted_at IS NULL
                  ORDER BY m.sequence DESC LIMIT 1) AS reply_message_id
           FROM executions e
           JOIN execution_tasks et ON et.execution_id = e.execution_id
             AND et.relation IN ('initiates', 'continues')
           JOIN tasks t ON t.task_id = et.task_id AND t.role_id = e.role_id
          WHERE e.role_id = ? AND e.status = 'completed'
            AND e.state_version_committed IS NOT NULL AND t.status = 'active'
            AND EXISTS (
              SELECT 1 FROM messages m
               WHERE m.execution_id = e.execution_id
                 AND m.sender = 'assistant' AND m.status = 'completed'
                 AND m.deleted_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM execution_tasks et_later
                JOIN executions e_later ON e_later.execution_id = et_later.execution_id
               WHERE et_later.task_id = et.task_id
                 AND et_later.relation IN ('initiates', 'continues')
                 AND e_later.role_id = e.role_id
                 AND e_later.rowid > e.rowid
            )
          ORDER BY e.updated_at ASC, e.rowid ASC`,
      )
      .all(this.roleId) as Array<{
      execution_id: string;
      task_id: string;
      window_id: string | null;
      task_decision_json: string | null;
      reply_content: string;
      reply_message_id: string | null;
    }>;
    return rows.map((row) => ({
      executionId: row.execution_id,
      taskId: row.task_id,
      windowId: row.window_id,
      replyContent: row.reply_content,
      replyMessageId: row.reply_message_id,
      taskDecision: parseTaskDecision(row.task_decision_json, row.task_id),
    }));
  }

  hasInterruptedOutput(executionId: string): boolean {
    return this.db.prepare(
      `SELECT 1 FROM execution_stream_events
       WHERE role_id = ? AND execution_id = ? AND event_type = 'message_interrupted' LIMIT 1`,
    ).get(this.roleId, executionId) !== undefined;
  }

  partialText(executionId: string): string {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM execution_stream_events
          WHERE role_id = ? AND execution_id = ? AND event_type = 'message_delta'
            AND stream_event_id > COALESCE((
              SELECT MAX(stream_event_id) FROM execution_stream_events
               WHERE role_id = ? AND execution_id = ? AND event_type = 'message_interrupted'
            ), 0)
          ORDER BY stream_event_id ASC`,
      )
      .all(this.roleId, executionId, this.roleId, executionId) as Array<{ payload_json: string }>;
    return rows
      .map((row) => {
        const payload = parseJsonObject(row.payload_json);
        return typeof payload.delta === "string" ? payload.delta : "";
      })
      .join("");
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

function mapStreamEvent(row: StreamRow): ConversationStreamEvent {
  return {
    streamEventId: row.stream_event_id,
    roleId: row.role_id,
    windowId: row.window_id,
    executionId: row.execution_id,
    type: row.event_type,
    payload: parseJsonObject(row.payload_json),
    createdAt: row.created_at,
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

function sameSegment(
  segment: MessageSegmentRecord,
  draft: MessageSegmentDraft | undefined,
): boolean {
  return draft !== undefined &&
    segment.kind === draft.kind &&
    segment.otherSpeaker === draft.otherSpeaker &&
    segment.text === draft.text &&
    segment.startOffset === draft.startOffset &&
    segment.endOffset === draft.endOffset;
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

function readSceneBackground(json: string | null | undefined): SceneBackground | undefined {
  if (json == null) return undefined;
  return sceneBackgroundSchema.safeParse(JSON.parse(json)).data;
}

function mapSegment(row: SegmentRow): MessageSegmentRecord {
  const background = readSceneBackground(row.background_json);
  return {
    ...(background === undefined ? {} : { background }),
    segmentId: row.segment_id,
    messageId: row.message_id,
    windowId: row.window_id,
    ordinal: row.ordinal,
    kind: row.kind,
    ...(row.reply_dialogue_mode ? { dialogueMode: row.reply_dialogue_mode } : {}),
    ...(row.other_speaker && { otherSpeaker: row.other_speaker }),
    text: row.text,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    outfitId: row.outfit_id,
    spriteAssetId: row.sprite_asset_id,
    ...(row.sprite_motion && { spriteMotion: row.sprite_motion }),
    homeAssetId: row.home_asset_id,
    voiceEmotion: row.voice_emotion,
    annotatedAt: row.annotated_at,
    createdAt: row.created_at,
  };
}

function parseTaskDecision(
  value: string | null,
  expectedTaskId: string,
): CommitConversationTaskDecision | null {
  if (value === null) {
    return null;
  }
  // 仅旧版的 SQL NULL 表示无决定。未知格式和错误归属留给核查，不能推断成功。
  const invalid: CommitConversationTaskDecision = {
    taskId: expectedTaskId,
    action: { kind: "pause", reason: "TASK_DECISION_INVALID", waitReason: "TASK_DECISION_INVALID" },
  };
  const parsed = parseJsonObject(value);
  const taskId = parsed.taskId;
  const action = parsed.action;
  if (
    taskId !== expectedTaskId ||
    action === null ||
    typeof action !== "object" ||
    Array.isArray(action)
  ) {
    return invalid;
  }
  const record = action as Record<string, unknown>;
  if (record.kind === "continue" && typeof record.reason === "string") {
    return { taskId, action: { kind: "continue", reason: record.reason } };
  }
  if (record.kind === "pause" && typeof record.reason === "string") {
    return { taskId, action: { kind: "pause", reason: record.reason,
      ...(typeof record.waitReason === "string" && { waitReason: record.waitReason }) } };
  }
  if (
    record.kind === "finish" &&
    (record.status === "completed" || record.status === "failed") &&
    typeof record.endReason === "string"
  ) {
    return {
      taskId,
      action: {
        kind: "finish",
        status: record.status,
        endReason: record.endReason,
      },
    };
  }
  return invalid;
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonValue(value: string | null): unknown {
  if (value === null) {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/** 给已读取的消息补上附件摘要与普通引用；没有附件/引用的旧消息保持原对象形状。 */
function withAttachmentViews<T extends { messageId: string }>(
  db: Database.Database,
  roleId: string,
  messages: T[],
): T[] {
  if (messages.length === 0) {
    return messages;
  }
  const messageIds = messages.map((message) => message.messageId);
  const groupedAttachments = new MessageAttachmentStore(db, roleId).listViewsForMessages(messageIds);
  const groupedReferences = new MessageReferenceStore(db, roleId).listViewsForMessages(messageIds);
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
