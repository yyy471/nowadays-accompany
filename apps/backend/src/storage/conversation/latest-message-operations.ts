import { StoryChoiceStore } from "./story-choice-store.js";
import { AutonomyScheduleStore } from "./autonomy-schedule-store.js";
import { ConcernSignalStore } from "../memory/concern-signal-store.js";
import { replaceRevisedEvidence } from "../memory/evidence.js";
import { isMobileExecution } from "../role/mobile-history.js";
import type Database from "better-sqlite3";
import type { TurnMutationOperation } from "../../domain/conversation.js";
import { AppError, WindowNotFoundError } from "../../domain/errors.js";
import { publicRoomSceneText } from "../../domain/player-input.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../domain/mobile.js";
import { SceneLedgerStore } from "./scene-ledger-store.js";
import { SceneFieldStore } from "./scene-field-store.js";

/**
 * DL-204：直接对话最后一轮的消息文字操作。
 *
 * 本模块只负责业务库内的事务性校验与落库，不启动执行、不调用模型，
 * 也不处理过场图、摘要、延迟批次或语音等外部清理（交由后续 API/服务层）。
 *
 * 轮次以「处理该轮用户消息的执行」为身份：
 * - 用户消息归属于 `processed_by_execution_id`（尚未处理时回退领取执行）；
 * - 助手消息归属于 `execution_id`；
 * - 一轮内因连续发送被同一执行合并的多条用户消息共享同一执行，可分别编辑/删除；
 * - 故事自动续写是真实存在的无用户消息执行（`story_continue_intents` 领取），
 *   其助手消息同样构成最新轮，不伪造用户消息。
 *
 * 最新轮从窗口内 `sequence` 最大的消息定位，且不排除 `deleted_at`：
 * 末轮删光后仍停留在该执行，不回退授权上一轮。任何写入都在事务内重验，
 * 避免旧页面越过已接受的新一轮。
 */

const INTERNAL_WINDOW_SOURCE = "nowadays-autonomy";

/**
 * 消息状态中的重新生成标记；`messages.status` 无 CHECK 约束，可承载这些临时态。
 * 标记落在被重新生成的原 AI 回复上：
 * - `regenerating`：原回复原本可见，执行开始时收起，失败恢复；
 * - `regenerating_deleted`：原回复已被用户删除，执行开始时保持隐藏，失败也不复活。
 * 用户消息保持原状态，重新生成沿用其正文，不伪造、不新增气泡。
 */
const REGENERATE_REPLY_STATUS = "regenerating";
const REGENERATE_REPLY_DELETED_STATUS = "regenerating_deleted";
/** 重新生成失败时被丢弃的新半句；作为 tombstone 保留 sequence，但不参与最新轮定位。 */
const REGENERATE_DISCARDED_STATUS = "regenerate_discarded";

/** 稳定的错误码；API 下一批据此映射 HTTP 响应与前端提示。 */
export const LATEST_MESSAGE_ERROR_CODES = {
  NOT_FOUND: "LATEST_MESSAGE_NOT_FOUND",
  WINDOW_MISMATCH: "LATEST_MESSAGE_WINDOW_MISMATCH",
  WINDOW_NOT_DIRECT: "LATEST_MESSAGE_WINDOW_NOT_DIRECT",
  EARLIER_ROUND: "LATEST_MESSAGE_EARLIER_ROUND",
  ROUND_IN_PROGRESS: "LATEST_MESSAGE_ROUND_IN_PROGRESS",
  MESSAGE_DELETED: "LATEST_MESSAGE_DELETED",
  NOT_USER_MESSAGE: "LATEST_MESSAGE_NOT_USER",
  CONTENT_REQUIRED: "LATEST_MESSAGE_CONTENT_REQUIRED",
  REGENERATE_UNSUPPORTED: "LATEST_MESSAGE_REGENERATE_UNSUPPORTED",
  REGENERATE_NO_USER_MESSAGE: "LATEST_MESSAGE_REGENERATE_NO_USER",
} as const;

export type LatestMessageErrorCode =
  (typeof LATEST_MESSAGE_ERROR_CODES)[keyof typeof LATEST_MESSAGE_ERROR_CODES];

/** 目标消息在窗口轮次中的可写状态。 */
export type LatestRoundWriteState = "writable" | "earlier" | "in_progress";

export interface LatestMessageView {
  messageId: string;
  windowId: string;
  sender: "user" | "assistant";
  content: string;
  status: string;
  sequence: number;
  submissionId: string | null;
  submissionHash: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 目标消息及其所在轮次。供 API 判断按钮显隐并读取最终正文。 */
export interface LatestRoundResolution {
  roleId: string;
  windowId: string;
  target: LatestMessageView;
  /** 目标消息所属执行；尚未被执行领取的新用户消息为空。 */
  targetExecutionId: string | null;
  /** 窗口最新消息所属执行；末尾是未领取用户消息时为空。 */
  latestExecutionId: string | null;
  latestMessageId: string;
  isLatestRound: boolean;
  state: LatestRoundWriteState;
  /** 目标轮的全部消息（按 sequence 升序，含已软删除的 tombstone）。 */
  roundMessages: LatestMessageView[];
}

/** 窗口当前最新轮；无消息时为空。 */
export interface WindowLatestRound {
  roleId: string;
  windowId: string;
  executionId: string | null;
  latestMessageId: string;
  state: LatestRoundWriteState;
  /** 含 tombstone，调用方按 `deletedAt` 过滤展示。 */
  messages: LatestMessageView[];
}

/**
 * 一次真实落库的轮次变更信号（DL-204）。
 *
 * 只在事务内确实改写了消息状态时回调，供服务层在同一事务追加
 * `turn_mutated` 流事件；`executionId` 为变更前的真实轮次执行，为空时调用方跳过事件。
 */
export interface TurnMutationSignal {
  messageId: string;
  operation: TurnMutationOperation;
  executionId: string | null;
  sequence: number;
}

export interface EditLatestUserMessageInput {
  messageId: string;
  content: string;
  /** 可选的目标窗口；用于拒绝跨窗口的陈旧操作。 */
  windowId?: string;
  now?: string;
  /** 正文真实变化后在事务内回调，回调抛错会整体回滚。 */
  onMutated?: (signal: TurnMutationSignal) => void;
}

export interface EditLatestUserMessageResult {
  message: LatestMessageView;
  previousContent: string;
  round: LatestRoundResolution;
}

export interface SoftDeleteLatestMessageInput {
  messageId: string;
  /** 可选的目标窗口；用于拒绝跨窗口的陈旧操作。 */
  windowId?: string;
  now?: string;
  /** 真实写入软删除后在事务内回调；幂等重复删除不回调。 */
  onMutated?: (signal: TurnMutationSignal) => void;
}

export interface SoftDeleteLatestMessageResult {
  message: LatestMessageView;
  alreadyDeleted: boolean;
  round: LatestRoundResolution;
}

export interface PrepareRegenerateInput {
  messageId: string;
  /** 可选的目标窗口；用于拒绝跨窗口的陈旧操作。 */
  windowId?: string;
  now?: string;
  /** 标记原回复进入重新生成后在事务内回调，供追加 `turn_mutated`。 */
  onMutated?: (signal: TurnMutationSignal) => void;
}

/** 一次待执行的重新生成：原执行与被重新生成的原回复。 */
export interface PendingRegeneration {
  windowId: string;
  /** 被重新生成的原执行；新执行仍沿用它的用户消息。 */
  previousExecutionId: string;
  /** 承载标记的原 AI 回复。 */
  replyMessageId: string;
  /** 触发前原回复是否已被用户删除；影响失败时是否恢复。 */
  alreadyDeleted: boolean;
  userMessageIds: string[];
}

export interface PrepareRegenerateResult extends PendingRegeneration {
  roleId: string;
  round: LatestRoundResolution;
}

/**
 * 启动恢复／手动恢复活动时对重新生成中间态的校正选项（DL-204）。
 *
 * `windowId` 限定只校正同一窗口，防止跨窗口误结算；`settlePaused` 允许在
 * 宿主重启或角色恢复时把因停止而暂停的替换执行按失败结算，避免窗口永远
 * 停留在「处理中」。正常调度中调用时保持为 false，让在途执行自行结算。
 */
export interface ReconcileRegenerationsInput {
  windowId?: string;
  settlePaused?: boolean;
  now?: string;
}

interface MessageRow {
  channel: "scene" | "phone";
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  content: string;
  status: string;
  sequence: number;
  submission_id: string | null;
  submission_hash: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  execution_id: string | null;
  claimed_by_execution_id: string | null;
  processed_by_execution_id: string | null;
}

interface TargetRow extends MessageRow {
  role_id: string;
  window_source: string;
}

interface WindowRow {
  role_id: string;
  source: string;
}

interface ExecutionStatusRow {
  status: string;
}

interface RegenerateExecutionRow {
  trigger_type: string;
  status: string;
  story_intent_id: string | null;
}

const MESSAGE_COLUMNS = `m.message_id, m.window_id, m.sender, m.content, m.channel, m.status,
  m.sequence, m.submission_id, m.submission_hash, m.created_at, m.updated_at,
  m.deleted_at, m.execution_id, m.claimed_by_execution_id, m.processed_by_execution_id`;

/** 用户消息按处理执行归属，未处理时回退到实际领取执行；助手消息按自身执行归属。 */
function ownerExecutionId(row: MessageRow): string | null {
  if (row.sender === "user") {
    // 手机重试和中断恢复入队后仍保留上次执行。新执行领取前按待处理原文保护，不能在桌面改写。
    return (
      row.processed_by_execution_id ??
      row.claimed_by_execution_id ??
      (row.submission_id?.startsWith(MOBILE_SUBMISSION_PREFIX) ? null : row.execution_id)
    );
  }
  return row.execution_id;
}

function toView(row: MessageRow): LatestMessageView {
  return {
    messageId: row.message_id,
    windowId: row.window_id,
    sender: row.sender,
    content: row.content,
    status: row.status,
    sequence: row.sequence,
    submissionId: row.submission_id,
    submissionHash: row.submission_hash,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function failure(
  status: number,
  code: LatestMessageErrorCode,
  message: string,
  details: Record<string, unknown>,
): AppError {
  return new AppError(status, code, message, details);
}

export class LatestMessageOperations {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
    private readonly timeZone?:string,
  ) {}

  /**
   * 按消息编号解析同角色、同直接对话窗口内的最后一轮。
   *
   * 读取只包含目标窗口的现有行，不跨窗口推断，也不改写任何状态。
   */
  resolveLatestRound(
    messageId: string,
    expectedWindowId?: string,
  ): LatestRoundResolution {
    const target = this.requireDirectTarget(messageId, expectedWindowId);
    return this.resolveTarget(target);
  }

  /** 清理旧证据前和写入时，均按原消息的频道核对公开正文。 */
  resolveUserEdit(messageId: string, windowId: string | undefined, text: string) {
    const target = this.requireDirectTarget(messageId, windowId);
    const content = target.channel === "scene" ? publicRoomSceneText(text) : text;
    if (!content.trim()) {
      throw failure(400, LATEST_MESSAGE_ERROR_CODES.CONTENT_REQUIRED, "编辑后的用户消息不能为空", { messageId });
    }
    return { target, content, round: this.resolveTarget(target) };
  }

  /** 读取窗口当前最新轮；供 API 在打开对话时判断最后一轮操作入口。 */
  latestRoundForWindow(windowId: string): WindowLatestRound | null {
    const window = this.db
      .prepare("SELECT role_id, source FROM windows WHERE window_id = ? AND role_id = ?")
      .get(windowId, this.roleId) as WindowRow | undefined;
    if (window === undefined) {
      throw new WindowNotFoundError(windowId);
    }
    if (window.source === INTERNAL_WINDOW_SOURCE) {
      throw failure(
        409,
        LATEST_MESSAGE_ERROR_CODES.WINDOW_NOT_DIRECT,
        "内部活动窗口不提供直接对话消息操作",
        { windowId, roleId: this.roleId },
      );
    }
    const latest = this.latestMessageOfWindow(windowId);
    if (latest === null) {
      return null;
    }
    return this.summaryOfWindow(windowId, latest);
  }

  /**
   * 编辑本轮单条用户消息的文字。
   *
   * 只更新 content 与 updated_at；submission_id、submission_hash、sequence、
   * status、工具及过场图记录保持原样。旧原文锚失效，新文本重新登记，不触发重新生成。
   */
  editLatestUserMessage(
    input: EditLatestUserMessageInput,
  ): EditLatestUserMessageResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const { target, round, content } = this.resolveUserEdit(input.messageId, input.windowId, input.content);
      this.assertWritable(round);
      if (target.sender !== "user") {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.NOT_USER_MESSAGE,
          "只有用户消息可以编辑文字",
          { messageId: target.message_id, sender: target.sender },
        );
      }
      if (target.deleted_at !== null) {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.MESSAGE_DELETED,
          "已删除的消息不能再编辑",
          { messageId: target.message_id, deletedAt: target.deleted_at },
        );
      }
      const changed = this.db
        .prepare(
          "UPDATE messages SET content = ?, updated_at = ? WHERE message_id = ? AND deleted_at IS NULL",
        )
        .run(content, now, target.message_id).changes;
      if (changed === 0) {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.MESSAGE_DELETED,
          "消息在编辑前被删除",
          { messageId: target.message_id },
        );
      }
      const updated = this.requireMessage(target.message_id);
      const updatedRound = this.resolveTarget(updated);
      if (content !== target.content) {
        new ConcernSignalStore(this.db,this.roleId).revokeMessage(target.message_id);
        replaceRevisedEvidence(this.db, this.roleId, "message", target.message_id, now);
        new ConcernSignalStore(this.db,this.roleId,this.timeZone).capture(target.message_id,now);
        const owner = ownerExecutionId(target);
        if (owner) new SceneFieldStore(this.db, this.roleId).invalidate(now, target.window_id, owner);
        new StoryChoiceStore(this.db, this.roleId).rebuild(target.window_id, now);
        input.onMutated?.({
          messageId: target.message_id,
          operation: "edit",
          executionId:
            ownerExecutionId(target) ??
            ownerExecutionId(updated) ??
            updatedRound.latestExecutionId ??
            target.execution_id,
          sequence: updated.sequence,
        });
      }
      return {
        message: toView(updated),
        previousContent: target.content,
        round: updatedRound,
      };
    })();
  }

  /**
   * 按消息软删除。用户消息与助手回复各自独立；不连带删除另一侧，
   * 不物理清理、不复用 sequence，也不修改既有证据。
   *
   * 重复删除同一条消息幂等返回，保留首次的 deleted_at。
   */
  softDeleteLatestMessage(
    input: SoftDeleteLatestMessageInput,
  ): SoftDeleteLatestMessageResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const target = this.requireDirectTarget(input.messageId, input.windowId);
      const round = this.resolveTarget(target);
      this.assertWritable(round);
      if (target.deleted_at !== null) {
        return {
          message: toView(target),
          alreadyDeleted: true,
          round,
        };
      }
      const changed = this.db
        .prepare(
          "UPDATE messages SET deleted_at = ?, updated_at = ? WHERE message_id = ? AND deleted_at IS NULL",
        )
        .run(now, now, target.message_id).changes;
      const updated = this.requireMessage(target.message_id);
      if (changed === 0) {
        return {
          message: toView(updated),
          alreadyDeleted: true,
          round,
        };
      }
      new ConcernSignalStore(this.db,this.roleId).revokeMessage(target.message_id);
      const updatedRound = this.resolveTarget(updated);
      const owner = ownerExecutionId(target);
      if (owner) new SceneFieldStore(this.db, this.roleId).invalidate(now, target.window_id, owner);
      new StoryChoiceStore(this.db, this.roleId).rebuild(target.window_id, now);
      input.onMutated?.({
        messageId: target.message_id,
        operation: "delete",
        executionId:
          ownerExecutionId(target) ??
          ownerExecutionId(updated) ??
          updatedRound.latestExecutionId ??
          target.execution_id,
        sequence: updated.sequence,
      });
      return {
        message: toView(updated),
        alreadyDeleted: false,
        round: updatedRound,
      };
    })();
  }

  /**
   * 为重新生成做准备：校验最后一轮可写且适合文字重生成，再把本轮保留的
   * 真实用户消息放回待领取队列。
   *
   * 只处理业务库内的短事务，不启动执行、不调用模型。用户消息保留原
   * `execution_id` 以便仍在原轮展示；`processed_by_execution_id` 与
   * `claimed_by_execution_id` 清空后，既有调度会按普通用户消息重新领取。
   *
   * 已结算的直接回复重写时沿用原回执；自主分享、故事续写、后台交付及在途操作不可重写。
   */
  prepareRegenerateLatestRound(
    input: PrepareRegenerateInput,
  ): PrepareRegenerateResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const target = this.requireDirectTarget(input.messageId, input.windowId);
      const round = this.resolveTarget(target);
      this.assertWritable(round);
      // 已软删除的用户消息是过期的触发目标；已删除的 AI 回复则允许从剩余用户消息重生成。
      if (target.sender === "user" && target.deleted_at !== null) {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.MESSAGE_DELETED,
          "已删除的消息不能再重新生成",
          { messageId: target.message_id, deletedAt: target.deleted_at },
        );
      }
      const executionId = round.latestExecutionId;
      if (executionId === null) {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.REGENERATE_UNSUPPORTED,
          "本轮尚无可重新生成的回复",
          { messageId: target.message_id },
        );
      }
      const blocked = this.regenerationBlock(executionId);
      if (blocked !== null) {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.REGENERATE_UNSUPPORTED,
          blocked.message,
          { messageId: target.message_id, executionId, ...blocked.details },
        );
      }
      // 保留本轮真实用户消息（含编辑后的正文）；删光用户消息时不允许重新生成。
      const users = round.roundMessages.filter(
        (message) => message.sender === "user" && message.deletedAt === null,
      );
      if (users.length === 0) {
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.REGENERATE_NO_USER_MESSAGE,
          "本轮没有可用的用户消息，无法重新生成",
          { messageId: target.message_id, executionId },
        );
      }
      const replies = round.roundMessages.filter(
        (message) => message.sender === "assistant",
      );
      const reply = replies[replies.length - 1];
      if (reply === undefined) {
        // 只有已提交出回复（或回复被删除留下 tombstone）的轮次才能重新生成；
        // 失败且未产出回复的轮次走「重新回复」原位恢复。
        throw failure(
          409,
          LATEST_MESSAGE_ERROR_CODES.REGENERATE_UNSUPPORTED,
          "本轮没有可重新生成的回复",
          { messageId: target.message_id, executionId },
        );
      }
      const signals=new ConcernSignalStore(this.db,this.roleId);
      const schedules=new AutonomyScheduleStore(this.db,this.roleId,this.timeZone);
      for (const user of users) {
        signals.revokeMessage(user.messageId);
        // 重新生成保留同一用户原件。上次回答的委托须先停用，不能在新回答成功后复活。
        const ids=this.db.prepare(`SELECT schedule_id FROM autonomy_schedules WHERE role_id=? AND source_message_id=?
          AND status IN ('pending','executing','candidate_pending','paused')`).pluck().all(this.roleId,user.messageId) as string[];
        for (const id of ids) schedules.cancel(schedules.get(id)!,now,"ROUND_REGENERATED");
      }
      const alreadyDeleted = reply.deletedAt !== null;
      this.db
        .prepare(
          "UPDATE messages SET status = ?, updated_at = ? WHERE message_id = ?",
        )
        .run(
          alreadyDeleted
            ? REGENERATE_REPLY_DELETED_STATUS
            : REGENERATE_REPLY_STATUS,
          now,
          reply.messageId,
        );
      // 只把正文放回待领取队列，保持用户消息状态与正文不变；执行开始时再收起原回复。
      const placeholders = users.map(() => "?").join(", ");
      this.db
        .prepare(
          `UPDATE messages
              SET processed_by_execution_id = NULL,
                  claimed_by_execution_id = NULL,
                  updated_at = ?
            WHERE message_id IN (${placeholders})
              AND sender = 'user'
              AND deleted_at IS NULL`,
        )
        .run(now, ...users.map((message) => message.messageId));
      new SceneFieldStore(this.db, this.roleId).invalidate(now, round.windowId, executionId);
      new StoryChoiceStore(this.db, this.roleId).rebuild(round.windowId, now);
      input.onMutated?.({
        messageId: reply.messageId,
        operation: "regenerate",
        executionId,
        sequence: reply.sequence,
      });
      return {
        roleId: this.roleId,
        windowId: round.windowId,
        previousExecutionId: executionId,
        replyMessageId: reply.messageId,
        alreadyDeleted,
        userMessageIds: users.map((message) => message.messageId),
        round,
      };
    })();
  }

  /** 写保护和桌面按钮共用同一份执行资格。 */
  regenerationBlock(executionId: string): { message: string; details?: Record<string, unknown> } | null {
    if (isMobileExecution(this.db, executionId)) return { message: "手机发起的短信不能从桌面重新生成" };
    const execution = this.db.prepare(`SELECT trigger_type, status, story_intent_id FROM executions
      WHERE execution_id = ? AND role_id = ?`).get(executionId, this.roleId) as RegenerateExecutionRow | undefined;
    if (!execution || execution.trigger_type !== "user_message" || execution.story_intent_id !== null) {
      return { message: "主动分享、故事续写或工具/工程续行回复不提供重新生成",
        details: { triggerType: execution?.trigger_type ?? null, storyContinue: execution?.story_intent_id != null } };
    }
    if (execution.status !== "completed") {
      return { message: "本轮尚未成功完成，请使用重新回复", details: { status: execution.status } };
    }
    if (this.db.prepare(`SELECT 1 FROM engineering_jobs j JOIN execution_tasks et USING (task_id)
      WHERE et.execution_id = ? LIMIT 1`).get(executionId)) {
      return { message: "本轮关联了工程任务，不提供重新生成" };
    }
    if (this.db.prepare(`SELECT 1 FROM execution_tasks et JOIN tasks t USING (task_id)
      WHERE et.execution_id = ? AND (t.status IN ('active', 'paused') OR EXISTS (
        SELECT 1 FROM tool_calls tc WHERE tc.task_id = t.task_id AND tc.status IN ('pending', 'running')
      )) LIMIT 1`).get(executionId)) {
      return { message: "本轮的工具或任务尚未结算，不提供重新生成" };
    }
    return null;
  }

  /** 窗口内是否有等待重新生成的原回复；调度据此识别重新生成执行。 */
  findPendingRegeneration(windowId: string): PendingRegeneration | null {
    const row = this.db
      .prepare(
        `SELECT message_id, execution_id, status FROM messages
          WHERE window_id = ? AND sender = 'assistant'
            AND status IN (?, ?) AND execution_id IS NOT NULL
          ORDER BY sequence DESC LIMIT 1`,
      )
      .get(
        windowId,
        REGENERATE_REPLY_STATUS,
        REGENERATE_REPLY_DELETED_STATUS,
      ) as
      | { message_id: string; execution_id: string; status: string }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      windowId,
      previousExecutionId: row.execution_id,
      replyMessageId: row.message_id,
      alreadyDeleted: row.status === REGENERATE_REPLY_DELETED_STATUS,
      userMessageIds: [],
    };
  }

  /**
   * 执行真正开始时收起原 AI 回复，但保留正文；失败时由
   * {@link finalizeRegeneration} 原样恢复，成功时保持软删除。
   *
   * 若原回复已被用户删除则保持删除，失败时也不会重新出现。
   */
  markRegenerationStarted(
    windowId: string,
    previousExecutionId: string,
    now: string = new Date().toISOString(),
  ): boolean {
    return this.db.transaction(() => {
      const marker = this.findPendingRegeneration(windowId);
      if (marker === null || marker.previousExecutionId !== previousExecutionId) {
        return false;
      }
      const changed = this.db
        .prepare(
          `UPDATE messages SET deleted_at = ?, updated_at = ?
            WHERE window_id = ? AND sender = 'assistant' AND execution_id = ?
              AND status = ? AND deleted_at IS NULL`,
        )
        .run(
          now,
          now,
          windowId,
          previousExecutionId,
          REGENERATE_REPLY_STATUS,
        ).changes;
      return changed > 0;
    })();
  }

  /**
   * 结算一次重新生成执行：
   * - 成功：原 AI 回复保持软删除（新回复已落在本轮），标记转回 `completed`；
   * - 失败：丢弃本次失败留下的半句，用户消息退回原执行待领取；
   *   原本可见的原回复恢复可见，原本已删除的原回复保持删除。
   *
   * 仍处于在途或已转后台的执行不调用本方法，标记留待下一次领取继续处理。
   */
  finalizeRegeneration(
    windowId: string,
    previousExecutionId: string,
    succeeded: boolean,
    now: string = new Date().toISOString(),
    attemptedExecutionId?: string,
  ): void {
    this.db.transaction(() => {
      if (succeeded) {
        this.db
          .prepare(
            `UPDATE messages
                SET status = 'completed',
                    deleted_at = COALESCE(deleted_at, ?),
                    updated_at = ?
              WHERE window_id = ? AND sender = 'assistant' AND execution_id = ?
                AND status IN (?, ?)`,
          )
          .run(
            now,
            now,
            windowId,
            previousExecutionId,
            REGENERATE_REPLY_STATUS,
            REGENERATE_REPLY_DELETED_STATUS,
          );
        return;
      }
      if (attemptedExecutionId !== undefined) {
        // 丢弃失败执行留下的半句；已提交的完整回复保留，tombstone 保留
        // sequence 但不参与最新轮定位。
        this.db
          .prepare(
            `UPDATE messages SET status = ?, deleted_at = ?, updated_at = ?
              WHERE window_id = ? AND sender = 'assistant' AND execution_id = ?
                AND deleted_at IS NULL AND status <> 'completed'`,
          )
          .run(
            REGENERATE_DISCARDED_STATUS,
            now,
            now,
            windowId,
            attemptedExecutionId,
          );
      }
      // 失败后把用户消息恢复为已被原执行处理，既不立刻自动重跑，
      // 也让同一个原轮可以再次由用户显式触发重新生成。
      // 替换执行可能已把用户消息误记为已处理（如失败回执），一并收回，
      // 否则本轮会丢失用户消息而无法再次重新生成。
      const attempted = attemptedExecutionId ?? previousExecutionId;
      const processedFilter =
        attemptedExecutionId === undefined
          ? "processed_by_execution_id IS NULL"
          : "(processed_by_execution_id IS NULL OR processed_by_execution_id = ?)";
      this.db
        .prepare(
          `UPDATE messages
              SET execution_id = ?, processed_by_execution_id = ?,
                  claimed_by_execution_id = NULL, updated_at = ?
            WHERE window_id = ? AND sender = 'user'
              AND ${processedFilter}
              AND execution_id IN (?, ?)`,
        )
        .run(
          previousExecutionId,
          previousExecutionId,
          now,
          windowId,
          ...(attemptedExecutionId === undefined ? [] : [attemptedExecutionId]),
          previousExecutionId,
          attempted,
        );
      // 原本可见的原回复恢复；原本已删除的保持删除，避免失败后凭空复活。
      const restored = this.db
        .prepare(
          `UPDATE messages SET status = 'completed', deleted_at = NULL, updated_at = ?
            WHERE window_id = ? AND sender = 'assistant' AND execution_id = ?
              AND status = ?`,
        )
        .run(now, windowId, previousExecutionId, REGENERATE_REPLY_STATUS);
      this.db
        .prepare(
          `UPDATE messages SET status = 'completed', updated_at = ?
            WHERE window_id = ? AND sender = 'assistant' AND execution_id = ?
              AND status = ?`,
        )
        .run(now, windowId, previousExecutionId, REGENERATE_REPLY_DELETED_STATUS);
      new StoryChoiceStore(this.db, this.roleId).rebuild(windowId, now);
      if (restored.changes) {
        const ids = this.db.prepare(`SELECT message_id FROM messages WHERE window_id=? AND execution_id=?
          AND sender='assistant' AND deleted_at IS NULL AND status='completed'`).pluck().all(windowId, previousExecutionId) as string[];
        for (const id of ids) replaceRevisedEvidence(this.db, this.roleId, "message", id, now);
        new SceneLedgerStore(this.db, this.roleId).restoreRegeneratedStage(windowId, previousExecutionId, now, attemptedExecutionId);
      }
    })();
  }

  /**
   * 启动恢复／手动恢复活动时按真实替换执行的终态结算遗留标记（DL-204）。
   *
   * 进程可能停在「原回复已收起、替换执行已结束但尚未结算」之间；重启后
   * `recoverInterruptedExecutions` 会把仍在运行的执行判为失败，但原回复上的
   * `regenerating` 标记不会自动消失，导致窗口永远被判为处理中。这里按窗口
   * 找到本轮真实的替换执行：
   * - 已完成：保留新回复，原回复维持软删除并转回 `completed`；
   * - 失败／被抢占／（显式恢复时）暂停：丢弃该次替换的半句，恢复原回复，
   *   用户消息退回原执行，不自动重跑，避免重复派发工具或角色写入；
   * - 仍在运行：交给续跑或下一次调度自行结算，保持标记。
   *
   * 所有更新都由 {@link finalizeRegeneration} 按窗口重验，重复调用幂等。
   */
  reconcilePendingRegenerations(input: ReconcileRegenerationsInput = {}): number {
    const now = input.now ?? new Date().toISOString();
    const windowIds: string[] =
      input.windowId !== undefined
        ? this.findPendingRegeneration(input.windowId) === null
          ? []
          : [input.windowId]
        : (
            this.db
              .prepare(
                `SELECT DISTINCT m.window_id AS window_id
                   FROM messages m JOIN windows w ON w.window_id = m.window_id
                  WHERE w.role_id = ? AND m.sender = 'assistant'
                    AND m.status IN (?, ?)`,
              )
              .all(
                this.roleId,
                REGENERATE_REPLY_STATUS,
                REGENERATE_REPLY_DELETED_STATUS,
              ) as Array<{ window_id: string }>
          ).map((row) => row.window_id);
    let settled = 0;
    for (const windowId of windowIds) {
      const marker = this.findPendingRegeneration(windowId);
      if (marker === null) {
        continue;
      }
      const attempt = this.regenerationAttempt(
        windowId,
        marker.previousExecutionId,
        marker.replyMessageId,
      );
      if (attempt === null) {
        // 尚未开始替换：用户消息仍在队列，交由正常调度领取。
        continue;
      }
      if (attempt.status === "running") {
        // 可续跑的执行或尚在收尾的执行自行结算，不能抢跑改状态。
        continue;
      }
      if (attempt.status === "paused" && input.settlePaused !== true) {
        continue;
      }
      // 进程可能停在「新回复已提交、执行终态未写回」之间；已提交的替换
      // 回复说明替换实际成功，不能当失败丢弃后把原回复又放出来。
      const succeeded =
        attempt.status === "completed" ||
        this.hasCommittedAttemptReply(windowId, attempt.executionId);
      try {
        this.finalizeRegeneration(
          windowId,
          marker.previousExecutionId,
          succeeded,
          now,
          attempt.executionId,
        );
        settled += 1;
      } catch {
        // 单个窗口结算失败保留标记，后续恢复或下次启动重试。
      }
    }
    return settled;
  }

  /** 替换执行是否已提交完整助手回复（用于识别提交后未写回终态的崩溃）。 */
  private hasCommittedAttemptReply(
    windowId: string,
    executionId: string,
  ): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM messages
            WHERE window_id = ? AND sender = 'assistant' AND execution_id = ?
              AND status = 'completed' AND deleted_at IS NULL
            LIMIT 1`,
        )
        .get(windowId, executionId) !== undefined
    );
  }

  /**
   * 该执行是否是窗口内待结算重新生成的替换执行。
   *
   * 启动恢复据此不再续跑重新生成：替换执行重跑代价低且可能重复派发，直接
   * 判为中断后由 {@link reconcilePendingRegenerations} 恢复原回复更安全。
   */
  isPendingRegenerationAttempt(
    windowId: string,
    executionId: string,
  ): boolean {
    const marker = this.findPendingRegeneration(windowId);
    if (marker === null) {
      return false;
    }
    return (
      this.regenerationAttempt(
        windowId,
        marker.previousExecutionId,
        marker.replyMessageId,
      )?.executionId === executionId
    );
  }

  /**
   * 找到原回复对应本轮真实的替换执行。
   *
   * 替换执行必须创建于原执行之后、与标记同窗口同角色，且领取了原回复之前的
   * 用户消息；以此排除更早的旧轮与更晚的新一轮普通执行，避免误判。
   */
  private regenerationAttempt(
    windowId: string,
    previousExecutionId: string,
    replyMessageId: string,
  ): { executionId: string; status: string } | null {
    const row = this.db
      .prepare(
        `SELECT e.execution_id AS execution_id, e.status AS status
           FROM messages reply
           JOIN executions prev
             ON prev.execution_id = ? AND prev.role_id = ?
           JOIN executions e
             ON e.role_id = prev.role_id
            AND e.window_id = reply.window_id
            AND e.trigger_type = 'user_message'
            AND e.rowid > prev.rowid
          WHERE reply.message_id = ? AND reply.window_id = ?
            AND reply.sender = 'assistant'
            AND reply.execution_id = prev.execution_id
            AND EXISTS (
              SELECT 1 FROM messages um
               WHERE um.window_id = reply.window_id
                 AND um.sender = 'user'
                 AND um.sequence < reply.sequence
                 AND COALESCE(um.processed_by_execution_id,
                              um.claimed_by_execution_id,
                              um.execution_id) = e.execution_id
            )
          ORDER BY e.created_at DESC, e.rowid DESC
          LIMIT 1`,
      )
      .get(
        previousExecutionId,
        this.roleId,
        replyMessageId,
        windowId,
      ) as { execution_id: string; status: string } | undefined;
    return row === undefined
      ? null
      : { executionId: row.execution_id, status: row.status };
  }

  private resolveTarget(target: MessageRow): LatestRoundResolution {
    const latest = this.latestMessageOfWindow(target.window_id);
    if (latest === null) {
      // 目标行存在时不应出现；保留稳定错误而不是返回半截结果。
      throw failure(
        404,
        LATEST_MESSAGE_ERROR_CODES.NOT_FOUND,
        "消息不存在",
        { messageId: target.message_id, windowId: target.window_id },
      );
    }
    const targetExecutionId = ownerExecutionId(target);
    const latestExecutionId = ownerExecutionId(latest);
    const isLatestRound =
      target.message_id === latest.message_id ||
      (latestExecutionId !== null && targetExecutionId === latestExecutionId);
    const windowRound = this.summaryOfWindow(target.window_id, latest);
    // 未进入任何执行的用户消息尚未成为可写轮次，即使不是窗口末尾也只是处理中，
    // 不能误判为更早的只读轮。
    const state: LatestRoundWriteState =
      targetExecutionId === null
        ? isLatestRound
          ? windowRound.state
          : "in_progress"
        : isLatestRound
          ? windowRound.state
          : "earlier";
    const roundExecutionId = isLatestRound
      ? latestExecutionId
      : targetExecutionId;
    return {
      roleId: this.roleId,
      windowId: target.window_id,
      target: toView(target),
      targetExecutionId,
      latestExecutionId,
      latestMessageId: latest.message_id,
      isLatestRound,
      state,
      roundMessages:
        roundExecutionId === null
          ? [toView(target)]
          : this.roundMessages(target.window_id, roundExecutionId),
    };
  }

  private summaryOfWindow(
    windowId: string,
    latest: MessageRow,
  ): WindowLatestRound {
    const executionId = ownerExecutionId(latest);
    const state: LatestRoundWriteState =
      executionId === null || this.roundInProgress(windowId, executionId)
        ? "in_progress"
        : "writable";
    return {
      roleId: this.roleId,
      windowId,
      executionId,
      latestMessageId: latest.message_id,
      state,
      messages:
        executionId === null
          ? [toView(latest)]
          : this.roundMessages(windowId, executionId),
    };
  }

  private assertWritable(round: LatestRoundResolution): void {
    if (round.state === "earlier") {
      throw failure(
        409,
        LATEST_MESSAGE_ERROR_CODES.EARLIER_ROUND,
        "只允许操作当前直接对话窗口的最后一轮",
        {
          messageId: round.target.messageId,
          targetExecutionId: round.targetExecutionId,
          latestExecutionId: round.latestExecutionId,
          latestMessageId: round.latestMessageId,
        },
      );
    }
    if (round.state === "in_progress") {
      throw failure(
        409,
        LATEST_MESSAGE_ERROR_CODES.ROUND_IN_PROGRESS,
        "本轮仍在处理中，存在生成、工具任务或未结束工程，暂不能删改",
        {
          messageId: round.target.messageId,
          latestExecutionId: round.latestExecutionId,
          latestMessageId: round.latestMessageId,
        },
      );
    }
  }

  private requireDirectTarget(
    messageId: string,
    expectedWindowId?: string,
  ): TargetRow {
    const row = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}, w.role_id, w.source AS window_source
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.message_id = ?`,
      )
      .get(messageId) as TargetRow | undefined;
    if (row === undefined || row.role_id !== this.roleId) {
      throw failure(
        404,
        LATEST_MESSAGE_ERROR_CODES.NOT_FOUND,
        "消息不存在",
        { messageId, roleId: this.roleId },
      );
    }
    if (expectedWindowId !== undefined && row.window_id !== expectedWindowId) {
      throw failure(
        409,
        LATEST_MESSAGE_ERROR_CODES.WINDOW_MISMATCH,
        "消息不属于当前对话窗口",
        { messageId, windowId: expectedWindowId, actualWindowId: row.window_id },
      );
    }
    if (row.window_source === INTERNAL_WINDOW_SOURCE) {
      throw failure(
        409,
        LATEST_MESSAGE_ERROR_CODES.WINDOW_NOT_DIRECT,
        "内部活动窗口不提供直接对话消息操作",
        { messageId, windowId: row.window_id },
      );
    }
    return row;
  }

  private requireMessage(messageId: string): MessageRow {
    const row = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.message_id = ?`,
      )
      .get(messageId) as MessageRow | undefined;
    if (row === undefined) {
      throw failure(
        404,
        LATEST_MESSAGE_ERROR_CODES.NOT_FOUND,
        "消息不存在",
        { messageId },
      );
    }
    return row;
  }

  /** 最新消息包含 tombstone，保证删空末轮后不回退到上一轮。 */
  private latestMessageOfWindow(windowId: string): MessageRow | null {
    const row = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}
           FROM messages m
          WHERE m.window_id = ? AND m.status <> ?
          ORDER BY m.sequence DESC
          LIMIT 1`,
      )
      .get(windowId, REGENERATE_DISCARDED_STATUS) as MessageRow | undefined;
    return row ?? null;
  }

  private roundMessages(
    windowId: string,
    executionId: string,
  ): LatestMessageView[] {
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}
           FROM messages m
          WHERE m.window_id = ?
            AND (
              (m.sender = 'assistant' AND m.execution_id = ?)
              OR (m.sender = 'user' AND (
                m.processed_by_execution_id = ?
                OR (m.processed_by_execution_id IS NULL AND m.claimed_by_execution_id = ?)
                OR (m.processed_by_execution_id IS NULL
                    AND m.claimed_by_execution_id IS NULL
                    AND m.execution_id = ?)
              ))
            )
          ORDER BY m.sequence ASC`,
      )
      .all(windowId, executionId, executionId, executionId, executionId) as MessageRow[];
    return rows
      .filter((row) => ownerExecutionId(row) === executionId)
      .map(toView);
  }

  /**
   * 处理中判定：执行未终态、仍有未处理领取、流式生成、活跃工具调用
   * 或窗口内存在未结束的 Pi 工程，都禁止删改。
   */
  private roundInProgress(windowId: string, executionId: string): boolean {
    const execution = this.db
      .prepare(
        "SELECT status FROM executions WHERE execution_id = ? AND role_id = ?",
      )
      .get(executionId, this.roleId) as ExecutionStatusRow | undefined;
    if (execution === undefined) {
      return true;
    }
    if (execution.status === "running" || execution.status === "paused") {
      return true;
    }
    const generating = this.db
      .prepare(
        `SELECT 1 FROM messages
          WHERE window_id = ? AND execution_id = ? AND sender = 'assistant'
            AND status = 'generating'
          LIMIT 1`,
      )
      .get(windowId, executionId) as { 1: number } | undefined;
    if (generating !== undefined) {
      return true;
    }
    // DL-204：排队或已开始的重新生成会改写本轮回复与用户消息归属。结算前视同
    // 「生成在途」，避免编辑/删除与调度下游的重新生成任务竞态。
    const pendingRegeneration = this.db
      .prepare(
        `SELECT 1 FROM messages
          WHERE window_id = ? AND sender = 'assistant'
            AND status IN (?, ?)
          LIMIT 1`,
      )
      .get(windowId, REGENERATE_REPLY_STATUS, REGENERATE_REPLY_DELETED_STATUS) as
      | { 1: number }
      | undefined;
    if (pendingRegeneration !== undefined) {
      return true;
    }
    const claimed = this.db
      .prepare(
        `SELECT 1 FROM messages
          WHERE window_id = ? AND sender = 'user'
            AND claimed_by_execution_id = ? AND processed_by_execution_id IS NULL
          LIMIT 1`,
      )
      .get(windowId, executionId) as { 1: number } | undefined;
    if (claimed !== undefined) {
      return true;
    }
    const activeTool = this.db
      .prepare(
        `SELECT 1 FROM tool_calls
          WHERE execution_id = ? AND status IN ('pending', 'running')
          LIMIT 1`,
      )
      .get(executionId) as { 1: number } | undefined;
    if (activeTool !== undefined) {
      return true;
    }
    const activeEngineering = this.db
      .prepare(
        `SELECT 1 FROM engineering_jobs
          WHERE role_id = ? AND window_id = ? AND status = 'running'
          LIMIT 1`,
      )
      .get(this.roleId, windowId) as { 1: number } | undefined;
    return activeEngineering !== undefined;
  }
}
