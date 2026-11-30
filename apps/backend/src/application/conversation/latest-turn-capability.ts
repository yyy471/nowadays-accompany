import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  LATEST_MESSAGE_ERROR_CODES,
  LatestMessageOperations,
  type WindowLatestRound,
} from "../../storage/conversation/latest-message-operations.js";

/**
 * DL-204：消息页的最新轮强类型能力投影。
 *
 * 只读取业务库，不落库、不启动执行。轮次边界、删除墓碑与可写状态直接复用
 * {@link LatestMessageOperations.latestRoundForWindow}，本模块只把逐条操作资格
 * 投影成桌面端 `LatestTurnCapability`。
 *
 * 重新生成的判定必须与 `prepareRegenerateLatestRound` 的写保护一致；该文件当前
 * 由重新生成 worker 占用，因此这里按同样的公开条件做只读判定，不修改其实现。
 * 最新消息始终包含 tombstone，删空末轮后 capability 仍停留在该轮，不回退。
 */

export type LatestTurnWriteState = "writable" | "earlier" | "in_progress";

export interface LatestTurnMessageCapability {
  messageId: string;
  sender: "user" | "assistant";
  canEdit: boolean;
  canDelete: boolean;
  canRegenerate: boolean;
}

export interface LatestTurnCapability {
  windowId: string;
  executionId: string | null;
  /** 窗口内最新消息（含软删除墓碑）的编号。 */
  latestMessageId: string;
  state: LatestTurnWriteState;
  /** 本轮未删除消息编号，按 sequence 升序。 */
  messageIds: string[];
  /** 本轮被软删除的消息编号。 */
  deletedMessageIds: string[];
  messages: LatestTurnMessageCapability[];
}

interface RegenerateExecutionRow {
  trigger_type: string;
  story_intent_id: string | null;
}

function exists(
  db: Database.Database,
  sql: string,
  ...params: string[]
): boolean {
  return db.prepare(sql).get(...params) !== undefined;
}

/**
 * 与 `prepareRegenerateLatestRound` 相同的公开条件：仅普通用户消息执行，
 * 且没有工具、工程任务或其他任务副作用，并至少保留一条用户消息与一条回复。
 */
function regenerationSupported(
  db: Database.Database,
  roleId: string,
  round: WindowLatestRound,
): boolean {
  const executionId = round.executionId;
  if (executionId === null) {
    return false;
  }
  const execution = db
    .prepare(
      "SELECT trigger_type, story_intent_id FROM executions WHERE execution_id = ? AND role_id = ?",
    )
    .get(executionId, roleId) as RegenerateExecutionRow | undefined;
  if (
    execution === undefined ||
    execution.trigger_type !== "user_message" ||
    execution.story_intent_id !== null
  ) {
    return false;
  }
  if (exists(db, "SELECT 1 FROM tool_calls WHERE execution_id = ? LIMIT 1", executionId)) {
    return false;
  }
  if (
    exists(
      db,
      `SELECT 1 FROM engineering_jobs j
         JOIN execution_tasks et ON et.task_id = j.task_id
        WHERE et.execution_id = ? LIMIT 1`,
      executionId,
    )
  ) {
    return false;
  }
  if (exists(db, "SELECT 1 FROM execution_tasks WHERE execution_id = ? LIMIT 1", executionId)) {
    return false;
  }
  if (
    !round.messages.some(
      (message) => message.sender === "user" && message.deletedAt === null,
    )
  ) {
    return false;
  }
  // 回复可以已被删除（墓碑仍可被重新生成覆盖），但本轮必须真实产出过回复。
  return round.messages.some((message) => message.sender === "assistant");
}

/**
 * 读取窗口最新轮并投影为消息页能力；没有消息或内部活动窗口返回 null。
 */
export function projectLatestTurn(
  db: Database.Database,
  roleId: string,
  windowId: string,
): LatestTurnCapability | null {
  let round: WindowLatestRound | null;
  try {
    round = new LatestMessageOperations(db, roleId).latestRoundForWindow(windowId);
  } catch (error) {
    // 内部活动窗口不参与直接对话操作；消息页仍可读取，只是不提供能力。
    if (
      error instanceof AppError &&
      error.code === LATEST_MESSAGE_ERROR_CODES.WINDOW_NOT_DIRECT
    ) {
      return null;
    }
    throw error;
  }
  if (round === null) {
    return null;
  }
  const writable = round.state === "writable";
  const regenerable = writable && regenerationSupported(db, roleId, round);
  const visible = round.messages.filter((message) => message.deletedAt === null);
  // 有可见回复时重生成入口只指向回复；回复已删光时由保留的用户消息触发。
  const hasVisibleAssistant = visible.some(
    (message) => message.sender === "assistant",
  );
  return {
    windowId,
    executionId: round.executionId,
    latestMessageId: round.latestMessageId,
    state: round.state,
    messageIds: visible.map((message) => message.messageId),
    deletedMessageIds: round.messages
      .filter((message) => message.deletedAt !== null)
      .map((message) => message.messageId),
    messages: visible.map((message) => ({
      messageId: message.messageId,
      sender: message.sender,
      canEdit: writable && message.sender === "user",
      canDelete: writable,
      canRegenerate:
        regenerable &&
        (message.sender === "assistant"
          ? hasVisibleAssistant
          : !hasVisibleAssistant),
    })),
  };
}
