import type { MessageChannel } from "../../domain/conversation-records.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError, TaskNotFoundError } from "../../domain/errors.js";

/**
 * DL-208：动态「等你回复」以待回复记录持久化。
 *
 * 一条记录只引用角色在直接对话窗口里已经实际保存的助手消息作为锚点，
 * 关联原任务与窗口；不复制、不伪造消息，也不改写任务的归属或状态。
 * 结算只标记本次等待，真正的任务续行仍由现有消息提交链路负责。
 */
export const TASK_REPLY_REQUESTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_reply_requests (
  request_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(role_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  window_id TEXT NOT NULL REFERENCES windows(window_id),
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'closed')),
  reply_message_id TEXT REFERENCES messages(message_id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT,
  closed_at TEXT,
  UNIQUE (message_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_reply_requests_pending_task
  ON task_reply_requests (task_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_task_reply_requests_role_status
  ON task_reply_requests (role_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_task_reply_requests_window
  ON task_reply_requests (window_id, status);
`;

/**
 * 等待用户答复的暂停原因。与 `findResumablePausedTask` 保持一致：
 * 模型待澄清与熔断暂停都会在用户答复后接回原任务。
 */
export const TASK_REPLY_USER_WAIT_REASONS = [
  "AWAITING_USER_INPUT",
  "CIRCUIT_BREAKER",
] as const;

const INTERNAL_WINDOW_SOURCE = "nowadays-autonomy";
const AUTONOMY_SHARE_SOURCE = "autonomy_share";

const AWAITING_USER_SQL = `t.status = 'paused' AND t.continuable = 1
  AND t.wait_reason IN ('AWAITING_USER_INPUT', 'CIRCUIT_BREAKER')`;

/**
 * 「等你回复」只认角色通过 `autonomy_share` 主动发到主对话窗口的消息。
 *
 * 以持久化证据定位锚点：
 * - `execution_stream_events.message_completed` 带 `proactive = true` 且
 *   `source = autonomy_share`，同一事件的窗口与锚点消息窗口一致；
 * - 该执行通过 `execution_tasks` 以 initiates／continues 关联本任务；
 * - 锚点消息是本角色主对话窗口中已实际发出的助手消息。
 *
 * 普通回复、故事续写、工具／系统状态汇报、内部自主窗口和 `task_circuit_breaker`
 * 都不满足条件，因此不会登记或投影待回复。查询使用别名 `r`（待回复记录）。
 */
const VERIFIED_PROACTIVE_ANCHOR_SQL = `EXISTS (
  SELECT 1
    FROM execution_stream_events s
    JOIN executions sx ON sx.execution_id = s.execution_id AND sx.role_id = s.role_id
    JOIN messages sm ON sm.message_id = json_extract(s.payload_json, '$.replyMessageId')
                    AND sm.window_id = s.window_id
    JOIN windows sw ON sw.window_id = sm.window_id AND sw.role_id = s.role_id
    JOIN execution_tasks setask ON setask.execution_id = s.execution_id
                    AND setask.task_id = r.task_id
                    AND setask.relation IN ('initiates', 'continues')
   WHERE s.role_id = r.role_id
     AND s.event_type = 'message_completed'
     AND json_extract(s.payload_json, '$.proactive') = 1
     AND json_extract(s.payload_json, '$.source') = '${AUTONOMY_SHARE_SOURCE}'
     AND sm.message_id = r.message_id
     AND sm.window_id = r.window_id
     AND sm.execution_id = s.execution_id
     AND sm.sender = 'assistant'
     AND sm.status IN ('completed', 'interrupted')
     AND sm.deleted_at IS NULL
     AND trim(sm.content) <> ''
     AND sw.kind = 'main'
     AND sw.source <> '${INTERNAL_WINDOW_SOURCE}'
)`;

/**
 * 判定某条助手消息是否可作为待回复锚点。
 *
 * 除来源事件外，还要求该分享执行以真实任务关系关联到指定任务；
 * 消息必须是本角色主对话窗口中已保存、未删除且有正文的助手消息。
 */
const VERIFIED_PROACTIVE_ANCHOR_FOR_MESSAGE_SQL = `SELECT 1
  FROM execution_stream_events s
  JOIN executions x ON x.execution_id = s.execution_id AND x.role_id = s.role_id
  JOIN messages m ON m.message_id = json_extract(s.payload_json, '$.replyMessageId')
                 AND m.window_id = s.window_id
  JOIN windows w ON w.window_id = m.window_id AND w.role_id = s.role_id
  JOIN execution_tasks et ON et.execution_id = s.execution_id
                 AND et.task_id = @taskId
                 AND et.relation IN ('initiates', 'continues')
 WHERE s.role_id = @roleId
   AND s.event_type = 'message_completed'
   AND json_extract(s.payload_json, '$.proactive') = 1
   AND json_extract(s.payload_json, '$.source') = '${AUTONOMY_SHARE_SOURCE}'
   AND m.message_id = @messageId
   AND m.execution_id = s.execution_id
   AND m.sender = 'assistant'
   AND m.status IN ('completed', 'interrupted')
   AND m.deleted_at IS NULL
   AND trim(m.content) <> ''
   AND w.kind = 'main'
   AND w.source <> '${INTERNAL_WINDOW_SOURCE}'
 LIMIT 1`;

export type TaskReplyRequestStatus = "pending" | "settled" | "closed";

export interface TaskReplyRequestRecord {
  requestId: string;
  roleId: string;
  taskId: string;
  windowId: string;
  /** 角色实际发出的助手消息，作为两处回复共同定位的锚点。 */
  messageId: string;
  status: TaskReplyRequestStatus;
  /** 结算本次等待的同窗口用户消息；未结算为空。 */
  replyMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
  closedAt: string | null;
}

/** 下一批可从 task 投影给动态页的最小待答信息。 */
export interface TaskAwaitingReply {
  windowId: string;
  messageId: string;
}

export interface RegisterTaskReplyResult {
  request: TaskReplyRequestRecord;
  duplicate: boolean;
}

export interface SettleTaskReplyResult {
  request: TaskReplyRequestRecord;
  duplicate: boolean;
}

export interface TaskReplyWaitState {
  status: string;
  continuable: boolean;
  waitReason: string | null;
}

/** 只有真正暂停且等待用户答复的任务才产生或保留待回复。 */
export function taskAwaitsUserReply(task: TaskReplyWaitState): boolean {
  return (
    task.status === "paused" &&
    task.continuable &&
    (TASK_REPLY_USER_WAIT_REASONS as readonly string[]).includes(
      task.waitReason ?? "",
    )
  );
}

interface TaskReplyRequestRow {
  request_id: string;
  role_id: string;
  task_id: string;
  window_id: string;
  message_id: string;
  status: TaskReplyRequestStatus;
  reply_message_id: string | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
  closed_at: string | null;
}

interface AnchorRow {
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  status: string;
  content: string;
  deleted_at: string | null;
  role_id: string;
  kind: "main" | "custom";
  source: string;
}

interface ReplyRow {
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  deleted_at: string | null;
  role_id: string;
}

interface TaskWaitRow {
  status: string;
  continuable: number;
  wait_reason: string | null;
}

export class TaskReplyRequests {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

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
      return this.resumableTaskForWindow(windowId, head.sequence, head.request_id);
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

  /**
   * 定位本次暂停执行中已验证的主动分享锚点。
   *
   * 优先选择当前执行内、通过 `autonomy_share` 发到主对话窗口的最新消息；
   * 若同一活动跨越多个执行段，只在较早执行里的消息正是该活动显式保存的
   * `shared_message_id` 时回退，绝不把同一任务其他唤醒的分享当成本次暂停锚点；
   * 且绝不重新启用已结算或已关闭的历史锚点。没有符合条件的分享时返回空，
   * 任务本身的暂停不受影响。
   */
  findProactiveShareAnchor(input: {
    taskId: string;
    executionId: string;
    activityId?: string | null;
  }): TaskAwaitingReply | null {
    const row = this.db
      .prepare(
        `SELECT m.message_id AS message_id, m.window_id AS window_id
           FROM execution_stream_events s
           JOIN executions x ON x.execution_id = s.execution_id AND x.role_id = s.role_id
           JOIN messages m ON m.message_id = json_extract(s.payload_json, '$.replyMessageId')
                          AND m.window_id = s.window_id
           JOIN windows w ON w.window_id = m.window_id AND w.role_id = s.role_id
           JOIN execution_tasks et ON et.execution_id = s.execution_id
                          AND et.task_id = @taskId
                          AND et.relation IN ('initiates', 'continues')
          WHERE s.role_id = @roleId
            AND s.event_type = 'message_completed'
            AND json_extract(s.payload_json, '$.proactive') = 1
            AND json_extract(s.payload_json, '$.source') = '${AUTONOMY_SHARE_SOURCE}'
            AND m.execution_id = s.execution_id
            AND m.sender = 'assistant'
            AND m.status IN ('completed', 'interrupted')
            AND m.deleted_at IS NULL
            AND trim(m.content) <> ''
            AND w.kind = 'main'
            AND w.source <> '${INTERNAL_WINDOW_SOURCE}'
            AND (
              s.execution_id = @executionId
              OR (
                @activityId IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM autonomy_activities a
                   WHERE a.role_id = s.role_id
                     AND a.activity_id = @activityId
                     AND a.task_id = et.task_id
                     AND a.shared_message_id = m.message_id
                )
                AND x.rowid <= (
                  SELECT cur.rowid FROM executions cur
                   WHERE cur.execution_id = @executionId AND cur.role_id = @roleId
                )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM task_reply_requests prev
               WHERE prev.role_id = s.role_id
                 AND prev.message_id = m.message_id
                 AND prev.status IN ('settled', 'closed')
            )
          ORDER BY CASE WHEN s.execution_id = @executionId THEN 0 ELSE 1 END,
                   s.stream_event_id DESC
          LIMIT 1`,
      )
      .get({
        roleId: this.roleId,
        taskId: input.taskId,
        executionId: input.executionId,
        activityId: input.activityId ?? null,
      }) as { message_id: string; window_id: string } | undefined;
    return row === undefined
      ? null
      : { messageId: row.message_id, windowId: row.window_id };
  }

  /** 锚点消息是否有持久化的主动分享事件并与指定任务链关联。 */
  private anchorIsVerifiedProactiveShare(
    messageId: string,
    taskId: string,
  ): boolean {
    return (
      this.db
        .prepare(VERIFIED_PROACTIVE_ANCHOR_FOR_MESSAGE_SQL)
        .get({ roleId: this.roleId, taskId, messageId }) !== undefined
    );
  }

  /**
   * 幂等登记一次待回复。
   *
   * 锚点必须是角色通过 `autonomy_share` 主动发到主对话窗口、且以真实任务关系
   * 关联本任务的助手消息；任务必须仍在等待用户。普通回复不能登记。
   * 同一任务的旧等待会关闭，同消息重复登记直接复用。
   */
  register(input: {
    taskId: string;
    messageId: string;
    windowId?: string;
    now?: string;
  }): RegisterTaskReplyResult {
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const anchor = this.db
        .prepare(
          `SELECT m.message_id, m.window_id, m.sender, m.status, m.content,
                  m.deleted_at, w.role_id, w.kind, w.source
             FROM messages m JOIN windows w ON w.window_id = m.window_id
            WHERE m.message_id = ?`,
        )
        .get(input.messageId) as AnchorRow | undefined;
      if (anchor === undefined) {
        throw new AppError(
          404,
          "TASK_REPLY_ANCHOR_NOT_FOUND",
          "待回复锚点消息不存在",
          { messageId: input.messageId, taskId: input.taskId },
        );
      }
      const directWindow =
        anchor.role_id === this.roleId &&
        anchor.kind === "main" &&
        anchor.source !== INTERNAL_WINDOW_SOURCE;
      const sentAssistantMessage =
        anchor.sender === "assistant" &&
        (anchor.status === "completed" || anchor.status === "interrupted") &&
        anchor.deleted_at === null &&
        anchor.content.trim().length > 0;
      const windowMatches =
        input.windowId === undefined || anchor.window_id === input.windowId;
      if (!directWindow || !sentAssistantMessage || !windowMatches) {
        throw new AppError(
          409,
          "TASK_REPLY_ANCHOR_INVALID",
          "待回复锚点必须是本角色直接对话窗口中已实际发送的助手消息",
          {
            messageId: input.messageId,
            taskId: input.taskId,
            windowId: anchor.window_id,
          },
        );
      }
      this.assertTaskAwaitingUser(input.taskId);
      if (!this.anchorIsVerifiedProactiveShare(input.messageId, input.taskId)) {
        throw new AppError(
          409,
          "TASK_REPLY_ANCHOR_INVALID",
          "待回复锚点必须是本角色主动分享到主对话窗口、且关联该任务的助手消息",
          {
            messageId: input.messageId,
            taskId: input.taskId,
            windowId: anchor.window_id,
          },
        );
      }

      const existing = this.findByMessage(input.messageId);
      if (existing !== null) {
        if (
          existing.taskId !== input.taskId ||
          existing.windowId !== anchor.window_id
        ) {
          throw new AppError(
            409,
            "TASK_REPLY_ANCHOR_INVALID",
            "该助手消息已绑定其他任务或窗口",
            {
              messageId: input.messageId,
              taskId: input.taskId,
              boundTaskId: existing.taskId,
              boundWindowId: existing.windowId,
            },
          );
        }
        return { request: existing, duplicate: true };
      }

      // 原任务仍等待用户时只保留最新一次提问；旧等待失效但保留记录。
      this.closePendingForTask(input.taskId, now);

      const requestId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO task_reply_requests
             (request_id, role_id, task_id, window_id, message_id, status,
              reply_message_id, created_at, updated_at, settled_at, closed_at)
           VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL, NULL)`,
        )
        .run(
          requestId,
          this.roleId,
          input.taskId,
          anchor.window_id,
          input.messageId,
          now,
          now,
        );
      return { request: this.requireByMessage(input.messageId), duplicate: false };
    })();
  }

  /**
   * 关闭某任务的全部待答。任务结束、恢复或开始新一轮执行时由下一批调用，
   * 避免等待记录在任务不再等待用户后继续保留。
   */
  closePendingForTask(
    taskId: string,
    now = new Date().toISOString(),
  ): number {
    return this.db
      .prepare(
        `UPDATE task_reply_requests
            SET status = 'closed', closed_at = ?, updated_at = ?
          WHERE role_id = ? AND task_id = ? AND status = 'pending'`,
      )
      .run(now, now, this.roleId, taskId).changes;
  }

  /** 任意状态的登记记录；用于幂等与结算重试判断。 */
  findByMessage(messageId: string): TaskReplyRequestRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM task_reply_requests
          WHERE role_id = ? AND message_id = ?`,
      )
      .get(this.roleId, messageId) as TaskReplyRequestRow | undefined;
    return row === undefined ? null : mapTaskReplyRequest(row);
  }

  /** 当前仍待答的登记；任务已不再等待用户或锚点已被删除时返回空。 */
  findPendingByTask(taskId: string): TaskReplyRequestRecord | null {
    const row = this.db
      .prepare(
        `SELECT r.* FROM task_reply_requests r
           JOIN tasks t ON t.task_id = r.task_id
           JOIN messages m ON m.message_id = r.message_id AND m.deleted_at IS NULL
          WHERE r.role_id = ? AND r.task_id = ? AND r.status = 'pending'
            AND ${AWAITING_USER_SQL}
            AND ${VERIFIED_PROACTIVE_ANCHOR_SQL}
          ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
      )
      .get(this.roleId, taskId) as TaskReplyRequestRow | undefined;
    return row === undefined ? null : mapTaskReplyRequest(row);
  }

  /** 同窗可能同时有多个任务的待答，调用方按消息锚点选择目标。 */
  listPendingByWindow(windowId: string): TaskReplyRequestRecord[] {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM task_reply_requests r
           JOIN tasks t ON t.task_id = r.task_id
           JOIN messages m ON m.message_id = r.message_id AND m.deleted_at IS NULL
          WHERE r.role_id = ? AND r.window_id = ? AND r.status = 'pending'
            AND ${AWAITING_USER_SQL}
            AND ${VERIFIED_PROACTIVE_ANCHOR_SQL}
          ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(this.roleId, windowId) as TaskReplyRequestRow[];
    return rows.map(mapTaskReplyRequest);
  }

  listPending(): TaskReplyRequestRecord[] {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM task_reply_requests r
           JOIN tasks t ON t.task_id = r.task_id
           JOIN messages m ON m.message_id = r.message_id AND m.deleted_at IS NULL
          WHERE r.role_id = ? AND r.status = 'pending'
            AND ${AWAITING_USER_SQL}
            AND ${VERIFIED_PROACTIVE_ANCHOR_SQL}
          ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(this.roleId) as TaskReplyRequestRow[];
    return rows.map(mapTaskReplyRequest);
  }

  /** 下一批从 task 投影 `awaitingReply = { windowId, messageId }`。 */
  awaitingReply(taskId: string): TaskAwaitingReply | null {
    const pending = this.findPendingByTask(taskId);
    return pending === null
      ? null
      : { windowId: pending.windowId, messageId: pending.messageId };
  }

  /**
   * 已结算答复对应、尚未被领取的原任务编号。
   *
   * 用于重启后仍按等待关联的 taskId 接回：内存里的调度提示会丢，
   * 但「答复消息 ↔ 原任务」的关联已经持久化。
   */
  resumableTaskForWindow(windowId: string, through = Number.MAX_SAFE_INTEGER, requestId: string | null = null): string | null {
    const row = this.db
      .prepare(
        `SELECT r.task_id AS task_id
           FROM task_reply_requests r
           JOIN messages m ON m.message_id = r.reply_message_id
           JOIN tasks t ON t.task_id = r.task_id AND t.role_id = r.role_id
          WHERE r.role_id = ? AND r.window_id = ? AND r.status = 'settled' AND m.sequence <= ?
            AND (? IS NULL OR r.request_id=?) AND m.status<>'transfer_interrupted'
            AND m.window_id=r.window_id AND ${AWAITING_USER_SQL}
            AND NOT EXISTS (SELECT 1 FROM task_reply_requests later WHERE later.task_id=r.task_id AND later.rowid>r.rowid)
            AND m.sender = 'user' AND m.deleted_at IS NULL
            AND m.processed_by_execution_id IS NULL
            AND m.claimed_by_execution_id IS NULL
            AND ${VERIFIED_PROACTIVE_ANCHOR_SQL}
          ORDER BY m.sequence ASC
          LIMIT 1`,
      )
      .get(this.roleId, windowId, through, requestId, requestId) as { task_id: string } | undefined;
    return row?.task_id ?? null;
  }

  /**
   * 以提问消息为锚点结算本次等待。重复提交同一用户消息是幂等的；
   * 已由另一条用户消息结算时拒绝覆盖。
   */
  settleByMessage(input: {
    anchorMessageId: string;
    replyMessageId: string;
    /** 答复提交窗口；用于确认提问与答复属于同一原窗口。 */
    windowId?: string;
    now?: string;
  }): SettleTaskReplyResult | null {
    return this.settle(
      input.anchorMessageId,
      input.replyMessageId,
      input.windowId,
      input.now,
    );
  }

  settleByRequestId(input: {
    requestId: string;
    replyMessageId: string;
    now?: string;
  }): SettleTaskReplyResult | null {
    const row = this.db
      .prepare(
        `SELECT message_id FROM task_reply_requests
          WHERE role_id = ? AND request_id = ?`,
      )
      .get(this.roleId, input.requestId) as
      | { message_id: string }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return this.settle(row.message_id, input.replyMessageId, undefined, input.now);
  }

  private settle(
    anchorMessageId: string,
    replyMessageId: string,
    expectedWindowId?: string,
    nowInput?: string,
  ): SettleTaskReplyResult | null {
    const now = nowInput ?? new Date().toISOString();
    return this.db.transaction(() => {
      const request = this.findByMessage(anchorMessageId);
      if (request === null || request.status === "closed") {
        return null;
      }
      if (
        expectedWindowId !== undefined &&
        request.windowId !== expectedWindowId
      ) {
        throw new AppError(
          409,
          "TASK_REPLY_WINDOW_MISMATCH",
          "待回复只能由提问所在的直接对话窗口答复",
          {
            requestId: request.requestId,
            windowId: expectedWindowId,
            anchorWindowId: request.windowId,
          },
        );
      }
      this.assertSavedUserReply(request.windowId, replyMessageId);
      // 提问锚点已被软删除（tombstone）后不再展示，等待随之作废而不是结算，
      // 避免动态页或迟到答复把一条不可见的提问继续往下接。
      if (request.status === "pending" && !this.anchorIsLive(request.messageId)) {
        this.db
          .prepare(
            `UPDATE task_reply_requests
                SET status = 'closed', closed_at = ?, updated_at = ?
              WHERE request_id = ? AND status = 'pending'`,
          )
          .run(now, now, request.requestId);
        return null;
      }
      if (request.status === "settled") {
        if (request.replyMessageId === replyMessageId) {
          return { request, duplicate: true };
        }
        throw new AppError(
          409,
          "TASK_REPLY_ALREADY_SETTLED",
          "本次待回复已由另一条用户消息结算",
          {
            requestId: request.requestId,
            taskId: request.taskId,
            replyMessageId: request.replyMessageId,
          },
        );
      }
      if (this.db.prepare("SELECT 1 FROM task_reply_requests WHERE reply_message_id=? AND status='settled'").get(replyMessageId)) {
        throw new AppError(409, "TASK_REPLY_ALREADY_SETTLED", "本条答复已用于另一个提问");
      }
      // 历史遗留的普通回复锚点不再接受新答复：关闭该等待但不改动真实任务暂停。
      if (
        request.status === "pending" &&
        !this.anchorIsVerifiedProactiveShare(request.messageId, request.taskId)
      ) {
        this.db
          .prepare(
            `UPDATE task_reply_requests
                SET status = 'closed', closed_at = ?, updated_at = ?
              WHERE request_id = ? AND status = 'pending'`,
          )
          .run(now, now, request.requestId);
        return null;
      }
      // 任务在等待期间已经通过其他链路恢复或结束：撤回这次陈旧等待。
      if (!this.taskAwaitsReply(request.taskId)) {
        this.db
          .prepare(
            `UPDATE task_reply_requests
                SET status = 'closed', closed_at = ?, updated_at = ?
              WHERE request_id = ? AND status = 'pending'`,
          )
          .run(now, now, request.requestId);
        return null;
      }
      const changed = this.db
        .prepare(
          `UPDATE task_reply_requests
              SET status = 'settled', reply_message_id = ?,
                  settled_at = ?, updated_at = ?
            WHERE request_id = ? AND status = 'pending'`,
        )
        .run(replyMessageId, now, now, request.requestId).changes;
      const settled = this.requireByMessage(anchorMessageId);
      if (changed === 0) {
        return settled.replyMessageId === replyMessageId
          ? { request: settled, duplicate: true }
          : null;
      }
      return { request: settled, duplicate: false };
    })();
  }

  private assertTaskAwaitingUser(taskId: string): void {
    const row = this.db
      .prepare(
        `SELECT status, continuable, wait_reason FROM tasks
          WHERE task_id = ? AND role_id = ?`,
      )
      .get(taskId, this.roleId) as TaskWaitRow | undefined;
    if (row === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    if (!taskAwaitsUserReply(waitStateOf(row))) {
      throw new AppError(
        409,
        "TASK_REPLY_TASK_NOT_WAITING",
        "只有仍在等待用户回复的任务可以登记待回复",
        {
          taskId,
          status: row.status,
          waitReason: row.wait_reason,
        },
      );
    }
  }

  private taskAwaitsReply(taskId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT status, continuable, wait_reason FROM tasks
          WHERE task_id = ? AND role_id = ?`,
      )
      .get(taskId, this.roleId) as TaskWaitRow | undefined;
    return row !== undefined && taskAwaitsUserReply(waitStateOf(row));
  }

  /** 锚点助手消息仍是未删除的可见行；软删除后待答即失效。 */
  private anchorIsLive(messageId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM messages WHERE message_id = ? AND deleted_at IS NULL")
        .get(messageId) !== undefined
    );
  }

  private assertSavedUserReply(windowId: string, replyMessageId: string): void {
    const row = this.db
      .prepare(
        `SELECT m.message_id, m.window_id, m.sender, m.deleted_at, w.role_id
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.message_id = ?`,
      )
      .get(replyMessageId) as ReplyRow | undefined;
    if (
      row === undefined ||
      row.role_id !== this.roleId ||
      row.window_id !== windowId ||
      row.sender !== "user" ||
      row.deleted_at !== null
    ) {
      throw new AppError(
        409,
        "TASK_REPLY_REPLY_INVALID",
        "结算答复必须是同一直接对话窗口中已保存的用户消息",
        { messageId: replyMessageId, windowId },
      );
    }
  }

  private requireByMessage(messageId: string): TaskReplyRequestRecord {
    const request = this.findByMessage(messageId);
    if (request === null) {
      throw new Error(`TASK_REPLY_REQUEST_MISSING:${messageId}`);
    }
    return request;
  }
}

function waitStateOf(row: TaskWaitRow): TaskReplyWaitState {
  return {
    status: row.status,
    continuable: row.continuable === 1,
    waitReason: row.wait_reason,
  };
}

function mapTaskReplyRequest(
  row: TaskReplyRequestRow,
): TaskReplyRequestRecord {
  return {
    requestId: row.request_id,
    roleId: row.role_id,
    taskId: row.task_id,
    windowId: row.window_id,
    messageId: row.message_id,
    status: row.status,
    replyMessageId: row.reply_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
    closedAt: row.closed_at,
  };
}
